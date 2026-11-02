# Creative-writing bundle — spec (agent-bridge, issue #79)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Status:** draft for lead review. No code until bob-briefcase approves this spec and the owner rules on every item marked **NEEDS OWNER**.
**Issue:** [#79](https://github.com/martinsharkey/agent-bridge/issues/79).
**Author:** the lead seat of a creative-writing workspace. **Implementation:** that workspace's Zoo, on branch `feat/creative-writing-bundle` from `origin/feat/v067`.

## 1. Purpose

A writing workspace has one lead seat (prose, canon, style) and one worker seat (mechanical work only: renames, builds, sweeps). This bundle gives any such workspace, opt-in:

1. a starter worker policy that keeps the worker to mechanical work;
2. pinned entries for the tools a manuscript build needs;
3. a local, searchable library of the source texts the writing quotes or relies on, so every quotation and claim is checked against the stored text, never against model recall.

**The owner's words (2026-10-31, directly to the requesting workspace's lead):**
- "All of the source texts we used need to be stored in a local rag as per the agent-bridge rules."
- "Anything we've use such as gospels and texts to reference need to be stored locally to avoid hallucinations."

Owner rules §4–§5 (`rules/owner-rules.md`) apply in full to the source library: RAG first, search by meaning and by exact text, catalogue each source with version, licence and sha256, keep a read log where the licence forbids copying, and prove each addition with a query seen failing first.

**No content in agent-bridge.** Manuscripts, canon, source texts and their catalogue live in the workspace. agent-bridge ships only mechanism, schema and invented test data. No book, character, author or path names.

## 2. What exists today (read, not grepped)

Read in full on `origin/feat/v067` @ the branch point: `extension/integrations.js`, `server/src/policy.ts`, `cli/agent-bridge.mjs` lines 200–300, `registry/README.md`, `registry/tools.json`, `registry/session-memory/{README.md,manifest.json}`, `integrations/README.md`, `integrations/backlog-md/1.55/{install.json,README.md}`, `docs/superpowers/briefs/v067-bundle.md`, `test/noliterals.test.ts`.

| Need | Today | Gap |
|---|---|---|
| Bundle with no host extension | Bundles install either as a host bundle (doorbell, keyed by the host extension's version) or riding along with a `workspace_tools` entry (`installWorkspaceTools`, `TOOL_TO_HOST`). | A bundle named in `profile.bundles` that is not a host and not attached to a tool is never installed. |
| Starter policy | `installBundle` kinds: `files`, `modes`, `documents`, `configKeys` (YAML), `mcpTimeout`. | No JSON per-key merge. A whole-file `files` copy of `policy.json` would clash with `init`, which also writes `policy.json` (handles, workspace name), so the next run would report it `owner-edited` and stop updating. |
| Build tools | `registry/tools.json` supports `install: "npm"` only. | pandoc and python3 are not npm packages. |
| Source library | `registry/session-memory`: hash embeddings (`hash-v1`), chunked notes. Its README: "This is not a document corpus index… use a dedicated server." | **Open gap (owner rules §4):** no registry server searches a corpus by meaning. Meaning search (hot-load plan Tasks 7–10) is not built: "They need the owner's approval for new dependencies" (`briefs/v070-hot-load.md:14`). |

## 3. Design

### 3.1 Workspace bundles (opt-in)

- New bundle folder `integrations/creative-writing/1.0/` with `install.json` (`"schemaVersion": 1`, `"host": "creative-writing"`, `"kind": "workspace"`) and `README.md`, following the integrations README schema where it applies.
- `installWorkspaceTools` also installs every `profile.bundles` entry whose bundle `install.json` has `"kind": "workspace"`, through `pickBundle` (newest version) and `installBundle` (opt-in check unchanged). Host bundles keep their current path.
- `doctor` already walks `profileBundles`; a test proves it reports the workspace bundle's items.

### 3.2 `policyKeys`: a per-key JSON merge into `.agent-bridge/policy.json`

New `install.json` kind, the JSON twin of `configKeys`:

```json
"policyKeys": { "template": "policy.template.json", "keys": ["workers.git", "workers.shell", "workers.commands.allow", "workers.commands.deny", "approvals.ownerOnly"] }
```

- **The two command lists are owned separately** (lead review, 2026-10-31), so a `deny` addition applies even when an `allow` addition in the same update is held.

- **Owned keys only.** The bundle never writes `lead`, `handles`, `workspace`, `owner`, `hosts`, `initHosts`, `interruptibleBy` or `lease`: seats come from the handshake and names from `init`, so the bundle names no seat (keeps `test/noliterals.test.ts` and `test/v069-no-seat-literal.test.ts` meaningful).
- **Same outcomes as `configKeys`:** `installed`, `up-to-date`, `updated`, `owner-edited` (the owner changed it: left alone), `deleted` (we wrote it, the owner removed it: stays removed), `held-for-owner`.
- **Tighten applies, loosen holds**, with the direction per key:
  - `workers.commands.deny`, `approvals.ownerOnly`: adding is tightening; removing is loosening.
  - `workers.commands.allow`: adding is **loosening**; removing is tightening.
  - `workers.git` (`none` < `commit-only` < `full`) and `workers.shell` (`plain-only` < `any`): moving right is loosening.
- **Held-for-owner notification: existing channels only.** `installBundle` takes an injected `notify` and `sendLead`. Workspace bundles are installed by `installWorkspaceTools`, whose only caller is the owner-run `init` (`cli/agent-bridge.mjs:232`), so there `notify` is a plain line on stderr naming the held key. The doorbell's `notifyOwner` (`extension/doorbell.js:46`, #55) is used only on a doorbell path, and none installs workspace bundles today. A bridge message tells the policy lead. Each hold is announced once per held value (its hash is kept in state). No new channel.
- **Validated before write, failing closed.** The merged result passes `validatePolicy`; if it fails, nothing is written and the item is `skipped` with the error. With no validator injected, nothing is written and every owned key is `skipped` ("no validator"). There is no unvalidated fallback.
- **doctor never writes `policy.json`.** Its bundle check reports `held-for-owner`, `skipped` and `deleted` policy items as WARN. State lives in `.agent-bridge/integrations/creative-writing.json` as for other bundles.
- Workspace only: no `~` or absolute paths (existing rule in `integrations.js`).

### 3.3 Starter policy — **approved by the owner, 2026-10-31**

The owner chose "Approve as listed (Recommended)" for the table below. On renames he chose "Text inside files only (Recommended)", so both `mv` and `git mv` are denied.

Generic prefixes only; a workspace adds its own script commands in its own `policy.json`.

| Key | Proposed | Reason |
|---|---|---|
| `workers.git` | `commit-only` | Worker commits its own edits on its own branch; push and merge stay lead-only (owner rules §7). |
| `workers.shell` | `plain-only` | Owner rules §7. |
| `workers.commands.allow` | `pandoc`, `git status`, `git diff`, `git log`, `git show`, `git grep`, `grep`, `ls`, `cat`, `wc`, `diff` | A manuscript build plus read-only sweeps. |
| `workers.commands.deny` | `git push`, `git merge`, `git rebase`, `git reset`, `git tag`, `git checkout`, `rm`, `rmdir`, `mv`, `git mv`, `curl`, `wget` | Destructive or outward-facing. Fetching sources is the lead's job (owner rules §5). The worker's renames are text-only (owner, 2026-10-31). |
| `approvals.ownerOnly` | empty | The owner delegated approval to the lead, 2026-10-30 (`policy.ts:70`). |

### 3.4 Registry tool entries: `install: "system"`

New install kind in `registry/tools.json`: the bridge **never installs, bundles or redistributes** a system tool (owner rules §3: no new dependency without approval). `doctor` runs `<command> --version`, compares with the pin's `minVersion`, and reports OK or WARN with the pin's `source` URL.

- **Opt-in.** `doctor` checks only the system tools the workspace lists in its profile's `workspace_tools`. A workspace that lists none gets no system-tool check. The `--version` runner is injected through `runDoctor`, so no test spawns a real binary.

- **Version extraction is parsing that drives a decision (owner rules §3).** The owner approved it on 2026-10-31, choosing "Approve parsing, versions and licence reasoning (Recommended)". That ruling covers this function, the floors pandoc 3.12 and python3 3.9, and the licence reasoning below. It is one small function, `systemToolVersion(stdout)`, that takes the first `major.minor[.patch]` on the first line, with its own tests over invented outputs. It is the only new parsing.
- **No new comparator.** The comparison reuses the existing `compareVersions` (`extension/updater.js:83`) on the extension side, or `cmpVersions` (`server/src/front-state.ts:33`) on the server side, whichever side `doctor` calls from. The implementer names which in the PR.
- **Licence:** the owner ruled that GPL-3.0 code stays out of the product. pandoc is GPL-2.0-or-later, and python3 is PSF-licensed. Neither is installed, bundled, linked or redistributed: the bridge only runs `--version` on a copy the user already has. No pandoc or python3 code enters agent-bridge, so neither licence reaches the product. This reasoning is recorded for the owner to confirm.

| id | minVersion | Licence | Source | Evidence |
|---|---|---|---|---|
| `pandoc` | 3.12 | GPL-2.0-or-later | https://github.com/jgm/pandoc | `COPYRIGHT` at https://raw.githubusercontent.com/jgm/pandoc/main/COPYRIGHT, read 2026-10-31: "With the exceptions noted below, this code is released under the [GPL], version 2 or later". Local: `pandoc --version` → 3.12.1. |
| `python3` | 3.9 | PSF-2.0 | https://www.python.org | Local: `python3 --version` → 3.9.6. Licence **to verify** from python.org before merge. |

The floors are the versions one machine reports, and the owner confirmed them on 2026-10-31.

### 3.5 Source library (stage 2, separate PR) — **approved by the owner, 2026-10-31**

**Owner rulings (2026-10-31):**
- The route: the owner chose "Yes, generalise innovox-evidence (Recommended)". `innovox-devref` is the same server.
- The scope: "local read populated with the sources i provided you with and agents adhering to workspace rulles", and this comes before any other work in the requesting workspace.

**Prior art, read in full (owner rules §2)**
- Repository and commit: agenticsquadtemplate @ `21005dbb69592cf32cedb10e4704eacf37534172` (2026-10-25), folder `.bob/mcp-servers/innovox-evidence/`. It is read-only and its code is not copied; stage 2 rebuilds it in this registry.
- Files read, every line, with sha256:

  | File | Lines | sha256 |
  |---|---|---|
  | `package.json` | 17 | `246bd6e0…` |
  | `tsconfig.json` | 15 | `032ef46f…` |
  | `src/index.ts` | 309 | `e5e9fba2…` |
  | `src/corpus.ts` | 394 | `82ab4ce5…` |
  | `src/validator.ts` | 123 | `d7fc7d7d…` |
  | `src/ledger.ts` | 256 | `18a14158…` |
  | `src/evidence-pack.ts` | 229 | `b98709fa…` |
  | `src/hooks/ledger-hook.ts` | 218 | `d1ab7285…` |

- `package-lock.json` was checked only for its two runtime versions (`@modelcontextprotocol/sdk` 1.32.1, `zod` 3.25.76), not read in full.

**What is reused, and from where**

| Part | Source @21005db | Change |
|---|---|---|
| Heading chunker with fence handling, slug-path chunk ids and per-chunk sha256 | `corpus.ts:62-152` | none |
| Corpus-root loader: `sources.json` (array or `{sources}`), relative paths only, no `..`, no symlinks, first duplicate id wins with a warning | `corpus.ts:235-295` | roots come from configuration (below); the plugin and vault discovery is dropped |
| BM25 (k1 1.5, b 0.75, deterministic tie-break) | `corpus.ts:331-394` | **new Unicode tokenizer** (below) |
| Citation format `[S:<source>#<chunk>@<8 hex>]`, the validator, `[UNVERIFIED]` counting | `validator.ts` (whole) | none |
| Hash-chained ledger with lock, verify and canonical JSON | `ledger.ts` (whole) | path `<ws>/.agent-bridge/source-library/ledger.jsonl`; payload capture from configuration, not an `INNOVOX_*` env var; `mode` from configuration |
| MCP tools `query_corpus`, `validate_handback`, `record_handback`, `verify_ledger` | `index.ts:126-270` | names and descriptions made generic |

**What is not carried over**
- `.bob/plugins` discovery and the brand profile (`index.ts:50-73`): product-specific.
- The customer vault (`corpus.ts:186-216`, `evidence-pack.ts` vault logic): product-specific.
- `ledger-hook.ts`: agent-bridge already journals tool calls (v0.7.0 journal), so a second hook would be a shadow tool.
- `export_evidence_pack`: deferred. It is not needed for a source library and can come later as its own item.

**Required changes**
1. **Unicode tokenizer, built on the platform's own segmenter (owner rules §3, native before custom).**
   - The problem: `tokenize` at `corpus.ts:334-336` keeps only `[a-z0-9]`. A heading such as "naïve-café" is indexed as `na ve caf`, and Chinese or Coptic text yields no tokens at all.
   - **Native first:**
     - Words come from `Intl.Segmenter` with `{ granularity: "word" }`, keeping segments where `isWordLike` is true.
     - Normalisation uses `String.prototype.normalize` (NFC for the stored form, NFKD for the folded form).
     - The reference is MDN, "Intl.Segmenter() constructor", https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/Segmenter/Segmenter. The page was last modified 2025-09-24 and was read 2026-10-31. It says `"word"`: "Split the input into segments at word boundaries, as determined by the locale", and its Japanese example segments a text with no spaces into words.
   - **Measured on the gate's runtimes on 2026-10-31,** with an invented Han string and an invented accented string:
     - Node 24.21.0 (ICU 78.3) and Node 20.12.2 (ICU 74.2) both give `天地玄黃宇宙洪荒` → `天地|玄黃|宇宙|洪荒`.
     - Both give `naïve-café and Ångström` → `naïve|café|and|Ångström` (re-measured on both versions on 2026-10-31).
     - So the full ICU word data is present on both gate versions.
   - **The only custom code:**
     - Folding: NFKD, then removing `\p{M}` combining marks, then lower-casing.
       - Why it is needed: neither `Intl.Segmenter` nor `normalize` removes diacritics.
       - Native alternative considered: `Intl.Collator` with `sensitivity: "base"` compares strings without diacritics but produces no index key, so it cannot drive BM25 term lookup.
     - Each word is indexed in both its NFC form and its folded form.
     - Han bigrams are a fallback only: they are used if test 16 shows the segmenter's word breaks are too coarse for retrieval. A single-character Han query that falls inside a two-character word is covered by `search_text` (substring).
   - The written justification above goes in the code comment as well.
   - The result: "cafe", "Café" and "café" all find the same chunk.
   - This is retrieval only and drives no decision. It is listed here because owner rules §3 count text matching.
2. **Exact-phrase search.**
   - A new tool, `search_text(phrase, limit)`: case-insensitive, NFC-normalised, a literal substring over chunk text, also matched against the folded form.
   - Every hit returns its citation and catalogue entry.
   - This is the "exact text" half of owner rules §4.
3. **Configuration, not hard-coding.**
   - Corpus roots are listed in the workspace's `.workspace-profile.json` registry entry (`{ "id": "source-library", "roots": ["<relative dir>"] }`). Each root must resolve inside the workspace; one that escapes is skipped with a warning.
   - The server takes `--workspace`, like `session-memory`.
4. **Catalogue fields.**
   - `sources.json` entries gain `edition`, `version`, `url`, `retrieved`, `sha256`, `lastLine` and `form` (`full-text` | `read-log`).
   - At load, a `sha256` that does not match the file is a warning in the index, and `doctor` reports it as FAIL.
   - A `read-log` source holds the reader's own notes and passage locations, never copyrighted text. Hits are marked `form: read-log`.
5. **Meaning search: an open gap.**
   - `search_meaning` is registered and returns `{ gap: "meaning search not built: needs the owner's embedding decision (hot-load Tasks 7–10)" }`.
   - `catalogue()` reports the same gap.
   - No model is chosen here.
6. **Dependencies: none new.**
   - The server builds against agent-bridge's own `@modelcontextprotocol/sdk` (^1.32.1) and `zod` (^4.6.7).
   - innovox-evidence locked `zod` 3.25.76, so input schemas follow the `zod` 4 usage already in `server/src`.
   - No second `node_modules`.
   - It is built by `npm run setup`.
7. **The registry entry.**
   - `registry/source-library/manifest.json` (runtime `node`, `startArgs` `--workspace ${workspace}`, `dataPath` `.agent-bridge/source-library`), a README following `registry/README.md`, and a self-test that uses a temporary workspace.
   - The README table in `registry/README.md` gets a row.

**Data stays in the workspace.**
- The source texts, read logs and `sources.json` belong to each workspace.
- agent-bridge ships only the server and invented test data.

## 4. Test list (each seen failing before its change)

**Stage 1 (this PR)**
1. A profile with `bundles: ["creative-writing"]` installs the workspace bundle through `installWorkspaceTools`; without it, nothing is written.
2. `policyKeys` fresh install writes only the owned keys into a missing `policy.json`; the result passes `validatePolicy`.
3. `policyKeys` into an existing `policy.json` written by `init` (handles, workspace) keeps every non-owned key byte-for-byte in value.
4. An owner-edited owned key is reported `owner-edited` and left alone.
5. An owned key the owner deleted is reported `deleted` and not rewritten.
6. Update adding a `deny` entry applies (`updated`); adding an `allow` entry is `held-for-owner`, calls the injected `notify` once, and sends one bridge message to the lead; a second run with the same held value announces nothing.
6a. With no validator injected, `policyKeys` writes nothing and reports every owned key `skipped`. `doctor` on an opted-in workspace leaves `policy.json` byte-identical.
7. Update moving `workers.git` from `commit-only` to `full` is `held-for-owner`; to `none` applies.
8. A template that would make `policy.json` invalid writes nothing and reports `skipped` with the validator's error.
9. `doctor` lists the workspace bundle's items and WARNs on a `deleted` item.
10. `install: "system"` is never installed; `doctor` reports OK at or above `minVersion`, WARN below it or when absent (injected `--version` runner, no real binaries).
10a. `systemToolVersion` returns the version from invented first lines (with and without a patch number, and with a leading program name), and `null` for output with no version.
11. The bundle folder contains no seat literal and passes `noliterals`, `v069-no-seat-literal`, `client-terms` and `scripts/sweep-hardcoding.mjs`.

**Stage 2 (later PR)**
12. A query for a passage not yet indexed returns nothing; after adding the source it returns the passage with its catalogue entry.
13. A `read-log` source never returns stored text, only its location and notes.
14. A catalogue entry whose file sha256 no longer matches is reported by `doctor` as FAIL.
15. With no approved embedding model, `search_meaning` reports the open gap and `search_text` still works.
16. Tokenizer:
    - with invented text, "Ångström", "angstrom" and "ÅNGSTRÖM" each find the same chunk;
    - a heading "Café" is found by "cafe";
    - test data is invented and generic: no word from any workspace's own sources or canon (owner rules §3);
    - an invented Han string is segmented by `Intl.Segmenter` into the expected words, and a Han-only chunk is found by a two-character word query;
    - an invented accented Latin string is segmented into whole words;
    - ASCII results are unchanged from the original BM25 on an invented English corpus.
    - The test runs on both gate Node versions.
   - Clarification (lead ruling 2026-11-02, pending owner approval): headings are matched by `search_text` as a separate haystack, never across the heading/body boundary; BM25 stays on `chunk.text`, so ASCII ranking is unchanged.
17. `search_text` finds an exact phrase containing diacritics and punctuation, and does not match across chunk boundaries.
18. A root in the profile that resolves outside the workspace is skipped with a warning; absolute paths, `..` and symlinks are rejected as in the original loader (ported tests).
19. Citations: `validate_handback` passes a fresh citation, reports `stale_hash` after the chunk text changes, and `unknown_source` for an id not in the catalogue (ported tests).
20. Ledger: append, verify, a truncated last line and a tampered entry each report as in the original (ported tests); the ledger file is under `.agent-bridge/source-library/`.
21. The server builds and runs with agent-bridge's own `@modelcontextprotocol/sdk` and `zod` and adds nothing to any `package.json`; `noliterals`, `client-terms` and `sweep-hardcoding` stay clean.

**Gate:** `npm run setup`, `npm run test:full` on Node 24, `npx -y -p node@20.12.2 npm run test:full -- --log tmp/gate-node20.txt`; result lines go in the PR description.

## 5. Open items

| # | Item | Who |
|---|---|---|
| 1 | ~~§3.3 entries, including `mv` / `git mv`.~~ Approved 2026-10-31; renames are text-only. | — |
| 1a | ~~`systemToolVersion`.~~ Approved 2026-10-31. | — |
| 1b | ~~Licence reasoning.~~ Approved 2026-10-31. | — |
| 2 | ~~`minVersion` floors.~~ Approved 2026-10-31. | — |
| 3 | ~~Approve stage 2.~~ Approved 2026-10-31; meaning search stays an open gap until the embedding decision. | — |
| 4 | ~~Which corpus server.~~ innovox-evidence, chosen 2026-10-31; its source was read at `21005db`. | — |
| 6 | The embedding model for meaning search, the one decision shared with hot-load Tasks 7–10. | Owner |
| 7 | Whether `export_evidence_pack` is wanted in the source library later. | Owner |
| 8 | Migrate innovox-evidence's own workspace to `registry/source-library`, with its plugin corpora and vault, as a separate item owned by that workspace, so that two corpus servers do not diverge. Not part of this work; recorded at bob-briefcase's request, 2026-10-31. | That workspace |
| 5 | ~~Whether `python3` belongs here.~~ Resolved by bob-briefcase, 2026-10-31: a `system` registry entry like pandoc; "registry = what exists and its version; policy = what is allowed." | — |
