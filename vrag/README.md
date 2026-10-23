# vRAG

A local MCP stdio service that stores and semantically retrieves text chunks using ChromaDB and the deterministic `hash-v1` embedding adapter. It does not use sentence-transformers or network services.

## Start the MCP server

```sh
python3 ~/.agent-bridge/vrag/server.py
```

Add this server entry to agent-bridge's `.mcp.json`:

```json
"rfp-vrag": {
  "command": "python3",
  "args": ["/Users/martinsharkey/.agent-bridge/vrag/server.py"]
}
```

The stdio MCP tools are `store(id, text, metadata)`, `query(text, top_k)`, `list()`, and `delete(id)`. Persistent data is stored in `~/.agent-bridge/vrag/.chromadb/`, collection `vrag`.

## CLI

The ESM CLI launches the MCP server as a subprocess and makes one tool call:

```sh
node ~/.agent-bridge/vrag/vrag.mjs store handbook ./handbook.txt
node ~/.agent-bridge/vrag/vrag.mjs query "document retrieval workflow" 5
node ~/.agent-bridge/vrag/vrag.mjs list
node ~/.agent-bridge/vrag/vrag.mjs delete handbook
```

Results are printed as JSON. Store chunks text into overlapping segments of up to 400 words with an 80-word overlap. Re-storing an ID replaces its previous chunks.

## Self-test

Run `python3 ~/.agent-bridge/vrag/test_vrag.py`. The test creates isolated test documents, checks retrieval and deletion, and cleans them up.
