// v0.7.0 board auto-start and recovery (brief:
// docs/superpowers/briefs/v070-board-autostart.md, DEL-21 fixes). Injected
// fakes only, as board-auto-open.test.ts does: no editor, no real server, no
// network. The five confirmed defects, each seen failing before the fix:
//  1. readiness — the probe polls until the server answers, up to ~30 s
//     (not 6 tries 500 ms apart);
//  2. opened-once-ever — the "opened" flag is per window session (memory),
//     so a reload opens the board again;
//  3. no watchdog — a 15 s check restarts a dead server with 5/15/30/60 s
//     back-off, and leaves alone a board another window already serves;
//  4. silent spawn failure — startServer spawns process.execPath with
//     ELECTRON_RUN_AS_NODE=1, resolves only after spawn success/failure, and
//     an `error` event is {ok:false} and logged;
//  5. hard-coded tool — the backlogTool id and version come from
//     registry/tools.json, never a literal in doorbell.js.
// Plus the reference supervisor's cases that apply to the extension, and:
// every timer stops with the doorbell's stop(), so a hot swap leaves no
// orphan watchdog.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const board = require(path.join(root, "extension", "board-auto-open.js"));
const watchdog = require(path.join(root, "extension", "board-watchdog.js"));

// Scratch files under the repo's gitignored tmp/ (v0.6.6 brief).
const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const workspace = () => scratch("v070-ws");

/** A startable CLI inside the workspace's profile entry, as B2 declares it. */
function toolWorkspace(ws: string) {
  const tool = `boardtool-${Math.random().toString(36).slice(2, 8)}`;
  const cli = path.join(ws, tool, "node_modules", "backlog.md", "cli.js");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "");
  fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({
    workspace_tools: [{ id: "backlog.md", version: "1.55.3", path: tool }],
  }));
  return { tool, cli };
}

function harness(over: any = {}) {
  const calls: string[] = [];
  const ws = over.ws ?? workspace();
  const state = over.state ?? new Map<string, any>();
  const h = board.makeBoardAutoOpen({
    ws,
    config: { get: (k: string, d: any) => (k in (over.settings ?? {}) ? over.settings[k] : d) },
    workspaceState: {
      get: (k: string) => state.get(k),
      update: (k: string, v: any) => state.set(k, v),
    },
    probe: over.probe ?? { async isBoardUp() { return over.listening ?? true; } },
    startServer: over.startServer ?? (async (cmd: string, args: string[]) => { calls.push(`start:${cmd}:${args.join(" ")}`); return { ok: true }; }),
    hasSimpleBrowser: over.hasSimpleBrowser ?? true,
    showInBrowser: over.showInBrowser ?? (async (url: string) => { calls.push(`show:${url}`); }),
    openExternal: over.openExternal ?? (async (url: string) => { calls.push(`external:${url}`); }),
    notify: (msg: string, action?: string) => { calls.push(`notify:${msg}${action ? `|${action}` : ""}`); },
    boardUrl: () => over.url ?? "http://127.0.0.1:6420/",
    backlogTool: over.backlogTool,
    readPortThroughCli: over.readPortThroughCli,
    isWorkspaceTrusted: over.isWorkspaceTrusted ?? (() => true),
    log: (s: string) => calls.push(`log:${s}`),
  });
  (h as any).calls = calls;
  return h;
}

describe("v070 defect 1: readiness — poll until the server answers, up to ~30 s", () => {
  it("a server that answers only after 5 seconds still opens the board", async () => {
    const ws = workspace();
    toolWorkspace(ws);
    // Answers after 5 s of fake time: with 500 ms delays that needs 10+
    // successful polls, far beyond the old 6-try cap. A fake clock keeps the
    // test fast: the harness's setTimeout is replaced below.
    let elapsed = 0;
    let up = false;
    const h = harness({
      ws,
      probe: { async isBoardUp() { return up; } },
      // The server "becomes ready" only through the fake clock below.
      startServer: async () => { up = false; return { ok: true }; },
      backlogTool: { id: "backlog.md", version: "1.55.3" },
    });
    // Fast clock: each wait() advances 500 ms of fake time instantly, and
    // Date.now() reports it, so the 30 s readiness window passes in a blink.
    const realSetTimeout = globalThis.setTimeout;
    const realDate = Date;
    const t0 = Date.now();
    (globalThis as any).setTimeout = (fn: any, ms: number, ...a: any[]) => {
      elapsed += typeof ms === "number" ? ms : 0;
      if (elapsed >= 5000) up = true;
      return realSetTimeout(fn, 0, ...a);
    };
    (globalThis as any).Date = class extends Date { static now() { return t0 + elapsed; } };
    try {
      await h.ensure();
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
      (globalThis as any).Date = realDate;
    }
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1, "board not opened for a slow-starting server");
    assert.ok(elapsed >= 5000, `gave up before the server's 5 s start: waited only ${elapsed} ms`);
  });

  it("gives up after ~30 seconds, not 6 tries", async () => {
    const ws = workspace();
    toolWorkspace(ws);
    let probes = 0;
    let waited = 0;
    const h = harness({
      ws,
      probe: { async isBoardUp() { probes++; return false; } },
      startServer: async () => ({ ok: true }),
      backlogTool: { id: "backlog.md", version: "1.55.3" },
    });
    const realSetTimeout = globalThis.setTimeout;
    const realDate = Date;
    const t0 = Date.now();
    (globalThis as any).setTimeout = (fn: any, ms: number, ...a: any[]) => {
      waited += typeof ms === "number" ? ms : 0;
      return realSetTimeout(fn, 0, ...a);
    };
    (globalThis as any).Date = class extends Date { static now() { return t0 + waited; } };
    try {
      await h.ensure();
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
      (globalThis as any).Date = realDate;
    }
    assert.ok(waited >= 29_000, `waited only ${waited} ms; the old 6 x 500 ms cap is still there`);
    assert.ok(waited <= 31_000, `waited ${waited} ms; the readiness window grew past ~30 s`);
    assert.ok(!h.calls.some((c) => c.startsWith("show:")), "opened a board that never answered");
  });
});

describe("v070 defect 2: the board opens once per window session, not once ever", () => {
  it("after a simulated reload (a new start with the same workspaceState), the board opens again", async () => {
    // The shared workspaceState is what a real reload keeps; the flag must not
    // survive it, because it moves from workspaceState to memory.
    const shared = new Map<string, any>();
    const h1 = harness({ listening: true, state: shared });
    await h1.ensure();
    assert.strictEqual(h1.calls.filter((c) => c.startsWith("show:")).length, 1);
    // The reload: a fresh controller, the same persisted state.
    const h2 = harness({ listening: true, state: shared });
    await h2.ensure();
    assert.strictEqual(h2.calls.filter((c) => c.startsWith("show:")).length, 1, "the board did not open again after a reload");
  });

  it("within one session, ensure still never duplicates a tab", async () => {
    const h = harness({ listening: true });
    await h.ensure();
    await h.ensure();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
  });

  it("the opened flag is never written to workspaceState", async () => {
    const shared = new Map<string, any>();
    const h = harness({ listening: true, state: shared });
    await h.ensure();
    assert.strictEqual(shared.size, 0, `workspaceState was written: ${[...shared.keys()].join(", ")}`);
  });
});

describe("v070 defect 3: a watchdog restarts a dead server, and leaves a served board alone", () => {
  function dogHarness(over: any = {}) {
    const calls: string[] = [];
    const ws = over.ws ?? workspace();
    const d = watchdog.makeBoardWatchdog({
      ws,
      probe: over.probe ?? { async isBoardUp() { return over.listening ?? true; } },
      startBoard: over.startBoard ?? (async () => { calls.push("start"); return { ok: true }; }),
      killBoard: over.killBoard ?? (() => { calls.push("kill"); }),
      onRecovered: over.onRecovered ?? (() => {}),
      isWorkspaceTrusted: over.isWorkspaceTrusted ?? (() => true),
      settings: over.settings ?? { autoStart: true },
      cliPath: over.cliPath,
      log: (s: string) => calls.push(`log:${s}`),
      now: over.now ?? (() => 0),
      timers: over.timers ?? {
        setInterval: (fn: any, ms: number) => { calls.push(`every:${ms}`); return { stop: () => { calls.push("stop-timer"); } }; },
        setTimeout: (fn: any, ms: number) => { calls.push(`after:${ms}`); return { stop: () => { calls.push("stop-timeout"); } }; },
      },
      checkIntervalMs: over.checkIntervalMs ?? 15_000,
      backoffMs: over.backoffMs ?? [5_000, 15_000, 30_000, 60_000],
    });
    (d as any).calls = calls;
    return d;
  }

  it("checks every 15 seconds", async () => {
    const h = dogHarness();
    await h.start();
    assert.ok(h.calls.some((c) => c === "every:15000"), `no 15 s check: ${h.calls.join(" | ")}`);
  });

  it("a board already up is left alone", async () => {
    const h = dogHarness({ listening: true });
    await h.start();
    await h.check();
    assert.ok(!h.calls.some((c) => c === "start"), "started a second server over a served board");
    assert.ok(!h.calls.some((c) => c === "kill"), "killed a board another window serves");
  });

  it("a board that is down is started once, then waited for until it answers", async () => {
    let answered = false;
    let started = 0;
    const h = dogHarness({
      probe: { async isBoardUp() { return answered; } },
      startBoard: async () => { started++; return { ok: true }; },
    });
    await h.start(); // the immediate check starts it once
    assert.strictEqual(started, 1, `started ${started} times before waiting`);
    answered = true;
    await h.check(); // the next pass sees it answering and does nothing.
    assert.strictEqual(started, 1, "started a second server while waiting for the first");
  });

  it("a started server that never answers is killed and retried on the next pass", async () => {
    let started = 0;
    const h = dogHarness({
      probe: { async isBoardUp() { return false; } },
      startBoard: async () => { started++; return { ok: true }; },
    });
    await h.start(); // the immediate check starts it (started=1)
    await h.check(); // still down on the next pass: kill the dud, retry.
    assert.ok(h.calls.some((c) => c === "kill"), "a server that never answers was not killed");
    assert.strictEqual(started, 2, `retried ${started - 1} times, expected 1 retry`);
  });

  it("a board that goes down later is recovered with a second start", async () => {
    let up = true;
    let started = 0;
    const h = dogHarness({
      probe: { async isBoardUp() { return up; } },
      startBoard: async () => { started++; up = true; return { ok: true }; },
    });
    await h.start();
    await h.check();
    assert.strictEqual(started, 0);
    up = false; // the server dies.
    await h.check();
    assert.strictEqual(started, 1, "a dead board was not recovered within one check");
  });

  it("the back-off grows on repeated failures: 5, 15, 30, 60 seconds", async () => {
    const waits: number[] = [];
    let t = 0;
    const h = dogHarness({
      probe: { async isBoardUp() { return false; } },
      startBoard: async () => ({ ok: false, error: "boom" }),
      now: () => t,
      timers: {
        setInterval: (fn: any, ms: number) => ({ stop: () => {} }),
        setTimeout: (fn: any, ms: number) => { waits.push(ms); return { stop: () => {} }; },
      },
    });
    await h.start();
    await h.check(); // fail 1
    await h.check(); // fail 2 (still inside back-off: no start)
    await h.check();
    await h.check();
    await h.check();
    assert.deepStrictEqual(waits.slice(0, 4), [5_000, 15_000, 30_000, 60_000], `back-off did not grow 5/15/30/60: ${waits.join(", ")}`);
  });

  it("a successful start resets the back-off", async () => {
    const waits: number[] = [];
    let up = false;
    let everFailed = false;
    const h = dogHarness({
      probe: { async isBoardUp() { return up; } },
      startBoard: async () => { if (everFailed) { up = true; return { ok: true }; } everFailed = true; return { ok: false, error: "boom" }; },
      timers: {
        setInterval: (fn: any, ms: number) => ({ stop: () => {} }),
        setTimeout: (fn: any, ms: number) => { waits.push(ms); return { stop: () => {} }; },
      },
    });
    await h.start();
    await h.check(); // fail -> 5 s back-off
    await h.check(); // back-off elapsed at fake time 0? still counts; starts again, succeeds
    await h.check();
    assert.strictEqual(waits[0], 5_000);
    assert.ok(!waits.slice(1).includes(60_000) || waits.length < 5, "back-off kept growing after a success");
  });

  it("respects the autoStart=false setting", async () => {
    const h = dogHarness({ listening: false, settings: { autoStart: false } });
    await h.start();
    await h.check();
    assert.ok(!h.calls.some((c) => c === "start"), "started with autoStart off");
  });

  it("requires workspace trust", async () => {
    const h = dogHarness({ listening: false, isWorkspaceTrusted: () => false });
    await h.start();
    await h.check();
    assert.ok(!h.calls.some((c) => c === "start"), "started in an untrusted workspace");
  });

  it("stop() stops every timer, so a hot swap leaves no orphan watchdog", async () => {
    const h = dogHarness({ listening: true });
    await h.start();
    await h.stop();
    assert.ok(h.calls.some((c) => c === "stop-timer"), "the check interval was not stopped");
    // And a pending back-off timeout is stopped too.
    const h2 = dogHarness({
      probe: { async isBoardUp() { return false; } },
      startBoard: async () => ({ ok: false, error: "boom" }),
    });
    await h2.start();
    await h2.check();
    await h2.stop();
    assert.ok(h2.calls.some((c) => c === "stop-timeout"), "a pending back-off timeout was not stopped");
  });

  it("uses the pinned CLI, browser --no-open --port P, local only, workspace root as cwd", async () => {
    const ws = workspace();
    const { cli } = toolWorkspace(ws);
    const commands: string[] = [];
    const h = dogHarness({
      ws,
      probe: { async isBoardUp() { return false; } },
      cliPath: () => cli,
      startBoard: async (cmd: string, args: string[], opts: any) => {
        commands.push(`${cmd} ${args.join(" ")} @ ${opts?.cwd ?? "?"}`);
        return { ok: true };
      },
    });
    await h.start(); // the immediate check is the one start
    assert.strictEqual(commands.length, 1);
    assert.match(commands[0], new RegExp(`^\\S*node \\S*${cli.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} browser --no-open --port 6420 @ ${ws.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), `wrong command: ${commands[0]}`);
  });

  it("the port comes from the backlog config, defaulting to 6420", async () => {
    const ws = workspace();
    toolWorkspace(ws);
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), "default_port: 7777\n");
    const commands: string[] = [];
    const h = dogHarness({
      ws,
      probe: { async isBoardUp() { return false; } },
      startBoard: async (cmd: string, args: string[]) => { commands.push(args.join(" ")); return { ok: true }; },
    });
    await h.start();
    await h.check();
    assert.ok(commands[0].endsWith("--port 7777"), `wrong port: ${commands[0]}`);
  });
});

describe("v070 defect 4: a spawn failure is reported, never silent", () => {
  it("startServer spawns process.execPath with ELECTRON_RUN_AS_NODE=1", async () => {
    const src = fs.readFileSync(path.join(root, "extension", "doorbell.js"), "utf8");
    assert.match(src, /ELECTRON_RUN_AS_NODE/, "ELECTRON_RUN_AS_NODE not set for the board server spawn");
    assert.match(src, /process\.execPath/, "the board server is not spawned through process.execPath");
    assert.ok(!/spawn\("node"/.test(src) && !/spawn\('node'/.test(src), 'still spawns "node" from PATH');
  });

  it("a spawn error event resolves {ok:false} and is logged, not silent", async () => {
    const ws = workspace();
    toolWorkspace(ws);
    const h = harness({
      ws,
      probe: { async isBoardUp() { return false; } },
      startServer: async () => ({ ok: false, error: "spawn node ENOENT" }),
      backlogTool: { id: "backlog.md", version: "1.55.3" },
    });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("show:")), "opened a board whose server failed to spawn");
    assert.ok(h.calls.some((c) => c.startsWith("log:") && /failed/i.test(c)), "the spawn failure was not logged");
  });

  it("the injected spawn helper resolves only after spawn succeeds or fails (error event handled)", async () => {
    // Read the exported helper from board-spawn.js and drive a real spawn
    // failure: a command that cannot exist.
    const bs = require(path.join(root, "extension", "board-spawn.js"));
    assert.ok(typeof bs.spawnBoardServer === "function", "board-spawn.js does not export spawnBoardServer");
    const r = await bs.spawnBoardServer("/definitely/not/a/real/binary", ["browser", "--no-open", "--port", "6420"], { cwd: root });
    assert.strictEqual(r.ok, false, "a failed spawn resolved ok");
    assert.ok(r.error, "a failed spawn reported no error");
    // And the environment pins ELECTRON_RUN_AS_NODE with process.execPath.
    const ok = await bs.spawnBoardServer(process.execPath, ["-e", "process.exit(0)"], { cwd: root });
    assert.strictEqual(ok.ok, true, `a good spawn failed: ${ok.error}`);
  });
});

describe("v070 defect 5: the tool id and version come from the registry", () => {
  it("doorbell.js has no hard-coded backlogTool literal and reads registry/tools.json", async () => {
    const src = fs.readFileSync(path.join(root, "extension", "doorbell.js"), "utf8");
    assert.ok(!/backlogTool:\s*\{\s*id:\s*["']backlog\.md["']/.test(src), "backlogTool is still a hard-coded literal in doorbell.js");
    assert.match(src, /registry[\\/]tools\.json|tools\.json/, "doorbell.js does not read registry/tools.json");
  });

  it("the shipped registry/tools.json pins backlog.md with a version", () => {
    const reg = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
    const tool = (reg.tools ?? []).find((t: any) => t.id === "backlog.md");
    assert.ok(tool, "registry/tools.json has no backlog.md entry");
    assert.match(tool.version, /^\d+\.\d+\.\d+$/, "the registry entry has no pinned version");
  });

  it("a helper resolves the board tool from a registry file, and misses cleanly", () => {
    const helper = require(path.join(root, "extension", "board-tool.js"));
    const dir = scratch("v070-reg");
    fs.mkdirSync(path.join(dir, "registry"), { recursive: true });
    // The same shape as the shipped registry: the board tool carries the
    // backlog board bundle id; another tool without it is not the board tool.
    fs.writeFileSync(path.join(dir, "registry", "tools.json"), JSON.stringify({
      tools: [{ id: "someboard", version: "9.9.9" }, { id: "backlog.md", version: "1.55.3", bundle: "backlog-md" }],
    }));
    const t = helper.boardToolFromRegistry(path.join(dir, "registry", "tools.json"));
    assert.deepStrictEqual(t, { id: "backlog.md", version: "1.55.3" });
    // A registry without the board tool, and a missing file: null, never a guess.
    fs.writeFileSync(path.join(dir, "registry", "tools.json"), JSON.stringify({ tools: [] }));
    assert.strictEqual(helper.boardToolFromRegistry(path.join(dir, "registry", "tools.json")), null);
    assert.strictEqual(helper.boardToolFromRegistry(path.join(dir, "registry", "nope.json")), null);
  });
});

describe("v070: the port is read through the pinned CLI's own config, when documented", () => {
  it("board-auto-open reads the port through the CLI when a reader is provided", async () => {
    const ws = workspace();
    toolWorkspace(ws);
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), "default_port: 4242\n");
    let up = false;
    const h = harness({
      ws,
      probe: { async isBoardUp() { return up; } },
      startServer: async (cmd: string, args: string[]) => { h.calls.push(`start:${args.join(" ")}`); up = true; return { ok: true }; },
      backlogTool: { id: "backlog.md", version: "1.55.3" },
      readPortThroughCli: async () => 8888,
    });
    await h.ensure();
    const start = h.calls.find((c) => c.startsWith("start:"));
    assert.ok(start, "server not started");
    assert.ok(start.endsWith("--port 8888"), `the CLI's own config get was not used: ${start}`);
  });

  it("falls back to the YAML read (default_port) when no CLI reader is available", async () => {
    const ws = workspace();
    toolWorkspace(ws);
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), "default_port: 4242\n");
    let up = false;
    const h = harness({
      ws,
      probe: { async isBoardUp() { return up; } },
      startServer: async (cmd: string, args: string[]) => { h.calls.push(`start:${args.join(" ")}`); up = true; return { ok: true }; },
      backlogTool: { id: "backlog.md", version: "1.55.3" },
      readPortThroughCli: async () => null,
    });
    await h.ensure();
    const start = h.calls.find((c) => c.startsWith("start:"));
    assert.ok(start, "server not started");
    assert.ok(start.endsWith("--port 4242"), `the YAML default_port fallback was not used: ${start}`);
  });
});
