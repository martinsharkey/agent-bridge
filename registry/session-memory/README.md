# session-memory

Agent session-memory vector store — a lightweight MCP server for shared agent memory across a workspace.

**Source:** `agent-bridge` registry — `registry/session-memory/`  
**This is not a document corpus index.** For corpus RAG (indexing tender documents, standards, codebases) use a dedicated server. This is for agent session context: notes, summaries, cross-session state, anything an agent wants to recall without holding in its context window.

## How data is stored

Data lives at `<workspace>/.agent-bridge/session-memory/.chromadb/` — inside the workspace's `.agent-bridge/` directory, which is gitignored. Each workspace has its own isolated store. The server source is shared from the agent-bridge install; nothing is committed to the application workspace.

## Start the MCP server

Pass `--workspace` so the data lands in the right place:

```sh
python3 ~/.agent-bridge/registry/session-memory/server.py --workspace /path/to/workspace
```

`.mcp.json` entry (written by `agent-bridge init`):

```json
"session-memory": {
  "command": "python3",
  "args": [
    "${HOME}/.agent-bridge/registry/session-memory/server.py",
    "--workspace",
    "${CLAUDE_PROJECT_DIR}"
  ]
}
```

## Tools

| Tool | Description |
|---|---|
| `store(id, text, agent)` | Chunk and store a document. `agent` is your bridge seat name — required for provenance. |
| `query(text, top_k)` | Semantic search. Returns chunks tagged with the storing agent. |
| `list()` | List all stored document IDs, chunk counts, and which agent stored them. |
| `delete(id)` | Remove all chunks for a document ID. |

## CLI

```sh
node ~/.agent-bridge/registry/session-memory/vrag.mjs --workspace /path/to/workspace store <id> <filepath>
node ~/.agent-bridge/registry/session-memory/vrag.mjs --workspace /path/to/workspace query "topic or question" 5
node ~/.agent-bridge/registry/session-memory/vrag.mjs --workspace /path/to/workspace list
node ~/.agent-bridge/registry/session-memory/vrag.mjs --workspace /path/to/workspace delete <id>
```

`--workspace` defaults to `$CLAUDE_PROJECT_DIR` then `cwd`.

## Self-test

```sh
python3 ~/.agent-bridge/registry/session-memory/test_vrag.py
```

Uses a temporary workspace directory — does not write into the agent-bridge install.
