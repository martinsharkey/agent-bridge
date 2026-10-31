# Brief: v0.7.0 front end. The MCP server swaps with no lost agent.

**Owner (Martin, 2026-10-25, verbatim):** "It is supposed to hot load and pull updates itself and not lose where it is."

**Design of record:**
- spec `docs/superpowers/specs/2026-10-25-hot-load-and-resume-design.md`: the hot-swappable server sections, plus §11 as built in v0.6.8;
- plan `docs/superpowers/plans/2026-10-25-hot-load-and-resume.md`: Tasks 11 and 12.

Read them in full first, and the vendored MCP SDK docs the plan cites (`client.md:73-79`, `protocol.md:168`) at the installed SDK version.

**Scope:**
- Task 11: `server/src/front.ts` and `server/src/core-manager.ts`, with `test/front.test.ts`.
- Task 12: the version and `UPDATE APPLIED` triggers, doctor's front-version and last-swap reporting, and the `init` / `doctor --fix` config writers pointing MCP entries at `front.js`, with the self-heal migrating old entries. Test: `test/front-migrate.test.ts`.
- Use the SDK's own transports (`StdioServerTransport`, `StdioClientTransport`). No hand-written JSON-RPC framing. No new dependency; if one seems needed, report BLOCKED.
- Tasks 7 to 10 and Task 15 are OUT of scope.

**Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`.
- Commit as `bob-briefcase/zoo`, one commit per task, staging by explicit path. Do not push.
- Plain commands only.
- Write the tests first and see them fail.
- If a task is blocked, report it as BLOCKED and go on.

## Must hold
- The front end resolves the core from the workspace runtime (`<ws>/.agent-bridge/runtime/<version>/`), never the home folder.
- The agent-side transport never closes during a swap. Requests already sent finish on the core that received them; new requests go to the newest core.
- Messages sent during a swap arrive exactly once.
- A core that fails to start leaves the old core serving. The failure is audited, `UPDATE FAILED` reaches the lead, and doctor shows it.
- A changed tool list sends `notifications/tools/list_changed`.
- Generated configs use host variables only (no `/Users/`, `C:\`, `~` or `${HOME}`), and stay git-ignored.
- `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` cover the new files.

## Gate
- `npm run setup`, then `npm test` on Node 24.
- `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"` on Node 20.12.2.
- Redirect the output to `tmp/` and report the runner's result lines from runs made straight after `npm run setup`.

## Report
- For each task: done or BLOCKED, the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate lines for both Node versions.
- A self-check against this brief.
