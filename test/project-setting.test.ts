// The `project` policy key: a workspace names the one repository it works on
// (docs/superpowers/specs/2026-12-23-mesh-project-queue-design.md section 1).
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { validatePolicy } from "../server/src/policy.js";
import { containsPath, projectCheck, projectCheckout } from "../server/src/mailbox.js";
import { checkProject } from "../server/src/doctor.js";
import { mkdtemp } from "./helpers/temp-dir.js";

const REPO = "https://example.test/o/r.git";

function clone(dir: string, origin: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
}

function writePolicy(ws: string, policy: object): void {
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
}

/** A workspace whose project is REPO, cloned at `r` with the given origin. */
function mkProject(origin: string): string {
  const ws = mkdtemp("ab-project-");
  clone(path.join(ws, "r"), origin);
  writePolicy(ws, { project: { repo: REPO, path: "r" } });
  return ws;
}

function reason(r: ReturnType<typeof projectCheck>): string {
  return r.ok ? "" : r.reason;
}

describe("project policy key", () => {
  it("accepts project {repo, path} and rejects anything else", () => {
    const p = validatePolicy({ project: { repo: "https://example.test/o/r.git", path: "r" } });
    assert.deepStrictEqual(p.project, { repo: "https://example.test/o/r.git", path: "r" });
    assert.strictEqual(validatePolicy({ project: { repo: "x", path: "." } }).project?.path, ".");
    assert.throws(() => validatePolicy({ project: { path: "r" } }), /project\.repo/);
    assert.throws(() => validatePolicy({ project: { repo: "x" } }), /project\.path/);
    for (const bad of ["..", "../r", "a/../../r", path.resolve("r")]) {
      assert.throws(() => validatePolicy({ project: { repo: "x", path: bad } }), /project\.path/, bad);
    }
    assert.throws(() => validatePolicy({ project: { repo: "x", path: "r", branch: "y" } }), /project\.branch/);
    assert.throws(() => validatePolicy({ project: "r" }), /project must be an object/);
  });
});

describe("the workspace's project repository", () => {
  it("accepts the project's repository and reports the clone's real path", () => {
    const ws = mkProject(REPO);
    const real = fs.realpathSync(path.join(ws, "r"));
    assert.strictEqual(projectCheckout(ws), real);
    assert.deepStrictEqual(projectCheck(ws, REPO), { ok: true, path: real });
  });

  it("refuses another repository, another spelling, and a clone whose origin differs", () => {
    const ws = mkProject(REPO);
    const other = reason(projectCheck(ws, "https://example.test/o/other.git"));
    assert.match(other, /o\/other\.git/);
    assert.match(other, /o\/r\.git/);
    assert.strictEqual(projectCheck(ws, "https://example.test/o/r").ok, false);
    assert.match(reason(projectCheck(mkProject("git@example.test:o/r.git"), REPO)), /origin/);
  });

  it("refuses when the clone is missing, is not a repository, or there is no project", () => {
    const missing = mkdtemp("ab-project-");
    writePolicy(missing, { project: { repo: REPO, path: "r" } });
    assert.strictEqual(projectCheckout(missing), null);
    assert.strictEqual(projectCheck(missing, REPO).ok, false);
    fs.mkdirSync(path.join(missing, "r"));
    assert.strictEqual(projectCheck(missing, REPO).ok, false);
    const none = mkdtemp("ab-project-");
    writePolicy(none, {});
    assert.match(reason(projectCheck(none, REPO)), /no project/);
  });

  it("refuses a project path that links outside the workspace", () => {
    const outside = path.join(mkdtemp("ab-outside-"), "r");
    clone(outside, REPO);
    const ws = mkdtemp("ab-project-");
    writePolicy(ws, { project: { repo: REPO, path: "r" } });
    fs.symlinkSync(outside, path.join(ws, "r"), "junction");
    assert.strictEqual(projectCheckout(ws), null);
    assert.strictEqual(projectCheck(ws, REPO).ok, false);
  });
});

describe("doctor: the project row", () => {
  it("is OK with no project or a matching clone, FAIL otherwise", () => {
    const plain = mkdtemp("ab-project-");
    assert.strictEqual(checkProject(plain).status, "OK");
    assert.strictEqual(checkProject(mkProject(REPO)).status, "OK");
    const bad = checkProject(mkProject("https://example.test/o/other.git"));
    assert.strictEqual(bad.name, "project");
    assert.strictEqual(bad.status, "FAIL");
    assert.match(bad.detail, /other\.git/);
  });
});

describe("naming a path", () => {
  it("does not take a sibling whose name starts with the folder's name", () => {
    const folder = path.join(mkdtemp("ab-project-"), "r");
    fs.mkdirSync(folder);
    for (const t of [`${folder}-notes${path.sep}x.md`, `git -C ${folder}-tools commit`, `${folder}_old`, `${folder}2`, `${folder}.bak`]) {
      assert.strictEqual(containsPath(`see ${t} first`, folder), false, t);
    }
    for (const t of [folder, `${folder}${path.sep}x.md`, `${folder}/`, `"${folder}"`, `(${folder})`, `${folder}.`, `${folder}, then`, `cd ${folder}&& git reset`, `cd ${folder}; git reset`]) {
      assert.strictEqual(containsPath(`work in ${t}`, folder), true, t);
    }
  });
});
