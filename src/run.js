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

const MAX_TTL_SECONDS = 21600; // Embody's longest lease (6 h)
const SETUP_MARGIN_SECONDS = 600; // time for leasing, checkout and fetching results
const IDLE_TIMEOUT_SECONDS = 600;
const QUEUE_LIMIT_MS = 15 * 60 * 1000; // a lease still waiting after this fails
const LOG_CHUNK_BYTES = 15000; // below exec's 20,000-character output limit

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
    env[key] = line.slice(eq + 1);
  }
  return env;
}

export { shq };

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
  if (checkout && (!repo?.url || !repo?.sha)) throw new Error("checkout needs the repository URL and commit");

  // 1. Lease
  const timeoutSeconds = Math.round(timeoutMinutes * 60);
  log.info(`Leasing a ${machine} machine on TestMu Embody...`);
  let lease = await client.leaseCreate({
    template: machine,
    ttl_seconds: Math.min(MAX_TTL_SECONDS, timeoutSeconds + SETUP_MARGIN_SECONDS),
    idle_timeout_seconds: IDLE_TIMEOUT_SECONDS,
    labels,
    ...(name ? { name } : {}),
    wait_seconds: 45,
  });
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

  // Home directory, for file paths. Also prepares the run directory.
  const home = (await sh(`mkdir -p ~/${RUN_DIR} && rm -f ~/${RUN_DIR}/* && echo "$HOME"`)).stdout.trim();

  // 2. Code
  let base = home;
  if (checkout) {
    log.info(`Fetching ${repo.url} at ${repo.sha.slice(0, 12)} onto the machine...`);
    // The token goes only to private repositories, in env with sensitive set, and only into
    // this one git command: it is never written into .git/config.
    const useToken = Boolean(repo.isPrivate && repo.token);
    const script = [
      "set -e",
      `rm -rf ~/${WORK_DIR} && mkdir -p ~/${WORK_DIR} && cd ~/${WORK_DIR}`,
      "git init -q",
      `git remote add origin ${shq(repo.url)}`,
      useToken
        ? `git -c http.extraheader="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$EMBODY_GIT_TOKEN" | base64 | tr -d '\\n')" fetch -q --depth 1 origin ${shq(repo.sha)}`
        : `git fetch -q --depth 1 origin ${shq(repo.sha)}`,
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

  // Recording: a failure here never fails the run.
  let recording = false;
  if (record) {
    try {
      await client.record(leaseId, "start");
      recording = true;
    } catch (error) {
      log.warning(`Screen recording could not start: ${error.message}`);
    }
  }

  // 3. Command, in the background. It runs from a script file, so any quoting in `run` is kept as is.
  const runDir = `${home}/${RUN_DIR}`;
  await client.pushFile(leaseId, `${runDir}/cmd.sh`, command.endsWith("\n") ? command : command + "\n");
  const start = await sh(
    `cd ${shq(cwd)} && setsid nohup bash -c 'bash -e ${runDir}/cmd.sh > ${runDir}/out.log 2>&1; echo $? > ${runDir}/exit' > /dev/null 2>&1 < /dev/null &\necho started`,
    { timeoutSeconds: 30, ...(Object.keys(env).length ? { sensitive: true, env } : {}) },
  );
  if (start.exit_code !== 0) {
    throw new Error(`starting the command failed: ${(start.stderr || start.stdout || "").trim().slice(-500)}`);
  }
  log.info(`Running in ${cwd}:`);

  // 4. Stream the output until the command ends or the timeout passes.
  const startedAt = now();
  let offset = 0;
  let exitCode = null;
  let timedOut = false;
  let pending = ""; // a partial last line, held until it ends
  for (;;) {
    const res = await sh(
      [
        `f=${runDir}/out.log`,
        `size=$(wc -c < "$f" 2>/dev/null | tr -d ' ' || echo 0); [ -z "$size" ] && size=0`,
        `echo "@@SIZE $size"`,
        `[ -f ${runDir}/exit ] && echo "@@EXIT $(cat ${runDir}/exit)"`,
        `echo "@@LOG"`,
        `n=$((size - ${offset})); [ $n -gt ${LOG_CHUNK_BYTES} ] && n=${LOG_CHUNK_BYTES}`,
        `[ $n -gt 0 ] && tail -c +$((${offset} + 1)) "$f" | head -c $n`,
        `true`,
      ].join("\n"),
      { timeoutSeconds: 30 },
    );
    const out = res.stdout ?? "";
    const marker = out.indexOf("@@LOG\n");
    const head = marker >= 0 ? out.slice(0, marker) : out;
    const chunk = marker >= 0 ? out.slice(marker + 6) : "";
    const size = Number(/@@SIZE (\d+)/.exec(head)?.[1] ?? 0);
    const exitMatch = /@@EXIT (-?\d+)/.exec(head);

    if (chunk) {
      offset = Math.min(size, offset + LOG_CHUNK_BYTES);
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) log.output(line);
    }
    if (exitMatch && offset >= size) {
      if (pending) log.output(pending);
      exitCode = Number(exitMatch[1]);
      break;
    }
    if (now() - startedAt > timeoutSeconds * 1000) {
      if (pending) log.output(pending);
      timedOut = true;
      log.warning(`The command ran longer than ${timeoutMinutes} minutes and was stopped.`);
      await sh(`pkill -f ${shq(`${runDir}/cmd.sh`)} || true`, { timeoutSeconds: 30 }).catch(() => {});
      break;
    }
    // Poll again at once while there is more log to read.
    if (!chunk || offset >= size) await sleep(pollMs);
  }

  // 5. Recording and files, before the caller releases the machine.
  let recordingPath = null;
  if (recording) {
    try {
      const stopped = await client.record(leaseId, "stop");
      if (stopped?.url) {
        const data = await client.download(stopped.url);
        const name = path.basename(stopped.name || "recording.mp4").replace(/[^A-Za-z0-9._-]/g, "_");
        recordingPath = path.join(destDir, "recording", name);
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
      files = await collectFiles({
        client,
        leaseId,
        cwd,
        patterns: artifacts,
        destDir: path.join(destDir, "files"),
        log,
      });
    } catch (error) {
      log.warning(`Could not bring back files: ${error.message}`);
    }
  }

  return { leaseId, exitCode, timedOut, dashboardUrl: lease.dashboard_url, recordingPath, files };
}
