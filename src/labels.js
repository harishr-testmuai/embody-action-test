// Labels put on every lease this job creates, so the post step (and a later run)
// can find leases a crashed or cancelled job left behind.
export function runLabels(environment = process.env) {
  return {
    source: "github-action",
    github_repository: environment.GITHUB_REPOSITORY ?? "",
    github_run_id: environment.GITHUB_RUN_ID ?? "",
    github_run_attempt: environment.GITHUB_RUN_ATTEMPT ?? "",
    github_job: environment.GITHUB_JOB ?? "",
  };
}

/** True when a lease carries all of `labels`. */
export const hasLabels = (lease, labels) =>
  Object.entries(labels).every(([k, v]) => (lease.labels ?? {})[k] === v);
