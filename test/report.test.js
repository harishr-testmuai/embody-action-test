import { describe, expect, it } from "vitest";
import {
  buildReport,
  commentMarker,
  formatDuration,
  pullRequestNumber,
  statusText,
  upsertComment,
} from "../src/report.js";

const base = {
  title: "Run on TestMu Embody: e2e",
  machine: "ubuntu",
  exitCode: 0,
  timedOut: false,
  durationSeconds: 88.4,
  leaseId: "lse-1",
  dashboardUrl: "https://embody.lambdatest.com/sessions?session=lse-1",
};

describe("formatDuration / statusText", () => {
  it("formats seconds and minutes", () => {
    expect(formatDuration(13.2)).toBe("13s");
    expect(formatDuration(88.4)).toBe("1m 28s");
    expect(formatDuration(-1)).toBe("0s");
  });
  it("describes each outcome", () => {
    expect(statusText({ exitCode: 0 })).toBe("✅ Passed");
    expect(statusText({ exitCode: 2 })).toBe("❌ Failed (exit code 2)");
    expect(statusText({ exitCode: 124, timedOut: true })).toBe("⏱️ Timed out");
    expect(statusText({ error: "boom" })).toBe("❌ Did not run");
  });
});

describe("buildReport", () => {
  it("has status, machine, duration, exit code and session link", () => {
    const md = buildReport(base);
    expect(md).toContain("### Run on TestMu Embody: e2e");
    expect(md).toContain("| Status | ✅ Passed |");
    expect(md).toContain("| Machine | `ubuntu` |");
    expect(md).toContain("| Duration | 1m 28s |");
    expect(md).toContain("| Exit code | `0` |");
    expect(md).toContain("[lse-1](https://embody.lambdatest.com/sessions?session=lse-1)");
  });

  it("links uploaded artifacts and names the others", () => {
    const md = buildReport({
      ...base,
      artifacts: [
        { name: "embody-e2e", count: 3, url: "https://github.com/o/r/actions/runs/1/artifacts/9" },
        { name: "embody-e2e-recording" },
      ],
    });
    expect(md).toContain("[embody-e2e (3 files)](https://github.com/o/r/actions/runs/1/artifacts/9)");
    expect(md).toContain("| Artifact | embody-e2e-recording |");
  });

  it("shows the error and no exit code when the run never finished", () => {
    const md = buildReport({ ...base, exitCode: null, leaseId: undefined, error: "INSUFFICIENT_CREDITS | top up" });
    expect(md).toContain("❌ Did not run");
    expect(md).not.toContain("Exit code");
    expect(md).not.toContain("Embody session");
    expect(md).toContain("**Error:** INSUFFICIENT_CREDITS \\| top up");
  });

  it("starts with the marker and ends with the run link when given", () => {
    const marker = commentMarker("embody-e2e");
    const md = buildReport({ ...base, marker, runUrl: "https://github.com/o/r/actions/runs/1" });
    expect(md.startsWith(marker)).toBe(true);
    expect(md).toContain("[View the workflow run](https://github.com/o/r/actions/runs/1)");
  });
});

describe("pullRequestNumber", () => {
  it("reads pull_request events only", () => {
    expect(pullRequestNumber({ pull_request: { number: 7 } })).toBe(7);
    // On issue_comment the commit tested is the default branch, so no report goes on the PR.
    expect(pullRequestNumber({ issue: { number: 8, pull_request: {} } })).toBe(null);
    expect(pullRequestNumber({ issue: { number: 8 } })).toBe(null);
    expect(pullRequestNumber({ ref: "refs/heads/main" })).toBe(null);
    expect(pullRequestNumber(null)).toBe(null);
  });
});

function fakeGitHub(pages, { failWith } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body && JSON.parse(init.body), headers: init.headers });
    if (failWith) return { ok: false, status: failWith, json: async () => ({}) };
    const page = Number(new URL(url).searchParams.get("page") ?? 0);
    return { ok: true, status: 200, json: async () => (init.method ? {} : pages[page - 1] ?? []) };
  };
  return { calls, fetchImpl };
}

describe("upsertComment", () => {
  const args = { apiUrl: "https://api.github.com", repository: "o/r", number: 5, token: "t", marker: "<!-- m -->", body: "<!-- m -->\nhi" };

  it("creates a comment when none has the marker", async () => {
    const gh = fakeGitHub([[{ id: 1, body: "someone else" }]]);
    expect(await upsertComment({ ...args, fetchImpl: gh.fetchImpl })).toBe("created");
    const post = gh.calls.at(-1);
    expect(post.method).toBe("POST");
    expect(post.url).toBe("https://api.github.com/repos/o/r/issues/5/comments");
    expect(post.body).toEqual({ body: args.body });
    expect(post.headers.Authorization).toBe("Bearer t");
  });

  it("updates the comment with the marker, looking past the first page", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: "x" }));
    const gh = fakeGitHub([full, [{ id: 555, body: "<!-- m -->\nold", user: { type: "Bot" } }]]);
    expect(await upsertComment({ ...args, fetchImpl: gh.fetchImpl })).toBe("updated");
    const patch = gh.calls.at(-1);
    expect(patch.method).toBe("PATCH");
    expect(patch.url).toBe("https://api.github.com/repos/o/r/issues/comments/555");
  });

  it("ignores a marker someone else wrote", async () => {
    const gh = fakeGitHub([[{ id: 9, body: "<!-- m --> gotcha", user: { type: "User", login: "mallory" } }]]);
    expect(await upsertComment({ ...args, fetchImpl: gh.fetchImpl })).toBe("created");
  });

  it("keeps the marker inside its HTML comment", () => {
    expect(commentMarker("a --> <b>")).toBe("<!-- run-on-testmu-embody:a_--___b_ -->");
  });

  it("explains a 403", async () => {
    const gh = fakeGitHub([], { failWith: 403 });
    await expect(upsertComment({ ...args, fetchImpl: gh.fetchImpl })).rejects.toThrow(/pull-requests: write/);
  });
});
