# MCP Server Registry

This directory is the **MCP server catalogue** for agent-bridge. Each subdirectory is one MCP server that any workspace can pull from.

## Structure

```
registry/
└── <server-id>/
    ├── manifest.json   ← machine-readable: id, version, description, tools, data path, start args
    ├── server.py       ← MCP server source (or index.js / index.ts for Node servers)
    ├── test_*.py       ← self-test (must exit 0 on success, use a temp workspace dir)
    └── README.md       ← human-readable: what it does, how to use it, tool reference
```

## How it fits together

**Source lives here. Data lives in the workspace.**

- Server source is in `~/.agent-bridge/registry/<id>/` — shared, updated with agent-bridge releases.
- Runtime data (databases, caches) goes in `<workspace>/.agent-bridge/<id>/` — per-workspace, gitignored.
- No registry source is ever committed to an application workspace.

**Workspaces declare what they need** in `.workspace-profile.json`:

```json
{
  "profile": "my-workspace",
  "registry": [
    { "id": "backlog" }
  ]
}
```

`agent-bridge init` reads the profile and writes the correct `.mcp.json` entries, passing `--workspace` so data lands in the right place.

## Current entries

| id | version | runtime | what it does |
|---|---|---|---|
| `source-library` | 0.7.7 | node | Local, searchable source library: BM25 and exact-phrase search over the workspace's catalogued source texts, citation validation, and a tamper-evident retrieval ledger. Opt-in per workspace via the profile's `registry` entry (`{ "id": "source-library", "roots": [...] }`); meaning search is an open gap pending the owner's embedding decision. |

`session-memory` (agent session-memory vector store) is **withdrawn from the shipped registry until v0.8.0** (owner ruling, 2026-10-31): it returns with search and an owner-approved embedding model, which will also settle its python runtime. A workspace profile listing `session-memory` today resolves no registry server — the CLI's unknown-id path already skips it as the workspace's own business.

## Adding a new server

1. Create `registry/<id>/` with `manifest.json`, the server source, a self-test, and a README.
2. The manifest must include `id`, `version`, `description`, `toolCount`, `runtime`, `source`, `dataPath`, `startArgs`, and `tools`.
3. The self-test must use a temporary workspace directory — never write into the agent-bridge install.
4. Open a PR. The entry is not published until it passes `npm run test:full` and owner review.

## Relationship to `hosts/registry.json`

`hosts/registry.json` is the **agent host catalogue** — it describes the IDE/agent clients that connect to the bridge (Claude Code, Zoo Code, IBM Bob, Codex, VS Code). The `registry/` here is the **MCP server catalogue** — it describes the tools a workspace can use. They are complementary, not the same thing.
