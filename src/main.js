// Entry point: reads the inputs, runs the command on Embody, sets outputs, and releases the lease.
// The post step (post.js) releases anything left behind, for example when the job is cancelled.
import fs from "node:fs";
import * as core from "@actions/core";
import { EmbodyClient, basicAuth } from "./embody.js";
import { parseEnv, runOnEmbody } from "./run.js";
import { runLabels } from "./labels.js";

function repoFromEnvironment() {
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const repository = process.env.GITHUB_REPOSITORY;
  let isPrivate = true; // when unknown, assume private so the token is sent
  try {
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (typeof event?.repository?.private === "boolean") isPrivate = event.repository.private;
  } catch {
    // no event file: keep the default
  }
  return {
    url: `${server}/${repository}.git`,
    sha: process.env.GITHUB_SHA,
    token: core.getInput("token"),
    isPrivate,
  };
}

async function main() {
  const username = core.getInput("username", { required: true });
  const accessKey = core.getInput("access-key", { required: true });
  core.setSecret(accessKey);
  core.setSecret(basicAuth(username, accessKey).slice("Basic ".length));
  const token = core.getInput("token");
  if (token) core.setSecret(token);

  const env = parseEnv(core.getInput("env"));
  for (const value of Object.values(env)) if (value) core.setSecret(value);

  const timeoutMinutes = Number(core.getInput("timeout-minutes") || "30");
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) throw new Error("timeout-minutes must be a positive number");

  const labels = runLabels();
  core.saveState("labels", JSON.stringify(labels));

  const client = new EmbodyClient({ username, accessKey });
  let leaseId = null;
  try {
    const result = await runOnEmbody({
      client,
      machine: core.getInput("machine") || "ubuntu",
      command: core.getInput("run", { required: true }),
      workingDirectory: core.getInput("working-directory") || ".",
      env,
      checkout: core.getBooleanInput("checkout"),
      repo: repoFromEnvironment(),
      timeoutMinutes,
      labels,
      name: `${process.env.GITHUB_REPOSITORY ?? "local"} #${process.env.GITHUB_RUN_NUMBER ?? "0"} ${process.env.GITHUB_JOB ?? ""}`.trim(),
      onLease: (lease) => {
        leaseId = lease.lease_id;
        core.saveState("lease_id", leaseId);
        core.setOutput("lease-id", leaseId);
      },
      log: {
        info: (m) => core.info(`[embody] ${m}`),
        warning: (m) => core.warning(m),
        output: (line) => core.info(line),
      },
    });

    const exitCode = result.timedOut ? 124 : result.exitCode;
    core.setOutput("exit-code", String(exitCode));
    core.setOutput("passed", String(exitCode === 0));
    if (result.timedOut) core.setFailed(`The command timed out after ${timeoutMinutes} minutes.`);
    else if (exitCode !== 0) core.setFailed(`The command exited with ${exitCode}.`);
  } finally {
    if (leaseId) {
      try {
        await client.leaseRelease(leaseId);
        core.saveState("released", "true");
        core.info(`[embody] Released ${leaseId}.`);
      } catch (error) {
        core.warning(`Could not release ${leaseId} (the post step will try again): ${error.message}`);
      }
    }
    await client.close();
  }
}

main().catch((error) => {
  core.setOutput("passed", "false");
  core.setFailed(error instanceof Error ? error.message : String(error));
});
