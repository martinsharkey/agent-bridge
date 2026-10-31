# Brief: v0.6.8, one bridge copy per workspace, installed from a release, plus setup from the workspace profile

**Owner's ruling (Martin, 2026-10-30, verbatim):** "I keep saying that it's one copy per workspace because the Bob brief case is project specific and the roles are local to the workspace and not global."
**Why now:** one project workspace still runs a private v0.5.0 copy with no updater, and another machine's shared install is stuck at 0.6.1. A runtime installed and kept up to date per workspace removes both problems.

**Design of record:**
- spec `docs/superpowers/specs/2026-10-25-hot-load-and-resume-design.md` §11;
- plan Task 12b, `docs/superpowers/plans/2026-10-25-hot-load-and-resume.md:346`;
- the layout spec on branch `docs/layout-67`: `docs/superpowers/specs/2026-10-29-innovox-workspaces-layout-design.md` §2, §3 and §5 (M1 and M5), and its §7 tests. Read it with `git show origin/docs/layout-67:<path>`.

Read all three in full before you start.

**Worktree:** `dev/ab-wt-v067`. Continue on `feat/v067`; this work becomes the v0.6.8 commits on top of it.
- Commit as `bob-briefcase/zoo`, one commit per part, staging by explicit path. Never use `git add -A`.
- Do not push.
- Plain commands only.
- Write the tests first.
- If a part is blocked, report it as BLOCKED and go on to the next part.

## Part 1: the runtime installs into the workspace (Task 12b)
- `setup`, the updater and `doctor --fix` install and update the bridge into `<workspace>/.agent-bridge/runtime/<version>/`, from the GitHub release tag.
- The home, staging, previous, lock and state locations all move under the workspace runtime.
- Nothing is written under the home folder except the editor extension.

## Part 2: migrate an existing shared install (M1)
- A workspace still using `~/.agent-bridge` is moved to its own runtime by the self-heal repair.
- The home copy is left untouched (read-only) until no workspace uses it.
- Test this with a temporary HOME holding a v0.6.x install.

## Part 3: replace a vendored copy
A workspace with a vendored bridge copy committed in its tree (for example `<ws>/agent-bridge/` with its MCP configs pointing at it):
- `doctor` WARNs on it;
- `doctor --fix` installs the release runtime;
- it regenerates the host configs to point at the runtime;
- it leaves the vendored folder in place, and reports that the workspace's lead can remove it through its own review gate.

## Part 4: setup from `.workspace-profile.json`
- `init` reads the profile and installs each registry tool listed in it, along with the bundles it names (the opt-in bundles of v0.6.6). For example, `backlog` installs backlog.md 1.55.3.
- It writes each host's MCP config using host variables only (`${workspaceFolder}`, `${CLAUDE_PROJECT_DIR}`, and the Windows equivalent from #50).
- It adds those configs to `.gitignore`.

## Part 5: host configs already committed (M5)
- A workspace that tracks `.mcp.json`, `.roo/mcp.json` or `.bob/mcp.json` containing a home or absolute path fails `doctor`.
- `doctor --fix` regenerates the file, git-ignores it, and removes it from the index without deleting it.

## Tests (layout spec §7, plus spec §11's list)
- A fresh setup in an empty folder writes nothing outside it except the extension.
- A profile listing `backlog` installs 1.55.3, and the generated configs contain no `/Users/`, `C:\`, `~` or `${HOME}`.
- Two workspaces install and update without touching each other's files.
- The M2 vrag test still passes.
- The generated configs are git-ignored, and `.workspace-profile.json` is not.

## Report
- For each part: done or BLOCKED, the commits, file:line for the key changes, and the tests seen failing then passing.
- The gate result lines on Node 24 and on Node 20.12.2.
- A self-check against this brief.
