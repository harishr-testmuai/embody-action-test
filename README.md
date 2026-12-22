# Run on TestMu Embody

A GitHub Action that runs a command on a [TestMu Embody](https://www.testmuai.com/embody/) machine and brings the result back into your workflow.

In one step it:

1. Leases an Embody machine (Ubuntu by default).
2. Fetches your repository onto it at the commit being tested.
3. Runs your command, streaming its output into the Actions log.
4. Brings back the files you name and attaches them to the workflow run.
5. Records the machine's screen and attaches the video.
6. Writes a report to the job summary, and optionally comments on the pull request.
7. Releases the machine, whatever happened.

The step passes or fails with your command's exit code.

> **Status:** working prototype, tested end to end on Ubuntu (see [Tested](#tested)). Its final home and name are still to be decided, so the examples use `OWNER/REPO@v1`.

## Quick start

1. Add two repository secrets (Settings → Secrets and variables → Actions → Secrets): `LT_USERNAME` (your TestMu AI username) and `LT_ACCESS_KEY` (your access key).
2. Add a step:

```yaml
permissions:
  contents: read

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: OWNER/REPO@v1
        with:
          username: ${{ secrets.LT_USERNAME }}
          access-key: ${{ secrets.LT_ACCESS_KEY }}
          run: |
            npm ci
            CHROME_PATH=/usr/bin/google-chrome npx playwright test
          artifacts: test-results/**/*.xml
```

No `actions/checkout` step is needed: the code is fetched on the Embody machine, not on the GitHub runner.

## Examples

### A Playwright suite, with a report on the pull request

```yaml
permissions:
  contents: read
  pull-requests: write   # only needed for pr-comment

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - id: embody
        uses: OWNER/REPO@v1
        with:
          username: ${{ secrets.LT_USERNAME }}
          access-key: ${{ secrets.LT_ACCESS_KEY }}
          run: |
            npm ci
            npx playwright test --reporter=list,json
          env: |
            CHROME_PATH=/usr/bin/google-chrome
            PLAYWRIGHT_JSON_OUTPUT_NAME=results/report.json
          secret-env: |
            TEST_USER_PASSWORD=${{ secrets.TEST_USER_PASSWORD }}
          artifacts: results/report.json
          pr-comment: "true"
          timeout-minutes: "20"
      - if: always()
        run: echo "Embody lease ${{ steps.embody.outputs.lease-id }} exited with ${{ steps.embody.outputs.exit-code }}"
```

### A private repository

Nothing extra: the machine fetches the code with the job's `GITHUB_TOKEN`. Set `permissions: contents: read` (plus `pull-requests: write` only if you use `pr-comment`), so the token that reaches the machine can do no more than that. It is sent as a sensitive value, handed to git through environment variables (never on a command line or in `.git/config`), and expires when the job ends.

### Your own setup instead of a checkout

```yaml
      - uses: OWNER/REPO@v1
        with:
          username: ${{ secrets.LT_USERNAME }}
          access-key: ${{ secrets.LT_ACCESS_KEY }}
          checkout: "false"
          run: |
            git clone --depth 1 https://github.com/LambdaTest/Embody-Playwright-Sample sample
            cd sample && npm ci && CHROME_PATH=/usr/bin/google-chrome ./run.sh --headed
          artifacts: sample/results/**/summary.md
```

### Several jobs in one run

Give each use its own `artifact-name`, so the uploads don't collide:

```yaml
    strategy:
      matrix:
        project: [desktop-chromium, mobile-chromium]
    steps:
      - uses: OWNER/REPO@v1
        with:
          username: ${{ secrets.LT_USERNAME }}
          access-key: ${{ secrets.LT_ACCESS_KEY }}
          run: npm ci && npx playwright test --project=${{ matrix.project }}
          artifact-name: embody-${{ matrix.project }}
```

Each job leases its own machine. If the account has fewer parallel Embody sessions than the run has jobs (a free account has one), the extra jobs wait for a session to come free, up to 15 minutes, so they run one after another. Legs never touch each other's machines: every use of the action labels its lease with its own ID, and cleanup releases only that.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `username` | yes | | Your TestMu AI username. Pass it from a secret. |
| `access-key` | yes | | Your TestMu AI access key. Pass it from a secret. Masked in logs. |
| `machine` | no | `ubuntu` | Embody template: `ubuntu`, `macos-sequoia`, `macos-tahoe`, `macos-goldengate`, `ios-simulator`, `android-emulator`. Real phones can't run shell commands, so they aren't supported. |
| `run` | yes | | Command(s) to run, from the repository root. Runs with `bash -eo pipefail`, like a GitHub `run:` step: it stops at the first failing command, including inside a pipe. |
| `working-directory` | no | `.` | Where to run the command, relative to the repository root. |
| `env` | no | | Environment variables for plain settings, one `KEY=VALUE` per line. |
| `secret-env` | no | | Environment variables holding secrets, one `KEY=VALUE` per line. Values are masked in the Actions log. |
| `checkout` | no | `true` | Fetch this repository at the commit being tested onto the machine. `false` if your command sets itself up. |
| `token` | no | `github.token` | Token used to fetch a private repository, and for `pr-comment`. |
| `timeout-minutes` | no | `30` | Longest the command may run, at most 350. On plans with shorter leases (a free account: 30 minutes) it is cut to fit, with a warning. After that the command and everything it started are stopped, the step fails with exit code 124, and the machine is released. |
| `artifacts` | no | | Files to bring back, one path or glob per line, relative to `working-directory`. `*` and `?` match within one folder, `**` across folders; wildcards also match dotfiles, and other characters are literal. Up to 50 files, 20 MB each. |
| `record` | no | `true` | Record the screen while the command runs and attach the MP4 to the run. |
| `artifact-name` | no | `embody-<job>` | Name of the files artifact. The recording is `<artifact-name>-recording`. |
| `summary` | no | `true` | Write a report to the job summary. |
| `pr-comment` | no | `false` | On `pull_request` runs, post the report as a comment and update it on later runs. Needs `pull-requests: write`. Only a comment the job's bot wrote is ever updated. |

## Outputs

| Output | What it holds |
|---|---|
| `exit-code` | The command's exit code (124 if it timed out). |
| `passed` | `true` if the exit code was 0, otherwise `false`. |
| `lease-id` | The Embody lease the command ran on. |
| `results-dir` | Folder on the runner with the files brought back, for later steps. |
| `recording-path` | Path on the runner of the screen recording. |

## The report

The job summary and the PR comment show the same table: status, machine, duration, exit code, a link to the Embody session (viewable by the account owner), and links to the artifacts. The PR comment also links to the workflow run.

The report never includes the command's output: GitHub masks secrets in logs, but not in summaries or comments. The full output is in the Actions log, where it is masked. If the step fails before the command finishes, the error message is shown, with the access key, the token and `secret-env` values replaced by `***`.

Both `env` and `secret-env`, and the command's output, are sent to Embody as sensitive, so they stay out of Embody's logs. The command script and its output are deleted from the machine before it is released.

## Limits

- **Machines.** Only `ubuntu` has been tested. The Ubuntu image has Node 22, npm, git, Python 3.12 and Google Chrome (`/usr/bin/google-chrome`, display `:50`), 4 CPUs and 7.8 GB RAM. No `sudo` and no Docker.
- **Time.** The lease lasts `timeout-minutes` plus 10 minutes for checkout and results, within what the account's plan allows: up to 6 hours, but 30 minutes on a free account, where the command gets at most 20 minutes (the step warns when it shortens the timeout). A machine still not ready after 15 minutes in the queue fails the step. If the command hasn't started within a minute (for example a wrong `working-directory`), the step fails at once instead of waiting for the timeout.
- **Parallel sessions.** When every parallel session of the account is in use, the step waits for one (asking every 20 seconds, up to 15 minutes) instead of failing.
- **Network blips.** Reading the command's output retries up to 5 times. Files and the recording are brought back and attached even when the step fails.
- **Files.** Up to 50 files, 20 MB each. Files over 256 KB are split on the machine and joined again on the runner. `node_modules` and `.git` are never searched, and at most 5,000 files are listed (with a warning past that).
- **Fork pull requests** don't get the repository's secrets, so the step is skipped with a warning.
- **Events.** Use `pull_request` or `push`. On `pull_request_target` and `issue_comment` the commit fetched is the base branch, not the pull request's code; the action warns about this. Never combine `pull_request_target` with running a pull request's code: it would expose your secrets to it.
- **Credits.** Every run uses Embody credits from the account. The Playwright sample (113 tests, about 1.5 minutes on the machine) used about 0.3 credits on Ubuntu. The action never buys credits or changes plans: if the account is out of credits, the step fails with a clear message.

## Cleanup

The machine is released as soon as the command finishes, before the uploads. A `post` step then releases anything this step left over, for example after a cancel: it finds the lease by its labels (`source=github-action`, repository, run ID, attempt, job, and an ID unique to the step). As a backstop, every lease has a lifetime of `timeout-minutes` plus 10 minutes (or the plan's maximum) and a 10-minute idle timeout on Embody's side.

## Tested

| What | How | Result |
|---|---|---|
| Unit tests | 65 tests with a fake Embody client (`npm test`) | Pass |
| Playwright sample on Ubuntu, run locally | 113 tests, headed, 4 workers | 108 passed, 5 skipped, 1m 19s end to end; files, recording and summary came back |
| File over 256 KB | Random 400 KB file | Byte-for-byte match (sha256) |
| GitHub Actions, private repo | `.github/workflows/test.yml`: private checkout job | Pass |
| GitHub Actions, full features | Same workflow: Playwright sample job on a pull request | Pass; PR comment, job summary, files artifact (with a 370 KB `report.json`) and recording artifact all present |
| GitHub Actions, matrix | Two legs, one finishing a minute before the other (on a one-session free account they wait for each other instead of overlapping) | See the latest run of `.github/workflows/test.yml` |
| GitHub Actions, failures | A failing pipe, and a missing `working-directory` | See the latest run of `.github/workflows/test.yml` |

Not tested yet: macOS, iOS Simulator and Android emulator machines; a cancelled job (the `post` step should release the lease); a matrix larger than the account's parallel sessions. `src/main.js` and `src/post.js` (the GitHub glue) are covered by the workflow runs, not by unit tests.

## Development

```bash
npm ci
npm test          # unit tests
npm run build     # bundles src/ into dist/ with ncc; commit dist/ with every change
```

- `src/main.js`: entry point. Inputs, outputs, uploads, report.
- `src/run.js`: the flow on Embody (lease, checkout, run, poll, record, collect). Independent of GitHub.
- `src/embody.js`: MCP client for `https://embody-mcp.lambdatest.com/mcp`, with Basic auth.
- `src/collect.js`: finding and bringing back files, including large ones.
- `src/report.js`: job summary and PR comment.
- `src/post.js`: cleanup step.
- `src/labels.js`, `src/util.js`: lease labels, shell quoting and secret masking.
- `DESIGN.md`: how it works, and the decisions still open.

When running `dist/main/index.js` locally, filter out `::add-mask::` lines: outside GitHub Actions they print the secret values they are meant to hide.

`package.json` overrides `glob` and `minimatch` (pulled in by `@actions/artifact` through `archiver`) to patched versions, so `npm audit` is clean. Remove the overrides once `@actions/artifact` ships with fixed versions.

## License

Not decided yet (`UNLICENSED` in `package.json`): to be set by the owning team before the repository is made public.
