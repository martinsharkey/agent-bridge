# Hot load and resume — design (agent-bridge v0.7.0)

**Status:** design approved section by section by the owner, 2026-10-25; this written spec awaits his review.
**Issue:** [#31](https://github.com/martinsharkey/agent-bridge/issues/31); it brings F13 ([#14](https://github.com/martinsharkey/agent-bridge/issues/14)) forward; shares an embedding decision with agenticsquadtemplate #5.
**Author:** bob-briefcase (lead). **Implementation:** Zoo, by stage, each reviewed and tested by the lead.

## 1. Intent (the owner's words, 2026-10-25)

- "It is supposed to hot load and pull updates itself and not lose where it is." (to opstrading)
- "I need the agent bridge to be fully automated and have the ability to correct itself when stale folder occurs." (to opstrading)
- Agents must survive **all four** interruptions: (1) a bridge update, (2) a VS Code reload or restart, (3) a context reset, (4) a handover to a different agent or model. (to bob-briefcase)
- State is recorded **both** automatically by the bridge (facts) **and** by agents (intent notes). (to bob-briefcase)
- The model is the memory idea of Alibaba-NLP VRAG / VimRAG — a pruned memory graph of the agent's work — **not** the existing `vrag/` folder (a hash-embedding store from Bob's 23 Oct spec, unrelated). (to bob-briefcase)
- "If an embedding model helps an agent retrieve content quicker and it's small then that's ok." (to bob-briefcase; owner rules v2.2 §4)

**Not taken from VRAG/VimRAG:** code (the repository has no licence file, so it cannot be copied), models (the local VRAG model needs an A100 80 GB), or its Python stack. Only the memory-graph-with-pruning idea is used, re-implemented here.

**Success criteria**
1. A bridge release reaches every machine and applies with no human step and no dropped agent connection (sections 6–7).
2. After any of the four interruptions, the agent receives a `resume` summary and continues from its last step; the requester is told.
3. `resume` and `recall` find relevant past work by exact text and by meaning.
4. Every behaviour below has a test seen failing first; the suite passes on macOS (Node 24, 20.12) and Windows (Node 20.15).

## 2. Stages (each a reviewed merge; release v0.7.0 after stage 4)

| Stage | Delivers | Interruptions covered |
|---|---|---|
| 1 | Journal + `note` + `resume`; automatic resume after reload | 2, 3, 4 |
| 2 | Meaning search (`recall`, hybrid in `resume`) + embedding decision record | quality of 2–4 |
| 3 | Server front end + swappable core | 1 (MCP side) |
| 4 | Doorbell shim + hot-swappable doorbell; Claude busy/idle | 1 (VS Code side) |

## 3. The journal (stage 1)

**Location:** `<workspace>/.agent-bridge/journal/<seat>.jsonl` — append-only, hash-chained exactly like the audit trail (`server/src/mailbox.ts`, `audit.jsonl`: `seq`, `prev`, `hash`, lock file). Never leaves the workspace; `.agent-bridge/` is git-ignored.

**Entry (one node of the memory graph):**
```
{ seq, ts, prev, hash, seat, kind, task, parent, refs[], text, source, data? }
```
- `kind`: `goal` | `step` | `evidence` | `decision` | `promise` | `blocked` | `done` | `abandoned`.
- `task`: groups entries into one piece of work (normally the bridge message id of the request).
- `parent`, `refs[]`: graph edges (a step belongs to a goal; evidence supports a decision; a delegated subtask is a child goal).
- `source`: `bridge` (messages), `host` (doorbell events), `hook` (Claude Code / Bob tool-call hooks), `agent` (intent notes). Only `agent` entries are what an agent *says*; the rest are observed.
- `data`: small structured payload (e.g. command, exit code, test counts, commit sha).

**Writers**
- Bridge server: every request received (`goal`), reply sent (`done`), cancel (`abandoned`), delegation (`goal` child).
- Doorbell: host task started/delegated/waiting/completed/aborted (`step`, `blocked`, `done`).
- Claude Code and Bob hooks: each tool call (`step`; tool name, target path, sha256 of output — never the full output), UserPromptSubmit/Stop (busy/idle markers, used in section 7).
- Agents: new MCP tool `note({kind, text, task?, refs?})` for decisions, promises and next steps.

**Safety:** every entry passes a secret-redaction step before it is written (reuse the workspace's secret scanner where one is registered; otherwise the bridge's own patterns, tested). No customer content is copied into `text` beyond what the agent itself writes.

## 4. `resume` (stage 1)

**Tool:** `resume({task?, seat?})` → a summary of at most ~2,000 tokens:
1. Open goals — status, latest decisions and promises, the agent's own next step (else the last observed step).
2. Evidence so far — tests passed/failed, commits, files touched (references, not content).
3. Blocked on — question, approval or delegated subtask, with ids.
4. **Pruned:** `abandoned` steps and anything superseded by a later entry on the same goal are left out of the summary (kept in the journal).

**Automatic use**
- After a VS Code reload the doorbell re-starts an interrupted request as a **new** host task whose text begins with that task's `resume` summary and "You were interrupted; continue from here." The requester gets one `RESUMED <message id>` note.
- Claude Code and Bob: the SessionStart hook injects the seat's `resume` summary.

**Authority:** any seat may resume its own work. Taking over another seat's task (`seat` argument) is allowed only for the policy's `lead` and the human seat.

**Never:** re-runs commands or re-sends finished work. It tells the agent where it was; the agent decides.

## 5. Meaning search (stage 2)

- `recall({query, task?, k})` and `resume`'s ranking use **hybrid retrieval**: exact text (BM25) + meaning (embeddings), combined by reciprocal rank fusion (rank-based, so neither score scale dominates).
- **Model:** small, CPU-only, offline, run in Node. Chosen by a vendor-first decision record (F17) covering licence, size, memory, speed, offline use, maintenance and the runtime (e.g. transformers.js). Candidates to evaluate from their official pages first: all-MiniLM-L6-v2, bge-small-en-v1.5 *[RECALL_UNVERIFIED: names and sizes until the decision record checks them]*.
- Downloaded once into the bridge's own data folder with its sha256 recorded; never committed.
- **Fallback:** model missing or failing to load → exact-text search only, and the result says so.
- **Index:** a small embedding file beside each journal, updated on append, rebuilt from the journal if deleted (the journal is the source of truth).
- **Shared with agenticsquadtemplate #5:** the same model and decision record add the meaning half to innovox-evidence, with golden queries for both modes.

## 6. Hot-swappable server (stage 3)

- **Front end** (`server/front.js`, ~150 lines, its own version, rarely changed) is what every MCP config points at. It owns the agent's stdio connection and forwards JSON-RPC both ways to a **core** child process (today's server) started from the installed release folder.
- **On a new release** (UPDATE APPLIED broadcast, or the installed version changing): start a new core; replay the agent's `initialize`; route new requests to the new core; let in-flight requests on the old core finish (cap: 5 minutes, configurable; a call still running at the cap gets an error reply telling the agent to retry); stop the old core.
- If tools changed, send `notifications/tools/list_changed` (MCP TypeScript SDK `protocol.md:168`, `tools: { listChanged: true }`). A client that ignores it sees the new tools at its next restart.
- **Failure:** a new core that fails to start or to initialize is discarded; the old core keeps serving; `UPDATE FAILED <reason>` is broadcast and recorded for `doctor`.
- **Front-end change:** needs an agent restart (covered by `resume`); `doctor` reports a front-end version mismatch.
- `init` and `doctor --fix` point configs at the front end; existing installs migrate once via the v0.6.1 self-healing path.

## 7. Hot-swappable doorbell (stage 4)

- **Shim:** the VSIX contains only a shim that loads `doorbell.js` from the installed release folder, calls `start(handover)` and `stop()`.
- **On a new release:** old `stop()` clears timers and removes its listeners on the host's events *[to verify: the roo-family API's listener removal — Tier B, test it]*; hands over in-flight state (current request, task id, delegation and approval waits — also persisted in `inflight-<seat>.json`); the shim loads the new `doorbell.js` and calls `start(handover)`. The host's own task is untouched.
- **Window reload only when the shim itself changes** (manifest commands or settings); then the v0.6.0 rule applies (reload when idle, then resume) — and "idle" now also requires every **Claude Code** seat idle, from the journal's UserPromptSubmit/Stop markers. This closes the v0.6.0 gap where a reload could interrupt a Claude turn.
- **Failure:** the shim restarts the previous release's doorbell, broadcasts UPDATE FAILED, and records it for `doctor`.

## 8. Error handling summary

| Failure | Behaviour |
|---|---|
| Journal write fails | The action proceeds; the failure is audited and shown by `doctor`; never blocks the agent. |
| Journal chain broken | `doctor` reports the first bad `seq`; `resume` still reads valid entries before it. |
| Embedding model unavailable | Exact-text search only; result labelled. |
| New core fails | Old core keeps serving; UPDATE FAILED. |
| New doorbell fails | Previous doorbell restarted; UPDATE FAILED. |
| Resume after reload but host busy with an owner task | Waits; never interrupts an owner task. |

## 9. Tests (each seen failing first)

- Journal: append and chain verify; redaction removes a planted secret; concurrent writers keep the chain valid.
- `resume`: open goal with promise and next step appears; abandoned and superseded entries are pruned; summary stays within budget; a non-lead seat cannot take over another seat's task.
- Reload: an interrupted request is restarted with the summary and one RESUMED note; nothing is re-run.
- Recall: golden queries for exact text and meaning; fallback when the model is absent.
- Server swap: in-flight calls finish on the old core, new calls hit the new core, connection never drops; failed core leaves the old one serving; tools/list_changed sent; 100 messages across a swap with no loss or duplicate.
- Doorbell swap: a running fake host task gets exactly one correct reply; no duplicate listeners after 10 swaps; approval and delegation waits survive; failed load rolls back; a shim change waits for Claude and host idle.
- Cross-platform: the full suite on macOS (Node 24, 20.12) and Windows (Node 20.15) before the v0.7.0 tag.

## 10. Out of scope

Approvals work (#7, #26, #29) moves to v0.8.0. Federation (#20) and the knowledge registry (#17) are unchanged. No visual (image) retrieval — the owner chose memory, not visual RAG.

## 11. Workspace isolation (#53, added 2026-10-26)

**Owner's decision (verbatim):** "each workspace needs to run in isolation to prevent leaks across workspaces. there should be local intra workspace communications allowed between all agents in that workspace for example i have claude, zoo, codex and bob in one workspace in ukhsa response, but the lead consultant should be able to communicate on a global bridge with a global master agent or other consultant agents where it needs to fault find issues with the agent-bridge or ask questions"

- **Per-workspace bridge.** The releases live in `<workspace>/.agent-bridge/runtime/<version>/`. The staging folder, previous copy, update lock and update state live alongside under `<workspace>/.agent-bridge/runtime/`. Nothing is written under the home directory except the editor extension, which the host requires per user. `.agent-bridge/` is already git-ignored.
- **The front end (section 6) starts its core from the workspace's runtime,** and every MCP config and hook points at the workspace copy through host-expanded variables (`${workspaceFolder}`, `${CLAUDE_PROJECT_DIR}`, and `USERPROFILE` on Windows, per #50). There are no absolute or home paths.
- **The updater runs per workspace.** Each window updates its own workspace's runtime. Two windows on two workspaces never touch each other's files or lock.
- **Local bus for every agent:** all agents in the workspace, on any host (Claude, Zoo, Codex, Bob), talk through the workspace mailbox, as today.
- **Global bus for the lead only.** It is designed in #47, with #20 and #56. Only the policy `lead` seat connects, and only for bridge fault-finding and questions. No project work or content crosses. The bridge enforces this; it does not rely on agents' goodwill.
- **Migration:** v0.6.x installs in `~/.agent-bridge` move to the workspace runtime through the self-heal repair (v0.6.4), with no manual steps. The old home copy is kept read-only until every workspace on the machine has moved, then removed by the bridge.
- **Tests:**
  - a fresh install and an update write nothing under the home directory except the extension;
  - two workspaces update independently;
  - every hook and MCP path resolves inside the workspace;
  - doctor FAILs on any path outside the workspace, other than the extension.
