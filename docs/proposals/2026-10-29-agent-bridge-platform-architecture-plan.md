# Agent-Bridge Platform Architecture Plan

**Date:** 2026-10-29
**Status:** OWNER DECISIONS RECORDED — ready for implementation
**Author:** Bob
**Scope:** Restructuring `martinsharkey/agent-bridge` as a platform with a proper MCP server registry; clarifying the relationship to Bob Briefcases and the broader Innovox product track

## Owner decisions (recorded 2026-10-29)

| Decision | Answer |
|---|---|
| Server ID | **`session-memory`** — rename from `rfp-vrag` now. Names must describe function, not the project they were first built for. |
| Data path | **Inside `.agent-bridge/`** in the workspace — `<workspace>/.agent-bridge/session-memory/.chromadb/`. Gitignored by the existing `.agent-bridge/` rule. No separate gitignore entry needed. |
| Workspace generalisation | **The workspace profile model applies to any workspace** — a GitHub repo, a plain folder, a design engagement, a pentest suite, a briefcase. `agent-bridge init` must work against any directory. The profile declares the tools; the work type does not have to be software development. |
| Commit order | **Agent-bridge first, rfp-platform second.** rfp-platform's `.mcp.json` must point at a path that already exists. |

---

## 1. What this plan addresses

Three things have become tangled. This plan separates them cleanly:

| Concern | What it is | Where it lives |
|---|---|---|
| **Agent-bridge platform** | Messaging infrastructure, workspace init, MCP registry, onboarding flow, ADLC governance | `martinsharkey/agent-bridge` |
| **Bob Briefcase product** | Role-specific downloadable workspace packages for IBM Bob consultants | `innovox-briefcases` (separate repo, separate track — PLAN-BC-001) |
| **rfp-platform** | A bid pipeline application — a workspace built using agent-bridge tooling | `rfp-platform` (its own project) |

vRAG has been caught between these. It is a small MCP server utility — one item in the agent-bridge registry — not a product, not a separate project.

---

## 1b. The user journey (the onboarding flow)

This is the flow the platform must support. It is the foundation everything else sits on.

```
1. User opens IBM Bob (VS Code) in any folder — fresh project, blank dir, anything
       ↓
2. Bob connects to agent-bridge as an MCP server (from .mcp.json, or on first run via a global install)
       ↓
3. Agent-bridge MCP server returns its instructions to Bob on connection:
   "Call whoami. If this workspace is not initialised, call setup to begin onboarding."
       ↓
4. Bob calls whoami → agent-bridge detects workspace is NOT initialised (no init.json, no host config)
   → returns an onboarding payload:
     - What agent-bridge is and what it provides
     - The list of available workspace profiles / briefcases from the registry catalogue
     - Instructions: "Show the user these options. Ask which they want. Then call init with their choice."
       ↓
5. Bob presents the options to the user in plain language.
   User selects: "Software development workspace" / "Architecture Consultant Briefcase" / "Pentest suite" / etc.
       ↓
6. Bob calls agent-bridge init with the chosen profile.
   agent-bridge init:
     - Writes .agent-bridge/init.json (marks workspace as initialised)
     - Writes .mcp.json / .roo/mcp.json / .bob/mcp.json for each host
     - Installs registry-declared MCP servers (session-memory, backlog, etc.)
     - Writes .workspace-profile.json
     - Writes .gitignore entries
     - Writes workspace rules (AGENTS.md scaffold, .roo/rules/, .bob/rules/)
       ↓
7. Bob tells user: "Workspace is ready. Reload VS Code to activate all tools."
   User reloads. All declared MCP servers are live. Work begins.
```

**What exists today vs what needs building:**

| Step | Today | Needs |
|---|---|---|
| 2 — Bob connects | Works when .mcp.json already written | Needs a global/first-run path for fresh installs |
| 3 — onboarding detection | `requireInitialised` throws an error when not init'd | Must return a structured onboarding payload instead of throwing |
| 4 — catalogue listing | Does not exist | `whoami` (or a new `setup` tool) must return available profiles |
| 5 — user choice | Does not exist | Profiles must be described in registry manifests |
| 6 — init from profile | `init` writes agent-bridge config only | Must also install registry-declared MCP servers, write workspace scaffold |
| 7 — confirmation | Session-start hook does this partially | Should include explicit "ready" confirmation with what was installed |

---

## 2. The correct mental model (updated)

```
USER opens IBM Bob in any folder
         │
         ▼
martinsharkey/agent-bridge (installed once at ~/.agent-bridge/)
│
│   On connect: detects if workspace is initialised
│   If NOT: returns onboarding payload to Bob (profile catalogue + setup instructions)
│   If YES: normal operation (messaging, session memory, etc.)
│
├── hosts/registry.json       ← AGENT HOST catalogue (unchanged)
│                                Claude Code, Zoo, IBM Bob, VS Code...
│
├── registry/                 ← MCP SERVER catalogue (NEW — this plan builds it)
│   ├── README.md             ← explains the catalogue pattern
│   ├── session-memory/       ← agent session-memory RAG (was "vRAG")
│   │   ├── manifest.json     ← id, description, tools, install instructions
│   │   ├── server.py         ← MCP server source (moved from top-level vrag/)
│   │   ├── embeddings.py
│   │   ├── vrag.mjs
│   │   ├── test_vrag.py
│   │   └── README.md
│   └── (future: backlog/, pentest-suite/, design-tools/, ...)
│
├── profiles/                 ← WORKSPACE PROFILE definitions (NEW — future phase)
│   ├── software-dev.json     ← "needs: session-memory, backlog; rules: ADLC"
│   ├── pentest.json          ← "needs: session-memory, pentest-suite; rules: OWASP"
│   ├── design-team.json      ← "needs: session-memory, design-tools; rules: ..."
│   └── (briefcase profiles supplied by innovox-briefcases, registered here by reference)
│
└── server/src/index.ts       ← MCP server (whoami now returns onboarding payload when not init'd)


Any workspace — git repo, plain folder, pentest dir, briefcase, anything
│
├── .workspace-profile.json   ← committed: "I am a software-dev workspace, I need session-memory"
├── .mcp.json                 ← committed: generated by init, points at ~/.agent-bridge/registry/...
├── .agent-bridge/            ← gitignored runtime: mailbox, init.json, session-memory data
│   ├── init.json
│   ├── session-memory/
│   │   └── .chromadb/        ← per-workspace vector store data
│   └── audit/audit.jsonl
└── <everything the workspace is actually for — code, docs, designs, etc.>


Bob Briefcase (innovox-briefcases — separate product, separate repo, separate plan)
│   Uses agent-bridge as infrastructure. Registers its profiles in agent-bridge's
│   profiles/ catalogue so users can discover them through the standard onboarding flow.
│
├── .workspace-profile.json   ← "I am an architecture-consultant briefcase"
├── corpora/                  ← role-specific grounding documentation
├── personas/                 ← role persona definitions
└── bootstrap.sh              ← runs agent-bridge init + installs corpora
```

---

## 3. What changes in `agent-bridge`

### 3.0 Scope boundary for this plan

This plan builds the **registry/ directory structure** and fixes the **immediate vRAG/session-memory placement**. The full onboarding flow (onboarding payload from `whoami`, `profiles/` catalogue, `init` reading profiles automatically) is a **separate future phase** requiring TypeScript source changes, CLI changes, and a new test suite. That is deferred in section 7. The `profiles/` directory shown in section 2 is the target state; it is not built by this plan.

### 3.1 Create `registry/` — the MCP server catalogue

Each subdirectory is one MCP server. Each contains:
- `manifest.json` — id, version, description, tool count, data-path convention, tool schema
- The server's source code
- A self-test script
- A README

`vrag/` at the repo root becomes `registry/session-memory/`. The MCP server id changes from `rfp-vrag` to `session-memory`.

### 3.2 Update `vrag/server.py` → `registry/session-memory/server.py`

Two changes to the server:
1. Accept `--workspace <path>` argument. The `.chromadb/` data directory is placed at `<workspace>/.agent-bridge/session-memory/.chromadb/` — inside the workspace's `.agent-bridge/` directory, which is already gitignored. Each workspace gets isolated data; no separate gitignore entry is needed.
2. Merge the agent-provenance improvements from the rfp-platform diverged copy: `agent` parameter on `store`, surfaced in `query` and `list` results.

### 3.3 Update `vrag.mjs` → `registry/session-memory/vrag.mjs`

The CLI must pass `--workspace <dir>` when spawning the server subprocess. The CLI itself accepts `--workspace <dir>` as an argument.

### 3.4 Update `test_vrag.py` → `registry/session-memory/test_vrag.py`

Use a `tempfile.mkdtemp()` workspace directory so the self-test does not write into the agent-bridge install directory. Clean up on exit.

### 3.5 Update `docs/workspace-structure.md`

Rewrite to reflect the correct model:
- Two catalogues: `hosts/registry.json` (agent hosts) and `registry/` (MCP servers)
- Data path: `<workspace>/.agent-bridge/<server-id>/` — already gitignored
- `.workspace-profile.json` as the committed workspace declaration
- Any workspace type — not just software projects
- Bob Briefcase relationship: uses the same profile mechanism, separate product
- Anti-patterns: "source committed in application repo" as the canonical error

### 3.6 Archive `VRAG-SPEC.md`

Move to `docs/archive/VRAG-SPEC.md`. It was a planning document for a delivered feature. The canonical reference is now `registry/session-memory/README.md` and `registry/session-memory/manifest.json`.

---

## 4. What changes in `rfp-platform`

### 4.1 Remove `vrag/` source from the application repo

The source belongs in agent-bridge (`registry/session-memory/`). The rfp-platform must not duplicate it.

Current state after `7043bdb`: `vrag/` source is committed in rfp-platform. This must be reverted.

### 4.2 Update `.mcp.json`

Point `session-memory` at `${HOME}/.agent-bridge/registry/session-memory/server.py` with `--workspace ${CLAUDE_PROJECT_DIR}`.

### 4.3 Update `.gitignore`

Remove the `vrag/.chromadb/` and `vrag/__pycache__/` entries. Data now lands inside `.agent-bridge/session-memory/` which is already covered by the existing `.agent-bridge/` ignore rule. No new entry needed.

### 4.4 Add `.workspace-profile.json`

Declare what this workspace needs from the registry:

```json
{
  "profile": "rfp-platform",
  "registry": [
    { "id": "session-memory" },
    { "id": "backlog" }
  ]
}
```

---

## 5. What does NOT change

- The Bob Briefcase product track (PLAN-BC-001) — separate product, separate repo, separate plan. Not touched.
- PLAN-014 (Agentic Squad Template) — separate workspace. Not touched.
- The rfp-platform application code, delivery sprint, and Codex work — not affected.
- `hosts/registry.json` — the agent host catalogue is unchanged.
- The bridge server TypeScript source (`server/src/`) — no changes in this plan.
- The CLI `init` command logic — no changes in this plan (profile-reading is deferred).
- The VS Code extension — not touched.

---

## 6. Sub-tasks

### Sub-task A — Restructure agent-bridge: create `registry/` and move session-memory

**Intent:** Establish the MCP server registry directory structure in agent-bridge. Move vRAG source into it with the correct name and updated server code.

**Expected outcomes:**
- `registry/session-memory/` exists with all 5 source files, updated `server.py`, and a `manifest.json`
- `registry/` contains a `README.md` explaining the catalogue pattern
- Top-level `vrag/` is removed
- `VRAG-SPEC.md` is archived to `docs/archive/VRAG-SPEC.md`
- `docs/workspace-structure.md` is rewritten to reflect the correct model
- All committed, pushed to agent-bridge main

**Steps:**
1. Create `registry/session-memory/` with `manifest.json`
2. Copy `vrag/server.py` → `registry/session-memory/server.py` with `--workspace` arg and agent-provenance changes
3. Copy `vrag/embeddings.py`, `vrag/vrag.mjs`, `vrag/test_vrag.py`, `vrag/README.md`
4. Update `vrag.mjs` to pass `--workspace` to the server subprocess
5. Update `test_vrag.py` to use a temp workspace directory
6. Create `registry/README.md`
7. Remove `vrag/` directory
8. Move `VRAG-SPEC.md` to `docs/archive/`
9. Rewrite `docs/workspace-structure.md`
10. Commit and push

**Status:** `[ ] pending`

---

### Sub-task B — Fix rfp-platform: remove vrag source, update MCP config

**Intent:** Remove the vRAG source files that were wrongly committed to rfp-platform. Point the MCP config at the agent-bridge registry install. Add a workspace profile.

**Expected outcomes:**
- `vrag/` source is removed from git tracking in rfp-platform; untracked files on disk are the only remnant (safe to delete)
- `.mcp.json` has a `session-memory` entry pointing at `${HOME}/.agent-bridge/registry/session-memory/server.py` with `--workspace ${CLAUDE_PROJECT_DIR}`
- `.roo/mcp.json` has the equivalent entry using `${workspaceFolder}` and `${env:HOME}`
- `.gitignore` — `vrag/.chromadb/` and `vrag/__pycache__/` entries removed (covered by existing `.agent-bridge/` rule)
- `.workspace-profile.json` committed declaring this workspace's registry dependencies
- All committed to `integration/pipeline-20261026`

**Steps:**
1. `git rm -r vrag/` (remove source from git tracking; untracked on-disk copy remains until manually deleted)
2. Update `.mcp.json` — rename `rfp-vrag` to `session-memory`, point at `${HOME}/.agent-bridge/registry/session-memory/server.py`, add `--workspace ${CLAUDE_PROJECT_DIR}`
3. Update `.roo/mcp.json` — same, using `${env:HOME}` and `${workspaceFolder}`
4. Update `.gitignore` — remove `vrag/.chromadb/` and `vrag/__pycache__/` lines
5. Add `.workspace-profile.json`
6. Commit

**Status:** `[ ] pending`

---

### Sub-task C — Update `docs/workspace-structure.md` in agent-bridge

**Intent:** Correct the document written in a previous session that misclassified vRAG as a "machine tool" with shared data. Describe the actual model accurately.

**Expected outcomes:**
- Document accurately describes the two-catalogue pattern: `hosts/registry.json` (agent hosts) and `registry/` (MCP servers)
- Document explains that `agent-bridge init` works against any directory — not just git repos; any workspace type (software build, design engagement, pentest suite, briefcase) uses the same profile mechanism
- Document explains the data path: `<workspace>/.agent-bridge/<server-id>/` — already gitignored, no extra configuration needed
- Document explains `.workspace-profile.json` as the committed declaration of which registry entries a workspace uses
- The Bob Briefcase relationship is noted: a briefcase is a workspace with a profile, corpora, and personas — uses the same platform infrastructure
- Anti-patterns table updated: removes the now-resolved vRAG incident; adds "source committed in application repo" as the canonical anti-pattern

**Status:** `[ ] pending`

---

## 7. What is explicitly deferred

These are real future needs identified during planning. They must not be built as part of this plan.

| Deferred item | Why deferred |
|---|---|
| Onboarding flow: `whoami` returning a structured payload when workspace not initialised | Requires TypeScript changes to `server/src/index.ts` and new tests. Own PR. |
| `profiles/` directory and profile catalogue | Depends on onboarding flow. Needs design for how briefcase profiles register themselves. |
| `agent-bridge init` reading `.workspace-profile.json` automatically | Requires CLI changes and test suite updates. Implement after registry structure is agreed. |
| Onboarding: new `setup` MCP tool or guided init flow | Depends on profiles catalogue. Future phase. |
| `registry/backlog/manifest.json` | npm-installed workspace tool; registry entry shape differs from Python MCP server. Separate design needed. |
| Bob Briefcase workspace profile integration | PLAN-BC-001, separate product track. |
| Additional registry entries beyond session-memory | Only session-memory is in scope here. Pattern is established; others follow. |

## 8. Notes for implementation

- Sub-task A (agent-bridge) must complete and push **before** Sub-task B (rfp-platform) begins. rfp-platform's `.mcp.json` must reference a path that already exists.
- The `vrag/` on-disk untracked files in rfp-platform (left from `7043bdb`) are harmless — they are not git-tracked after Sub-task B. They can be deleted manually at any time.
- `.roo/mcp.json` in rfp-platform currently has **no** `session-memory` entry — it must be added in Sub-task B alongside the `.mcp.json` update.
- The SessionStart hook in rfp-platform's `.claude/settings.json` references `${CLAUDE_PROJECT_DIR}/agent-bridge/cli/agent-bridge.mjs` — this is the vendored agent-bridge copy issue, a separate concern not in scope for this plan.
- Sub-tasks A and C can be done together (both are agent-bridge changes in one commit).
