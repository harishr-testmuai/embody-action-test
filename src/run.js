// The core of the action, independent of GitHub: lease a machine, put the code on it,
// run the command in the background while streaming its output, and return the exit code.
// The caller releases the lease. Everything Embody-facing goes through `client`, so tests
// can pass a fake one.

import fs from "node:fs";
import path from "node:path";
import { collectFiles } from "./collect.js";
import { shq } from "./util.js";

export const SUPPORTED_MACHINES = [
  "ubuntu",
  "macos-sequoia",
  "macos-tahoe",
  "macos-goldengate",
  "ios-simulator",
  "android-emulator",
];

// Embody's longest lease (6 h). Plans can allow less (a free account: 30 min); the lease is then
// shortened to what the account allows, and the command's timeout with it.
const MAX_TTL_SECONDS = 21600;
const SETUP_MARGIN_SECONDS = 600; // checkout and fetching results, on top of timeout-minutes
/** Longest timeout-minutes, so the lease (capped at 6 h) always outlives the command. */
export const MAX_TIMEOUT_MINUTES = (MAX_TTL_SECONDS - SETUP_MARGIN_SECONDS) / 60;
const IDLE_TIMEOUT_SECONDS = 600;
const QUEUE_LIMIT_MS = 15 * 60 * 1000; // a lease still waiting after this fails
const CONCURRENCY_RETRY_MS = 20_000; // how often to ask again when every parallel session is in use
const LOG_CHUNK_BYTES = 15000; // below exec's 20,000-character output limit
const START_GRACE_MS = 60_000; // the command must have started (written its pid) by then
const POLL_RETRIES = 5; // transient errors tolerated in a row while polling

const RUN_DIR = "embody-run"; // in the lease user's home
const WORK_DIR = "embody-work";

/** Parses the `env` input: one KEY=VALUE per line, blank lines and # comments ignored. */
export function parseEnv(text = "") {
  const env = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) throw new Error(`env: expected KEY=VALUE, got "${line.slice(0, 40)}"`);
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`env: invalid name "${key}"`);
    env[key] = line.slice(eq + 1).trimStart();
  }
  return env;
}


/** Joins a relative working directory onto a base, refusing to leave it. */
export function joinWorkingDirectory(base, rel = ".") {
  const parts = [];
  for (const p of rel.split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") throw new Error("working-directory must stay inside the repository");
    parts.push(p);
  }
  return [base, ...parts].join("/");
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {object} o.client         EmbodyClient or a fake with the same methods
 * @param {string} o.machine        Embody template name
 * @param {string} o.command        the user's shell command(s)
 * @param {string} [o.workingDirectory]
 * @param {Record<string,string>} [o.env]
 * @param {boolean} [o.checkout]
 * @param {{url:string, sha:string, token?:string, isPrivate?:boolean}} [o.repo]
 * @param {number} o.timeoutMinutes
 * @param {Record<string,string>} [o.labels]
 * @param {string} [o.name]         session name shown on the Embody dashboard
 * @param {(lease:object) => void} [o.onLease]  called as soon as the lease exists
 * @param {{info:Function, warning:Function, output:Function}} o.log
 * @param {boolean} [o.record]      record the screen while the command runs
 * @param {string[]} [o.artifacts]  globs of files to bring back, relative to the working directory
 * @param {string} [o.destDir]      local folder for the recording and the files
 */
export async function runOnEmbody(o) {
  const {
    client,
    machine,
    command,
    workingDirectory = ".",
    env = {},
    checkout = true,
    repo,
    timeoutMinutes,
    labels = {},
    name,
    onLease = () => {},
    log,
    pollMs = 3000,
    sleep = defaultSleep,
    now = () => Date.now(),
    record = false,
    artifacts = [],
    destDir,
  } = o;
  if ((record || artifacts.length) && !destDir) throw new Error("destDir is needed for record and artifacts");

  if (!SUPPORTED_MACHINES.includes(machine)) {
    throw new Error(
      `machine "${machine}" is not supported. Use one of: ${SUPPORTED_MACHINES.join(", ")}` +
        (machine.startsWith("real-") ? " (real phones can't run shell commands)" : ""),
    );
  }
  if (!command.trim()) throw new Error("run is empty");
  if (!(timeoutMinutes > 0 && timeoutMinutes <= MAX_TIMEOUT_MINUTES)) {
    throw new Error(`timeout-minutes must be between 1 and ${MAX_TIMEOUT_MINUTES}`);
  }
  if (checkout && (!repo?.url || !repo?.sha)) throw new Error("checkout needs the repository URL and commit");

  // 1. Lease
  let timeoutSeconds = Math.round(timeoutMinutes * 60);
  log.info(`Leasing a ${machine} machine on TestMu Embody...`);
  const create = (ttlSeconds) =>
    client.leaseCreate({
      template: machine,
      ttl_seconds: ttlSeconds,
      idle_timeout_seconds: Math.min(IDLE_TIMEOUT_SECONDS, ttlSeconds),
      labels,
      ...(name ? { name } : {}),
      wait_seconds: 45,
    });
  let ttl = Math.min(MAX_TTL_SECONDS, timeoutSeconds + SETUP_MARGIN_SECONDS);
  const firstTry = now();
  let waiting = false;
  let lease;
  for (;;) {
    try {
      lease = await create(ttl);
      break;
    } catch (error) {
      // The account's plan allows shorter leases: use the longest it allows, and fit the command in it.
      const allowed = Number(/ttl_seconds must be between \d+ and (\d+)/.exec(error.message)?.[1]);
      if (allowed && allowed < ttl) {
        const fits = Math.max(60, allowed - SETUP_MARGIN_SECONDS);
        if (fits < timeoutSeconds) {
          log.warning(
            `Your TestMu AI plan allows leases of at most ${Math.round(allowed / 60)} minutes, ` +
              `so the command gets ${Math.round(fits / 60)} minutes instead of ${timeoutMinutes}.`,
          );
          timeoutSeconds = fits;
        }
        ttl = allowed;
        continue;
      }
      // Every parallel session of the account is in use (often other jobs of the same run): wait for one.
      if (/CONCURRENCY_LIMIT_REACHED/.test(error.message)) {
        if (now() - firstTry > QUEUE_LIMIT_MS) {
          throw new Error(`no parallel session of your TestMu AI account came free within 15 minutes: ${error.message}`);
        }
        if (!waiting) {
          log.info("All of your account's parallel Embody sessions are in use; waiting for one to come free (up to 15 minutes)...");
          waiting = true;
        }
        await sleep(CONCURRENCY_RETRY_MS);
        continue;
      }
      throw error;
    }
  }
  onLease(lease);
  const leaseId = lease.lease_id;
  const queuedAt = now();
  while (lease.state !== "ready") {
    if (lease.state === "failed" || lease.state === "ended") {
      throw new Error(`lease ${leaseId} ${lease.state}: ${lease.failure_reason || lease.release_reason || "no reason given"}`);
    }
    if (now() - queuedAt > QUEUE_LIMIT_MS) throw new Error(`lease ${leaseId} was not ready after 15 minutes`);
    log.info(`Waiting for the machine (${lease.waiting_reason || lease.state})...`);
    lease = await client.leaseGet({ lease_id: leaseId, wait_seconds: 45 });
  }
  log.info(`Machine ready: ${leaseId}`);
  if (lease.dashboard_url) log.info(`Watch it live (sign-in needed): ${lease.dashboard_url}`);

  const sh = (cmd, opts) => client.exec(leaseId, cmd, opts);

  // Home directory, for file paths. Also prepares an empty run directory.
  const home = ((await sh(`rm -rf ~/${RUN_DIR} && mkdir -p ~/${RUN_DIR} && echo "$HOME"`)).stdout ?? "").trim();
  if (!home.startsWith("/") || home.includes("\n")) throw new Error(`unexpected home directory on the machine: "${home}"`);

  // 2. Code
  let base = home;
  if (checkout) {
    log.info(`Fetching ${repo.url} at ${repo.sha.slice(0, 12)} onto the machine...`);
    // The token goes only to private repositories, in env with sensitive set. git reads the auth
    // header from GIT_CONFIG_* variables, so it is never on a command line (visible in ps) and
    // never written into .git/config.
    const useToken = Boolean(repo.isPrivate && repo.token);
    const script = [
      "set -e",
      "export GIT_TERMINAL_PROMPT=0",
      `rm -rf ~/${WORK_DIR} && mkdir -p ~/${WORK_DIR} && cd ~/${WORK_DIR}`,
      "git init -q",
      `git remote add origin ${shq(repo.url)}`,
      ...(useToken
        ? [
            `GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$EMBODY_GIT_TOKEN" | base64 | tr -d '\\n')"`,
            "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0",
            "unset EMBODY_GIT_TOKEN",
          ]
        : []),
      `git fetch -q --depth 1 origin ${shq(repo.sha)}`,
      "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
      "git checkout -q FETCH_HEAD",
      "git log -1 --format='%h %s'",
    ].join("\n");
    const res = await sh(script, {
      timeoutSeconds: 300,
      ...(useToken ? { sensitive: true, env: { EMBODY_GIT_TOKEN: repo.token } } : {}),
    });
    if (res.exit_code !== 0) {
      throw new Error(`fetching the code failed (exit ${res.exit_code}): ${(res.stderr || res.stdout || "").trim().slice(-500)}`);
    }
    log.info(`Checked out: ${res.stdout.trim()}`);
    base = `${home}/${WORK_DIR}`;
  }
  const cwd = joinWorkingDirectory(base, workingDirectory);

  // Recording: a failure here never fails the run. Right after the lease is ready the machine's
  // screen may not answer yet (MACHINE_UNREACHABLE, "retry in a few seconds"), so it is retried.
  let recording = false;
  if (record) {
    try {
      await withRetries(() => client.record(leaseId, "start"), { tries: 4, sleep, log, what: "Starting the screen recording" });
      recording = true;
    } catch (error) {
      log.warning(`Screen recording could not start: ${error.message}`);
    }
  }

  const runDir = `${home}/${RUN_DIR}`;
  let exitCode = null;
  let timedOut = false;
  try {
    ({ exitCode, timedOut } = await runCommand({ sh, client, leaseId, runDir, cwd, command, env, timeoutSeconds, log, pollMs, sleep, now }));
  } catch (error) {
    // Still bring back the recording and files: they matter most when something went wrong.
    error.partial = await finish();
    throw error;
  }
  return { leaseId, exitCode, timedOut, timeoutSeconds, dashboardUrl: lease.dashboard_url, ...(await finish()) };

  // 5. Recording and files, before the caller releases the machine. Never throws.
  async function finish() {
    let recordingPath = null;
    if (recording) {
      try {
        const stopped = await client.record(leaseId, "stop");
        if (stopped?.url) {
          const data = await client.download(stopped.url);
          const fileName = path.basename(stopped.name || "recording.mp4").replace(/[^A-Za-z0-9._-]/g, "_");
          recordingPath = path.join(destDir, "recording", fileName);
          fs.mkdirSync(path.dirname(recordingPath), { recursive: true });
          fs.writeFileSync(recordingPath, data);
          log.info(`Saved the screen recording (${Math.round(data.length / 1024)} KB${stopped.seconds ? `, ${Math.round(stopped.seconds)} s` : ""}).`);
        } else {
          log.warning("The recording stopped but no download link came back.");
        }
      } catch (error) {
        log.warning(`Could not save the screen recording: ${error.message}`);
      }
    }

    let files = [];
    if (artifacts.length) {
      try {
        files = await collectFiles({ client, leaseId, cwd, patterns: artifacts, destDir: path.join(destDir, "files"), log });
      } catch (error) {
        log.warning(`Could not bring back files: ${error.message}`);
      }
    }

    // The command and its output don't stay on the machine.
    await sh(`rm -rf ${shq(runDir)}`, { timeoutSeconds: 30 }).catch(() => {});
    return { recordingPath, files };
  }
}

/** Calls `fn`, retrying transient failures a few times with a growing pause. */
async function withRetries(fn, { tries = POLL_RETRIES, sleep, log, what }) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= tries) throw error;
      const waitMs = 2000 * 2 ** (attempt - 1);
      log.warning(`${what} failed (${error.message}); retrying in ${waitMs / 1000} s.`);
      await sleep(waitMs);
    }
  }
}

/**
 * Starts the command in the background and streams its output until it ends or times out.
 * It runs from a script file, so any quoting in `run` is kept as is, with `bash -eo pipefail`
 * like a GitHub run step. It gets its own process group (setsid, or job control where setsid is
 * missing, as on macOS), so a timeout can stop everything it started.
 */
async function runCommand({ sh, client, leaseId, runDir, cwd, command, env, timeoutSeconds, log, pollMs, sleep, now }) {
  await client.pushFile(leaseId, `${runDir}/cmd.sh`, command.endsWith("\n") ? command : command + "\n");
  const hasEnv = Object.keys(env).length > 0;
  const start = await sh(
    [
      `cd ${shq(cwd)} || { echo "working-directory not found on the machine: ${cwd.replace(/["\\$`]/g, "")}" >&2; exit 97; }`,
      `D=${shq(runDir)}`,
      // $0 inside the inner script is the run directory, so it needs no quoting of its own.
      `INNER='echo $$ > "$0/pid"; bash -eo pipefail "$0/cmd.sh" > "$0/out.log" 2>&1; echo $? > "$0/exit"'`,
      `if command -v setsid > /dev/null 2>&1; then setsid nohup bash -c "$INNER" "$D" > /dev/null 2>&1 < /dev/null &`,
      `else set -m; nohup bash -c "$INNER" "$D" > /dev/null 2>&1 < /dev/null & fi`,
      `echo started`,
    ].join("\n"),
    { timeoutSeconds: 30, ...(hasEnv ? { sensitive: true, env } : {}) },
  );
  if (start.exit_code !== 0) {
    throw new Error(`starting the command failed: ${(start.stderr || start.stdout || "").trim().slice(-500)}`);
  }
  log.info(`Running in ${cwd}:`);

  const startedAt = now();
  let offset = 0;
  let pending = ""; // a partial last line, held until it ends
  for (;;) {
    // The exit file is checked before the log size: once the exit is seen, the size read after
    // it is final, so no output written just before exiting is lost.
    const res = await withRetries(
      () =>
        sh(
          [
            `f=${shq(`${runDir}/out.log`)}`,
            `[ -f ${shq(`${runDir}/pid`)} ] && echo "@@PID"`,
            `[ -f ${shq(`${runDir}/exit`)} ] && echo "@@EXIT $(cat ${shq(`${runDir}/exit`)})"`,
            `size=$(wc -c < "$f" 2>/dev/null | tr -d ' ' || echo 0); [ -z "$size" ] && size=0`,
            `echo "@@SIZE $size"`,
            `echo "@@LOG"`,
            `n=$((size - ${offset})); [ $n -gt ${LOG_CHUNK_BYTES} ] && n=${LOG_CHUNK_BYTES}`,
            `[ $n -gt 0 ] && tail -c +$((${offset} + 1)) "$f" | head -c $n`,
            `true`,
          ].join("\n"),
          // The output may contain secret values, so it is kept out of Embody's logs too.
          { timeoutSeconds: 30, sensitive: true },
        ),
      { sleep, log, what: "Reading the command's output" },
    );
    const out = res.stdout ?? "";
    const marker = out.indexOf("@@LOG\n");
    const head = marker >= 0 ? out.slice(0, marker) : out;
    const chunk = marker >= 0 ? out.slice(marker + 6) : "";
    const size = Number(/@@SIZE (\d+)/.exec(head)?.[1] ?? 0);
    const exitMatch = /@@EXIT (-?\d+)/.exec(head);
    const started = head.includes("@@PID");

    if (chunk) {
      offset = Math.min(size, offset + LOG_CHUNK_BYTES); // exactly the bytes the machine sent
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) log.output(line);
    }
    if (exitMatch && offset >= size) {
      if (pending) log.output(pending);
      return { exitCode: Number(exitMatch[1]), timedOut: false };
    }
    if (!started && !exitMatch && now() - startedAt > START_GRACE_MS) {
      throw new Error(`the command did not start on the machine within ${START_GRACE_MS / 1000} s`);
    }
    if (now() - startedAt > timeoutSeconds * 1000) {
      if (pending) log.output(pending);
      log.warning(`The command ran longer than ${Math.round(timeoutSeconds / 60)} minutes and was stopped.`);
      // Stop the whole process group (the command and everything it started: npm, browsers...).
      const pid = shq(`${runDir}/pid`);
      await sh(
        `p=$(cat ${pid} 2>/dev/null); if [ -n "$p" ]; then kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p"; sleep 3; kill -KILL -- -"$p" 2>/dev/null; fi; true`,
        { timeoutSeconds: 30 },
      ).catch(() => {});
      return { exitCode: null, timedOut: true };
    }
    // Poll again at once while there is more log to read.
    if (!chunk || offset >= size) await sleep(pollMs);
  }
}
