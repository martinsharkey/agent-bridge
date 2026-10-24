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
const { Updater, compareVersions, latestReleaseTag, parseVersion } = require(path.join(root, "extension", "updater.js"));

describe("updater version logic", () => {
  it("parses and compares semver tags", () => {
    assert.deepStrictEqual(parseVersion("v1.2.3"), [1, 2, 3]);
    assert.strictEqual(parseVersion("v1.2"), null);
    assert.ok(compareVersions("v0.10.0", "0.9.9") > 0);
    assert.strictEqual(compareVersions("v1.0.0", "1.0.0"), 0);
  });
  it("picks the highest release tag and ignores non-release tags", () => {
    assert.strictEqual(latestReleaseTag(["v0.2.0", "v0.10.1", "v0.9.0", "latest", "v1.0.0-rc1"]), "v0.10.1");
    assert.strictEqual(latestReleaseTag(["foo"]), null);
  });
});

// A real git origin with release tags; "home" is a clone of it.
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
function release(work: string, version: string, extra: Record<string, string> = {}) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(work, f), c);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-upd-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.1.0");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "v0.1.0", origin, home);
  const events: string[] = [];
  const mk = (build: Array<[string, string[]]>) =>
    new Updater({
      home,
      build,
      log: () => {},
      isIdle: () => true,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`reload ${v}`); },
      announce: (v: string, from: string) => { events.push(`announce ${from}->${v}`); },
    });
  return { base, work, home, events, mk };
}
const ok: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];
const failing: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(1)"]]];

describe("updater against a real git origin", () => {
  it("reports up-to-date when no newer tag exists", async () => {
    const f = fixture();
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "up-to-date");
    assert.deepStrictEqual(f.events, []);
  });

  it("stages, swaps in a newer tag, reinstalls the VSIX, announces and prompts reload", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home + "-previous", "package.json"), "utf8")).version, "0.1.0");
    assert.deepStrictEqual(f.events, ["install vsix 0.2.0", "announce 0.1.0->v0.2.0", "reload v0.2.0"]);
  });

  it("ignores untagged commits on main", async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.work, "wip.txt"), "unreleased");
    git(f.work, "add", "-A"); git(f.work, "commit", "-qm", "wip"); git(f.work, "push", "-q", "origin", "HEAD:main");
    assert.strictEqual((await f.mk(ok).check()).status, "up-to-date");
  });

  it("keeps the current version when the staged build or tests fail", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const r = await f.mk(failing).check();
    assert.strictEqual(r.status, "staging-failed");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
    assert.ok(!fs.existsSync(f.home + "-staging"));
    assert.deepStrictEqual(f.events, []);
  });

  it("refuses a tag whose package.json version does not match", async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.2.0" }));
    git(f.work, "add", "-A"); git(f.work, "commit", "-qm", "x"); git(f.work, "tag", "v0.3.0"); git(f.work, "push", "-q", "--tags", "origin", "HEAD:main");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "error");
    assert.match(r.error, /must match/);
  });

  it("rolls back to the previous version", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const u = f.mk(ok);
    await u.check();
    const r = await u.rollback();
    assert.strictEqual(r.status, "rolled-back");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
  });

  // --- F2: the updater keeps a real clone ---

  it("refuses to update a live clone with uncommitted changes", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "local-edit.txt"), "dirty");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "local-changes");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
    assert.ok(!fs.existsSync(f.home + "-staging"));
    assert.deepStrictEqual(f.events, []);
  });

  it("refuses to update a live clone with local commits not on origin/main", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "local.txt"), "local commit");
    git(f.home, "add", "-A");
    git(f.home, "commit", "-qm", "local work");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "local-changes");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
    assert.deepStrictEqual(f.events, []);
  });

  it("refuses a tag whose commit is not on origin/main", async () => {
    const f = fixture();
    // Orphan commit tagged as a release and pushed as a tag only.
    git(f.work, "checkout", "-q", "--orphan", "orphan");
    fs.rmSync(path.join(f.work, "package.json"), { force: true });
    fs.rmSync(path.join(f.work, "extension"), { recursive: true, force: true });
    fs.writeFileSync(path.join(f.work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.9.0" }));
    fs.mkdirSync(path.join(f.work, "extension"), { recursive: true });
    fs.writeFileSync(path.join(f.work, "extension", "agent-bridge.vsix"), "vsix 0.9.0");
    git(f.work, "add", "-A");
    git(f.work, "commit", "-qm", "orphan release");
    git(f.work, "tag", "v0.9.0");
    git(f.work, "push", "-q", "origin", "v0.9.0");
    git(f.work, "checkout", "-q", "main");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "tag-not-on-main");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
    assert.ok(!fs.existsSync(f.home + "-staging"));
    assert.deepStrictEqual(f.events, []);
  });

  it("after update the live clone is a full clone on branch main tracking origin/main", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(git(f.home, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
    assert.strictEqual(git(f.home, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}").trim(), "origin/main");
    assert.strictEqual(git(f.home, "rev-parse", "--is-shallow-repository").trim(), "false");
    assert.strictEqual(git(f.home, "config", "--get", "remote.origin.fetch").trim(), "+refs/heads/*:refs/remotes/origin/*");
    // A plain fetch (no refspec args) brings all branches.
    git(f.home, "fetch", "--quiet");
    assert.ok(git(f.home, "branch", "-r").includes("origin/main"));
  });

  it("check() repairs a narrow fetch refspec from an older install", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    git(f.home, "config", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(git(f.home, "config", "--get", "remote.origin.fetch").trim(), "+refs/heads/*:refs/remotes/origin/*");
  });
});
