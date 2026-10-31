// Agent Bridge — board server spawn (DEL-21, v0.7.0 brief v070-board-autostart,
// defect 4). A silent spawn failure: the old startServer resolved {ok:true}
// straight after spawn(), before any `error` event could fire, so a missing
// `node` on the extension host's PATH failed silently and the board never
// opened. Here the promise resolves only after the child itself says the spawn
// succeeded or failed:
//   - `spawn` (child_process.md, Event: 'spawn') — emitted once the child
//     spawns successfully; resolves {ok:true, child};
//   - `error` (child_process.md, Event: 'error') — the process could not be
//     spawned, killed, or signaled; resolves {ok:false, error};
//   - a synchronous throw from spawn() resolves {ok:false, error}.
// The caller (doorbell.js) spawns process.execPath with ELECTRON_RUN_AS_NODE=1,
// so the host's own binary is the node that runs the pinned CLI — never a
// `node` looked up on PATH.
const { spawn, execFile } = require("node:child_process");

/** One line of error text, whatever the failure shape. */
function errText(e) {
  return String(e && e.message ? e.message : e);
}

/**
 * Spawn the board server. Resolves { ok, error?, child? } only after the
 * spawn succeeds (the child's `spawn` event) or fails (its `error` event, or
 * a synchronous throw). opts: { cwd, env, log }.
 */
function spawnBoardServer(cmd, args, opts = {}) {
  const { cwd, env, log } = opts;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        stdio: "ignore",
        env: { ...process.env, ...(env ?? {}) },
      });
    } catch (e) {
      resolve({ ok: false, error: errText(e) });
      return;
    }
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    child.on("spawn", () => {
      if (log) log(`board server process spawned (pid ${child.pid})`);
      finish({ ok: true, child });
    });
    child.on("error", (e) => {
      if (log) log(`board server spawn failed: ${errText(e)}`);
      finish({ ok: false, error: errText(e), child });
    });
    // A child that dies before ever spawning (bad interpreter and the like)
    // must not leave the promise pending.
    child.on("exit", (code, signal) => {
      finish({ ok: false, error: `board server exited before answering (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`, child });
    });
  });
}

/**
 * Run a short-lived CLI command and capture its stdout (used to read the
 * board port through the pinned CLI's own `config get defaultPort` —
// corpora/vendor/backlog-md/ADVANCED-CONFIG.md:10 "Get specific config:
// `backlog config get defaultEditor`", with `defaultPort` a listed option
// (:33) and `backlog config get projects` shown reading a key (:68)).
 * Resolves { ok, stdout, error? }; never rejects.
 */
function runCliOutput(cmd, args, opts = {}) {
  const { cwd, env, timeoutMs = 5000 } = opts;
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, {
        cwd,
        timeout: timeoutMs,
        encoding: "utf8",
        env: { ...process.env, ...(env ?? {}) },
      }, (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: errText(err), stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    } catch (e) {
      resolve({ ok: false, error: errText(e), stdout: "" });
    }
  });
}

module.exports = { spawnBoardServer, runCliOutput };
