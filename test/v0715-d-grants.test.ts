// v0.7.15 D (owner requirement, 22 Dec 2026): delegation of lead
// capabilities — delegation, not joint leads. One accountable lead; the
// lead or the human grants named capabilities to named seats, each with a
// scope, an optional expiry, revocable by policy edit. A grant that covers
// a need lifts the policy's refusal; a refusal names the grant that would
// allow the action. Defaults: no grants, and grants expire after one day
// unless the grantor sets a longer expiry. Merge to main and deploy stay
// with the lead unless the human assigns a second merger by an explicit,
// logged grant. Interim (no code): the human adjusts agent-bridge mesh
// caps for the peer; nothing in policy.json is edited by an agent.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
// A workspace counts as set up once a host config names agent-bridge (the same fixture test/v189 uses).
function initWs(prefix: string): string {
  const ws = mkdtemp(prefix);
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  return ws;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

describe("agent-bridge v0.7.15 D: delegation grants", () => {
  let mb: any;
  before(async () => {
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first");
    mb = await import(pathToFileURL(mailboxPath).href);
  });

  const writePolicy = (ws: string, policy: object) => {
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  };

  it("default: no grants — a worker seat's request needing git:push is refused, naming the grant that would allow it", () => {
    const ws = initWs("ab-d1-");
    writePolicy(ws, { lead: "claude" });
    const r = mb.sendMessage(ws, "bob", "zoo", "push my branch", { needs: ["git:push"] });
    assert.ok(r.refusal, "the request is refused");
    assert.match(r.body, /git:push/, "the refusal names the need");
    assert.match(r.body, /lead-only/, "the refusal names the rule");
    // The grant hint appears once a grants array exists with a matching capability.
    const ws2 = initWs("ab-d1b-");
    writePolicy(ws2, {
      lead: "claude",
      grants: [{ id: "g1", seat: "zoo", capability: "git:push", grantedBy: "human", scope: { branches: "refs/heads/zoo/*" }, expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    });
    const r2 = mb.sendMessage(ws2, "bob", "zoo", "push your branch", { needs: ["git:push"] });
    assert.ok(!r2.refusal, `an unexpired git:push grant lifts the refusal: ${r2.body}`);
  });

  it("a scoped git:push grant to refs/heads/<seat>/* lifts the refusal for that seat", () => {
    const ws = initWs("ab-d2-");
    writePolicy(ws, {
      lead: "claude",
      grants: [{ id: "g2", seat: "zoo", capability: "git:push", grantedBy: "claude", scope: { branches: "refs/heads/zoo/*" }, expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    });
    const ok = mb.sendMessage(ws, "bob", "zoo", "push zoo's branch", { needs: ["git:push"] });
    assert.ok(!ok.refusal, "the delegated seat's push need passes");
    // Another seat without a grant is still refused.
    const r = mb.sendMessage(ws, "bob", "codex", "push codex's branch", { needs: ["git:push"] });
    assert.ok(r.refusal, "a seat with no grant is still refused");
    assert.match(r.body, /grant \{seat:"codex",capability:"git:push"\}/, "the refusal names the grant that would allow the action");
  });

  it("an expired grant does not lift the refusal; a grant with no expiry expires after one day", () => {
    const ws = initWs("ab-d3-");
    writePolicy(ws, {
      lead: "claude",
      grants: [
        { id: "g3", seat: "zoo", capability: "git:push", grantedBy: "human", expiresAt: new Date(Date.now() - 1000).toISOString() },
      ],
    });
    const r = mb.sendMessage(ws, "bob", "zoo", "push my branch", { needs: ["git:push"] });
    assert.ok(r.refusal, "an expired grant does not lift the refusal");
    // No expiresAt, grantedAt one day and one minute ago: expired (the
    // default is one day unless the grantor sets a longer expiry).
    const ws2 = initWs("ab-d3b-");
    writePolicy(ws2, {
      lead: "claude",
      grants: [{ id: "g4", seat: "zoo", capability: "git:push", grantedBy: "human", grantedAt: new Date(Date.now() - 24 * 60 * 60 * 1000 - 60_000).toISOString() }],
    });
    const r2 = mb.sendMessage(ws2, "bob", "zoo", "push my branch", { needs: ["git:push"] });
    assert.ok(r2.refusal, "a grant with no expiry expires after one day (fail closed)");
    // No expiresAt, grantedAt five minutes ago: still active.
    const ws3 = initWs("ab-d3c-");
    writePolicy(ws3, {
      lead: "claude",
      grants: [{ id: "g5", seat: "zoo", capability: "git:push", grantedBy: "human", grantedAt: new Date(Date.now() - 300_000).toISOString() }],
    });
    const r3 = mb.sendMessage(ws3, "bob", "zoo", "push my branch", { needs: ["git:push"] });
    assert.ok(!r3.refusal, "a fresh grant with the default expiry is active");
  });

  it("a grant for one capability does not lift another: git:merge stays lead-only", () => {
    const ws = initWs("ab-d4-");
    writePolicy(ws, {
      lead: "claude",
      grants: [{ id: "g6", seat: "zoo", capability: "git:push", grantedBy: "human", expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    });
    const r = mb.sendMessage(ws, "bob", "zoo", "merge main", { needs: ["git:merge"] });
    assert.ok(r.refusal, "merge stays lead-only: a push grant does not cover it");
  });
});
