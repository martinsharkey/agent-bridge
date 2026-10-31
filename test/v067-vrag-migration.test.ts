// v0.6.7 Part 5: merge main (registry/, vrag → registry/session-memory) and
// migrate the vrag data. The data-loss defect found in review: old vrag data
// (`vrag/data`, `vrag/.chroma`) was left behind where the new session-memory
// server never looks. The updater now moves it into
// <workspace>/.agent-bridge/session-memory/, never deleting the source until
// the copy is verified (byte counts match), and audits the move.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { Updater } = require(path.join(root, "extension", "updater.js"));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
function release(work: string, version: string) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v067m-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.1.0");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "v0.1.0", origin, home);
  return { base, work, home };
}
const ok: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];

/** Total bytes under dir (files only). */
function byteCount(dir: string): number {
  let n = 0;
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true } as never) as unknown as { isFile(): boolean; isDirectory(): boolean; parentPath: string; name: string }[]) {
    if (e.isFile()) n += fs.statSync(path.join(e.parentPath, e.name)).size;
  }
  return n;
}

function mk(home: string, workspaces: () => string[]) {
  return new Updater({
    home,
    workspaces,
    build: ok,
    log: () => {},
    isIdle: () => true,
    installVsix: async () => {},
    promptReload: async () => {},
    announce: () => {},
  });
}

describe("v0.6.7 vrag data migration", () => {
  it("moves workspace vrag/data and vrag/.chroma into .agent-bridge/session-memory/, verified, audited", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v067ws-"));
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), "{}");
    // Old-layout data in the workspace.
    fs.mkdirSync(path.join(ws, ".agent-bridge", "vrag", "data"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "vrag", "data", "doc1.json"), "hello world");
    fs.mkdirSync(path.join(ws, ".agent-bridge", "vrag", ".chroma"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "vrag", ".chroma", "sqlite3.bin"), "\u0000binary");
    const before = {
      data: fs.readFileSync(path.join(ws, ".agent-bridge", "vrag", "data", "doc1.json")),
      chroma: fs.readFileSync(path.join(ws, ".agent-bridge", "vrag", ".chroma", "sqlite3.bin")),
    };
    const u = mk(f.home, () => [ws]);
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    // The data now answers from the new location.
    const smData = path.join(ws, ".agent-bridge", "session-memory", "data", "doc1.json");
    const smChroma = path.join(ws, ".agent-bridge", "session-memory", ".chroma", "sqlite3.bin");
    assert.ok(fs.existsSync(smData), "vrag/data moved into session-memory/");
    assert.ok(fs.existsSync(smChroma), "vrag/.chroma moved into session-memory/");
    assert.deepStrictEqual(fs.readFileSync(smData), before.data, "data content identical after the move");
    assert.deepStrictEqual(fs.readFileSync(smChroma), before.chroma, "chroma content identical after the move");
    // The source is removed only after the verified copy.
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "vrag")), "old vrag/ removed after the verified move");
    // The move is audited.
    const logFile = path.join(path.dirname(f.home), ".home-update-state-archive.log");
    const log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /vrag data migrated/);
  });

  it("keeps the source when the copy cannot be verified (a file blocks the destination directory)", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v067ws-"));
    fs.mkdirSync(path.join(ws, ".agent-bridge", "vrag", "data"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "vrag", "data", "doc1.json"), "hello world");
    // A plain FILE where the destination directory must go: cpSync cannot
    // perform the copy, so verification can never pass — the source must stay.
    fs.mkdirSync(path.join(ws, ".agent-bridge", "session-memory"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "session-memory", "data"), "a file, not a directory");
    const u = mk(f.home, () => [ws]);
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(ws, ".agent-bridge", "vrag", "data", "doc1.json")), "source kept when the copy is not verified");
  });

  it("moves install-level vrag data into each workspace's session-memory too", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v067ws-"));
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), "{}");
    // Old-layout data at the install root (pre-registry vrag, VRAG-SPEC).
    fs.mkdirSync(path.join(f.home, "vrag", ".chroma"), { recursive: true });
    fs.writeFileSync(path.join(f.home, "vrag", ".chroma", "install.bin"), "install-level data");
    const u = mk(f.home, () => [ws]);
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    const moved = path.join(ws, ".agent-bridge", "session-memory", ".chroma", "install.bin");
    assert.ok(fs.existsSync(moved), "install-level vrag data reached the workspace's session-memory/");
    assert.strictEqual(fs.readFileSync(moved, "utf8"), "install-level data");
    assert.ok(!fs.existsSync(path.join(f.home, "vrag")), "install-level vrag/ removed after the verified move");
  });

  it("no vrag data anywhere: nothing happens, no audit line", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v067ws-"));
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), "{}");
    const u = mk(f.home, () => [ws]);
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    const logFile = path.join(path.dirname(f.home), ".home-update-state-archive.log");
    assert.ok(!fs.existsSync(logFile) || !fs.readFileSync(logFile, "utf8").includes("vrag data migrated"), "no migration audit without vrag data");
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "session-memory")), "no session-memory dir created from nothing");
  });
});

describe("v0.6.7 registry session-memory self-test wiring", () => {
  it("is wired into npm test: runs, or FAILs with a NOT RUN line when the interpreter lacks the dependencies (#96)", async () => {
    // Run the same command `npm test` runs (test/v067-registry-selftest.test.ts
    // invokes it); here we assert the wiring exists and behaves. #96 (owner
    // ruling, 2026-10-31): a missing prerequisite FAILs with a NOT RUN line
    // naming what is missing; skip is only for another OS, named in the reason.
    const t = path.join(root, "test", "v067-registry-selftest.test.ts");
    assert.ok(fs.existsSync(t), "test/v067-registry-selftest.test.ts exists and is picked up by scripts/run-tests.mjs");
    const src = fs.readFileSync(t, "utf8");
    assert.match(src, /python3/, "it runs the Python self-test");
    assert.match(src, /NOT RUN/, "it FAILs with a NOT RUN line when the interpreter cannot run it");
    assert.doesNotMatch(src, /t\.skip/, "no skip: a missing prerequisite is a FAIL (#96)");
  });
});
