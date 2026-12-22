// Labels put on every lease this step creates, so the post step can find a lease a crashed or
// cancelled step left behind. `embody_step` is unique to each use of the action: matrix legs share
// the repository, run and job id, so without it one leg's cleanup would release another leg's machine.
import { randomUUID } from "node:crypto";

export function runLabels(environment = process.env, stepId = randomUUID()) {
  return {
    source: "github-action",
    github_repository: environment.GITHUB_REPOSITORY ?? "",
    github_run_id: environment.GITHUB_RUN_ID ?? "",
    github_run_attempt: environment.GITHUB_RUN_ATTEMPT ?? "",
    github_job: environment.GITHUB_JOB ?? "",
    embody_step: stepId,
  };
}

/** True when a lease carries all of `labels`. */
export const hasLabels = (lease, labels) =>
  Object.entries(labels).every(([k, v]) => (lease.labels ?? {})[k] === v);
