# source-library

A local, searchable library of the source texts a workspace quotes or relies on, so every quotation and claim is checked against the stored text, never against model recall. Source code lives here; the source texts, read logs and `sources.json` belong to each workspace.

## What it does

- **BM25 search** (`query_corpus`) over heading-chunked markdown, with a Unicode tokenizer (`Intl.Segmenter` + NFC/folded forms) so accented and Han text is retrievable.
- **Exact-phrase search** (`search_text`): a literal, case-insensitive, NFC substring over chunk text (and the folded form), never across chunk boundaries. Every hit returns its citation and the source's catalogue entry.
- **Citations** in the form `[S:<sourceId>#<chunkId>@<8 hex>]`, validated deterministically by `validate_handback`; `record_handback` refuses `Outcome: COMPLETED` when validation fails.
- **A tamper-evident ledger** at `<workspace>/.agent-bridge/source-library/ledger.jsonl` (hash-chained; `verify_ledger` checks it).
- **A catalogue** (`catalogue`) listing every source's entry: id, title, licence, attribution, path, edition, version, url, retrieved, sha256, lastLine and form (`full-text` | `read-log`).
- **Read logs**: a `read-log` source — where the licence forbids copying the text — is never indexed and never returns stored text; its hits carry only its location and the reader's notes.
- **Citing a read-log source**: a read-log source has no stored text to hash-check, so a sentence that relies on one carries `[UNVERIFIED]`, and the read-log entry can be named in the handback notes. A bare `[S:<id>]` does not count as grounding (validator.ts unchanged); accepting it as grounding is a possible later spec change that needs the owner's approval.
- **Meaning search is an open gap**: `search_meaning` is registered but returns `{ gap: "meaning search not built: needs the owner's embedding decision (hot-load Tasks 7–10)" }`. No model is chosen here.

## Opt-in

The server is optional at runtime: a workspace registers it only by listing the entry in its `.workspace-profile.json`:

```json
{
  "registry": [
    { "id": "source-library", "roots": ["sources/corpus"] }
  ]
}
```

The `roots` array names workspace-relative corpus directories; each must resolve inside the workspace. The entry is the opt-in — no entry, no server, no roots. It never joins the default tools list.

Corpus roots hold a `sources.json` (an array, or `{ "sources": [...] }`) whose entries are, minimally:

```json
{
  "id": "example-1",
  "title": "An Example Edition",
  "licence": "CC0-1.0",
  "attribution": "Public domain",
  "path": "doc.md",
  "edition": "2nd",
  "version": "1900-01-01 printing",
  "url": "https://example.org/doc",
  "retrieved": "2026-01-01",
  "sha256": "<hex of the whole file>",
  "lastLine": 412,
  "form": "full-text",
  "notes": "optional; for read-log sources, the reader's notes"
}
```

A `sha256` that no longer matches the file's bytes is reported as a load warning and FAILs `agent-bridge doctor` (only in workspaces with the `source-library` registry entry).

## Tool reference

| Tool | What it does |
|---|---|
| `query_corpus(query, limit)` | BM25 search over heading chunks; each hit carries its citation and catalogue entry. |
| `search_text(phrase, limit)` | Exact-phrase search (literal, case-insensitive, diacritic-folded); every hit carries its citation and catalogue entry. |
| `search_meaning(query)` | Returns the meaning-search open-gap object. |
| `catalogue()` | Lists every source's catalogue entry; reports the same gap. |
| `validate_handback(text)` | Validates every `[S:...]` citation; counts `[UNVERIFIED]`. |
| `record_handback(taskId, text)` | Records a handback in the ledger; refuses `Outcome: COMPLETED` on failed validation. |
| `verify_ledger()` | Verifies the hash-chained ledger. |

The server runs with `node`, started as `node <build>/source-library/index.js --workspace ${workspace}`. It is built by `npm run setup` from the bridge's own `server` build (no second `node_modules`, no new dependencies). Its self-test runs only in the bridge's dev-workspace gate, never as part of an install or update.
