# Workspace folder structure

This document defines how agent-bridge relates to the workspaces it serves. It covers two catalogues, the workspace profile pattern, and where data lives versus where source lives.

---

## The two catalogues

agent-bridge maintains two registries, each with a distinct job:

| Catalogue | File | What it describes |
|---|---|---|
| **Agent host catalogue** | `hosts/registry.json` | IDE/agent clients that connect to the bridge (Claude Code, Zoo Code, IBM Bob, VS Code, ...) |
| **MCP server catalogue** | `registry/` | MCP servers a workspace can pull from (backlog, future tools; session-memory is withdrawn until v0.8.0) |

These are complementary. The host catalogue describes *who* connects; the server catalogue describes *what tools* they use.

---

## Any workspace, any type

`agent-bridge init` works against any directory — a git repository, a plain folder, a design engagement, a pentest suite, a Bob Briefcase. The workspace type does not have to be software development. The profile declares what tools are needed; the bridge installs them.

---

## The workspace profile

A workspace declares what it needs in `.workspace-profile.json` (committed):

```json
{
  "profile": "rfp-platform",
  "registry": [
    { "id": "session-memory" },
    { "id": "backlog" }
  ]
}
```

`agent-bridge init` reads this profile, resolves each entry from `registry/`, and writes the correct `.mcp.json` entries with `--workspace ${CLAUDE_PROJECT_DIR}` so data lands in the workspace.

---

## Where things live

### Source — in the agent-bridge install

MCP server source lives in the agent-bridge registry (`~/.agent-bridge/registry/<id>/`). It is shared across all workspaces. It updates with agent-bridge releases. It is never copied into an application workspace.

### Data — in the workspace, inside `.agent-bridge/`

Runtime data (vector store databases, caches) lives at `<workspace>/.agent-bridge/<server-id>/`. This is:
- **Per-workspace** — each workspace has its own isolated store
- **Already gitignored** — the `.agent-bridge/` directory is excluded by the init-written `.gitignore` entry; no per-server gitignore entry is needed

Example for session-memory:

```
<workspace>/
└── .agent-bridge/           ← gitignored by .gitignore
    ├── init.json            ← marks this as an initialised workspace
    ├── session-memory/
    │   └── .chromadb/       ← vector store data (per-workspace, gitignored)
    ├── messages/            ← agent bridge mailbox
    └── audit/audit.jsonl   ← hash-chained audit trail
```

### Config — committed

`.mcp.json`, `.roo/mcp.json`, `.bob/mcp.json`, and `.workspace-profile.json` are committed. They reference the agent-bridge install via `${HOME}`, not `${workspaceFolder}`, for MCP servers sourced from the registry.

---

## What a workspace looks like

```
<workspace>/                              ← any directory: git repo, plain folder, briefcase, ...
│
├── .workspace-profile.json              ← committed: declares registry dependencies
├── .mcp.json                            ← committed: MCP server config for Claude Code / IBM Bob
├── .roo/mcp.json                        ← committed: MCP server config for Zoo Code
├── .bob/mcp.json                        ← committed: MCP server config for IBM Bob (if used)
├── .agent-bridge/                       ← gitignored runtime
│   ├── init.json
│   ├── session-memory/.chromadb/
│   └── audit/audit.jsonl
│
└── <everything the workspace is for>   ← code, docs, designs, bids, test suites, ...
    Nothing from the agent-bridge registry is committed here.
```

---

## The Bob Briefcase relationship

A Bob Briefcase (see `PLAN-BC-001`, `innovox-briefcases` repo) is a workspace with a profile, grounding corpora, and persona definitions. It uses agent-bridge as infrastructure — the same profile mechanism, the same registry. It is a separate product in a separate repo; it does not change the agent-bridge platform itself.

```
innovox-briefcases/
├── .workspace-profile.json   ← "I need: session-memory" (plus any briefcase-specific tools)
├── corpora/                  ← role-specific grounding documentation
├── personas/                 ← role persona definitions
└── bootstrap.sh              ← runs agent-bridge init, installs corpora
```

---

## What goes where — decision table

| Thing | Where | Committed? | Why |
|---|---|---|---|
| agent-bridge server + CLI | `~/.agent-bridge/` | N/A (own repo) | Platform install, own release cycle |
| MCP server source (session-memory, etc.) | `~/.agent-bridge/registry/<id>/` | N/A (own repo) | Part of agent-bridge platform |
| MCP server runtime data | `<workspace>/.agent-bridge/<id>/` | No — covered by `.agent-bridge/` gitignore | Per-workspace, ephemeral |
| Bob skills | `~/.bob/skills/` | N/A (own location) | Bob-specific, per-machine |
| workspace-installed tools (backlog.md) | `<workspace>/tools/<id>/` | Lock file only | Workspace-specific, gitignored source |
| backlog task records | `<workspace>/backlog/` | Yes | Project artefacts, not tool source |
| MCP config | `.mcp.json`, `.roo/mcp.json` | Yes | Config, not tool source |
| Workspace profile | `.workspace-profile.json` | Yes | Declares the workspace's tool needs |
| Workspace rules | `AGENTS.md`, `.roo/rules/` | Yes | Rules are project artefacts |
| Customer / client content | `bids/<bid-id>/` | No — gitignored | Never in shared code |
| Agent scratchpad | `tmp/` | No — gitignored | Never in `/tmp`, always here |

---

## Anti-patterns

| Anti-pattern | Example | Fix |
|---|---|---|
| MCP server source committed in application repo | `rfp-platform/vrag/server.py` tracked in git | Remove from git; source belongs in `~/.agent-bridge/registry/` |
| `.mcp.json` uses `${workspaceFolder}` to reference a registry server | `"${workspaceFolder}/vrag/server.py"` | Use `"${HOME}/.agent-bridge/registry/session-memory/server.py"` |
| Stale vendored copy of agent-bridge in the workspace | `rfp-platform/agent-bridge/` at v0.5.0 | Remove; the machine install is always current |
| MCP server data committed | `.chromadb/` tracked in git | Add to `.gitignore`; it is already covered by `.agent-bridge/` |
| Agent scratchpad in `/tmp` | `os.makedirs('/tmp/work')` | Use `<workspace>/tmp/` instead |
| Per-server gitignore entries for data | `vrag/.chromadb/` in `.gitignore` | Remove; `.agent-bridge/` ignore covers all runtime data |

---

## How `agent-bridge init` enforces this (B2 target state)

Once the workspace profile system is fully implemented (deferred — see `docs/proposals/`):

1. Read `.workspace-profile.json`
2. For each `registry` entry: verify it exists in `~/.agent-bridge/registry/`; write the correct `.mcp.json` entry with `--workspace ${CLAUDE_PROJECT_DIR}` and the host-appropriate variable substitution
3. Write `.agent-bridge/init.json`

`agent-bridge doctor` will flag any `.mcp.json` entry that points a registry server at a workspace path, or any registry server source tracked in application git.

---

## Sources

- agent-bridge README — `Set up a workspace` section
- B2 proposal — `docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md`
- Owner decisions 2026-10-29 — archived in `agent-bridge-platform-architecture-plan.md` (rfp-platform)
