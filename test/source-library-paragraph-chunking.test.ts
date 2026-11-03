// Source library, v0.7.9 (TASK-1.3.15): paragraph chunking for heading-less
// sources. `chunkMarkdown` drops every line before the first heading, so a
// plain-text source with no markdown headings indexed as 0 chunks (55 of the
// 61 .txt sources in the creative-writing corpus). A per-source
// `"chunking": "paragraphs"` field in sources.json switches the source to
// paragraph mode: split on blank lines into windows of whole paragraphs, up
// to PARAGRAPH_CHUNK_CHAR_CAP characters; every line lands in exactly one
// chunk; chunk ids are `l<startLine>` (1-based), stable across loads; each
// chunk carries its own sha256 so citations validate through the existing
// validator. An unknown chunking value warns and skips the source, never
// crashing the load. Markdown mode (the default) is unchanged.
//
// Why these fail before v0.7.9: the paragraph chunker and the `chunking`
// field do not exist, so a heading-less source indexes 0 chunks (the
// 1,000-line searches find nothing and the id-stability comparison compares
// empty sets), a citation into a paragraph chunk cannot be built at all, and
// an unknown chunking value is silently ignored instead of warned.
//
// Why they pass after: `chunkParagraphs` windows whole paragraphs under
// PARAGRAPH_CHUNK_CHAR_CAP, the loader dispatches on the validated
// `chunking` field, and an unknown value warns and skips the source.
//
// Test data is invented and generic throughout (no word from any workspace's
// own sources or canon).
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

interface SeedSource {
  id?: string;
  chunking?: string;
  text?: string;
}

/** A workspace with one corpus root whose sources.json holds the given sources. */
function seededWs(prefix: string, sources: SeedSource[]): string {
  const ws = scratch(prefix);
  const dir = path.join(ws, "corpus");
  fs.mkdirSync(dir, { recursive: true });
  const entries = sources.map((s, i) => {
    const id = s.id ?? `src-${i + 1}`;
    const file = `${id}.txt`;
    fs.writeFileSync(path.join(dir, file), s.text ?? "Placeholder text.\n");
    const entry: Record<string, unknown> = { id, title: `Source ${id}`, licence: "CC0-1.0", attribution: "Public domain", path: file };
    if (s.chunking !== undefined) entry.chunking = s.chunking;
    return entry;
  });
  fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: entries }));
  fs.writeFileSync(
    path.join(ws, ".workspace-profile.json"),
    JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] })
  );
  return ws;
}

/** A 1,000-line heading-less document: paragraphs of filler, with a unique phrase on the last line. */
function thousandLineDoc(): string {
  const lines: string[] = [];
  while (lines.length < 999) {
    lines.push("Filler line about quays and tide-marks for the invented corpus test.");
    if (lines.length % 6 === 0) lines.push(""); // blank line every few lines
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  while (lines.length < 999) lines.push("Filler line about quays and tide-marks for the invented corpus test.");
  lines.push("The last line hides a zephyr-tail beacon phrase.");
  return lines.join("\n") + "\n";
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

describe("source library v0.7.9: paragraph chunking", () => {
  it("finds a phrase on the last line of a 1,000-line heading-less file through query_corpus and search_text", async () => {
    const { loadCorpusIndex, searchCorpus, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("slp-find", [{ id: "plain-1", chunking: "paragraphs", text: thousandLineDoc() }]);
    const index = loadCorpusIndex(ws);
    assert.ok(index.sources["plain-1"], "source not indexed");
    const chunkIds = Object.keys(index.sources["plain-1"].chunks);
    assert.ok(chunkIds.length > 0, "paragraph mode indexed 0 chunks (the pre-0.7.9 defect)");

    // query_corpus (BM25) finds the unique phrase on the last line.
    const byQuery = searchCorpus(index, "zephyr-tail beacon", 10);
    assert.ok(
      byQuery.some((c) => c.sourceId === "plain-1" && c.text.includes("zephyr-tail beacon")),
      `query_corpus did not find the last-line phrase (got ${byQuery.map((c) => c.chunkId).join(", ")})`
    );

    // search_text (exact phrase) finds it too.
    const byPhrase = searchText(index, "zephyr-tail beacon", 10);
    assert.ok(
      byPhrase.some((h) => h.sourceId === "plain-1"),
      `search_text did not find the last-line phrase (got ${byPhrase.map((h) => h.chunkId).join(", ")})`
    );

    // End-to-end over MCP: both tools return the hit through the server.
    const server = await startServer(ws);
    try {
      const q = await server.call("query_corpus", { query: "zephyr-tail beacon", limit: 10 });
      assert.ok(!q.isError, `query_corpus errored: ${q.content[0].text}`);
      const qBody = JSON.parse(q.content[0].text) as { chunks: Array<{ sourceId: string; excerpt: string }> };
      assert.ok(
        qBody.chunks.some((c) => c.sourceId === "plain-1" && c.excerpt.includes("zephyr-tail beacon")),
        "query_corpus over MCP did not find the last-line phrase"
      );
      const t = await server.call("search_text", { phrase: "zephyr-tail beacon", limit: 10 });
      assert.ok(!t.isError, `search_text errored: ${t.content[0].text}`);
      const tBody = JSON.parse(t.content[0].text) as { hits: Array<{ sourceId: string }> };
      assert.ok(
        tBody.hits.some((h) => h.sourceId === "plain-1"),
        "search_text over MCP did not find the last-line phrase"
      );
    } finally {
      await server.close();
    }
  });

  it("every line of the file lands in exactly one chunk, and windows hold whole paragraphs under the cap", async () => {
    const { loadCorpusIndex, PARAGRAPH_CHUNK_CHAR_CAP } = await import("../server/src/source-library/corpus.js");
    const doc = thousandLineDoc();
    const ws = seededWs("slp-cover", [{ id: "plain-1", chunking: "paragraphs", text: doc }]);
    const index = loadCorpusIndex(ws);
    const chunks = Object.values(index.sources["plain-1"].chunks);

    // Reassemble: the chunk texts, joined with the same blank-line separator,
    // are exactly the normalised document (no line dropped, none duplicated).
    const reassembled = chunks.map((c) => c.text).join("\n\n");
    const expected = doc.replace(/\r\n?/g, "\n").trim();
    assert.strictEqual(reassembled, expected, "chunk texts do not reassemble the whole file");

    // Each window respects the cap unless a single paragraph exceeds it.
    for (const c of chunks) {
      const paragraphs = c.text.split("\n\n");
      if (paragraphs.length > 1) {
        assert.ok(
          c.text.length <= PARAGRAPH_CHUNK_CHAR_CAP,
          `window ${c.chunkId} is ${c.text.length} chars over multi paragraphs (cap ${PARAGRAPH_CHUNK_CHAR_CAP})`
        );
      }
    }
  });

  it("leading blank lines keep their line numbers: a file starting with two blank lines gives a first id of l3", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("slp-lead", [
      {
        id: "plain-1",
        chunking: "paragraphs",
        text: "\n\nFirst paragraph after two leading blank lines.\n\nSecond paragraph about buoys.\n",
      },
    ]);
    const index = loadCorpusIndex(ws);
    const ids = Object.keys(index.sources["plain-1"].chunks).sort();
    assert.strictEqual(ids[0], "l3", `first chunk id is ${ids[0]}, not l3 (leading blanks shifted the line numbers)`);
    assert.match(index.sources["plain-1"].chunks["l3"].text, /First paragraph/);
  });

  it("a file starting with two blank lines and 'alpha' has first chunk id l3, and line 3 of the file is alpha", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("slp-alpha", [
      { id: "plain-1", chunking: "paragraphs", text: "\n\nalpha\n" },
    ]);
    const index = loadCorpusIndex(ws);
    const ids = Object.keys(index.sources["plain-1"].chunks).sort();
    assert.strictEqual(ids[0], "l3", `first chunk id is ${ids[0]}, not l3`);
    // sed line 3 of the file must be "alpha": the id l3 points at the real file line.
    const fileLines = fs.readFileSync(path.join(ws, "corpus", "plain-1.txt"), "utf-8").replace(/\r\n?/g, "\n").split("\n");
    assert.strictEqual(fileLines[2], "alpha", `sed line 3 of the file is ${JSON.stringify(fileLines[2])}, not "alpha"`);
  });

  it("chunk ids are the same across two loads, and are l<startLine> form", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("slp-stable", [{ id: "plain-1", chunking: "paragraphs", text: thousandLineDoc() }]);
    const first = loadCorpusIndex(ws);
    const second = loadCorpusIndex(ws);
    const ids1 = Object.keys(first.sources["plain-1"].chunks).sort();
    const ids2 = Object.keys(second.sources["plain-1"].chunks).sort();
    assert.deepStrictEqual(ids1, ids2, "chunk ids differ across loads");
    assert.ok(ids1.length > 0, "no chunks indexed");
    for (const id of ids1) assert.match(id, /^l\d+$/, `chunk id ${id} is not l<startLine> form`);
    // The first chunk starts on line 1 of the document.
    assert.ok(ids1.includes("l1"), `l1 missing from ${ids1.join(", ")}`);
  });

  it("a citation into a paragraph chunk validates, and goes stale after that paragraph is edited", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs("slp-cite", [
      {
        id: "plain-1",
        chunking: "paragraphs",
        text: "First paragraph about moorings.\n\nSecond paragraph with the cited observatory clock.\n\nThird paragraph about ferrymen.\n",
      },
    ]);
    const index = loadCorpusIndex(ws);
    // The three short paragraphs share ONE window, so find the chunk that
    // actually holds the cited phrase instead of hard-coding its id.
    const chunk = Object.values(index.sources["plain-1"].chunks).find((c) => c.text.includes("observatory clock"));
    assert.ok(chunk, `no chunk holds the observatory-clock paragraph (chunks: ${Object.keys(index.sources["plain-1"].chunks).join(", ")})`);
    const citation = `[S:plain-1#${chunk.chunkId}@${chunk.sha256.slice(0, 8)}]`;

    // Fresh citation passes.
    const fresh = validateText(`The clock claim ${citation}.`, index);
    assert.strictEqual(fresh.citations[0].status, "pass", JSON.stringify(fresh, null, 2));
    assert.strictEqual(fresh.ok, true);

    // Edit that paragraph: the citation goes stale (the chunk's sha256 changed).
    fs.writeFileSync(
      path.join(ws, "corpus", "plain-1.txt"),
      "First paragraph about moorings.\n\nSecond paragraph with the CHANGED observatory clock.\n\nThird paragraph about ferrymen.\n"
    );
    const reloaded = loadCorpusIndex(ws);
    const stale = validateText(`The clock claim ${citation}.`, reloaded);
    assert.strictEqual(stale.citations[0].status, "stale_hash", JSON.stringify(stale, null, 2));
    assert.strictEqual(stale.ok, false);
  });

  it("an unknown chunking value warns and skips the source without crashing", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("slp-unknown", [
      { id: "bad-1", chunking: "sentences", text: "Some text that must not be indexed.\n" },
      { id: "good-1", chunking: "paragraphs", text: "A good paragraph about slipways.\n" },
    ]);
    // Must not throw.
    const index = loadCorpusIndex(ws);
    assert.ok(!index.sources["bad-1"], "unknown-chunking source was indexed");
    assert.ok(index.sources["good-1"], "the good source was not indexed");
    const warning = index.warnings.find((w) => w.includes("bad-1") && w.includes("chunking")) ?? "";
    assert.match(warning, /chunking/);
    assert.match(warning, /skipped/);

    // End-to-end over MCP: catalogue warns, and the load never crashes.
    const server = await startServer(ws);
    try {
      const cat = await server.call("catalogue", {});
      assert.ok(!cat.isError, `catalogue errored: ${cat.content[0].text}`);
      const body = JSON.parse(cat.content[0].text) as { sources: Array<{ id: string }>; warnings: string[] };
      assert.ok(!body.sources.some((s) => s.id === "bad-1"), "unknown-chunking source appeared in catalogue");
      assert.ok(body.warnings.some((w) => w.includes("bad-1") && w.includes("chunking")), "no catalogue warning");
    } finally {
      await server.close();
    }
  });

  it("markdown mode stays the default when chunking is absent, and stays identical when explicit", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const doc = "# Heading\n\nBody text about harbours and lanterns.\n";
    const ws = seededWs("slp-default", [
      { id: "absent-1", text: doc },
      { id: "explicit-1", chunking: "markdown", text: doc },
    ]);
    const index = loadCorpusIndex(ws);
    // Both sources index under the markdown chunker: heading-named chunk ids.
    assert.ok(index.sources["absent-1"].chunks["heading"], "absent chunking did not default to markdown");
    assert.ok(index.sources["explicit-1"].chunks["heading"], "explicit markdown chunking not honoured");
    assert.deepStrictEqual(
      index.sources["absent-1"].chunks["heading"].sha256,
      index.sources["explicit-1"].chunks["heading"].sha256,
      "explicit markdown differs from the default"
    );
    assert.deepStrictEqual(index.warnings, [], `unexpected warnings: ${JSON.stringify(index.warnings)}`);
  });
});
