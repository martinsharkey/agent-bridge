// Agent Bridge — the board watchdog (DEL-21, v0.7.0 brief v070-board-autostart,
// defect 3). The board server is a child of the extension host; nothing used
// to restart it after it died, or after the window that started it closed
// while another window stayed open. This watchdog re-checks every 15 seconds
// and restarts the server with a back-off of 5, 15, 30 and 60 seconds. A
// board another window already serves is left alone: if the port answers, no
// second server is started and nothing is killed.
//
// Behaviour matched to the reference workspace's supervisor (its tasks.json /
// folderOpen cases don't apply — the extension's own activation replaces
// them):
//   - a board already up is left alone;
//   - a board that is down is started once, then waited for until it answers;
//   - a started server that never answers is killed and retried on the next
//     pass;
//   - a board that goes down later is recovered with a second start;
//   - the server command is the pinned CLI, browser --no-open --port P, local
//     only, with the workspace root as cwd;
//   - the port comes from the backlog config, defaulting to 6420.
//
// Every dependency is injected (timers included, as bob-wake does with now()),
// so the tests run without an editor, a server or a network
// (test/v070-board-autostart.test.ts). The returned handle's stop() clears
// every timer, so a doorbell hot swap leaves no orphan watchdog.
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");

const DEFAULT_CHECK_MS = 15_000;
const DEFAULT_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];
const DEFAULT_PORT = 6420;

/**
 * Build the board watchdog.
 *
 * deps:
 *   ws               workspace root (the server's cwd)
 *   probe            { isBoardUp(url) } — is our board answering on the port?
 *   startBoard(cmd, args, opts) — start `backlog browser --no-open --port P`;
 *                    { ok, error? }; opts { cwd }
 *   cliPath()       — the pinned board CLI's path (optional; when given it
 *                    fronts the command: `node <cli> browser --no-open
 *                    --port P`, the supervisor's command)
 *   killBoard()      — kill a server this watchdog started (a served board is
 *                    never killed)
 *   onRecovered()    — called once when a dead board answers again (the
 *                    controller re-opens the tab; optional)
 *   isWorkspaceTrusted() — must be true before any workspace code runs
 *   settings         { autoStart } — the agentBridge.board.autoStart setting
 *   log(text)        — output-channel line
 *   now()            — injectable clock (tests)
 *   timers           { setInterval, setTimeout } — injectable timers; each
 *                    returns a handle with stop() (tests)
 *   checkIntervalMs  the re-check cadence (default 15 s)
 *   backoffMs        the restart back-off ladder (default 5/15/30/60 s)
 *   boardUrl()       — the board URL (default from the backlog port)
 */
function makeBoardWatchdog(deps) {
  const {
    ws, probe, startBoard, killBoard, onRecovered, isWorkspaceTrusted,
    settings, log, cliPath, now = () => Date.now(),
    timers = { setInterval, setTimeout },
    checkIntervalMs = DEFAULT_CHECK_MS,
    backoffMs = DEFAULT_BACKOFF_MS,
    boardUrl,
  } = deps;

  /** Read default_port from the workspace's backlog/config.yml, 6420 default. */
  function defaultPort() {
    try {
      const parsed = YAML.parse(fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8"));
      const port = Number(parsed?.default_port);
      return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
    } catch { return DEFAULT_PORT; }
  }

  function url() { return boardUrl ? boardUrl() : `http://127.0.0.1:${defaultPort()}/`; }

  let checkTimer = null;      // the 15 s interval
  let backoffTimer = null;    // a pending back-off wait
  let running = false;
  let failures = 0;           // consecutive failed starts (drives the ladder)
  let lastWasUp = true;       // was the board answering at the previous check?
  let startedChild = null;    // the child this watchdog started (ours to kill)

  /** Schedule the next start attempt after `failures` consecutive failures. */
  function armBackoff() {
    const wait = backoffMs[Math.min(failures - 1, backoffMs.length - 1)];
    if (backoffTimer) backoffTimer.stop();
    backoffTimer = timers.setTimeout(async () => {
      backoffTimer = null;
      await check();
    }, wait);
    log(`board start failed ${failures}x; retrying in ${wait} ms`);
  }

  /**
   * One check. A board that answers is left alone (another window may serve
   * it). A board that is down is started once; a server we started that never
   * answers is killed before the retry.
   */
  async function check() {
    if (!running) return;
    const u = url();
    const autoStart = settings?.autoStart !== false;
    let up = false;
    try { up = await probe.isBoardUp(u); } catch { up = false; }
    if (up) {
      if (!lastWasUp) {
        log(`board is answering again on ${u}`);
        if (onRecovered) { try { await onRecovered(); } catch {} }
      }
      lastWasUp = true;
      failures = 0; // a healthy board resets the back-off ladder
      startedChild = null; // whatever answers now is not ours to kill
      return;
    }
    lastWasUp = false;
    if (!autoStart) { log("board not running; autoStart off"); return; }
    if (isWorkspaceTrusted && !isWorkspaceTrusted()) { log("board not started: workspace is not trusted"); return; }
    // A server we started that never answered is a dud: kill it before
    // retrying, so the port is free. A board another window serves never
    // reaches here (it answers above).
    if (startedChild) {
      log(`board server we started is not answering on ${u}; killing it before retrying`);
      try { killBoard(); } catch {}
      startedChild = null;
    }
    const port = defaultPort();
    const args = ["browser", "--no-open", "--port", String(port)];
    if (cliPath) {
      const cli = cliPath();
      if (!cli) return { ok: false, error: "board CLI not found in the workspace's profile entry (workspace_tools)" };
      args.unshift(cli);
    }
    const r = await startBoard("node", args, { cwd: ws });
    if (!r || !r.ok) {
      failures++;
      log(`board server failed to start: ${r && r.error ? r.error : "unknown"}`);
      armBackoff();
      return;
    }
    startedChild = r.child ?? true;
    // Started once; the next pass waits for it to answer. A failure that
    // surfaces only later (the child dies) counts on the next pass.
    log(`board server started on port ${port}; waiting for it to answer`);
  }

  /** Start the watchdog: one immediate check, then the interval. */
  async function start() {
    if (running) return;
    running = true;
    checkTimer = timers.setInterval(() => { check().catch(() => {}); }, checkIntervalMs);
    await check();
  }

  /** Stop every timer. A hot swap must leave no orphan watchdog. */
  function stop() {
    running = false;
    if (checkTimer) { try { checkTimer.stop(); } catch {} checkTimer = null; }
    if (backoffTimer) { try { backoffTimer.stop(); } catch {} backoffTimer = null; }
  }

  return { start, stop, check, defaultPort };
}

module.exports = { makeBoardWatchdog, DEFAULT_CHECK_MS, DEFAULT_BACKOFF_MS, DEFAULT_PORT };
