import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectFiles, globBase, matchFiles, parsePatterns, searchPlan } from "../src/collect.js";
import { joinWorkingDirectory, parseEnv, runOnEmbody } from "../src/run.js";
import { EmbodyError } from "../src/embody.js";
import { hasLabels, runLabels } from "../src/labels.js";
import { maskSecrets, shq } from "../src/util.js";

/**
 * A fake Embody. The command's output arrives in `chunks`, one per poll; the command
 * ends with `exitCode` after the last chunk (or never, with exitCode null).
 */
function fakeClient({
  states = ["ready"],
  chunks = ["hello\n"],
  exitCode = 0,
  checkoutExit = 0,
  files = {},
  recordFails = false,
  startExit = 0,
  starts = true, // the background command writes its pid
  pollFailures = 0, // polls that throw before one succeeds
} = {}) {
  const calls = [];
  let log = "";
  let polls = 0;
  const stateQueue = [...states];
  const lease = () => ({
    lease_id: "lse-test-1",
    state: stateQueue.shift() ?? "ready",
    dashboard_url: "https://embody.example/sessions?session=lse-test-1",
  });
  return {
    calls,
    async leaseCreate(args) {
      calls.push(["leaseCreate", args]);
      return lease();
    },
    async leaseGet(args) {
      calls.push(["leaseGet", args]);
      return lease();
    },
    async pushFile(leaseId, path, content) {
      calls.push(["pushFile", path, content]);
      return {};
    },
    async record(leaseId, action) {
      calls.push(["record", action]);
      if (recordFails) throw new Error("recording unavailable");
      return action === "stop"
        ? { name: "recording-1.mp4", url: "https://embody-api.lambdatest.com/v1/r/recording-1.mp4", seconds: 12 }
        : {};
    },
    async download(url) {
      calls.push(["download", url]);
      return Buffer.from("MP4DATA");
    },
    async pullFile(leaseId, remotePath) {
      calls.push(["pullFile", remotePath]);
      const rel = remotePath.replace(/^.*?embody-work\//, "");
      if (!(rel in files)) throw new Error("file too large");
      return Buffer.from(files[rel]);
    },
    async exec(leaseId, command, opts = {}) {
      calls.push(["exec", command, opts]);
      if (command.includes("-prune")) return { exit_code: 0, stdout: Object.keys(files).concat("results/big.bin").join("\n") + "\n" };
      if (command.includes('echo "$HOME"')) return { exit_code: 0, stdout: "/home/agent\n" };
      if (command.includes("git init")) {
        return checkoutExit === 0
          ? { exit_code: 0, stdout: "abc1234 Fix the thing\n" }
          : { exit_code: checkoutExit, stdout: "", stderr: "fatal: couldn't find remote ref\n" };
      }
      if (command.includes("setsid nohup")) {
        return startExit === 0
          ? { exit_code: 0, stdout: "started\n" }
          : { exit_code: startExit, stdout: "", stderr: "working-directory not found on the machine: /x\n" };
      }
      if (command.includes("kill -TERM")) return { exit_code: 0, stdout: "" };
      if (command.startsWith("rm -rf '")) return { exit_code: 0, stdout: "" };
      if (command.includes("@@SIZE")) {
        if (pollFailures > 0) {
          pollFailures--;
          throw new Error("network blip");
        }
        const offset = Number(/tail -c \+\$\(\((\d+) \+ 1\)\)/.exec(command)[1]);
        if (polls < chunks.length) log += chunks[polls];
        polls++;
        const done = exitCode !== null && polls >= chunks.length;
        const rest = log.slice(offset, offset + 15000);
        return {
          exit_code: 0,
          stdout: `${starts ? "@@PID\n" : ""}${done ? `@@EXIT ${exitCode}\n` : ""}@@SIZE ${log.length}\n@@LOG\n${rest}`,
        };
      }
      throw new Error(`unexpected command: ${command}`);
    },
  };
}

function capture() {
  const out = { info: [], warning: [], output: [] };
  return {
    out,
    log: {
      info: (m) => out.info.push(m),
      warning: (m) => out.warning.push(m),
      output: (m) => out.output.push(m),
    },
  };
}

const base = (client, log, extra = {}) => ({
  client,
  machine: "ubuntu",
  command: "npm test",
  timeoutMinutes: 5,
  repo: { url: "https://github.com/acme/app.git", sha: "0123456789abcdef", token: "ghs_secret", isPrivate: false },
  labels: { github_run_id: "42" },
  log,
  sleep: async () => {},
  ...extra,
});

describe("runOnEmbody", () => {
  it("runs the command and streams its output, line by line", async () => {
    const client = fakeClient({ chunks: ["line 1\nline", " 2\n", "done\n"], exitCode: 0 });
    const { out, log } = capture();
    const result = await runOnEmbody(base(client, log));

    expect(result).toMatchObject({ leaseId: "lse-test-1", exitCode: 0, timedOut: false });
    expect(out.output).toEqual(["line 1", "line 2", "done"]);
    const create = client.calls.find((c) => c[0] === "leaseCreate")[1];
    expect(create).toMatchObject({ template: "ubuntu", ttl_seconds: 900, labels: { github_run_id: "42" } });
  });

  it("returns a non-zero exit code", async () => {
    const client = fakeClient({ exitCode: 3 });
    const { log } = capture();
    const result = await runOnEmbody(base(client, log));
    expect(result.exitCode).toBe(3);
  });

  it("puts the command in a script file, so quoting is kept", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log, { command: `echo "it's $HOME" && npm test` }));
    const push = client.calls.find((c) => c[0] === "pushFile");
    expect(push[1]).toBe("/home/agent/embody-run/cmd.sh");
    expect(push[2]).toBe(`echo "it's $HOME" && npm test\n`);
  });

  it("fetches a public repository without sending the token", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log));
    const fetch = client.calls.find((c) => c[0] === "exec" && c[1].includes("git init"));
    expect(fetch[1]).toContain("fetch -q --depth 1 origin '0123456789abcdef'");
    expect(fetch[1]).not.toContain("extraheader");
    expect(JSON.stringify(fetch)).not.toContain("ghs_secret");
  });

  it("sends the token for a private repository only as a sensitive env var", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log, { repo: { url: "https://github.com/acme/app.git", sha: "abc", token: "ghs_secret", isPrivate: true } }));
    const fetch = client.calls.find((c) => c[0] === "exec" && c[1].includes("git init"));
    expect(fetch[1]).toContain("http.extraheader");
    expect(fetch[1]).not.toContain("ghs_secret");
    expect(fetch[2]).toMatchObject({ sensitive: true, env: { EMBODY_GIT_TOKEN: "ghs_secret" } });
  });

  it("skips the checkout when asked", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log, { checkout: false, repo: undefined }));
    expect(client.calls.some((c) => c[0] === "exec" && c[1].includes("git init"))).toBe(false);
    const start = client.calls.find((c) => c[0] === "exec" && c[1].includes("setsid"));
    expect(start[1]).toContain("cd '/home/agent' ||");
  });

  it("fails clearly when the checkout fails", async () => {
    const client = fakeClient({ checkoutExit: 128 });
    const { log } = capture();
    await expect(runOnEmbody(base(client, log))).rejects.toThrow(/fetching the code failed \(exit 128\)/);
  });

  it("passes env to the command as sensitive", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log, { env: { API_KEY: "k" } }));
    const start = client.calls.find((c) => c[0] === "exec" && c[1].includes("setsid"));
    expect(start[2]).toMatchObject({ sensitive: true, env: { API_KEY: "k" } });
  });

  it("runs in the working directory under the repository", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log, { workingDirectory: "packages/web" }));
    const start = client.calls.find((c) => c[0] === "exec" && c[1].includes("setsid"));
    expect(start[1]).toContain("cd '/home/agent/embody-work/packages/web' ||");
  });

  it("waits for a queued lease", async () => {
    const client = fakeClient({ states: ["queued", "queued", "ready"] });
    const { log } = capture();
    const result = await runOnEmbody(base(client, log));
    expect(result.exitCode).toBe(0);
    expect(client.calls.filter((c) => c[0] === "leaseGet")).toHaveLength(2);
  });

  it("fails when the lease fails", async () => {
    const client = fakeClient({ states: ["failed"] });
    const { log } = capture();
    await expect(runOnEmbody(base(client, log))).rejects.toThrow(/lease lse-test-1 failed/);
  });

  it("stops the command at the timeout", async () => {
    const client = fakeClient({ chunks: ["still going\n"], exitCode: null });
    const { out, log } = capture();
    let t = 0;
    const result = await runOnEmbody(base(client, log, { timeoutMinutes: 1, now: () => (t += 20000) }));
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    // The whole process group is stopped, not just the wrapper script.
    expect(client.calls.some((c) => c[0] === "exec" && c[1].includes('kill -TERM -- -"$p"'))).toBe(true);
    expect(out.warning[0]).toMatch(/longer than 1 minutes/);
  });

  it("refuses real phones and unknown machines", async () => {
    const { log } = capture();
    await expect(runOnEmbody(base(fakeClient(), log, { machine: "real-ios" }))).rejects.toThrow(/real phones/);
    await expect(runOnEmbody(base(fakeClient(), log, { machine: "windows" }))).rejects.toThrow(/not supported/);
  });

  it("calls onLease before waiting, so the lease can always be released", async () => {
    const client = fakeClient({ states: ["failed"] });
    const { log } = capture();
    let seen = null;
    await runOnEmbody(base(client, log, { onLease: (l) => (seen = l.lease_id) })).catch(() => {});
    expect(seen).toBe("lse-test-1");
  });

  it("runs the command with bash -eo pipefail in its own process group", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log));
    const start = client.calls.find((c) => c[0] === "exec" && c[1].includes("nohup"));
    expect(start[1]).toContain('bash -eo pipefail "$0/cmd.sh"');
    expect(start[1]).toContain("setsid nohup");
    expect(start[1]).toContain("set -m; nohup"); // where setsid is missing (macOS)
  });

  it("fails at once when the working directory is missing", async () => {
    const client = fakeClient({ startExit: 97 });
    const { log } = capture();
    await expect(runOnEmbody(base(client, log))).rejects.toThrow(/working-directory not found/);
  });

  it("fails when the command never starts, instead of waiting for the timeout", async () => {
    const client = fakeClient({ starts: false, exitCode: null });
    const { log } = capture();
    let t = 0;
    await expect(runOnEmbody(base(client, log, { timeoutMinutes: 30, now: () => (t += 20000) }))).rejects.toThrow(/did not start/);
  });

  it("checks for the exit file before reading the log size, so no last lines are lost", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log));
    const poll = client.calls.find((c) => c[0] === "exec" && c[1].includes("@@SIZE"));
    expect(poll[1].indexOf("@@EXIT")).toBeLessThan(poll[1].indexOf("@@SIZE"));
    expect(poll[2].sensitive).toBe(true); // output may hold secrets
  });

  it("retries a poll that fails, and gives up after five tries", async () => {
    const { out, log } = capture();
    const ok = await runOnEmbody(base(fakeClient({ pollFailures: 2 }), log));
    expect(ok.exitCode).toBe(0);
    expect(out.warning.filter((w) => /retrying/.test(w))).toHaveLength(2);
    await expect(runOnEmbody(base(fakeClient({ pollFailures: 5 }), capture().log))).rejects.toThrow(/network blip/);
  });

  it("still brings back files and the recording when the run fails", async () => {
    const client = fakeClient({ pollFailures: 5, files: { "out/a.txt": "a" } });
    const { log } = capture();
    const destDir = fs.mkdtempSync(path.join(os.tmpdir(), "embody-test-"));
    const error = await runOnEmbody(base(client, log, { record: true, artifacts: ["out/*.txt"], destDir })).catch((e) => e);
    expect(error.message).toMatch(/network blip/);
    expect(error.partial.files).toEqual(["out/a.txt"]);
    expect(error.partial.recordingPath).toMatch(/recording-1\.mp4$/);
  });

  it("removes the command and its output from the machine afterwards", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log));
    expect(client.calls.at(-1)[1]).toBe("rm -rf '/home/agent/embody-run'");
  });

  it("sends the token through GIT_CONFIG variables, never on a command line", async () => {
    const client = fakeClient();
    const { log } = capture();
    await runOnEmbody(base(client, log, { repo: { url: "https://github.com/acme/app.git", sha: "0123456789abcdef", token: "ghs_secret", isPrivate: true } }));
    const checkout = client.calls.find((c) => c[0] === "exec" && c[1].includes("git init"));
    expect(checkout[1]).toContain("GIT_CONFIG_KEY_0=http.extraheader");
    expect(checkout[1]).not.toContain("git -c");
    expect(checkout[1]).toContain("GIT_TERMINAL_PROMPT=0");
    expect(checkout[1]).not.toContain("ghs_secret");
  });

  it("fits the command into a shorter lease when the plan allows no more", async () => {
    const client = fakeClient();
    const create = client.leaseCreate;
    const ttls = [];
    client.leaseCreate = async (args) => {
      ttls.push(args.ttl_seconds);
      if (args.ttl_seconds > 1800) throw new Error("Embody lease_create failed: INVALID_ARGUMENT: ttl_seconds must be between 60 and 1800");
      return create(args);
    };
    const { out, log } = capture();
    const result = await runOnEmbody(base(client, log, { timeoutMinutes: 30 }));
    expect(ttls).toEqual([2400, 1800]);
    expect(result.timeoutSeconds).toBe(1200); // 30 min lease minus 10 for setup
    expect(out.warning.join()).toMatch(/at most 30 minutes, so the command gets 20 minutes instead of 30/);
  });

  it("waits for a parallel session to come free", async () => {
    const client = fakeClient();
    const create = client.leaseCreate;
    let busy = 3;
    client.leaseCreate = async (args) => {
      if (busy-- > 0) throw new Error("Embody lease_create failed: CONCURRENCY_LIMIT_REACHED: concurrent lease limit reached");
      return create(args);
    };
    const { out, log } = capture();
    const result = await runOnEmbody(base(client, log));
    expect(result.exitCode).toBe(0);
    expect(out.info.filter((m) => /parallel Embody sessions are in use/.test(m))).toHaveLength(1);
  });

  it("gives up waiting for a parallel session after 15 minutes", async () => {
    const client = fakeClient();
    client.leaseCreate = async () => {
      throw new Error("Embody lease_create failed: CONCURRENCY_LIMIT_REACHED");
    };
    let t = 0;
    await expect(runOnEmbody(base(client, capture().log, { now: () => (t += 60_000) }))).rejects.toThrow(/within 15 minutes/);
  });

  it("passes other lease errors through", async () => {
    const client = fakeClient();
    client.leaseCreate = async () => {
      throw new Error("Embody lease_create failed: INSUFFICIENT_CREDITS");
    };
    await expect(runOnEmbody(base(client, capture().log))).rejects.toThrow(/INSUFFICIENT_CREDITS/);
  });

  it("refuses a timeout longer than the lease can last", async () => {
    const { log } = capture();
    await expect(runOnEmbody(base(fakeClient(), log, { timeoutMinutes: 351 }))).rejects.toThrow(/between 1 and 350/);
  });

  it("refuses an odd home directory", async () => {
    const client = fakeClient();
    const exec = client.exec;
    client.exec = async (l, cmd, o) => (cmd.includes('echo "$HOME"') ? { stdout: "\n" } : exec(l, cmd, o));
    await expect(runOnEmbody(base(client, capture().log))).rejects.toThrow(/home directory/);
  });
});

describe("helpers", () => {
  it("parses env lines", () => {
    expect(parseEnv("A=1\n\n# note\nB = two=2\n")).toEqual({ A: "1", B: "two=2" });
    expect(() => parseEnv("NOVALUE")).toThrow(/KEY=VALUE/);
    expect(() => parseEnv("1BAD=x")).toThrow(/invalid name/);
  });

  it("quotes for the shell", () => {
    expect(shq("it's")).toBe(`'it'\\''s'`);
  });

  it("keeps the working directory inside the repository", () => {
    expect(joinWorkingDirectory("/w", "./a/b/")).toBe("/w/a/b");
    expect(joinWorkingDirectory("/w", ".")).toBe("/w");
    expect(() => joinWorkingDirectory("/w", "../x")).toThrow(/inside the repository/);
  });

  it("builds and matches run labels", () => {
    const labels = runLabels({ GITHUB_REPOSITORY: "acme/app", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "test" });
    expect(hasLabels({ labels: { ...labels, extra: "x" } }, labels)).toBe(true);
    expect(hasLabels({ labels: { ...labels, github_run_id: "43" } }, labels)).toBe(false);
  });

  it("gives every step its own label, so matrix legs never release each other's machines", () => {
    const env = { GITHUB_REPOSITORY: "acme/app", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "test" };
    const legA = runLabels(env);
    const legB = runLabels(env);
    expect(legA.embody_step).not.toBe(legB.embody_step);
    expect(hasLabels({ labels: legB }, legA)).toBe(false);
  });

  it("reads error codes from Embody errors", () => {
    expect(new EmbodyError("lease_create", "INSUFFICIENT_CREDITS: add credits").code).toBe("INSUFFICIENT_CREDITS");
    expect(new EmbodyError("exec", "HTTP 500 from server").code).toBeUndefined();
  });

  it("masks secrets in text GitHub doesn't mask", () => {
    expect(maskSecrets("git said ghs_x and k3y", ["ghs_x", "k3y", ""])).toBe("git said *** and ***");
  });
});

describe("recording and files", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "embody-test-"));

  it("records around the command and saves the video", async () => {
    const client = fakeClient();
    const { log } = capture();
    const destDir = tmp();
    const result = await runOnEmbody(base(client, log, { record: true, destDir }));
    const order = client.calls.map((c) => (c[0] === "exec" && c[1].includes("setsid") ? "start-command" : c[0] === "record" ? `record-${c[1]}` : null)).filter(Boolean);
    expect(order).toEqual(["record-start", "start-command", "record-stop"]);
    expect(fs.readFileSync(result.recordingPath, "utf8")).toBe("MP4DATA");
    expect(path.basename(result.recordingPath)).toBe("recording-1.mp4");
  });

  it("retries a recording that can't start yet", async () => {
    const client = fakeClient();
    const record = client.record;
    let failures = 2;
    client.record = async (l, action) => {
      if (action === "start" && failures-- > 0) throw new Error("MACHINE_UNREACHABLE: retry in a few seconds");
      return record(l, action);
    };
    const result = await runOnEmbody(base(client, capture().log, { record: true, destDir: fs.mkdtempSync(path.join(os.tmpdir(), "embody-test-")) }));
    expect(result.recordingPath).toMatch(/recording-1\.mp4$/);
  });

  it("keeps going when recording fails", async () => {
    const client = fakeClient({ recordFails: true });
    const { out, log } = capture();
    const result = await runOnEmbody(base(client, log, { record: true, destDir: tmp() }));
    expect(result.exitCode).toBe(0);
    expect(result.recordingPath).toBeNull();
    expect(out.warning.join()).toMatch(/could not start/);
    expect(client.calls.filter((c) => c[0] === "record")).toHaveLength(4); // retried before giving up
  });

  it("brings back matching files, keeps their paths, and skips unreadable ones", async () => {
    const client = fakeClient({
      exitCode: 1,
      files: { "results/run-1/summary.md": "# ok", "results/run-1/report.json": "{}", "src/app.js": "x" },
    });
    const { out, log } = capture();
    const destDir = tmp();
    const result = await runOnEmbody(base(client, log, { artifacts: ["results/**/*.md", "results/*.bin"], destDir }));
    expect(result.exitCode).toBe(1); // files come back after a failure too
    expect(result.files).toEqual(["results/run-1/summary.md"]);
    expect(fs.readFileSync(path.join(destDir, "files/results/run-1/summary.md"), "utf8")).toBe("# ok");
    expect(out.warning.join()).toMatch(/results\/big.bin: file too large/);
  });
});

describe("glob helpers", () => {
  it("parses artifact patterns and refuses paths outside", () => {
    expect(parsePatterns("./results/**/*.xml\n\n# c\nout.txt")).toEqual(["results/**/*.xml", "out.txt"]);
    expect(() => parsePatterns("../secret")).toThrow(/inside the working directory/);
    expect(() => parsePatterns("/etc/passwd")).toThrow(/inside the working directory/);
  });

  it("finds the folder to search", () => {
    expect(globBase("results/**/summary.md")).toBe("results");
    expect(globBase("*.xml")).toBe(".");
    expect(globBase("a/b/c.txt")).toBe("a/b/c.txt");
    expect(globBase("a/[x].txt")).toBe("a/[x].txt"); // [ is literal, as in the matcher
  });

  it("searches only as deep as each pattern needs", () => {
    expect([...searchPlan(["*.xml", "results/**/*.json", "a/b/*.md", "a/b/*/*.md", "logs/**"])]).toEqual([
      [".", 1],
      ["results", null],
      ["a/b", 2],
      ["logs", null],
    ]);
  });

  it("warns when the listing is cut off", async () => {
    const { out, log } = capture();
    const client = {
      exec: async () => ({ stdout: Array.from({ length: 5001 }, (_, i) => `f${i}.xml`).join("\n") }),
      pullFile: async () => Buffer.from("x"),
    };
    const destDir = fs.mkdtempSync(path.join(os.tmpdir(), "embody-test-"));
    await collectFiles({ client, leaseId: "l", cwd: "/w", patterns: ["*.xml"], destDir, log });
    expect(out.warning.join()).toMatch(/More than 5000 files/);
  });

  it("never writes outside the destination folder", async () => {
    const { log } = capture();
    const client = { exec: async () => ({ stdout: "a/../../evil.txt\n" }), pullFile: async () => Buffer.from("x") };
    const destDir = fs.mkdtempSync(path.join(os.tmpdir(), "embody-test-"));
    const saved = await collectFiles({ client, leaseId: "l", cwd: "/w", patterns: ["**"], destDir, log });
    expect(saved).toEqual([]);
    expect(fs.existsSync(path.join(destDir, "..", "evil.txt"))).toBe(false);
  });

  it("matches globs like a shell with globstar", () => {
    const files = ["results/a.xml", "results/x/y/b.xml", "results/x/c.txt", "top.xml", "./other/d.xml"];
    expect(matchFiles(files, ["results/**/*.xml"])).toEqual(["results/a.xml", "results/x/y/b.xml"]);
    expect(matchFiles(files, ["*.xml"])).toEqual(["top.xml"]);
    expect(matchFiles(files, ["**/*.xml"])).toEqual(["results/a.xml", "results/x/y/b.xml", "top.xml", "other/d.xml"]);
    expect(matchFiles(files, ["results/?.xml"])).toEqual(["results/a.xml"]);
  });

  it("only sends credentials to Embody hosts", async () => {
    const { EmbodyClient } = await import("../src/embody.js");
    const c = new EmbodyClient({ username: "u", accessKey: "k" });
    await expect(c.download("https://evil.example.com/x.mp4")).rejects.toThrow(/refusing/);
    await expect(c.download("http://embody-api.lambdatest.com/x.mp4")).rejects.toThrow(/refusing/);
    await expect(c.download("https://other.lambdatest.com/x.mp4")).rejects.toThrow(/refusing/);
    let init = null;
    await c.download("https://embody-api.lambdatest.com/v1/r/x.mp4", async (url, i) => {
      init = i;
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(3) };
    });
    expect(init.redirect).toBe("error"); // a redirect can't carry the credentials elsewhere
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

import { CHUNK_BYTES, MAX_FILE_BYTES, pullLargeFile } from "../src/collect.js";

describe("pullLargeFile", () => {
  /** A machine holding one file of `size` bytes that refuses plain pulls over 256 KB. */
  function machine(size) {
    const data = Buffer.alloc(size, 7);
    data[size - 1] = 9; // make the order of the parts matter
    const execs = [];
    const parts = {};
    for (let i = 0; i * CHUNK_BYTES < size; i++) {
      parts[`part.a${String.fromCharCode(97 + i)}`] = data.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
    }
    return {
      data,
      execs,
      async pullFile(leaseId, p) {
        if (p === "/w/big.json") {
          if (size > 256 * 1024) throw new Error("NOT_AVAILABLE: too big");
          return data;
        }
        const name = p.replace("/tmp/x/", "");
        if (!(name in parts)) throw new Error(`no ${p}`);
        return parts[name];
      },
      async exec(leaseId, command) {
        execs.push(command);
        if (command.startsWith("wc -c")) return { stdout: `${size}\n`, exit_code: 0 };
        if (command.includes("split -b")) return { stdout: `/tmp/x\n${Object.keys(parts).reverse().join("\n")}\n`, exit_code: 0 };
        return { stdout: "", exit_code: 0 };
      },
    };
  }

  it("pulls small files in one go", async () => {
    const m = machine(1000);
    expect((await pullLargeFile(m, "l", "/w/big.json")).length).toBe(1000);
    expect(m.execs).toEqual([]);
  });

  it("splits, joins in order and cleans up big files", async () => {
    const m = machine(373029);
    const got = await pullLargeFile(m, "l", "/w/big.json");
    expect(got.equals(m.data)).toBe(true);
    expect(m.execs.some((c) => c.includes(`split -b ${CHUNK_BYTES} '/w/big.json'`))).toBe(true);
    expect(m.execs.at(-1)).toBe("rm -rf '/tmp/x'");
  });

  it("refuses files over the limit", async () => {
    const m = machine(300 * 1024);
    m.exec = async () => ({ stdout: `${MAX_FILE_BYTES + 1}\n` });
    await expect(pullLargeFile(m, "l", "/w/big.json")).rejects.toThrow(/MB limit/);
  });

  it("keeps the original error when the file isn't big", async () => {
    const m = machine(10);
    m.pullFile = async () => {
      throw new Error("no such file");
    };
    await expect(pullLargeFile(m, "l", "/w/big.json")).rejects.toThrow("no such file");
  });
});
