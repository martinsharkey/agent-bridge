// Source library, stage 2 Step A (#79; spec §4 test 18): corpus roots come
// from the workspace profile's `registry` array — the same array the bridge
// CLI reads MCP servers from (cli/agent-bridge.mjs: `profile?.registry`) —
// in the source-library entry, and the loader keeps the prior art's
// path-safety rules on REAL paths: a root that resolves outside the
// workspace (directly, or through a symlinked parent folder) is skipped
// with a warning; a source with an absolute path, a `..` escape or a
// symlink (again including symlinked parent folders) is rejected; the first
// duplicate id wins with a warning. "." is a valid root; the same root
// twice loads once. Ports of the original loader behaviour (prior art
// corpus.ts:235-295).
//
// Why the NEW cases fail before this round's fixes: the port read roots
// from `workspace_tools`, so a profile with the registry-form entry indexed
// nothing (all "loads a root" cases fail). The containment checks were
// string-only, so a root under a symlinked parent pointing outside the
// workspace was indexed (escape test fails: the source IS found), and a
// source under a symlinked folder escaping the corpus root was indexed
// too. "." was rejected as escaping ("root of workspace" case fails), and
// the same root twice produced duplicate-source warnings (dedupe case
// fails). Warnings carried absolute paths (relative-warnings case fails).
//
// Why they pass after: profileCorpusRoots reads profile.registry, checks
// root containment against fs.realpathSync of the workspace and root,
// accepts "." and dedupes roots by real path; loadCorpusRoot checks
// sources.json and every source against the root's real path, and warnings
// name paths relative to the workspace.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** Write a profile whose registry names source-library with the given roots. */
function writeProfile(ws: string, roots: string[]): void {
  fs.writeFileSync(
    path.join(ws, ".workspace-profile.json"),
    JSON.stringify({ registry: [{ id: "source-library", roots }] })
  );
}

/** A minimal corpus root with one source document. */
function writeRoot(parent: string, name: string, docText = "# Heading\n\nBody text about harbours and lanterns.\n"): string {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.md"), docText);
  fs.writeFileSync(
    path.join(dir, "sources.json"),
    JSON.stringify({ sources: [{ id: `${name}-1`, title: `Source ${name}`, licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] })
  );
  return dir;
}

describe("source library test 18: corpus roots and loader rejections", () => {
  it("loads a root named in the profile's registry entry and indexes its sources", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-ok");
    writeRoot(ws, "corpus");
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    assert.ok(index.sources["corpus-1"], "source not indexed");
    assert.ok(index.sources["corpus-1"].chunks["heading"], "heading chunk missing");
    assert.strictEqual(index.sources["corpus-1"].meta.licence, "CC0-1.0");
    assert.deepStrictEqual(index.warnings, []);
    assert.deepStrictEqual(index.integrity ?? [], []);
  });

  it("ignores a workspace_tools entry — the registry entry is the opt-in", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-wstools");
    writeRoot(ws, "corpus");
    // Old wrong key: must NOT configure roots.
    fs.writeFileSync(
      path.join(ws, ".workspace-profile.json"),
      JSON.stringify({ workspace_tools: [{ id: "source-library", roots: ["corpus"] }] })
    );
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["corpus-1"], "workspace_tools entry wrongly configured roots");
    assert.deepStrictEqual(index.warnings, []);
    assert.deepStrictEqual(index.integrity ?? [], []);
  });

  it("accepts a sources.json that is a top-level array too", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-array");
    const dir = writeRoot(ws, "corpus");
    fs.writeFileSync(
      path.join(dir, "sources.json"),
      JSON.stringify([{ id: "arr-1", title: "Array form", licence: "CC0-1.0", attribution: "", path: "doc.md" }])
    );
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    assert.ok(index.sources["arr-1"], "array-form source not indexed");
  });

  it("skips a root that resolves outside the workspace, with a warning", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-escape");
    // A REAL sibling of the workspace, outside it.
    const parent = path.dirname(ws);
    const outside = writeRoot(parent, `${path.basename(ws)}-outside`);
    made.push(outside);
    writeProfile(ws, [path.join("..", path.basename(outside))]);
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources[`${path.basename(outside)}-1`], "escaping root was indexed");
    assert.ok(index.warnings.some((w) => w.includes("escapes the workspace")), `no escape warning: ${JSON.stringify(index.warnings)}`);
  });

  it("skips a root whose parent folder is a symlink pointing outside the workspace", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-rootlink");
    // The review's case: root "link/corpus" where ws/link is a symlink to a
    // folder OUTSIDE the workspace. The root's last segment (corpus) is a
    // real directory, so the lstat check alone misses it — only the real-path
    // comparison catches the escape.
    const outsideParent = path.join(path.dirname(ws), `${path.basename(ws)}-viasky`);
    const outsideDir = writeRoot(outsideParent, "corpus");
    made.push(outsideParent);
    fs.symlinkSync(outsideParent, path.join(ws, "link"));
    writeProfile(ws, [path.join("link", "corpus")]);
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["corpus-1"], "root under a symlinked parent was indexed");
    assert.ok(
      index.warnings.some((w) => w.includes("escapes the workspace")),
      `no escape warning: ${JSON.stringify(index.warnings)}`
    );
  });

  it("skips an absolute root and a directly symlinked root, with warnings", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-abs");
    const real = writeRoot(ws, "real");
    fs.symlinkSync(real, path.join(ws, "link"));
    writeProfile(ws, [real, "link"]); // absolute + symlink, both skipped
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["real-1"], "an invalid root was indexed");
    const warnings = index.warnings.join("\n");
    assert.match(warnings, /absolute/);
    assert.match(warnings, /symlink/);
  });

  it('accepts "." as a root: the workspace itself', async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-dot");
    // A corpus root of "." reads <ws>/sources.json — so the manifest and
    // document sit at the top of the workspace itself.
    fs.writeFileSync(path.join(ws, "doc.md"), "# Heading\n\nBody text about harbours and lanterns.\n");
    fs.writeFileSync(
      path.join(ws, "sources.json"),
      JSON.stringify({ sources: [{ id: "ws-1", title: "Workspace itself", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] })
    );
    writeProfile(ws, ["."]);
    const index = loadCorpusIndex(ws);
    assert.ok(index.sources["ws-1"], "the workspace root was wrongly rejected as escaping");
    assert.deepStrictEqual(index.warnings, []);
  });

  it("loads the same root listed twice exactly once", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-twice");
    writeRoot(ws, "corpus");
    writeProfile(ws, ["corpus", "corpus", "./corpus/"]);
    const index = loadCorpusIndex(ws);
    assert.ok(index.sources["corpus-1"], "source not indexed");
    // A second pass over the same root would warn about a duplicate id.
    assert.deepStrictEqual(index.warnings, [], `duplicate warnings for one root: ${JSON.stringify(index.warnings)}`);
  });

  it("rejects a source with an absolute path", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-srcabs");
    const dir = writeRoot(ws, "corpus");
    const sources = JSON.parse(fs.readFileSync(path.join(dir, "sources.json"), "utf8"));
    sources.sources[0].path = path.join(dir, "doc.md");
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify(sources));
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["corpus-1"], "absolute-path source was indexed");
    assert.match(index.warnings.join("\n"), /absolute path/);
  });

  it("rejects a source whose path escapes the corpus root with ..", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-srcesc");
    const dir = writeRoot(ws, "corpus");
    fs.writeFileSync(path.join(ws, "outside-doc.md"), "# Outside\n\nOutside body.\n");
    const sources = JSON.parse(fs.readFileSync(path.join(dir, "sources.json"), "utf8"));
    sources.sources[0].path = "../outside-doc.md";
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify(sources));
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["corpus-1"], "escaping source was indexed");
    assert.match(index.warnings.join("\n"), /escapes the corpus directory/);
  });

  it("rejects a source whose file is a symlink", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-srclink");
    const dir = writeRoot(ws, "corpus");
    fs.writeFileSync(path.join(ws, "target.md"), "# Target\n\nTarget body.\n");
    fs.rmSync(path.join(dir, "doc.md"));
    fs.symlinkSync(path.join(ws, "target.md"), path.join(dir, "doc.md"));
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["corpus-1"], "symlinked source was indexed");
    assert.match(index.warnings.join("\n"), /symlink/);
  });

  it("rejects a source under a symlinked folder pointing outside the corpus root", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-sublink");
    const dir = writeRoot(ws, "corpus");
    // A real document outside the corpus root, reached as "sub/doc.md"
    // where corpus/sub is a symlink to an outside folder.
    const outsideDocs = path.join(ws, "outside-docs");
    fs.mkdirSync(outsideDocs, { recursive: true });
    fs.writeFileSync(path.join(outsideDocs, "doc.md"), "# Heading\n\nSmuggled body.\n");
    fs.symlinkSync(outsideDocs, path.join(dir, "sub"));
    const sources = JSON.parse(fs.readFileSync(path.join(dir, "sources.json"), "utf8"));
    sources.sources[0].path = "sub/doc.md";
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify(sources));
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["corpus-1"], "source under a symlinked folder was indexed");
    assert.match(index.warnings.join("\n"), /escapes the corpus directory/);
  });

  it("first duplicate id wins with a warning naming both owners", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-dup");
    const first = writeRoot(ws, "first", "# Heading\n\nFirst body about harbours.\n");
    const second = writeRoot(ws, "second", "# Heading\n\nSecond body about lanterns.\n");
    // Same source id in both roots.
    for (const dir of [first, second]) {
      const sources = JSON.parse(fs.readFileSync(path.join(dir, "sources.json"), "utf8"));
      sources.sources[0].id = "shared-1";
      fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify(sources));
    }
    writeProfile(ws, ["first", "second"]);
    const index = loadCorpusIndex(ws);
    assert.ok(index.sources["shared-1"], "no source indexed");
    assert.match(index.sources["shared-1"].chunks["heading"].text, /First body/, "the second root won; the first must win");
    const warning = index.warnings.find((w) => w.includes("duplicate source id")) ?? "";
    assert.match(warning, /shared-1/);
    assert.match(warning, /already indexed by/);
  });

  it("warnings carry no absolute machine paths", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-nopath");
    const dir = writeRoot(ws, "corpus");
    const sources = JSON.parse(fs.readFileSync(path.join(dir, "sources.json"), "utf8"));
    sources.sources[0].path = "../outside-doc.md";
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify(sources));
    writeProfile(ws, ["corpus"]);
    const index = loadCorpusIndex(ws);
    for (const w of index.warnings) {
      assert.ok(!w.includes(ws), `warning carries the absolute workspace path: ${w}`);
    }
    assert.ok(index.warnings.some((w) => w.includes("corpus root corpus")), "owner should be named relative to the workspace");
  });

  it("no roots and no profile: an empty index with no warnings", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = scratch("sl18-empty");
    const index = loadCorpusIndex(ws);
    assert.deepStrictEqual(index.sources, {});
    assert.deepStrictEqual(index.warnings, []);
  });
});
