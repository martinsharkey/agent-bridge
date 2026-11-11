// v0.7.11 Part 1 (#160): the doctor's versions check after a hot-swap.
// The VSIX is the shim: an update hot-swaps doorbell.js and reinstalls the
// VSIX only when the shim changes. checkVersions used to FAIL whenever the
// installed VSIX version differed from the release — a hot-swap with an
// unchanged shim (doorbell-only release) then FAILed for nothing. The fix:
// FAIL only when the installed SHIM differs from the repo's shim, judged by
// the updater's own shimFingerprint (sha256 of extension.js + contributes,
// extension/updater.js) — never a second hasher, never a version string.
// A fingerprint containing "missing" on either side means the shim cannot be
// computed (unreadable/absent parts) and is a FAIL, not an equal-comparison.
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { checkVersions, findInstalledVsixDir, runDoctor } from "../server/src/doctor.js";

const require = createRequire(import.meta.url);
// The one fingerprint function, reused from the updater (never a copy).
const { shimFingerprint } = require("../extension/updater.js") as { shimFingerprint: (dir: string) => string };

const SHIM_JS = "module.exports.activate = function () {};\n";
const PKG = (version: string, command = "agent-bridge.status") => JSON.stringify({ name: "agent-bridge", version, contributes: { commands: [{ command, title: "Status" }] } });

/** A repo root whose three package.json files agree at `version`. */
function repo(version: string): string {
  const root = mkdtemp("ab-v0711-repo-");
  fs.mkdirSync(path.join(root, "extension"), { recursive: true });
  fs.mkdirSync(path.join(root, "server"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(path.join(root, "server", "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(path.join(root, "extension", "package.json"), PKG(version));
  fs.writeFileSync(path.join(root, "extension", "extension.js"), SHIM_JS);
  return root;
}

/** An installed VSIX folder in `dir` at `version` with the given shim/contributes. */
function install(dir: string, version: string, shim = SHIM_JS, pkg = PKG(version)): string {
  const folder = path.join(dir, `martinsharkey.agent-bridge-${version}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "package.json"), pkg);
  fs.writeFileSync(path.join(folder, "extension.js"), shim);
  return folder;
}

describe("v0.7.11 #160: doctor's versions check after a hot-swap (shim fingerprint, never version)", () => {
  it("an installed shim unchanged since an older version (doorbell-only releases) gives OK", () => {
    const root = repo("0.7.11");
    const extDir = mkdtemp("ab-v0711-ext-");
    // The VSIX was last installed at 0.7.9 — three doorbell-only releases ago —
    // and its shim (extension.js + contributes) is byte-identical to the repo's.
    const installedDir = install(extDir, "0.7.9");
    const r = checkVersions({ repo: root, installedVsixDir: installedDir });
    assert.strictEqual(r.status, "OK", `${r.detail} — ${r.fix ?? ""}`);
    assert.match(r.detail, /shim unchanged/);
    assert.match(r.detail, /0\.7\.9/);
  });

  it("a changed shim not yet installed gives FAIL with the reinstall hint", () => {
    const root = repo("0.7.11");
    const extDir = mkdtemp("ab-v0711-ext-");
    // Same version, but the installed extension.js is the OLD shim: the
    // release's shim changed and the VSIX reinstall has not happened yet.
    const installedDir = install(extDir, "0.7.11", SHIM_JS + "// old shim\n");
    const r = checkVersions({ repo: root, installedVsixDir: installedDir });
    assert.strictEqual(r.status, "FAIL", `${r.detail} — ${r.fix ?? ""}`);
    assert.match(r.fix, /reinstall the extension/);
    assert.match(r.fix, /reload/);
  });

  it("a changed contributes (not extension.js) also FAILs", () => {
    const root = repo("0.7.11");
    const extDir = mkdtemp("ab-v0711-ext-");
    const installedDir = install(extDir, "0.7.11", SHIM_JS, PKG("0.7.11", "agent-bridge.oldCommand"));
    const r = checkVersions({ repo: root, installedVsixDir: installedDir });
    assert.strictEqual(r.status, "FAIL", `${r.detail} — ${r.fix ?? ""}`);
  });

  it("no installed VSIX keeps today's WARN", () => {
    const root = repo("0.7.11");
    const r = checkVersions({ repo: root });
    assert.strictEqual(r.status, "WARN", `${r.detail} — ${r.fix ?? ""}`);
    assert.match(r.fix, /install-extension/);
  });

  it("an installed folder with no extension.js (fingerprint 'missing') gives FAIL, not OK", () => {
    const root = repo("0.7.11");
    const extDir = mkdtemp("ab-v0711-ext-");
    const folder = install(extDir, "0.7.11");
    fs.rmSync(path.join(folder, "extension.js"));
    // The fingerprint of the installed side contains "missing": it cannot be
    // compared, and must not silently equal another unreadable folder.
    assert.match(shimFingerprint(folder), /missing/);
    const r = checkVersions({ repo: root, installedVsixDir: folder });
    assert.strictEqual(r.status, "FAIL", `${r.detail} — ${r.fix ?? ""}`);
    assert.match(r.detail, /cannot be read/);
  });

  it("findInstalledVsixDir resolves the installed VSIX folder (dir, not version)", () => {
    const extDir = mkdtemp("ab-v0711-ext-");
    const want = install(extDir, "0.7.9");
    install(extDir, "0.7.10"); // a higher version must win
    const found = findInstalledVsixDir(extDir);
    assert.strictEqual(found, path.join(extDir, "martinsharkey.agent-bridge-0.7.10"));
    assert.ok(found !== want);
  });

  // Part 1 lead review (2026-11-11): through runDoctor — the REAL entry point
  // the CLI calls — with a fake extensions dir passed via env (the
  // $VSCODE_EXTENSIONS_DIR route findInstalledVsixDir itself reads), holding
  // an agent-bridge folder with an unchanged shim at an older version.
  // On 1cdb69f this WARNed "no installed VSIX found": runDoctor resolved the
  // installed VSIX's OWN folder and checkVersions then searched INSIDE it.
  it("runDoctor finds and fingerprints an installed VSIX older than the repo (real entry point)", () => {
    const root = repo("0.7.11");
    const ws = mkdtemp("ab-v0711-ws-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
    const extDir = mkdtemp("ab-v0711-ext-");
    install(extDir, "0.7.6"); // installed VSIX older than the repo, shim unchanged
    const report = runDoctor(ws, {
      repo: root,
      workspaceFolders: [ws],
      env: { ...process.env, VSCODE_EXTENSIONS_DIR: extDir },
    });
    const versions = report.checks.find((c) => c.name === "versions")!;
    assert.ok(versions, "runDoctor reports a versions check");
    assert.strictEqual(versions.status, "OK", `${versions.detail} — ${versions.fix ?? ""}`);
    assert.match(versions.detail, /installed VSIX 0\.7\.6/);
    assert.match(versions.detail, /shim unchanged/);
  });
});
