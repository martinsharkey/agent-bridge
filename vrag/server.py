#!/usr/bin/env python3
"""Small stdio MCP server exposing a local vector store."""

from __future__ import annotations

import re
from pathlib import Path

import chromadb
from mcp.server.fastmcp import FastMCP

from embeddings import HashEmbedding

ROOT = Path(__file__).resolve().parent
DB_PATH = ROOT / ".chromadb"
COLLECTION = "vrag"
CHUNK_WORDS = 400
OVERLAP_WORDS = 80

client = chromadb.PersistentClient(path=str(DB_PATH))
embedding = HashEmbedding()
collection = client.get_or_create_collection(
    name=COLLECTION,
    metadata={"hnsw:space": "cosine", "embedding_model": embedding.name()},
    embedding_function=embedding,
)
mcp = FastMCP("rfp-vrag")


def chunk_text(text: str) -> list[str]:
    words = re.findall(r"\S+", text)
    if not words:
        return []
    chunks = []
    start = 0
    step = CHUNK_WORDS - OVERLAP_WORDS
    while start < len(words):
        chunks.append(" ".join(words[start:start + CHUNK_WORDS]))
        if start + CHUNK_WORDS >= len(words):
            break
        start += step
    return chunks


@mcp.tool()
def store(id: str, text: str, metadata: dict | None = None) -> dict:
    """Chunk and store a document, replacing any previous document with id."""
    collection.delete(where={"doc_id": id})
    chunks = chunk_text(text)
    if chunks:
        collection.add(
            ids=[f"{id}::{index}" for index in range(len(chunks))],
            documents=chunks,
            metadatas=[{"doc_id": id, "chunk_index": index, **(metadata or {})} for index in range(len(chunks))],
        )
    return {"stored": True, "chunks": len(chunks), "id": id}


@mcp.tool()
def query(text: str, top_k: int = 5) -> list[dict]:
    """Return the most similar stored text chunks."""
    count = collection.count()
    if count == 0 or top_k <= 0:
        return []
    result = collection.query(query_texts=[text], n_results=min(top_k, count), include=["documents", "metadatas", "distances"])
    rows = []
    for item_id, document, metadata, distance in zip(
        result["ids"][0], result["documents"][0], result["metadatas"][0], result["distances"][0]
    ):
        rows.append({
            "id": metadata.get("doc_id", item_id),
            "chunk_index": int(metadata.get("chunk_index", 0)),
            "text": document,
            "score": float(1.0 - distance),
            "metadata": {key: value for key, value in metadata.items() if key not in {"doc_id", "chunk_index"}},
        })
    return rows


@mcp.tool()
def list() -> list[dict]:
    """List stored document identifiers and chunk counts."""
    result = collection.get(include=["metadatas"])
    counts: dict[str, int] = {}
    for metadata in result.get("metadatas") or []:
        doc_id = metadata.get("doc_id")
        if doc_id is not None:
            counts[doc_id] = counts.get(doc_id, 0) + 1
    return [{"id": doc_id, "chunks": count} for doc_id, count in sorted(counts.items())]


@mcp.tool()
def delete(id: str) -> dict:
    """Delete every chunk belonging to a document identifier."""
    collection.delete(where={"doc_id": id})
    return {"deleted": True, "id": id}


if __name__ == "__main__":
    mcp.run(transport="stdio")
