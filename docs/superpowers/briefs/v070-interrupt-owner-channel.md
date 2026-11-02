# Brief: interrupt (#59) and the interim owner channel (#55)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Owner's words (2026-10-26, verbatim):**
- #59: "we need to ability for the consulting agent to interupt the coding agent via agent-bridge otherwise its hard to control."
- #55: "agent-bridge has no way of communicating directly with me"

**Read first, in full:** #59 and #55 with their comments (`gh issue view <n> --repo martinsharkey/agent-bridge --comments`). Then check today's code on `feat/v067`, because v0.6.6 to v0.7.0 already built parts of both:
- `cancel`;
- the lead's `decide`;
- `UPDATE FAILED` broadcasts;
- `CLEARED STALE`;
- the #45 queued notice;
- `notifyOwner` in the doorbell.

Build only what is missing. Report each requirement as ALREADY BUILT, with the commit and test, or as built now.

## Part 1: #59 interrupt
- The issue's requirements:
  - stop now, including a delegated subtask (`childTaskId`) and a task the owner started;
  - the one "next" instruction;
  - queue list, drop and reorder;
  - authority from `policy.json` (`lead`, `interruptibleBy`), never self-granted;
  - every interrupt, drop and reorder audited in the hash chain;
  - the owner told through Part 2.
- Use the Zoo API only as documented in the vendored observed-API notes (`docs/zoo-api-observed.md`, `corpora/vendor/zoo-code/observed/`). If stopping a task needs an API call that isn't recorded there, report BLOCKED with what is missing. Do not guess.
- The issue's test list, each test seen failing first.

## Part 2: #55 interim owner channel
- An editor notification in the owner's window for each owner-level event: update failed, deferred or waiting; a seat gone STALE; a task blocked or interrupted; an approval pending. Each carries the one action the issue names.
- Use VS Code's own notification API and the doorbell's existing `notifyOwner` path. Do not build a second channel.
- No repeat flood: one notification per event, as the issue says.

## Rules
- **Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c`. One commit per part, staging by explicit path. Do not push.
- Plain commands only: one command per line, with no `;`, `&&`, `|` or `2>&1`. To see the tail of a test run, redirect the output to `tmp/` and read the file. A pipe stops you for the owner's click, and it did so three times in your last two briefs.
- Never use `git stash`.
- No hard-coded seat names, hosts or paths. `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.
- No new dependency. Anything that needs an owner decision is reported as BLOCKED with the question.

## Gate
- `npm run setup`, then `npm test` on Node 24.
- `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"` on Node 20.12.2.
- Report the runner's result lines from runs made straight after `npm run setup`.

## Report
- For each requirement: ALREADY BUILT, BUILT or BLOCKED, with the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate lines for both Node versions.
- A self-check against this brief.
