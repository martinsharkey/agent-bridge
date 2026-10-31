# Brief: #62. Apply the owner-approved worker-command rulebook to each roo-family worker.

**Authority:**
- `rules/worker-commands.md` revision 7 (commit 23bdc78, sha256 `a5a7fa6aef1102150e311eb6d61b75c2e6d7e97da5fbd0bfabdd966e7aa6aada`), approved by the owner on 2026-10-31 and recorded on #62.
- Any change to that file needs the owner's approval again. Do not edit it.

**Read in full first:**
- the rulebook;
- #62 with its comments;
- the matcher record `corpora/vendor/zoo-code/observed/command-matcher-3.93.md` (in the workspace root) and `command-policy-3.91.md`;
- `server/src/policy.ts`;
- the doorbell's start path in `extension/doorbell.js`.

## What to build
1. **The machine-readable list.** Create `rules/worker-commands.json`, holding the §2 deny entries and the §3 allow entries exactly as the rulebook words them.
   - Leave out the §3 readers the matcher record shows can't be guarded: `cat`, `grep`, `diff`, `type`, `findstr`.
   - Leave out the §3 held items: `echo`, `npm ci`, `npm run setup` and `NAME=value`.
   - Record its own sha256, and the rulebook sha it implements.
   - **Test:** every entry in the JSON appears verbatim in the approved rulebook, and the rulebook's sha256 still equals a5a7fa6a…. If either fails, the test fails, so the two can't drift.
2. **The effective list per workspace** (rulebook §8): the shared JSON plus the workspace `policy.json` `workers.commands {allow, deny}` additions.
   - Deny entries are added together.
   - A workspace allow entry that begins, word by word, with a §2 entry is refused, except the bare `git`, `python`, `powershell` and `node` entries.
   - Also refuse a workspace allow entry that a §2 entry matches as a **character** prefix in Zoo's matcher (`startsWith`), since that's how the worker really matches.
   - doctor FAILs a policy with a refused entry.
3. **Applying it.** The doorbell applies the effective list to each roo-family seat:
   - at activation, and whenever the policy's hash changes;
   - through `startNewTask`'s `configuration` (`allowedCommands`, `deniedCommands`), never `setConfiguration`, which also re-saves the API profile;
   - only in a workspace whose bridge provides `decide` (rulebook §1);
   - each application audited, and announced through the owner channel (#55).
4. **Drift.** doctor compares the worker's live list, where readable, with the effective list, and WARNs on drift.
5. **Never widen silently.** The bridge never adds a command that isn't in the approved JSON or the workspace's own `policy.json`.

## Tests first, each seen failing
- The JSON matches the rulebook, and the rulebook sha is checked.
- A refused workspace entry (`git push origin x`, `rm tmp/`) gives a doctor FAIL; `git grep` and `node scripts/x.js` pass.
- A character-prefix collision is refused.
- The effective list merges as specified.
- Applying it uses the task configuration and never `setConfiguration`. Assert this on the fake host. The provider profile stays unchanged.
- A changed policy hash re-applies it.
- No `decide` means nothing is applied.
- Every application writes one audit entry.

## Rules
- **Worktree:** `dev/ab-wt-v067`, `feat/v067`.
- No `cd`, `;`, `&&`, `|` or `>`. Use `git -C`, `npm --prefix` and the runner's `--log`.
- Never use `git stash`. No new dependency.
- `test/noliterals.test.ts` and `scripts/sweep-hardcoding.mjs` must stay clean.
- If your instructions forbid git, leave the work uncommitted and say so; the lead commits with you as the author.

## Gate
Run on both Node versions with `--log`, after `npm --prefix dev/ab-wt-v067 run setup`.

## Report
- Each part, with file:line.
- The tests seen failing then passing.
- The gate lines.
- A self-check against this brief.
