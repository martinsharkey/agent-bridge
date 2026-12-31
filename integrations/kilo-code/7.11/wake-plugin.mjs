// Kilo Code wake plugin: prompts an idle Kilo session when a bridge message is
// waiting for its seat (a lead's request, or "work is waiting" from the queue).
//
// It runs `agent-bridge wake`, the same blocking waiter the Claude Code hook
// uses (exit 2 and a summary when there is something new), and hands the
// summary to Kilo. A busy session is never interrupted by a message; only the
// bridge's `interrupt` (lead or human) stops it. See README.md.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../cli/agent-bridge.mjs", import.meta.url));
const RETRY_MS = 30_000;
const INTERRUPT_MS = 2_000;

async function server({ client, directory }, options = {}) {
  if (!fs.existsSync(path.join(directory, ".agent-bridge", "init.json"))) return {};
  const seat = options.seat ?? process.env.AGENT_BRIDGE_NAME ?? "kilo";
  const node = options.node ?? "node";
  const cli = options.cli ?? CLI;

  const children = new Set(); // subagent sessions are never prompted
  let session = null; // the last top-level session seen
  let busy = false;
  let waiter = null;
  let pending = null; // a wake summary not yet handed to Kilo
  let retry = null;
  let stopped = false;

  const later = () => {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = null; void step(); }, RETRY_MS);
    retry.unref?.();
  };

  // Deliver what is pending, else make sure a waiter is running. The waiter is
  // only started while idle: it records a message as announced, so it must not
  // run before there is a session to announce it to.
  async function step() {
    if (stopped || busy || !session) return;
    if (pending) {
      const text = pending;
      pending = null;
      busy = true;
      try {
        const res = await client.session.promptAsync({ path: { id: session }, body: { parts: [{ type: "text", text }] } });
        if (res?.error) throw new Error(JSON.stringify(res.error));
      } catch (e) {
        console.error(`agent-bridge: could not prompt the Kilo session: ${e?.message ?? e}`);
        pending = text;
        busy = false;
        later();
      }
      return;
    }
    if (waiter) return;
    let out = "";
    waiter = spawn(node, [cli, "wake", "--workspace", directory], {
      env: { ...process.env, AGENT_BRIDGE_NAME: seat },
      stdio: ["ignore", "pipe", "ignore"],
    });
    waiter.stdout.on("data", (d) => { out += d; });
    const done = (code) => {
      if (!waiter) return;
      waiter = null;
      if (code === 2) { pending = out.trim(); void step(); }
      else later(); // 0: another window is this seat's waker; anything else: failed
    };
    waiter.on("error", (e) => { console.error(`agent-bridge: wake waiter failed: ${e.message}`); done(1); });
    waiter.on("close", done);
  }

  // `interrupt` leaves a stop request in the mailbox. Abort the running turn;
  // the queued instruction then arrives like any other message once idle. A
  // request from before this window started refers to a turn that is gone.
  const interrupt = path.join(directory, ".agent-bridge", `interrupt-${seat}.json`);
  const started = Date.now();
  let aborting = false;
  async function checkInterrupt() {
    if (aborting || !fs.existsSync(interrupt)) return;
    aborting = true;
    try {
      const { at } = JSON.parse(fs.readFileSync(interrupt, "utf8"));
      if (Date.parse(at) >= started) {
        if (!session) return; // keep it until there is a session to stop
        const res = await client.session.abort({ path: { id: session } });
        if (res?.error) throw new Error(JSON.stringify(res.error));
      }
      fs.rmSync(interrupt, { force: true });
    } catch (e) {
      console.error(`agent-bridge: could not interrupt the Kilo session: ${e?.message ?? e}`);
    } finally {
      aborting = false;
    }
  }
  const poll = setInterval(() => void checkInterrupt(), INTERRUPT_MS);
  poll.unref?.();

  const stop = () => { stopped = true; clearTimeout(retry); clearInterval(poll); waiter?.kill(); };
  process.once("exit", stop);

  // After a restart no session event arrives until someone types, so take the
  // folder's most recent top-level session. Not awaited: Kilo may not answer
  // until its plugins have loaded. A session event that gets there first wins.
  async function adopt() {
    try {
      const res = await client.session.list?.();
      const all = res?.data ?? [];
      for (const s of all) if (s.parentID) children.add(s.id);
      const latest = all.filter((s) => !s.parentID).sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))[0];
      if (!latest || session) return;
      session = latest.id;
      void step();
    } catch (e) {
      console.error(`agent-bridge: could not list Kilo sessions: ${e?.message ?? e}`);
    }
  }
  void adopt();

  return {
    event: async ({ event }) => {
      const p = event?.properties ?? {};
      if (event.type === "session.created" || event.type === "session.updated") {
        if (p.info?.parentID) children.add(p.info.id);
        return;
      }
      if (!p.sessionID || children.has(p.sessionID)) return;
      if (event.type === "session.idle") {
        session = p.sessionID;
        busy = false;
        void step();
      } else if (event.type === "session.status" && p.status?.type !== "idle") {
        session = p.sessionID;
        busy = true;
      }
    },
    dispose: async () => { stop(); process.removeListener("exit", stop); },
  };
}

export default { id: "agent-bridge-wake", server };
