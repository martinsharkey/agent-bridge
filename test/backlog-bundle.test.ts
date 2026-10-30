// DEL-21: the Backlog.md integration bundle (integrations/backlog-md/1.55).
// A manifest `configKeys` entry merges only the listed keys of a YAML config
// file (never a whole-file copy), keeps the owner's edits to those keys,
// applies tightening updates, holds loosening ones for the owner with a
// notification, and never writes outside the workspace.
//
// v0.6.6 (the owner's decision of 2026-10-30): the bundle is OPT-IN per
// workspace (.workspace-profile.json workspace_tools), and a file or key the
// owner deleted stays deleted (reported, never reinstalled).
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const integ = require(path.join(root, "extension", "integrations.js"));
const YAML = require(path.join(root, "node_modules", "yaml"));

// Scratch files under the repo's gitignored tmp/ (v0.6.6 brief).
const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** The shipped bundle dir, as pickBundle finds it. */
const shipped = () => integ.pickBundle(path.join(root, "integrations"), "backlog-md", "1.55.3");

/** A minimal standalone bundle with a configKeys entry, for unit tests. */
function bundle(over: any = {}) {
  const dir = scratch("bl-b");
  const b = path.join(dir, "backlog-md", "1.55");
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(b, "config.template.yml"), [
    "statuses: [\"Backlog\", \"To Do\", \"In Progress\", \"In Review\", \"Done\"]",
    "labels: [\"gate\", \"blocked\", \"needs-approval\", \"adlc-plan\", \"adlc-build\", \"adlc-test-release\", \"adlc-deploy\", \"adlc-operate\", \"adlc-monitor\", \"resolution-wont-do\", \"resolution-duplicate\"]",
    "types: [\"task\", \"feature\", \"bug\", \"epic\"]",
    "definition_of_done:",
    "  - \"Acceptance criteria have linked observed evidence.\"",
    "  - \"An independent reviewer has checked the owned changes.\"",
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(b, "install.json"), JSON.stringify({
    configKeys: { file: "backlog/config.yml", template: "config.template.yml", keys: ["statuses", "labels", "types", "definition_of_done"] },
    ...over.manifest,
  }));
  return { root: dir, dir: b };
}
const workspace = () => scratch("bl-ws");
const optIn = (ws: string) => fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: ["backlog.md"] }));
const results = (r: any) => Object.fromEntries(r.actions.map((a: any) => [a.item, a.result]));
const yamlLists = (text: string, key: string): string[] => {
  const v = YAML.parse(text)?.[key];
  return Array.isArray(v) ? v : [];
};

describe("backlog-md bundle: install and merge", () => {
  it("merges shipped keys into an existing owner config without touching other keys", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), "project_name: \"Example product\"\ntask_prefix: \"EX\"\nstatuses: [\"Todo\", \"Done\"]\n");
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    // The owner already has their own statuses: those stay (owner-edited).
    // Keys they lack (labels, types, DoD) are installed alongside.
    assert.deepStrictEqual(results(r)["backlog/config.yml#statuses"], "owner-edited");
    assert.deepStrictEqual(results(r)["backlog/config.yml#labels"], "installed");
    const text = fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8");
    assert.match(text, /project_name: "Example product"/); // owner keys kept
    assert.match(text, /task_prefix: "EX"/);
    assert.deepStrictEqual(yamlLists(text, "statuses"), ["Todo", "Done"]); // owner's own kept
    assert.ok(yamlLists(text, "labels").includes("needs-approval"));
    assert.ok(yamlLists(text, "types").includes("epic"));
    assert.ok(/definition_of_done:/.test(text));
  });

  it("creates the config when absent; a config the owner removed stays removed", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")));
    fs.rmSync(path.join(ws, "backlog", "config.yml"));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.deepStrictEqual(results(r)["backlog/config.yml#statuses"], "deleted");
    assert.ok(!fs.existsSync(path.join(ws, "backlog", "config.yml")), "a config the owner deleted was reinstalled");
  });

  it("keeps the owner's edit of a shipped key and reports it owner-edited", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    const f = path.join(ws, "backlog", "config.yml");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/^statuses:.*$/m, "statuses: [\"Owner A\", \"Owner B\", \"Done\"]"));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.deepStrictEqual(results(r)["backlog/config.yml#statuses"], "owner-edited");
    assert.deepStrictEqual(yamlLists(fs.readFileSync(f, "utf8"), "statuses"), ["Owner A", "Owner B", "Done"]);
  });

  it("a second run changes nothing (up-to-date)", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.strictEqual(r.changed.length, 0);
  });
});

describe("backlog-md bundle: tighten versus loosen", () => {
  it("a tightening update (added status/label/DoD item) applies by itself", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    const f = path.join(ws, "backlog", "config.yml");
    const before = fs.readFileSync(f, "utf8");
    // Bundle gains a new label: tightening.
    const t = path.join(b.dir, "config.template.yml");
    fs.writeFileSync(t, fs.readFileSync(t, "utf8").replace("resolution-duplicate\"]", () => "resolution-duplicate\", \"new-gate\"]"));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.deepStrictEqual(results(r)["backlog/config.yml#labels"], "updated");
    assert.ok(yamlLists(fs.readFileSync(f, "utf8"), "labels").includes("new-gate"));
    assert.notStrictEqual(before, fs.readFileSync(f, "utf8"));
  });

  it("a loosening update (removed status) is held for the owner with a notification", () => {
    const b = bundle(); const ws = workspace();
    const notes: any[] = [];
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md", notify: (n: any) => notes.push(n) });
    const f = path.join(ws, "backlog", "config.yml");
    // Bundle loses a status: loosening.
    const t = path.join(b.dir, "config.template.yml");
    fs.writeFileSync(t, fs.readFileSync(t, "utf8").replace(", \"In Review\"", () => ""));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md", notify: (n: any) => notes.push(n) });
    assert.deepStrictEqual(results(r)["backlog/config.yml#statuses"], "held-for-owner");
    // The workspace config is unchanged, and the owner was told.
    assert.ok(yamlLists(fs.readFileSync(f, "utf8"), "statuses").includes("In Review"));
    assert.strictEqual(notes.length, 1);
    assert.match(notes[0].message, /In Review/);
  });

  it("removing a label or a definition-of-done item is also held", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    const t = path.join(b.dir, "config.template.yml");
    let text = fs.readFileSync(t, "utf8").replace("\"gate\", ", () => "");
    fs.writeFileSync(t, text);
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.deepStrictEqual(results(r)["backlog/config.yml#labels"], "held-for-owner");
    text = fs.readFileSync(t, "utf8").replace("  - \"An independent reviewer has checked the owned changes.\"\n", () => "");
    fs.writeFileSync(t, text);
    const r2 = integ.installBundle({ ws, bundleDir: b.dir, host: "backlog-md" });
    assert.deepStrictEqual(results(r2)["backlog/config.yml#definition_of_done"], "held-for-owner");
  });
});

describe("backlog-md bundle: shipped content", () => {
  it("the shipped bundle is complete: manifest, template keys, board guide and ADR template as documents", () => {
    const dir = shipped();
    assert.ok(dir, "no backlog-md bundle found");
    const m = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    const ck = m.configKeys;
    assert.ok(ck, "no configKeys entry");
    for (const k of ["statuses", "labels", "types", "definition_of_done"]) assert.ok(ck.keys.includes(k), `key ${k}`);
    const tpl = fs.readFileSync(path.join(dir, ck.template), "utf8");
    assert.deepStrictEqual(yamlLists(tpl, "statuses"), ["Backlog", "To Do", "In Progress", "In Review", "Done"]);
    for (const l of ["adlc-plan", "adlc-build", "adlc-test-release", "adlc-deploy", "adlc-operate", "adlc-monitor", "needs-approval", "blocked", "resolution-wont-do", "resolution-duplicate"]) {
      assert.ok(yamlLists(tpl, "labels").includes(l), `label ${l}`);
    }
    assert.ok(yamlLists(tpl, "types").includes("epic"));
    // Safe defaults ship in the template too.
    assert.match(tpl, /auto_open_browser: false/);
    assert.match(tpl, /remote_operations: false/);
    // Documents: the board guide and the ADR template.
    assert.ok(Array.isArray(m.documents), "no documents list");
    for (const d of m.documents) assert.ok(fs.existsSync(path.join(dir, d.from)), d.from);
    const docFiles = m.documents.map((d: any) => d.to);
    assert.ok(docFiles.some((t: string) => /How-this-board-works/.test(t)), "board guide document");
    assert.ok(docFiles.some((t: string) => /ADR|decision/i.test(t)), "ADR template document");
    // No workspace content: no tasks, milestones, decisions or drafts shipped.
    for (const d of m.documents) assert.ok(!/tasks\/|milestones\/|decisions\/|drafts\//.test(d.to), `bundle must not ship board content: ${d.to}`);
  });

  it("installs the documents into the workspace when opted in", () => {
    const dir = shipped(); const ws = workspace();
    optIn(ws);
    const r = integ.installBundle({ ws, bundleDir: dir, host: "backlog-md" });
    assert.ok(r.changed.some((a: any) => /How-this-board-works/.test(a.item)), "guide not installed");
    const guide = path.join(ws, "backlog/docs/guides/board");
    assert.ok(fs.readdirSync(guide).some((f) => /How-this-board-works/.test(f)));
  });

  it("installs nothing when the workspace has not opted in", () => {
    const dir = shipped(); const ws = workspace();
    const r = integ.installBundle({ ws, bundleDir: dir, host: "backlog-md" });
    assert.deepStrictEqual(r.actions, []);
    assert.ok(!fs.existsSync(path.join(ws, "backlog")), "installed without opt-in");
  });

  it("frontmatter of decisions survives: the bundle never lists decisions/ as files or documents", () => {
    const dir = shipped();
    const m = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    for (const f of m.files ?? []) assert.ok(!f.to.startsWith("backlog/decisions/"), "decisions must never be bundle-managed");
    for (const d of m.documents ?? []) assert.ok(!d.to.startsWith("backlog/decisions/"), "decisions must never be bundle-managed");
    for (const t of m.tasks ?? []) assert.ok(!t.to.startsWith("backlog/tasks/"), "tasks must never be bundle-managed");
  });
});

describe("backlog-md bundle: workspace-only writes", () => {
  it("no install writes outside the workspace, across all shipped bundles", () => {
    const ws = workspace();
    optIn(ws);
    const home = scratch("bl-home"); // a fake home: nothing must appear here
    for (const host of ["ibm-bob", "backlog-md"]) {
      const dir = integ.pickBundle(path.join(root, "integrations"), host, "9.9.9");
      if (!dir) continue;
      integ.installBundle({ ws, bundleDir: dir, host, home });
    }
    const walked = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walked(path.join(d, e.name)) : [path.join(d, e.name)]);
    assert.deepStrictEqual(walked(home), [], "a bundle wrote into the home directory");
    // Every manifest target is a workspace-relative path, never ~ or absolute.
    for (const host of ["ibm-bob", "backlog-md"]) {
      const dir = integ.pickBundle(path.join(root, "integrations"), host, "9.9.9");
      if (!dir) continue;
      const m = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
      const targets = [
        ...(m.files ?? []).map((f: any) => f.to),
        ...(m.documents ?? []).map((f: any) => f.to),
        ...(m.tasks ?? []).map((f: any) => f.to),
        ...((m.mcpTimeout?.configs ?? []) as string[]),
      ];
      for (const t of targets) assert.ok(!t.startsWith("~") && !t.startsWith("/"), `${host}: non-workspace target ${t}`);
    }
  });

  it("the ibm-bob 2.3 bundle sets its MCP timeout only in workspace .bob/mcp.json", () => {
    const dir = integ.pickBundle(path.join(root, "integrations"), "ibm-bob", "2.3.0-insider.3");
    assert.ok(dir);
    const m = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    assert.deepStrictEqual(m.mcpTimeout.configs, [".bob/mcp.json"]);
  });
});
