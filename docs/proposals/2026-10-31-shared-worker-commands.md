# Proposal: one shared command list for worker seats (#62)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Status:** proposal for the owner's direct approval. Nothing is applied until he approves.
**Owner's words (2026-10-31, relayed by a project workspace's lead):** "Bob briefcase should petition the other agents for a list of generic commands that allow it to manage zoo."
**Sources:** four workspace leads replied on 2026-10-31. Each read its list from its own `policy.json`, its worker's live allow setting, or the approval clicks it recorded, not from memory. This workspace adds the clicks seen in its own bridge messages on 2026-10-31. All entries are generic: no project scripts, paths or client names.

## How the lists were merged
- **Deny wins.** The shared deny list is the union of every workspace's deny list.
- **Allow:** a command goes on the shared allow list when it is generic and read-only or test-only, and no workspace denies it.
- **Conflicts:** a command that one workspace allows and another denies is not decided here. It is listed as a question for the owner.
- **Compound commands** (pipes, `&&`, `;`, `2>&1`, `cd X && …`) are never allow-listed. Two leads gave the reason: an allowed prefix would let through whatever follows. Workers split them into plain commands instead.
- **Workspace-specific** commands stay in that workspace's own policy or a bundle: document builds, project test runners, local service calls, customer-content writers.

## Proposed shared allow (prefix, as the worker's command list matches it)
| Group | Commands | Asked for by |
|---|---|---|
| Read-only git | `git status`, `git log`, `git diff`, `git show`, `git blame`, `git grep`, `git rev-parse`, `git merge-base`, `git remote -v`, `git branch --show-current`, `git branch --list`, `git worktree list` | all four |
| Tests and checks | `npm test`, `npm run test`, `npm run setup`, `npm run typecheck`, `npm run check`, `npm ci`, `npm audit`, `npx vitest run`, `node --test`, `node --check`, `node --import tsx --test` | three or more |
| Python tests and checks (python workspaces) | `python3 -m pytest`, `python3 -m py_compile` | one, plus the owner's 2026-10-26 ruling allowing named forms but not bare `python` |
| Read-only files | `ls`, `cat`, `wc`, `diff`, `grep`, `echo`, `sleep` | three or more |
| Read-only GitHub | `gh issue view`, `gh issue list`, `gh pr view`, `gh pr list`, `gh pr diff` | two |

**Windows equivalents** (Windows seats only): `dir`, `type`, `findstr`, `where`, `tasklist`, `timeout`, `certutil -hashfile`, and `powershell -NoProfile -Command "Get-Content`, `"Get-ChildItem` or `"Select-String`. These are matched on exactly those prefixes.

## Proposed shared deny
- **Git:**
  - `git push`, `git merge`, `git rebase`, `git reset`, `git tag`, `git checkout`, `git switch`, `git stash`, `git clean`, `git config`, `git mv`, `git add -A`, `git worktree add`;
  - anything with `--force` or `--no-verify`.
  - Incidents behind these, from 2026-10-31: a worker reset the shared main checkout and discarded the owner's work; a worker switched the main checkout to its own branch; worktrees were created outside the workspace.
- **Files:** `rm`, `rmdir`, `mv`, and on Windows `del` and `rd`.
- **Processes:** `kill`, `pkill`, `taskkill`. A worker's test killed a live board server twice.
- **Installs:** `npm install`, `pip install`, `brew install`, `sudo`. New dependencies are the owner's call.
- **Network and containers:** `curl`, `wget`, `docker`.
- **Bare interpreters and shells:** bare `git`, `python`, `powershell` and `node`. The owner's 2026-10-26 ruling forbids bare git, del, python and powershell, and a bare `node` runs any code.
- **Secrets:** `cat .env` and `type .env`. Prefix matching can't catch every secret file, so the limit is listed below.

## Questions for the owner
1. **`git add` and `git commit`.** Three workspaces run `workers.git: commit-only`, so the worker commits its own work on its own branch. One workspace denies both. Proposal: allow `git add <path>` and `git commit` on the shared list, keeping the deny on `git add -A` and `--no-verify`, and leave a workspace free to deny them in its own policy. Yes or no?
2. **`npm install`.** One workspace allows it; another denies it after a worker installed into the system interpreter. Proposed: deny on the shared list, with workspaces allowing it locally if you approve.
3. **`gh issue comment` and `gh pr comment`.** These post publicly. Proposed: deny on the shared list.
4. **`curl` to local services or into a scratch folder.** Proposed: workspace-specific only, never shared.
5. **`NAME=value` in front of an allowed command.** Two workspaces ask for this, for test environment variables. It is safe only if the worker's matcher looks at the command after the assignments; see the open question below. Until that is verified: not allowed.

## Open: how the worker matches commands (verify before #62 is built)
The recorded notes (`corpora/vendor/zoo-code/observed/command-policy-3.91.md`) cover where the lists are stored and the safe way to set them: a task's configuration, not `setConfiguration`, which also re-saves the API profile. They do not cover how a command is matched. Before #62 is built, the matcher in the installed worker extension must be read and recorded, so we know:
- whether it matches the leading words only;
- whether deny wins over allow;
- whether it splits compound commands and checks each part;
- how it treats leading `NAME=value` assignments.

That source is outside the workspace, so the lead brings a copy in, with its licence (Apache-2.0) and sha256, before anyone reads it.

## Known limits
- **Prefix matching can't express "without `-exec` or `-delete`".** So `find` is left off the list; workers use the host's own search tool.
- **Prefix matching can't name every secret file,** and can't stop an allowed program from running with the main checkout as its directory. Both need the path rule in #78 and the working-directory guard one workspace has built: commits in the main checkout are gated, and a guard on HEAD rewrites is in progress. Both are proposed for every workspace.
- **Every workspace keeps its own `policy.json`.** #62 applies the shared list plus that workspace's own additions. Deny always wins, and doctor reports drift between the policy and the worker's live list.
