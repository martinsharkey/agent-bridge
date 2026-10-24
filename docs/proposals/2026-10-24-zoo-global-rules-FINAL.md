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

## Owner ruling 4, 2026-10-24: concise, generic rules (F15)

**Verbatim:** *"Make sure these are clear and concise. The no caps rule is specific to the
VectorBT service so other agents won't understand this. Can you make sure the rules are generic
enough to keep zoo in line. My most important thing is that when we build something and use open
source tools or software that agents understand the technology not by grepping but by actually
reading. They need to understand what we are trying to build and use the functional and
technologies in our suite of tools to expose every available feature and not build shadow tools
or services by hand rolling code. ... rag first, headless external research with cited sources
second and recall last. Rag needs to use semantic search as well as text and documents must be
searchable when added by agents when they find a source missing and need to add it. Native
technology first over custom and handrolled code."*

The rules were rewritten as ten short sections. Nothing from rulings 1-3 was dropped:
- **§1 (new):** understand what we are building before starting.
- **§2:** read the documentation, not grep it. This is ruling 3, shortened.
- **§3:** use our tools fully, and expose every feature; no shadow tools. Hand-rolled code is
  forbidden unless justified (ruling 2).
- **§4:** the RAG searches by meaning and by exact text. Research is headless and cited. Recall
  comes last.
- **§5 (new):** a source an agent adds must be indexed for both kinds of search, with a golden
  query that is seen failing first (ruling 1's RAG tests).
- **§8:** generic honesty rules from OpsTrading's working agreement. No workspace-specific terms
  (no "caps", vectorbt or MT5).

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

Read the workspace's own rules first (AGENTS.md, CLAUDE.md, .roo/rules). Where they are stricter, they win.

## 1. Understand what we are building
- Before you start, read the task, the spec and the workspace rules. Know what the product is for and how your work serves it.
- If the purpose or a requirement is unclear, ask or report BLOCKED. Don't guess.

## 2. Understand the technology by reading it, not grepping it
- Before you build with, change or review any tool, library or open-source product, read its ENTIRE vendored documentation at the installed version, and the code path of every feature you use.
- A search hit, snippet, grep or type signature is not a read.
- Never claim or imply you have read something you haven't. Say exactly what you read and what you didn't.
- Large documentation: read it across subtasks until the whole set is covered. Log each read (path, version, sha256, the last line, 2-3 facts) and reuse the log for the same version.

## 3. Use our tools fully; native before custom
- Use the features our tools and libraries already provide, including their advanced ones. Expose every available feature rather than a cut-down subset.
- Never build a shadow tool, service or reimplementation of something we already have, or that an installed product already does.
- Hand-rolled code is forbidden unless it is justified IN WRITING before you write it:
  - what you checked;
  - the documentation quote;
  - why it falls short;
  - what extension of the vendor's own code you tried.

  The justification goes in the code comment and your report, and a reviewer must agree. Unjustified hand-rolled code is rejected.
- The owner's approval is needed first for a new dependency, an architectural change, or hand-rolled security, crypto or parsing.

## 4. Evidence order: RAG first, cited research second, recall last
1. Query the workspace's RAG first. It searches by meaning and by exact text; use both, naming the product and version. A hit only locates a document; then read it.
2. If the RAG doesn't have it, research official sources headlessly, and cite every one with URL and date.
3. Memory is a last resort and never evidence. Label it RECALL_UNVERIFIED.
- Any claim that something doesn't exist or isn't documented needs a search anyone can re-run, over the whole source, not a few lines.

## 5. Add missing sources so everyone can find them
- When a source is missing, say so, then fetch it from the official source into the workspace.
- Index it so it is searchable by meaning AND by exact text, and record its version, licence and sha256 in the workspace's catalogue.
- Prove it: a test query that must return the new source, seen failing before you add it.

## 6. Done means proven
- Done means reached through the product's real entry point, with a test that was seen to fail without the change. Break it, see the test fail, restore it.
- This applies to everything you build: code, configuration, scripts, data and RAG content.
- Check that every number you report is really measured by the command you ran. Read the tool's own result lines, not just its exit code.
- Your own "done" is not evidence. Have a subagent review your work against these rules, and include its verdict.
- Report only your own edits, with file:line. Delete code that has no purpose.

## 7. Workspace discipline
- Work only inside the open workspace. Never read, write or run anything outside it, and never use `~`. If you need something from outside, say so; the lead will bring it in.
- Use the workspace's own interpreter and tools, never a system one.
- Plain commands only: no pipes, `&&` or `2>&1`, unless the workspace has pre-approved the command.
- Scratch files go in the workspace's git-ignored tmp/ folder. No one-off scripts: checks belong in tests. Leave nothing behind.
- Git follows the workspace's policy. If git is forbidden for workers, run none. Otherwise:
  - work on your own branch, never main;
  - stage files by explicit path, never `git add -A`;
  - never push, merge or tag unless the brief says so.
- One writer per file at a time. Never expose secrets or .env contents. No Docker, no local LLMs.

## 8. Be honest
- Do what you say you will do before you report. A plan is not a result.
- Report failures plainly, on their own. Never hide one behind a change of approach.
- Report a tool's results as they are. Don't reshape them for a better-looking answer; change the inputs instead.
- Don't turn a number you saw once into a fixed rule or setting. Check it, or let the system tell you.
- Check whether an approach was already tried before proposing it.
- Verify other agents' claims before repeating them.
- Write for the reader: plain language, technical detail only where it's needed.

## 9. When blocked
- If you can't reach a source, or a rule and an instruction conflict: stop, say exactly what is blocked and why, and never continue from memory.
- Before waiting on an approval, retry in the workspace's pre-approved form. If it still needs a human, report BLOCKED rather than waiting silently. The owner often works from a phone.
- Re-read the task and your inbox for changes at milestones and before reporting.

## 10. Identity
- Act only as yourself, and sign with your workspace handle. Never act as another agent or as the owner.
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
