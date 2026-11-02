// Source library, stage 2 Step A (#79; spec §4 test 19): citations.
// `validate_handback` passes a fresh citation, reports `stale_hash` after
// the chunk text changes, and `unknown_source` for an id not in the
// catalogue. Ports of the original validator behaviour (prior art
// validator.ts, whole file).
//
// Why this fails before Step A: server/src/source-library/validator.ts does
// not exist, so `validateText` cannot be imported (module not found).
//
// Why it passes after: the port implements the citation parser
// ([S:<source>#<chunk>@<8 hex>]), the four statuses (pass, unknown_source,
// missing_chunk, stale_hash), [UNVERIFIED] counting and uncited-sentence
// detection, unchanged from the prior art.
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

/** Build a workspace with one corpus root holding one source document. */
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

describe("source library test 19: citations and validation", () => {
  it("a fresh citation passes", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("sl19-fresh", "# Heading\n\nThe harbour lantern flickered twice.\n");
    const index = loadCorpusIndex(ws);
    const chunk = index.sources["src-1"].chunks["heading"];
    assert.ok(chunk, "heading chunk missing");
    const text = `The lantern flickered. [S:src-1#heading@${chunk.sha256.slice(0, 8)}]`;
    const result = validateText(text, index);
    assert.strictEqual(result.ok, true, JSON.stringify(result, null, 2));
    assert.strictEqual(result.citations.length, 1);
    assert.strictEqual(result.citations[0].status, "pass");
    assert.strictEqual(result.unverifiedCount, 0);
    assert.deepStrictEqual(result.uncitedSentences, []);
  });

  it("reports stale_hash after the chunk text changes", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("sl19-stale", "# Heading\n\nOriginal passage text.\n");
    const index = loadCorpusIndex(ws);
    const chunk = index.sources["src-1"].chunks["heading"];
    const cited = `[S:src-1#heading@${chunk.sha256.slice(0, 8)}]`;
    // The source file changes after the citation was taken.
    fs.writeFileSync(path.join(ws, "corpus", "doc.md"), "# Heading\n\nChanged passage text.\n");
    const reloaded = loadCorpusIndex(ws);
    const result = validateText(`A claim. ${cited}`, reloaded);
    assert.strictEqual(result.citations[0].status, "stale_hash");
    assert.strictEqual(result.ok, false);
  });

  it("reports unknown_source for an id not in the catalogue", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("sl19-unknown", "# Heading\n\nPassage text.\n");
    const index = loadCorpusIndex(ws);
    const result = validateText("A claim. [S:no-such-source#heading@0123456a]", index);
    assert.strictEqual(result.citations[0].status, "unknown_source");
    assert.strictEqual(result.ok, false);
  });

  it("reports missing_chunk for a known source with an unknown chunk", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("sl19-missing", "# Heading\n\nPassage text.\n");
    const index = loadCorpusIndex(ws);
    const result = validateText("A claim. [S:src-1#no-such-chunk@0123456a]", index);
    assert.strictEqual(result.citations[0].status, "missing_chunk");
  });

  it("counts [UNVERIFIED] markers and flags uncited sentences", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("sl19-unv", "# Heading\n\nPassage text.\n");
    const index = loadCorpusIndex(ws);
    const chunk = index.sources["src-1"].chunks["heading"];
    const text = [
      "A cited claim. [S:src-1#heading@" + chunk.sha256.slice(0, 8) + "]",
      "An uncited claim on purpose.",
      "An admitted gap [UNVERIFIED].",
      "Another admitted gap [UNVERIFIED].",
    ].join("\n");
    const result = validateText(text, index);
    assert.strictEqual(result.unverifiedCount, 2);
    assert.deepStrictEqual(result.uncitedSentences, ["An uncited claim on purpose."]);
    assert.strictEqual(result.ok, false, "uncited sentences must make ok false");
  });

  it("parses only well-formed citations and skips headings, separators and label lines", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { parseCitations, validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("sl19-parse", "# Heading\n\nPassage text.\n");
    const index = loadCorpusIndex(ws);
    const chunk = index.sources["src-1"].chunks["heading"];
    const good = `[S:src-1#heading@${chunk.sha256.slice(0, 8)}]`;
    const parsed = parseCitations(`${good} and [S:x#y@zzzz] and [S:a#b@12345678] but not [S:a#b@1234567]`);
    assert.strictEqual(parsed.length, 2, JSON.stringify(parsed));
    // The label line carries NO citation (the previous fixture's label line
    // contained one, so the label skip was never actually exercised: a
    // failure to skip it would have been masked by the citation check).
    const result = validateText(
      ["# A heading line", "---", "Label: no citation here", "Body with citation " + good].join("\n"),
      index
    );
    assert.deepStrictEqual(result.uncitedSentences, [], JSON.stringify(result.uncitedSentences));
  });
});
