// The approval watcher starts with the bridge (owner decision, 30 Dec 2026).
// One watcher per workspace: a pid file says which process holds it, so a
// second window, or a watcher started by hand, never makes two. `enabled:
// false` in .agent-bridge/approval-daemon.json turns it off.
const fs = require("node:fs");
const path = require("node:path");

const pidFile = (ws) => path.join(ws, ".agent-bridge", "approval-watch.pid");

/** The process that holds the workspace's watcher, or null. */
function runningPid(ws, kill = process.kill.bind(process)) {
  let pid;
  try { pid = Number(fs.readFileSync(pidFile(ws), "utf8").trim()); } catch { return null; }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { kill(pid, 0); return pid; } catch (e) { return e && e.code === "EPERM" ? pid : null; }
}

/** Start the watcher unless it is off, already running, or not shipped.
 * Returns { started, reason, stop }. Never throws: the doorbell matters more. */
function startApprovalWatch({ ws, releaseDir, config, log, spawn = require("node:child_process").spawn, execPath = process.execPath }) {
  const none = (reason) => { log(`approval watcher not started: ${reason}`); return { started: false, reason, stop() {} }; };
  if (config && config.enabled === false) return none("turned off in approval-daemon.json");
  const held = runningPid(ws);
  if (held) return none(`already running (pid ${held})`);
  const cli = path.join(releaseDir, "..", "cli", "agent-bridge.mjs");
  if (!fs.existsSync(cli)) return none(`no command line tool at ${cli}`);
  let child;
  try {
    // The editor's own binary runs as plain Node, so no Node on the PATH is needed.
    child = spawn(execPath, [cli, "--workspace", ws, "approval-watch"], {
      cwd: ws, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", AGENT_BRIDGE_REPO: path.join(releaseDir, "..") },
    });
  } catch (e) { return none(e && e.message ? e.message : String(e)); }
  if (!child.pid) { child.on?.("error", (e) => log(`approval watcher failed to start: ${e.message}`)); return none("the process did not start"); }
  try { fs.writeFileSync(pidFile(ws), String(child.pid)); } catch (e) { log(`approval watcher: could not write its pid file: ${e.message}`); }
  const release = () => { try { if (fs.readFileSync(pidFile(ws), "utf8").trim() === String(child.pid)) fs.unlinkSync(pidFile(ws)); } catch {} };
  child.stderr?.on("data", (d) => log(String(d).trimEnd()));
  child.on("error", (e) => log(`approval watcher error: ${e.message}`));
  child.on("exit", (code, signal) => { release(); log(`approval watcher stopped (${signal ?? `code ${code}`}); prompts now wait for a person`); });
  log(`approval watcher started (pid ${child.pid})`);
  return { started: true, reason: "started", stop() { try { child.kill(); } catch {} release(); } };
}

module.exports = { startApprovalWatch, runningPid, pidFile };
