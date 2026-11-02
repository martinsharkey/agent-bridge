// Issue #54 (2026-10-31): on Windows the CLI `ask` crashed with EPERM when
// writeAtomic renamed agents/<seat>.json.tmp-* to <seat>.json during
// heartbeat — antivirus or a watcher held the destination open. The rename now
// retries on EPERM/EBUSY with a short back-off, fails with a clear message
// naming the file, and stale *.tmp-* files older than a few minutes are swept
// on the next write to the same folder.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { renameWithRetry, sweepStaleTmp, heartbeat } from "../server/src/mailbox.js";

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
const tmpWs = () => (() => { const ws = mkdtemp("agent-bridge-"); fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true }); fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() })); return ws; })();

/** An EPERM error as Node's fs.renameSync raises it on a locked file. */
function eperm(): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
  return e;
}

describe("issue #54: writeAtomic rename retry on EPERM/EBUSY", () => {
  it("a rename that fails twice with EPERM then succeeds goes through", () => {
    const seen: Array<[string, string]> = [];
    let calls = 0;
    const rename = (from: string, to: string) => {
      seen.push([from, to]);
      if (++calls <= 2) throw eperm();
    };
    renameWithRetry(rename, "/tmp/x.tmp-1-a", "/tmp/x.json", { tries: 5, waitMs: 1 });
    assert.strictEqual(calls, 3, `rename attempted ${calls} times, expected 3 (two EPERM, one success)`);
    assert.deepStrictEqual(seen[0], ["/tmp/x.tmp-1-a", "/tmp/x.json"], "the same pair is retried");
  });

  it("a rename that always fails gives a clear error naming the file", () => {
    let calls = 0;
    const rename = () => { calls++; throw eperm(); };
    assert.throws(
      () => renameWithRetry(rename, "/tmp/agents/claude.json.tmp-1-a", "/tmp/agents/claude.json", { tries: 4, waitMs: 1 }),
      (e: unknown) => {
        assert.ok(e instanceof Error, "an Error, not a bare errno object");
        assert.match(e.message, /claude\.json/, "the message names the destination file");
        assert.match(e.message, /locked/i, "the message says the file is locked");
        return true;
      },
    );
    assert.strictEqual(calls, 4, `rename attempted ${calls} times, expected 4`);
  });

  it("a non-retryable error (e.g. ENOENT) is thrown immediately, not retried", () => {
    let calls = 0;
    const rename = () => { calls++; const e: NodeJS.ErrnoException = Object.assign(new Error("no such file"), { code: "ENOENT" }); throw e; };
    assert.throws(() => renameWithRetry(rename, "/tmp/gone.tmp", "/tmp/gone.json", { tries: 5, waitMs: 1 }), /ENOENT|no such file/);
    assert.strictEqual(calls, 1, "a non-retryable error is not retried");
  });

  it("sweepStaleTmp removes old *.tmp-* files and keeps fresh and non-tmp ones", () => {
    const dir = mkdtemp("ab-tmpsweep-");
    const old = path.join(dir, "claude.json.tmp-123-old");
    const fresh = path.join(dir, "zoo.json.tmp-456-fresh");
    const plain = path.join(dir, "claude.json");
    fs.writeFileSync(old, "leftover");
    fs.writeFileSync(fresh, "in flight");
    fs.writeFileSync(plain, "{}");
    const oldTime = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(old, oldTime, oldTime);
    const swept = sweepStaleTmp(dir);
    assert.deepStrictEqual(swept, [old], `swept exactly the stale tmp file, got ${JSON.stringify(swept)}`);
    assert.ok(!fs.existsSync(old), "the stale tmp file is gone");
    assert.ok(fs.existsSync(fresh), "a fresh tmp file (another writer's) is kept");
    assert.ok(fs.existsSync(plain), "a non-tmp file is kept");
  });

  it("heartbeat sweeps stale tmp files from the agents folder on the next write", () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const agents = path.join(ws, ".agent-bridge", "agents");
    const stale = path.join(agents, "zoo.json.tmp-999-dead");
    fs.writeFileSync(stale, "evidence of the crash");
    const oldTime = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(stale, oldTime, oldTime);
    heartbeat(ws, "zoo", { product: "Zoo Code" });
    assert.ok(!fs.existsSync(stale), "the stale tmp file is swept by the next heartbeat's write");
    assert.ok(fs.existsSync(path.join(agents, "zoo.json")), "the real seat file is intact");
  });
});
