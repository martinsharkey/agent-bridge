// Issue #183: source-library `search_text` misses phrases when the source
// text has repeated whitespace or a line break where the phrase has a single
// space.
//
// Why this fails before the fix: `searchText` in
// server/src/source-library/corpus.ts does a literal substring match
// (`haystackNfc.includes(needleNfc)`), so a query "quiet harbour" does not
// match a chunk whose text reads "quiet  harbour" (two spaces) or
// "quiet\nharbour" (words split across a wrapped line). Real-world source
// documents — Project Gutenberg texts, wrapped plain text, markdown with
// hard line breaks — routinely wrap lines mid-sentence, so exact-phrase
// search silently misses them.
//
// Why it passes after: both the haystack and the needle are whitespace-
// normalised before the substring test (every run of whitespace — spaces,
// tabs, newlines — treated as one space), alongside the existing NFC and
// folded passes. The stored chunk text and excerpt are unchanged; only the
// match is normalised. Test data is invented and generic.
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

/** A workspace with one corpus root holding one source document. */
function seededWs(prefix: string, docText: string): string {
  const ws = scratch(prefix);
  const dir = path.join(ws, "corpus");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.md"), docText);
  fs.writeFileSync(
    path.join(dir, "sources.json"),
    JSON.stringify({ sources: [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] })
  );
  fs.writeFileSync(
    path.join(ws, ".workspace-profile.json"),
    JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] })
  );
  return ws;
}

describe("issue 183: search_text over repeated whitespace and line breaks", () => {
  it("finds a phrase whose words are separated by repeated spaces", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-sp", "# Notes\n\nThe quiet   harbour bell rang.\n");
    const index = loadCorpusIndex(ws);
    const hits = searchText(index, "quiet harbour", 5);
    assert.strictEqual(hits.length, 1, `"quiet harbour" found ${hits.length} hits`);
    assert.strictEqual(hits[0].chunkId, "notes");
  });

  it("finds a phrase whose words are split across a wrapped line (newline)", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-nl", "# Notes\n\nThe quiet\nharbour bell rang.\n");
    const index = loadCorpusIndex(ws);
    const hits = searchText(index, "quiet harbour", 5);
    assert.strictEqual(hits.length, 1, `"quiet harbour" across a line break found ${hits.length} hits`);
  });

  it("finds a phrase across a wrapped line with an indented continuation (spaces then newline)", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-indent", "# Notes\n\nThe quiet \n  harbour bell rang.\n");
    const index = loadCorpusIndex(ws);
    const hits = searchText(index, "quiet harbour", 5);
    assert.strictEqual(hits.length, 1, `found ${hits.length} hits`);
  });

  it("finds a phrase whose query itself carries a newline or repeated spaces (query-side normalisation)", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-q", "# Notes\n\nThe quiet harbour bell rang.\n");
    const index = loadCorpusIndex(ws);
    const nl = searchText(index, "quiet\nharbour", 5);
    assert.strictEqual(nl.length, 1, `query with a newline found ${nl.length} hits`);
    const sp = searchText(index, "quiet    harbour", 5);
    assert.strictEqual(sp.length, 1, `query with repeated spaces found ${sp.length} hits`);
  });

  it("still never matches across a chunk boundary (whitespace normalisation stays per-chunk)", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-bound", "# Part One\n\nA silver\n\n# Part Two\n\nmoonlight on the water.\n");
    const index = loadCorpusIndex(ws);
    const across = searchText(index, "silver moonlight", 5);
    assert.strictEqual(across.length, 0, `matched across a chunk boundary: ${JSON.stringify(across.map((h) => h.chunkId))}`);
  });

  it("the hit's excerpt is the stored chunk text, unnormalised", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-excerpt", "# Notes\n\nThe quiet\nharbour bell rang.\n");
    const index = loadCorpusIndex(ws);
    const hits = searchText(index, "quiet harbour", 5);
    assert.strictEqual(hits.length, 1);
    // The excerpt echoes the chunk's stored text exactly — the newline stays.
    assert.strictEqual(hits[0].excerpt, index.sources["src-1"].chunks["notes"].text);
    assert.match(hits[0].excerpt, /quiet\nharbour/);
  });

  it("folding still works together with whitespace normalisation", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-fold", "# Notes\n\nThe naïve\ncartographer drew «coastlines».\n");
    const index = loadCorpusIndex(ws);
    const hits = searchText(index, "naive cartographer", 5);
    assert.strictEqual(hits.length, 1, `folded + line break found ${hits.length} hits`);
  });

  it("still does not match when the words appear in the wrong order or apart", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("i183-neg", "# Notes\n\nThe harbour was quiet, then the bell rang.\n");
    const index = loadCorpusIndex(ws);
    const reversed = searchText(index, "quiet harbour", 5);
    assert.strictEqual(reversed.length, 0, `matched reversed order: ${reversed.length} hits`);
    const apart = searchText(index, "quiet then the distant", 5);
    assert.strictEqual(apart.length, 0, `matched non-adjacent words: ${apart.length} hits`);
  });
});
