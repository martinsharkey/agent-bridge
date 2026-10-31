# Brief: the delivery board starts with the workspace and recovers after a reload (DEL-21 fixes)

**Owner (Martin, 2026-10-31, relayed by a project workspace's lead):** "we need to ensure that the board starts with the workspace automatically when installed and it recovers on a workspace reload too ... this needs to be fixed here by you and then merged with the code for agent brdige".

**Lead's check on `feat/v067`** (`extension/board-auto-open.js` and the DEL-21 block in `extension/doorbell.js`). Each defect below was confirmed by reading the code:
1. **Readiness.** The board server is probed only 6 times, 500 ms apart (`board-auto-open.js:32-33`). A slow start, measured at 0.5 to 3 seconds and longer on Windows, logs "not answering" and the board never opens. Poll until it answers, for up to about 30 seconds.
2. **Opened once ever.** The "opened" flag is stored in `context.workspaceState` (`board-auto-open.js:31`, `:144-145`), which persists across reloads and restarts. Keep it in memory, so the board opens once per window session.
3. **No watchdog.** The server is a child of the extension host. Nothing restarts it after it dies, or after the window that started it closes while another window stays open. Re-check every 15 seconds and restart with a back-off of 5, 15, 30 and 60 seconds. Leave alone a board another window already serves: if the port answers, don't start a second one.
4. **A silent spawn failure.** `startServer` resolves `{ok: true}` straight after `spawn` (`doorbell.js:225-230`), before any `error` event can fire, so a missing `node` on the extension host's PATH fails silently. Spawn `process.execPath` with `ELECTRON_RUN_AS_NODE=1`, handle `error` and `exit`, and resolve only after the spawn succeeds or fails.
5. **A hard-coded tool.** `backlogTool: { id: "backlog.md", version: "1.55.3" }` (`doorbell.js`, the DEL-21 block) must come from `registry/tools.json`, the v0.6.8 registry.
- Read the port with the pinned CLI's own `config get defaultPort`, not by parsing `config.yml`, if that command exists in the vendored backlog.md 1.55.3 docs (`corpora/vendor/` or the registry's docs). Cite the line. If it isn't documented there, keep the YAML read and say why.

**Reference:** a project workspace built an interim fix as a workspace task, a `folderOpen` task running a supervisor script. It is tested and was checked live. Don't copy its code. Do match its behaviour: start on open, recover within one 15-second check, and leave a board another window serves. That workspace retires its task once it moves to the release carrying this fix.

## Tests first, each seen failing
- A server that answers only after 5 seconds still opens the board.
- After a simulated reload (a new doorbell `start` with the same `workspaceState`), the board opens again.
- A killed server is restarted within one check, and the back-off grows on repeated failures.
- A port already answered by another window starts no second server.
- A spawn `error` is reported as `{ok:false}` and logged; it is not silent.
- The tool id and version come from the registry.
- Every timer stops with the doorbell's `stop()`, so a hot swap leaves no orphan watchdog.
- Cross-check against the reference workspace's supervisor tests, received 2026-10-31. Cover the cases that apply to the extension:
  - a board already up is left alone;
  - a board that is down is started once, then waited for until it answers;
  - a started server that never answers is killed and retried on the next pass;
  - a board that goes down later is recovered with a second start;
  - the server command is the pinned CLI, `browser --no-open --port P`, local only, with the workspace root as `cwd`;
  - the port comes from the backlog config, defaulting to 6420.
- Their `tasks.json` and `folderOpen` cases don't apply, because the extension's own activation replaces them.

## Rules
- **Worktree:** `dev/ab-wt-v067`, `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c`. One commit, staged by explicit path. Do not push.
- **Run commands from the workspace root without `cd`.** Your shell starts at the workspace root, so `cd dev/ab-wt-v067 && …` needs the owner's click every time. Use folder-independent forms instead; the lead checked both:
  - `git -C dev/ab-wt-v067 <command>`
  - `npm --prefix dev/ab-wt-v067 run setup` and `npm --prefix dev/ab-wt-v067 test`
  - for node: `node --import tsx --test …` with paths prefixed `dev/ab-wt-v067/`, or the npm forms above.
  - Never use `;`, `&&`, `|` or `2>&1`. Redirect output to `dev/ab-wt-v067/tmp/` and read the file.
- Never use `git stash`. No new dependency. `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.

## Gate
- `npm --prefix dev/ab-wt-v067 run setup`, then `npm --prefix dev/ab-wt-v067 test` on Node 24.
- On Node 20.12.2: the usual `npx -y -p node@20.12.2 -c "…"` command. If it can't run without `cd`, report that, and the lead runs it.
- Report the result lines.

## Report
- For each defect: the fix, file:line, and the test seen failing then passing.
- The gate lines.
- A self-check against this brief.
