# v0.7.15 — package B1: prompt visibility, wake, identity, grants, approval daemon

**One release, one batch** (air-claude, 22 Dec 2026, Martin's instruction: the v0.7.15/v0.7.16 split is withdrawn; nothing is deferred).

**Repo:** github.com/martinsharkey/agent-bridge, main at v0.7.14 (630aba4). Worktree: `ab-0715`, branch `zoo2/v0.7.15`. No push, tag or merge — air-claude gates, PRs, merges and tags after my handover.

**Process:** docs/process/adlc.md. Failing tests first; fake hosts for behaviour; no silent skips (every NOT RUN line names what is missing); anything only a live editor shows goes in NOT VERIFIED; commit per slice; one integrated gate; vendor-docs line on the handover.

**Slice order (risk-ordered, and why):** A first — it is the smallest, fixes today's live pain (the lead-zoo incident), and every later slice reuses its prompt record. E next — the approval daemon is self-contained (new code, no host behaviour) and the gate for its confinement rules is pure. B (wake) after — it touches host hook files and needs the onboarding flow to install anything. C and D last — they change identity and authority, the widest-reaching, and depend on the brief text from lead-claude.

**Scope A-E source:** air-claude's messages of 22 Dec 2026 (ids e5ff5a56, 6edf3a58, 5f736151) and the original B1 request (id 3c5ca671).

## What the code does today (read, not guessed)

- `extension/doorbell.js` (2481 lines): one doorbell per seat window. `current.pendingApproval` ({kind, detail, askTs}) records the host's approval-kind asks (`APPROVAL_ASKS = ["tool","command","use_mcp_server","browser_action_launch"]`, line 1165) — but only while a bridged request (`current.msg.id`) is in flight; a prompt on a Zoo-started task or an interrupt instruction is never recorded to `.agent-bridge/approval-<seat>.json`. The watchdog (`runWatchdog`, line 1467) alerts "no progress for N min" identically for idle, finished and waiting. `waitingNow189()` (line 986) reports only the bridged request's prompt. The approval-notify tick (line 1605) cc's the lead only when a lead is set and differs from the issuer.
- `server/src/mailbox.ts` (2203 lines): `decideApproval` (line 1392) matches by `requestId` only — an interrupt instruction arrives as its own message (`interruptSeat`, line 1835), so its id never matches the prompt's request. The NOT APPLIED text (lines 1423-1435) says "nothing is waiting for this seat now" whenever the seat's approval record is null — which is exactly when a prompt IS on screen but was never recorded.
- `server/src/index.ts` (867 lines): the `decide` MCP tool (line 554) takes `requestId`; `lookup_integration` (line 795) reads `<workspace>/.agent-bridge/integrations` — a folder that holds only `backlog-md.json` in this workspace, hence the wrong "none shipped" (the shipped bundles live in the runtime, `.agent-bridge/runtime/<v>/integrations`, verified on disk).
- `integrations/claude-code/2.1/README.md` (read in full, 204 lines): the `asyncRewake: true` Stop-hook wake design — background command exits 2 to wake the session — is documented and was never deployed; `wake-poll.mjs` is proposed, not shipped. `init` writes SessionStart/journal hooks but no wake hook.
- `integrations/codex/0.153/README.md` (read in full, 151 lines): same `asyncRewake` pattern proposed; hook config location NOT verified on any install (the README says so itself); headless `codex --resume` is the documented alternative.
- `server/src/policy.ts` (678 lines, read lines 1-200 in full, the schema and validation): the policy has handles, lead, interruptibleBy, approvals.ownerOnly, watchdog, lease — no seat identity field, no grants. One lead seat; no delegation of lead capabilities.
- No approval daemon exists. The Python helper `zoo-work/_tools/approval_helper.py` is outside this workspace and I cannot read it (no editor access outside the workspace); its function is known from the brief text only.

## Slices (each: failing test first, then the change; delete what each change replaces)

### A1 — the seat prompt record (window truth)
`extension/doorbell.js`: whenever an approval-kind ask is seen (message event or `recaptureAsk97`), bridged or not — including prompts on interrupt instructions and Zoo-started tasks — write `.agent-bridge/prompt-<seat>.json`: `{kind, detail, askTs, requestId?, pressedAt?, seenAt, workspaceRoot}` (requestId only when the ask belongs to a tracked bridged request). Cleared by the same ts rule that clears `pendingApproval`; `recordPendingApproval()` and the #97 paths write it. The approval-notify tick's `what` for an uncaptured interactive wait reports the window's visible prompt from this record (kind, command text) instead of only "not captured". An ask with no request id, held past `AGENT_BRIDGE_APPROVAL_NOTIFY_MS`, raises an **UNMATCHED PROMPT** message to the policy lead (subject `unmatched-prompt`) and an owner notification, quoting kind, text (400-char truncation as alerts use) and the window state. The record also carries the window's task workspace root: when that root is a **main checkout** rather than the seat's own worktree (the 70-minute lead-zoo stall), the watchdog raises a **WORKSPACE WRONG** alert (subject `workspace-wrong`, owner kind `workspace-wrong`) naming the seat, the root in the window and the expected worktree root.

Test `test/v0715-a1-unmatched-prompt.test.ts` (fake Zoo, v189 harness): a Zoo-started task (no bridged request) shows a `command` ask → `unmatched-prompt` to the lead + owner notification, quoting the command and no request id. Red first.

### A2 — decide by seat
`server/src/mailbox.ts`: new `decideSeatApproval(ws, by, seat, decision, hash, reason)` — authority: the policy lead or the human seat only (a seat never decides its own prompt; the issuer uses the request form). Reads `prompt-<seat>.json`; on hash match writes `decision-<seat>.json` (`requestId: null`) and audits `approval-decided` with `seat`. The doorbell's `applyDecision()` accepts `requestId === null` and presses for the CURRENT prompt when the hash matches — covering interrupt-instruction prompts and Zoo-started tasks. `server/src/index.ts`: the `decide` tool gains an optional `seat` parameter (requestId then optional); description updated. `cli/agent-bridge.mjs`: `agent-bridge decide seat=<seat> approve|reject <hash> [reason]`.

Test `test/v0715-a2-decide-by-seat.test.ts`: interrupt-with-instruction leaves a `tool` ask; `decideSeatApproval` presses primary. Also the Zoo-started-task case. Red first.

### A3 — decision-not-applied never lies
`server/src/mailbox.ts` `decideApproval` NOT APPLIED branch and `extension/doorbell.js` `waitingNow189()`: when the seat's prompt record exists but the request id does not match, say "could not match this request id to a waiting prompt" and list the prompts visible (kind, truncated text, hash, `no request id` when none). "Nothing is waiting" only when the record is genuinely empty.

Test: new `it` blocks in `test/v189-decide-notapplied.test.ts`. Red first.

### A4 — four distinct alerts
`extension/doorbell.js` `runWatchdog()`: replace the single "no progress for N min" with:
- **WAITING FOR A CLICK** — a prompt record exists: kind, text, hash, command, both decide forms.
- **IDLE WITH QUEUE** — no `current`, requests waiting (count, oldest age).
- **FINISHED AWAITING WORK** — no `current`, empty inbox.
- **SILENT AND UNEXPLAINED** — `current` exists, no host message for N min.
Same routing as today (issuer when there is one, lead, owner fallback).

Test `test/v0715-a4-watchdog-states.test.ts` (fake Zoo, `watchdog.noProgressMinutes` fractional): drive all four states, assert the four distinct subjects/texts. Red first.

### A5 — silent seat alert
`extension/doorbell.js` tick: fresh doorbell heartbeat but no host message and no journal note for `watchdog.silentMinutes` (default 5, policy-settable) → urgent alert to the lead and the owner (subject `silent-seat`, owner kind `seat-silent`). Prompt-waiting silence is A4's WAITING FOR A CLICK.

Test: in `test/v0715-a4-watchdog-states.test.ts`. Red first.

### A6 — every Zoo prompt routes to the lead
`extension/doorbell.js` approval-notify tick + A1's unmatched alert: the lead gets their OWN message whenever the issuer is not the lead (not only a cc), and the owner notification remains the no-live-lead fallback. Applies to approval, unmatched-prompt and watchdog alerts.

Test: in `test/v0715-a1-unmatched-prompt.test.ts` — issuer `codex`, lead `claude`: both receive the alert. Red first.

### E — approval daemon (before B: pure new code, no host behaviour)
New `extension/approval-daemon.js` + `server/src/` mailbox functions, replacing the Python helper's function:
- **Chosen design (lead's review, 22 Dec): a persistent watcher process on the lead host's side** — `agent-bridge approval-watch` — that polls every watched seat's prompt records and transcript continuously. Why: the doorbell's tick runs only while a VS Code window is open; Codex, Claude and Zoo seats on other machines have no such tick, so an editor-window-driven watcher cannot watch every seat. A persistent watcher is the owner's requirement; "no new services" applies only where the owner's rules forbid background processes, which this requirement overrides. It reads a **visible config file** (`policies/approval-daemon.json`, committed, installed with the runtime) naming the poll interval, watched seats, allowed roots and rule toggles. When lead-claude's watcher-service design arrives it is compared in the handover; the watcher here is designed to be replaceable by it without changing the judge or the queue.
- Judges EVERY approval, including odd shapes, by confinement, not shape lists — **and confinement applies to reads as much as writes**: every path of every command (read programs `ls/cat/head/tail/grep/rg/wc/find/sed/awk/sort/jq` included) must sit inside the seat's own worktree or an explicitly allowed root. The old helper's strict stage approved `cat /etc/passwd` and `cat ../../other/file`; the new judge rejects both, naming the offending path.
- Also forbidden outright: network (curl, wget, ssh, scp, requests, urllib, sockets), `.env` and credential files (apikey, id_rsa, .ssh, .prv, credentials — not `.env.example`), `rm`, `push`, `merge`, `deploy`, `install`, `sudo`, `chmod`, `chown`.
- **Decide retries:** when `decide` returns "could not match" (NOT APPLIED) for a request id, the daemon stops after **2 tries** and escalates that prompt as **UNMATCHED PROMPT** to the lead and owner (the Python helper retried 6 times at 7 s and spammed the log).
- Logs every decision (audit chain + a per-approval log the owner can read).
- Keeps a per-project triage queue for the owner with approve and reject; escalates to the lead and owner when it cannot judge.
- Supports reject-with-feedback (the A2 decide path already delivers feedback, #181).
- Visible config file: limits and rules in committed config (`policies/approval-daemon.json` in the repo, installed with the runtime), printed by `doctor`.
- Absorbs from `zoo-work/_tools/approval_helper.py` (text supplied by the lead, 22 Dec): the WATCH loop (poll transcript for zoo-approval alerts; state file of decided request/hash pairs; rate cap 20 decisions/minute), the forbidden-text stage, the shape rules, the lenient shell fallback, the confinement stage, the tool-prompt path rules, the MCP allowlist, and the pending file — the last replaced by the per-project triage queue with macOS notifications kept. Parts NOT absorbed: decide pressing and alert routing the bridge already does natively (the `decide` tool, lead/owner notification) — the daemon calls those, it does not reimplement them. The Python helper itself is retired by the handover, not by this build (it lives outside this workspace).

Tests `test/v0715-e-approval-daemon.test.ts`: confinement rules table — reads included (inside worktree pass; `cat /etc/passwd` reject; `cat ../../other/file` reject; network/.env/rm/push/merge/deploy/install reject; odd shapes reach the queue and escalate), the 2-try decide cap with UNMATCHED PROMPT escalation, config read, doctor line, reject-with-feedback delivery. Red first.

### B — wake support (after E: touches host hook files)
- **B1 Claude wake:** ship `integrations/claude-code/2.1/wake-poll.mjs` (from the README's proposed design: poll the seat's pending state, exit 2 to wake, time-bounded 60 s per the README's limitation note). `agent-bridge wake-install` (see B5) adds the Stop hook with `asyncRewake: true` to `.claude/settings.json`.
- **B2 Codex wake:** ship `integrations/codex/0.153/wake-poll.mjs` (same pattern). The hook config location is NOT verified (the README says so); B5's discover step verifies it on the owner's machine before anything is written, and if unverified the onboarding reports it and installs nothing — that is the honest path, not a silent skip.
- **B3 Zoo wake:** the doorbell already dispatches queued requests when the seat frees; the fix is reliability and reporting: when the doorbell cannot take the next request (host task holding the window, dispatch in flight), it says so in `agents`/`status` (the `inbox:` field already carries "busy: request …"; extend `doorbellState` to name WHY the queue is not moving). No hook needed — Zoo windows are already doorbelled.
- **B4 Bob wake:** whatever the Bob extension supports. `integrations/ibm-bob/2.3/README.md` documents the bob-wake.js mechanism already shipped (`extension/bob-wake.js` exists). If the extension cannot be woken unattended, the plan says so and the cheapest alternative is the existing wake snapshot (`bobWakeSnapshot`) plus the owner notification. Nothing invented.
- **B5 Onboarding flow:** `agent-bridge onboard <seat>`: `discover` (role card: seat, host, wake method), a **diff the human approves** (printed, then applied only after the owner confirms — never a settings file edited without the approved-diff step), install of the hook or config, a test wake, a `doctor` check, and a workspace check. Every file the hook touches is listed with its removal command (`agent-bridge onboard --remove <seat>` reverses it). The wake hook writes: `.claude/settings.json` (Claude), `.codex/settings.json` (Codex, only once verified), nothing for Zoo (doorbell), nothing for Bob beyond the existing wake path.
- **B6 doctor:** per seat, which wake method is active and whether the last test wake worked (a `wake-state.json` per seat records it).
- **Fix `lookup_integration`:** `server/src/index.ts` line 815 reads `bridgeRoot(workspace)/integrations` — the folder that holds only backlog-md.json. Fix: read the shipped bundles from the runtime that serves this server (the folder `import.meta.url`'s package lives in — same resolution the extension uses), falling back to the workspace copy. `lookup_integration claude-code` then returns the 2.1 README. Test in `test/v0715-b6-lookup-integration.test.ts`. Red first.

Tests: `test/v0715-b1-wake-poll.test.ts` (wake-poll exits 2 on a pending task, 0 when empty, self-terminates at the bound), `test/v0715-b5-onboard.test.ts` (fake hosts: diff shown, nothing written without approval, install after approval, removal restores the file), `test/v0715-b6-*.test.ts`. Behaviour only a live editor shows (a real Claude session waking) goes in NOT VERIFIED.

### C — unique permanent seat id + friendly name
Brief text now supplied by the lead (Addendum 2, 22 Dec 2026). Design:
- A seat id generated once at onboarding, never reused, never edited (short prefixed ULID, `seat_01j...`). Messages, approvals, grants, wake files, the audit log and journals refer to the id.
- A friendly name (label people see, e.g. "Air Lead", "MBP Zoo 1"), unique within the mesh, set at onboarding, renameable without changing the id or breaking history.
- Resolution: the bridge accepts an id or a friendly name; an ambiguous name is refused with the list of matching ids, never guessed.
- `list_agents`, `status`, the triage queue and the audit log show both, as "friendly name (short id)", plus host, workspace and role.
- The mesh keeps one registry of ids; onboarding checks for a clash before accepting a name. Existing seats are migrated: an id is generated for each on first read of the seat record, without changing any name.

### D — delegation of lead capabilities
Brief text now supplied by the lead (main section, 22 Dec 2026 — trigger: the bridge refused a lead request to push from the second Mac). Design: **delegation, not joint leads**:
- Keep one accountable lead (one seat decides merges to main). Merge to main and deploy stay with the lead unless the human assigns a second merger by an explicit, logged grant.
- The lead, or the human, grants named capabilities to named seats (e.g. `git:push` to `refs/heads/<seat>/*` only, decide for one seat's prompts, queue control). Each grant has a scope (branches, workspace, seat) and an optional expiry, and is revocable.
- Grants are visible in one place, audited in the same log as refusals, and shown by `status`. A refusal names the grant that would allow the action.
- A delegated seat can never grant itself or others more than it holds, and never edits the policy file directly.
- Peers on another workspace are covered by the same grants through the mesh capability list.
- Shape: a `grants` key in policy.json (`{id, seat, capability, scope{branches?,workspace?,seat?}, grantedBy, expiresAt?}`), validated like the other policy keys, checked wherever the capability is enforced (worker-command rules, decide, queue tools, push/merge/tag gates), every use audited (`grant-used`, `grant-expired`), revocation by policy edit. Interim (no code): the human adjusts mesh caps for the peer; nothing in policy.json is edited by an agent. Defaults for this build: no grants, and grants expire unless the grantor sets a longer expiry. Open for the owner (named in the handover): whether a second seat may ever merge to main, and whether grants expire by default.

## Commands and expected results

From the worktree root `ab-0715/`:
- `npm run setup` — exit 0, builds `extension/agent-bridge.vsix` + `server/build/index.js`.
- Per slice: `AB_TEST_FILES="<abs test path>" npm run test:full` — new tests red before the change, green after. Commit per slice, as zoo (zoo2 identity per the standing queue's convention: `zoo2 <zoo2@localhost>` — but see handover; commits sign as the acting seat).
- Integrated gate (this is now a minor-size release by scope, so the full suite per adlc.md §3): `npm run test:full` on Node 24 — expected all pass, `# skipped 0`; any NOT RUN line names what is missing. Node 20.12.2 run: NOT RUN with the reason named in the handover (no Node 20 runtime on this machine unless one is found).
- Version 0.7.15 in root/server/extension package.json (integrity check enforces agreement).
- Docs: CHANGELOG.md entry, README (decide `seat=` form, onboard command, wake sections), integration READMEs updated from "not deployed" to shipped, `.agent-bridge/GUIDE.md` regenerated by `init`/`doctor --fix` (tool descriptions in `server/src/index.ts` are the source).

## Handover

Branch `zoo2/v0.7.15`, full SHA, test counts from the runner's summary lines, NOT RUN list with reasons, NOT VERIFIED list — including, standing items: Zoo, Codex and Bob live wake are NOT VERIFIED where only a real editor shows them — vendor-docs line: what I read — doorbell.js, mailbox.ts, index.ts, policy.ts (schema), both wake READMEs in full, lookup-integration.ts, setup.mjs — all at 630aba4 in this worktree, plus the approval_helper.py behaviour from the lead's pasted text (534 lines, not read directly); no new external sources fetched; the brief texts for C and D were pasted by lead-claude on 22 Dec and are folded into the plan above.
