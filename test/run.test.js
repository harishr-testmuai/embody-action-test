import { describe, expect, it } from "vitest";
import { joinWorkingDirectory, parseEnv, runOnEmbody, shq } from "../src/run.js";
import { EmbodyError } from "../src/embody.js";
import { hasLabels, runLabels } from "../src/labels.js";

/**
 * A fake Embody. The command's output arrives in `chunks`, one per poll; the command
 * ends with `exitCode` after the last chunk (or never, with exitCode null).
 */
function fakeClient({ states = ["ready"], chunks = ["hello\n"], exitCode = 0, checkoutExit = 0 } = {}) {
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
    async exec(leaseId, command, opts = {}) {
      calls.push(["exec", command, opts]);
      if (command.includes('echo "$HOME"')) return { exit_code: 0, stdout: "/home/agent\n" };
      if (command.includes("git init")) {
        return checkoutExit === 0
          ? { exit_code: 0, stdout: "abc1234 Fix the thing\n" }
          : { exit_code: checkoutExit, stdout: "", stderr: "fatal: couldn't find remote ref\n" };
      }
      if (command.includes("setsid nohup")) return { exit_code: 0, stdout: "started\n" };
      if (command.includes("pkill")) return { exit_code: 0, stdout: "" };
      if (command.includes("@@SIZE")) {
        const offset = Number(/tail -c \+\$\(\((\d+) \+ 1\)\)/.exec(command)[1]);
        if (polls < chunks.length) log += chunks[polls];
        polls++;
        const done = exitCode !== null && polls >= chunks.length;
        const rest = log.slice(offset, offset + 15000);
        return {
          exit_code: 0,
          stdout: `@@SIZE ${log.length}\n${done ? `@@EXIT ${exitCode}\n` : ""}@@LOG\n${rest}`,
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
    expect(start[1]).toContain("cd '/home/agent' &&");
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
    expect(start[1]).toContain("cd '/home/agent/embody-work/packages/web' &&");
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
    expect(client.calls.some((c) => c[0] === "exec" && c[1].includes("pkill"))).toBe(true);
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
});

describe("helpers", () => {
  it("parses env lines", () => {
    expect(parseEnv("A=1\n\n# note\nB = two=2\n")).toEqual({ A: "1", B: " two=2" });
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

  it("reads error codes from Embody errors", () => {
    expect(new EmbodyError("lease_create", "INSUFFICIENT_CREDITS: add credits").code).toBe("INSUFFICIENT_CREDITS");
  });
});
