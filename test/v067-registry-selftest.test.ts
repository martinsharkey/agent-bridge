// v0.6.7 Part 5: wire registry/session-memory's Python self-test into npm
// test. It runs test_vrag.py through the workspace's python3.
//
// #96 (owner ruling, 2026-10-31): no silent skips — a missing prerequisite is
// a FAIL with a "NOT RUN: <test> — <what is missing>" line; `skip` is allowed
// only behind a process.platform check naming the other OS. The runtime
// (chromadb, mcp) is a dependency decision for the owner (#96 item 3, NEEDS
// OWNER): until he decides, the gate reports this self-test as NOT RUN and
// FAILS, per the ruling. The reason line names exactly what is missing so the
// owner can rule on it from the gate output.
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selfTest = path.join(root, "registry", "session-memory", "test_vrag.py");

test("registry/session-memory self-test (python3)", () => {
  assert.ok(fs.existsSync(selfTest), `self-test present at ${selfTest}`);
  let out: string;
  try {
    out = execFileSync("python3", [selfTest], { encoding: "utf8", timeout: 120000 });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const why = (err.stderr || err.message || "").split("\n").filter(Boolean).slice(-1)[0] || "python3 could not run it";
    // #96: NOT RUN and FAIL, not a skip. The dependency decision (install
    // chromadb+mcp pinned, or drop session-memory from the shipped registry)
    // is the owner's (#96, NEEDS OWNER).
    assert.fail(
      `NOT RUN: registry/session-memory self-test — the workspace python3 cannot run it (${why}); it needs chromadb and mcp installed (owner decision, #96 item 3: install pinned or remove session-memory from the shipped registry)`,
    );
  }
  // Every check prints a PASS line; a failure exits non-zero and throws above.
  const passes = out.split("\n").filter((l) => l.startsWith("PASS:"));
  assert.ok(passes.length >= 4, `self-test checks passed (${passes.length} PASS lines)`);
});
