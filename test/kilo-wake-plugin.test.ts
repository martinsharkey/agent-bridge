// The Kilo Code wake plugin: an idle Kilo session is prompted when a bridge
// message arrives for its seat. The bridge and its CLI are real; only Kilo's
// client is a stand-in.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";

const mb: any = await import("../server/src/mailbox.js");
const plugin: any = (await import("../integrations/kilo-code/7.11/wake-plugin.mjs" as string)).default;

const open: any[] = [];
afterEach(async () => { while (open.length) await open.pop().dispose?.(); });

function ws(initialised = true): string {
  const w = mkdtemp("ab-kilo-");
  if (initialised) {
    fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  }
  return w;
}
async function start(w: string, list?: () => Promise<any>) {
  const prompts: any[] = [];
  const aborts: string[] = [];
  const client = { session: { promptAsync: async (o: any) => { prompts.push(o); return {}; }, abort: async (o: any) => { aborts.push(o.path.id); return {}; }, ...(list ? { list } : {}) } };
  const hooks = await plugin.server({ client, directory: w }, { seat: "kilo", node: process.execPath });
  open.push(hooks);
  return { hooks, prompts, aborts };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(50);
  }
}
const idle = (h: any, id: string) => h.event({ event: { type: "session.idle", properties: { sessionID: id } } });
const busy = (h: any, id: string) => h.event({ event: { type: "session.status", properties: { sessionID: id, status: { type: "busy" } } } });

describe("Kilo wake plugin", () => {
  it("prompts the idle session when a message arrives, once per message", async () => {
    const w = ws();
    const { hooks, prompts } = await start(w);
    await idle(hooks, "s1");
    mb.sendMessage(w, "lead", "kilo", "please look at the build");
    await until(() => prompts.length === 1);
    assert.strictEqual(prompts[0].path.id, "s1");
    assert.match(prompts[0].body.parts[0].text, /read_inbox/);
    await idle(hooks, "s1");
    await sleep(2500);
    assert.strictEqual(prompts.length, 1);
  });

  it("never interrupts a busy session; prompts once it goes idle", async () => {
    const w = ws();
    const { hooks, prompts } = await start(w);
    await busy(hooks, "s1");
    mb.sendMessage(w, "lead", "kilo", "later");
    await sleep(2500);
    assert.strictEqual(prompts.length, 0);
    await idle(hooks, "s1");
    await until(() => prompts.length === 1);
  });

  it("never prompts a subagent session", async () => {
    const w = ws();
    const { hooks, prompts } = await start(w);
    await idle(hooks, "main");
    await hooks.event({ event: { type: "session.created", properties: { info: { id: "child", parentID: "main" } } } });
    await idle(hooks, "child");
    mb.sendMessage(w, "lead", "kilo", "hello");
    await until(() => prompts.length === 1);
    assert.strictEqual(prompts[0].path.id, "main");
  });

  it("does nothing in a folder the bridge is not set up in", async () => {
    const w = ws(false);
    const { hooks } = await start(w);
    assert.deepStrictEqual(Object.keys(hooks), []);
    assert.ok(!fs.existsSync(path.join(w, ".agent-bridge")));
  });

  const saved = (id: string, updated: number, parentID?: string) => ({ id, parentID, time: { created: 1, updated } });

  it("after a restart, prompts the most recent top-level session with nothing typed", async () => {
    const w = ws();
    mb.sendMessage(w, "lead", "kilo", "waiting since before the restart");
    const { prompts } = await start(w, async () => ({ data: [saved("old", 1), saved("latest", 5), saved("child", 9, "latest")] }));
    await until(() => prompts.length === 1);
    assert.strictEqual(prompts[0].path.id, "latest");
  });

  it("a session event that arrives before the list wins", async () => {
    const w = ws();
    let release: (v: any) => void = () => {};
    const { hooks, prompts } = await start(w, () => new Promise((r) => { release = r; }));
    await idle(hooks, "on-screen");
    await sleep(1500);
    release({ data: [saved("latest", 5)] });
    mb.sendMessage(w, "lead", "kilo", "hello");
    await until(() => prompts.length === 1);
    assert.strictEqual(prompts[0].path.id, "on-screen");
  });

  const interrupted = (w: string) => path.join(w, ".agent-bridge", "interrupt-kilo.json");
  const lead = (w: string) => fs.writeFileSync(path.join(w, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "lead" }));

  it("stops a busy session on interrupt, then delivers the instruction", async () => {
    const w = ws();
    lead(w);
    const { hooks, prompts, aborts } = await start(w);
    await busy(hooks, "s1");
    mb.interruptSeat(w, "lead", "kilo", "wrong settings", "rerun with medium");
    await until(() => aborts.length === 1);
    assert.strictEqual(aborts[0], "s1");
    assert.ok(!fs.existsSync(interrupted(w)), "the interrupt is consumed");
    await idle(hooks, "s1");
    await until(() => prompts.length === 1);
  });

  it("drops an interrupt left over from before it started", async () => {
    const w = ws();
    lead(w);
    mb.interruptSeat(w, "lead", "kilo", "old news");
    await sleep(20);
    const { hooks, aborts } = await start(w);
    await busy(hooks, "s1");
    await until(() => !fs.existsSync(interrupted(w)));
    assert.strictEqual(aborts.length, 0);
  });
});
