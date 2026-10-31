# Brief: v0.6.9, close the gaps found in the v0.7.0 stage 1 review

**Source:** Zoo's spec review of v0.7.0 stage 1 (2026-10-29), checked against spec `docs/superpowers/specs/2026-10-25-hot-load-and-resume-design.md` and plan `docs/superpowers/plans/2026-10-25-hot-load-and-resume.md`, Tasks 1 to 6. It found 2 items MISSING and several PARTIAL. Read the spec's journal and resume sections, and Tasks 1 to 6, in full before you start.

**Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`.
- Commit as `bob-briefcase/zoo`, one commit per part, staging by explicit path. Do not push.
- Plain commands only: never pipe, use `&&` or redirect `2>&1`. A pipe stops for an approval click.
- Write the tests first.
- If a part is blocked, report it as BLOCKED and go on to the next part.

## Parts
1. **Doctor reports journal write failures** (MISSING).
   - When a journal append fails (disk, permissions, a broken chain), the bridge records it.
   - `doctor` FAILs, naming the seat, the time and the error.
   - Test: make the journal file read-only, attempt an append, and check that doctor FAILs.
2. **An end-to-end handover-resume test** (MISSING). One seat:
   - starts a task;
   - writes `note`s and steps;
   - its window reloads, simulated with the fake host;
   - auto-resume restores the goal, the notes and the last step;
   - and `resume` returns them in order with the chain verified.
3. **`resume` prunes superseded and blocked entries** (PARTIAL).
   - Evidence that a later entry superseded, and `blocked` entries already resolved, are left out of the resume summary. They stay in the journal.
   - Follow the spec's resume section exactly.
4. **`doctor --fix --hooks` restores every hook** (PARTIAL). Today it restores only SessionStart. It should restore every hook the bridge installs for each host: Claude Code's SessionStart, PostToolUse, UserPromptSubmit and Stop, and Bob's equivalents. Hooks are written at workspace scope only.
5. **No hard-coded seat name** (PARTIAL).
   - `server/src/resume.ts:122` treats the literal caller `"agent-bridge"` as privileged.
   - Replace it with the bridge's own seat identity from one constant or the policy, so nothing depends on a fixed name.
   - Test that a renamed bridge identity still works.

## Gate
- Run on Node 24, and on Node 20.12.2 with `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"`. npx downloads that version into its cache; nothing to install by hand.
- Report: for each part, done or BLOCKED, with the commits, the tests seen failing then passing, and the gate result lines. Finish with a self-check against this brief.
