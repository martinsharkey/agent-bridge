/**
 * agent-bridge server/src/source-library/validator.ts
 *
 * Citation parser and deterministic grounding validator for the source
 * library. Citation format `[S:<sourceId>#<chunkId>@<8 hex>]`, the
 * `[UNVERIFIED]` marker and its counting, uncited-sentence detection.
 *
 * Ported from the approved prior art (issue #79 stage 2, spec §3.5):
 * `validator.ts` (whole file) with product-specific doc references dropped
 * and behaviour unchanged.
 */

import type { CorpusIndex } from "./corpus.js";

export type CitationStatus = "pass" | "unknown_source" | "missing_chunk" | "stale_hash";

export interface Citation {
  raw: string;
  sourceId: string;
  chunkId: string;
  hashPrefix: string;
}

export interface ValidationResult {
  ok: boolean;
  citations: Array<Citation & { status: CitationStatus }>;
  unverifiedCount: number;
  uncitedSentences: string[];
}

/** Unverified marker (exactly `[UNVERIFIED]`). */
const UNVERIFIED_MARKER = "[UNVERIFIED]";

/**
 * Citation marker: `[S:<sourceId>#<chunkId>@<hashPrefix>]` where sourceId and
 * chunkId may contain any characters except `#`, `@` and `]`, and hashPrefix
 * is exactly 8 lowercase hexadecimal digits. sourceId/chunkId may be empty.
 * Global — for matchAll() iteration only.
 */
const CITATION_RE = /\[S:([^#\]@]*)#([^#\]@]*)@([0-9a-f]{8})\]/g;

/**
 * Non-global twin of CITATION_RE for per-sentence containment tests.
 * A global regex carries lastIndex state across .test() calls, which makes
 * containment checks skip citations on the same line; a fresh non-global
 * regex has no such state.
 */
const CITATION_CONTAINS_RE = /\[S:[^#\]@]*#[^#\]@]*@[0-9a-f]{8}\]/;

/** Split into sentences on `(?<=[.!?])\s+`. */
const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+/;

/** Leading `<Label>:` field prefix — a short word or phrase ending in a colon. */
const LABEL_PREFIX_RE = /^\s*[A-Za-z][A-Za-z0-9 _-]*:/;

export function parseCitations(text: string): Citation[] {
  const citations: Citation[] = [];
  for (const m of text.matchAll(CITATION_RE)) {
    citations.push({
      raw: m[0],
      sourceId: m[1],
      chunkId: m[2],
      hashPrefix: m[3],
    });
  }
  return citations;
}

/** Count occurrences of the exact `[UNVERIFIED]` marker in the text. */
function countUnverified(text: string): number {
  let count = 0;
  let i = text.indexOf(UNVERIFIED_MARKER);
  while (i !== -1) {
    count += 1;
    i = text.indexOf(UNVERIFIED_MARKER, i + UNVERIFIED_MARKER.length);
  }
  return count;
}

export function validateText(text: string, index: CorpusIndex): ValidationResult {
  const citations = parseCitations(text).map((c): Citation & { status: CitationStatus } => {
    const source = index.sources[c.sourceId];
    if (!source) return { ...c, status: "unknown_source" };
    const chunk = source.chunks[c.chunkId];
    if (!chunk) return { ...c, status: "missing_chunk" };
    if (chunk.sha256.slice(0, 8) !== c.hashPrefix) return { ...c, status: "stale_hash" };
    return { ...c, status: "pass" };
  });

  const uncitedSentences: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) continue; // markdown heading
    if (trimmed.startsWith("---")) continue; // separator
    if (LABEL_PREFIX_RE.test(trimmed)) continue; // `<Label>:` field line
    for (const sentence of trimmed.split(SENTENCE_SPLIT_RE)) {
      const s = sentence.trim();
      if (s === "") continue;
      if (s.includes(UNVERIFIED_MARKER)) continue;
      if (CITATION_CONTAINS_RE.test(s)) continue;
      uncitedSentences.push(s);
    }
  }

  // ok is true only when every citation passes AND there are no uncited
  // sentences (a claim is either cited or [UNVERIFIED]).
  return {
    ok: citations.every((c) => c.status === "pass") && uncitedSentences.length === 0,
    citations,
    unverifiedCount: countUnverified(text),
    uncitedSentences,
  };
}
