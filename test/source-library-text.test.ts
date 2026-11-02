// Source library, stage 2 Step B (spec tests 16 and 17): the Unicode
// tokenizer (Intl.Segmenter word segmentation plus NFC and folded forms,
// spec §3.5 item 1) and the exact-phrase search `search_text` (spec §3.5
// item 2), driven both directly over the corpus index and end-to-end over
// InMemoryTransport through the registered `search_text` tool.
//
// Why this fails before Step B: corpus.ts's tokenizer was the prior art's
// ASCII regex `text.toLowerCase().match(/[a-z0-9]+/g)`, so an accented word
// such as "Ångström" was indexed as the fragments "ngstr" and "m" — a query
// for "angstrom" or "ÅNGSTRÖM" matched nothing (spec: "A heading such as
// 'naïve-café' is indexed as `na ve caf`, and Chinese or Coptic text yields
// no tokens at all"). And `searchText` did not exist, so no exact-phrase
// search, no chunk-boundary guarantee and no per-hit citation/catalogue
// fields could be tested at all.
//
// Why it passes after: the tokenizer now segments with Intl.Segmenter
// (isWordLike only) and indexes each word in both its NFC form and its
// folded form (NFKD, \p{M} removed, lower-case), so "Ångström",
// "angstrom" and "ÅNGSTRÖM" all produce the folded key "angstrom" and find
// the same chunk; searchText() does a literal, case-insensitive substring
// match per chunk on the NFC form and on the folded form, returns each
// hit's citation and catalogue entry, and never matches across chunk
// boundaries. Test data is invented and generic throughout (spec test 16:
// "no word from any workspace's own sources or canon").
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";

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

/** Start the source-library server over an in-memory transport pair, with a Client on the other side. */
async function startServer(ws: string) {
  const { startSourceLibraryServer } = await import("../server/src/source-library/index.js");
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await startSourceLibraryServer({ workspaceRoot: ws, transport: serverSide, sessionId: "test-session" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientSide);
  return {
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<{
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      }>,
    close: () => client.close(),
  };
}

describe("source library test 16: tokenizer and folding", () => {
  it("segments an invented accented Latin string into whole words (Intl.Segmenter, isWordLike only)", async () => {
    const { segmentWords } = await import("../server/src/source-library/corpus.js");
    assert.deepStrictEqual(segmentWords("naïve-café and Ångström"), ["naïve", "café", "and", "Ångström"]);
  });

  it("segments an invented Han string into the expected words (measured on both gate Node versions)", async () => {
    const { segmentWords } = await import("../server/src/source-library/corpus.js");
    // Spec §3.5 item 1: Node 24.21.0 and Node 20.12.2 both give
    // 天地|玄黃|宇宙|洪荒 for this invented string.
    assert.deepStrictEqual(segmentWords("天地玄黃宇宙洪荒"), ["天地", "玄黃", "宇宙", "洪荒"]);
  });

  it("folds NFKD → drop \\p{M} → lower-case", async () => {
    const { foldWord } = await import("../server/src/source-library/corpus.js");
    assert.strictEqual(foldWord("Ångström"), "angstrom");
    assert.strictEqual(foldWord("Café"), "cafe");
    assert.strictEqual(foldWord("café"), "cafe");
  });

  it('"Ångström", "angstrom" and "ÅNGSTRÖM" each find the same chunk through BM25', async () => {
    const { loadCorpusIndex, searchCorpus } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl16-ang", "# Measurements\n\nThe Ångström unit was named after a physicist.\n");
    const index = loadCorpusIndex(ws);
    for (const q of ["Ångström", "angstrom", "ÅNGSTRÖM"]) {
      const chunks = searchCorpus(index, q, 5);
      assert.strictEqual(chunks.length, 1, `query ${q} found ${chunks.length} chunks`);
      assert.strictEqual(chunks[0].chunkId, "measurements");
    }
  });

  it('a heading "Café" is found by "cafe" through searchText, not BM25', async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl16-cafe", "# Café\n\nA quiet corner table.\n");
    const index = loadCorpusIndex(ws);
    // Spec ambiguity resolved: BM25 indexes only `chunk.text` (so ASCII
    // results are unchanged from the original BM25), so the heading is
    // searched by `searchText`, which matches the heading and the body as
    // separate haystacks; the unaccented query finds the accented heading
    // through the folded pass. The bridge lead may rule otherwise at the gate.
    const hits = searchText(index, "cafe", 5);
    assert.strictEqual(hits.length, 1, `"cafe" found ${hits.length} hits`);
    assert.strictEqual(hits[0].heading, "Café");
  });

  it("a Han-only chunk is found by a two-character word query", async () => {
    const { loadCorpusIndex, searchCorpus } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl16-han", "# 天地\n\n天地玄黃宇宙洪荒。\n");
    const index = loadCorpusIndex(ws);
    const chunks = searchCorpus(index, "宇宙", 5);
    assert.strictEqual(chunks.length, 1, `"宇宙" found ${chunks.length} chunks`);
    assert.match(chunks[0].text, /宇宙洪荒/);
  });

  it("ASCII results are unchanged from the original BM25 on an invented English corpus", async () => {
    const { loadCorpusIndex, searchCorpus, tokenize } = await import("../server/src/source-library/corpus.js");
    // Oracle: the prior art's original tokenizer, quoted inline (prior art
    // corpus.ts:334-336). For invented ASCII text with no apostrophes and no
    // decimals, mixing upper and lower case, the Unicode tokenizer must
    // produce exactly the same token list — one lower-cased token per word.
    // This fails on the Step B diff before the NFC lower-case fix: the NFC
    // form kept the case, so a capitalised word such as "Gulls" produced two
    // tokens ("Gulls" and "gulls") while lower-case words counted once, and
    // the array here differed from the oracle. After the fix, the NFC form is
    // lower-cased, the folded form of a bare ASCII word equals it and is
    // skipped, and each word yields exactly one token.
    const text = "The Harbour lantern flickered twice. Gulls WHEEL at dawn";
    assert.deepStrictEqual(tokenize(text), text.toLowerCase().match(/[a-z0-9]+/g));

    // Three chunks sharing words across them; assert the FULL ranked
    // chunkId order for the two-word query "harbour lantern", not only the
    // top hit. Expected order (BM25 k1=1.5 b=0.75, body-only indexing):
    // "lantern" (both terms, higher lantern tf) > "harbour" (both terms,
    // equal tfs, shorter doc) > "cliffs" (harbour only).
    const ws = seededWs(
      "sl16-ascii",
      "# Harbour\n\nThe harbour lantern flickered twice tonight.\n\n# Cliffs\n\nGulls wheel above the white cliffs at dawn, and the harbour bell rings.\n\n# Lantern\n\nThe old lantern keeper spoke of the harbour lantern.\n"
    );
    const index = loadCorpusIndex(ws);
    const chunks = searchCorpus(index, "harbour lantern", 5);
    assert.deepStrictEqual(
      chunks.map((c) => c.chunkId),
      ["lantern", "harbour", "cliffs"],
      `ranked order was ${JSON.stringify(chunks.map((c) => c.chunkId))}`
    );
    // A word in no chunk matches nothing.
    const none = searchCorpus(index, "zeppelin", 5);
    assert.strictEqual(none.length, 0);
  });
});

describe("source library test 17: exact-phrase search", () => {
  it("finds an exact phrase with diacritics and punctuation, case-insensitively", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl17-exact", "# Notes\n\nThe naïve cartographer drew «coastlines» — badly!\n");
    const index = loadCorpusIndex(ws);
    // Case-insensitive exact hit with diacritics and punctuation.
    const hits = searchText(index, "drew «coastlines»", 5);
    assert.strictEqual(hits.length, 1, `found ${hits.length} hits`);
    assert.strictEqual(hits[0].sourceId, "src-1");
    assert.match(hits[0].excerpt, /naïve cartographer/);
  });

  it("a folded hit: an accented phrase is found by its unaccented form and vice versa", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl17-fold", "# Notes\n\nThe café terrace overlooks the fjord.\n");
    const index = loadCorpusIndex(ws);
    const unaccented = searchText(index, "cafe terrace", 5);
    assert.strictEqual(unaccented.length, 1, `"cafe terrace" found ${unaccented.length} hits`);
    // And the accented query against the plain text.
    const ws2 = seededWs("sl17-fold2", "# Notes\n\nThe cafe terrace overlooks the fjord.\n");
    const index2 = loadCorpusIndex(ws2);
    const accented = searchText(index2, "café terrace", 5);
    assert.strictEqual(accented.length, 1, `"café terrace" found ${accented.length} hits`);
  });

  it("never matches across a chunk boundary", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    // Two chunks: "## Part One" ends with "silver", "## Part Two" starts
    // with "moonlight". The phrase "silver moonlight" spans the boundary
    // and must NOT match; each word alone does.
    const ws = seededWs(
      "sl17-bound",
      "# Part One\n\nA silver\n\n# Part Two\n\nmoonlight on the water.\n"
    );
    const index = loadCorpusIndex(ws);
    const across = searchText(index, "silver moonlight", 5);
    assert.strictEqual(across.length, 0, `matched across a chunk boundary: ${JSON.stringify(across.map((h) => h.chunkId))}`);
    const within1 = searchText(index, "A silver", 5);
    assert.strictEqual(within1.length, 1);
    assert.strictEqual(within1[0].chunkId, "part-one");
    const within2 = searchText(index, "moonlight on the water", 5);
    assert.strictEqual(within2.length, 1);
    assert.strictEqual(within2[0].chunkId, "part-two");
  });

  it("each hit returns the citation string and the catalogue entry (licence, attribution)", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl17-cite", "# Notes\n\nA distinctive passage of invented prose.\n");
    const index = loadCorpusIndex(ws);
    const hits = searchText(index, "distinctive passage", 5);
    assert.strictEqual(hits.length, 1);
    const hit = hits[0];
    assert.strictEqual(hit.sourceId, "src-1");
    assert.strictEqual(hit.chunkId, "notes");
    assert.strictEqual(hit.heading, "Notes");
    assert.strictEqual(hit.licence, "CC0-1.0");
    assert.strictEqual(hit.attribution, "Public domain");
    // Citation string [S:<source>#<chunk>@<8 hex>], hash prefix of the chunk.
    assert.match(hit.citation, /^\[S:src-1#notes@[0-9a-f]{8}\]$/);
    const chunk = index.sources["src-1"].chunks["notes"];
    assert.ok(hit.citation.includes(chunk.sha256.slice(0, 8)), "citation does not carry the chunk's hash prefix");
    assert.strictEqual(hit.sha256, chunk.sha256);
  });

  it("the search_text tool works end-to-end over InMemoryTransport and writes a retrieval ledger entry with no query text in the summary", { timeout: 30000 }, async () => {
    const ws = seededWs("sl17-tool", "# Notes\n\nThe naïve cartographer drew «coastlines» — badly!\n");
    const s = await startServer(ws);
    try {
      const r = await s.call("search_text", { phrase: "drew «coastlines»", limit: 5 });
      assert.ok(!r.isError, `search_text failed: ${r.content[0]?.text}`);
      const parsed = JSON.parse(r.content[0].text) as {
        hits: Array<{ citation: string; licence: string; attribution: string; excerpt: string }>;
      };
      assert.strictEqual(parsed.hits.length, 1);
      assert.match(parsed.hits[0].citation, /^\[S:src-1#notes@[0-9a-f]{8}\]$/);
      assert.strictEqual(parsed.hits[0].licence, "CC0-1.0");
      assert.strictEqual(parsed.hits[0].attribution, "Public domain");
      assert.match(parsed.hits[0].excerpt, /naïve cartographer/);
      // A folded hit through the tool as well.
      const f = await s.call("search_text", { phrase: "naive cartographer" });
      assert.ok(!f.isError, `search_text folded query failed: ${f.content[0]?.text}`);
      const folded = JSON.parse(f.content[0].text) as { hits: unknown[] };
      assert.strictEqual(folded.hits.length, 1);
      // The ledger entry: event retrieval, summary without the phrase.
      const { readLedger } = await import("../server/src/source-library/ledger.js");
      const entries = readLedger(ws);
      assert.ok(entries.length >= 2, "expected ledger entries from the two search_text calls");
      for (const e of entries) {
        assert.strictEqual(e.event, "retrieval");
        assert.ok(!e.summary.includes("coastlines"), `summary leaks query text: ${e.summary}`);
        assert.ok(!e.summary.includes("cartographer"), `summary leaks query text: ${e.summary}`);
        assert.match(e.summary, /search_text → \d+ hit\(s\)/);
      }
    } finally {
      await s.close();
    }
  });

  it("the search_text tool reports isError on a load failure, never a thrown error", { timeout: 30000 }, async () => {
    const ws = scratch("sl17-err");
    const dir = path.join(ws, "corpus");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, "doc.md")); // a directory, not a file
    fs.writeFileSync(
      path.join(dir, "sources.json"),
      JSON.stringify({ sources: [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md" }] })
    );
    fs.writeFileSync(
      path.join(ws, ".workspace-profile.json"),
      JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] })
    );
    const s = await startServer(ws);
    try {
      const r = await s.call("search_text", { phrase: "anything" });
      assert.strictEqual(r.isError, true, "search_text did not report isError on a load failure");
      assert.match(r.content[0].text, /search_text error/);
    } finally {
      await s.close();
    }
  });
});
