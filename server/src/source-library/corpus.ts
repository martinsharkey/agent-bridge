/**
 * agent-bridge server/src/source-library/corpus.ts
 *
 * Corpus chunk index for the source library: markdown chunking at headings,
 * corpus-root loading with roots from the workspace profile, and BM25 search.
 *
 * Ported (not copied) from the approved prior art (issue #79 stage 2, spec
 * §3.5): heading chunker with fence handling, slug-path chunk ids and
 * per-chunk sha256 (prior art corpus.ts:62-152); corpus-root loader with
 * sources.json array-or-{sources} shape, relative-paths-only, no `..`, no
 * symlink escapes, first duplicate id wins with a warning (prior art
 * corpus.ts:235-295); BM25 k1=1.5 b=0.75 with deterministic tie-break and the
 * ORIGINAL tokenizer (prior art corpus.ts:331-394). Product-specific parts
 * (plugin discovery, the customer vault, brand profiles) are not carried
 * over: corpus roots come from the workspace profile's `registry` array —
 * the entry `{ "id": "source-library", "roots": [...] }` in
 * .workspace-profile.json, the same array the bridge CLI reads MCP servers
 * from (cli/agent-bridge.mjs: `for (const r of profile?.registry ?? [])`).
 * The entry is also the opt-in: no entry, no server, no roots.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface Chunk {
  sourceId: string;
  chunkId: string;
  heading: string;
  text: string;
  sha256: string;
}

export interface SourceMeta {
  id: string;
  title: string;
  licence: string;
  attribution: string;
  path: string;
}

export interface CorpusIndex {
  sources: Record<string, { meta: SourceMeta; chunks: Record<string, Chunk> }>;
  /** Non-fatal load-time anomalies: rejected paths, skipped roots, duplicates. */
  warnings?: string[];
}

/** Heading levels 1–4 split chunks; deeper levels are plain body text. */
const SPLIT_HEADING_RE = /^(#{1,4})\s+(.*)$/;

/**
 * Fenced code block open/close: a line of 3+ backticks or tildes (optionally
 * indented, optionally followed by an info string). Inside a fence, heading
 * lines are body text and must not split chunks.
 */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,}).*$/;

/** Slugify a heading title: lowercase, non-alphanumerics → `-`, trimmed. */
function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Normalise text to LF line endings and trim outer whitespace. */
function normalise(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

export function chunkMarkdown(sourceId: string, markdown: string): Chunk[] {
  const lines = normalise(markdown).split("\n");
  const chunks: Chunk[] = [];
  const usedIds = new Set<string>();
  /** Heading path stack of slugs (one entry per split heading level 1–4). */
  const slugStack: string[] = [];

  let currentHeading: string | null = null;
  let currentSlugPath: string | null = null;
  let bodyLines: string[] = [];
  /** Fence character + length currently open (null when not in a fence). */
  let openFence: { marker: string; length: number } | null = null;

  const flush = (): void => {
    if (currentSlugPath === null) return;
    const text = normalise(bodyLines.join("\n"));
    let chunkId = currentSlugPath;
    if (usedIds.has(chunkId)) {
      let n = 2;
      while (usedIds.has(`${currentSlugPath}-${n}`)) n += 1;
      chunkId = `${currentSlugPath}-${n}`;
    }
    usedIds.add(chunkId);
    chunks.push({
      sourceId,
      chunkId,
      heading: currentHeading ?? "",
      text,
      sha256: crypto.createHash("sha256").update(text, "utf-8").digest("hex"),
    });
    bodyLines = [];
  };

  for (const line of lines) {
    if (openFence !== null) {
      bodyLines.push(line);
      // A fence closes only on a line of the SAME marker at least as long.
      const closing = FENCE_RE.exec(line);
      if (closing && closing[1][0] === openFence.marker && closing[1].length >= openFence.length) {
        openFence = null;
      }
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      bodyLines.push(line);
      openFence = { marker: fence[1][0], length: fence[1].length };
      continue;
    }
    const match = SPLIT_HEADING_RE.exec(line);
    if (match) {
      flush();
      const level = match[1].length;
      const title = match[2].trim();
      slugStack.length = level - 1; // pop deeper levels
      slugStack[level - 1] = slugify(title);
      currentHeading = title;
      currentSlugPath = slugStack.filter((s) => s !== "").join("/");
      // An empty slug (e.g. "## !!!") still yields a chunk id from the path.
      if (currentSlugPath === "") currentSlugPath = "-";
    } else {
      bodyLines.push(line);
    }
  }
  flush();

  return chunks;
}

interface RawSource {
  id: string;
  title: string;
  licence: string;
  attribution: string;
  path: string;
}

/**
 * Does `child` (a resolved path) sit inside `parent` (or equal it)?
 * Compared on REAL paths (fs.realpathSync of both), because a string
 * comparison lets a symlinked directory smuggle a path outside: a root
 * "lib/corpus" where `lib` is a symlink to /somewhere/else passes a string
 * check but fails the real-path check. Both must exist for realpath; the
 * caller handles non-existent paths before calling this.
 */
function isInsideReal(child: string, parent: string): boolean {
  const realChild = fs.realpathSync(child);
  const realParent = fs.realpathSync(parent);
  if (realChild === realParent) return true;
  const rel = path.relative(realParent, realChild);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Show a path relative to the workspace when possible, so tool output and
 * warnings carry no absolute machine paths.
 */
function displayPath(p: string, workspaceRoot: string): string {
  const rel = path.relative(workspaceRoot, p);
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return p;
  return rel;
}

/**
 * The corpus roots this workspace configures, from the workspace profile's
 * `registry` array (cli/agent-bridge.mjs reads the same array to register
 * MCP servers): the entry `{ "id": "source-library", "roots": [...] }` in
 * .workspace-profile.json. That entry is also the opt-in — without it the
 * bridge registers no source-library server and there are no roots. Roots
 * are workspace-relative directories; each must resolve inside the real
 * workspace — one that escapes (directly or through a symlinked parent) is
 * skipped with a warning (spec §3.5 item 3). "." (the workspace itself) is
 * a valid root; the same root listed twice loads once.
 */
export function profileCorpusRoots(workspaceRoot: string): { roots: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const roots: string[] = [];
  const seenReal = new Set<string>();
  let profile: unknown;
  try {
    profile = JSON.parse(fs.readFileSync(path.join(workspaceRoot, ".workspace-profile.json"), "utf-8"));
  } catch {
    return { roots, warnings }; // absent or unreadable profile — no roots
  }
  const entries = (profile as { registry?: unknown[] })?.registry;
  if (!Array.isArray(entries)) return { roots, warnings };
  for (const entry of entries) {
    const e = typeof entry === "string" ? { id: entry } : (entry ?? {});
    if ((e as { id?: unknown }).id !== "source-library") continue;
    const rawRoots = (e as { roots?: unknown }).roots;
    if (!Array.isArray(rawRoots)) continue;
    for (const raw of rawRoots) {
      if (typeof raw !== "string" || raw === "") continue;
      if (path.isAbsolute(raw)) {
        // Do not echo the absolute path: warnings carry no machine paths.
        warnings.push(`source-library: corpus root is an absolute path — only workspace-relative roots are allowed — skipped`);
        continue;
      }
      const resolved = path.resolve(workspaceRoot, raw);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(resolved);
      } catch {
        warnings.push(`source-library: corpus root missing: ${raw} — skipped`);
        continue;
      }
      if (stat.isSymbolicLink()) {
        warnings.push(`source-library: corpus root is a symlink: ${raw} — skipped`);
        continue;
      }
      // Containment on REAL paths: a symlinked parent directory of the root
      // must not smuggle the root outside the workspace.
      const realWorkspace = fs.realpathSync(workspaceRoot);
      const realResolved = fs.realpathSync(resolved);
      if (realResolved !== realWorkspace) {
        const rel = path.relative(realWorkspace, realResolved);
        if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          warnings.push(`source-library: corpus root escapes the workspace: ${raw} — skipped`);
          continue;
        }
      }
      if (seenReal.has(realResolved)) continue; // same root twice loads once
      seenReal.add(realResolved);
      roots.push(resolved);
    }
  }
  return { roots, warnings };
}

/**
 * Read sources.json from every configured corpus root, accepting either a
 * `{sources:[...]}` wrapper or a top-level array, chunk each referenced
 * markdown document, and build the shared retrieval/citation index. Roots
 * are referenced in place — nothing is copied.
 *
 * Path safety (ported from the prior art, on real paths): a source `path`
 * must be relative and stay inside its corpus root directory (no `..`, no
 * absolute paths, no symlink escapes — including through symlinked parent
 * folders); sources.json itself must really sit inside the root. Rejected
 * sources are skipped and recorded in `index.warnings`. Duplicate source
 * ids across roots keep the first root in the order given; the later one
 * is skipped with a warning naming both owners. Warnings name paths
 * relative to the workspace, never absolute machine paths.
 */
export function loadCorpusIndex(workspaceRoot: string): CorpusIndex {
  const index: CorpusIndex = { sources: {}, warnings: [] };
  /** Which corpus root first indexed each source id (for duplicate warnings). */
  const sourceOwner = new Map<string, string>();
  const warn = (message: string): void => {
    index.warnings!.push(message);
  };

  const loadCorpusRoot = (corpusDir: string, owner: string): void => {
    const sourcesFile = path.join(corpusDir, "sources.json");
    if (!fs.existsSync(sourcesFile)) return;
    // sources.json itself must really sit inside the corpus root (a
    // symlinked corpusDir cannot point the manifest outside).
    if (!isInsideReal(sourcesFile, corpusDir)) {
      warn(`source-library: ${owner}: sources.json sits outside the corpus directory — root skipped`);
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(sourcesFile, "utf-8"));
    } catch {
      warn(`source-library: ${owner}: malformed sources.json — root skipped`);
      return;
    }
    const rawSources: RawSource[] = Array.isArray(raw)
      ? (raw as RawSource[])
      : Array.isArray((raw as { sources?: RawSource[] }).sources)
        ? (raw as { sources: RawSource[] }).sources
        : [];

    const realCorpusDir = fs.realpathSync(corpusDir);
    for (const s of rawSources) {
      if (!s || typeof s.id !== "string" || typeof s.path !== "string") continue;

      // --- Path safety ---
      if (path.isAbsolute(s.path)) {
        warn(`source-library: ${owner}: source ${JSON.stringify(s.id)} has an absolute path — skipped`);
        continue;
      }
      const docPath = path.resolve(corpusDir, s.path);
      const rel = path.relative(corpusDir, docPath);
      if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        warn(`source-library: ${owner}: source ${JSON.stringify(s.id)} escapes the corpus directory — skipped`);
        continue;
      }
      if (!fs.existsSync(docPath)) continue;
      // A directly-symlinked file is rejected AS a symlink (not as an
      // escape): the real-path containment check below would otherwise
      // resolve through the link and mislabel it.
      try {
        if (fs.lstatSync(docPath).isSymbolicLink()) {
          warn(`source-library: ${owner}: source ${JSON.stringify(s.id)} is a symlink — skipped`);
          continue;
        }
      } catch {
        continue; // vanished between existsSync and lstat — skip
      }
      // Containment on real paths: `sub/doc.md` under a symlinked `sub`
      // that points outside the corpus root must be rejected.
      if (!isInsideReal(docPath, realCorpusDir)) {
        warn(`source-library: ${owner}: source ${JSON.stringify(s.id)} escapes the corpus directory — skipped`);
        continue;
      }

      // --- Duplicate source id across corpus roots ---
      if (index.sources[s.id]) {
        warn(`source-library: duplicate source id ${JSON.stringify(s.id)} in ${owner} — already indexed by ${sourceOwner.get(s.id) ?? "unknown"} (first in order wins); keeping the first, skipping ${owner}`);
        continue;
      }

      const meta: SourceMeta = {
        id: s.id,
        title: typeof s.title === "string" ? s.title : s.id,
        licence: typeof s.licence === "string" ? s.licence : "",
        attribution: typeof s.attribution === "string" ? s.attribution : "",
        path: s.path,
      };
      const chunks: Record<string, Chunk> = {};
      for (const chunk of chunkMarkdown(s.id, fs.readFileSync(docPath, "utf-8"))) {
        chunks[chunk.chunkId] = chunk;
      }
      index.sources[s.id] = { meta, chunks };
      sourceOwner.set(s.id, owner);
    }
  };

  const { roots, warnings } = profileCorpusRoots(workspaceRoot);
  for (const w of warnings) warn(w);
  for (const root of roots) {
    loadCorpusRoot(root, `corpus root ${displayPath(root, workspaceRoot)}`);
  }

  return index;
}

// ---------------------------------------------------------------------------
// BM25 search (k1 = 1.5, b = 0.75); ties broken by sourceId, then chunkId.
// ---------------------------------------------------------------------------

const BM25_K1 = 1.5;
const BM25_B = 0.75;

/**
 * The ORIGINAL tokenizer, kept for stage 2 Step A exactly as the prior art
 * had it (`text.toLowerCase().match(/[a-z0-9]+/g)`). Step B replaces it with
 * a Unicode tokenizer (Intl.Segmenter word segmentation plus NFC and folded
 * forms) per spec §3.5 item 1; that change is deliberately not made here.
 */
function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export function searchCorpus(index: CorpusIndex, query: string, limit: number): Chunk[] {
  const trimmed = query.trim();
  if (trimmed === "") return [];

  const allChunks: Chunk[] = [];
  for (const source of Object.values(index.sources)) {
    for (const chunk of Object.values(source.chunks)) allChunks.push(chunk);
  }
  if (allChunks.length === 0) return [];

  // Precompute per-chunk term frequencies and document lengths.
  const tfs: Array<Map<string, number>> = allChunks.map((c) => {
    const tf = new Map<string, number>();
    for (const token of tokenize(c.text)) tf.set(token, (tf.get(token) ?? 0) + 1);
    return tf;
  });
  const docLengths = tfs.map((tf) => {
    let n = 0;
    for (const count of tf.values()) n += count;
    return n;
  });
  const N = allChunks.length;
  const avgdl = docLengths.reduce((a, b) => a + b, 0) / N;

  // Document frequency per query term.
  const queryTerms = Array.from(new Set(tokenize(trimmed)));
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const tf of tfs) if (tf.has(term)) count += 1;
    df.set(term, count);
  }

  const scored: Array<{ chunk: Chunk; score: number }> = [];
  for (let i = 0; i < N; i++) {
    const dl = docLengths[i];
    let score = 0;
    for (const term of queryTerms) {
      const tf = tfs[i].get(term) ?? 0;
      if (tf === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score +=
        (idf * (tf * (BM25_K1 + 1))) /
        (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / (avgdl || 1)));
    }
    if (score > 0) scored.push({ chunk: allChunks[i], score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.chunk.sourceId !== b.chunk.sourceId) return a.chunk.sourceId < b.chunk.sourceId ? -1 : 1;
    return a.chunk.chunkId < b.chunk.chunkId ? -1 : a.chunk.chunkId > b.chunk.chunkId ? 1 : 0;
  });

  return scored.slice(0, Math.max(0, limit)).map((s) => s.chunk);
}
