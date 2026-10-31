# Brief: the test runner writes its own log, and the updater stops re-staging (#54)

## Part 1: no redirect needed to keep a test log
**Why:** the host asks the owner to approve any command that contains `>`, as well as `cd`, `&&`, `;` and pipes. Zoo's gate commands keep stopping for a click on the redirect alone, as with `npm --prefix dev/ab-wt-v067 test > …/tmp/v070-gate.txt`.
- `scripts/run-tests.mjs` accepts `--log <path>`, or the env var `AGENT_BRIDGE_TEST_LOG`. With it, the runner writes the full output to that file, and also prints the summary lines (tests, pass, fail, skipped) to stdout.
  - Relative paths resolve against the package root.
  - The folder is created if missing.
  - The exit code is unchanged.
- Usage: `npm --prefix dev/ab-wt-v067 test -- --log tmp/gate.txt`. Check that npm passes the argument through.
- Node 20.12.2 gate: make a single command work with no `cd`, `>` or `-c "…"` quoting, for example `npx -y -p node@20.12.2 npm --prefix dev/ab-wt-v067 test -- --log tmp/gate-node20.txt`.
  - Prove it runs under 20.12.2: the runner prints `process.version` in its summary.
  - Update the gate lines in the README's contributor section to the new forms.
- Tests first: the log file is written, the summary is printed, a failing suite still exits non-zero, and a relative path resolves against the package root.

## Part 2: the updater reuses a complete staged release, and finds what locks staging on Windows (#54)
Read #54 in full, including opstrading's read-only diagnostics comment. Two defects were seen on a Windows machine:
- the updater re-stages the same tag from scratch on every check;
- every old staging folder fails to delete (EPERM), is renamed aside, and is never swept. That left 97 folders in five days.

**Fix:**
- **Reuse.** When the staging folder already holds the target tag, complete and verified (the tag at HEAD, a clean tree, the staged tests passed and recorded in state), don't delete or re-clone it. Go straight to the swap and idle wait.
- **Bound the asides.** Keep at most N folders renamed aside (from configuration, default 3), oldest swept first. When one can't be removed, log the path and the error code once per folder, not once per check, and doctor shows a WARN with the count.
- **Find the lock.** List the staging steps that leave a process or file handle open: the staged test run's children, git, an npm install's binaries. Fix any the code owns, for example by killing the staged test run's process tree before cleanup. Whatever needs Windows to confirm is reported as NEEDS WINDOWS, with the exact read-only command for the Windows seat to run.

**Tests first:**
- a complete staged tag is reused: no clone, no delete;
- an incomplete one is re-staged;
- the aside folders stay within N;
- the EPERM log line appears once per folder;
- doctor WARNs with the count.

## Rules
- **Worktree:** `dev/ab-wt-v067`, `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c`. One commit per part. Stage by explicit path. Do not push.
- No `cd`, `;`, `&&`, `|`, `2>&1` or `>`. Use `git -C dev/ab-wt-v067` and `npm --prefix dev/ab-wt-v067`. Until Part 1 lands, a `>` redirect stops for a click; after it lands, use `--log`.
- Never use `git stash`. No new dependency. `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.

## Gate
- `npm --prefix dev/ab-wt-v067 run setup`, then the Part 1 forms on Node 24 and on Node 20.12.2.
- Report the summary lines, including the Node version each run printed.

## Report
- For each part: the commits, file:line, the tests seen failing then passing, and any NEEDS WINDOWS items with their commands.
- The gate lines.
- A self-check against this brief.
