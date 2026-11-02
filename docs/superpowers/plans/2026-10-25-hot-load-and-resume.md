# Hot Load and Resume Implementation Plan (agent-bridge v0.7.0)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **In this workspace the executor is Zoo, one brief per stage; the lead (bob-briefcase) reviews, runs the tests and commits.**

**Goal:** Agents survive a bridge update, a VS Code reload, a context reset and a handover, picking up where they left off, while releases apply with no human step and no dropped connection.

**Architecture:** A per-seat hash-chained journal (the memory graph) fed by the bridge, the doorbell, host hooks and agent notes; `resume` and `recall` read it with hybrid (exact-text plus meaning) retrieval. A fixed MCP front end proxies to a swappable server core, and a fixed VSIX shim hosts a swappable doorbell module. Both swap on a new release without dropping the agent.

**Tech Stack:** Node ≥ 20.12 (ESM server in TypeScript, CommonJS extension), `@modelcontextprotocol/sdk` 1.32.x (`Server`, `Client`, `StdioServerTransport`, `StdioClientTransport`), `node:test` with tsx, VS Code extension API, and the embedding runtime and BM25 library chosen in Task 7.

**Spec:** `docs/superpowers/specs/2026-10-25-hot-load-and-resume-design.md` (approved by the owner 2026-10-25). Read it with this plan.

## Global Constraints

- Work in `dev/agent-bridge` (agenticsquadtemplate workspace), one branch per stage: `feat/v0.7.0-s1-journal`, `-s2-recall`, `-s3-front`, `-s4-shim`. Never touch the live `~/.agent-bridge`.
- Workers run no git. The lead commits as `bob-briefcase`, staging by path, with no co-author or "Generated with" lines.
- Plain commands only: no `cd X &&`, pipes, `;` or redirection in a command line. Output goes to the workspace `tmp/`.
- Node ≥ 20.12. macOS and Windows. Every task's tests pass under Node 24 and under `npx -y -p node@20.12.2 -c "node --import tsx --test test/*.test.ts"`.
- No hard-coding: hosts, seats, paths and tool names come from `hosts/registry.json`, `policy.json` or the shared `toolsList()`. The `noliterals` test and `scripts/sweep-hardcoding.mjs` stay green.
- No new dependency without the owner's approval first (rules v2.2 §3). Task 7 ends at that gate.
- Ground every API in vendored docs (`docs/vendor/` here, or agenticsquadtemplate `corpora/vendor/`) and cite file:line in a header comment. Mark observed host behaviour Tier B.
- Every test is seen failing before the code that makes it pass.
- Journal location: `<workspace>/.agent-bridge/journal/<seat>.jsonl`. Resume budget: 2,000 tokens, estimated as characters ÷ 4. Core drain cap: 300,000 ms, configurable.

## Review Focus

1. **Two windows on one workspace:** two doorbells and a Claude seat append to journals at the same moment. The chain must stay valid and no entry may be lost (Task 1 test: concurrent appenders).
2. **A torn last line after a crash:** a half-written final JSON line must not break `resume` or `verifyJournal`. Readers skip it and `doctor` reports it (Task 1 test).
3. **Huge or binary tool output from hooks:** only its sha256 and byte length are stored, and each entry is capped at 4 KB of text (Task 3 test).
4. **A journal of 50,000 entries:** `resume` returns within 1 s, reading only the task's entries via a per-task offset index (Task 5 test).
5. **Clock skew between processes:** ordering is by `seq` within a journal, never by `ts`. `resume` output stays stable when timestamps go backwards (Task 5 test).

---

## Stage 1: journal and resume (branch `feat/v0.7.0-s1-journal`)

### Task 1: Shared hash-chain helper and the journal store

**Files:**
- Create: `server/src/chain.ts` (move `withLock` and the hash/append/verify logic out of `mailbox.ts`; `appendAudit`/`verifyAudit` keep their signatures and call it)
- Create: `server/src/journal.ts`
- Modify: `server/src/doctor.ts` — a `journal` check: chain ok per seat, torn last line, and journal write failures (from the audit trail) as WARN
- Test: `test/journal.test.ts`

**Interfaces:**
- Produces:
  - `appendChained(file: string, record: object): ChainedEntry | null`;
  - `readChained(file: string): { entries: ChainedEntry[]; torn: boolean }`;
  - `verifyChained(file: string): { ok: boolean; entries: number; brokenAt?: number; reason?: string }`.
- Produces: `type JournalKind = "goal"|"step"|"evidence"|"decision"|"promise"|"blocked"|"done"|"abandoned"`.
- Produces: `type JournalSource = "bridge"|"host"|"hook"|"agent"`.
- Produces:
  - `interface JournalEntry { seq; ts; prev; hash; seat; kind: JournalKind; task: string; parent?: number; refs?: number[]; text: string; source: JournalSource; data?: Record<string, unknown> }`;
  - `appendJournal(ws: string, seat: string, e: Omit<JournalEntry,"seq"|"ts"|"prev"|"hash"|"seat">): JournalEntry | null`, which never throws;
  - `readJournal(ws, seat, opts?: { task?: string })`;
  - `verifyJournal(ws, seat)`;
  - `journalFile(ws, seat)`.
- Produces: `redact(text: string): string` in `journal.ts`. It masks values matching the registered secret patterns, and the test pins one AWS-style key and one bearer token.

- [ ] **Step 1: Failing tests.**
  - The audit suite still passes after the extraction.
  - `appendJournal` then `verifyJournal` returns `ok: true`.
  - Two child processes each append 200 entries concurrently, and then there are 400 entries with the chain ok.
  - Writing a torn last line gives `readChained().torn === true`, with earlier entries returned, and doctor's `journal` check WARNs.
  - `redact` masks the planted key and token.
  - Text longer than 4,096 characters is truncated, with `data.truncated: true`.
- [ ] **Step 2:** Run `node --import tsx --test test/journal.test.ts test/agent-bridge.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** Moving the lock from `mailbox.ts` is a move, not a rewrite.
- [ ] **Step 4:** Same command. Expected: PASS. Then `npm test` passes in full.
- [ ] **Step 5: Lead commits** with "feat(journal): per-seat hash-chained journal; shared chain helper".

### Task 2: Bridge writes facts; the `note` tool

**Files:**
- Modify: `server/src/mailbox.ts` (`sendMessage`, `replyTo`, `cancelRequest`)
- Modify: `server/src/index.ts`: register `note`; read the server version from `server/package.json`, not the literal `"0.5.0"` at `index.ts:162`
- Modify: `server/src/hosts.ts`: add `"note"`, `"resume"` and `"recall"` to the shared tool list (Task 5 and Task 9 implement the last two)
- Test: `test/journal-writers.test.ts`

**Interfaces:**
- Consumes: `appendJournal` (Task 1).
- Produces:
  - a request to seat X appends to X's journal `{kind:"goal", task:<msg id>, source:"bridge", text:<first 500 chars>}`;
  - a reply appends `{kind:"done"}` to the replier's journal;
  - a cancel appends `{kind:"abandoned"}`.
- Produces: MCP tool `note({kind: "decision"|"promise"|"step"|"blocked", text: string, task?: string, refs?: number[]})` → `{seq}`. It writes `source:"agent"`. With no `task`, it uses the seat's most recent open goal.

- [ ] **Step 1: Failing tests.** Covers the three bridge writes, `note` from an agent appearing with `source:"agent"`, the server's reported version equalling `server/package.json`'s, and every listed tool being registered.
- [ ] **Step 2:** Run the test. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Expected: PASS. `npm test` passes.
- [ ] **Step 5: Lead commits.**

### Task 3: Hook writer for Claude Code and Bob

**Files:**
- Modify: `cli/agent-bridge.mjs`: new command `journal-hook` that reads the hook's JSON payload on stdin
- Modify: `hosts/registry.json`: give `ibm-bob` `"hooksPath": ".bob/settings.json"`, with its source `corpora/vendor/ibm-bob/site/docs/ide/configuration/lifecycle-hooks.md:35-40` (agenticsquadtemplate)
- Modify: the `init` hook writer to add PostToolUse, UserPromptSubmit and Stop entries that call `journal-hook`. This happens only in an owner-run `init` or `doctor --fix --hooks`.
- Test: `test/journal-hook.test.ts`

**Interfaces:**
- Produces:
  - PostToolUse → `{kind:"step", source:"hook", data:{tool, path?, outputSha256, outputBytes}}`;
  - UserPromptSubmit → `{kind:"step", data:{state:"busy"}}`;
  - Stop → `{kind:"step", data:{state:"idle"}}`.
- Produces: `seatBusy(ws: string, seat: string): boolean`, in `server/src/journal.ts`. It is true when the last busy/idle marker is busy and less than 30 minutes old.
- Payload field names come from the vendored hook references: Claude Code (agenticsquadtemplate `corpora/vendor/claude-code/`) and Bob (`lifecycle-hooks.md` "Hook reference"). Cite the lines.

- [ ] **Step 1: Failing tests.**
  - A PostToolUse payload with 1 MB of output stores only its hash and byte length.
  - A binary output payload is handled.
  - `seatBusy` is true after UserPromptSubmit and false after Stop.
  - The hook always exits 0, even on malformed stdin.
  - Plain `init` never writes hooks unless `--hooks` is given.
- [ ] **Step 2:** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Expected: PASS.
- [ ] **Step 5: Lead commits.**

### Task 4: Doorbell writes host events

**Files:**
- Modify: `extension/extension.js` (`makeDoorbell`: the `taskActive`, `taskDelegated`, `taskInteractive`, completion and abort handlers)
- Test: `test/doorbell-journal.test.ts` (uses the fake host in `test/extension.test.ts`)

**Interfaces:**
- Consumes: `appendJournal`, via the built `mailbox.mjs` copy (the setup copies chain/journal like `policy.mjs`).
- Produces:
  - started → `step`;
  - delegated → child `goal` with `parent`;
  - waiting → `blocked {data:{kind}}`;
  - completed → `done`;
  - aborted with no delegation → `abandoned`.

- [ ] **Step 1: Failing test.** It runs a fake delegated request end to end and asserts the entry sequence and parent links.
- [ ] **Step 2:** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Expected: PASS.
- [ ] **Step 5: Lead commits.**

### Task 5: `resume`

**Files:**
- Create: `server/src/resume.ts`
- Modify: `server/src/index.ts` (register `resume`)
- Test: `test/resume.test.ts`

**Interfaces:**
- Produces:
  - `buildResume(entries: JournalEntry[], opts?: { task?: string; budgetChars?: number }): { text: string; openGoals: string[] }`;
  - MCP tool `resume({task?: string, seat?: string})`.
- Pruning: drop `abandoned` entries and their children; drop a `step` or `decision` superseded by a later entry of the same kind on the same goal; order by `seq`.
- Summary sections, in order: "Open goals", "Evidence", "Blocked on". Each open goal gives its next step from the last `agent` note, else the last observed step.
- Authority: `seat` other than the caller is allowed only for policy `lead` or the human seat; otherwise the tool returns an error.
- Reads use a per-task offset index, `journal/<seat>.idx.json`, rebuilt if missing.

- [ ] **Step 1: Failing tests.**
  - An open goal shows its promise and next step.
  - Abandoned and superseded entries are absent.
  - The output stays within 8,000 characters.
  - A non-lead taking over another seat's task is refused.
  - With 50,000 entries, it returns in under 1 s.
  - Timestamps running backwards don't change the order.
  - An empty or torn journal gives a valid "no open work" summary.
- [ ] **Step 2:** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Expected: PASS.
- [ ] **Step 5: Lead commits.**

### Task 6: Automatic resume after a reload and at session start

**Files:**
- Modify: `extension/extension.js` (`restoreInflight`)
- Modify: `cli/agent-bridge.mjs` (`session-start` prints `resume` for its seat)
- Test: `test/auto-resume.test.ts`

**Interfaces:**
- Consumes: `buildResume`, `readJournal`.
- Produces:
  - When the persisted request's host task is gone and has not finished, the doorbell starts a new host task whose text begins with the summary and "You were interrupted; continue from here."
  - It sends one `RESUMED <message id>` note (subject `resumed`) to the requester.
  - If the host's stack is busy with an owner task, it waits.

- [ ] **Step 1: Failing tests.**
  - After a simulated reload, the request is restarted once with the summary, with one RESUMED note and nothing re-run.
  - An owner task on the stack delays the restart.
  - `session-start` output contains the seat's open goal.
- [ ] **Step 2:** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Expected: PASS. Run the full suite under Node 24 and Node 20.12.
- [ ] **Step 5: Lead merges stage 1 to `main`.** No tag yet.

## Stage 2: meaning search (branch `feat/v0.7.0-s2-recall`)

### Task 7: Decision record and owner approval

**Files:**
- Create: `docs/decisions/2026-10-25-embeddings-and-bm25.md`
- Create: vendored docs under `docs/vendor/<runtime>/` and `docs/vendor/<model>/`, each with a Source/Retrieved/Licence header

**Produces:** A decision record (F17) choosing:
- (a) the embedding runtime (e.g. transformers.js);
- (b) the model;
- (c) the BM25 library.

Each choice is checked against its official pages for licence, size on disk, memory, CPU speed on a 1,000-entry journal, offline use, maintenance and Node 20 support. It also says why hand-rolling was not chosen. Candidate model names in the spec are RECALL_UNVERIFIED until checked here.

- [ ] **Step 1:** Write the record with the measurements. The measurement scripts are tests in `test/decision-bench.test.ts`, skipped unless `AGENT_BRIDGE_BENCH=1`.
- [ ] **Step 2: STOP. The owner approves the new dependencies.** Nothing after this task starts until he does.

### Task 8: Embedding index with fallback

**Files:**
- Create: `server/src/embed.ts`
- Test: `test/embed.test.ts`

**Interfaces:**
- Produces:
  - `loadModel(): Promise<Embedder | null>`, which downloads once to the bridge's data folder, checks the sha256 recorded in the decision record, and returns null on any failure;
  - `embed(texts: string[]): Promise<Float32Array[]>`;
  - `indexFile(ws, seat)` → `journal/<seat>.vec.jsonl`;
  - `updateIndex(ws, seat)`, which embeds entries not yet indexed and rebuilds the index if it is missing.

- [ ] **Step 1: Failing tests.**
  - The index rebuilds after deletion.
  - When the model is absent, `loadModel` returns null and nothing throws.
  - A corrupted model file is detected by its sha256.
- [ ] **Steps 2–5:** Run red, implement, run green, lead commits.

### Task 9: `recall` and hybrid ranking in `resume`

**Files:**
- Create: `server/src/recall.ts`
- Modify: `server/src/resume.ts`, `server/src/index.ts`
- Test: `test/recall.test.ts`

**Interfaces:**
- Produces:
  - `recall(ws, seat, query: string, opts?: { task?: string; k?: number }): Promise<{ entries: JournalEntry[]; mode: "hybrid"|"text-only" }>`;
  - reciprocal rank fusion with k = 60;
  - MCP tool `recall`.

- [ ] **Step 1: Failing tests.**
  - A golden exact-text query and a golden paraphrase query each return the planted entry first.
  - Without a model, `mode` is `"text-only"` and the exact query still works.
- [ ] **Steps 2–5:** Run red, implement, run green, lead merges stage 2 to `main`.

### Task 10: Meaning search for innovox-evidence (agenticsquadtemplate #5, separate repo)

**Files:** in agenticsquadtemplate: `.bob/mcp-servers/innovox-evidence/src/` (search) and its tests.

- [ ] **Step 1:** Add golden paraphrase queries for two vendored sources. Seen failing.
- [ ] **Step 2:** Add a hybrid mode with the same model and fusion as Task 9. BM25 stays the default when the model is absent.
- [ ] **Step 3:** Green. The catalogue gap entry for meaning search is closed. Lead commits in agenticsquadtemplate and closes #5.

## Stage 3: hot-swappable server (branch `feat/v0.7.0-s3-front`)

### Task 11: The front end

**Files:**
- Create: `server/src/front.ts`, built to `server/build/front.js`
- Create: `server/src/core-manager.ts`
- Test: `test/front.test.ts`

**Interfaces:**
- Produces:
  - `startFront(opts: { releaseDir: () => string; drainMs?: number }): Promise<void>`;
  - `CoreHandle { child; client; tools: string[] }`;
  - `spawnCore(releaseDir: string, initParams: object): Promise<CoreHandle>`;
  - `swapCore(): Promise<"swapped" | "failed">`.
- Uses the SDK's `StdioServerTransport` towards the agent and `StdioClientTransport` towards the core. Cite the vendored SDK docs (`client.md:73-79`, `protocol.md:168`). No hand-written JSON-RPC framing.
- Routing: new requests go to the newest core. Requests already sent finish on the core that received them. After `drainMs` (default 300,000), the old core's remaining calls get an MCP error telling the agent to retry, and the old core is stopped.
- When the tool list differs between cores, the front end sends `notifications/tools/list_changed`.

- [ ] **Step 1: Failing tests.**
  - A long `wait_for_messages` started before a swap completes on the old core while a new `whoami` hits the new core.
  - The agent-side transport never closes.
  - 100 messages sent during a swap arrive exactly once.
  - A core that exits during `initialize` leaves the old core serving, and returns `"failed"`.
  - A changed tool list sends the notification.
- [ ] **Steps 2–5:** Run red, implement, run green, lead commits.

### Task 12: Triggers, failure reporting and migration

**Files:**
- Modify: `server/src/front.ts`: watch the installed version file and the `UPDATE APPLIED` broadcast
- Modify: `server/src/doctor.ts`: report the front version against the installed version, and report the last swap result
- Modify: the `init` / `doctor --fix` config writers in `cli/agent-bridge.mjs`: point MCP entries at `front.js`. The v0.6.1 self-heal migrates old entries.
- Test: `test/front-migrate.test.ts`

- [ ] **Step 1: Failing tests.**
  - A version bump triggers exactly one swap.
  - A failed swap broadcasts `UPDATE FAILED` and doctor shows it.
  - `doctor --fix` rewrites a pre-0.7 entry to `front.js` and is idempotent.
  - A front version mismatch is a doctor WARN.
- [ ] **Steps 2–5:** Run red, implement, run green, lead merges stage 3 to `main`.

## Stage 4: hot-swappable doorbell (branch `feat/v0.7.0-s4-shim`)

### Task 13: Split the extension into a shim and `doorbell.js`

**Files:**
- Create: `extension/doorbell.js` (everything in today's `activate` after workspace detection: `makeDoorbell`, the updater wiring and the commands' logic)
- Modify: `extension/extension.js`, which becomes the shim: detect the workspace, load `doorbell.js` from the release folder, and call `start`/`stop`
- Test: `test/shim.test.ts`

**Interfaces:**
- Produces:
  - `start(ctx: { vscode; ws: string; releaseDir: string; handover?: Handover }): Promise<Doorbells>`;
  - `stop(): Promise<Handover>`;
  - `interface Handover { seats: Record<string, { current?: { msgId: string; taskId: string; childTaskId?: string; waitingSince?: number; question?: string } }> }`.
- Listener removal: `stop()` removes every listener it added on the host API. First prove the roo-family API supports removal: write a Tier B note in agenticsquadtemplate `corpora/vendor/zoo-code/observed/` from the in-workspace excerpts. If removal isn't supported, guard the handlers with a generation counter so stale handlers are no-ops. Either way, the test counts effective handlers.

- [ ] **Step 1: Failing tests.**
  - A swap during a running fake host task produces exactly one correct reply.
  - After 10 swaps, each host event is handled once.
  - Approval and delegation waits survive a swap.
- [ ] **Steps 2–5:** Run red, implement, run green, lead commits.

### Task 14: Swap on update, rollback, and reload only for shim changes

**Files:**
- Modify: `extension/updater.js` and `extension/extension.js`
- Test: `test/shim-update.test.ts`

**Interfaces:**
- Consumes: `seatBusy` (Task 3), `start`/`stop` (Task 13).
- Produces:
  - After a successful swap of the release folder, call `stop()`, then the new `start(handover)`. No window reload.
  - On a start failure, restart the previous release's `doorbell.js` and broadcast `UPDATE FAILED`.
  - The shim is compared by the sha256 of `extension/extension.js` plus `extension/package.json` `contributes`. When it changed, the window reloads only when every doorbell is idle **and** no Claude Code seat is busy (`seatBusy`), and then resumes (Task 6).

- [ ] **Step 1: Failing tests.**
  - A doorbell-only release swaps with no reload call.
  - A failing new doorbell rolls back.
  - A shim change while a Claude seat is busy defers the reload, which happens after the Stop marker.
- [ ] **Steps 2–5:** Run red, implement, run green, lead merges stage 4.

### Task 15: Release v0.7.0

- [ ] **Step 1:** Versions 0.7.0 in all three package.json files (the version test guards them); CHANGELOG; README sections for the journal, `note`, `resume`, `recall`, the front end and the shim.
- [ ] **Step 2:** The lead runs `npm run setup` and `npm test` on macOS under Node 24 and Node 20.12. opstrading runs them on Windows on the same commit. Each run is recorded in a v0.7.0 release claim.
- [ ] **Step 3:** The lead tags v0.7.0. Close #31 and #14 with evidence. The live acceptance test: the next release after v0.7.0 must swap on every machine with no reload and no lost agent.

### Task 12b: Workspace isolation (#53, added 2026-10-26; spec section 11)

**Files:**
- Modify: `extension/updater.js` (home, staging, previous, lock and state from the workspace runtime)
- Modify: `server/src/front.ts` (the core's releaseDir)
- Modify: the `init` and `doctor --fix` config writers (paths through host-expanded variables)
- Modify: `server/src/doctor.ts`, which FAILs on an out-of-workspace path
- Test: `test/isolation.test.ts`

- [ ] **Step 1: Failing tests,** from spec section 11's list.
- [ ] **Steps 2–5:** run red, implement, run green, then the lead commits. The migration of an existing `~/.agent-bridge` is tested with a temp HOME that holds a v0.6.x install.
