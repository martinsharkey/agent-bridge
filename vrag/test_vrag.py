#!/usr/bin/env python3
"""vRAG persistent-store self-test."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server


def check(condition: bool, detail: str) -> None:
    if not condition:
        raise AssertionError(detail)
    print(f"PASS: {detail}")


def run() -> None:
    ids = ["vrag-selftest-alpha", "vrag-selftest-beta", "vrag-selftest-gamma"]
    docs = [
        "The hummingbird nectar migration is monitored using flower counts and seasonal observations.",
        "A submarine propulsion test measures acoustic cavitation and underwater turbine efficiency.",
        "The alpine glacier survey records snowpack thickness, meltwater flow, and ice retreat.",
    ]
    try:
        for doc_id, text in zip(ids, docs):
            server.store(doc_id, text, {"test": True})
        results = server.query("submarine propulsion acoustic cavitation", 3)
        check(any(row["id"] == ids[1] for row in results), "semantic query ranks the matching submarine document in top 3")
        server.delete(ids[1])
        remaining = server.list()
        check(all(row["id"] != ids[1] for row in remaining), "deleted document is absent from list")
    finally:
        for doc_id in ids:
            server.delete(doc_id)


if __name__ == "__main__":
    try:
        run()
    except Exception as exc:
        print(f"FAIL: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise SystemExit(1)
