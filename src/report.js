// Reporting: the job summary on the run page and the optional pull request comment.
// The functions that build text are pure so they can be tested without GitHub.

/** Hidden marker that lets a later run find and update its own comment. The name is reduced to safe characters so it can't close the HTML comment. */
export const commentMarker = (artifactName) =>
  `<!-- run-on-testmu-embody:${String(artifactName).replace(/[^A-Za-z0-9._-]/g, "_")} -->`;

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  return m ? `${m}m ${s % 60}s` : `${s}s`;
}

/** One line for the status: passed, failed with code, or timed out. */
export function statusText({ exitCode, timedOut, error }) {
  if (error) return "❌ Did not run";
  if (timedOut) return "⏱️ Timed out";
  return exitCode === 0 ? "✅ Passed" : `❌ Failed (exit code ${exitCode})`;
}

const escapeCell = (s) => String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/**
 * Markdown report, used for both the job summary and the PR comment.
 * Deliberately has no command output in it: the summary is not masked by GitHub,
 * so output could leak secret values passed through `env`.
 *
 * @param {object} r
 * @param {string} r.title          Heading, e.g. "Run on TestMu Embody: e2e"
 * @param {string} r.machine
 * @param {number|null} r.exitCode
 * @param {boolean} r.timedOut
 * @param {string} [r.error]        Set when the run failed before the command finished
 * @param {number} r.durationSeconds
 * @param {string} [r.leaseId]
 * @param {string} [r.dashboardUrl]
 * @param {string} [r.runUrl]       Link to the workflow run
 * @param {{name:string,url?:string,count?:number}[]} [r.artifacts]
 * @param {string} [r.marker]       Hidden marker, for PR comments
 */
export function buildReport(r) {
  const rows = [
    ["Status", statusText(r)],
    ["Machine", `\`${r.machine}\``],
    ["Duration", formatDuration(r.durationSeconds)],
  ];
  if (!r.error && r.exitCode !== null && r.exitCode !== undefined) rows.push(["Exit code", `\`${r.exitCode}\``]);
  if (r.leaseId) {
    rows.push(["Embody session", r.dashboardUrl ? `[${r.leaseId}](${r.dashboardUrl})` : `\`${r.leaseId}\``]);
  }
  for (const a of r.artifacts ?? []) {
    const label = a.count ? `${a.name} (${a.count} file${a.count === 1 ? "" : "s"})` : a.name;
    rows.push(["Artifact", a.url ? `[${label}](${a.url})` : label]);
  }

  const lines = [];
  if (r.marker) lines.push(r.marker);
  lines.push(`### ${r.title}`, "", "| | |", "|---|---|");
  for (const [k, v] of rows) lines.push(`| ${k} | ${escapeCell(v)} |`);
  if (r.error) lines.push("", `**Error:** ${escapeCell(r.error)}`);
  if (r.runUrl) lines.push("", `[View the workflow run](${r.runUrl})`);
  return lines.join("\n") + "\n";
}

/**
 * The pull request number for this event, or null when the run is not for a PR. Only events that
 * carry the pull request itself count: on issue_comment the commit tested is the default branch,
 * so a report there would look like a result for the PR's code.
 */
export function pullRequestNumber(event) {
  const n = event?.pull_request?.number;
  return Number.isInteger(n) ? n : null;
}

/** True for a comment this action may update: it has the marker and a bot (the job's token) wrote it. */
export const isOwnComment = (comment, marker) =>
  typeof comment?.body === "string" && comment.body.includes(marker) && comment.user?.type === "Bot";

/**
 * Creates the PR comment, or updates the one an earlier run left (found by its marker).
 * Uses plain fetch so the action needs no GitHub client library.
 * @returns {Promise<"created"|"updated">}
 */
export async function upsertComment({ apiUrl, repository, number, token, body, marker, fetchImpl = fetch }) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "run-on-testmu-embody",
  };
  const base = `${apiUrl}/repos/${repository}/issues`;

  const request = async (url, init = {}) => {
    const res = await fetchImpl(url, { ...init, headers: { ...headers, ...(init.body ? { "Content-Type": "application/json" } : {}) } });
    if (!res.ok) {
      const hint = res.status === 403 || res.status === 404 ? " (the token may lack pull-requests: write, or this is a fork PR)" : "";
      throw new Error(`GitHub API ${res.status}${hint}`);
    }
    return res.json();
  };

  // Look through the comments for ours, newest pages included (up to 10 pages of 100).
  let existing = null;
  for (let page = 1; page <= 10 && !existing; page++) {
    const comments = await request(`${base}/${number}/comments?per_page=100&page=${page}`);
    existing = comments.find((c) => isOwnComment(c, marker)) ?? null;
    if (comments.length < 100) break;
  }

  if (existing) {
    await request(`${base}/comments/${existing.id}`, { method: "PATCH", body: JSON.stringify({ body }) });
    return "updated";
  }
  await request(`${base}/${number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
  return "created";
}
