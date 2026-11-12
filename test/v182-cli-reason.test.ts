// #182: the CLI keeps the whole reason. decide, reload, interrupt, queue-drop
// and cancel each took their trailing text from the wrong argv offset, so the
// first word (or two) of an unquoted reason was dropped, and a reason passed
// as one quoted argument could be lost entirely. Every test here drives the
// REAL CLI (spawn of cli/agent-bridge.mjs) against a fake workspace, with
// --workspace first and last, and the reason quoted (one argument) and
// unquoted (several arguments). The audit or reply must carry the FULL reason.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { sendMessage } from "../server/src/mailbox.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");

const REASON = "alpha bravo charlie";

const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** A fake workspace with a policy lead, the shape test/v070-interrupt.test.ts uses. */
function leadWs(): string {
  const ws = mkdtemp("ab-v182-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "test-ws", lead: "claude" }));
  return ws;
}

const readAudit = (ws: string) =>
  fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/**
 * Run the real CLI. `workspaceFirst` puts --workspace before the subcommand
 * (the documented form) or after all other arguments; `reasonArgs` is the
 * reason as the shell handed it to node: one argument (quoted) or several
 * (unquoted). Returns the parsed JSON stdout.
 */
function runCli(ws: string, args: string[], seat: string, workspaceFirst: boolean, reasonArgs: string[]): any {
  const full = workspaceFirst
    ? ["--workspace", ws, ...args, ...reasonArgs]
    : [...args, ...reasonArgs, "--workspace", ws];
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  // The CLI must resolve the repo's own server build, not a test bridge home
  // (same as test/v066-approve.test.ts).
  delete env.AGENT_BRIDGE_HOME;
  env.AGENT_BRIDGE_NAME = seat;
  const r = spawnSync(process.execPath, [cli, ...full], { encoding: "utf8", env });
  assert.strictEqual(r.status, 0, `CLI exited ${r.status}: ${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** The four placements every command is tested under. */
const placements: Array<{ name: string; workspaceFirst: boolean; quoted: boolean }> = [
  { name: "--workspace first, reason quoted", workspaceFirst: true, quoted: true },
  { name: "--workspace first, reason unquoted", workspaceFirst: true, quoted: false },
  { name: "--workspace last, reason quoted", workspaceFirst: false, quoted: true },
  { name: "--workspace last, reason unquoted", workspaceFirst: false, quoted: false },
];
const reasonArgs = (quoted: boolean) => (quoted ? [REASON] : REASON.split(" "));

describe("#182 the CLI keeps the whole reason", () => {
  for (const p of placements) {
    it(`decide: ${p.name}`, () => {
      const ws = leadWs();
      const req = sendMessage(ws, "zoo", "worker", "a task awaiting a decision");
      // The doorbell's pending-approval record: decide is applied against its
      // exact text (the hash the alert would carry).
      const pending = "command:run the checks";
      fs.writeFileSync(path.join(ws, ".agent-bridge", "approval-worker.json"), JSON.stringify({ requestId: req.id, text: pending }));
      const out = runCli(ws, ["decide", req.id, "reject", sha256(pending)], "claude", p.workspaceFirst, reasonArgs(p.quoted));
      assert.strictEqual(out.applied, true, `decide applies: ${JSON.stringify(out)}`);
      assert.match(out.result, new RegExp(REASON.replace(/ /g, " ")), `the result carries the full reason: ${out.result}`);
      const audit = readAudit(ws).filter((e) => e.event === "approval-decided");
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].reason, REASON, "the audit carries the full reason");
    });

    it(`reload: ${p.name}`, () => {
      const ws = leadWs();
      const out = runCli(ws, ["reload", "worker"], "claude", p.workspaceFirst, reasonArgs(p.quoted));
      assert.strictEqual(out.applied, true, `reload applies: ${JSON.stringify(out)}`);
      assert.strictEqual(out.reason, REASON, "the result carries the full reason");
      const audit = readAudit(ws).filter((e) => e.event === "seat-reload");
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].reason, REASON, "the audit carries the full reason");
    });

    it(`interrupt: ${p.name}`, () => {
      const ws = leadWs();
      const out = runCli(ws, ["interrupt", "worker"], "claude", p.workspaceFirst, reasonArgs(p.quoted));
      assert.strictEqual(out.applied, true, `interrupt applies: ${JSON.stringify(out)}`);
      assert.strictEqual(out.reason, REASON, "the result carries the full reason");
      const audit = readAudit(ws).filter((e) => e.event === "seat-interrupted");
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].reason, REASON, "the audit carries the full reason");
    });

    it(`queue-drop: ${p.name}`, () => {
      const ws = leadWs();
      const req = sendMessage(ws, "zoo", "worker", "queued work");
      const out = runCli(ws, ["queue-drop", "worker", req.id], "claude", p.workspaceFirst, reasonArgs(p.quoted));
      assert.strictEqual(out.dropped, true, `queue-drop drops: ${JSON.stringify(out)}`);
      assert.strictEqual(out.reply.body, `QUEUED REQUEST DROPPED by claude: ${REASON}`, "the requester's reply carries the full reason");
      const audit = readAudit(ws).filter((e) => e.event === "queue-drop");
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].reason, REASON, "the audit carries the full reason");
    });

    it(`cancel: ${p.name}`, () => {
      const ws = leadWs();
      const req = sendMessage(ws, "zoo", "worker", "work to cancel");
      // The issuer cancels its own request.
      const out = runCli(ws, ["cancel", req.id], "zoo", p.workspaceFirst, reasonArgs(p.quoted));
      assert.strictEqual(out.cancelled, true, `cancel cancels: ${JSON.stringify(out)}`);
      assert.strictEqual(out.reply.body, `CANCELLED: ${REASON}`, "the issuer's reply carries the full reason");
      const audit = readAudit(ws).filter((e) => e.event === "message-cancelled");
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].reason, REASON, "the audit carries the full reason");
    });
  }
});
