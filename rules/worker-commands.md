# Worker command rules (agent-bridge)

**Status:** draft, revised after review by four workspace leads, for the owner's single approval. Once approved, this file is published with its sha256 on agent-bridge #62, and any change to it needs the owner's approval again (owner rules §9). These rules decide the routine cases, so that only real exceptions reach the owner.

**The owner's words (2026-10-31; received through a project workspace's lead and confirmed by the approval of this file):**
- On commits: "Only after it has been tested by a subagent and validated by Claude".
- On installs: "This is a rule that needs to be aligned with all other agents and should be agreed with Bob briefcase and written into the agent bridge rules".
- On GitHub comments and network calls: "Only if it is GitHub repo you are managing … We should be managing this via backlog md. Again the [agent] bridge should include these instructions and you should[n']t be asking me".

**The owner's words (2026-11-01, given directly to the agent-bridge lead), on leads and GitHub:** "I never stopped leads posting on GitHub. They are all supposed to be managing this as part of their lead role by default." and "You can tell all agents for me that they are allowed. They had all been doing it for me the entire time including agentic squad so I don't know why they stopped."

## 1. Who is who, and when these rules apply
- **Worker:** a seat that implements, for example Zoo.
- **Lead:** the seat named `lead` in the workspace's `policy.json`.
- **Owner:** the human.
- **How a command is handled:**
  - On the allow list (§3, plus the workspace's own additions): it runs without a click.
  - Lead-decidable (§4, §5): it waits for a click, which the lead answers with `decide`.
  - Always forbidden (§2): no seat may approve it.
  - Anything these rules don't decide goes to the owner.
- **When they apply:** in a workspace only once its bridge provides the lead's `decide`. Until then, the workspace keeps its current practice. Without `decide`, every lead-decidable item would become an owner click, which is the opposite of the owner's intent.

## 2. Always forbidden (no seat may approve these)
**How entries combine:** the longest matching entry decides, and on a tie the deny entry wins. §7 must confirm that this is how the worker's matcher behaves.
- So the allow entry `node --test` beats the deny entry `node`.
- The deny entry `git push` beats any shorter allow entry.
- "Bare" means the command with no arguments, or one whose arguments match no longer allow entry.

**The list:**
- **Git:**
  - `git push`, `git reset`, `git stash`, `git clean`, `git config`, `git tag`, `git mv`, `git add -A`;
  - anything with `--force` or `--no-verify`.
- **Any branch-changing or committing git command in the main checkout or on the default branch.** Incidents behind this, from 2026-10-31: a worker switched the shared main checkout to its own branch, and a worker reset it and discarded the owner's work.
- **Files and processes:** `rm`, `rmdir`, `mv`, `del`, `rd`, `kill`, `pkill`, `taskkill`.
- **Bare interpreters and shells:** bare `git`, `python`, `powershell` and `node`; `sudo`.
- **Containers:** `docker`.
- **Secrets:** reading `.env` or other secret files. See §9 for what enforces this.
- **Outside the workspace:** any read or write outside the workspace (#78).

## 3. Allowed without a click (the shared list)
- **Read-only git:** `git status`, `git log`, `git diff`, `git show`, `git blame`, `git grep`, `git rev-parse`, `git merge-base`, `git remote -v`, `git branch --show-current`, `git branch --list`, `git worktree list`.
- **Tests and checks:** `npm test`, `npm run test`, `npm run typecheck`, `npm run check`, `npm audit`, `npx vitest run`, `node --test`, `node --check`, `node --import tsx --test`, `python3 -m pytest`, `python3 -m py_compile`.
- **Read-only files:** `ls`, `cat`, `wc`, `diff`, `grep`, `sleep`. These depend on §7 settling how the secrets deny is enforced.
- **Read-only GitHub, only on the workspace's `managedRepos` (§6):** `gh issue view`, `gh issue list`, `gh pr view`, `gh pr list`, `gh pr diff`.
- **Windows equivalents:** `dir`, `type`, `findstr`, `where`, `tasklist`, `timeout`, `certutil -hashfile`, and `powershell -NoProfile -Command "Get-Content`, `"Get-ChildItem` or `"Select-String`.
- **Held off this list until §7 is done:** `echo` (`echo x > file` writes a file), `npm ci` and `npm run setup` (they run install scripts), and `NAME=value` prefixes. Until then, the lead decides each one.

## 4. Branches, worktrees and commits: through the lead's gate
A worker never commits, or changes branches, on its own say-so. These commands are lead-decidable, and only inside the worker's own linked worktree, never in the main checkout:
- `git add <path>`, `git commit`, `git merge` and `git rebase` on the worker's own unpushed branch;
- `git checkout` and `git switch`;
- `git worktree add`, only under the workspace's worktree folder.

**The commit gate** (owner rules §6):
1. The worker works on its own branch. Where the workspace uses worktrees, it works in its own worktree, which the lead creates or approves. Then it reports.
2. The worker's own subagent reviews the work against these rules and the owner rules.
3. The lead re-runs the gate itself, or through its own subagent, and validates: the gate's result lines, and that the diff is the worker's own.
4. Only then does the lead approve the worker's `git add <path>` and `git commit` with `decide`.
   - The commit carries the worker's own handle as author.
   - If the lead makes the commit instead, the worker is the author and the lead is the committer (owner rules §9: every action attributable).
   - The lead commits only its own edits under its own handle.

## 5. Installs
- **A new dependency** (a new package, or a version change in a manifest): the owner's approval only (owner rules §3). It is never installed by a worker, and never approved by a lead.
- **Restoring dependencies already approved and locked** (`npm ci` from a committed lockfile, or `npm run setup`): the lead decides each one until §7 is done. After that, they join the allow list.
- `pip install`, `brew install` and `npm install <pkg>` are always forbidden for workers.

## 6. Network and public posting
- **GitHub comments, issues and PRs:**
  - **These limits are for workers.** This rulebook governs worker commands. It never limits a lead. Managing GitHub issues and PRs is part of every lead's role by default (owner, 2026-11-01). That covers the workspace's own repositories and agent-bridge, where leads file, comment on, triage and review bridge issues. A lead posts on its own identity, signed.
  - A worker may post on a repository the workspace's lead manages, listed in its `policy.json` as `managedRepos`.
  - A seat posts on its own identity, signed.
  - A worker may not post on any other repository.
  - In a workspace with no managed repository, workers track their work in Backlog.md (the backlog-md bundle) and post nothing to GitHub.
- **`curl` and `wget`:** forbidden on the shared list. A workspace may allow a named local service, such as its own RAG hub on `127.0.0.1`, in its own `policy.json`. Fetching outside sources is the lead's job (owner rules §5).

## 7. Before these rules are enforced
The worker's own command matcher must be read from the installed extension and recorded in `corpora/vendor/`, with its licence and sha256. The record states:
- whether it matches leading words only;
- how allow and deny combine (longest match, or deny wins);
- whether it splits compound commands;
- how it treats `NAME=value` prefixes and the redirects `>` and `>>`;
- how the secrets deny can be enforced against the allowed readers (`cat`, `grep`, `diff`, `type`, `findstr`). If it cannot be, those readers come off the allow list until it can.

Compound commands (pipes, `&&`, `;`, `2>&1`) are never allow-listed. Workers split them into plain commands.

## 8. Each workspace
- The effective allow list is this shared list plus the workspace's own additions in its `policy.json`, such as a document build or its own test scripts. A workspace that doesn't list a shared command has not forbidden it.
- A workspace may forbid more than these rules, never less. No workspace allow entry may begin with a §2 entry. The exception is the bare-command entries (bare `git`, `python`, `powershell` and `node`), which forbid only the command with no arguments. So `git push origin x` and `rm tmp/` are refused, while `git grep` and `node scripts/x.js` are allowed. Prefixes are compared word by word, not character by character, so `python3 -m pytest` does not begin with `python`. doctor FAILs a policy that has a refused entry, and the bundle `policyKeys` merge refuses it. Its tests cover both cases.
- doctor reports any drift between the policy and the worker's live list.
- An exception to these rules goes to the owner.

## 9. Known limits
- **Prefix matching can't:**
  - name every secret file (`cat ./.env`, `cat config/.env`, `grep -r KEY .`);
  - stop an allowed program from running with the main checkout as its working folder;
  - express "without `-exec` or `-delete`" (so `find` is not listed).
- **What actually enforces the secrets and main-checkout parts of §2:**
  - the path rule in #78;
  - the working-directory guards, which one workspace has built: commits in the main checkout are gated, and a guard on HEAD rewrites is in progress.
  Not this list. Until those exist in a workspace, §2's secrets and main-checkout entries are rules the lead enforces by review, not by the matcher.
