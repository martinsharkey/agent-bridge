/**
 * agent-bridge server/src/source-library/corpus.ts
 *
 * Corpus chunk index for the source library: markdown chunking at headings,
 * corpus-root loading with roots from the workspace profile, BM25 search
 * over a Unicode tokenizer, and exact-phrase search.
 *
 * Ported (not copied) from the approved prior art (issue #79 stage 2, spec
 * §3.5): heading chunker with fence handling, slug-path chunk ids and
 * per-chunk sha256 (prior art corpus.ts:62-152); corpus-root loader with
 * sources.json array-or-{sources} shape, relative-paths-only, no `..`, no
 * symlink escapes, first duplicate id wins with a warning (prior art
 * corpus.ts:235-295); BM25 k1=1.5 b=0.75 with deterministic tie-break
 * (prior art corpus.ts:331-394), whose ASCII tokenizer Step B replaces with
 * the spec §3.5 item 1 Unicode tokenizer, plus the spec §3.5 item 2
 * exact-phrase search. Product-specific parts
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

export type SourceForm = "full-text" | "read-log";

/**
 * Per-source chunking mode (v0.7.9): `markdown` (the default, unchanged —
 * split at headings 1–4) or `paragraphs` (for heading-less plain-text
 * sources: split on blank lines into windows of whole paragraphs).
 */
export type SourceChunking = "markdown" | "paragraphs";

export interface SourceMeta {
  id: string;
  title: string;
  licence: string;
  attribution: string;
  path: string;
  /** Catalogue fields (spec §3.5 item 4): edition of the work held. */
  edition?: string;
  /** Catalogue fields: version of the file/edition as catalogued. */
  version?: string;
  /** Catalogue fields: where the source was retrieved from. */
  url?: string;
  /** Catalogue fields: retrieval date (ISO or as catalogued). */
  retrieved?: string;
  /** Catalogue fields: sha256 of the file as catalogued (whole-file bytes). */
  sha256?: string;
  /** Catalogue fields: last line read/verified, for read logs. */
  lastLine?: number;
  /** `full-text` (default) or `read-log` (owner rules §5: a read log where the licence forbids copying). */
  form: SourceForm;
  /** For `read-log` sources: the reader's note shown on hits (never stored text). */
  notes?: string;
  /** `markdown` (default) or `paragraphs` (v0.7.9: heading-less plain-text sources). */
  chunking?: SourceChunking;
}

export interface CorpusIndex {
  sources: Record<string, { meta: SourceMeta; chunks: Record<string, Chunk> }>;
  /** Non-fatal load-time anomalies: rejected paths, skipped roots, duplicates. */
  warnings?: string[];
  /**
   * Structured sha256 mismatches (spec §3.5 item 4 / §4 test 14): one entry
   * per source whose whole-file bytes no longer match its catalogue sha256.
   * Doctor FAILs from THIS list, never by parsing `warnings` (owner rules
   * §3: no text matching that drives a decision); the human-readable
   * warning stays in `warnings` as-is.
   */
  integrity?: Array<{ sourceId: string; expected: string; actual: string }>;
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

/**
 * Character cap for one paragraph-mode chunk (v0.7.9, TASK-1.3.15): the
 * maximum number of characters of body text a single paragraph window may
 * hold before it is closed and the next window starts.
 *
 * Why 2,000: the corpus is searched by BM25 over a BM25_K1/B term-frequency
 * model whose ranking degrades on very long documents (a whole-file chunk
 * buries a rare phrase among thousands of tokens), and by `search_text`,
 * whose per-hit excerpt is echoed whole into tool output — an excerpt of a
 * multi-hundred-kilobyte Project Gutenberg text would flood the reader.
 * 2,000 characters is roughly 300–400 words, in the same range as the
 * heading-anchored chunks markdown sources with normal section lengths
 * produce, so both ranking and excerpt size stay comparable across modes.
 * A window may exceed the cap only when a single paragraph is itself longer
 * than the cap: paragraphs are never split, so no line of the file ever
 * lands in two chunks or none.
 */
export const PARAGRAPH_CHUNK_CHAR_CAP = 2000;

/**
 * Paragraph chunking (v0.7.9, TASK-1.3.15) for heading-less plain-text
 * sources: `chunkMarkdown` drops every line before the first heading, so a
 * .txt source with no markdown headings indexed as 0 chunks. In paragraph
 * mode the normalised text is split on blank lines into paragraphs, and
 * paragraphs are packed greedily into windows of at most
 * `PARAGRAPH_CHUNK_CHAR_CAP` characters (joined by a blank line — the same
 * separator that split them). Every content line of the file lands in
 * exactly one chunk; the blank separator lines are what the chunks join on,
 * and leading blank lines keep their line numbers (see below).
 *
 * The cap is measured on exactly the text the chunk stores: the window's
 * paragraphs joined with "\n\n" and their lines with "\n", normalised the
 * way `flush` normalises the stored text. Before a paragraph is added to a
 * non-empty window, the window is flushed when that joined text plus "\n\n"
 * plus the new paragraph would exceed the cap, so a multi-paragraph window
 * never overshoots. A single paragraph longer than the cap lands in a
 * window on its own (paragraphs are never split).
 *
 * Chunk ids are `l<startLine>` — the 1-based line number, in the
 * LF-normalised file, of the window's first non-blank line — so ids are
 * stable across loads for unchanged files, and citations
 * `[S:src#l123@hash]` validate through the existing validator (each chunk
 * carries its own sha256, exactly as in markdown mode). The heading field
 * is the window's first line trimmed (a hint for the reader; matched by
 * `search_text` as a haystack like any heading).
 */
export function chunkParagraphs(sourceId: string, text: string): Chunk[] {
  // CRLF-normalised but NOT trimmed: `normalise` would trim leading blank
  // lines away and shift every l<startLine> id off the file's real line
  // numbers, breaking citations into lines the reader cannot find. Only the
  // line endings are normalised; the first content line keeps its number.
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const chunks: Chunk[] = [];

  // Pass 1: split the lines into paragraphs, each with the 0-based index of
  // its first line. A paragraph is a maximal run of non-blank lines.
  const paragraphs: Array<{ startLine: number; lines: string[] }> = [];
  let current: { startLine: number; lines: string[] } | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") {
      current = null; // blank lines separate paragraphs, never chunk content
      continue;
    }
    if (current === null) {
      current = { startLine: i, lines: [lines[i]] };
      paragraphs.push(current);
    } else {
      current.lines.push(lines[i]);
    }
  }

  /** Line index (0-based) of the current window's first paragraph's first line. */
  let windowStart = -1;
  /** Paragraphs of the current window. */
  let windowParas: Array<{ startLine: number; lines: string[] }> = [];
  /** The window's stored text so far: paragraphs joined with "\n\n" (untrimmed). */
  let windowText = "";

  const flush = (): void => {
    if (windowStart === -1) return;
    const stored = normalise(windowText);
    chunks.push({
      sourceId,
      chunkId: `l${windowStart + 1}`,
      heading: windowParas[0].lines[0].trim(),
      text: stored,
      sha256: crypto.createHash("sha256").update(stored, "utf-8").digest("hex"),
    });
    windowStart = -1;
    windowParas = [];
    windowText = "";
  };

  // Pass 2: pack paragraphs greedily into windows. The cap check measures
  // the same joined text the chunk will store ("paragraphs joined with
  // \n\n, lines joined with \n, normalised"), so a window that passes the
  // check stores at most that many characters.
  for (const para of paragraphs) {
    const paraText = para.lines.join("\n");
    if (windowStart !== -1) {
      // Would the window plus this paragraph exceed the cap as stored?
      if (normalise(`${windowText}\n\n${paraText}`).length > PARAGRAPH_CHUNK_CHAR_CAP) flush();
    }
    if (windowStart === -1) {
      // Empty window (or flush() just closed it): this paragraph starts it.
      // A paragraph longer than the cap still starts a window — alone, since
      // anything added after it would exceed the cap and flush first.
      windowStart = para.startLine;
      windowParas = [para];
      windowText = paraText;
    } else {
      windowParas.push(para);
      windowText += `\n\n${paraText}`;
    }
  }
  flush();

  return chunks;
}

interface RawSource {
  id: string;
  title?: string;
  licence?: string;
  attribution?: string;
  path: string;
  edition?: unknown;
  version?: unknown;
  url?: unknown;
  retrieved?: unknown;
  sha256?: unknown;
  lastLine?: unknown;
  form?: unknown;
  notes?: unknown;
  chunking?: unknown;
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
 * True when the workspace profile's `registry` array carries the
 * `source-library` entry — the same opt-in that registers the server. Only
 * the object form `{ id: "source-library", ... }` (what profileCorpusRoots
 * reads) counts; a bare registry string does not opt a workspace in. An
 * absent, unreadable or invalid .workspace-profile.json means false — callers
 * (doctor) must never throw on a bad profile.
 */
export function profileHasSourceLibrary(workspaceRoot: string): boolean {
  let profile: unknown;
  try {
    profile = JSON.parse(fs.readFileSync(path.join(workspaceRoot, ".workspace-profile.json"), "utf-8"));
  } catch {
    return false; // absent or unreadable profile — not opted in
  }
  const entries = (profile as { registry?: unknown[] })?.registry;
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === "source-library");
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
  const index: CorpusIndex = { sources: {}, warnings: [], integrity: [] };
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

      const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
      const meta: SourceMeta = {
        id: s.id,
        title: typeof s.title === "string" ? s.title : s.id,
        licence: typeof s.licence === "string" ? s.licence : "",
        attribution: typeof s.attribution === "string" ? s.attribution : "",
        path: s.path,
        // Catalogue fields (spec §3.5 item 4): optional, kept as catalogued.
        edition: str(s.edition),
        version: str(s.version),
        url: str(s.url),
        retrieved: str(s.retrieved),
        sha256: str(s.sha256),
        lastLine: typeof s.lastLine === "number" && Number.isFinite(s.lastLine) ? s.lastLine : undefined,
        form: s.form === "read-log" ? "read-log" : "full-text",
        notes: str(s.notes),
        // The default ("markdown") is left ABSENT, not written: catalogue
        // entries are compared with deepStrictEqual by existing tests, so a
        // markdown source's entry must stay byte-for-byte as it was before
        // v0.7.9. Only the opted-in paragraph mode carries the key — set by
        // conditional spread, never as an undefined-valued key (deepStrictEqual
        // fails on an extra key even when its value is undefined).
        ...(s.chunking === "paragraphs" ? { chunking: "paragraphs" as const } : {}),
      };

      // Chunking mode (v0.7.9): only "markdown" and "paragraphs" are known.
      // An absent, null or non-string value means the default ("markdown",
      // byte-for-byte unchanged behaviour). Anything else is a catalogue
      // error: warn and skip the source — never index it under a guessed
      // mode, never crash the load.
      if (s.chunking !== undefined && s.chunking !== null && s.chunking !== "markdown" && s.chunking !== "paragraphs") {
        warn(`source-library: ${owner}: source ${JSON.stringify(s.id)} has an unknown chunking value ${JSON.stringify(String(s.chunking))} — expected "markdown" or "paragraphs" — skipped`);
        continue;
      }

      // Whole-file bytes: the catalogue's sha256 pins the file as retrieved
      // (owner rules §4), not any chunk hash.
      const bytes = fs.readFileSync(docPath);

      // At load, a `sha256` that does not match the file's bytes adds a
      // warning naming the source id (spec §3.5 item 4; spec test 14 feeds
      // these warnings to doctor). The warning carries no absolute path.
      if (meta.sha256 !== undefined) {
        const actual = crypto.createHash("sha256").update(bytes).digest("hex");
        if (actual !== meta.sha256.toLowerCase()) {
          warn(`source-library: source ${JSON.stringify(s.id)} sha256 mismatch: the file no longer matches its catalogue entry (${actual.slice(0, 8)}… on disk, catalogue says ${meta.sha256.slice(0, 8)}…)`);
          // Structured record of the same mismatch: doctor FAILs from this
          // list, never by matching the warning's text (owner rules §3).
          index.integrity!.push({ sourceId: s.id, expected: meta.sha256.toLowerCase(), actual });
        }
      }

      if (meta.form === "read-log") {
        // A read-log source NEVER returns stored text (spec §3.5 item 4;
        // spec test 13): where the licence forbids copying, the file holds
        // only the reader's own notes and passage locations. It is indexed
        // with NO chunks — its hits (from search_text over the notes the
        // catalogue itself carries) carry location and notes only, marked
        // `form: "read-log"` with an empty excerpt.
        index.sources[s.id] = { meta, chunks: {} };
        sourceOwner.set(s.id, owner);
        continue;
      }

      const chunks: Record<string, Chunk> = {};
      const chunker = meta.chunking === "paragraphs" ? chunkParagraphs : chunkMarkdown;
      for (const chunk of chunker(s.id, bytes.toString("utf-8"))) {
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
// Unicode tokenizer (spec §3.5 item 1), then BM25 (k1 = 1.5, b = 0.75;
// ties broken by sourceId, then chunkId), then exact-phrase search.
// ---------------------------------------------------------------------------

const BM25_K1 = 1.5;
const BM25_B = 0.75;

/**
 * Hand-rolled-code justification (owner rules §3, required in writing):
 *
 * What was checked: the platform's own word segmentation and normalisation.
 * The spec (§3.5 item 1) says: "Words come from `Intl.Segmenter` with
 * `{ granularity: "word" }`, keeping segments where `isWordLike` is true",
 * "Normalisation uses `String.prototype.normalize` (NFC for the stored form,
 * NFKD for the folded form)", "Each word is indexed in both its NFC form and
 * its folded form", and the only custom code is "Folding: NFKD, then
 * removing `\p{M}` combining marks, then lower-casing" — "Why it is needed:
 * neither `Intl.Segmenter` nor `normalize` removes diacritics. Native
 * alternative considered: `Intl.Collator` with `sensitivity: "base"`
 * compares strings without diacritics but produces no index key, so it
 * cannot drive BM25 term lookup."
 *
 * Why the old ASCII tokenizer falls short: the prior art's
 * `text.toLowerCase().match(/[a-z0-9]+/g)` (spec: "The problem: `tokenize`
 * … keeps only `[a-z0-9]`. A heading such as "naïve-café" is indexed as
 * `na ve caf`, and Chinese or Coptic text yields no tokens at all.").
 *
 * What this extends rather than reimplements: word BREAKS come entirely from
 * the platform's `Intl.Segmenter` (native first, owner rules §3); only the
 * diacritic fold — a four-step string transform — is written here, because
 * the spec measured and found no platform API that produces a foldable
 * index key. This is retrieval only and drives no decision. No new
 * dependency: `Intl.Segmenter` is built into Node (measured on the gate's
 * Node 24.21.0 and Node 20.12.2, spec §3.5 item 1).
 */

/** One reusable segmenter: word granularity, root locale (locale-neutral). */
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });

/** Segments text into word-like segments, per Intl.Segmenter. */
export function segmentWords(text: string): string[] {
  const words: string[] = [];
  for (const seg of WORD_SEGMENTER.segment(text)) {
    if (seg.isWordLike) words.push(seg.segment);
  }
  return words;
}

/**
 * Fold a word to its accent-less key form (spec §3.5 item 1, the only
 * custom code): NFKD, remove \p{M} combining marks, lower-case.
 */
export function foldWord(word: string): string {
  return word.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Tokenize text into index keys: every word-like segment in BOTH its NFC
 * form (lower-cased, as the prior art's ASCII tokenizer did) and its folded
 * form (spec §3.5 item 1: "Each word is indexed in both its NFC form and its
 * folded form"), so "cafe", "Café" and "café" all find the same chunk. Each
 * ASCII word yields exactly one token, exactly as in the original BM25
 * tokenizer. Query tokenization uses the same function, so an accented
 * query term matches its unaccented index key and vice versa.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const word of segmentWords(text)) {
    const nfc = word.normalize("NFC").toLowerCase();
    tokens.push(nfc);
    const folded = foldWord(nfc);
    // The folded form of an already-bare ASCII word equals its lower-cased
    // NFC form; indexing it twice would double its term frequency and skew
    // BM25. The folded form is added only when it really differs (diacritics).
    if (folded !== nfc) tokens.push(folded);
  }
  return tokens;
}

export function searchCorpus(index: CorpusIndex, query: string, limit: number): Chunk[] {
  const trimmed = query.trim();
  if (trimmed === "") return [];

  const allChunks: Chunk[] = [];
  for (const source of Object.values(index.sources)) {
    for (const chunk of Object.values(source.chunks)) allChunks.push(chunk);
  }
  if (allChunks.length === 0) return [];

  // Precompute per-chunk term frequencies and document lengths. Only the
  // chunk body (`chunk.text`) is indexed, as in the original BM25 (spec test
  // 16: "ASCII results are unchanged from the original BM25") — indexing the
  // heading too would change term frequencies and document lengths for every
  // chunk. A heading-only word is found by `searchText` instead, which
  // matches the heading and the body as separate haystacks.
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

// ---------------------------------------------------------------------------
// Exact-phrase search (spec §3.5 item 2, tests 15 and 17).
// ---------------------------------------------------------------------------

export interface TextHit {
  sourceId: string;
  chunkId: string;
  heading: string;
  excerpt: string;
  sha256: string;
  citation: string;
  licence: string;
  attribution: string;
  /** `full-text` | `read-log` (spec §3.5 item 4). */
  form: SourceForm;
  /** The source's catalogue entry (spec §3.5 item 2: "Every hit returns its citation and catalogue entry"). */
  catalogue: CatalogueEntry;
  /** For read-log hits: the reader's notes (never stored text). */
  notes?: string;
  /** For read-log hits: where in the work the notes point (path + lastLine). */
  location?: string;
}

/** A source's catalogue entry (spec §3.5 item 4): the fields sources.json carries. */
export interface CatalogueEntry {
  id: string;
  title: string;
  licence: string;
  attribution: string;
  path: string;
  edition?: string;
  version?: string;
  url?: string;
  retrieved?: string;
  sha256?: string;
  lastLine?: number;
  form: SourceForm;
  notes?: string;
  /** `markdown` | `paragraphs` (v0.7.9); absent from pre-0.7.9 entries. */
  chunking?: SourceChunking;
}

/** The catalogue entry for a source, as every hit and `catalogue()` reports it. */
export function catalogueEntry(meta: SourceMeta): CatalogueEntry {
  return {
    id: meta.id,
    title: meta.title,
    licence: meta.licence,
    attribution: meta.attribution,
    path: meta.path,
    edition: meta.edition,
    version: meta.version,
    url: meta.url,
    retrieved: meta.retrieved,
    sha256: meta.sha256,
    lastLine: meta.lastLine,
    form: meta.form,
    notes: meta.notes,
    // Only the opted-in paragraph mode carries the key (conditional spread):
    // a markdown source's entry keeps exactly the pre-0.7.9 keys, because
    // deepStrictEqual fails on an extra `chunking: undefined` key too.
    ...(meta.chunking === "paragraphs" ? { chunking: "paragraphs" as const } : {}),
  };
}

/**
 * A `read-log` source's hits (spec §3.5 item 4; spec test 13): where the
 * licence forbids copying, the source holds the reader's own notes and
 * passage locations, never stored text. Its file is NOT indexed (no chunks),
 * so a hit never carries an excerpt; instead it carries the location (the
 * catalogued path, plus `lastLine` when set) and the reader's notes, marked
 * `form: "read-log"`. Matched literally against the title and notes, the
 * same NFC + folded matching search_text uses for chunks.
 */
function readLogHit(meta: SourceMeta, needleNfc: string, needleFolded: string): TextHit | null {
  const haystacks = [meta.title, meta.notes ?? ""];
  for (const raw of haystacks) {
    const nfc = raw.normalize("NFC").toLowerCase();
    if (nfc.includes(needleNfc) || (needleFolded !== "" && foldWord(nfc).includes(needleFolded))) {
      const location = meta.lastLine !== undefined ? `${meta.path}:${meta.lastLine}` : meta.path;
      return {
        sourceId: meta.id,
        chunkId: "",
        heading: meta.title,
        excerpt: "", // never stored text (spec test 13)
        sha256: "",
        citation: `[S:${meta.id}]`,
        licence: meta.licence,
        attribution: meta.attribution,
        form: "read-log",
        catalogue: catalogueEntry(meta),
        notes: meta.notes ?? "",
        location,
      };
    }
  }
  return null;
}

/**
 * Exact-phrase search over the index (spec §3.5 item 2: "A new tool,
 * `search_text(phrase, limit)`: case-insensitive, NFC-normalised, a literal
 * substring over chunk text, also matched against the folded form. Every
 * hit returns its citation and catalogue entry."). A literal substring
 * match — never a regex, no wildcards. Matching happens per chunk, so a
 * phrase can never match across a chunk boundary. The heading and the body
 * are matched as separate haystacks, so a phrase never spans the heading
 * line and the body (a heading-only word — spec test 16: 'a heading "Café"
 * is found by "cafe"' — is still found, through the heading haystack). Each
 * haystack is tested in its NFC form (lower-cased) and in its folded form;
 * the phrase is folded the same way for the second pass, so "cafe" finds
 * "Café" and vice versa. Hits are ordered by sourceId then chunkId
 * (deterministic, like BM25's tie-break).
 */
export function searchText(index: CorpusIndex, phrase: string, limit: number): TextHit[] {
  const trimmed = phrase.trim();
  if (trimmed === "") return [];
  // Whitespace normalisation (issue #183): a phrase whose words are joined by
  // a single space must also match source text where those words are split by
  // a line break, an indent or repeated spaces — wrapped plain-text sources
  // (Gutenberg texts, hard-wrapped markdown) routinely break lines
  // mid-sentence. Both the phrase and every haystack are normalised — each
  // run of whitespace collapsed to one space — BEFORE the existing NFC and
  // folded substring passes, so those passes are unchanged for text already
  // carrying single spaces. Only the MATCH is normalised: the stored chunk
  // text, the excerpt and the sha256 stay byte-for-byte as loaded, so
  // citations still validate. Per-chunk haystacks mean a phrase still never
  // matches across a chunk boundary.
  const ws = (s: string): string => s.replace(/\s+/g, " ").trim();
  const needle = ws(trimmed);
  const needleNfc = needle.normalize("NFC").toLowerCase();
  const needleFolded = foldWord(needle);

  const haystackMatch = (haystackRaw: string): boolean => {
    const haystackNfc = ws(haystackRaw).normalize("NFC").toLowerCase();
    return haystackNfc.includes(needleNfc) || (needleFolded !== "" && foldWord(haystackNfc).includes(needleFolded));
  };

  const hits: TextHit[] = [];
  const sourceIds = Object.keys(index.sources).sort();
  for (const sourceId of sourceIds) {
    const source = index.sources[sourceId];
    // A read-log source never returns stored text (spec §3.5 item 4): it has
    // no chunks, so only its title/notes haystacks are matched, and a hit
    // carries location and notes only, with an empty excerpt.
    if (source.meta.form === "read-log") {
      const hit = readLogHit(source.meta, needleNfc, needleFolded);
      if (hit) {
        hits.push(hit);
        if (hits.length >= Math.max(0, limit)) return hits;
      }
      continue;
    }
    const chunkIds = Object.keys(source.chunks).sort();
    for (const chunkId of chunkIds) {
      const chunk = source.chunks[chunkId];
      // Headings are matched by search_text as a separate haystack (never across the heading/body boundary); BM25 stays on chunk.text so ASCII ranking is unchanged — lead ruling 2026-11-02, pending owner approval (spec §3.5 item 2 says "chunk text"; spec test 16 needs a heading found by "cafe").
      const matched = haystackMatch(chunk.heading) || haystackMatch(chunk.text);
      if (!matched) continue;
      hits.push({
        sourceId: chunk.sourceId,
        chunkId: chunk.chunkId,
        heading: chunk.heading,
        excerpt: chunk.text,
        sha256: chunk.sha256,
        citation: `[S:${chunk.sourceId}#${chunk.chunkId}@${chunk.sha256.slice(0, 8)}]`,
        licence: source.meta.licence,
        attribution: source.meta.attribution,
        form: "full-text",
        catalogue: catalogueEntry(source.meta),
      });
      if (hits.length >= Math.max(0, limit)) return hits;
    }
  }
  return hits;
}
