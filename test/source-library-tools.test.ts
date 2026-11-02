// Source library, stage 2 Step A review round 2 (item 5): the tool layer.
// The four tools (query_corpus, validate_handback, record_handback,
// verify_ledger) driven end-to-end over the SDK's InMemoryTransport — the
// same Protocol stdio uses — through a real MCP Client, with the ledger
// read back from disk.
//
// Why this fails before the fix: server/src/source-library/index.ts
// connected a StdioServerTransport at module top level (the `await
// server.connect(transport)` ran on IMPORT), so importing the module in a
// test grabbed real stdio and hung; there was no way to build the server
// against another transport, and no test could call the tools at all.
//
// Why it passes after: index.ts exports startSourceLibraryServer({ workspaceRoot,
// transport, ... }) and runs the stdio connect only when invoked directly
// (the invokedDirectly pattern of scripts/test.mjs; InMemoryTransport use as
// in server/src/front.ts and test/front.test.ts). The tests build the
// server over an in-memory transport pair, call the tools through a Client,
// and check: validate_handback's named-tool result, an isError refusal from
// record_handback on Outcome: COMPLETED over a failed validation, the
// ledger entries the tools write, and verify_ledger reading them back.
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

describe("source library tools over InMemoryTransport", () => {
  it("validate_handback validates a cited text and writes a validation ledger entry", { timeout: 30000 }, async () => {
    const ws = seededWs("sltool-val", "# Heading\n\nThe harbour lantern flickered twice.\n");
    const s = await startServer(ws);
    try {
      // Take a real citation via query_corpus first.
      const q = await s.call("query_corpus", { query: "harbour lantern" });
      assert.ok(!q.isError, `query_corpus failed: ${q.content[0]?.text}`);
      const parsed = JSON.parse(q.content[0].text) as { chunks: Array<{ citation: string }> };
      assert.ok(parsed.chunks.length > 0, "no chunks found for the query");
      const citation = parsed.chunks[0].citation;
      // validate_handback (spec test 19 names this tool) on cited text.
      const r = await s.call("validate_handback", { text: `A cited claim. ${citation}` });
      assert.ok(!r.isError, `validate_handback failed: ${r.content[0]?.text}`);
      const result = JSON.parse(r.content[0].text) as { ok: boolean; citations: Array<{ status: string }> };
      assert.strictEqual(result.ok, true, JSON.stringify(result, null, 2));
      assert.strictEqual(result.citations[0].status, "pass");
      // The ledger entry was written (retrieval + validation).
      const { readLedger } = await import("../server/src/source-library/ledger.js");
      const entries = readLedger(ws);
      assert.strictEqual(entries.length, 2, `expected 2 ledger entries, got ${entries.length}`);
      assert.strictEqual(entries[0].event, "retrieval");
      assert.strictEqual(entries[1].event, "validation");
      assert.strictEqual(entries[1].summary.includes("ok=true"), true, entries[1].summary);
    } finally {
      await s.close();
    }
  });

  it("record_handback returns an isError result refusing Outcome: COMPLETED on a failed validation, and writes no handback entry", { timeout: 30000 }, async () => {
    const ws = seededWs("sltool-ref", "# Heading\n\nOriginal passage text.\n");
    const s = await startServer(ws);
    try {
      // A stale citation: the chunk text changes after the citation was taken.
      const q = await s.call("query_corpus", { query: "passage" });
      const parsed = JSON.parse(q.content[0].text) as { chunks: Array<{ citation: string }> };
      const stale = parsed.chunks[0].citation;
      fs.writeFileSync(path.join(ws, "corpus", "doc.md"), "# Heading\n\nChanged passage text.\n");
      const text = `Summary: work done.\nOutcome: COMPLETED\n\nA claim. ${stale}`;
      const r = await s.call("record_handback", { taskId: "task-x", text });
      assert.strictEqual(r.isError, true, "record_handback did not refuse");
      assert.match(r.content[0].text, /refused/);
      assert.match(r.content[0].text, /stale_hash/);
      // No handback entry was appended (only the retrieval from query_corpus).
      const { readLedger } = await import("../server/src/source-library/ledger.js");
      const entries = readLedger(ws);
      assert.ok(entries.every((e) => e.event !== "handback"), "a handback entry was written despite the refusal");
    } finally {
      await s.close();
    }
  });

  it("record_handback accepts a validated handback and verify_ledger reads the chain back as ok", { timeout: 30000 }, async () => {
    const ws = seededWs("sltool-rec", "# Heading\n\nThe harbour lantern flickered twice.\n");
    const s = await startServer(ws);
    try {
      const q = await s.call("query_corpus", { query: "harbour lantern" });
      const parsed = JSON.parse(q.content[0].text) as { chunks: Array<{ citation: string }> };
      const citation = parsed.chunks[0].citation;
      const text = `Summary: cited work.\nOutcome: COMPLETED\n\nA claim. ${citation}`;
      const r = await s.call("record_handback", { taskId: "task-y", text });
      assert.ok(!r.isError, `record_handback failed: ${r.content[0]?.text}`);
      const recorded = JSON.parse(r.content[0].text) as { recorded: boolean; entry: { event: string; seq: number } };
      assert.strictEqual(recorded.recorded, true);
      assert.strictEqual(recorded.entry.event, "handback");
      const v = await s.call("verify_ledger", {});
      assert.ok(!v.isError, `verify_ledger failed: ${v.content[0]?.text}`);
      const result = JSON.parse(v.content[0].text) as { ok: boolean; entries: number };
      assert.strictEqual(result.ok, true, JSON.stringify(result));
      // retrieval (query_corpus) + handback (record_handback) = 2 entries.
      assert.strictEqual(result.entries, 2, `expected 2 ledger entries, got ${result.entries}`);
    } finally {
      await s.close();
    }
  });

  it("query_corpus returns an isError result on a load failure, never a thrown error", { timeout: 30000 }, async () => {
    // doc.md is a DIRECTORY: it passes the existence and symlink checks but
    // readFileSync throws EISDIR inside the handler — the error contract
    // (isError:true text, never a thrown JSON-RPC error) is what is tested.
    const ws = scratch("sltool-err");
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
      const r = await s.call("query_corpus", { query: "anything" });
      assert.strictEqual(r.isError, true, "query_corpus did not report isError on a load failure");
      assert.match(r.content[0].text, /query_corpus error/);
    } finally {
      await s.close();
    }
  });
});
