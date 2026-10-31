# Brief: a new workspace's runtime comes from a release, and the README installs per workspace

**Owner (Martin, 2026-10-30, verbatim):** "I keep saying that it's one copy per workspace because the Bob brief case is project specific and the roles are local to the workspace and not global."

**Lead's finding (2026-10-31), from reading `cli/agent-bridge.mjs:394-427` on `feat/v067`:** `ensureRuntime` fills `<ws>/.agent-bridge/runtime/<version>/` by copying the first of AGENT_BRIDGE_HOME, `~/.agent-bridge` or the CLI's own tree. On a machine with a legacy home install, a brand-new workspace therefore gets a copy of that old home release. That contradicts the v0.6.8 brief Part 1: "install and update the bridge into `<workspace>/.agent-bridge/runtime/<version>/`, from the GitHub release tag."

In addition, the README's "Install (once per machine)" section still tells people to clone into `~/.agent-bridge`.

## Part 1: a fresh workspace installs from a release tag
- **Fresh workspace** (no runtime, and no host config naming a bridge): `init` installs the newest release tag from the repo's origin into `<ws>/.agent-bridge/runtime/<tag version>/`, using the updater's own staging, verify and test path. Reuse it; don't write a second installer.
- **Migration** (the workspace already uses a home or vendored install): keep today's M1 behaviour, copying the release the workspace actually runs, so it doesn't jump versions unasked.
- **Offline or no tag reachable:** fail with a clear message naming the missing release. Never fall back silently to a home copy.
- Nothing is written under the home folder except the editor extension.
- **Tests first:**
  - with a temp HOME holding a legacy v0.6.x install, a fresh workspace's `init` installs the release tag from a local bare origin fixture, not the HOME copy;
  - a workspace already using HOME still migrates as M1 does;
  - with no reachable tag, `init` exits non-zero with the message.

## Part 2: README install sections
- Replace "Install (once per machine)" with a per-workspace install: the editor extension once per machine, then `init` per workspace into its own runtime.
- Keep a short "Migrating from a shared install" note.
- Give the Windows note's `${HOME}` workaround only for releases before v0.6.8, and say so.
- `test/readme-commands.test.ts` must still pass.

## Rules
- **Worktree:** `dev/ab-wt-v067`, `feat/v067`.
- One commit per part, staging by explicit path. Do not push.
- No `cd`, `;`, `&&`, `|` or `>`. Use `git -C`, `npm --prefix` and the runner's `--log`.
- Never use `git stash`. No new dependency. `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.
- **Committing:** this brief asks you to commit as `bob-briefcase/zoo`, with the email `bob-briefcase-zoo@users.noreply.github.com` set per commit with `git -c`. If your instructions say "Do not run git", leave the changes uncommitted and say so; the lead will commit them.

## Gate
- `npm --prefix dev/ab-wt-v067 run setup`.
- `npm --prefix dev/ab-wt-v067 test -- --log tmp/gate-node24.txt`.
- `npx -y -p node@20.12.2 npm --prefix dev/ab-wt-v067 test -- --log tmp/gate-node20.txt`.

## Report
- For each part: the commits, file:line, and the tests seen failing then passing.
- The gate lines.
- A self-check against this brief.
