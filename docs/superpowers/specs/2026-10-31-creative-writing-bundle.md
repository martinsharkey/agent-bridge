# Creative-writing bundle — spec (agent-bridge, issue #79)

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
"policyKeys": { "template": "policy.template.json", "keys": ["workers.git", "workers.shell", "workers.commands", "approvals.ownerOnly"] }
```

- **Owned keys only.** The bundle never writes `lead`, `handles`, `workspace`, `owner`, `hosts`, `initHosts`, `interruptibleBy` or `lease`: seats come from the handshake and names from `init`, so the bundle names no seat (keeps `test/noliterals.test.ts` and `test/v069-no-seat-literal.test.ts` meaningful).
- **Same outcomes as `configKeys`:** `installed`, `up-to-date`, `updated`, `owner-edited` (the owner changed it: left alone), `deleted` (we wrote it, the owner removed it: stays removed), `held-for-owner`.
- **Tighten applies, loosen holds**, with the direction per key:
  - `workers.commands.deny`, `approvals.ownerOnly`: adding is tightening; removing is loosening.
  - `workers.commands.allow`: adding is **loosening**; removing is tightening.
  - `workers.git` (`none` < `commit-only` < `full`) and `workers.shell` (`plain-only` < `any`): moving right is loosening.
- **Held-for-owner notification: existing channels only.** The doorbell's `notifyOwner` (`extension/doorbell.js:46`, #55) tells the owner, and a bridge message tells the policy lead. No new channel.
- **Validated before write.** The merged result passes `validatePolicy`; if it fails, nothing is written and the item is `skipped` with the error. State lives in `.agent-bridge/integrations/creative-writing.json` as for other bundles.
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

- **Version extraction is parsing that drives a decision (owner rules §3).** The owner approved it on 2026-10-31, choosing "Approve parsing, versions and licence reasoning (Recommended)". That ruling covers this function, the floors pandoc 3.12 and python3 3.9, and the licence reasoning below. It is one small function, `systemToolVersion(stdout)`, that takes the first `major.minor[.patch]` on the first line, with its own tests over invented outputs. It is the only new parsing.
- **No new comparator.** The comparison reuses the existing `compareVersions` (`extension/updater.js:83`) on the extension side, or `cmpVersions` (`server/src/front-state.ts:33`) on the server side, whichever side `doctor` calls from. The implementer names which in the PR.
- **Licence:** the owner ruled that GPL-3.0 code stays out of the product. pandoc is GPL-2.0-or-later, and python3 is PSF-licensed. Neither is installed, bundled, linked or redistributed: the bridge only runs `--version` on a copy the user already has. No pandoc or python3 code enters agent-bridge, so neither licence reaches the product. This reasoning is recorded for the owner to confirm.

| id | minVersion | Licence | Source | Evidence |
|---|---|---|---|---|
| `pandoc` | 3.12 | GPL-2.0-or-later | https://github.com/jgm/pandoc | `COPYRIGHT` at https://raw.githubusercontent.com/jgm/pandoc/main/COPYRIGHT, read 2026-10-31: "With the exceptions noted below, this code is released under the [GPL], version 2 or later". Local: `pandoc --version` → 3.12.1. |
| `python3` | 3.9 | PSF-2.0 | https://www.python.org | Local: `python3 --version` → 3.9.6. Licence **to verify** from python.org before merge. |

The floors are the versions one machine reports, and the owner confirmed them on 2026-10-31.

### 3.5 Source library (stage 2, separate PR) — **NEEDS OWNER**

A new registry server `registry/source-library/` for corpus retrieval, distinct from `session-memory`.

- **Data in the workspace:** source files under the workspace's own sources folder; index under `<workspace>/.agent-bridge/source-library/` (git-ignored). Nothing in agent-bridge.
- **Catalogue** `<workspace>/sources/catalogue.json`, one entry per source: `id`, `title`, `edition` (translator, publisher, year), `version`, `licence`, `url`, `retrieved` (date), `sha256`, `lastLine`, `form` (`full-text` | `read-log`). Copyrighted editions are `read-log` only: the location, the passages consulted and notes, never the text (owner rules §5).
- **Tools:** `search_text(query)` (exact text, with the passage reference), `search_meaning(query)`, `get(id, ref)`, `catalogue()`. Every hit returns its catalogue entry so the writer cites edition and licence.
- **Exact-text search** can ship first with no new dependency, if the workspace interpreter's `sqlite3` has FTS5 (to verify).
- **Meaning search** reuses the embedding decision already pending for hot-load Tasks 7–10. This bundle does not choose a second model. Until that is approved, `catalogue()` and `search_meaning` report the gap plainly.
- **Prior art first (owner rules §3, no shadow tools):** bob-briefcase reports two existing owner corpus servers: `innovox-devref` (`query_corpus`, `export_evidence_pack`, `verify_ledger`, handback validation) and `innovox-evidence` (named by hot-load plan Task 10 for meaning search). Stage 2 generalises one of them into the registry rather than building a new server. Until the owner chooses which, and grants read access to its repo, stage 2 is fixed at the interface only: catalogue fields, exact-text search, and meaning search through the pending embedding decision.

## 4. Test list (each seen failing before its change)

**Stage 1 (this PR)**
1. A profile with `bundles: ["creative-writing"]` installs the workspace bundle through `installWorkspaceTools`; without it, nothing is written.
2. `policyKeys` fresh install writes only the owned keys into a missing `policy.json`; the result passes `validatePolicy`.
3. `policyKeys` into an existing `policy.json` written by `init` (handles, workspace) keeps every non-owned key byte-for-byte in value.
4. An owner-edited owned key is reported `owner-edited` and left alone.
5. An owned key the owner deleted is reported `deleted` and not rewritten.
6. Update adding a `deny` entry applies (`updated`); adding an `allow` entry is `held-for-owner`, calls the injected `notifyOwner` once, and sends one bridge message to the lead.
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

**Gate:** `npm run setup`, `npm test` on Node 24, `npx -y -p node@20.12.2 npm test -- --log tmp/gate-node20.txt`; result lines go in the PR description.

## 5. Open items

| # | Item | Who |
|---|---|---|
| 1 | ~~§3.3 entries, including `mv` / `git mv`.~~ Approved 2026-10-31; renames are text-only. | — |
| 1a | ~~`systemToolVersion`.~~ Approved 2026-10-31. | — |
| 1b | ~~Licence reasoning.~~ Approved 2026-10-31. | — |
| 2 | ~~`minVersion` floors.~~ Approved 2026-10-31. | — |
| 3 | Approve stage 2 and its tie to the pending embedding decision (§3.5). | Owner |
| 4 | Which existing corpus server stage 2 generalises (`innovox-devref` or `innovox-evidence`), and read access to its repo (§3.5). | Owner |
| 5 | ~~Whether `python3` belongs here.~~ Resolved by bob-briefcase, 2026-10-31: a `system` registry entry like pandoc; "registry = what exists and its version; policy = what is allowed." | — |
