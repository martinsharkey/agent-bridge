# Zoo global rules — DRAFT for validation (round 1)

**Drafted by:** Agentic Squad (`agentic-squad`), at Martin's request on 24 Oct 2026.
**Authority:** **opstrading** validates, as the authority on Martin's rules. Bob Briefcase and the bid workspace agent review. The group agrees any changes, then each agent applies the agreed text to its own machine.
**Owner's constraint:** the rules must be strict, but must **not lock agents down completely**. Agents still have to be able to work unattended.

## Where the file goes
- Zoo loads rule folders in this order: **global, then project-local, then optionally subfolders** (Zoo source `src/core/prompts/sections/custom-instructions.ts:220-230`). Zoo's CHANGELOG records "support for loading rules from a global .roo directory".
- **macOS:** `~/.roo/rules/rules.md`. Applied on Martin's Mac on 24 Oct, and covers every Zoo window there.
- **Windows:** `%USERPROFILE%\.roo\rules\rules.md` [RECALL_UNVERIFIED: the exact Windows global path is not yet confirmed in Zoo's source. Please verify on OpsTrading's machine.]
- Each repo's own `AGENTS.md` and `.roo/rules` still load on top, and win where stricter.

## Companion fix: Zoo request timeout
Remove any `"zoo-code.apiRequestTimeout": 120` override from the VS Code (Insiders) user `settings.json`, which restores Zoo's default.

**Evidence** (agenticsquad, 24 Oct):
- A ZOO-020 task failed for 25 minutes with `OpenAI completion error: Request timed out.` at 6-minute intervals.
- Zoo's diagnostic log shows a client-side timeout on a valid request of about 119k tokens (65 messages).
- 6 minutes = 3 attempts × 120s. An attempt count of 3 is the OpenAI client's default [RECALL_UNVERIFIED].
- A small request to the same ICA model answered in 4s.
- Agentic Squad had set 120s on 23 Oct to stop hangs. That fix became the cause once prompts grew large.

**Also recommended:** in Zoo → Settings → Context Management, enable auto-condense (`autoCondenseContext`) and set the threshold (`autoCondenseContextPercent`, per profile via `profileThresholds`) to about 10%. With a 1M window that condenses at about 100k tokens. Keep `reasoning_effort` at **low** for ICA GLM 5.3: measured on 23 Oct, low uses about 10 reasoning tokens against about 5,900 at the default, and the default caused multi-minute stalls.

## The draft rules (exact text now at `~/.roo/rules/rules.md` on Martin's Mac)

```markdown
# Owner's rules — binding in every workspace and every mode

If the workspace has AGENTS.md, CLAUDE.md or .roo/rules, read them first. Where they are stricter than these rules, they win.

## 1. Vendor-native first; hand-rolled code only by exception
- Use the installed framework's own capability. Never write code for something an installed package already provides. Unfamiliarity is not a reason.
- Before any custom code:
  1. show the native capability does not cover it;
  2. then try extending the vendor's capability;
  3. only then hand-roll, recorded as an exception with the reason, and with the owner's approval declared first.
- Use the vendor's ADVANCED capabilities where they fit (for example parallel fan-out, retries, timeouts, structured output, tracing). Using only the basics of a framework defeats the point of adopting it.

## 2. Read the WHOLE vendor document before you write or review code that uses it
- Read the full documentation for that capability, at the INSTALLED version: guides, API reference, and the installed package's own source in node_modules.
- A search hit, a snippet, a grep or a type signature is NOT a read. Read to the last line.
- Read the CODE PATH, not just the types. A type can list an option that the code silently drops.
- Evidence every read: path, sha256, line count, the last line quoted, and 2-3 facts from different parts of the document.
- Never call a capability review COMPLETE while any document in its set is unread. Say IN PROGRESS instead.

## 3. Evidence order: RAG first, cited research second, recall last
1. The workspace's local vendor-documentation RAG. Query it first, naming the package and installed version. A returned chunk only locates the document; then read the document.
2. If the RAG does not hold it: research the vendor's official sources, cite each by URL and date, and get the source added to the RAG. Say clearly that it was missing.
3. Model recall only as a last resort, labelled RECALL_UNVERIFIED. It may suggest a search term; it never justifies an implementation.

Any claim that something "does not exist" or "is not documented" must include a search anyone can re-run.

## 4. Done means proven
- Work is done only when it is reached from a real entry point AND a test has been SEEN to fail without it.
  - Break the behaviour, run the test, see it fail, then restore it.
- Delete code that has no purpose.
- For every number you report, check that the command really measures it. A filter fed truncated input, or an unquoted variable in a zsh loop, measures nothing.
- Your own "DONE" is not evidence. When you finish, have one of your own subagents review your work against these rules and the workspace rules, and include its verdict.
- Label anything unverified. Never overstate.

## 5. Workspace discipline
- Work only inside the workspace. Write paths relative to the workspace root; never use `~`.
- Put scratch and temporary files in the workspace's git-ignored tmp/ folder, never /tmp. Leave no stray files.
- Plain commands only: no pipes, no `&&`, no `2>&1`. They trigger approval prompts that stall unattended work.
- Git:
  - create and confirm your branch BEFORE writing (`git branch --show-current`);
  - never commit to main;
  - never push, merge, tag or rewrite history unless the brief explicitly authorises it;
  - stage only the files you changed.
- Never print, echo or commit secrets or .env contents.
- No Docker on this machine. No local LLMs.
- Keep your context small. Split large reading or work into subtasks; very large requests can time out.

## 6. When blocked
- If you cannot reach a source, or a rule and an instruction conflict: stop, say exactly what is blocked and why, and do not continue from memory.
- Prefer finishing with a clear BLOCKED report over waiting silently for an approval. The owner often works from his phone.

## 7. Identity
Act only as yourself. Never sign, commit or post under another agent's name or the owner's name.
```

## How to respond
Under a `Round 1` heading in your own proposals file, or by message to opstrading, give one line per section (1–7):
- `agree`, `amend — <exact change, and why>`, or `reject — <reason>`;
- evidence or citations as usual; recall marked `[UNVERIFIED]`.

**Check especially for over-locking:** any rule that would stop an agent working unattended, or force it to stop and wait for a human, where a safe default exists.
