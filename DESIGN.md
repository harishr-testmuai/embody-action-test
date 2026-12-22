# Run on TestMu Embody: design and handover

Status: working prototype, tested on Ubuntu locally and on GitHub Actions (2026-12-22). Inputs, outputs, examples and limits are in [README.md](README.md). This file covers how it works and what the Embody team should decide.

## Where it fits

The Embody team confirmed that Embody machines can be used *from* a GitHub runner today, while Embody *as* a GitHub runner (a self-hosted runner replacement) is being scoped. This action is the first: the job runs on GitHub's runner and borrows an Embody machine for one step. The two can coexist: the action suits teams that keep their own runners and want an Embody machine for a single step, or a matrix of them.

## How it works

**Talking to Embody.** The action is an MCP client of `https://embody-mcp.lambdatest.com/mcp` (Streamable HTTP, official `@modelcontextprotocol/sdk`), with `Authorization: Basic base64(username:access_key)`. It uses `structuredContent` from tool results, and maps tool errors to `EmbodyError` with the code (for example `INSUFFICIENT_CREDITS`). Every call sets its own timeout: the SDK's 60-second default would cut long `exec` calls short.

**Lease.** `lease_create` with the template, `ttl_seconds = timeout + 10 min` (at most 6 h, so `timeout-minutes` is capped at 350), a 10-minute idle timeout, a name (`repo #run job`) and labels (`source=github-action`, `github_repository`, `github_run_id`, `github_run_attempt`, `github_job`, and `embody_step`, a random ID per use of the action, because matrix legs share all the others). It waits up to 15 minutes for a queued lease, then fails. When every parallel session of the account is in use (`CONCURRENCY_LIMIT_REACHED`, common when several jobs of one run start together), it asks again every 20 seconds for up to 15 minutes. Plans can cap leases lower (a free account: 30 minutes); Embody then refuses the TTL with "ttl_seconds must be between 60 and N", and the action leases again with N and cuts the command's timeout to N minus 10 minutes, with a warning. (`lease_extend` exists, but is capped by the same plan limit, so it adds nothing here.)

**Code on the machine.** With `checkout: true`: `git init`, `git fetch --depth 1 origin <sha>`, `git checkout FETCH_HEAD`. `GIT_TERMINAL_PROMPT=0`, so git never waits for input. For private repositories only, the job's `GITHUB_TOKEN` is passed as a sensitive `exec` env var and handed to git as `http.extraheader` through `GIT_CONFIG_COUNT/KEY/VALUE` variables, so it is never on a command line (visible in `ps`) or in `.git/config`. Whether the repository is private comes from the event payload; when unknown, it assumes private.

**Running the command.** `exec` allows 600 s per call and caps output at 20,000 characters, and suites run longer. So the command is pushed as `cmd.sh` and started detached in its own process group: `setsid`, or job control (`set -m`) where `setsid` is missing, as on macOS. The wrapper writes its pid, runs `bash -eo pipefail cmd.sh > out.log 2>&1` (like a GitHub `run:` step) and writes the exit code. A missing `working-directory` fails the start at once; a command that hasn't written its pid within a minute fails the step.

The action then polls with short, sensitive `exec` calls (retried up to 5 times) that return whether it started, the exit code if there is one, then the log size, and the next 15,000 bytes of log, streaming new lines into the Actions log. The exit file is read before the size, so once the exit is seen the size is final and no last lines are lost. At `timeout-minutes` it stops the whole process group (TERM, then KILL) and fails with 124. Afterwards `~/embody-run` (the script and its output) is deleted from the machine.

**Files.** Globs are matched on the runner against a `find` listing from the machine: one search per base folder, with `-maxdepth` when the pattern has no `**`, `node_modules` and `.git` pruned, at most 5,000 entries (with a warning past that). Paths with `..` or a leading `/` are refused, and nothing is written outside the destination folder. `file_transfer pull` returns up to 256 KB inline; bigger files are split on the machine into 192 KB parts (`split -b`, which works on Linux and macOS), pulled in parts, joined and size-checked, up to 20 MB. Uploads use `@actions/artifact`; the MP4 uses `skipArchive`.

**Recording.** `record start` before the command, `record stop` after. The MP4 URL (on `embody-api.lambdatest.com`) needs the same Basic auth, so the action downloads only from exactly that host over HTTPS, refuses redirects, and gives up after 5 minutes. The recording and files are collected even when the run fails.

**Report.** `src/report.js` builds one Markdown table for the job summary and the PR comment. The PR comment carries a hidden marker per `artifact-name`, so later runs update it instead of adding new ones; only a comment written by a bot is updated, so nobody can hijack it by pasting the marker. Comments are posted on `pull_request` events only. The report contains no command output: GitHub masks secrets in logs but not in summaries or comments. Error messages are shown with the key, token and `secret-env` values replaced by `***`.

**Cleanup.** The main step releases the lease right after the command, before uploading. The `post` step releases the saved lease if that failed, plus any active lease with this step's labels (including `embody_step`, so it never touches another step's or matrix leg's machine). Neither fails the job.

**Fork pull requests.** They get no secrets, so the step is skipped with a warning instead of failing.

**Money.** The action never calls `buy_credits`, `subscribe_plan`, `cancel_plan` or `set_billing_details`.

**Secrets.** The access key, the Basic value, the token and every `secret-env` value are registered with `core.setSecret` (plain `env` values are not, so `WORKERS=4` doesn't mask every "4" in the log). Locally (outside Actions) that prints `::add-mask::<value>`, so local test runs must filter those lines.

## What was learned in testing

- An Ubuntu lease is ready in about 2 seconds. The Playwright sample (113 tests, headed, 4 workers) takes about a minute on the machine; the whole step about 1m 20s.
- A free account has one parallel session: the test workflow's four Embody jobs, started together, were refused with `CONCURRENCY_LIMIT_REACHED`. The action now waits for a free session.
- Leases on a free account are capped at 30 minutes, not Embody's 6-hour maximum. The first version asked for `timeout-minutes` + 10 minutes, so its own default (30) failed on free accounts; earlier tests had passed only because they used 5 and 15 minutes. Found in the final real run.
- Playwright's `report.json` for 113 tests is 373 KB, over the 256 KB pull limit. The error message suggested the split-and-pull workaround, which is now built in. A signed-URL route for large files (which the error says is "not available yet") would make this simpler.
- `action.yml` must be valid YAML for the runner: an unquoted `: ` inside a description broke the manifest on GitHub, which local runs can't catch. Validate it with a YAML parser before releasing.
- An independent code review before handover found, among others: matrix legs releasing each other's machines, startup failures that waited for the full timeout, the SDK's 60-second call limit, a race that could drop the last log lines, and a missing `pipefail`. All are fixed and covered by unit tests and by `.github/workflows/test.yml`.

## Decisions for the Embody team

1. **Home and name.** Which repository should own it (for example under the LambdaTest org), and what should it be called? The current name is "Run on TestMu Embody". Marketplace needs `action.yml` at the root of a public repository and a unique name.
2. **Relation to the runner offering.** Keep the action alongside the runner replacement once that ships, or fold it in? It still covers teams that want Embody for one step only.
3. **API for CI.** Is MCP the supported way for non-agent clients like this one, or will there be a REST API? `embody-api.lambdatest.com/v1` serves recordings, so one may exist.
4. **Large files.** Is a signed-URL route for `file_transfer pull` planned? It would replace the split-and-join.
5. **Shareable recordings.** Can a recording get an expiring public link, so PR reviewers can watch it without TestMu credentials? Today the recording is attached as a workflow artifact, and the dashboard link works only for the account owner.
6. **Parallel sessions.** A matrix larger than the plan's parallel sessions now waits for a free session (up to 15 minutes), so on a free account (one session) jobs run one after another. Is that the behaviour you want, or should it fail fast?
7. **Tokens on leases.** Is sending a short-lived `GITHUB_TOKEN` to a lease as a sensitive `exec` env var acceptable to the security team?
8. **Machine images.** Will the Ubuntu image keep Chrome, Node and git? Will users get `sudo` or Docker?
9. **Other machines.** macOS, iOS Simulator and Android emulator are accepted by the action but not tested. Which should v1 support?
10. **License.** `package.json` says `UNLICENSED` for now. Which license should it carry if it is made public?

## Left to do before a v1 release

- Test macOS, iOS Simulator and Android emulator machines.
- Test a cancelled job (the `post` step should release the lease).
- Choose a license (decision 10).
- Move to its final repository, tag `v1.0.0` and a moving `v1` tag, and publish to the Marketplace.
- Keep `.github/workflows/test.yml` (or move it to a separate test repository if Marketplace review objects), with `LT_USERNAME` and `LT_ACCESS_KEY` secrets.
