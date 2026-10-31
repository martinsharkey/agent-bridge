// Creative-writing bundle, stage 1 (#79; brief
// docs/superpowers/briefs/cw-bundle-stage1.md, spec §3.1, §3.2, §3.4).
// Tests 1, 9 (part 1): a workspace-kind bundle named in profile.bundles
// installs through installWorkspaceTools; doctor lists its items.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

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

const CW = "creative-writing";
const shippedBundle = () => integ.pickBundle(path.join(root, "integrations"), CW, null);

describe("cw stage 1 part 1: workspace-kind bundles (spec test 1)", () => {
  it("the shipped bundle declares kind workspace, schemaVersion 1, and a host id", () => {
    const dir = shippedBundle();
    assert.ok(dir, "no creative-writing bundle shipped");
    const m = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    assert.strictEqual(m.schemaVersion, 1);
    assert.strictEqual(m.host, CW);
    assert.strictEqual(m.kind, "workspace");
  });

  it("a profile with bundles: [creative-writing] installs it through installWorkspaceTools; without it, nothing is written", async () => {
    const dir = shippedBundle();
    assert.ok(dir);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    // Invented marker file the bundle ships, so we can see the install land.
    const target = (manifest.files ?? []).find((f: any) => f.to && !f.to.endsWith(".md"));
    const ws1 = scratch("cw1-ws");
    // No profile: nothing installed.
    const none = await integ.installWorkspaceTools(ws1, { bundlesRoot: path.join(root, "integrations"), npmInstall: async () => null });
    assert.ok(!none.bundles.includes(CW), "installed the workspace bundle without opt-in");
    // The profile lists it under bundles: it installs.
    const ws2 = scratch("cw1-ws2");
    fs.writeFileSync(path.join(ws2, ".workspace-profile.json"), JSON.stringify({ bundles: [CW] }));
    const r = await integ.installWorkspaceTools(ws2, { bundlesRoot: path.join(root, "integrations"), npmInstall: async () => null });
    assert.ok(r.bundles.includes(CW), `bundles list misses the workspace bundle: ${JSON.stringify(r.bundles)}`);
    if (target) assert.ok(fs.existsSync(path.join(ws2, target.to)), "the bundle's file was not installed");
  });

  it("a workspace bundle not listed in the profile is not installed by installWorkspaceTools", async () => {
    const ws = scratch("cw1-ws3");
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: [] }));
    const r = await integ.installWorkspaceTools(ws, { bundlesRoot: path.join(root, "integrations"), npmInstall: async () => null });
    assert.ok(!r.bundles.includes(CW));
    const state = path.join(ws, ".agent-bridge", "integrations", `${CW}.json`);
    assert.ok(!fs.existsSync(state), "state written for a bundle that is not opted in");
  });
});

describe("cw stage 1 part 1: doctor lists the workspace bundle's items (spec test 9)", () => {
  it("doctor's bundle check reports the opted-in workspace bundle and WARNs on a deleted item", async () => {
    const doctor = await import("../server/src/doctor.js");
    const dir = shippedBundle();
    assert.ok(dir);
    const ws = scratch("cw9-ws");
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: [CW] }));
    const r = integ.installBundle({ ws, bundleDir: dir, host: CW });
    assert.ok(r.actions.length > 0, "the workspace bundle installed nothing");
    // Healthy: OK, and the detail names the bundle.
    const healthy = doctor.checkBundles(ws, path.join(root, "extension"));
    assert.strictEqual(healthy.status, "OK", healthy.detail);
    assert.match(healthy.detail, new RegExp(CW));
    // A deleted item: WARN, and nothing reinstalled.
    const deletedItem = r.actions.find((a: any) => a.result === "installed" && !a.item.includes("#"));
    if (deletedItem) {
      const p = path.join(ws, deletedItem.item);
      fs.rmSync(p);
      const check = doctor.checkBundles(ws, path.join(root, "extension"));
      assert.strictEqual(check.status, "WARN", check.detail);
      assert.match(check.detail, /deleted by the owner/);
      assert.ok(!fs.existsSync(p), "doctor reinstalled a deleted item");
    }
  });
});
