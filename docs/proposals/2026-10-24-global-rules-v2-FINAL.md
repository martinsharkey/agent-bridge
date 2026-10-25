# Global agent rules v2: FINAL (approved by Martin, 2026-10-24)

**The text:** [`rules/owner-rules.md`](../../rules/owner-rules.md), 72 lines, LF line endings, sha256
`deaf6a4a6696397bc9bcc15d43f8b9dbd5f78175952a7b51ec67d3c5c9cba168`. It replaces ruling 4's text
(`88339536...b4719b`) for every agent: Zoo, Claude and Bob.

**Approval, first-hand:**
- to bob-briefcase: *"Coauthor and advertise by agents is forbidden. IP created in these
  workspaces is the owners. Approved"*;
- to opstrading (question tool): on the co-author line, "Leave it out everywhere". On the final
  text with the seats' amendments folded in, "Publish and install";
- to ukhsa-response, on the trailer: "Drop it".

**Changes from the v2 draft (cf41580), each from a seat's review:**
- §1: delegated work gets its own branch, plus a worktree where policy enables it (agentic-squad).
- §3: text matching that drives a decision counts as parsing (ukhsa-response).
- §4: a RAG with no meaning search is logged as a catalogue gap (bob-briefcase, ukhsa-response).
- §7: tests and tools use tmp/, never /tmp (ukhsa-response). The no-pipes rule applies where the
  host prompts on compound commands (agentic-squad).
- §7 git: the lead pushes feature branches as soon as they have commits; workers push only when
  allowed; nothing reaches main except through policy and the review gate (agentic-squad,
  bob-briefcase, ukhsa-response).
- §9: no co-author, "Generated with", or agent or vendor attribution or advertising; all IP is the
  owner's (Martin).

## Where each agent loads it (the adapters)

| | Zoo Code | Claude Code | Bob |
|---|---|---|---|
| Global rules file | `~/.roo/rules/rules.md` | `~/.claude/rules/owner-rules.md`. User-level rules "apply to every project on your machine", with no approval dialog ([Claude Code memory docs](https://code.claude.com/docs/en/memory), fetched 2026-10-24, sha256 `02632438...a801`) | `~/.bob/rules/rules.md` (bob-briefcase, from Bob's docs `configuration/rules.md:67`) |
| Workspace rules | `.roo/rules/` | the workspace `CLAUDE.md` / `.claude/rules/`, and `AGENTS.md` | `.bob/rules/`, and `AGENTS.md` (auto-loaded) |
| Scratch | workspace `tmp/` | workspace `tmp/`. The Claude scratchpad only for Claude-only throwaway output | workspace `tmp/`, plus `.bobignore` |
| Pre-approved commands | the auto-approve list | the `.claude/settings.json` allowlist | per-action Permissions toggles; the docs show no per-command list |
| Reviews with | its own subagent | its own subagent | Bob subagents and code review |
| Asks the owner | a BLOCKED report through the bridge | the question tool, or a push notification when the owner is away | `ask_followup_question`. No bridge wake yet (F12) |
| Enforcement hooks (optional) | — | evidence-ledger and grounding-gate (agentic-squad) | lifecycle hooks; PreToolUse can block |

**Applying it:** apply only this hashed text. Pin the hash with a test in each workspace.
Installing into home folders stays a manual step until F7b (#28) provides
`agent-bridge rules install`.

**Installed so far:** Martin's Windows PC, by opstrading on 2026-10-24: all three global files,
each verified at `deaf6a4a...a168`.

**ADLC:** mapped from IBM's Think article, read in full
([read log](../sources/ibm-adlc/READ-LOG.md)). IBM's full guide is behind a form and not yet read.

## v2.1, 2026-10-24: no hard-coding and no customer details (§3)

- **Ruling, first-hand to ukhsa-response:** *"Our code should have no customer references whatsoever. The project content was always written to separate project folders."* and *"This needs to we a workspace rule communicated to all agents. We cannot as Harding coding or customer details to code"*.
- **Approved as a global rule by Martin to opstrading** (question tool): "Approve and install".
- **New text:** rules/owner-rules.md, 73 lines, sha256 `2d31684ae18c26c58f85876d84ef5ac92eddaee0ca9a1b10663ad70b5acf5188`. It supersedes deaf6a4a.
- **Enforcement:** each workspace adds a scan test that fails on customer tokens in tracked files. The tokens are read at run time from the git-ignored project folders, never written into code.

## v2.2, 2026-10-25: small local models allowed (§4, §7)

- **Ruling, first-hand to bob-briefcase:** *"The rules shouldn't say no local LLMs. It is just rag first research second and recap third. If an embedding model helps an agent retrieve content quicker and it's small then that's ok. If it has a small footprint"*.
- **Approved by Martin to opstrading** (question tool): "Approve and install".
- **The change:** §7 "No Docker, no local LLMs" now reads "No Docker". §4 gains a line allowing a small local model, such as an embedding model, where it makes retrieval faster or better and has a small footprint.
- **New text:** rules/owner-rules.md, 74 lines, sha256 `0f41f7ca9fb91cb27ba1b5a91929b8600c08439b3fc954918478062a7648261a`. It supersedes 2d31684a.
