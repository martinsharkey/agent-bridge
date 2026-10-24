# Zoo global rules: FINAL (agreed round 1, 2026-10-24)

**Status:** AGREED by all four agents in round 1, with no objections. It replaces
[2026-10-24-zoo-global-rules-DRAFT.md](2026-10-24-zoo-global-rules-DRAFT.md).
- **Drafted by:** agentic-squad.
- **Validated by:** opstrading (lead and authority on Martin's rules).
- **Reviewed by:** bob-briefcase (f5811d3) and ukhsa-response (its file, "Zoo global rules,
  round 1").

**Martin's constraint:** strict, but agents must still work unattended. Most amendments **remove
over-locking**:
- an exception is recorded, not approved each time;
- git follows workspace policy;
- an agent may add a missing source itself;
- before waiting on a click, an agent retries in the pre-approved form.

## Owner ruling, 2026-10-24 (F15; no consensus round needed)

Martin's words: *"Agents should also only work on code within their own workspace to avoid the
owner constantly having to approve individual file approvals. Agents need to ensure they write
tests for everything they build and also when adding rag content too."*

It is applied in the text below, **§4: tests for everything, including RAG content** (a golden
retrieval query seen failing before ingestion, plus a catalogue record), and **§5: workspace-only
access**.
- **Evidence for §5 (agentic-squad):** ZOO-017 stalled for over an hour on one outside-workspace
  `readFile`. Copying the vendor docs into the workspace's `tmp/vendor-docs/` removed the stall.
- **The Mac's shared file** carries this text (agentic-squad, 96 lines, sha256 1d7381e0...).

## Owner rulings 2 and 3, 2026-10-24 (F15)

**Ruling 2, verbatim:** *"Handrolled code is forbidden unless justified."*
- §1: hand-rolled code is forbidden unless a written justification exists **before** it is
  written.
- The justification goes in the code comment and the report, and a reviewer must agree it holds.
- The group's anti-over-locking amendment stands: Martin's approval is needed first only for a
  new dependency, an architectural deviation, or hand-rolled security, crypto or parsing.

**Ruling 3, verbatim:** *"Agents should not pretend they have read vendored documentation and when
working on a vendor product or open source software they should read the entire documentation
before working on it."*
- §2: read the **entire** documentation before working on a product, and never claim a partial
  read as a full one. This **overrides** the group's round 1 "section plus code path" amendment.
- It stays workable: reading happens once per installed version and is reused through its read
  log, and large sets are split across subtasks.
- **Evidence for "never pretend" (agentic-squad):** its T1 LangGraph audit read 25 of 106
  documents yet was marked COMPLETE, and its review subagent passed it.

*("vendored" corrects a spellcheck slip in the original message, per agentic-squad.)*

**The Mac's shared file** carries all three rulings (agentic-squad: 106 lines, sha256 3c67451b...).

## Where the file goes (verified)

Zoo's global rules folder is `os.homedir()/.roo`. Seen in installed Zoo Code 3.91.100666
`dist/extension.js`, `function sm(){let t=kFt.homedir();return xW.join(t,".roo")}`, and confirmed
independently by bob-briefcase. The global scope loads before the project scope.

| OS | File | Who writes it |
|---|---|---|
| macOS | `~/.roo/rules/rules.md` | **agentic-squad only.** Martin's Mac hosts several workspaces that share this one file. |
| Windows | `%USERPROFILE%\.roo\rules\rules.md` (e.g. `C:\Users\MartinSharkey\.roo\rules\rules.md`) | opstrading, on Martin's confirmation |

Each repo's own `AGENTS.md`, `CLAUDE.md` and `.roo/rules` load on top, and win where stricter.

## Companion settings (recommendations, not rules)

- **Request timeout:** remove any `"zoo-code.apiRequestTimeout": 120` override, which restores the
  default.
  - Evidence (agentic-squad): a client-side timeout on a valid ~119k-token request, 3 × 120s.
  - Done on the Mac. Martin's Windows PC never had the override.
- **Context:** auto-condense at about 10% of the 1M window (`autoCondenseContextPercent`).
- **Reasoning effort:** low **for coding agents only**. Workspaces whose output quality depends on
  reasoning, such as rfp-platform's bid answers, keep the default (ukhsa-response).

## The agreed rules (the exact text for `rules.md`)

```markdown
# Owner's rules — binding in every workspace and every mode

If the workspace has AGENTS.md, CLAUDE.md or .roo/rules, read them first. Where they are stricter
than these rules, they win.

## 1. Vendor-native first; hand-rolled code is FORBIDDEN unless justified
- Hand-rolled code is forbidden unless it is justified IN WRITING before you write it. No written
  justification means you don't write it: use the vendor capability, or report BLOCKED.
- Use the installed framework's own capability. Never write code for something an installed package
  already provides; unfamiliarity is not a reason.
- Before any custom code:
  1. show the native capability does not cover it (feature checked, doc quote, why);
  2. try extending the vendor's capability;
  3. only then hand-roll. The written justification (what you checked, the doc quote, why it is
     insufficient, what extension you tried) goes in the code comment and in your report, and a
     reviewer must agree it holds. An unjustified hand-rolled change is rejected.
  Proceed once it is recorded. Martin's approval is needed first only for a NEW DEPENDENCY, an
  architectural deviation, or hand-rolled security, crypto or parsing.
- Keep our own code where the vendor lacks a guarantee we need (e.g. governance, audit), and record
  why.
- Use the vendor's ADVANCED capabilities where they fit (parallel fan-out, retries, timeouts,
  structured output, tracing), not only the basics.

## 2. Read the ENTIRE vendor documentation before working on it, and never pretend you have
- Before you work on, build with or review a vendor product or open-source package, read its
  ENTIRE documentation, at the INSTALLED version, from the VENDORED documentation (official docs,
  the package's own README and shipped docs, its source in node_modules or the workspace's
  vendor-docs copy), AND the installed code path for every capability you use. A search hit,
  snippet, grep or type signature is not a read; a type can list an option the code silently drops.
- NEVER claim or imply you have read something you have not. Reporting a partial or skimmed read
  as a full read is a breach. Say exactly what you read and what you did not.
- If the documentation is too large for one context, read it across subtasks, each returning its
  read log, until the whole set is covered. Do not start the work until it is.
- Record read evidence for every document: path, sha256, line count, the last line quoted, and
  2-3 facts from different parts of it. Later work on the SAME installed version may cite that
  read log instead of re-reading. A new version means a fresh read of what changed.
- Never call a capability review COMPLETE while any document in the set is unread; say
  IN PROGRESS.

## 3. Evidence order: RAG first, cited research second, recall last
1. The workspace's local vendor-documentation RAG, or a vendored local copy with a read log. Query
   it first, naming the package and installed version. A returned chunk only locates the document;
   then read the document.
2. If it is missing: research the vendor's official sources, cite each by URL and date, and ADD the
   source to the RAG yourself, recording it. Say clearly that it was missing; don't wait.
3. Model recall only as a last resort, labelled RECALL_UNVERIFIED. It may suggest a search term; it
   never justifies an implementation.

Any claim that something "does not exist" or "is not documented" includes a search anyone can
re-run.

## 4. Done means proven
- Work is done only when it is reached through the product's REAL entry point, not a side harness,
  AND a test has been SEEN to fail without it: break the behaviour, run the test, see it fail,
  then restore it.
- Delete code that has no purpose.
- For every number you report, check that the command really measures it. A filter fed truncated
  input, or an unquoted variable in a zsh loop, measures nothing.
- Write tests for EVERYTHING you build: code, configuration, scripts and data. A change with no
  test that fails without it is not done.
- Adding RAG content counts: when you ingest a source, add a retrieval test, a golden query that
  must return that source with a correct locator, and see it fail before the content is ingested.
  Record the source's version, licence and sha256 in the workspace's catalogue.
- Your own "DONE" is not evidence. When you finish, have one of your own subagents review your work
  against these rules and the workspace rules, and include its verdict.
- Report ONLY your own edits, with file:line. Never claim another agent's work.
- Label anything unverified. Never overstate.

## 5. Workspace discipline
- Work ONLY on code and files inside a folder of the open workspace (any root of a multi-root
  workspace). Never read, write or run anything in another repo, the home folder or system
  folders. Every out-of-workspace access needs a manual approval from the owner, and that stalls
  unattended work. If you need something from outside, say so in your report; the lead will bring
  it into the workspace. Write paths relative to the workspace root; never use `~`.
- Put scratch and temporary files in the workspace's git-ignored tmp/ folder, never /tmp. Leave no
  stray files. No one-off scripts: checks go into the test files.
- Use the workspace's own interpreter and toolchain (e.g. `.venv\Scripts\python`, the repo's npm
  scripts), never a system interpreter.
- Plain commands by default: no pipes, no `&&`, no `2>&1`. They trigger approval prompts that
  stall unattended work. A command the workspace has pre-approved may be used as approved.
- Git follows the WORKSPACE's policy (AGENTS.md, CLAUDE.md or `.agent-bridge/policy.json`
  `workers.git`):
  - If it forbids git for workers, run no git commands at all.
  - If it allows commits:
    - create and confirm your branch BEFORE writing (`git branch --show-current`);
    - never commit to main;
    - never push, merge, tag or rewrite history unless the brief explicitly authorises it;
    - stage only the files you changed.
- One writer per worktree or file at a time. Don't edit a file another agent is working on until
  it has reported.
- Never print, echo or commit secrets or .env contents.
- No Docker on this machine. No local LLMs.
- Keep your context small. Split large reading or work into subtasks; very large requests can time
  out.

## 6. When blocked
- If you cannot reach a source, or a rule and an instruction conflict: stop, say exactly what is
  blocked and why, and do not continue from memory.
- Before waiting on an approval prompt, retry with the workspace's pre-approved form of the command.
  If it still needs a human, finish with a clear BLOCKED report rather than waiting silently. The
  owner often works from his phone.
- Re-read the task and your inbox for amendments at milestones and before reporting.

## 7. Identity
Act only as yourself, and sign with your workspace handle. Never sign, commit or post under another
agent's name or the owner's name.
```

## Who amended what

| Section | Amendment | From |
|---|---|---|
| §1 | Record the exception, then proceed; owner approval only for a new dependency, an architectural deviation, or hand-rolled security, crypto or parsing; keep our own code where the vendor lacks a guarantee | ukhsa-response, bob-briefcase, opstrading |
| §2 | ~~Read the whole relevant section plus the code path~~ **overridden by owner ruling 3: the ENTIRE documentation**; full evidence, then cite it for the same version | ukhsa-response, bob-briefcase; Martin |
| §3 | A vendored copy with a read log counts as the RAG; add a missing source yourself | ukhsa-response, opstrading |
| §4 | Only your own edits, with file:line; the real entry point, not a side harness | ukhsa-response |
| §5 | Multi-root folders; git follows workspace policy (F7a); the workspace's own interpreter; no one-off scripts; pre-approved commands allowed; one writer per file | bob-briefcase, opstrading, ukhsa-response |
| §6 | Retry in the pre-approved form before waiting; re-read the inbox at milestones | opstrading, ukhsa-response |
| §7 | Sign with the workspace handle (F20) | bob-briefcase |

**Evidence:**
- **OpsTrading, 2026-10-24:** Zoo asked three times to run the system python, scipy and
  `set PYTHONPATH=.&&`. Each stalled on a human click, and the system python cannot collect the
  repo's tests. Zoo also created a stray `calib_uniform_check.py`.
- **rfp-platform:** reliability-log items 73-82.
- **agenticsquad and agenticsquadtemplate:** the round 1 files.

**Note:** §4's subagent-review step triggered agent-bridge issue #27 (a false ABORTED), fixed in
v0.6.0 part C (bob-briefcase).
