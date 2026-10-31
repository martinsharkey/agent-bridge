# Brief: bring the agent-bridge Backlog.md board up to date, and open the next-release milestone

**Owner (Martin, 2026-10-31, verbatim):** "all items we can't answer now should go on backlog md and move into a new release so we can get things fixed now and released."

**The board:** `origin/docs/backlog-roadmap` (5e4ddec) holds a Backlog.md 1.55.3 board: ADLC columns, 54 sourced tasks, and milestones v0.6.5, v0.6.6, v0.7.0 and later. It was never merged.

**Read first:**
- the vendored Backlog.md 1.55.3 docs in the workspace root, `corpora/vendor/backlog-md/` (CLI-INSTRUCTIONS.md, ADVANCED-CONFIG.md);
- the board's config.

Use the pinned CLI only: `npx -y backlog.md@1.55.3 …`, the version `registry/tools.json` pins. Never hand-edit task files where the CLI does the job.

## Parts
1. **Merge the board** into `feat/v067` (`git -C dev/ab-wt-v067 merge origin/docs/backlog-roadmap`). Resolve conflicts by keeping both sides. This is the one git command this brief asks of you. If git is forbidden to you, report BLOCKED and the lead will run the merge, then carry on with the rest.
2. **Reconcile the tasks with today.**
   - For each task, check its issue on GitHub and the commits on `feat/v067`.
   - Mark done what's built and verified, citing the commit in the task's notes.
   - Move work that's built but unreleased into milestone v0.7.0.
   - v0.6.6 won't be released separately (owner, 2026-10-31): its tasks move to v0.7.0.
3. **Create milestone v0.8.0**, the next release. Add one task each, with its source quoted:
   - meaning search with an embedding model: the owner approved the dependency on 2026-10-31; first a research task to propose one concrete, licensed, small local model; plan Tasks 7 to 10;
   - #79 stage 2, the source library, which waits on the embedding model;
   - the #75 research questions OQ-1, OQ-2, OQ-3 and OQ-6, with the owner's answers quoted from #75;
   - #75 OQ-7 automatic contradiction spotting (owner: "yes");
   - #78 workers inside the workspace (approved; it lands in v0.7.0 only if built in time; otherwise v0.8.0);
   - #82 amendments to running work;
   - #61, #56, #47, #36, #33 to #40, #70 to #73 and #77, where not already on the board.
   Use the board's existing field standard and ADLC labels.
4. **Board hygiene:**
   - no client names (`test/client-terms.test.ts` passes);
   - every task cites its issue or the owner's words;
   - the board's own config stays as it is.

## Rules
- Plain commands only, with `git -C` and `npm --prefix`. Never use `git stash`.
- Commit as `bob-briefcase/zoo`, or leave the work uncommitted if git is forbidden; the lead commits with you as the author.
- **Report:** the merge result; counts of tasks done, moved and added; the new milestone's task list; any task you couldn't reconcile, and why.
