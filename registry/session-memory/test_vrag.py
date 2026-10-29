#!/usr/bin/env python3
"""session-memory self-test.

Runs against a temporary workspace directory so it never writes into the
agent-bridge install. Cleans up on exit regardless of pass or fail.
"""

import sys
import tempfile
import shutil
from pathlib import Path

# Point server at a temp workspace before importing it
_tmpdir = tempfile.mkdtemp(prefix="session-memory-test-")

import importlib.util, types

# Patch sys.argv so the server's argparse picks up the temp workspace
sys.argv = ["server.py", "--workspace", _tmpdir]

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("server", here / "server.py")
server = types.ModuleType("server")
spec.loader.exec_module(server)  # type: ignore[union-attr]


def check(condition: bool, detail: str) -> None:
    if not condition:
        raise AssertionError(detail)
    print(f"PASS: {detail}")


def run() -> None:
    ids = ["sm-selftest-alpha", "sm-selftest-beta", "sm-selftest-gamma"]
    docs = [
        "The hummingbird nectar migration is monitored using flower counts and seasonal observations.",
        "A submarine propulsion test measures acoustic cavitation and underwater turbine efficiency.",
        "The alpine glacier survey records snowpack thickness, meltwater flow, and ice retreat.",
    ]
    try:
        for doc_id, text in zip(ids, docs):
            server.store(doc_id, text, "test-runner")
        results = server.query("submarine propulsion acoustic cavitation", 3)
        check(
            any(row["id"] == ids[1] for row in results),
            "semantic query ranks the matching submarine document in top 3",
        )
        check(
            all(row.get("agent") == "test-runner" for row in results),
            "agent provenance is recorded and returned in query results",
        )
        server.delete(ids[1])
        remaining = server.list()
        check(
            all(row["id"] != ids[1] for row in remaining),
            "deleted document is absent from list",
        )
        check(
            all("agent" in row for row in remaining),
            "agent provenance is present in list results",
        )
    finally:
        for doc_id in ids:
            server.delete(doc_id)


if __name__ == "__main__":
    try:
        run()
    except Exception as exc:
        print(f"FAIL: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise SystemExit(1)
    finally:
        shutil.rmtree(_tmpdir, ignore_errors=True)
