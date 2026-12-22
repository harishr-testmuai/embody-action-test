// Post step: runs after the job's steps, including when the run step failed or the job
// was cancelled. Releases any lease this step created that is still active. Never fails the job.
import * as core from "@actions/core";
import { EmbodyClient } from "./embody.js";
import { hasLabels } from "./labels.js";

async function post() {
  const username = core.getInput("username");
  const accessKey = core.getInput("access-key");
  if (!username || !accessKey) return;
  core.setSecret(accessKey);

  const leaseId = core.getState("lease_id");
  const released = core.getState("released") === "true";
  const labels = JSON.parse(core.getState("labels") || "{}");
  if (released && !Object.keys(labels).length) return;

  const client = new EmbodyClient({ username, accessKey });
  try {
    const toRelease = new Set();
    if (leaseId && !released) toRelease.add(leaseId);
    if (labels.embody_step) {
      // Also a lease this step created but never recorded, for example if it crashed right after
      // lease_create. Matching on embody_step keeps other steps' and matrix legs' leases safe.
      const { leases = [] } = await client.leaseGet({});
      for (const lease of leases) {
        if (lease.state !== "ended" && hasLabels(lease, labels)) toRelease.add(lease.lease_id);
      }
    }
    for (const id of toRelease) {
      try {
        const result = await client.leaseRelease(id);
        core.info(`[embody] Released ${id}${result.already_ended ? " (it had already ended)" : ""}.`);
      } catch (error) {
        core.warning(`Could not release ${id}: ${error.message}. It ends by itself when its time limit passes.`);
      }
    }
  } finally {
    await client.close();
  }
}

post().catch((error) => core.warning(`Embody cleanup: ${error.message}`));
