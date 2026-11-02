#!/usr/bin/env node
/**
 * agent-bridge server/src/source-library/index.ts
 *
 * MCP server entry point for the source library: corpus query, grounding
 * validator, hash-chained ledger — over StdioServerTransport.
 *
 * Ported from the approved prior art (issue #79 stage 2, spec §3.5):
 * `index.ts` tools `query_corpus`, `validate_handback`, `record_handback`,
 * `verify_ledger` (prior art index.ts:126-270), with names and descriptions
 * made generic. Not carried over: plugin/brand discovery, vault discovery,
 * `export_evidence_pack`, `--corpus-root` arguments (roots come from the
 * workspace profile's registry entry instead).
 *
 * Grounding: McpServer + StdioServerTransport + registerTool with zod input
 * schemas (zod 4 usage as in server/src) and the isError:true failure
 * contract — never thrown out of the handler.
 *
 * Server creation is a function taking its transport (startSourceLibrary),
 * so tests can drive the four tools over InMemoryTransport without touching
 * stdio; the stdio connect happens only when this file is the main module
 * (the invokedDirectly pattern of scripts/test.mjs).
 *
 * Usage: node build/source-library/index.js --workspace <dir>
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { loadCorpusIndex, searchCorpus, searchText, catalogueEntry, type CorpusIndex } from "./corpus.js";
import { validateText } from "./validator.js";
import { appendEntry, verifyLedger, type LedgerEntry } from "./ledger.js";

export * from "./corpus.js";
export * from "./validator.js";
export * from "./ledger.js";

// ---------------------------------------------------------------------------
// Workspace root: `--workspace <dir>` argument, else process.cwd().
// Ledger payload capture: `--capture-payload` argument (default: hash only).
// ---------------------------------------------------------------------------

function resolveWorkspaceRoot(argv: string[]): string {
  const i = argv.indexOf("--workspace");
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return process.cwd();
}

const WORKSPACE_ROOT = resolveWorkspaceRoot(process.argv);
const CAPTURE_PAYLOAD = process.argv.includes("--capture-payload");

/** Session id for ledger entries written by this server process. */
const SESSION_ID = `source-library-${process.pid}`;
const MODE = "source-library";

/** Ledger options from configuration: payload capture flag and mode. */
const LEDGER_OPTIONS = { capturePayload: CAPTURE_PAYLOAD, mode: MODE };

// The server's version comes from server/package.json, never a literal that
// drifts (the same pattern as server/src/index.ts SERVER_VERSION).
const SERVER_VERSION = (() => {
  try {
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    return JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
})();

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function fail(message: string) {
  // Error contract: structured text with isError:true, never thrown out of
  // the handler.
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

// ---------------------------------------------------------------------------
// Tool 3 refusal rule: Outcome matched case-insensitively.
// ---------------------------------------------------------------------------
const OUTCOME_COMPLETED_RE = /Outcome:\s*COMPLETED\b/i;

/**
 * Build the source-library MCP server with its four tools registered. Takes
 * the transport to connect (stdio in production, InMemoryTransport in
 * tests), so importing this module never touches stdio.
 */
export async function startSourceLibraryServer(opts: {
  workspaceRoot: string;
  transport: Transport;
  ledgerOptions?: { capturePayload?: boolean; mode?: string };
  sessionId?: string;
}): Promise<McpServer> {
  const workspaceRoot = opts.workspaceRoot;
  const ledgerOptions = opts.ledgerOptions ?? LEDGER_OPTIONS;
  const sessionId = opts.sessionId ?? SESSION_ID;

  const server = new McpServer({
    name: "source-library",
    version: SERVER_VERSION,
  });

  // --- Tool 1: query_corpus ---
  server.registerTool(
    "query_corpus",
    {
      description:
        "Search the workspace's configured source-library corpora (BM25 over heading chunks) and return chunks with ready-to-paste citation strings [S:<sourceId>#<chunkId>@<hash-prefix>]. Read-log sources aren't indexed for BM25; find them through `catalogue` and `search_text`.",
      inputSchema: z.object({
        query: z.string().describe("Search query text (BM25 over chunk tokens)"),
        limit: z
          .number()
          .int()
          .positive()
          .default(5)
          .describe("Maximum number of chunks to return (default 5)"),
      }),
    },
    async ({ query, limit }) => {
      try {
        const index: CorpusIndex = loadCorpusIndex(workspaceRoot);
        const chunks = searchCorpus(index, query, limit);
        // Retrieval ledger entry with chunk ids + hashes, so retrieval and
        // citation share one index. The summary carries no query text — the
        // query itself stays payload-only.
        appendEntry(workspaceRoot, {
          sessionId,
          mode: MODE,
          event: "retrieval",
          summary: `query_corpus → ${chunks.length} chunk(s)`,
          payload: {
            query,
            chunks: chunks.map((c) => ({
              sourceId: c.sourceId,
              chunkId: c.chunkId,
              sha256: c.sha256,
            })),
          },
        }, ledgerOptions);
        return ok({
          query,
          chunks: chunks.map((c) => ({
            sourceId: c.sourceId,
            chunkId: c.chunkId,
            heading: c.heading,
            excerpt: c.text,
            sha256: c.sha256,
            citation: `[S:${c.sourceId}#${c.chunkId}@${c.sha256.slice(0, 8)}]`,
            licence: index.sources[c.sourceId]?.meta.licence ?? "",
            attribution: index.sources[c.sourceId]?.meta.attribution ?? "",
            // The catalogue entry on every hit (spec §3.5 item 2 / test 12).
            catalogue: index.sources[c.sourceId] ? catalogueEntry(index.sources[c.sourceId].meta) : undefined,
          })),
          warnings: index.warnings ?? [],
        });
      } catch (err) {
        return fail(`query_corpus error: ${String(err)}`);
      }
    }
  );

  // --- Tool 2: search_text ---
  server.registerTool(
    "search_text",
    {
      description:
        "Exact-phrase search over the source-library index: a literal, case-insensitive, NFC-normalised substring over chunk text, also matched against the folded (accent-less) form; never across chunk boundaries. Every hit returns its citation string and the source's catalogue entry (licence, attribution).",
      inputSchema: z.object({
        phrase: z.string().describe("Exact phrase to find (literal substring, case-insensitive, diacritic-folded)"),
        limit: z
          .number()
          .int()
          .positive()
          .default(5)
          .describe("Maximum number of hits to return (default 5)"),
      }),
    },
    async ({ phrase, limit }) => {
      try {
        const index: CorpusIndex = loadCorpusIndex(workspaceRoot);
        const hits = searchText(index, phrase, limit);
        // Retrieval ledger entry, like query_corpus: the summary carries no
        // query text — the phrase itself stays payload-only.
        appendEntry(workspaceRoot, {
          sessionId,
          mode: MODE,
          event: "retrieval",
          summary: `search_text → ${hits.length} hit(s)`,
          payload: {
            phrase,
            chunks: hits.map((h) => ({
              sourceId: h.sourceId,
              chunkId: h.chunkId,
              sha256: h.sha256,
            })),
          },
        }, ledgerOptions);
        return ok({
          hits,
          warnings: index.warnings ?? [],
        });
      } catch (err) {
        return fail(`search_text error: ${String(err)}`);
      }
    }
  );

  // --- Tool: search_meaning (spec §3.5 item 5: an open gap) ---
  // Registered, but returns exactly the spec's gap object: meaning search is
  // not built until the owner decides the embedding model (hot-load Tasks
  // 7-10). No model is chosen here.
  server.registerTool(
    "search_meaning",
    {
      description:
        "Semantic (by-meaning) search over the source library — NOT BUILT: an open gap pending the owner's embedding-model decision. Returns the gap object; use query_corpus (BM25) or search_text (exact phrase) meanwhile.",
      inputSchema: z.object({
        query: z.string().describe("Search query text (semantic — currently reports the open gap)"),
      }),
    },
    async () =>
      ok({
        gap: "meaning search not built: needs the owner's embedding decision (hot-load Tasks 7–10)",
      })
  );

  // --- Tool: catalogue (spec §3.5 item 5) ---
  // Lists every indexed source's catalogue entry, and reports the same
  // meaning-search gap.
  server.registerTool(
    "catalogue",
    {
      description:
        "List every indexed source's catalogue entry (id, title, licence, attribution, path, edition, version, url, retrieved, sha256, lastLine, form, notes), plus load warnings. Also reports the meaning-search open gap.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const index: CorpusIndex = loadCorpusIndex(workspaceRoot);
        const sources = Object.keys(index.sources)
          .sort()
          .map((id) => catalogueEntry(index.sources[id].meta));
        return ok({
          sources,
          gap: "meaning search not built: needs the owner's embedding decision (hot-load Tasks 7–10)",
          warnings: index.warnings ?? [],
        });
      } catch (err) {
        return fail(`catalogue error: ${String(err)}`);
      }
    }
  );

  // --- Tool 3: validate_handback ---
  server.registerTool(
    "validate_handback",
    {
      description:
        "Deterministic grounding validation: every [S:source#chunk@hash] citation is checked against the corpus index (source catalogued, chunk exists, hash prefix matches); [UNVERIFIED] and uncited sentences are counted.",
      inputSchema: z.object({
        text: z.string().describe("Handback or deliverable text to validate"),
      }),
    },
    async ({ text }) => {
      try {
        const index = loadCorpusIndex(workspaceRoot);
        const result = validateText(text, index);
        appendEntry(workspaceRoot, {
          sessionId,
          mode: MODE,
          event: "validation",
          summary: `validate_handback ok=${result.ok} citations=${result.citations.length} unverified=${result.unverifiedCount}`,
          payload: { ok: result.ok, citations: result.citations.map((c) => c.raw) },
        }, ledgerOptions);
        return ok(result);
      } catch (err) {
        return fail(`validate_handback error: ${String(err)}`);
      }
    }
  );

  // --- Tool 3: record_handback ---
  server.registerTool(
    "record_handback",
    {
      description:
        "Record a handback in the source-library ledger. Refuses Outcome: COMPLETED when grounding validation fails (stale/unknown/missing citations); appends a `handback` ledger entry.",
      inputSchema: z.object({
        taskId: z.string().describe("Task id this handback belongs to"),
        text: z.string().describe("Handback block text to record"),
      }),
    },
    async ({ taskId, text }) => {
      try {
        const index = loadCorpusIndex(workspaceRoot);
        const result = validateText(text, index);
        if (OUTCOME_COMPLETED_RE.test(text) && !result.ok) {
          const failures = result.citations
            .filter((c) => c.status !== "pass")
            .map((c) => `${c.raw} → ${c.status}`);
          return fail(
            `record_handback refused: Outcome: COMPLETED requires grounding validation ok, but validation failed: ${failures.join("; ")}`
          );
        }
        const entry: LedgerEntry = appendEntry(workspaceRoot, {
          sessionId,
          mode: MODE,
          event: "handback",
          summary: `handback ${taskId}`,
          payload: { taskId, validationOk: result.ok, text },
        }, ledgerOptions);
        return ok({ recorded: true, entry });
      } catch (err) {
        return fail(`record_handback error: ${String(err)}`);
      }
    }
  );

  // --- Tool 4: verify_ledger ---
  server.registerTool(
    "verify_ledger",
    {
      description:
        "Verify the hash-chained source-library ledger at .agent-bridge/source-library/ledger.jsonl: chain integrity, entry count, head hash, and the first broken seq if tampered or truncated.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        return ok(verifyLedger(workspaceRoot));
      } catch (err) {
        return fail(`verify_ledger error: ${String(err)}`);
      }
    }
  );

  await server.connect(opts.transport);
  return server;
}

// --- entry point -------------------------------------------------------------
// Connect stdio only when node was started with THIS file as the main
// module — never on import (the invokedDirectly pattern of scripts/test.mjs).
const invokedDirectly = process.argv[1] && import.meta.url === url.pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  await startSourceLibraryServer({
    workspaceRoot: WORKSPACE_ROOT,
    transport: new StdioServerTransport(),
  });
}
