// Creative-writing bundle, stage 1, part 2 (#79; spec §3.2, tests 2 to 8):
// policyKeys — a per-key JSON merge into .agent-bridge/policy.json, the twin
// of configKeys. Only the listed keys are owned; every outcome matches
// configKeys (installed, up-to-date, updated, owner-edited, deleted,
// held-for-owner, skipped); tightening applies, loosening holds with one
// notification and one bridge message; the merged result must pass
// validatePolicy before anything is written.
//
// #79 lead review, fix 7: every test here can FAIL. The template carries a
// non-owned key (`lead`) that must never be written; the real-validator test
// uses an invalid template and asserts nothing is written; the command lists
// are owned separately; a second run with the same held value announces
// nothing; and the outcomes for workers.shell, approvals.ownerOnly,
// deny-removed, allow-removed and validation-failure-when-merging are each
// asserted directly.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { validatePolicy } from "../server/src/policy.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const integ = require(path.join(root, "extension", "integrations.js"));

const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// The two command lists are owned SEPARATELY (fix 6).
const KEYS = ["workers.git", "workers.shell", "workers.commands.allow", "workers.commands.deny", "approvals.ownerOnly"];

/** An invented policyKeys bundle. `template` is the parsed policy.template.json. */
function bundle(template: any, over: any = {}) {
  const dir = scratch("cw2-b");
  const b = path.join(dir, "example-host", "1.0");
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(template, null, 2) + "\n");
  fs.writeFileSync(path.join(b, "install.json"), JSON.stringify({
    policyKeys: { template: "policy.template.json", keys: KEYS, ...over.manifest },
  }));
  return b;
}

const BASE = {
  workers: {
    git: "commit-only",
    shell: "plain-only",
    commands: {
      allow: ["pandoc", "git status", "ls"],
      deny: ["git push", "git merge", "rm"],
    },
  },
  approvals: { ownerOnly: [] },
};

const results = (r: any) => Object.fromEntries(r.actions.map((a: any) => [a.item, a.result]));
const policyFile = (ws: string) => path.join(ws, ".agent-bridge", "policy.json");
const readPolicy = (ws: string) => JSON.parse(fs.readFileSync(policyFile(ws), "utf8"));

const install = (ws: string, bundleDir: string, hooks: any = {}) =>
  integ.installBundle({ ws, bundleDir, host: "example-host", optIn: true, validatePolicy, ...hooks });

describe("cw stage 1 part 2: policyKeys (spec tests 2 to 8)", () => {
  it("test 2: fresh install writes only the owned keys into a missing policy.json; a non-owned key in the template is never written", () => {
    // Fix 7: the template carries `lead`, an invented non-owned key, so the
    // test fails if the merge ever writes outside the owned list.
    const templ = JSON.parse(JSON.stringify(BASE));
    (templ as any).lead = "someone-else";
    const b = bundle(templ);
    const ws = scratch("cw2-ws");
    const r = install(ws, b);
    const res = results(r);
    for (const k of KEYS) assert.strictEqual(res[`.agent-bridge/policy.json#${k}`], "installed", `${k}: ${res[`.agent-bridge/policy.json#${k}`]}`);
    const written = readPolicy(ws);
    // Only the owned keys are there; `lead` was NOT written.
    assert.strictEqual(written.lead, undefined, "a non-owned key (lead) was written");
    assert.deepStrictEqual(Object.keys(written).sort(), ["approvals", "workers"]);
    assert.deepStrictEqual(Object.keys(written.workers).sort(), ["commands", "git", "shell"]);
    assert.doesNotThrow(() => validatePolicy(written));
  });

  it("test 3: into an existing policy.json written by init, every non-owned key keeps its value byte-for-byte", () => {
    const b = bundle(BASE);
    const ws = scratch("cw3-ws");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    const initText = JSON.stringify({
      workspace: "invented-workspace",
      handles: { "seat-a": "ws/seat-a", "seat-b": "ws/seat-b" },
      lead: "seat-a",
      initHosts: ["some-host"],
    }, null, 2) + "\n";
    fs.writeFileSync(policyFile(ws), initText);
    const r = install(ws, b);
    const res = results(r);
    for (const k of KEYS) assert.strictEqual(res[`.agent-bridge/policy.json#${k}`], "installed", `${k}`);
    const after = readPolicy(ws);
    assert.strictEqual(after.workspace, "invented-workspace");
    assert.deepStrictEqual(after.handles, { "seat-a": "ws/seat-a", "seat-b": "ws/seat-b" });
    assert.strictEqual(after.lead, "seat-a");
    assert.deepStrictEqual(after.initHosts, ["some-host"]);
    assert.doesNotThrow(() => validatePolicy(after));
  });

  it("test 4: an owner-edited owned key is reported owner-edited and left alone", () => {
    const b = bundle(BASE);
    const ws = scratch("cw4-ws");
    install(ws, b);
    const p = readPolicy(ws);
    p.workers.git = "none"; // the owner tightens it by hand
    fs.writeFileSync(policyFile(ws), JSON.stringify(p, null, 2) + "\n");
    const r = install(ws, b);
    assert.strictEqual(results(r)[".agent-bridge/policy.json#workers.git"], "owner-edited");
    assert.strictEqual(readPolicy(ws).workers.git, "none");
  });

  it("test 5: an owned key the owner deleted is reported deleted and not rewritten", () => {
    const b = bundle(BASE);
    const ws = scratch("cw5-ws");
    install(ws, b);
    const p = readPolicy(ws);
    delete p.approvals;
    fs.writeFileSync(policyFile(ws), JSON.stringify(p, null, 2) + "\n");
    const r = install(ws, b);
    assert.strictEqual(results(r)[".agent-bridge/policy.json#approvals.ownerOnly"], "deleted");
    assert.strictEqual(readPolicy(ws).approvals, undefined);
  });

  it("test 6: a deny addition applies while an allow addition in the same update is held (separate keys), with one notify and one bridge message; a second run with the same held value announces nothing", () => {
    const notes: any[] = [];
    const sent: any[] = [];
    const hooks = { notify: (n: any) => notes.push(n), sendLead: (m: any) => sent.push(m) };
    const b1 = bundle(BASE);
    const ws = scratch("cw6-ws");
    install(ws, b1, hooks);
    // One update that adds a deny entry (tightening) AND an allow entry
    // (loosening): with the lists owned separately (fix 6), the deny applies
    // and the allow is held.
    const mixed = JSON.parse(JSON.stringify(BASE));
    mixed.workers.commands.deny.push("wget");
    mixed.workers.commands.allow.push("npx");
    fs.writeFileSync(path.join(b1, "policy.template.json"), JSON.stringify(mixed, null, 2) + "\n");
    const r1 = install(ws, b1, hooks);
    const res1 = results(r1);
    assert.strictEqual(res1[".agent-bridge/policy.json#workers.commands.deny"], "updated", "a deny addition was not applied");
    assert.ok(readPolicy(ws).workers.commands.deny.includes("wget"), "the tightened deny was not written");
    assert.strictEqual(res1[".agent-bridge/policy.json#workers.commands.allow"], "held-for-owner", "an allow addition was not held");
    assert.ok(!readPolicy(ws).workers.commands.allow.includes("npx"), "the loosened allow was written anyway");
    // One notify and one bridge message, for the one held key.
    assert.strictEqual(notes.length, 1, `notify called ${notes.length} times`);
    assert.strictEqual(sent.length, 1, `bridge message sent ${sent.length} times`);
    // Fix 5: a second run with the SAME held value announces nothing.
    const r2 = install(ws, b1, hooks);
    assert.strictEqual(results(r2)[".agent-bridge/policy.json#workers.commands.allow"], "held-for-owner");
    assert.strictEqual(notes.length, 1, `notify called again for the same held value (${notes.length})`);
    assert.strictEqual(sent.length, 1, `bridge message sent again for the same held value (${sent.length})`);
    // A third run with a DIFFERENT held value announces once more.
    const mixed2 = JSON.parse(JSON.stringify(mixed));
    mixed2.workers.commands.allow.push("curl");
    fs.writeFileSync(path.join(b1, "policy.template.json"), JSON.stringify(mixed2, null, 2) + "\n");
    install(ws, b1, hooks);
    assert.strictEqual(notes.length, 2, `a changed held value did not re-announce (${notes.length})`);
    assert.strictEqual(sent.length, 2, `a changed held value did not re-message (${sent.length})`);
  });

  it("a deny entry the update removes is held-for-owner; an allow entry the update removes is applied (updated)", () => {
    const notes: any[] = [];
    const sent: any[] = [];
    const hooks = { notify: (n: any) => notes.push(n), sendLead: (m: any) => sent.push(m) };
    const b = bundle(BASE);
    const ws = scratch("cw6b-ws");
    install(ws, b, hooks);
    // Deny loses an entry: loosening, held.
    const looser = JSON.parse(JSON.stringify(BASE));
    looser.workers.commands.deny = looser.workers.commands.deny.filter((x: string) => x !== "rm");
    fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(looser, null, 2) + "\n");
    const r1 = install(ws, b, hooks);
    assert.strictEqual(results(r1)[".agent-bridge/policy.json#workers.commands.deny"], "held-for-owner");
    assert.ok(readPolicy(ws).workers.commands.deny.includes("rm"), "the removed deny entry was removed anyway");
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(sent.length, 1);
    // Allow loses an entry: tightening, applies.
    const tighter = JSON.parse(JSON.stringify(BASE));
    tighter.workers.commands.allow = tighter.workers.commands.allow.filter((x: string) => x !== "ls");
    fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(tighter, null, 2) + "\n");
    const r2 = install(ws, b, hooks);
    assert.strictEqual(results(r2)[".agent-bridge/policy.json#workers.commands.allow"], "updated");
    assert.ok(!readPolicy(ws).workers.commands.allow.includes("ls"), "the removed allow entry survived");
    assert.strictEqual(notes.length, 1, "a tightening update notified");
  });

  it("test 7: workers.git commit-only -> full is held-for-owner; -> none applies", () => {
    const notes: any[] = [];
    const sent: any[] = [];
    const hooks = { notify: (n: any) => notes.push(n), sendLead: (m: any) => sent.push(m) };
    const b = bundle(BASE);
    const ws = scratch("cw7-ws");
    install(ws, b, hooks);
    const looser = JSON.parse(JSON.stringify(BASE));
    looser.workers.git = "full";
    fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(looser, null, 2) + "\n");
    const r1 = install(ws, b, hooks);
    assert.strictEqual(results(r1)[".agent-bridge/policy.json#workers.git"], "held-for-owner");
    assert.strictEqual(readPolicy(ws).workers.git, "commit-only");
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(sent.length, 1);
    const tighter = JSON.parse(JSON.stringify(BASE));
    tighter.workers.git = "none";
    fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(tighter, null, 2) + "\n");
    const r2 = install(ws, b, hooks);
    assert.strictEqual(results(r2)[".agent-bridge/policy.json#workers.git"], "updated");
    assert.strictEqual(readPolicy(ws).workers.git, "none");
  });

  it("workers.shell plain-only -> any is held-for-owner; -> any then back is still held only once per value", () => {
    const notes: any[] = [];
    const sent: any[] = [];
    const hooks = { notify: (n: any) => notes.push(n), sendLead: (m: any) => sent.push(m) };
    const b = bundle(BASE);
    const ws = scratch("cw7b-ws");
    install(ws, b, hooks);
    const looser = JSON.parse(JSON.stringify(BASE));
    looser.workers.shell = "any";
    fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(looser, null, 2) + "\n");
    const r = install(ws, b, hooks);
    assert.strictEqual(results(r)[".agent-bridge/policy.json#workers.shell"], "held-for-owner");
    assert.strictEqual(readPolicy(ws).workers.shell, "plain-only");
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(sent.length, 1);
    // Same held value again: no second announcement.
    install(ws, b, hooks);
    assert.strictEqual(notes.length, 1, "the same held shell value announced twice");
  });

  it("an approvals.ownerOnly entry the update removes is held-for-owner; adding one applies", () => {
    const notes: any[] = [];
    const sent: any[] = [];
    const hooks = { notify: (n: any) => notes.push(n), sendLead: (m: any) => sent.push(m) };
    const withEntry = JSON.parse(JSON.stringify(BASE));
    withEntry.approvals.ownerOnly = ["git push"];
    const b = bundle(withEntry);
    const ws = scratch("cw7c-ws");
    install(ws, b, hooks);
    assert.deepStrictEqual(readPolicy(ws).approvals.ownerOnly, ["git push"]);
    // The update empties ownerOnly: loosening, held.
    const looser = JSON.parse(JSON.stringify(BASE));
    looser.approvals.ownerOnly = [];
    fs.writeFileSync(path.join(b, "policy.template.json"), JSON.stringify(looser, null, 2) + "\n");
    const r = install(ws, b, hooks);
    assert.strictEqual(results(r)[".agent-bridge/policy.json#approvals.ownerOnly"], "held-for-owner");
    assert.deepStrictEqual(readPolicy(ws).approvals.ownerOnly, ["git push"]);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(sent.length, 1);
  });

  it("test 8: a template that would make policy.json invalid writes nothing and reports skipped with the error", () => {
    const bad = JSON.parse(JSON.stringify(BASE));
    (bad as any).workers.git = "sometimes"; // not a valid mode
    const b = bundle(bad);
    const ws = scratch("cw8-ws");
    const r = install(ws, b);
    const res = results(r);
    assert.strictEqual(res[".agent-bridge/policy.json#workers.git"], "skipped");
    assert.ok(!fs.existsSync(policyFile(ws)), "an invalid merge was written anyway");
    const skipped = r.actions.find((a: any) => a.result === "skipped");
    assert.ok(skipped && /workers\.git/.test(skipped.error ?? ""), `the skip does not carry the validator's error: ${JSON.stringify(skipped)}`);
  });

  it("a template that would make an EXISTING policy.json invalid writes nothing (validation failure when merging)", () => {
    const b = bundle(BASE);
    const ws = scratch("cw8b-ws");
    // A valid policy written by init, then merged with an invalid shipped
    // value: nothing must be written and the key reported skipped.
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(policyFile(ws), JSON.stringify({ workspace: "invented-workspace" }, null, 2) + "\n");
    const bad = JSON.parse(JSON.stringify(BASE));
    (bad as any).workers.git = "sometimes";
    const b2 = bundle(bad);
    const r = install(ws, b2);
    assert.strictEqual(results(r)[".agent-bridge/policy.json#workers.git"], "skipped");
    assert.deepStrictEqual(readPolicy(ws), { workspace: "invented-workspace" }, "an invalid merge into an existing policy wrote anyway");
  });

  it("with no validator injected, policyKeys writes nothing and reports every owned key skipped (fail closed)", () => {
    const b = bundle(BASE);
    const ws = scratch("cw8c-ws");
    const r = integ.installBundle({ ws, bundleDir: b, host: "example-host", optIn: true });
    const res = results(r);
    for (const k of KEYS) {
      assert.strictEqual(res[`.agent-bridge/policy.json#${k}`], "skipped", `${k} was not skipped without a validator`);
    }
    assert.ok(!fs.existsSync(policyFile(ws)), "policy.json was written without a validator");
  });

  it("doctor on an opted-in workspace leaves policy.json byte-identical, and treats no-validator skips as informational (fix 3)", async () => {
    const doctor = await import("../server/src/doctor.js");
    const dir = integ.pickBundle(path.join(root, "integrations"), "creative-writing", null);
    assert.ok(dir, "no creative-writing bundle");
    const ws = scratch("cw8d-ws");
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["creative-writing"] }));
    // A pre-existing policy.json written by init: doctor must leave it
    // byte-identical (fix 2: no validator is injected on the doctor path, so
    // policyKeys is skipped and nothing is written).
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    const initText = JSON.stringify({ workspace: "invented-workspace", handles: { "seat-a": "ws/seat-a" } }, null, 2) + "\n";
    fs.writeFileSync(policyFile(ws), initText);
    const check = doctor.checkBundles(ws, path.join(root, "extension"));
    // Fix 3: doctor never has a validator, so "no validator" is EXPECTED
    // there — informational (OK detail), not a WARN that never clears.
    assert.strictEqual(check.status, "OK", check.detail);
    assert.match(check.detail, /policy\.json/, "the informational note does not name the policy keys");
    assert.strictEqual(fs.readFileSync(policyFile(ws), "utf8"), initText, "doctor changed policy.json");
  });

  it("the shipped creative-writing template carries exactly the approved table", async () => {
    const dir = integ.pickBundle(path.join(root, "integrations"), "creative-writing", null);
    assert.ok(dir, "no creative-writing bundle");
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    assert.ok(manifest.policyKeys, "the shipped bundle has no policyKeys section");
    assert.deepStrictEqual(manifest.policyKeys.keys, KEYS);
    const t = JSON.parse(fs.readFileSync(path.join(dir, manifest.policyKeys.template), "utf8"));
    assert.strictEqual(t.workers.git, "commit-only");
    assert.strictEqual(t.workers.shell, "plain-only");
    assert.deepStrictEqual(t.workers.commands.allow, ["pandoc", "git status", "git diff", "git log", "git show", "git grep", "grep", "ls", "cat", "wc", "diff"]);
    assert.deepStrictEqual(t.workers.commands.deny, ["git push", "git merge", "git rebase", "git reset", "git tag", "git checkout", "rm", "rmdir", "mv", "git mv", "curl", "wget"]);
    assert.deepStrictEqual(t.approvals.ownerOnly, []);
    assert.doesNotThrow(() => validatePolicy(t));
  });

  it("installWorkspaceTools wires the real validator: a VALID template is written through it, an INVALID one is skipped with the validator's own error (fix 5)", async () => {
    // Fix 5 (lead review): prove the wiring BOTH ways. A written policy.json
    // can only happen with the real validator wired in (fail-closed writes
    // nothing without one, so this half fails under a structural merge); an
    // invalid template writes nothing and the skip carries the validator's
    // own error text ("workers.git must be one of ...").
    const wsOk = scratch("cw2-ws-ok");
    fs.writeFileSync(path.join(wsOk, ".workspace-profile.json"), JSON.stringify({ bundles: ["creative-writing"] }));
    const rOk = await integ.installWorkspaceTools(wsOk, { bundlesRoot: path.join(root, "integrations"), npmInstall: async () => null });
    assert.ok(rOk.bundles.includes("creative-writing"), "the workspace bundle did not install");
    const written = readPolicy(wsOk);
    assert.strictEqual(written.workers.git, "commit-only", "workers.git was not written by the wired validator");
    assert.strictEqual(written.workers.shell, "plain-only", "workers.shell was not written by the wired validator");
    assert.ok(Array.isArray(written.workers.commands.deny), "workers.commands.deny was not written by the wired validator");
    assert.doesNotThrow(() => validatePolicy(written), "the written policy.json does not pass the real validator");
    // The invalid half: a scratch root whose template breaks workers.git.
    const ws = scratch("cw2-ws2");
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["creative-writing"] }));
    const scratchRoot = scratch("cw2-root");
    fs.mkdirSync(path.join(scratchRoot, "creative-writing"), { recursive: true });
    fs.cpSync(integ.pickBundle(path.join(root, "integrations"), "creative-writing", null), path.join(scratchRoot, "creative-writing", "1.0"), { recursive: true });
    const tPath = path.join(scratchRoot, "creative-writing", "1.0", "policy.template.json");
    const t = JSON.parse(fs.readFileSync(tPath, "utf8"));
    t.workers.git = "sometimes"; // not a valid mode
    fs.writeFileSync(tPath, JSON.stringify(t, null, 2) + "\n");
    const r = await integ.installWorkspaceTools(ws, { bundlesRoot: scratchRoot, npmInstall: async () => null });
    assert.ok(!fs.existsSync(policyFile(ws)), "policy.json was written from an invalid template: the real validator is not wired");
    const skippedKey = (r.skippedPolicy ?? []).find((s: any) => s.item.endsWith("#workers.git"));
    assert.ok(skippedKey, `no skipped workers.git in skippedPolicy: ${JSON.stringify(r.skippedPolicy)}`);
    assert.match(skippedKey.error, /workers\.git must be one of/, `the skip does not carry the validator's own error text: ${JSON.stringify(skippedKey)}`);
  });
});
