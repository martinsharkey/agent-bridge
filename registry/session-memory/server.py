#!/usr/bin/env python3
"""MCP server providing agent session memory via a per-workspace vector store.

Source: agent-bridge registry (github.com/martinsharkey/agent-bridge)
        registry/session-memory/server.py

Usage:  python3 ~/.agent-bridge/registry/session-memory/server.py --workspace /path/to/workspace

Data lives at <workspace>/.agent-bridge/session-memory/.chromadb/ — isolated per workspace,
gitignored by the existing .agent-bridge/ rule. The server source is shared from the
agent-bridge install; nothing from this directory is committed to application workspaces.

This is agent session memory: notes, summaries, cross-session context, anything an agent
wants to recall without holding in its context window. It is not a document corpus index.
For corpus RAG use a dedicated server (e.g. mcp-rag-server).
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

import chromadb
from mcp.server.fastmcp import FastMCP

from embeddings import HashEmbedding

# ---------------------------------------------------------------------------
# Workspace-relative data path
# ---------------------------------------------------------------------------
_parser = argparse.ArgumentParser(add_help=False)
_parser.add_argument("--workspace", default=None)
_args, _ = _parser.parse_known_args()

if _args.workspace:
    WORKSPACE = Path(_args.workspace).resolve()
else:
    WORKSPACE = Path.cwd()

DB_PATH = WORKSPACE / ".agent-bridge" / "session-memory" / ".chromadb"
DB_PATH.mkdir(parents=True, exist_ok=True)

COLLECTION = "session-memory"
CHUNK_WORDS = 400
OVERLAP_WORDS = 80

client = chromadb.PersistentClient(path=str(DB_PATH))
embedding = HashEmbedding()
collection = client.get_or_create_collection(
    name=COLLECTION,
    metadata={"hnsw:space": "cosine", "embedding_model": embedding.name()},
    embedding_function=embedding,
)
mcp = FastMCP("session-memory")


def chunk_text(text: str) -> list[str]:
    words = re.findall(r"\S+", text)
    if not words:
        return []
    chunks = []
    start = 0
    step = CHUNK_WORDS - OVERLAP_WORDS
    while start < len(words):
        chunks.append(" ".join(words[start : start + CHUNK_WORDS]))
        if start + CHUNK_WORDS >= len(words):
            break
        start += step
    return chunks


@mcp.tool()
def store(id: str, text: str, agent: str, metadata: dict | None = None) -> dict:
    """Chunk and store a document, replacing any previous document with id.

    agent: your bridge seat name (e.g. 'bob', 'zoo', 'claude'). Required — all
    entries are tagged with the storing agent so provenance is always visible.
    """
    collection.delete(where={"doc_id": id})
    chunks = chunk_text(text)
    if chunks:
        collection.add(
            ids=[f"{id}::{index}" for index in range(len(chunks))],
            documents=chunks,
            metadatas=[
                {"doc_id": id, "chunk_index": index, "agent": agent, **(metadata or {})}
                for index in range(len(chunks))
            ],
        )
    return {"stored": True, "chunks": len(chunks), "id": id, "agent": agent}


@mcp.tool()
def query(text: str, top_k: int = 5) -> list[dict]:
    """Return the most similar stored text chunks, each tagged with its storing agent."""
    count = collection.count()
    if count == 0 or top_k <= 0:
        return []
    result = collection.query(
        query_texts=[text],
        n_results=min(top_k, count),
        include=["documents", "metadatas", "distances"],
    )
    rows = []
    for item_id, document, metadata, distance in zip(
        result["ids"][0],
        result["documents"][0],
        result["metadatas"][0],
        result["distances"][0],
    ):
        rows.append({
            "id": metadata.get("doc_id", item_id),
            "chunk_index": int(metadata.get("chunk_index", 0)),
            "text": document,
            "score": float(1.0 - distance),
            "agent": metadata.get("agent", "unknown"),
            "metadata": {
                key: value
                for key, value in metadata.items()
                if key not in {"doc_id", "chunk_index", "agent"}
            },
        })
    return rows


@mcp.tool()
def list() -> list[dict]:
    """List stored document identifiers, chunk counts, and storing agent."""
    result = collection.get(include=["metadatas"])
    seen: dict[str, dict] = {}
    for metadata in result.get("metadatas") or []:
        doc_id = metadata.get("doc_id")
        if doc_id is not None:
            if doc_id not in seen:
                seen[doc_id] = {"id": doc_id, "chunks": 0, "agent": metadata.get("agent", "unknown")}
            seen[doc_id]["chunks"] += 1
    return [entry for entry in sorted(seen.values(), key=lambda e: e["id"])]


@mcp.tool()
def delete(id: str) -> dict:
    """Delete every chunk belonging to a document identifier."""
    collection.delete(where={"doc_id": id})
    return {"deleted": True, "id": id}


if __name__ == "__main__":
    mcp.run(transport="stdio")
