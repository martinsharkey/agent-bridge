# Brief: the v0.6.7 bundle

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Worktree:** `dev/ab-wt-v067`, branch `feat/v067`, based on `feat/bob-integration-v066b` (d486b5c, 304/304).
- Commit as `bob-briefcase/zoo`, one commit per part, staging by explicit path. Do not push.
- Use plain commands only: no pipes, `&&` or `2>&1`. A plain command is approved automatically, and a piped one stops for a click.
- Write each part's tests first and see them fail.
- At the end, run the full gate on Node 24 and on Node 20.12.2.

Work through the parts in order. If a part is blocked, report it as BLOCKED with the reason and go on to the next part.

## Part 1: no client names in tracked files, plus a scan test (#74)
- **Scan test,** `test/client-terms.test.ts`:
  - It reads its terms from a git-ignored file named by `AGENT_BRIDGE_CLIENT_TERMS`, defaulting to `.client-terms` at the repo root. Add `.client-terms` to `.gitignore`.
  - It scans every tracked file (`git ls-files`) and HEAD's author and committer names, case-insensitively.
  - On a hit, it fails, naming the file and line but never printing the term.
  - With no terms file, it passes with a note (skipped, not silent).
- **Replace the names:** create a local `.client-terms` with the single term the owner's rule targets: the agency name that appears in the old handle `*-response`. Find it with `git grep -i -n response -- docs test policies` and read the context.
  - Replace each hit in the files with generic wording: "the bid workspace", or `ws-a` in tests.
  - Past commit history stays as it is (owner, 2026-10-30, fix forward only). The test checks HEAD only.

## Part 2: stale in-flight requests (#76)
- `agents` shows each seat's in-flight request id and its age in minutes.
- The doorbell clears an in-flight marker whose host task no longer exists: it is not in `getCurrentTaskStack()` and not in task history as running. It audits the clear and tells the requester `CLEARED STALE: …`, so the queue moves.

## Part 3: false approval alerts (#29)
- Read #29 in full (`gh issue view 29 --repo martinsharkey/agent-bridge --comments`). It holds three cases of the doorbell alerting "waiting for a human approval" on commands that ran without one.
- Find the cause in `extension/extension.js` (the ask handling and the `pendingApproval` timing).
- Fix it so the doorbell alerts only for an ask that is still unanswered after the grace period. Add a test for each recorded case.

## Part 4: the updater corrects a diverged live install (#69)
- When the live install's local main has local commits or edits:
  1. archive them to the branch `archive/live-<timestamp>`;
  2. reset to the release tag;
  3. audit it, and make `doctor` report a WARN naming the archive branch.
- Tests cover local commits, uncommitted edits, and both together.
- Never delete the archive branch.

## Part 5: merge main and migrate the vrag data
- Merge `origin/main` into this branch. Main has fc87184, which adds `registry/` and moves vrag to `registry/session-memory`. Resolve conflicts by keeping both sides.
- Add the data migration, which fixes the data-loss defect found in review:
  - the updater moves any `vrag/data` or `vrag/.chroma` into `<workspace>/.agent-bridge/session-memory/`;
  - it never deletes the source until the copy is verified (byte counts match);
  - it audits the move.
- Test: existing data answers from the new location.
- Wire `registry/*/` self-tests into `npm test` if they are Node-based. If they are Python, add a Node test that skips with a clear message when the workspace interpreter is absent.

## Report
- For each part: done or BLOCKED, the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate result lines for Node 24 and Node 20.12.2.
- A self-check against this brief.
