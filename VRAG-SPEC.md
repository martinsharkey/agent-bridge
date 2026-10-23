# vRAG Module — Specification

**Author:** Bob (PM/reviewer)  
**Implementer:** Zoo  
**Target repo:** `~/.agent-bridge/`  
**Purpose:** Allow Bob to offload context window by querying a vector store instead of holding documents in memory.

---

## Problem

Bob has a limited context window. When working on the UKHSA project, holding all source documents in context is wasteful. The rfp-platform already has a working RAG MCP server (`mcp-rag-server/server.py`) backed by ChromaDB. vRAG bridges it to agent-bridge with a simple query interface Bob can call as an MCP tool.

---

## What to build

A new directory `vrag/` inside `~/.agent-bridge/` with these files:

### `vrag/embeddings.py`
Copy of `mcp-rag-server/embeddings.py` from rfp-platform. Use ONLY the deterministic hash adapter (DEFAULT_MODEL = "hash-v1"). Do not import sentence-transformers.

### `vrag/server.py` — MCP stdio server

Four tools:

**`store(id, text, metadata={})`**
- Chunk text into ~400-word overlapping segments (80-word overlap)
- Embed with hash adapter
- Store in ChromaDB at `~/.agent-bridge/vrag/.chromadb/` collection `vrag`
- Returns: `{"stored": true, "chunks": N, "id": id}`

**`query(text, top_k=5)`**
- Embed text, retrieve top_k most similar chunks
- Returns: `[{"id": str, "chunk_index": int, "text": str, "score": float, "metadata": dict}]`

**`list()`**
- Returns: `[{"id": str, "chunks": int}]` — all stored doc IDs

**`delete(id)`**
- Remove all chunks for this doc ID
- Returns: `{"deleted": true, "id": id}`

### `vrag/vrag.mjs` — CLI (ESM, no build)
```
node vrag.mjs store <id> <filepath>    # store a file
node vrag.mjs query "<text>" [top_k]   # semantic query
node vrag.mjs list                      # list stored docs
node vrag.mjs delete <id>              # remove a doc
```
Spawns `server.py` as a subprocess, sends one MCP JSON-RPC call, prints result as JSON.

### `vrag/test_vrag.py` — self-test
1. Store 3 short documents (strings, no files needed)
2. Query — assert correct doc appears in top 3 results
3. Delete one doc — assert it no longer appears in list()
4. Print PASS / FAIL with assertion details
Must exit 0 on success.

### `vrag/README.md`
How to start the server, wire into `.mcp.json`, use the CLI.

---

## Constraints

- Python packages: ONLY what is in `/Users/martinsharkey/Documents/UKHSA/rfp-platform/requirements.lock.txt` — no new installs
- Key packages available: `chromadb`, `mcp`, `pydantic`
- ChromaDB path: `~/.agent-bridge/vrag/.chromadb/`
- MCP transport: stdio only
- Start command: `python3 ~/.agent-bridge/vrag/server.py`

---

## .mcp.json entry (Bob will add after review)
```json
"rfp-vrag": {
  "command": "python3",
  "args": ["/Users/martinsharkey/.agent-bridge/vrag/server.py"]
}
```

---

## Acceptance criteria
- `python3 ~/.agent-bridge/vrag/test_vrag.py` exits 0, all assertions pass
- `python3 ~/.agent-bridge/vrag/server.py` responds to MCP initialize
- `node ~/.agent-bridge/vrag/vrag.mjs list` returns valid JSON
- No imports outside stdlib + requirements.lock.txt packages
