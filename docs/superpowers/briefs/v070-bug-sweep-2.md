# Brief: v0.7.0 bug sweep 2. More open bridge bugs, checked against today's code.

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Why:** these bugs are filed on agent-bridge and have no owner decision pending. Some may already be fixed by v0.6.6 to v0.7.0 work. Each is either fixed with a test or closed with evidence.

**Issues, in order.** Read each in full first (`gh issue view <n> --repo martinsharkey/agent-bridge --comments`):
1. #48: the approval alert says only "a human action in the panel"; it must carry the exact command or question.
2. #45: the doorbell silently stops reading its inbox while the host has an open task after a reload; `agents` still shows the seat live.
3. #44: after a swap, a failed VSIX install is never retried, and the post-swap init runs on every open workspace.
4. #54: updater deadlock: `waitIdle` is blocked by the stuck doorbell the update fixes. Check this against the v0.7.0 hot swap, which needs no reload for a doorbell-only release.
5. #32: doctor should warn when a workspace's doorbell is idle, or when Zoo's IPC socket is shared across windows.
6. #50: Claude Code on Windows: the MCP server reports CONNECTION_CLOSED; the config uses `${HOME}`. Check this against v0.6.8's config writer. Anything that needs a Windows run is reported as NEEDS WINDOWS, not guessed.

**For each issue:**
- First reproduce it on `feat/v067` with a failing test.
- If it is already fixed, do NOT change code. Report it as ALREADY FIXED, naming the commit and the test that proves it. The lead closes the issue.
- Otherwise fix it, with the test seen failing then passing.

**Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c user.name=... -c user.email=... commit`.
- One commit per issue, staging by explicit path. Do not push.
- Plain commands only: one command per line, no `;`, `&&`, pipes or `2>&1`.
- No hard-coded seat names, hosts or paths. `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.
- If an issue needs an owner decision, report it as BLOCKED with the question and go on.
- Never use `git stash`: the stash stack is shared with every worktree. To see a test fail against the old code, check out the old file from HEAD into `tmp/` instead.

## Gate
- `npm run setup`, then `npm test` on Node 24.
- `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"` on Node 20.12.2.
- Report the runner's result lines from runs made straight after `npm run setup`.

## Report
- For each issue: FIXED, ALREADY FIXED, NEEDS WINDOWS or BLOCKED, with the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate lines for both Node versions.
- A self-check against this brief.
