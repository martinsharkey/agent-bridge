// #128 (found live while running the 0.7.7 candidate in the lead workspace):
// ensureLibrary() picked the runtime version with `dirs.sort().at(-1)` over
// every entry in <ws>/.agent-bridge/runtime/. The updater now writes
// update-state.json and update-state-archive.log there, so the lexical sort
// picked "update-state.json" and mkdir failed with ENOTDIR (live self-heal:
// "Default toolset check failed: ENOTDIR ... runtime/update-state.json/library").
// The same sort also picked 0.7.9 over 0.7.10, and would pick previous-*
// folders. It now keeps only directories named x.y.z (the same rule the shim
// uses in extension.js to find runtimes) and compares them numerically.
//
// Imports ensureLibrary directly from extension/guide.js; the fixtures are
// written only into temp dirs under os.tmpdir(), never a real workspace.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const guide = require(path.join(root, "extension", "guide.js"));

/** A temp workspace with a library source (the repo's own library/ via home
 *  fallback would need a copy; ensureLibrary reads <home>/library, so point
 *  home at the repo root). */
const makeWs = () => {
  const ws = mkdtemp("ab-128-");
  fs.mkdirSync(path.join(ws, ".agent-bridge", "runtime"), { recursive: true });
  return ws;
};

const rmWs = (ws: string) => fs.rmSync(ws, { recursive: true, force: true });

describe("#128: ensureLibrary picks the newest runtime by version, ignoring the updater's state files", () => {
  it("update-state.json, update-state-archive.log, previous-* and a 0.7.9/0.7.10 pair: the library lands in 0.7.10/library, no throw", () => {
    const ws = makeWs();
    try {
      const runtime = path.join(ws, ".agent-bridge", "runtime");
      for (const v of ["0.7.2", "0.7.9", "0.7.10"]) {
        fs.mkdirSync(path.join(runtime, v), { recursive: true });
      }
      fs.mkdirSync(path.join(runtime, "previous-0.7.7-dogfood1"), { recursive: true });
      // The updater's state files, now written into runtime/ (#128's trigger).
      fs.writeFileSync(path.join(runtime, "update-state.json"), "{}");
      fs.writeFileSync(path.join(runtime, "update-state-archive.log"), "");
      const r = guide.ensureLibrary(ws, { home: root });
      assert.ok(!fs.existsSync(path.join(runtime, "update-state.json", "library")), "never treated the state file as a runtime dir");
      assert.ok(fs.existsSync(path.join(runtime, "0.7.10", "library", "adlc.md")), "library in 0.7.10 (numerically newest)");
      assert.ok(!fs.existsSync(path.join(runtime, "0.7.9", "library")), "0.7.9 is not picked over 0.7.10");
      assert.ok(!fs.existsSync(path.join(runtime, "0.7.2", "library")), "0.7.2 is not picked");
      assert.ok(!fs.existsSync(path.join(runtime, "previous-0.7.7-dogfood1", "library")), "previous-* is not picked");
      assert.strictEqual(typeof r, "boolean");
    } finally {
      rmWs(ws);
    }
  });

  it("runtime/ holds only files (no x.y.z directories): returns false, no throw", () => {
    const ws = makeWs();
    try {
      const runtime = path.join(ws, ".agent-bridge", "runtime");
      fs.writeFileSync(path.join(runtime, "update-state.json"), "{}");
      fs.writeFileSync(path.join(runtime, "update-state-archive.log"), "");
      const r = guide.ensureLibrary(ws, { home: root });
      assert.strictEqual(r, false, "nothing to install into");
    } finally {
      rmWs(ws);
    }
  });

  it("an explicit version is still honoured", () => {
    const ws = makeWs();
    try {
      const runtime = path.join(ws, ".agent-bridge", "runtime");
      for (const v of ["0.7.2", "0.7.10"]) {
        fs.mkdirSync(path.join(runtime, v), { recursive: true });
      }
      fs.writeFileSync(path.join(runtime, "update-state.json"), "{}");
      guide.ensureLibrary(ws, { version: "0.7.2", home: root });
      assert.ok(fs.existsSync(path.join(runtime, "0.7.2", "library", "adlc.md")), "the explicit version gets the library");
    } finally {
      rmWs(ws);
    }
  });
});
