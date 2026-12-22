// Entry point: reads the inputs, runs the command on Embody, sets outputs, and releases the lease.
// The post step (post.js) releases anything left behind, for example when the job is cancelled.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "@actions/core";
import { DefaultArtifactClient } from "@actions/artifact";
import { parsePatterns } from "./collect.js";
import { EmbodyClient, basicAuth } from "./embody.js";
import { parseEnv, runOnEmbody } from "./run.js";
import { runLabels } from "./labels.js";
import { maskSecrets } from "./util.js";
import { buildReport, commentMarker, pullRequestNumber, upsertComment } from "./report.js";

function readEvent() {
  try {
    return JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return null;
  }
}

function repoFromEnvironment(event) {
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const repository = process.env.GITHUB_REPOSITORY;
  let isPrivate = true; // when unknown, assume private so the token is sent
  if (typeof event?.repository?.private === "boolean") isPrivate = event.repository.private;
  return {
    url: `${server}/${repository}.git`,
    sha: process.env.GITHUB_SHA,
    token: core.getInput("token"),
    isPrivate,
  };
}

function runUrl() {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = process.env;
  return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
}

/**
 * Attaches files to the workflow run. Outside GitHub Actions there is nowhere to upload, so it only logs.
 * @returns {Promise<{name:string,count:number,url?:string}|null>} what was attached, for the report
 */
async function upload(name, files, rootDirectory, options = {}) {
  if (!files.length) return null;
  if (!process.env.ACTIONS_RUNTIME_TOKEN) {
    core.info(`[embody] Not in GitHub Actions: kept ${files.length} file(s) in ${rootDirectory} instead of uploading "${name}".`);
    return null;
  }
  try {
    const { id, size } = await new DefaultArtifactClient().uploadArtifact(name, files, rootDirectory, options);
    core.info(`[embody] Attached "${name}" to this run (${Math.round((size ?? 0) / 1024)} KB, artifact ${id}).`);
    const run = runUrl();
    return { name, count: files.length, url: run && id ? `${run}/artifacts/${id}` : undefined };
  } catch (error) {
    core.warning(`Could not attach "${name}": ${error.message}`);
    return null;
  }
}

/** Writes the job summary and, if asked, the PR comment. Never fails the job. */
async function report(details, { summary, prComment, artifactName, token, event }) {
  const title = `Run on TestMu Embody: ${process.env.GITHUB_JOB || artifactName}`;
  if (summary && process.env.GITHUB_STEP_SUMMARY) {
    try {
      await core.summary.addRaw(buildReport({ ...details, title, runUrl: undefined })).write();
    } catch (error) {
      core.warning(`Could not write the job summary: ${error.message}`);
    }
  }
  if (!prComment) return;
  const number = pullRequestNumber(event);
  if (!number) {
    core.info("[embody] pr-comment is on, but this run is not for a pull request: no comment.");
    return;
  }
  if (!token) {
    core.warning("pr-comment is on, but there is no token to comment with.");
    return;
  }
  const marker = commentMarker(artifactName);
  try {
    const how = await upsertComment({
      apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
      repository: process.env.GITHUB_REPOSITORY,
      number,
      token,
      marker,
      body: buildReport({ ...details, title, runUrl: runUrl(), marker }),
    });
    core.info(`[embody] ${how === "created" ? "Commented on" : "Updated the comment on"} pull request #${number}.`);
  } catch (error) {
    core.warning(`Could not comment on pull request #${number}: ${error.message}`);
  }
}

/** True for a pull request from a fork: GitHub gives those runs no secrets. */
function isForkPullRequest(event) {
  const head = event?.pull_request?.head?.repo?.full_name;
  return Boolean(head && head !== event?.repository?.full_name);
}

async function main() {
  const event = readEvent();
  const username = core.getInput("username");
  const accessKey = core.getInput("access-key");
  if (!username || !accessKey) {
    if (isForkPullRequest(event)) {
      core.warning("Skipped: pull requests from forks get no secrets, so this step can't sign in to TestMu Embody.");
      core.setOutput("passed", "false");
      return;
    }
    throw new Error("username and access-key are required: pass them from repository secrets.");
  }
  const basic = basicAuth(username, accessKey).slice("Basic ".length);
  core.setSecret(accessKey);
  core.setSecret(basic);
  const token = core.getInput("token");
  if (token) core.setSecret(token);

  // `env` is for plain settings; `secret-env` values are masked in the log. Both go to the machine
  // as sensitive, so neither appears in Embody's logs.
  const secretEnv = parseEnv(core.getInput("secret-env"));
  for (const value of Object.values(secretEnv)) if (value) core.setSecret(value);
  const env = { ...parseEnv(core.getInput("env")), ...secretEnv };
  const secrets = [accessKey, basic, token, ...Object.values(secretEnv)];

  const timeoutMinutes = Number(core.getInput("timeout-minutes") || "30");
  const artifacts = parsePatterns(core.getInput("artifacts"));
  const record = core.getBooleanInput("record");
  const checkout = core.getBooleanInput("checkout");
  const artifactName = core.getInput("artifact-name") || `embody-${process.env.GITHUB_JOB || "run"}`;
  const destDir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "embody-"));

  const eventName = process.env.GITHUB_EVENT_NAME;
  if (checkout && (eventName === "pull_request_target" || eventName === "issue_comment")) {
    core.warning(
      `On ${eventName}, the commit fetched is ${process.env.GITHUB_SHA?.slice(0, 12)} (the base branch), not the pull request's code.`,
    );
  }

  const labels = runLabels();
  core.saveState("labels", JSON.stringify(labels));

  const machine = core.getInput("machine") || "ubuntu";
  const reportOptions = {
    summary: core.getBooleanInput("summary"),
    prComment: core.getBooleanInput("pr-comment"),
    artifactName,
    token,
    event,
  };
  const startedAt = Date.now();
  const details = { machine, exitCode: null, timedOut: false, artifacts: [] };

  const client = new EmbodyClient({ username, accessKey });
  let leaseId = null;
  const release = async () => {
    if (!leaseId) return;
    try {
      await client.leaseRelease(leaseId);
      core.saveState("released", "true");
      core.info(`[embody] Released ${leaseId}.`);
      leaseId = null;
    } catch (error) {
      core.warning(`Could not release ${leaseId} (the post step will try again): ${error.message}`);
    }
  };

  let result = null;
  let failure = null;
  try {
    result = await runOnEmbody({
      client,
      machine,
      command: core.getInput("run", { required: true }),
      workingDirectory: core.getInput("working-directory") || ".",
      env,
      checkout,
      repo: repoFromEnvironment(event),
      timeoutMinutes,
      labels,
      name: `${process.env.GITHUB_REPOSITORY ?? "local"} #${process.env.GITHUB_RUN_NUMBER ?? "0"} ${process.env.GITHUB_JOB ?? ""}`.trim(),
      onLease: (lease) => {
        leaseId = lease.lease_id;
        details.leaseId = leaseId;
        details.dashboardUrl = lease.dashboard_url;
        core.saveState("lease_id", leaseId);
        core.setOutput("lease-id", leaseId);
      },
      log: {
        info: (m) => core.info(`[embody] ${m}`),
        warning: (m) => core.warning(m),
        output: (line) => core.info(line),
      },
      record,
      artifacts,
      destDir,
    });
  } catch (error) {
    failure = error;
  }

  try {
    // Release first, then upload: the machine isn't needed for the upload.
    await release();

    // Files and the recording are attached even when the run failed: that's when they matter most.
    const collected = result ?? failure?.partial ?? { files: [], recordingPath: null };
    const filesDir = path.join(destDir, "files");
    if (collected.files.length) {
      core.setOutput("results-dir", filesDir);
      const uploaded = await upload(artifactName, collected.files.map((f) => path.join(filesDir, f)), filesDir);
      if (uploaded) details.artifacts.push(uploaded);
    }
    if (collected.recordingPath) {
      core.setOutput("recording-path", collected.recordingPath);
      const uploaded = await upload(`${artifactName}-recording`, [collected.recordingPath], path.dirname(collected.recordingPath), {
        skipArchive: true,
      });
      if (uploaded) details.artifacts.push(uploaded);
    }

    if (failure) {
      let message = failure instanceof Error ? failure.message : String(failure);
      if (failure?.code === "INSUFFICIENT_CREDITS") {
        message += " Add credits to your TestMu AI account: this action never buys them.";
      }
      details.error = maskSecrets(message, secrets).slice(0, 500);
      core.setOutput("passed", "false");
      core.setFailed(message);
    } else {
      const exitCode = result.timedOut ? 124 : result.exitCode;
      Object.assign(details, { exitCode, timedOut: result.timedOut, dashboardUrl: result.dashboardUrl ?? details.dashboardUrl });
      core.setOutput("exit-code", String(exitCode));
      core.setOutput("passed", String(exitCode === 0));
      if (result.timedOut) core.setFailed(`The command timed out after ${Math.round(result.timeoutSeconds / 60)} minutes.`);
      else if (exitCode !== 0) core.setFailed(`The command exited with ${exitCode}.`);
    }
  } finally {
    await release();
    await client.close();
  }
  details.durationSeconds = (Date.now() - startedAt) / 1000;
  await report(details, reportOptions);
}

main().catch((error) => {
  core.setOutput("passed", "false");
  core.setFailed(error instanceof Error ? error.message : String(error));
});
