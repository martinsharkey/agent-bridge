#!/usr/bin/env python3
"""Deterministic hash embeddings for session-memory (hash-v1)."""

from __future__ import annotations

import hashlib
import math
import re

DEFAULT_MODEL = "hash-v1"
DEFAULT_DIMENSIONS = 384
_TOKEN = re.compile(r"[a-z0-9][a-z0-9_-]{1,}")


class HashEmbedding:
    """Chroma-compatible, deterministic hashed bag-of-words embedding."""

    def __init__(self, dimensions: int = DEFAULT_DIMENSIONS):
        self._dimensions = int(dimensions) if dimensions else DEFAULT_DIMENSIONS

    def name(self) -> str:
        return DEFAULT_MODEL

    @property
    def dimensions(self) -> int:
        return self._dimensions

    def __call__(self, input: list[str]) -> list[list[float]]:
        return [self._embed(text) for text in input]

    def embed_documents(self, input: list[str]) -> list[list[float]]:
        return self(input)

    def embed_query(self, input) -> list[list[float]]:
        values = [input] if isinstance(input, str) else list(input)
        return self(values)

    def _embed(self, text: str) -> list[float]:
        vector = [0.0] * self._dimensions
        for token in _TOKEN.findall(str(text).lower()):
            digest = hashlib.sha256(token.encode("utf8")).digest()
            index = int.from_bytes(digest[:4], "big") % self._dimensions
            vector[index] += 1.0 if digest[4] % 2 == 0 else -1.0
        norm = math.sqrt(sum(value * value for value in vector)) or 1.0
        return [value / norm for value in vector]
