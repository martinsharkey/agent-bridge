# Brief: v0.7.0 hot-load. The bridge updates itself without losing its place.

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Owner (Martin, 2026-10-25, verbatim):** "It is supposed to hot load and pull updates itself and not lose where it is."

**Design of record:**
- spec `docs/superpowers/specs/2026-10-25-hot-load-and-resume-design.md`: the hot-load sections, plus §11 as built in v0.6.8;
- plan `docs/superpowers/plans/2026-10-25-hot-load-and-resume.md`: Tasks 11, 12, 13 and 14.

Read them in full first.

**Scope:**
- Build Tasks 13 and 14, plus whatever parts of Task 12 they need: triggers, failure reporting and migration.
- Task 11 (the front end) only if 13 and 14 cannot be built without it. If so, report that and build only the minimum.
- Tasks 7 to 10 (decision record, embeddings, recall) are OUT of scope. They need the owner's approval for new dependencies.

**Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`.
- Commit as `bob-briefcase/zoo`, one commit per task, staging by explicit path. Do not push.
- Plain commands only.
- Write the tests first.
- If a task is blocked, report it as BLOCKED and go on to the next.

**The lesson from v0.6.9:** always run `npm run setup` before `npm test`. Your last gate ran against a stale build and reported 0 failures. After the rebuild, two tests failed on the changed WARN wording; the lead fixed them in daa6ca8. Report the result lines from a run made straight after `npm run setup`.

## Must hold
- Updates install into the workspace runtime from v0.6.8 (`<ws>/.agent-bridge/runtime/<version>/`), never the home folder.
- The extension is split into a thin shim and `doorbell.js`, as Task 13 specifies. An update swaps `doorbell.js` with no window reload. A reload happens only when the shim itself changes, as Task 14 specifies.
- An in-flight request and the journal survive a swap. After the swap, auto-resume (v0.7.0 stage 1) picks the work up again.
- A failed swap rolls back to the previous version. The failure is audited and reported to the lead, and doctor shows it.

## Gate
- `npm run setup` and `npm test` on Node 24.
- `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"` on Node 20.12.2.
- Redirect the output to `tmp/` and read the runner's result lines.

## Report
- For each task: done or BLOCKED, the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate lines for both Node versions.
- A self-check against this brief.
