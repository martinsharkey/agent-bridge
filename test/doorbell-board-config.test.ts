// The doorbell hands the board modules a configuration they read with fully-qualified
// keys, and recognises the MCP entry the bridge actually writes ("backlog.md").
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";

const src = fs.readFileSync(path.join(import.meta.dirname, "..", "extension", "doorbell.js"), "utf8");

describe("doorbell board wiring", () => {
  it("passes the root configuration, because the board modules read agentBridge.board.* keys", () => {
    assert.match(src, /const boardCfg = vscode\.workspace\.getConfiguration\(\);/);
    assert.doesNotMatch(src, /boardCfg = vscode\.workspace\.getConfiguration\("agentBridge"\)/);
    for (const m of ["board-auto-open.js", "board-watchdog.js"]) {
      const f = fs.readFileSync(path.join(import.meta.dirname, "..", "extension", m), "utf8");
      for (const key of f.matchAll(/\.get\("(agentBridge\.board\.[A-Za-z]+)"/g)) assert.ok(key[1].startsWith("agentBridge.board."), m);
    }
  });

  it("finds the backlog MCP entry under the registry id the bridge writes", () => {
    assert.match(src, /servers\["backlog\.md"\]/);
  });
});
