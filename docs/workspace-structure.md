# Workspace folder structure

This document defines the canonical layout for a project workspace that uses agent-bridge.
It separates three distinct concerns that must never be mixed:

1. **Machine tools** — developer tools installed once per machine, shared across all workspaces
2. **Workspace tools** — tools isolated to this workspace, gitignored, declared in the profile
3. **The project** — the thing being built; no developer tooling committed here

The structure below is grounded in `rfp-platform` (the reference workspace) and the lessons
from the vRAG misplacement of 2026-10-28.

---

## Machine tools — live outside every project repo

These are installed once per machine under `~/.agent-bridge/`, sourced from their own
registries. They are never committed into a project repo, never referenced with
`${workspaceFolder}`, and never appear in a project `.gitignore` (because they don't belong
there at all).

```
~/.agent-bridge/            ← cloned from github.com/martinsharkey/agent-bridge
│                             updated automatically from release tags
├── server/build/index.js   ← the MCP stdio server (built by npm run setup)
├── cli/agent-bridge.mjs    ← CLI for shell use
├── extension/              ← VS Code extension VSIX
├── vrag/                   ← session-memory vector store (MCP server)
│   ├── server.py           ← MCP server — referenced as ${HOME}/.agent-bridge/vrag/server.py
│   ├── embeddings.py
│   └── .chromadb/          ← runtime data, persists across workspaces
├── rules/owner-rules.md    ← binding rules for all agents, all workspaces
├── docs/proposals/         ← agent proposals and roadmap
└── .agent-bridge/          ← runtime mailbox for the agent-bridge install itself
    └── audit/audit.jsonl

~/.bob/skills/              ← Bob skills, each in its own folder
├── innovox-brand/          ← Innovox brand system (SKILL.md + brand files)
├── dcb0129-clinical-risk/
└── ...
```

`.mcp.json` entries for machine tools use `${HOME}`, never `${workspaceFolder}`:

```json
{
  "agent-bridge": { "command": "node", "args": ["${HOME}/.agent-bridge/server/build/index.js"] },
  "rfp-vrag":     { "command": "python3", "args": ["${HOME}/.agent-bridge/vrag/server.py"] }
}
```

---

## Workspace tools — isolated, gitignored, declared in the profile

These are tools that serve a specific workspace but are not part of what is being built.
They live inside the workspace folder but are **fully gitignored** — only their configuration
and lock file are committed, never the tool's own source or data.

```
<workspace>/
└── tools/
    └── backlog.md/               ← delivery board (backlog.md 1.55.3)
        ├── package.json          ← committed: declares the pinned version
        ├── package-lock.json     ← committed: integrity-locked
        └── node_modules/         ← gitignored: installed by npm ci --ignore-scripts
```

`.mcp.json` entries for workspace tools use `${workspaceFolder}`:

```json
{
  "backlog": {
    "command": "node",
    "args": ["${workspaceFolder}/tools/backlog/node_modules/backlog.md/cli.js",
             "mcp", "start", "--cwd", "${workspaceFolder}"]
  }
}
```

The profile (B2) declares which workspace tools apply, so `agent-bridge init` can install
them and write the correct config:

```json
{
  "workspace_tools": [
    { "id": "backlog.md", "version": "1.55.3", "path": "tools/backlog",
      "gitignore": ["node_modules/", ".data/"] }
  ]
}
```

---

## The project — no developer tooling committed here

Everything else in the workspace root is the product being built. Developer tooling has no
place in this tree.

```
<workspace>/
├── .agent-bridge/          ← gitignored runtime mailbox (written by agent-bridge init)
│   ├── init.json           ← marks this as an initialised workspace
│   ├── messages/           ← per-message JSON files
│   ├── agents/             ← seat heartbeats
│   └── audit/audit.jsonl   ← hash-chained audit trail
│
├── .mcp.json               ← committed: MCP server config for Bob/Claude Code
├── .roo/mcp.json           ← committed: MCP server config for Zoo
├── .claude/settings.json   ← committed: hooks (SessionStart wake, etc.)
├── .roo/rules/             ← committed: Zoo workspace rules
├── .bob/rules/             ← committed: Bob workspace rules
│
├── AGENTS.md               ← committed: workspace rules for all agents
├── CLAUDE.md               ← committed: Claude-specific rules
│
├── .workspace-profile.json ← committed: declares this workspace's tool needs (B2)
│                             { "profile": "rfp-platform",
│                               "machine_tools": ["agent-bridge", "vrag"],
│                               "workspace_tools": ["backlog.md"] }
│
├── scripts/                ← committed: project pipeline scripts
├── schemas/                ← committed: project JSON schemas
├── docs/                   ← committed: project documentation
├── plans/                  ← committed: project plans
├── backlog/                ← committed: backlog.md task records (Markdown, not tool source)
│
├── bids/                   ← gitignored: all customer content
│   └── .gitkeep
├── .runtime/               ← gitignored: pipeline runtime state
├── .backups/               ← gitignored: pre-run snapshots
├── tmp/                    ← gitignored: scratch space (agents use this, never /tmp)
│
├── node_modules/           ← gitignored
├── package.json            ← committed: project JS dependencies
└── requirements.txt        ← committed: project Python dependencies
```

---

## What goes where — decision table

| Thing | Where | Committed? | Why |
|---|---|---|---|
| agent-bridge server + CLI | `~/.agent-bridge/` | N/A (own repo) | Machine-wide, own release cycle |
| vRAG session memory | `~/.agent-bridge/vrag/` | N/A (own repo) | Machine-wide, shared across workspaces |
| Bob skills | `~/.bob/skills/` | N/A (own location) | Bob-specific, per-machine |
| backlog.md tool | `tools/backlog/` | Lock file only | Workspace-specific, isolated |
| backlog task records | `backlog/` | Yes | These are project artefacts, not tool source |
| MCP config | `.mcp.json`, `.roo/mcp.json` | Yes | Config, not tool source |
| Workspace rules | `AGENTS.md`, `.roo/rules/`, `.bob/rules/` | Yes | Rules are project artefacts |
| Customer/client content | `bids/<bid-id>/` | No — gitignored | Never in shared code |
| Pipeline runtime state | `.runtime/` | No — gitignored | Ephemeral |
| Agent scratchpad files | `tmp/` | No — gitignored | Never in /tmp, always here |
| A vendored copy of agent-bridge source | Anywhere in the workspace | **No** | Stale immediately; use the machine install |

---

## Anti-patterns (and what went wrong)

| Anti-pattern | Example | Fix |
|---|---|---|
| Machine tool source committed in project | `rfp-platform/vrag/server.py` committed | Remove from git, gitignore `vrag/`, point `.mcp.json` at `~/.agent-bridge/vrag/` |
| `.mcp.json` uses `${workspaceFolder}` for a machine tool | `"${workspaceFolder}/vrag/server.py"` | Change to `"${HOME}/.agent-bridge/vrag/server.py"` |
| Stale vendored copy of agent-bridge | `rfp-platform/agent-bridge/` at v0.5.0 | Gitignore or remove; the machine install is always current |
| Customer content outside `bids/` | Filenames or ids in shared scripts | Move to `bids/<bid-id>/`, read from config at runtime |
| Agent scratchpad in `/tmp` | `os.makedirs('/tmp/work')` | Use `workspace/tmp/` instead |

---

## How `agent-bridge init` enforces this (B2 target state)

Once the workspace profile (B2) is implemented, `agent-bridge init` will:

1. Read `.workspace-profile.json`
2. For each `machine_tools` entry: verify it is installed at its `~/.agent-bridge/...` path;
   write `${HOME}/...` into `.mcp.json`
3. For each `workspace_tools` entry: install into `tools/<id>/` if missing (`npm ci
   --ignore-scripts`); add its `gitignore` patterns to `.gitignore`; write
   `${workspaceFolder}/tools/...` into `.mcp.json`
4. Write `.agent-bridge/init.json`

`agent-bridge doctor` will flag any `.mcp.json` entry that uses `${workspaceFolder}` to point
at a declared machine tool, or any machine-tool source file tracked by git.

---

## Source

- rfp-platform workspace (reference): structure observed 2026-10-28
- vRAG misplacement incident: 2026-10-28; fixed in commit 67f8c4b
- B2 proposal (workspace profile + registry): `docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md`
- agent-bridge README `## Set up a workspace` section: what `init` currently writes
