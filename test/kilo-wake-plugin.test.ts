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
async function start(w: string) {
  const prompts: any[] = [];
  const client = { session: { promptAsync: async (o: any) => { prompts.push(o); return {}; } } };
  const hooks = await plugin.server({ client, directory: w }, { seat: "kilo", node: process.execPath });
  open.push(hooks);
  return { hooks, prompts };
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
});
