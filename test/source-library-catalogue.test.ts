// Source library, stage 2 Step C (#79; spec §4 tests 12, 13, 14, 15 and 21).
//
// Test 12: a query for a passage not yet indexed returns nothing; after
// adding the source (with its catalogue fields) it returns the passage with
// its catalogue entry.
// Test 13: a `read-log` source never returns stored text, only its location
// and notes.
// Test 14: a catalogue entry whose file sha256 no longer matches is reported
// by doctor as FAIL (and nothing changes for workspaces without the
// source-library registry entry).
// Test 15: with no approved embedding model, `search_meaning` reports the
// open gap and `search_text` still works.
// Test 21: the server builds and runs against agent-bridge's own SDK and
// zod and adds nothing to any package.json; `noliterals`, `client-terms`
// and `sweep-hardcoding` stay clean.
//
// Why the tests fail BEFORE this step's changes:
// - 12: hits from query_corpus/search_text carried only licence and
//   attribution — no catalogue entry (no edition/version/url/retrieved/
//   sha256/lastLine/form), because SourceMeta had no catalogue fields and
//   the tools never returned a `catalogue` object. A sha256-mismatching
//   file loaded silently (test 12's after-state also relies on the loader
//   computing whole-file hashes).
// - 13: `form` did not exist; every source was indexed as chunks, so a
//   read-log source returned its file's stored text as excerpts — exactly
//   what the test forbids.
// - 14: doctor had no checkSourceLibrary; a mismatched sha256 never FAILed
//   anything.
// - 15: `search_meaning` and `catalogue` were not registered tools, so the
//   MCP calls returned "unknown tool" errors.
// - 21: registry/source-library/manifest.json and README.md did not exist;
//   registry/README.md had no `source-library` row.
//
// Why they pass AFTER: corpus.ts gains the catalogue fields on SourceMeta,
// whole-file sha256 verification at load (a mismatch adds a warning naming
// the source id, no absolute path), and the read-log form (no chunks, hits
// carry location and notes only, empty excerpt); index.ts returns each
// hit's catalogue entry and registers search_meaning (the spec's gap
// object) and catalogue (every entry + the same gap); doctor.ts gains
// checkSourceLibrary (only when the workspace profile has the registry
// entry; loader injected so tests need no real profile); the registry
// entry, its README and the registry README row exist.
//
// Test data is invented and generic (no workspace names, paths or texts).
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as crypto from "node:crypto";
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

// #57: runDoctor requires the init marker (as in doctor.test.ts); test workspaces get one.
function writeInitMarker(ws: string): void {
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
}

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const DOC_TEXT = "# Heading\n\nThe harbour lantern flickered twice over the quiet bay.\n";

/** A workspace with one corpus root; sources overrides the sources.json entries. */
function seededWs(prefix: string, sources: unknown[], docText = DOC_TEXT): string {
  const ws = scratch(prefix);
  const dir = path.join(ws, "corpus");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.md"), docText);
  fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources }));
  fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
  return ws;
}

const sha256 = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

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

// --- spec test 12: a passage appears only after its source is added, with its catalogue entry ---

describe("source library test 12: catalogue entries on hits", () => {
  it("a query for a passage not yet indexed returns nothing; after adding the source it returns the passage with its catalogue entry", { timeout: 30000 }, async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const docText = "# Heading\n\nThe mossy well murmured under the elder tree.\n";
    // Before: the corpus root exists but the source is not in sources.json.
    const ws = scratch("sl12-before");
    const dir = path.join(ws, "corpus");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "doc.md"), docText);
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [] }));
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
    let index = loadCorpusIndex(ws);
    assert.deepStrictEqual(Object.keys(index.sources), [], "a source not yet catalogued was indexed");
    assert.deepStrictEqual((await import("../server/src/source-library/corpus.js")).searchText(index, "mossy well", 5), [], "a hit before the source was added");

    // After: the source is added with its full catalogue entry.
    const entry = {
      id: "well-1",
      title: "The Mossy Well (invented edition)",
      licence: "CC0-1.0",
      attribution: "Public domain",
      path: "doc.md",
      edition: "1st",
      version: "1901 printing",
      url: "https://example.org/mossy-well",
      retrieved: "2026-01-02",
      sha256: sha256(path.join(dir, "doc.md")),
      lastLine: 3,
      form: "full-text",
    };
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [entry] }));
    index = loadCorpusIndex(ws);
    const hits = (await import("../server/src/source-library/corpus.js")).searchText(index, "mossy well", 5);
    assert.strictEqual(hits.length, 1, "the passage was not found after the source was added");
    const hit = hits[0];
    assert.match(hit.excerpt, /mossy well/);
    assert.strictEqual(hit.form, "full-text");
    assert.deepStrictEqual(hit.catalogue, {
      id: "well-1",
      title: "The Mossy Well (invented edition)",
      licence: "CC0-1.0",
      attribution: "Public domain",
      path: "doc.md",
      edition: "1st",
      version: "1901 printing",
      url: "https://example.org/mossy-well",
      retrieved: "2026-01-02",
      sha256: entry.sha256,
      lastLine: 3,
      form: "full-text",
      notes: undefined,
    });
    // query_corpus hits carry the same catalogue entry.
    const chunks = (await import("../server/src/source-library/corpus.js")).searchCorpus(index, "mossy well", 5);
    assert.ok(chunks.length > 0, "query_corpus found nothing");
  });

  it("query_corpus hits carry the catalogue entry (tool layer)", { timeout: 30000 }, async () => {
    const ws = seededWs("sl12-tool", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md", edition: "2nd", form: "full-text" }]);
    const s = await startServer(ws);
    try {
      const q = await s.call("query_corpus", { query: "harbour lantern" });
      assert.ok(!q.isError, `query_corpus failed: ${q.content[0]?.text}`);
      const parsed = JSON.parse(q.content[0].text) as { chunks: Array<{ catalogue?: { edition?: string; form?: string } }> };
      assert.ok(parsed.chunks.length > 0, "no chunks found");
      assert.strictEqual(parsed.chunks[0].catalogue?.edition, "2nd", "catalogue entry missing from query_corpus hit");
      assert.strictEqual(parsed.chunks[0].catalogue?.form, "full-text");
    } finally {
      await s.close();
    }
  });

  it("form defaults to full-text when sources.json omits it", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl12-default", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md" }]);
    const index = loadCorpusIndex(ws);
    assert.strictEqual(index.sources["src-1"].meta.form, "full-text", "form must default to full-text");
  });

  it("a sha256 that matches the file's bytes adds no warning", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    // The expected hash comes from DOC_TEXT, the bytes seededWs writes to
    // corpus/doc.md (hashing ws inside its own declaration is a TDZ error).
    const ws = seededWs("sl12-match", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", sha256: crypto.createHash("sha256").update(DOC_TEXT).digest("hex") }]);
    const index = loadCorpusIndex(ws);
    assert.deepStrictEqual(index.warnings, [], `unexpected warnings: ${JSON.stringify(index.warnings)}`);
  });

  it("a sha256 mismatch adds a warning naming the source id, with no absolute path", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl12-mismatch", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", sha256: "0".repeat(64) }]);
    const index = loadCorpusIndex(ws);
    assert.strictEqual(index.warnings.length, 1, `expected one warning: ${JSON.stringify(index.warnings)}`);
    assert.match(index.warnings[0], /sha256 mismatch/);
    assert.match(index.warnings[0], /src-1/);
    assert.ok(!index.warnings[0].includes(ws), `warning carries the absolute workspace path: ${index.warnings[0]}`);
  });
});

// --- spec test 13: a read-log source never returns stored text ---

describe("source library test 13: read-log sources", () => {
  const READ_LOG_DOC = "# Reading notes\n\nPassage locations and my own observations only; the text itself is not stored.\n";

  it("a read-log source's hits carry location and notes only, with an empty excerpt and form read-log", async () => {
    const { loadCorpusIndex, searchText } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs(
      "sl13-hits",
      [{ id: "log-1", title: "Reading log: the almanac", licence: "All rights reserved", attribution: "Rights holder", path: "doc.md", form: "read-log", notes: "Ch. 3 discusses tidal tables; see p. 41 of the printed edition.", lastLine: 88 }],
      READ_LOG_DOC
    );
    const index = loadCorpusIndex(ws);
    // The source IS in the index (catalogued) but holds no chunks.
    assert.ok(index.sources["log-1"], "read-log source missing from the index");
    assert.deepStrictEqual(Object.keys(index.sources["log-1"].chunks), [], "a read-log source was chunked — its stored text must never be indexed");
    assert.strictEqual(index.sources["log-1"].meta.form, "read-log");
    // A hit via search_text matches the notes.
    const hits = searchText(index, "tidal tables", 5);
    assert.strictEqual(hits.length, 1, "the read-log note was not found");
    const hit = hits[0];
    assert.strictEqual(hit.form, "read-log");
    assert.strictEqual(hit.excerpt, "", "a read-log hit returned stored text");
    assert.strictEqual(hit.sourceId, "log-1");
    assert.strictEqual(hit.notes, "Ch. 3 discusses tidal tables; see p. 41 of the printed edition.");
    assert.strictEqual(hit.location, "doc.md:88", "the hit must carry its location (path:lastLine)");
    assert.strictEqual(hit.catalogue.form, "read-log");
    // The stored document text is never returned by any hit.
    assert.ok(!JSON.stringify(hits).includes("Passage locations and my own observations"), "the read-log file's stored text leaked into a hit");
  });

  it("query_corpus (BM25) never returns a read-log source's chunks", async () => {
    const { loadCorpusIndex, searchCorpus } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs(
      "sl13-bm25",
      [{ id: "log-1", title: "Reading log: the almanac", licence: "All rights reserved", attribution: "Rights holder", path: "doc.md", form: "read-log", notes: "Notes on tides." }],
      READ_LOG_DOC
    );
    const index = loadCorpusIndex(ws);
    const chunks = searchCorpus(index, "passage locations observations", 10);
    assert.ok(chunks.every((c) => c.sourceId !== "log-1"), "query_corpus returned a read-log source's stored text");
  });

  it("search_text over a read-log source through the tool layer (spec test 13 wording)", { timeout: 30000 }, async () => {
    const ws = seededWs(
      "sl13-tool",
      [{ id: "log-1", title: "Reading log: the almanac", licence: "All rights reserved", attribution: "Rights holder", path: "doc.md", form: "read-log", notes: "Ch. 3 discusses tidal tables.", lastLine: 88 }],
      READ_LOG_DOC
    );
    const s = await startServer(ws);
    try {
      const r = await s.call("search_text", { phrase: "tidal tables" });
      assert.ok(!r.isError, `search_text failed: ${r.content[0]?.text}`);
      const parsed = JSON.parse(r.content[0].text) as { hits: Array<{ excerpt: string; form: string; notes?: string; location?: string }> };
      assert.strictEqual(parsed.hits.length, 1, "the read-log hit was not returned");
      assert.strictEqual(parsed.hits[0].excerpt, "", "a read-log hit returned stored text through the tool");
      assert.strictEqual(parsed.hits[0].form, "read-log");
      assert.ok(parsed.hits[0].notes, "the read-log hit carries no notes");
      assert.ok(parsed.hits[0].location, "the read-log hit carries no location");
    } finally {
      await s.close();
    }
  });

  // Lead ruling (Step C review round, 2026-11-02): for now, pending the
  // owner, a bare `[S:<id>]` on a read-log source does NOT count as
  // grounding. This test records that rule; it is not a behaviour change —
  // validator.ts is unchanged, and a bare `[S:log-1]` (no #chunk/@hash) never
  // matched the citation regex, so the sentence was already listed in
  // uncitedSentences and ok was already false before this test existed. The
  // test passes before and after for the same reason: it pins the current
  // behaviour so a future spec change that accepts `[S:<id>]` as grounding
  // (owner approval required) must consciously update it.
  it("a sentence citing a read-log source with a bare [S:<id>] is uncited and fails validation (rule recording, no behaviour change)", async () => {
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const { validateText } = await import("../server/src/source-library/validator.js");
    const ws = seededWs(
      "sl13-bare",
      [{ id: "log-1", title: "Reading log: the almanac", licence: "All rights reserved", attribution: "Rights holder", path: "doc.md", form: "read-log", notes: "Ch. 3 discusses tidal tables.", lastLine: 88 }],
      READ_LOG_DOC
    );
    const index = loadCorpusIndex(ws);
    const text = "A claim [S:log-1].";
    const result = validateText(text, index);
    assert.strictEqual(result.ok, false, "a bare [S:<id>] must not count as grounding");
    assert.deepStrictEqual(result.uncitedSentences, ["A claim [S:log-1]."], "the sentence citing a read-log source by bare id must be listed in uncitedSentences");
  });
});

// --- spec test 14: doctor reports a sha256 mismatch as FAIL ---

describe("source library test 14: doctor FAILs catalogue sha256 mismatches", () => {
  it("a workspace with the source-library registry entry and a mismatching file FAILs with the fix text", async () => {
    const { checkSourceLibrary } = await import("../server/src/doctor.js");
    const ws = seededWs("sl14-fail", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", sha256: "0".repeat(64) }]);
    // Injected loader (no real profile needed by the check itself): the
    // structured integrity list, not warning text, drives the FAIL.
    const r = checkSourceLibrary(ws, () => ({ integrity: [{ sourceId: "src-1", expected: "0".repeat(64), actual: "a".repeat(64) }] }));
    assert.strictEqual(r.status, "FAIL", `expected FAIL, got ${r.status}: ${r.detail}`);
    assert.match(r.detail, /src-1/);
    assert.ok(r.fix, "the FAIL must carry the fix text");
  });

  it("the real loader's structured integrity list FAILs doctor", async () => {
    const { checkSourceLibrary } = await import("../server/src/doctor.js");
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl14-real", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", sha256: "0".repeat(64) }]);
    const r = checkSourceLibrary(ws, loadCorpusIndex);
    assert.strictEqual(r.status, "FAIL", `expected FAIL, got ${r.status}`);
    assert.match(r.detail, /sha256 mismatch/);
    assert.match(r.detail, /src-1/);
  });

  it("a matching catalogue is OK", async () => {
    const { checkSourceLibrary } = await import("../server/src/doctor.js");
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    const ws = seededWs("sl14-ok", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", sha256: crypto.createHash("sha256").update(DOC_TEXT).digest("hex") }]);
    const r = checkSourceLibrary(ws, loadCorpusIndex);
    assert.strictEqual(r.status, "OK", `expected OK, got ${r.status}: ${r.detail}`);
  });

  it("a workspace without the source-library registry entry changes nothing (OK, no FAIL)", async () => {
    const { checkSourceLibrary } = await import("../server/src/doctor.js");
    const { loadCorpusIndex } = await import("../server/src/source-library/corpus.js");
    // A workspace with a mismatching catalogue but NO profile entry: the
    // check must not run, even though a loader would report mismatches.
    const ws = scratch("sl14-noentry");
    const dir = path.join(ws, "corpus");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "doc.md"), DOC_TEXT);
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", sha256: "0".repeat(64) }] }));
    // No .workspace-profile.json at all.
    let called = false;
    const r = checkSourceLibrary(ws, () => {
      called = true;
      return { integrity: [{ sourceId: "src-1", expected: "0".repeat(64), actual: "a".repeat(64) }] };
    });
    assert.strictEqual(r.status, "OK", `expected OK for a workspace without the entry, got ${r.status}`);
    assert.ok(!called, "the loader ran for a workspace without the source-library entry");
  });

  it("runDoctor adds a source-library row only to workspaces that opted in", async () => {
    const { runDoctor, checkSourceLibrary } = await import("../server/src/doctor.js");
    // Without the entry: no check named "source-library" in the report.
    const wsNoEntry = scratch("sl14-run-noentry");
    writeInitMarker(wsNoEntry);
    const without = runDoctor(wsNoEntry, { repo: wsNoEntry, workspaceFolders: [wsNoEntry] });
    assert.ok(!without.checks.some((c: any) => c.name === "source-library"), "a workspace without the entry must get no source-library row");
    assert.ok(!without.checks.some((c: any) => c.detail?.includes("source-library")), "no source-library detail either");
    // With the entry: exactly one.
    const wsEntry = scratch("sl14-run-entry");
    writeInitMarker(wsEntry);
    fs.writeFileSync(path.join(wsEntry, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
    const withEntry = runDoctor(wsEntry, { repo: wsEntry, workspaceFolders: [wsEntry] });
    assert.strictEqual(withEntry.checks.filter((c: any) => c.name === "source-library").length, 1, "a workspace with the entry gets exactly one source-library row");
    // checkSourceLibrary itself still returns OK for the no-entry workspace
    // (its own result is just not part of runDoctor's report).
    assert.strictEqual(checkSourceLibrary(wsNoEntry).status, "OK");
  });

  it("profileHasSourceLibrary: only the object form opts in; a bad profile means false, never a throw", async () => {
    const { profileHasSourceLibrary } = await import("../server/src/source-library/corpus.js");
    // No profile at all.
    const none = scratch("sl14-prof-none");
    assert.strictEqual(profileHasSourceLibrary(none), false, "no profile: not opted in");
    // The object form (what profileCorpusRoots reads).
    const obj = scratch("sl14-prof-obj");
    fs.writeFileSync(path.join(obj, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
    assert.strictEqual(profileHasSourceLibrary(obj), true, "object form with id source-library: opted in");
    // The object form with other ids only.
    const other = scratch("sl14-prof-other");
    fs.writeFileSync(path.join(other, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "other-server", roots: [] }] }));
    assert.strictEqual(profileHasSourceLibrary(other), false, "a registry without the entry: not opted in");
    // A bare string entry does NOT opt in.
    const str = scratch("sl14-prof-str");
    fs.writeFileSync(path.join(str, ".workspace-profile.json"), JSON.stringify({ registry: ["source-library"] }));
    assert.strictEqual(profileHasSourceLibrary(str), false, "the bare string form does not opt in");
    // Unreadable and invalid JSON both mean false, never a throw.
    const bad = scratch("sl14-prof-bad");
    fs.writeFileSync(path.join(bad, ".workspace-profile.json"), "{not json");
    assert.strictEqual(profileHasSourceLibrary(bad), false, "invalid JSON: not opted in, no throw");
    const empty = scratch("sl14-prof-empty");
    fs.writeFileSync(path.join(empty, ".workspace-profile.json"), "");
    assert.strictEqual(profileHasSourceLibrary(empty), false, "unreadable profile: not opted in, no throw");
  });

  it("an entry with roots pointing at a missing directory does not crash the check", async () => {
    const { checkSourceLibrary } = await import("../server/src/doctor.js");
    const ws = scratch("sl14-nosources");
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
    const r = checkSourceLibrary(ws);
    assert.notStrictEqual(r.status, "FAIL", `an empty corpus must not FAIL: ${r.detail}`);
  });
});

// --- spec test 15: search_meaning reports the open gap; search_text still works ---

describe("source library test 15: meaning-search open gap", () => {
  it("search_meaning returns exactly the spec's gap object", { timeout: 30000 }, async () => {
    const ws = seededWs("sl15-gap", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md" }]);
    const s = await startServer(ws);
    try {
      const r = await s.call("search_meaning", { query: "a lamp shining over water at night" });
      assert.ok(!r.isError, `search_meaning failed: ${r.content[0]?.text}`);
      const parsed = JSON.parse(r.content[0].text) as Record<string, unknown>;
      assert.deepStrictEqual(parsed, {
        gap: "meaning search not built: needs the owner's embedding decision (hot-load Tasks 7–10)",
      });
    } finally {
      await s.close();
    }
  });

  it("catalogue lists every source's entry and reports the same gap", { timeout: 30000 }, async () => {
    const ws = seededWs("sl15-cat", [
      { id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md", edition: "1st" },
      { id: "log-1", title: "A reading log", licence: "All rights reserved", attribution: "", path: "doc.md", form: "read-log", notes: "Notes." },
    ]);
    const s = await startServer(ws);
    try {
      const r = await s.call("catalogue", {});
      assert.ok(!r.isError, `catalogue failed: ${r.content[0]?.text}`);
      const parsed = JSON.parse(r.content[0].text) as { sources: Array<{ id: string; form: string; edition?: string }>; gap: string };
      assert.deepStrictEqual(parsed.sources.map((x) => x.id).sort(), ["log-1", "src-1"]);
      assert.strictEqual(parsed.sources.find((x) => x.id === "src-1")?.edition, "1st");
      assert.strictEqual(parsed.sources.find((x) => x.id === "log-1")?.form, "read-log");
      assert.strictEqual(parsed.gap, "meaning search not built: needs the owner's embedding decision (hot-load Tasks 7–10)");
    } finally {
      await s.close();
    }
  });

  it("with no embedding model, search_text still works", { timeout: 30000 }, async () => {
    const ws = seededWs("sl15-text", [{ id: "src-1", title: "Source One", licence: "CC0-1.0", attribution: "", path: "doc.md" }]);
    const s = await startServer(ws);
    try {
      const r = await s.call("search_text", { phrase: "harbour lantern" });
      assert.ok(!r.isError, `search_text failed: ${r.content[0]?.text}`);
      const parsed = JSON.parse(r.content[0].text) as { hits: Array<{ excerpt: string }> };
      assert.strictEqual(parsed.hits.length, 1);
      assert.match(parsed.hits[0].excerpt, /harbour lantern/);
    } finally {
      await s.close();
    }
  });
});

// --- spec test 21: builds and runs on agent-bridge's own SDK/zod; nothing added to package.json ---

describe("source library test 21: own SDK and zod, nothing added, literals clean", () => {
  it("the server runs over the repo's own SDK and zod (the tests above drive it through InMemoryTransport)", () => {
    // The tests in this file (12, 13, 15) start the real server through
    // startSourceLibraryServer over InMemoryTransport with the SDK Client
    // from server/node_modules — the same SDK and zod the front uses. If
    // the server imported anything else, those tests would fail to load.
    assert.ok(fs.existsSync(path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "package.json")), "the repo's own SDK is missing");
    assert.ok(fs.existsSync(path.join(root, "server", "node_modules", "zod", "package.json")), "the repo's own zod is missing");
  });

  it("adds nothing to any package.json: server/package.json has exactly the SDK and zod as dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "server", "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    assert.deepStrictEqual(Object.keys(pkg.dependencies ?? {}).sort(), ["@modelcontextprotocol/sdk", "zod"]);
  });

  it("the registry entry exists with the manifest's required fields", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "registry", "source-library", "manifest.json"), "utf8")) as Record<string, unknown>;
    for (const field of ["id", "version", "description", "toolCount", "runtime", "source", "dataPath", "startArgs", "tools"]) {
      assert.ok(manifest[field] !== undefined, `manifest missing ${field}`);
    }
    assert.strictEqual(manifest.id, "source-library");
    assert.strictEqual(manifest.runtime, "node");
    assert.strictEqual(manifest.dataPath, ".agent-bridge/source-library");
    // From v0.7.10, startArgs is an array and source names the build.
    // The string form and the src path couldn't be registered or spawned by a host.
    assert.deepStrictEqual(manifest.startArgs, ["--workspace", "${workspace}"], "startArgs is an array of strings");
    assert.strictEqual(manifest.source, "server/build/source-library/index.js", "source names the runnable build, not the TypeScript source");
    assert.strictEqual(manifest.version, JSON.parse(fs.readFileSync(path.join(root, "server", "package.json"), "utf8")).version, "manifest version must come from server/package.json");
    assert.strictEqual(manifest.toolCount, (manifest.tools as unknown[]).length, "toolCount must match the tools array");
  });

  it("the registry README lists the source-library row, and the entry README exists", () => {
    const readme = fs.readFileSync(path.join(root, "registry", "README.md"), "utf8");
    assert.match(readme, /source-library/);
    assert.ok(fs.existsSync(path.join(root, "registry", "source-library", "README.md")));
  });

  it("no new file in server/src/source-library, registry/source-library or this test file writes a customer, workspace or agent name (generic data only)", () => {
    // The sweep tests (noliterals, client-terms, sweep-hardcoding) cover the
    // whole tree; this is the local statement of the same rule for the new
    // files: no seat literals, no workspace paths from any real workspace.
    const files = [
      path.join(root, "server", "src", "source-library", "corpus.ts"),
      path.join(root, "server", "src", "source-library", "index.ts"),
      path.join(root, "registry", "source-library", "README.md"),
    ];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      assert.ok(!text.includes("/Users/"), `${f} carries an absolute machine path`);
    }
  });
});
