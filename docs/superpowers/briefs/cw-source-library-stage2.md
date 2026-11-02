# Brief: #79 stage 2, the source library (worker)

Spec: `docs/superpowers/specs/2026-10-31-creative-writing-bundle.md` §3.5 (approved by the owner, 2026-10-31) and §4 tests 12-21. Read both in full before writing code. Where this brief and the spec differ, the spec wins; report the difference.

Branch `feat/source-library-v077`, off the v0.7.7 tag. Work only in this worktree.

## Rules for this work

- No agent-bridge tests run on the worker's or lead's machine (owner ruling, 2026-11-01). Write the tests; the bridge lead runs them on the release gate. For each test, the report states why it would fail before the change and why the change makes it pass.
- No new dependency. The server builds against agent-bridge's own `@modelcontextprotocol/sdk` and `zod` (zod 4 usage, as in `server/src`). Nothing is added to any `package.json`.
- No customer or workspace names, paths or texts in code, tests, comments or docs. Test data is invented and generic.
- Plain commands only. Commit only after the lead's "validated", by explicit path.

## Prior art

The approved route rebuilds innovox-evidence (agenticsquadtemplate @ `21005db`). A read-only copy of that folder is in the requesting workspace at `tmp/prior-art-21005db/.bob/mcp-servers/innovox-evidence/`. Read every line of `src/index.ts`, `src/corpus.ts`, `src/validator.ts` and `src/ledger.ts`, plus `package.json` and `tsconfig.json`, before porting. Don't read the vault or evidence-pack parts for reuse: they are excluded (spec §3.5 "What is not carried over"). Record each file read with its line count in the report.

Port, don't paste: the port uses generic names, takes its roots and ledger path from configuration, and carries no product-specific code.

## Layout

- Server source: `server/src/source-library/` (TypeScript, compiled by the existing `server` build, so no second `node_modules`). Entry point: `server/src/source-library/index.ts`, taking `--workspace <dir>`.
- Registry entry: `registry/source-library/manifest.json` (id, version, description, toolCount, runtime `node`, source, dataPath `.agent-bridge/source-library`, startArgs `--workspace ${workspace}`, tools) and `registry/source-library/README.md`. Add a row to the "Current entries" table in `registry/README.md`.
- Tests: `test/source-library-*.test.ts`, using a temporary workspace under the repo's git-ignored `tmp/`, as the cw tests do.

Conditions from the bridge lead (2026-11-02):
1. The server is optional at runtime. It is always built, but it is registered or started only when the workspace's profile (or policy) opts in with a `source-library` registry entry; it never joins the default tools list.
2. Its self-test runs only in the bridge's dev-workspace gate, never as part of an install or update (the same rule as #142).

## Steps (one report per step; the lead validates each before the next)

**Step A: the port (spec tests 18, 19, 20).**
- Heading chunker with fence handling, slug-path chunk ids and per-chunk sha256 (`corpus.ts:62-152`).
- Corpus-root loader: `sources.json` (an array or `{sources}`), relative paths only, no `..`, no symlinks, first duplicate id wins with a warning (`corpus.ts:235-295`). Roots come from the workspace profile's registry entry `{ "id": "source-library", "roots": [...] }`; a root that resolves outside the workspace is skipped with a warning.
- BM25 (k1 1.5, b 0.75, deterministic tie-break) with the ORIGINAL tokenizer for now (`corpus.ts:331-394`).
- Citation format `[S:<source>#<chunk>@<8 hex>]`, the validator, `[UNVERIFIED]` counting (`validator.ts`).
- Hash-chained ledger with lock, verify and canonical JSON at `<ws>/.agent-bridge/source-library/ledger.jsonl`; payload capture and mode from configuration (`ledger.ts`).
- MCP tools `query_corpus`, `validate_handback`, `record_handback`, `verify_ledger` with generic names and descriptions (`index.ts:126-270`).
- Tests: 18 (roots and loader rejections), 19 (citations), 20 (ledger), as ports of the original behaviour.

**Step B: Unicode tokenizer and exact-phrase search (spec tests 16, 17).**
- Replace the tokenizer with `Intl.Segmenter` word segmentation plus NFC and folded (NFKD, `\p{M}` removed, lower-case) forms, exactly as spec §3.5 item 1. The written justification goes in the code comment.
- `search_text(phrase, limit)`: a literal, case-insensitive, NFC substring over chunk text, also matched against the folded form; never across chunk boundaries. Every hit returns its citation and catalogue entry.
- Clarification (lead ruling 2026-11-02, pending owner approval): headings are matched by `search_text` as a separate haystack, never across the heading/body boundary; BM25 stays on `chunk.text`, so ASCII ranking is unchanged (spec test 16). The spec gets the same line when this branch is rebased onto stage 1.

**Step C: catalogue, read logs, meaning gap, registry (spec tests 12, 13, 14, 15, 21).**
- `sources.json` fields `edition`, `version`, `url`, `retrieved`, `sha256`, `lastLine`, `form` (`full-text` | `read-log`). A sha256 mismatch is a warning in the index; `doctor` reports it as FAIL.
- A `read-log` source never returns stored text, only its location and notes.
- `search_meaning` is registered and returns the open-gap object from spec §3.5 item 5; `catalogue()` reports the same gap.
- Manifest, README and registry README row; `npm run setup` builds it.

## Report (each step)

Files changed with file:function; each spec test number with its test name, why it fails before and why it passes after; any spec ambiguity found; the prior-art lines each part was ported from.
