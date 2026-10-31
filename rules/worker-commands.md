# Worker command rules (agent-bridge)

**Status:** draft, agreed among the leads, for the owner's single approval. Once approved, this file is published with its sha256, and any change to it needs the owner's approval again (owner rules §9). These rules decide the routine cases, so that only real exceptions reach the owner.

**The owner's words (2026-10-31; received through a project workspace's lead and confirmed by the approval of this file):**
- On commits: "Only after it has been tested by a subagent and validated by Claude".
- On installs: "This is a rule that needs to be aligned with all other agents and should be agreed with Bob briefcase and written into the agent bridge rules".
- On GitHub comments and network calls: "Only if it is GitHub repo you are managing … We should be managing this via backlog md. Again the [agent] bridge should include these instructions and you should[n']t be asking me".

## 1. Who is who
- **Worker:** a seat that implements, for example Zoo.
- **Lead:** the seat named `lead` in the workspace's `policy.json`.
- **Owner:** the human.
- A worker's command runs without a click only if it is on the allow list. Every other command waits for a click, which the lead answers with `decide` within the rules below. Whatever these rules leave undecided goes to the owner.

## 2. Always forbidden (no seat may allow these)
How entries combine: the longest matching entry decides, and on a tie the deny entry wins. §7 must confirm that this is how the worker's matcher behaves. So the allow entry `node --test` in §3 beats the deny entry `node` here, while the deny entry `git push` beats any shorter allow entry. "Bare" means the command with no arguments, or one whose arguments match no longer allow entry.
- **Git:**
  - `git push`, `git merge`, `git rebase`, `git reset`, `git tag`, `git checkout`, `git switch`, `git stash`, `git clean`, `git config`, `git mv`, `git add -A`, `git worktree add`;
  - anything with `--force` or `--no-verify`.
- **Files and processes:** `rm`, `rmdir`, `mv`, `del`, `rd`, `kill`, `pkill`, `taskkill`.
- **Bare interpreters and shells:** bare `git`, `python`, `powershell` and `node`; `sudo`.
- **Containers:** `docker`.
- **Secrets:** reading `.env` or other secret files.
- **Outside the workspace:** any read or write outside the workspace (#78).

## 3. Allowed without a click (the shared list)
- **Read-only git:** `git status`, `git log`, `git diff`, `git show`, `git blame`, `git grep`, `git rev-parse`, `git merge-base`, `git remote -v`, `git branch --show-current`, `git branch --list`, `git worktree list`.
- **Tests and checks:** `npm test`, `npm run test`, `npm run setup`, `npm run typecheck`, `npm run check`, `npm audit`, `npx vitest run`, `node --test`, `node --check`, `node --import tsx --test`, `python3 -m pytest`, `python3 -m py_compile`.
- **Read-only files:** `ls`, `cat`, `wc`, `diff`, `grep`, `sleep`.
- **Windows equivalents:** `dir`, `type`, `findstr`, `where`, `tasklist`, `timeout`, `certutil -hashfile`, and `powershell -NoProfile -Command "Get-Content`, `"Get-ChildItem` or `"Select-String`.
- **Held off this list until the worker's matcher is read and recorded (§7):** `echo` (`echo x > file` writes a file), `npm ci` (it runs install scripts), and `NAME=value` prefixes. Until then, these are forbidden.

## 4. Commits: allowed only through the lead's gate
A worker never commits on its own say-so. `git add <path>` and `git commit` stay off the allow list. A worker's commit goes through four steps:
1. The worker finishes on its own branch, in its own worktree, and reports. The lead creates the branch and the worktree; workers may not, because §2 forbids it.
2. The lead has the work tested by a subagent, a reviewer independent of the author, which runs the workspace gate and reads the diff.
3. The lead validates: the gate's result lines, and that the diff is the worker's own.
4. Only then does the lead approve the worker's `git add <path>` and `git commit` with `decide`, or commit it itself as its own handle.

Commits never go to the main checkout or the default branch. A worker that tries is refused, and the attempt is audited.

## 5. Installs
- **A new dependency** (a new package, or a version change in a manifest): the owner's approval only (owner rules §3). It is never installed by a worker, and never approved by a lead.
- **Restoring dependencies already approved and locked** (`npm ci` from a committed lockfile, or `npm run setup`): allowed once §7 is done. Until then the lead approves it with `decide`.
- `pip install`, `brew install` and `npm install <pkg>` are always forbidden for workers.

## 6. Network and public posting
- **GitHub comments, issues and PRs:** only on a repository the workspace's lead manages. That list lives in the workspace's `policy.json` as `managedRepos`. A seat posts on its own identity, signed. A contributor may also comment on an issue in a tool repository, such as agent-bridge, when that repository's lead has asked it for that result: for example, a Windows gate run or diagnostics. On any other repository: forbidden. A workspace with no managed repository tracks its work in Backlog.md (the backlog-md bundle) and posts nothing to GitHub.
- **`curl` and `wget`:** forbidden on the shared list. A workspace may allow a named local service, such as its own RAG hub on `127.0.0.1`, in its own `policy.json`. Fetching outside sources is the lead's job (owner rules §5).

## 7. Before these rules are enforced
The worker's own command matcher must be read from the installed extension and recorded in `corpora/vendor/`, with its licence and sha256, covering:
- whether it matches leading words only;
- whether deny wins over allow;
- whether it splits compound commands;
- how it treats `NAME=value` prefixes and the redirects `>` and `>>`.
Compound commands (pipes, `&&`, `;`, `2>&1`) are never allow-listed. Workers split them into plain commands.

## 8. Each workspace
- A workspace's `policy.json` adds only its own named commands, such as a document build. It can forbid more than these rules, never less.
- doctor reports any drift between the policy and the worker's live list.
- An exception to these rules goes to the owner.
