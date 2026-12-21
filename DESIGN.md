# Run on TestMu Embody: GitHub Action design

Status: draft for review. Based on hands-on runs against the Embody MCP server on 2026-12-21 (Ubuntu lease: lease ready in 2 s, 113 Playwright tests in 58 s, whole flow 88 s, 0.6 credits for two test leases).

## What it does

A step in a user's GitHub workflow that:

1. Leases a TestMu Embody machine (Ubuntu by default).
2. Puts the repo's code on it at the commit being tested.
3. Runs the user's command, streaming its output into the Actions log.
4. Brings back the files the user names (a test summary, a JUnit file).
5. Records the screen and attaches the recording to the workflow run.
6. Writes a summary to the job page, and optionally comments on the PR.
7. Releases the machine, whatever happened.

The step passes or fails with the command's exit code.

## Usage

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: LambdaTest/embody-action@v1
        with:
          username: ${{ secrets.LT_USERNAME }}
          access-key: ${{ secrets.LT_ACCESS_KEY }}
          machine: ubuntu
          run: |
            npm ci
            CHROME_PATH=/usr/bin/google-chrome npx playwright test
          artifacts: results/**/summary.md
```

No `actions/checkout` step is needed: the code is fetched on the Embody machine, not on the GitHub runner.

## Inputs

| Input | Required | Default | Notes |
|---|---|---|---|
| `username` | yes | | TestMu AI username, from a secret |
| `access-key` | yes | | TestMu AI access key, from a secret. Masked in logs |
| `machine` | no | `ubuntu` | `ubuntu`, `macos`, `android-emulator`. Real phones have no shell (`exec`), so they are out of scope for v1 |
| `run` | yes | | Shell command(s) to run on the machine, from the repo root |
| `working-directory` | no | `.` | Relative to the repo root |
| `env` | no | | Multiline `KEY=VALUE` passed to the command. Values are sent as sensitive (kept out of Embody's logs) |
| `checkout` | no | `true` | Fetch the repo at `github.sha` onto the machine. `false`: the command does its own setup |
| `timeout-minutes` | no | `30` | Becomes the lease's lifetime (plus a margin), so a stuck job can't hold a machine for long |
| `artifacts` | no | | Paths or globs on the machine to bring back and upload as a workflow artifact |
| `summary-file` | no | | A Markdown file on the machine to show in the job summary and PR comment |
| `record` | no | `true` | Record the screen and upload the MP4 as a workflow artifact |
| `comment-on-pr` | no | `false` | Post or update one PR comment with the result. Needs `pull-requests: write` |

## Outputs

`exit-code`, `lease-id`, `passed` (`true`/`false`), `recording-artifact` (artifact name), `summary` (the `summary-file` contents, trimmed).

## How it works

**Talking to Embody.** The action is an MCP client of `https://embody-mcp.lambdatest.com/mcp` over Streamable HTTP, with `Authorization: Basic base64(username:access_key)`. That is the CI path Embody's AGENTS.md documents, and it worked in testing. Use the official `@modelcontextprotocol/sdk` client rather than hand-written JSON-RPC.

**Lease.** `lease_create {template, ttl_seconds, idle_timeout_seconds, labels: {github_repo, github_run_id, github_job}, name}`. Labels on every lease let the cleanup step and a later run find leases a crashed job left behind.

**Code on the machine.** With `checkout: true`:

```
git init -q repo && cd repo
git -c http.extraheader="AUTHORIZATION: basic <token>" fetch --depth 1 origin <github.sha>
git checkout -q FETCH_HEAD
```

- Public repos need no token.
- Private repos use the job's `GITHUB_TOKEN`, sent as a sensitive `exec` and passed with `-c` so it is never written into `.git/config`. The token is scoped to the repo and expires when the job ends.
- PRs from forks don't get the repo's secrets, so the action can't sign in to Embody there. It says so and skips, instead of failing obscurely.

**Running the command.** `exec` allows at most 600 s per call, and test suites can run longer. So the action:

1. Starts the command in the background (`nohup bash -c '<run>' > ~/embody-run.log 2>&1; echo $? > ~/embody-run.exit`).
2. Polls every few seconds with short `exec` calls: prints new lines of the log into the Actions log and checks whether the exit file exists.
3. Stops at `timeout-minutes`, marking the step failed as timed out.

This also gives live output, instead of everything arriving at the end.

**Bringing files back.** `file_transfer pull`, up to 256 KB inline per file (macOS can read larger files in parts). Globs are expanded on the machine with `exec`. Files are uploaded with `@actions/artifact`. Oversized files are skipped with a warning.

**Recording.** `record start` before the command and `record stop` after. The MP4 is downloaded from `embody-api.lambdatest.com` with the same Basic auth (it returns 401 without it), then uploaded as a workflow artifact. The Embody dashboard link only works for the account owner, so it goes in the job summary, not the PR comment.

**Summary and PR comment.** The job summary (`$GITHUB_STEP_SUMMARY`) always gets the result, the machine, the duration, the credits used and the `summary-file`. With `comment-on-pr`, one comment per job is created or updated, found by a hidden marker.

**Cleanup.** A `post:` step releases every lease that has this run's labels. It runs when the step fails, and should run when the job is cancelled (to be confirmed in testing). As a backstop, the lease's TTL and idle timeout end it on Embody's side anyway.

**Never spend money.** The action never calls `buy_credits`, `subscribe_plan`, `cancel_plan` or `set_billing_details`. On `INSUFFICIENT_CREDITS` it fails with a clear message.

## Machines in v1

| Machine | Status | Notes |
|---|---|---|
| `ubuntu` | Tested | Ubuntu 24.04, 4 CPUs, 7.8 GB RAM; Node 22, npm, git, Python 3.12, Google Chrome. No `sudo`, no Docker |
| `macos` | Not yet tested | Xcode, iOS Simulator. Slower to lease, 1.5 credits/min |
| `android-emulator` | Not yet tested | Has `exec`; check what a "command" means there |

## Build

- JavaScript action (`runs.using: node24`, with `main` and `post`), bundled with `@vercel/ncc` into `dist/` so it has no install step. The same shape as `kane-cli-run`.
- Dependencies: `@actions/core`, `@actions/github`, `@actions/artifact`, `@modelcontextprotocol/sdk`.
- Tests: unit tests with a fake MCP client (like the router tests in the Netlify extension), plus a workflow in a separate test repo that runs it against the real service.
- Marketplace: `action.yml` at the root of its own repo, no workflow files in that repo.

## Open questions for the Embody team

1. **Ownership and name.** Should this live in `LambdaTest/embody-action`, or as an `embody run` command in the `@testmuai/embody` CLI with a thin action around it? Is anything like it planned?
2. **API for CI.** Is MCP the supported way for non-agent clients, or is there (or will there be) a REST API? `embody-api.lambdatest.com/v1` serves recordings, so one may exist.
3. **Shareable recordings.** Can a recording get an expiring public link, so PR reviewers can watch it without TestMu credentials?
4. **Parallel sessions.** A Free account has one. How should a matrix of jobs behave: queue, or fail fast?
5. **Tokens on leases.** Is sending a short-lived `GITHUB_TOKEN` to a lease (as a sensitive `exec`) acceptable to the security team?
6. **Machine software.** Will the Ubuntu image keep Chrome, Node and git pre-installed? Can users get `sudo` or Docker?
