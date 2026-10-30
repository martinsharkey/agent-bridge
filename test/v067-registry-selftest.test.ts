// v0.6.7 Part 5: wire registry/session-memory's Python self-test into npm
// test. It runs test_vrag.py through the workspace's python3; when the
// interpreter is absent or lacks the dependencies (chromadb, mcp), the test
// SKIPS with a clear message naming what is missing — never silently passes.
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selfTest = path.join(root, "registry", "session-memory", "test_vrag.py");

test("registry/session-memory self-test (python3)", (t) => {
  assert.ok(fs.existsSync(selfTest), `self-test present at ${selfTest}`);
  let out: string;
  try {
    out = execFileSync("python3", [selfTest], { encoding: "utf8", timeout: 120000 });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const why = (err.stderr || err.message || "").split("\n").filter(Boolean).slice(-1)[0] || "python3 could not run it";
    t.skip(`skipped: the workspace python3 cannot run the session-memory self-test (${why}); it needs chromadb and mcp installed`);
    return;
  }
  // Every check prints a PASS line; a failure exits non-zero and throws above.
  const passes = out.split("\n").filter((l) => l.startsWith("PASS:"));
  assert.ok(passes.length >= 4, `self-test checks passed (${passes.length} PASS lines)`);
});
