# Brief: v0.7.0 bug sweep. Open bridge bugs, checked against today's code.

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Why:** these bugs are filed on agent-bridge and have no owner decision pending. Some may already be fixed by v0.6.6 to v0.7.0 work. Each is either fixed with a test or closed with evidence.

**Issues, in order.** Read each in full first (`gh issue view <n> --repo martinsharkey/agent-bridge --comments`):
1. #49: CLI `ask` exits (code 5, reply null) on the first approval alert, leaving no wait for the real reply.
2. #41: bridge-generated replies are signed as the recipient seat (`CANCELLED` shows `from: zoo`).
3. #51: the SessionStart hook says "seat unset — set AGENT_BRIDGE_NAME"; the Claude seat should come from workspace config. Check this against v0.6.9's `BRIDGE_SEAT` work.
4. #43: doctor's installed-VSIX check misses IBM Bob's extensions folder and sorts versions as strings.
5. #42: init writes an incomplete `alwaysAllow` list (missing `cancel`); doctor FAILs on a fresh install.
6. #46: `init --hosts ibm-bob` writes `${HOME}` in args. Check this against v0.6.8's host-variable config writer.

**For each issue:**
- First reproduce it on `feat/v067` with a failing test.
- If it is already fixed, do NOT change code. Report it as ALREADY FIXED, naming the commit and the test that proves it. The lead closes the issue.
- Otherwise fix it, with the test seen failing then passing.

**Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c user.name=... -c user.email=... commit`. Your last three commits used `zoo@agent-bridge.local`.
- One commit per issue, staging by explicit path. Do not push.
- Plain commands only: one command per line, no `;`, `&&`, pipes or `2>&1`. Your last run chained three commands and stopped for a click for hours.
- No hard-coded seat names, hosts or paths. `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.
- If an issue needs an owner decision, report it as BLOCKED with the question and go on.

## Gate
- `npm run setup`, then `npm test` on Node 24.
- `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"` on Node 20.12.2.
- Report the runner's result lines from runs made straight after `npm run setup`.

## Report
- For each issue: FIXED, ALREADY FIXED or BLOCKED, with the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate lines for both Node versions.
- A self-check against this brief.
