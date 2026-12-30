# Changelog

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

## Unreleased

- **The approval watcher is on by default.** The window that attaches to a workspace starts `approval-watch`, one per workspace (`.agent-bridge/approval-watch.pid`), and stops it when it closes. Turn it off with `"enabled": false` in the workspace's `.agent-bridge/approval-daemon.json`. Safe prompts are approved as before; everything else still waits in the triage queue.
- **The watcher recognises Python test runs.** `pytest` and `python -m pytest` are approved with options that only choose tests or shape the report; options that load code or write files (`-c`, `-p <plugin>`, `--junitxml`, `--basetemp`) wait for a person. Two new owner-set lists, both empty by default: `setupScripts` (exact paths a command may `source`) and `testEnv` (exact `NAME=value` pairs a test run may be given).
- **The bridge guides the lead on workspace guardrails (#219).** With `workers.files = "workspace-only"`, a refused brief now names the rule, the path and the fix (build the worktree and briefs inside the workspace, or ask the owner to approve the folder). A delivered brief carries a `guardrailNote` naming the rule that was checked and passed.
- **Approved external folders.** `workers.allowedRoots` in policy.json (absolute paths, set by the owner) lets a brief name a path inside an approved folder. Not yet done: reading the coding agent's own allow and deny command lists to check commands in a brief.

## 0.7.16 (2026-12-23): Codex hook repair, workspace paths with spaces

- **onboard writes a valid hook.** The Stop hook is now a matcher group (`{ hooks: [ ... ] }`), not a flat `{ type, command }` entry; `--remove` handles both shapes. The command quotes the script and workspace paths, so a workspace path with spaces works. Codex's hook file is `.codex/hooks.json` (not `.codex/settings.json`). Not yet checked against Codex's own documentation on a real install.
- **The approval daemon treats a path with spaces as one path.** A confinement root that contains spaces, and a quoted path, are matched whole instead of being split into tokens, so a command inside a workspace under a folder such as "My Projects" is no longer rejected as outside confinement.
- Tests: B2 and B5 now assert the group shape and the spaced path.

Known failures, unchanged from 0.7.15: a malformed manifest field reported once (profile registry), the press-confirm timeout (#178), and the re-alert on a changed prompt hash (v218).

## 0.7.15 (2026-12-22): prompt visibility, wake, identity, grants, approval daemon

One release, one batch (B1): the v0.7.15/v0.7.16 split is withdrawn; nothing is deferred. Slices in risk order A, E, B, C, D per the lead's approved plan.

- **A1 — the seat prompt record.** Every approval-kind prompt in the window is recorded to `prompt-<seat>.json` — bridged or not, including prompts on Zoo-started tasks and interrupt instructions, with the workspace root. A prompt with no request id, held past the notify window, raises an UNMATCHED PROMPT alert to the lead (their own message) and the owner. A prompt whose workspace root is a main checkout (not the seat's worktree) raises WORKSPACE WRONG.
- **A2 — decide by seat.** `decideSeatApproval(ws, by, seat, decision, hash, reason)` decides the seat's CURRENT prompt by hash — lead or human only, never the seat itself. The `decide` tool and `agent-bridge decide seat=<seat> approve|reject <hash> [reason]` both reach it; a reject delivers the reason as feedback.
- **A3 — decision-not-applied never lies.** When the seat's prompt record exists but the request id does not match, the note says "could not match this request id" and lists the prompt visible (kind, text, hash, no request id when none); "nothing is waiting" only when the record is genuinely empty.
- **A4 — four distinct watchdog states.** The single "no progress for N min" is replaced by WAITING FOR A CLICK (a prompt record exists; kind, text, hash, decide forms), IDLE WITH QUEUE (waiting requests, count), FINISHED AWAITING WORK (empty inbox) and SILENT AND UNEXPLAINED (in-flight request, no host message).
- **A5 — silent-seat alert.** A fresh doorbell heartbeat with no host message and no journal note for `watchdog.silentMinutes` (default 5) raises an urgent `silent-seat` alert to the lead and the owner. Prompt-waiting silence stays A4's WAITING FOR A CLICK.
- **A6 — the lead's own alerts.** Approval, unmatched-prompt and watchdog alerts reach the policy lead as their own message whenever the issuer is not the lead, not only a cc.
- **E — the approval daemon.** `agent-bridge approval-watch`: a persistent watcher on the lead host's side (not the doorbell's editor-window tick — Codex, Claude and Zoo seats on other machines have no such tick), polling watched seats, judging every approval by CONFINEMENT — reads included: every path of every command must sit inside the seat's worktree or an allowed root (`cat /etc/passwd` and `cat ../../other/file` both reject) — with the forbidden-text stage, a per-project triage queue for odd shapes, a 2-try decide cap that escalates as UNMATCHED PROMPT (the Python helper retried 6×7 s), and a visible config (`policies/approval-daemon.json`, workspace-overridable). Replaces `zoo-work/_tools/approval_helper.py`.
- **B — wake support.** `wake-poll.mjs` ships for Claude Code and Codex (the asyncRewake exit-2 design, 60 s bound, pending task consumed on wake). `agent-bridge onboard <seat>`: discover (role card), a diff the human approves (nothing written without `--yes`), install, a test wake recorded in `wake-state-<seat>.json` (doctor reads it), and `--remove` reverses it. Codex installs NOTHING while its hook config location is unverified — the honest path, not a silent skip. `lookup_integration` now reads the runtime's own shipped bundles, so `claude-code` resolves instead of "none shipped".
- **C — unique permanent seat identity.** Every seat gets a `seat_<ulid>` id generated once at onboarding and never edited or reused, plus a renameable friendly name. `resolveSeat` accepts an id or a name; an ambiguous name is refused with the matching ids, never guessed. `list_agents` carries both.
- **D — delegation of lead capabilities.** Grants in policy.json (`{id, seat, capability, scope, grantedBy, expiresAt}`) — delegation, not joint leads. One accountable lead keeps push/merge/tag; the human or the lead grants a named seat a scoped capability (e.g. `git:push` to `refs/heads/<seat>/*`). An unexpired grant lifts the policy's refusal; a refusal names the grant that would allow the action. Defaults: no grants, and a grant expires after one day unless the grantor sets a longer expiry (fail closed). Interim, no code: the human adjusts mesh caps for the peer; nothing in policy.json is edited by an agent. Open for the owner: whether a second seat may ever merge to main, and whether grants expire by default.
- **Not verified (only a live editor shows them):** Zoo, Codex and Bob live wake; a real Claude session waking through the asyncRewake Stop hook.
- **Tests:** the slice tests are written (A1-A6, E, B, C, D) but NOT RUN on this machine — `npm install` in server/ was denied by the approval policy, so node_modules and the built mailbox are absent. The gate must be run by the lead on a machine with dependencies installed.

## 0.7.14 (2026-12-22): replies, wake state and approval alerts that no longer stall

- **Reply lifecycle.** A reply claims the request envelope first; a late or duplicate reply to a closed or failed request is refused, so nothing leaks after a terminal close.
- **Bob wake state.** The wake now tells unknown, busy and idle apart from Bob's observed loop events; unknown or busy never dispatches. Delivery keeps per-message attempts, backoff, a cap and observed confirmation.
- **Changed approval prompts always alert.** The doorbell remembers the last notified prompt hash and alerts again when it changes, to the requester and to a different configured lead.
- **Pending and orphan approvals in `status`.** Seat status lists each waiting approval (request id, hash, age) and approval records that have no request in flight.
- **Subtask-stalled alert.** With `subtasks.stallMinutes` set, one `subtask-stalled` alert goes to the lead or owner when a child task makes no progress for that long.
- Gate (short-path clean clone of 1399b2e, macOS, Node 24.21.0): 1068 of 1070. The 2 failures are the machine-specific VSIX folder test (also fails on 0.7.13) and the client-terms scan, which needs the release tag. The Windows run is not done for this release.

## 0.7.13 (2026-12-14): the agent mesh, and agents that know how to use the bridge

Gate (clean clone of the candidate, 6395f93; the CHANGELOG-only commit after it changes no code), run on macOS by one seat:
- Node 24.21.0: 1057 of 1059. The 2 failures also occur on v0.7.12 on this machine: "a malformed manifest field is reported exactly once" (reproduced on a clean v0.7.12 clone: Node's `cpSync` refuses to copy a tree into a scratch folder inside it) and "(4) under a live runner, a runner started with a rebuilt env refuses".
- Node 20.12.2: 931 of 937, 2 skipped (the mesh-pairing instruction tests, which need Node 24.7). The 4 failures are the same 2 plus 2 runner-scratch tests ("a run through the runner's real entry point..." and "a NESTED runner...") that flake on this machine. The default 120 s per-file limit was too short for `updater.test.ts` here (it takes about 128 s on Node 20 and passes alone), so this run used `AGENT_BRIDGE_TEST_TIMEOUT_MS=300000`.
- `npm audit`: 0 vulnerabilities (root and server). Node 20.12.2: the MCP server starts, lists 21 tools and sends the instructions; doctor reports no failures.
- Two independent code reviews (Codex) of the mesh; all findings fixed, each with a regression test.
- **Not done, owner decision of 2026-12-14:** the Windows run is waived. The client-terms scan ran against a dummy terms file, because the owner's `.client-terms` is not on this machine; run it on the owner's machine. The two-machine and internet acceptance test in `docs/mesh.md` has not been run. The mesh does nothing in a workspace that has not set it up.

Links paired workspaces that share no folder, on the home LAN (mDNS and an opt-in subnet scan) and over the internet (Hyperswarm hole punching, public bootstrap nodes, nothing hosted by the owner). See `docs/mesh.md`.
- **Remote seats are proxy seats.** `home-zoo` is the seat `zoo` of peer `home`, so every existing authority check (issuer, lead, `interruptibleBy`, `ownerOnly`, the git guard) decides on the receiving side unchanged.
- **Full tool parity.** `send`, `ask`, `reply`, `cancel`, `decide`, `interrupt`, `reload`, `queue`, `queue_drop`, `queue_reorder`, `update_check` route to the peer by proxy seat; `status`, `list_agents` and `transcript` take a `peer` argument. The CLI gains `--peer` and `agent-bridge mesh init|invite|accept|peers|status|caps|broadcasts|lan-address|set|revoke|start|stop|logs`.
- **Quantum-safe channel.** TLS 1.3 only, X25519MLKEM768 only, TLS_AES_256_GCM_SHA384 only; hybrid ML-DSA-65 + Ed25519 signatures for identity and every frame, bound to the TLS session. Node 24.7+ required for the gateway, which fails closed below it. No crypto is hand-rolled.
- **Default-deny capabilities per peer** (new peers get `message`, `list_agents`, `status`); broadcasts are not forwarded unless both owners opt in; a remote `transcript` returns only messages exchanged with the caller.
- **Messages are durable and ordered**: queued up to 7 days for an offline peer, delivered once, dropped if cancelled locally before they leave.
- **Doctor and status** gain a mesh row/section only for a workspace that set the mesh up.
- **Agents are now told how to use the bridge.** The MCP `instructions` were four sentences about identity; they are now the whole workflow (identity, talking, listening, answering with `reply`, control, other workspaces), built per workspace (lead seat, paired peers, GUIDE.md). Tool descriptions for `send`, `ask`, `reply`, `read_inbox` and `wait_for_messages` say when to use them, and the generated `GUIDE.md` carries the same workflow. README: "How agents learn to use it".
- **Independent review fixes (five findings, each with a regression test).** A remote seat can no longer take the name of a real local seat (`alpha-zoo`), and a peer that would is refused at pairing or re-mapping; a deeply nested frame no longer crashes the gateway (depth is capped and a bad frame closes only its link); an oversized send no longer leaves a gap in the frame sequence, and an oversized result gets a short error; a queued broadcast is dropped when forwarding is switched off before it is sent; a message that waited past 7 days is dropped, with its sender told. A second review round closed two gaps in the first: a bridge-generated reply or refusal can no longer label a real local seat as a mesh proxy, and a local name can belong to only one peer's seat (a peer whose namespace holds another peer's mapped name is refused at pairing, rejected in a hand-edited config, and refused at runtime).
- **Agent text corrected and extended.** The MCP instructions and `.agent-bridge/GUIDE.md` now explain `interrupt`, the queue tools, who may use them and that every use is audited, `needs`, `discover`, `lookup_integration`, the mesh defaults, and when not to call `reply` (a Zoo or Roo task finishing with `attempt_completion`). GUIDE.md named five Backlog.md tools and two CLI forms that do not exist; it now gives the real ones (`task_list`, `task_create`, `task_edit`, `task_view`, `get_backlog_instructions`; `backlog task list`, `backlog task create`) and says the board is already set up, so agents do not run `backlog init`. `docs/tool-audit.md` lists every MCP tool, CLI command, registry tool, extension command and integration, with what agents are told about each.
- **Two board settings now work.** The doorbell read `agentBridge.board.autoOpen` and `autoStart` from a section-scoped configuration, so both always returned their default; and it looked for the MCP entry `backlog`, but the bridge writes `backlog.md`.
- **Stale documentation removed or corrected:** the retired shared `~/.agent-bridge` layout in the README (Updates, Use, doctor, cancel, the wake hook example) and `registry/README.md`; the integration READMEs (Bob, Codex and Claude Code host types and wake paths, six bundles rather than four, `lookup_integration` is built); the init output table; the CLI usage line (`journal-hook`, `--peer`); a duplicate of `VRAG-SPEC.md` under `docs/archive`.
- **Node.** The bridge, CLI and extension still run on Node 20+. Only the mesh gateway needs Node 24.7+, and nothing in a workspace that has not set the mesh up loads it. A whole-suite run on an older Node leaves the `mesh-*` test files out and says so.
- **Licence: Apache-2.0** (`LICENSE`, `NOTICE`); `extension/package.json` no longer says UNLICENSED. The new dependencies (`hyperswarm`, `multicast-dns`) are optional and permissively licensed.

## 0.7.12 (2026-11-12): the security group, and quick fixes

Gate: the full suite on a clean clone of the candidate (5a7c5d3) passed 922 of 922 on Node 24.21.0 and on Node 20.12.2, with no temp files left behind. Each fix's new tests were seen failing first; the lead re-ran each before-and-after check:
- #182: 18 of 20 failed on v0.7.11.
- #135: 2 of 9 failed.
- #193: 1 of 5 failed.
- #194: 2 of 7 failed.
- Doctor: 2 of 2 failed.
- #147: 3 of 4 failed.
- #145: 5 of 8 failed.
- #151: 7 of 8 failed (5 new, plus the 2 strengthened resume tests).
- #120: 3 of 3 failed. A follow-up commit added 3 more, which failed on the first #120 commit.
- #153: 2 of 2 failed, each on its own assertion.

Changes:
- **#182: the CLI keeps the whole reason.** `decide`, `reload`, `interrupt`, `queue-drop` and `cancel` now keep the full reason, wherever `--workspace` sits on the command line.
- **#135: the `#98` guard keys on the working folder.** It decides by the folder the work runs in. A `cd` into a worktree counts as the worktree, and `git -C <folder>` decides on its own. Git in the main checkout is still refused.
- **#193: a prompt after a vanished one still gets its alert.** When the prompt an approval was raised for disappears and a new one arrives, that new prompt still gets its alert.
- **#194: the rejection reason reaches the worker in full, up to 4,000 characters.**
- **Doctor reads real state.** The updater line reads the workspace's update state, and the doorbell line names each seat once.
- **#147: a torn journal tail is quarantined before the next append.**
- **#145: `discover` can't claim the human or lead seat, or rename a bound seat.**
- **#151: a resumed task gets the full original brief.**
- **#120: one terminal outcome per request.** No dispatch into a starting task; a failed resume never reports finished; each request gets exactly one terminal outcome.
- **#153: audit write failures are recorded and reported; audited bodies are redacted.**

## 0.7.11 (2026-11-11) — approvals that land, and notices that arrive

Gate: the full suite on a clean clone of the candidate, Node 24 and Node 20.12.2 (results in the release PR). Each fix's new tests were seen failing first:
- #186: 3 of 5 and 2 of 2 failed on v0.7.10. The other 3 guard the pause and the no-staging rule.
- #189: 2 of 2 failed on v0.7.10.
- #160: the versions-check test file fails to load on v0.7.10, because the helper it imports is new.
- #180: 2 of 3 failed on the candidate before that fix. The third guards the real alert.
- #178: 4 of 4 failed the same way.
- #181: 3 of 5 failed the same way. The other 2 guard approve and a stale hash.
- #188: hung on the first version of the change. A message with emoji before a URL looped forever, and the fix was made before release.

Not run on Windows (no non-live Windows machine; owner ruling 2026-11-01).

**Lead actions:**
- None to perform.
- A workspace pinned with `runtime.pin` now gets one `UPDATE AVAILABLE` notice for each new tag, naming the pin. Raise the pin to accept.
- `decide`'s reason now reaches the worker when you reject a tool, command or MCP prompt. For anything else, use `interrupt` with an instruction to redirect a worker.

Changes:
- **Doctor judges the installed shim, not its version (#160).** An update hot-swaps `doorbell.js` and reinstalls the VSIX only when its shim changes. So the old versions check FAILed after every doorbell-only release. `doctor` now compares a fingerprint of the installed VSIX's shim with the one this release needs. It FAILs only when the shim really changed and has not been reinstalled, and it keeps its WARN when no VSIX is installed.
- **A pinned workspace hears about new releases (#186).** A workspace held at a version by `runtime.pin` used to log new releases silently. It now gets one broadcast per new tag: `UPDATE AVAILABLE vX (pinned at vY; raise runtime.pin to accept)`. The last tag told is kept in the updater state, so a window reload does not repeat it. `updates.paused` still means no fetch and no notice, and nothing is staged in either case.
- **A decision that is not applied says what is waiting now (#189).** When the prompt waiting is not the one decided, `NOT APPLIED` now names the prompt waiting now: its kind, its text (truncated as alerts are) and its approval hash. Or it says that nothing is waiting. A decision sent with that hash then applies.
- **No approval alert for a wait that is not an approval (#180).** A `command_output` ask is the host's "proceed while running" prompt for a command that is already approved, so it no longer raises a `<seat>-approval` alert. Nor does an ask the host answered by itself before the alert was due. A real waiting approval still gets exactly one alert, with its hash.
- **Each press is confirmed (#178).** The host's approve and reject buttons give no sign of success, so after a press the doorbell now waits for a sign that the prompt was answered. Then it reports `press confirmed`, or `PRESS NOT CONFIRMED` to both the decider and the requester, keeping the prompt's record so the same decision can be sent again. A second decision is refused while a press awaits confirmation. An `interrupt` that lands while a decision is pending settles it at once (`DECISION NOT APPLIED: the task was interrupted`) and says if a prompt may still be open in the panel.
- **A rejection's reason reaches the worker (#181).** A reject with a reason on a waiting tool, command or MCP prompt now answers the prompt with the reason, through the host's public `sendMessage`. The worker's model receives it as the rejection's feedback. A reject with no reason, or on a browser-launch prompt (which drops text), presses No as before. The `approval-decided` note says whether the reason was delivered, and names `interrupt` as the way to redirect when it was not.
- **The workspace-only filter skips links, `/NN` and quoted text (#188).** With `workers.files: "workspace-only"`, a brief naming an absolute path outside the workspace is refused. The check now skips three things:
  - a URL whose scheme is not `file:`, which ends where a path would end, so a path after a comma or bracket is still checked;
  - a standalone `/digits` token such as `/32`;
  - text in closed backticks, whether a code span or a fenced block.

  Skipped text is replaced with spaces, never deleted, and an unclosed backtick skips nothing. **An outside path written inside backticks is no longer checked.** That is the owner-approved scope: the filter guards against accidental briefs, not deliberate ones. `file:` URLs and plain paths such as `/etc/passwd`, `~/x` and `C:\x` are still refused.

## 0.7.10 (2026-11-05) — long waits, replies that wake the lead, and registry servers in host configs

Gate: the full suite on a clean clone of the candidate, Node 24 and Node 20.12.2 (results in the release PR). Each fix's new tests were seen failing on v0.7.9 first: the registry-server tests 7 of 7, the entry-field tests 2 of 7 (#184; the other 5 guard the path move, other servers, and an entry that is not an object, which a merge without the guard crashed on), and the watch-reply tests 3 of 8 (the other 5 guard behaviour that must not change). The front's ask test fails on v0.7.9 with `MCP error -32001: Request timed out` at the SDK's 60 s default; the other front test file imports the new timeout helpers, so against v0.7.9 it fails to load. Not run on Windows (no non-live Windows machine; owner ruling 2026-11-01).

**Lead actions:**
- None for the timeout and watch fixes.
- If your workspace profile lists registry servers (the source library is the shipped one), `doctor` now WARNs when no host config has the entry, and `doctor --fix` writes it into every configured host.

Changes:
- **Long waits no longer die at 60 seconds.** The front proxy forwarded every call to the core with the MCP SDK's default 60 s request timeout, so a `wait_for_messages` or `ask` longer than a minute failed with -32001 whatever `timeoutSeconds` the caller asked for. The front now gives those two tools their own wait plus a 5 s margin (capped at the core's one-hour maximum) and every other call 120 s, and it passes the caller's cancel signal on to the core.
- **`watch` wakes on replies.** `watch` accepted only new requests and `<seat>-question` / `<seat>-approval` alerts, so a worker's completion report (a reply) woke no one once the `ask` that wanted it had gone, sometimes for over an hour. `watch` and `wake` now share one filter: a reply counts as new work unless a live CLI `ask` or `wait` holds it. They record what they hold under `.agent-bridge/waiting/<seat>/`, with their pid; a dead pid counts as not held. A CLI `ask` now marks its reply read when it returns it, so `watch` does not report it again. Broadcasts still wake both, and `wake` still never re-announces a message it has already announced.
- **Profile registry servers in the host MCP configs.** A workspace profile's `registry` entries (the source-library is the shipped one) are now written into every host's MCP config by `init` and restored by `doctor --fix`, through one shared writer so the two paths can never drift. Each manifest is resolved and validated once per run, so a malformed manifest is reported exactly once, naming the registry id; only a missing manifest (an unknown registry id) is silently skipped.
- **Manifest shape.** A registry manifest's `startArgs` is an array of strings (the single whitespace-separated string the previous release shipped is still accepted), and its `source` names the built server under `server/build`, reached through the workspace runtime — the TypeScript source path cannot be spawned by a host.
- **Doctor: registry-servers WARN.** `doctor` now WARNs when a profile registry server has no matching entry in any host MCP config, with the fix command in the hint.
- **Registry entries use the workspace's runtime.** The registry entry's path uses the same runtime version as the agent-bridge entry (the workspace's pin, or its newest installed runtime), not the version of the CLI that wrote it.
- **Registry entries keep your own fields (#184).** When a host config already has the registry server's entry, `init` and `doctor --fix` now update only its `command` and `args`; fields you or the host added, such as Zoo's `alwaysAllow` list, are kept. An entry that is not an object is replaced.

## 0.7.9 (2026-11-03) — paragraph chunking for heading-less sources

Gate: the full suite on a clean clone of the candidate, Node 24 and Node 20.12.2 (results in the release PR); the new paragraph-chunking tests were seen failing on v0.7.8 (7 of 8) before the fix. Not run on Windows (no non-live Windows machine; owner ruling 2026-11-01).

**Lead actions:**
- None unless your workspace uses the source library. If it does and some sources are plain text with no markdown headings, add `"chunking": "paragraphs"` to those entries in `sources.json`; markdown sources need no change.

Changes:
- **Paragraph chunking in the source library.** `chunkMarkdown` drops all text before the first heading, so heading-less plain-text sources (for example public-domain `.txt` books) indexed as 0 chunks and could not be searched. `sources.json` now takes a per-source `"chunking": "markdown" | "paragraphs"` field (default `markdown`; markdown mode is unchanged, byte for byte). In paragraph mode the file is split on blank lines into windows of whole paragraphs, each up to `PARAGRAPH_CHUNK_CHAR_CAP` (2,000) characters; every line lands in exactly one chunk. Chunk ids are `l<startLine>` (1-based, stable across loads) and each chunk carries its own sha256, so `[S:src#l123@hash]` citations validate through the existing validator and go stale when the paragraph changes. An unknown `chunking` value warns and skips the source at load; it never crashes.

## 0.7.8 (2026-11-03) — workspace-kind bundles and an opt-in source library (#79)

Gate: the full suite on a clean clone of the candidate, Node 24 and Node 20.12.2 (results in the release PR). Not run on Windows (no non-live Windows machine; owner ruling 2026-11-01).

**Lead actions:**
- None to perform. Nothing changes for a workspace that doesn't opt in.
- A creative-writing workspace opts in through its `.workspace-profile.json` (the bundle and the `source-library` registry entry); see `registry/source-library/README.md`.

Changes:
- **Workspace-kind bundles (#79 stage 1).** A workspace whose profile names a kind (creative writing first) gets that kind's bundle: policy keys merged whole-file (validated once, written only if the merged copy passes, failing closed when no validator is available), and system tools the workspace opts into checked by doctor. System tools are never installed by the bridge, only checked. Items the owner deleted are never restored, and doctor reports them as WARN with how to restore them by hand. Validator rejections are always reported.
- **Source library, opt-in (#79 stage 2).** A port of the evidence corpus server, built with the bridge's own server (no second `node_modules`) and registered only when the workspace's profile has a `source-library` registry entry. It's not in the default tool list, and its self-test runs only in the dev gate. Tools: `query_corpus` (BM25 over chunk text, unchanged from the prior art for ASCII), `search_text` (a literal phrase, case-insensitive, NFC and accent-folded; headings are matched as a separate haystack, lead ruling pending owner approval), `search_meaning` (reports the open gap until an embedding model is approved), `catalogue`, `validate_handback`, `record_handback` and `verify_ledger`. A Unicode tokenizer uses `Intl.Segmenter`, so "cafe", "Café" and "café" find the same chunk. Each source's whole-file sha256 is checked, and doctor FAILs on a mismatch (opted-in workspaces only). A source that is a symlink, or that escapes its corpus root, is refused.
- **Citations** are `[S:<source>#<chunk>@<8 hex>]`, validated against the chunk's current hash, with the citation before the full stop, as in the prior art. Read-log sources (licence forbids copying) have no chunks: they're found through `catalogue` and `search_text`, and can't ground a COMPLETED claim. Use `[UNVERIFIED]` and name the read log in the handback notes (lead ruling, pending owner approval).

## 0.7.7 (2026-11-02) — updaters run no tests; the lead decides every approval; the bridge repairs hooks itself

Dogfooded: this release ran live in the lead's workspace before the tag (owner rule, 2026-11-01), including a live check that `updates.paused` stops the doorbell's updater before any fetch. Gate: the full suite on a clean clone, Node 24 and Node 20.12.2, 684/684 each, nothing skipped, nothing left behind. Not run on Windows (no non-live Windows machine; owner ruling 2026-11-01).

**Lead actions:**
- None to perform. After the update, the bridge repairs your workspace's hooks itself.
- Do not run agent-bridge tests in your workspace. `npm test` in a runtime folder is now an integrity check that runs 0 tests; the suite runs only in the dev workspace (`npm run test:full`).
- To hold a workspace on a version, or stop updates while a machine is busy, set `runtime.pin` or `updates.paused` in `.agent-bridge/policy.json` (owner's decision). Both now take effect on the next check.
- A worker's git writes in a worktree must be scoped `git -C <worktree> …` for `decide` to approve them (#135).

Changes:
- **#142: staging runs no tests, and the updater honours policy (owner, 2026-11-01: "Your release process is killing my machines" / "You shouldn't be running tests on other machines. These are live machines writing code and being used for business.").** The updater's staging fetches, builds (`npm run setup`), installs and checks integrity (tag on origin/main, expected build outputs, version matching the tag) — no test of any kind runs on the install target; the full suite runs once in the dev workspace before the tag and workspaces only install. New policy controls, each checked in the updater before any fetch: `updates.paused` (the pause switch), a retry cap `updates.maxStagingAttempts` (default 3, per version until a newer tag or the owner asks), a free-disk floor `updates.diskFloorGB` (default 10 GB, the lead/owner told once), `runtime.pin` stages nothing past the pin, and at most one staging-aside folder is kept (#100's smoke suite is withdrawn with this).
- **#142 round 4: `npm test` is the integrity check everywhere; the full suite is `npm run test:full`.** `npm test` (scripts/test.mjs) checks the build outputs and the three package versions, then exits. It never runs the suite, ignores extra arguments such as `-- --log <path>` and AB_TEST_FILES, and writes nothing. Old updaters (0.7.2-0.7.6) run `npm test` in their staging folder, and on the shared-home layout that folder is `~/.agent-bridge-staging`, which the earlier path check didn't recognise, so the suite ran there. The dev workspace and the release gate use `npm run test:full`.
- **#142 round 4: the updater re-reads the policy on every check, and an invalid policy.json pauses updates.** `updates.paused` now takes effect on the next check without a window reload. A policy.json that exists but fails validation pauses updates, with the reason in the state record and one broadcast. Before, the doorbell's one-time read never reached the updater, so pause, pin, cap and floor were all ignored.
- **#142 round 4: a failing staged build names its first failing line again** (a `not ok ...` line, else the first error line) in the broadcast and the state, with the attempt count and the saved-log path.
- **#142 round 4: the test runner no longer passes the nested opt-in or AB_TEST_FILES to its children,** and refuses to start two or more levels down a runner tree (`AGENT_BRIDGE_TEST_DEPTH`), even with the opt-in. Its cleanup no longer follows symlinks, so a link to a read-only file outside the scratch folder leaves that file's mode alone.
- **#113: test runs keep all scratch in a per-run folder inside the workspace and remove it at the end; every test removes its own temp folders.** Test scratch had filled the owner's disk (165 GB in the OS temp folder). The runner now gives every run its own TMPDIR inside the repo's git-ignored `tmp/` (see the test-runner entry below) and removes it when the run ends, pass or fail; every test that makes a temp folder removes it in an after() hook.
- **v0.7.7 test runner: scratch stays inside the repo, no run deletes another run's folder, and no run leaves its tests running.** Each run's scratch folder is `<repo root>/tmp/abt/<n>` (git-ignored) or under `AGENT_BRIDGE_TEST_TMP`, never the repo's parent or the system temp folder: a folder too long for tsx's IPC pipe (measured in bytes) stops the run before anything starts and names `AGENT_BRIDGE_TEST_TMP`. The end-of-run check judges only this run's folder and the new entries in its base, while the run still holds its lock; another run's folder there is not counted, and new scratch in the system temp folder gets a `temp warning:` line, never a failure. Each run owns its folder: a `.agent-bridge-run` file inside names the runner's pid, start time and (macOS, Linux) its tests' process group, and a run deletes only its own. A later run deletes a killed run's leftover as soon as the runner's pid and the tests' group are both gone; while either runs it is kept, and after 24 hours a `WARNING:` line says the pid may be reused and how to remove the folder by hand. On Windows (no process groups) a leftover is deleted only once its pid is dead and it is over 24 hours old. Only a base the runner created (marked `.agent-bridge-test-base`) is ever swept, and the marker is never removed while anything is left in the base. The tests run in their own process group: SIGINT, SIGTERM, SIGHUP, SIGALRM, SIGQUIT, SIGUSR1 and SIGUSR2 to the runner are passed on to all of them, a second signal or 5 seconds sends SIGKILL (Windows: `taskkill /T /F`), and the runner removes its folder, releases its lock and exits with 128 + the signal number. An uncaught error, an unhandled rejection or an early `process.exit` SIGKILLs the tests' group, removes the folder and releases the lock too. Folder removal uses `rmSync`'s own retries (EBUSY on Windows). A top-level run holds `run.lock` (pid and start time, one exclusive create) in its base, so a second run on the same base refuses even with a rebuilt env (the recursion of 2026-11-02); a lock whose pid is dead, or an empty one over a minute old, is replaced. The runner and the updater share one `killTree` (extension/kill-tree.js). `npm test` prints that it is an integrity check, that 0 tests ran, and that the release gate is `npm run test:full`.
- **v0.7.7 test runner, round 10: a test that leaves a process running fails the run.** When the tests end, a process still in their process group (macOS, Linux) is stopped (SIGTERM, then SIGKILL after 5 seconds) before the run's folder is removed, one line says the run left processes behind, and the run exits non-zero. The runner never signals the tests' group once it has seen it gone (its id may be reused). Any base the runner creates, including one re-created after another run removed it, carries the `.agent-bridge-test-base` marker. At the end of a run, a numeric folder in the base counts as another run's only if its owner file names a live pid other than this runner's, or it has no owner file, appeared during this run and is under a minute old; any other is reported as left behind. The runner's crash test hook works only in a runner started from a test. Tests must not detach their own children: a detached process is invisible to the runner (README, Test).
- **v0.7.7: the pin and the command record.** An install above `runtime.pin` reports `above-pin` with its own message. After a reload, doctor reports the worker command list as not yet applied until the next task applies it again, as information, not a warning.
- **Every worker approval can be decided by the lead (#97).** A missed approval prompt is re-read from the worker's task log, and its alert carries the hash. The root cause is fixed too: late output from a command the lead just approved no longer wipes the next prompt. Before this, the owner had to click.
- **The bridge repairs hooks itself (#119).** doctor --fix and the doorbell repoint stale hooks and restore missing ones. init writes hooks by default (`--no-hooks` opts out). No message tells the owner to run a hook step. A config never moves to an older runtime, and doctor FAILs on a stale hook CLI or on a config pointing at an older runtime.
- **A nested repo's worktree is pinned, not refused (#135).** A brief naming a worktree of a clone inside the workspace starts, pinned there. The worktree pin names both main checkouts. decide approves only git writes scoped with `git -C` to a worktree, and reads past `-C`.
- An owner quote in the shared guide code no longer names a workspace.
- **#128: the default-toolset self-heal picks the newest runtime by version number and ignores the updater's state files** (found while running the candidate in the lead workspace).
- **#97 follow-up: a message clears a pending approval only when it is not an ask and is newer than the ask by its own ts — partial output that starts after the ask (the auto-approved command's own output) clears it; partial updates of a message that started before the ask never do, and the press clears the wait timestamp** — no time window is left to expire. Zoo ui messages carry a ts (observed Zoo 3.91 bundle, corpora/vendor/zoo-code/observed/delegation-events-3.91.md); recording the ask's ts and comparing ends both live failures: partial updates of a message that started before the ask were wiping the recorded ask minutes after the press-race window (6a3d875) expired, and the press itself left the wait timestamp set, firing a "not captured" alert on every press. A message with no ts cannot clear (fail-safe, logged once per task). The press-race env var (AGENT_BRIDGE_PRESS_RACE_MS) is gone. The ui-log recapture path stays feature-detected but never runs on real Zoo 3.93, whose API exposes no ui-message reader (checked in the installed 3.93 dist/extension.js).

## 0.7.6 (2026-11-01) — the doorbell starts again under the 0.7.4/0.7.5 extension

Urgent patch. It touches the shim, so a Windows run of the shim tests comes before the tag.

**Lead actions:**
- Since the 0.7.4 extension, the worker windows in your workspace have had no doorbell: `agents` shows the worker offline, and briefs aren't delivered. The automatic update runs inside the doorbell, so this release has to be pulled in once with "Agent Bridge: Check for updates" from the command palette in any window, then a window reload. After that, check that `agents` shows the worker alive, and re-send its brief.

Changes:
- **The doorbell no longer fails to start (#130).** The 0.7.4 shim registered "Check for updates" and "Show status" before loading the workspace doorbell, which registers the same command ids. VS Code throws on a duplicate id, so every doorbell's start() threw and the window was left with none. The shim now registers its palette commands only while the window is idle. The doorbell skips an id that's already registered, rather than throwing.
- The idle window (#86) had the same clash with the idle doorbell's updater, and that's fixed too.

## 0.7.5 (2026-11-01) — v0.7.4 installs on Windows

Patch. Windows runs before the tag, because it fixes checkout bytes on Windows.

**Lead actions:**
- On Windows, install this release in place of v0.7.4, which the updater refused there. macOS workspaces on v0.7.4 just take it.

Changes:
- **The shared library, the registry and the integration bundles check out LF on Windows.** `.gitattributes` pins `library/**`, `registry/**` and `integrations/**`, as `rules/` and `policies/` already were. Without it, Windows checked library/owner-rules.md out with CRLF, its sha256 no longer matched library/CATALOG.json, and the staged suite failed.
- **Tests import by file URL:** test/b110 uses `pathToFileURL(...).href` for its dynamic imports. Windows rejects a bare `c:` path (ERR_UNSUPPORTED_ESM_URL_SCHEME).

## 0.7.4 (2026-11-01) — installable from 0.7.2, a ready workspace on first install, the watchdog

Minor tier: it doesn't touch the updater, the shim or the front, so the full suite runs on Node 24 and 20.12.2, plus a full run in a clean clone at a release tag with no terms file (#121).

**Lead actions:**
- Install this release in place of 0.7.3. A 0.7.2 updater can't install 0.7.3 (#121); it can install this one.
- After the update, run `agent-bridge doctor` and check that the toolset line names the Backlog.md board and that `.agent-bridge/GUIDE.md` exists.
- Read rules/worker-commands.md revision 8, §6: GitHub limits are for workers. Leads manage their workspace's issues and PRs, and agent-bridge's, by default.

Changes:
- **v0.7.3 can now be installed from 0.7.2 (#121):** a 0.7.2 updater runs the full suite in staging, and the client-terms scan failed there because a consumer has no terms file. On a commit that is exactly a release tag, the scan now passes with a visible note (it ran at the release gate). On any untagged commit, a missing terms file still FAILs (#96).
- **A ready workspace on first install (#95):** Backlog.md is part of the default toolset and installs without a profile. init and the session-start self-heal install the default toolset and the shared library (#85: owner rules, the worker-command rulebook, the ADLC process) and generate `.agent-bridge/GUIDE.md`: what is installed, how to use it, the rules, and where the plan and backlog live. doctor shows the toolset and the guide.
- **init writes hooks only with `--hooks` (#111),** the owner's action, matching doctor. Without it, init prints the one line the owner runs. A workspace with a missing or empty runtime is repaired from a release, or init exits non-zero with the reason before writing anything.
- **The watchdog (#108):** an in-flight request with no progress for `watchdog.noProgressMinutes` (default 10) alerts the issuer and the live lead once, quoting a waiting prompt and its approvalHash so `decide` can answer it. The queue shows each entry's age, and `agents`/`status` show the last progress.
- **doctor names the host's always-allow toggle (#110)** as the cause when Zoo rewrites the project MCP config, and **the registry's Backlog.md entry (#109)** carries the real 1.55.3 tool list.
- **doctor's ipc-vars check gives the Windows fix on Windows.**
- **Worker-command rulebook revision 8:** §6 says the GitHub limits are for workers, and leads manage issues and PRs by default (owner ruling 2026-11-01; sha256 56ec04b3…, approved by the owner).
- **Tests:** the #95 tests no longer depend on the extension installed on the machine. `run-tests.mjs` honours positional test files.

## 0.7.3 (2026-10-31) — the owner's controls: approved worker commands, the data-loss guard, workspace-only workers, update and reload on request

Touches the updater, the front end and the shim, so it gets the major test tier: the full suite on Node 24 and 20.12.2 and a Windows run before the tag (docs/process/adlc.md).

- **The owner-approved worker-command rulebook is applied to every roo-family worker (#62):** `rules/worker-commands.md` revision 7 (sha256 a5a7fa6a…), machine-readable in `rules/worker-commands.json`. Deny wins. It's applied through the task configuration, never `setConfiguration`. doctor reports drift.
- **The data-loss guard (#98):** a request naming the main checkout is refused. The worker is pinned to its worktree. `decide` won't approve a git write in the main checkout.
- **Workers stay inside the workspace (#78):** under `workers.files: workspace-only`, a brief naming a path outside the workspace is refused and bounced to the sender.
- **The doorbell attaches without a reload (#84),** when a window opened before `init`. Its own heartbeat means doctor and `agents` no longer report a worker as live when only its MCP server is.
- **A lead can apply an update and reload a window over the bridge (#86, #88):** the `update_check` and `reload` tools, lead or human only. An approval-stuck worker no longer blocks a reload forever. There's a `status` tool and CLI, and the palette commands work in idle windows.
- **The front end passes the worker's identity through (#106):** no more phantom `agent-bridge-front` seat.
- **`init --lead`, `--workers-git` and `--workers-shell` (#89).** A tracked host config holding other servers isn't git-ignored.
- **Per-workspace runtime, nothing outside the workspace (#102, #103):** an existing workspace's runtime comes from the newest release tag, not the home install. doctor FAILs on a bridge config, process or state path outside the workspace.
- **A lighter staged run on update (#100):** the updater runs a small, low-priority, time-capped smoke check, not the full suite.
- **No silent skips (#96):** a missing prerequisite fails the gate. The client-term scan needs its terms file.
- **session-memory is withdrawn from the shipped registry until v0.8.0** (owner, 2026-10-31). Meaning search returns with the approved embedding model. The vrag data migration stays.
- **Tests:** spawned TypeScript children reuse the runner's tsx loader (#63). A flaky test now polls (#83).

Not in this release:
- the first-install default toolset and agent guide (#95);
- the front-end and alwaysAllow rewrite (#110);
- the registry backlog.md entry (#109);
- init writing hooks only with `--hooks` (#111);
- the watchdog (#108).

## 0.7.2 (2026-10-31) — Windows workspace runtime install

- **The runtime copy works on Windows (#100):** `fs.cpSync` hands its filter long-path names (`\\?\C:\...`) on Windows, so the copy filter in `ensureRuntime` (cli/agent-bridge.mjs) compared the wrong paths. A source folder named `staging`, where `installRuntime` stages, was filtered out entirely, so every staged test run failed `test/vendored-copy.test.ts`, and the `.git` and `.agent-bridge/` exclusions never applied. The filter now strips the prefix first. A new test migrates a home install and checks `.git` is not copied; it is red without the fix on Windows.

## 0.7.1 (2026-10-31) — Windows can install 0.7.0's features

A test-only hotfix: v0.7.0's own tests failed on Windows (#100: 4 failed, 1 cancelled), so no Windows updater could install it. The product code is unchanged from 0.7.0.

- **isolation.test.ts:** imports `doctor.ts` through `pathToFileURL`, not a raw path (ERR_UNSUPPORTED_ESM_URL_SCHEME on Windows).
- **run-tests-log.test.ts:** runs `npm.cmd` under a shell on Windows, as `scripts/setup.mjs` does, with that call's paths quoted.
- **front-migrate.test.ts:** waits for the swap by polling (up to 30 s) instead of a fixed 700 ms, then still checks that exactly one swap fired.
- **updater-v065.test.ts:** the seat stays busy until the waiting-idle record is seen. The 2 s blind fallback, which fired before the idle wait began under a full Windows run, is removed; deferLimit bounds the wait.
- Each of the four passed alone on Windows; all four failed only under full-suite load.
- The version fields in the two lockfiles, left at 0.6.6, now match.

## 0.7.0 (2026-10-31) — hot load, the front end, interrupt and the owner channel

The bridge updates itself without losing its place (owner, 2026-10-25: "It is supposed to hot load and pull updates itself and not lose where it is."). Written from the git log and the briefs `v070-hot-load`, `v070-front-end`, `v070-bug-sweep`, `v070-bug-sweep-2` and `v070-interrupt-owner-channel`.

- **Shim and doorbell split (#31, Task 13, 6defa6e):** the extension is a thin shim plus a hot-swappable `doorbell.js`. An update swaps `doorbell.js` with no window reload; a reload happens only when the shim itself changes.
- **The updater swaps the doorbell (Task 14, 990b272):** on update it swaps the doorbell, rolls back a failed swap, and reloads the window only for shim changes.
- **A failed doorbell swap survives a reload (front-end part 0, d682c90):** a failed swap restores the previous release as the runtime's current version, so the updater retries rather than treating the bad one as installed; activation falls back to the next newest release, then to the shim's own folder, and a doorbell that threw part-way through `start` is stopped so no listeners are left behind.
- **Hot-swappable MCP front end (Task 11, 2abe968):** `server/src/front.ts` and `server/src/core-manager.ts`. The agent-side transport never closes during a swap; requests already sent finish on the core that received them, new requests go to the newest core, messages sent during a swap arrive exactly once, and a changed tool list sends `notifications/tools/list_changed`. A core that fails to start leaves the old core serving.
- **Front-end version, triggers and config migration (Task 12, 203cb9b):** the `UPDATE APPLIED` triggers, doctor's `front` check (front version against the installed runtime, plus the last swap result from `front-state.json`), and `init` / `doctor --fix` writing MCP entries that point at `front.js`, with self-heal migrating old entries.
- **Bug sweep 1 (ff72c47, 52bec29):** #49 — CLI `ask` prints alerts to stderr and keeps waiting, plus a new `wait <messageId>` command, and `watch` matches `<seat>-question`/`<seat>-approval` subjects from the registry; #41 — bridge-generated `CANCELLED` replies are signed by the bridge seat, not the recipient.
- **Bug sweep 2 (5291951, 1b58725, 4046ddc):** #48 — the approval fallback alert says the prompt was not captured, with the task id and the last message seen; #45 — a held request gets one queued notice to its requester, and `wake <seat>` reports the seat's inbox state and exits non-zero with no waker; #54 — the doorbell's own `isIdle` applies the v0.6.2 liveness rule.
- **Interrupt and queue control (#59, 66d6d9b):** `agent-bridge interrupt <seat> [reason]`, `queue <seat>`, `queue-drop <seat> <messageId>`, `queue-reorder <seat> <messageId> [beforeId]` (MCP tools `interrupt`, `queue`, `queue_drop`, `queue_reorder`). Authority comes from `policy.json` (`lead`, `interruptibleBy`), never self-granted; every interrupt, drop and reorder is audited in the hash chain.
- **Owner notified on interrupt (#55 interim, 66d6d9b):** one editor notification in the owner's window for each owner-level event (update failed/deferred/waiting, seat gone STALE, task blocked or interrupted, approval pending), each carrying the one action to take.
- **Board auto-start and recovery (DEL-21, b96c2dc):** the board waits up to 30 s to answer, opens once per window session, is restarted by a 15 s watchdog with back-off (and a board served by another window is left alone), spawns through `process.execPath` with errors reported, and takes its tool pin from the registry.
- **The test runner writes its own log (817cdbe, b85f582):** `npm test -- --log <file>` writes the full output and prints only the outer run's summary, so no `>` redirect is needed.
- **The updater reuses a complete staged release and bounds the aside folders (#54, 88d942e):** doctor WARNs with the count; on Windows, the staged run's process tree is killed with `taskkill /T /F` (0e6f548).
- **A lock-held update check is not a failure (#80, 747cd84):** it records `skipped-locked` and broadcasts nothing; a real failure always names the tag.
- **A fresh workspace installs its runtime from the newest release tag, never a home copy (#81, aad637e, 589f9ae, a98da6f):** with no reachable tag, `init` fails clearly. The README describes the per-workspace install.
- **writeAtomic retries a locked rename (#54, 3464881):** it retries on EPERM or EBUSY, then fails naming the file; stale tmp files are swept.
- **Tests:** spawned TypeScript children reuse the runner's tsx loader, which fixes a clean clone on Windows (#63, 03ab5b4); a flaky shim-update test now polls instead of sleeping (#83, a42e2ad).
- **The worker-command rulebook (#62):** `rules/worker-commands.md` revision 7, sha256 a5a7fa6a…, approved by the owner on 2026-10-31. It ships as a document; the code that applies it to each worker comes in 0.7.3.
- **Includes 0.6.6, the lead's `decide` (7509e33),** which wasn't released on its own.

Not in this release:
- #62 applying the rulebook, and #84 attaching the doorbell without a reload: built, under review, coming in 0.7.3.
- Meaning search and recall (plan Tasks 7 to 10): the owner approved the embedding dependency on 2026-10-31; coming in 0.8.0.

## 0.6.9 (2026-10-30) — close the v0.7.0 stage 1 review gaps

Written from the git log and brief `v069-stage1-gaps`.

- **Doctor reports journal write failures (part 1, 07e69cc):** a failed journal append (disk, permissions, a broken chain) is recorded in `write-failures.jsonl` and FAILs `doctor`, naming the seat, the time and the error; the journal itself stays intact.
- **End-to-end handover-resume (part 2, 8297919):** one seat starts a task, writes notes and steps, its window reloads (simulated with the fake host), auto-resume restores the goal, notes and last step, and `resume` returns them in order with the chain verified. The summary carries decisions and promises; the index keeps each task's first offset.
- **`resume` prunes (part 3, 94f2405):** evidence superseded by a later entry, and `blocked` entries already resolved, are left out of the resume summary but stay in the journal.
- **`doctor --fix --hooks` restores every hook (part 4, 4508632):** every hook event the bridge installs for each host (Claude Code's SessionStart, PostToolUse, UserPromptSubmit and Stop, and Bob's equivalents) through the shared `writeHostHooks`, at workspace scope only.
- **No hard-coded seat name (part 5, 6a03811):** the bridge's seat identity in `resume` comes from `BRIDGE_SEAT`, not the literal `"agent-bridge"`; a renamed bridge identity still works.
- **Tests (daa6ca8):** two tests asserted the old single-event hooks WARN wording and now match the listed-events text. **Vendored copies (f915b8d):** the vendored journal/resume `.mjs` copies are refreshed from `server/src`.

## 0.6.8 (2026-10-30) — one bridge copy per workspace, installed from a release

The owner's ruling (2026-10-30): "I keep saying that it's one copy per workspace because the Bob brief case is project specific and the roles are local to the workspace and not global." Written from the git log and brief `v068-workspace-runtime`.

- **The runtime installs into the workspace (#53, Task 12b, 323870c):** `setup`, the updater and `doctor --fix` install and update the bridge into `<workspace>/.agent-bridge/runtime/<version>/`, from the GitHub release tag. The home, staging, previous, lock and state locations all move under the workspace runtime; nothing is written under the home folder except the editor extension.
- **Migrate a shared install (M1, 4432dba):** a workspace still using `~/.agent-bridge` is moved to its own runtime by the self-heal repair; the home copy is left untouched (read-only) until no workspace uses it.
- **Replace a vendored copy (d83ccb1):** `doctor` WARNs on a vendored bridge copy committed in the tree; `doctor --fix` installs the release runtime, regenerates the host configs to point at it, and leaves the vendored folder for the workspace's lead to remove through its own review gate.
- **Setup from `.workspace-profile.json` (1d6e9a5):** `init` reads the profile and installs each registry tool it lists, along with the opt-in bundles of v0.6.6; host configs use host variables only and are git-ignored.
- **Committed host configs (M5, 84909f1):** a workspace that tracks `.mcp.json`, `.roo/mcp.json` or `.bob/mcp.json` containing a home or absolute path fails `doctor`; `doctor --fix` regenerates the file, git-ignores it, and removes it from the index without deleting it.

## 0.6.7 (2026-10-30) — the bundle fixes

Written from the git log and brief `v067-bundle`.

- **#74 (b3b434c):** a client-term scan test (`test/client-terms.test.ts`) reads its terms from a git-ignored `.client-terms` and scans every tracked file plus HEAD's author and committer names, failing on a hit without printing the term; the agency name in the old handle `*-response` is replaced with generic wording ("the bid workspace", `ws-a` in tests). Past commit history stays as it is (owner, 2026-10-30, fix forward only).
- **#76 (4a5f181):** `agents` shows each seat's in-flight request id and its age in minutes; the doorbell clears an in-flight marker whose host task no longer exists, audits the clear and tells the requester `CLEARED STALE: …`, so the queue moves.
- **#29 (1c397e4):** the doorbell alerts "waiting for a human approval" only for an ask that is still unanswered after the grace period; the three recorded false-alert cases each have a test.
- **#69 (d1ff40e):** when the live install's local main has local commits or edits, the updater archives them to `archive/live-<timestamp>`, resets to the release tag, audits it, and `doctor` reports a WARN naming the archive branch. The archive branch is never deleted.
- **vrag migration (8ada056):** merges `origin/main` (registry/, vrag moved to `registry/session-memory`); the updater moves any `vrag/data` or `vrag/.chroma` into `<workspace>/.agent-bridge/session-memory/`, never deleting the source until the copy is verified (byte counts match), and audits the move. Existing data answers from the new location; registry self-tests are wired into `npm test`.

## 0.6.6 (2026-10-30) — Bob integration fixes (brief v066-bob-integration-fixes)

PR #68 rebuilt to the lead's review and the owner's two decisions of 2026-10-30 (bundles opt-in per workspace, with deletes respected; the `yaml` package replacing the hand-written parser). All on top of the lead-approve line:

- **Bundles are opt-in per workspace** (owner's decision): a bundle installs only when the workspace's `.workspace-profile.json` lists it — `bundles: ["ibm-bob"]`, or `workspace_tools: ["backlog.md"]` for the board bundle. Nothing installs anywhere else.
- **A deletion stays deleted** (owner's decision): a file, mode or config key the owner removes after the bundle wrote it is never reinstalled; it is reported `deleted` and `doctor`'s new `bundles` check shows WARN naming what is gone and how to restore it. The old every-10-minute reinstall is gone.
- **`yaml` 2.9.1 (ISC, pinned exact)** replaces the hand-written YAML block parser in `extension/integrations.js` (owner's decision). Mode entries append through the document model at the file's own indentation; the configKeys merge keeps every other key's order and comments; `setBlock`'s `$&`-mangling `String.replace` is gone with the parser. The library ships inside the VSIX (`npm run setup` copies it into `extension/node_modules`).
- **One copy per workspace**: no `~/` or absolute-path expansion anywhere in `integrations.js`; `~/…` and absolute `mcpTimeout` configs are skipped; the ibm-bob timeout is written only to the workspace's `.bob/mcp.json`, and `.bob/mcp.json` is edited through the yaml document model's node ranges so the rest of the file keeps its exact bytes. The codex registry entry no longer declares a home-folder `hooksPath`; every declared `hooksPath` is workspace-relative.
- **The current-chat OS Return press is removed**: filling Bob's chat and pressing Return through macOS could land on an approval button, and nothing the bridge does may press approve or reject. Delivery is a new task in the same panel, or the agent's own listener; the Accessibility permission monitor remains only for hosts that need an OS permission for their own wake path.
- **MCP timeout in range**: the ibm-bob bundle now writes 300000 ms (the documented range is 30 s to 5 min), not 3600000.
- **`lookup_integration` reads the bundles that ship with the extension** (never `~/.agent-bridge/…`): the vendor must be a shipped slug, the version a plain dotted number (no `..` traversal), and version selection uses a semantic sort (0.153 ranks above 0.99). Extracted into `server/src/lookup-integration.ts`, unit-tested.
- **Board auto-open**: the Backlog.md CLI is found through the workspace profile's registry entry (pinned 1.55.3), never a fixed `tools/backlog/...` path; no workspace code runs in an untrusted workspace; the probe retries (6 attempts, 500 ms apart) after the server starts.
- **doctor**: new `bundles` check — WARN on owner-deleted bundle items, OK on a healthy or empty install.
- **READMEs**: the integrations README no longer says "Documentation only" (bundles install, opt-in); the ibm-bob README no longer claims `bobide-insiders chat --reuse-window` is "confirmed working" (its own header contradicts it) and keeps the rejection as history; global (`~/.…`) hook recommendations are replaced with workspace paths; the owner's first name, the workspace name and machine paths are removed.
- **Tests** write their scratch files under the repo's gitignored `tmp/` and clean up (no more `os.tmpdir()` litter). New `test/v066-bob-integration.test.ts` covers every behaviour above, written first and seen failing.

Tests: 303/303 on Node 24 and on Node 20.12.2 (`node --import tsx --test --test-timeout=120000 test/*.test.ts`); run output in `tmp/v066-gate-node24.txt` and `tmp/v066-gate-node20.txt`.

## 0.6.6 (2026-10-30)

The lead approves a worker's waiting prompt through the bridge, and stuck requests are flagged (brief v066; owner's words: "i also asked for a way to allow you to click the run request on zoo"). Zoo waited 17 hours on one `npm test` approval.

- Zoo 3.93 read log first: `pressPrimaryButton`/`pressSecondaryButton` are webview invokes on the extension's exported API (`approveCurrentAsk` also exists); `tool`/`command`/`use_mcp_server` asks are answered by the primary button (corpora/vendor/zoo-code/observed/approve-buttons-3.93.md).
- The `zoo-approval` alert now carries `approvalHash`: the sha256 of the exact pending prompt (the kind plus the full detail), with the decide command line spelled out in the alert.
- New `decide` MCP tool and `agent-bridge decide <requestId> approve|reject <hash> [reason]` CLI: only the request's issuer or the policy `lead` seat (or the human seat at the CLI) may decide; anything else is refused and audited (`approval-decide-refused`). An applied decision is audited (`approval-decided`) and journaled as a `decision` entry, and the worker is told who decided and why.
- The doorbell applies a decision only while the prompt with that hash is still the one waiting — an equality check on the hash, no text matching, no command classification. A changed or gone prompt gives `NOT APPLIED` and nothing is pressed.
- Owner-only list: commands in policy.json `approvals.ownerOnly` (command prefixes, or flags such as `--no-verify` matched anywhere) are never pressed; they give `REFUSED: owner-only` at decide time and raise an owner notification while they wait. **Empty by default**: the owner delegated approval to the lead, verbatim on 2026-10-30: "So long as Bob or the master is following the oven adlc and the rules in the workspace and they are building to the agreed backlog then I approve delegated control" and "I do not want to constrain Claude from working on my behalf so the rules need to allow this".
- Lease: a request busy with no new step for N minutes, or waiting on an approval for M minutes, sends the requester one `possibly stuck` message; the next only after progress resumes. Defaults N=30, M=10, configurable in policy.json as `lease.stepMinutes` / `lease.approvalMinutes` (validated; both positive minutes).

Tests: 232/232 on Node 24 and on Node 20.12.2 (`node --import tsx --test --test-timeout=120000 test/*.test.ts`); run output in `tmp/v066-gate-node24.txt` and `tmp/v066-gate-node20.txt`.

## 0.6.5 (2026-10-29)

v0.6.5 finish (three worktrees merged) plus v0.7.0 stage 1:

- K/#44: a VSIX install that fails after the swap records `swapped-not-installed` and is retried on every later check; the editor-CLI install is the fallback; `UPDATE FAILED` is broadcast once per failure.
- 7/#54: `waitIdle` uses the v0.6.2 liveness rule — busy comes from `busySeats()` by name, not from the stack being non-empty; while it polls, the state file records `waiting-idle` with the busy seats' names (shown by doctor and the status command).
- Item 11: the update lock records pid/acquiredAt/phase; a lock whose holder pid is gone, or held past the defer limit by a live pid in `wait-idle`, is taken over with the takeover logged and recorded; legacy plain-pid locks still work; `another-window-updating` is never an `UPDATE FAILED` broadcast.
- #63: staged build/tests run with a clean env (no `ELECTRON_RUN_AS_NODE` or `VSCODE_*`) on the system node; a failing run's output is saved next to the state file and the failing test is named in the broadcast and state record.
- #50: `${HOME}` in MCP configs resolves with `USERPROFILE` rules when only that is set (Windows), each host keeps its own syntax (`${env:HOME}` for roo, `${HOME}` for claude-code), and `checkMcpConfigs` FAILs on a literal `${` left after expansion (Windows behaviour to be verified on Windows by opstrading).
- O/I+#43: duplicate config files are de-duplicated into one entry per file; the registry covers VS Code stable and Insiders `extensionsDirs`, including Bob's.
- #51: session-start takes the Claude seat from `policy.json` or the host registry (`defaultSeat`), with the #51 fallbackSeat when no name is given; the watcher hint names the policy lead's seat.
- #48: an approval alert carries the exact command or question text, not a truncation; the owner notification for the same approval carries it too (#55).
- #59: a cancel during a delegation cancels the subtask (the stack top), and the requester gets exactly one `CANCELLED` reply.
- #55: one editor notification per owner-level event kind (update failed/deferred/waiting, seat stale, blocked, interrupted, approval pending); repeat ticks raise none; `another-window-updating` raises none.

v0.7.0 stage 1 (#31):

- Journal: per-seat hash-chained journal at `.agent-bridge/journal/<seat>.jsonl` — append-only, sha256-chained via the shared chain helper (moved out of `mailbox.ts`'s audit trail), kinds goal|step|evidence|decision|promise|blocked|done|abandoned, sources bridge|host|hook|agent; entry text capped at 4,096 chars; secrets (AWS access-key ids, bearer tokens, `sk-` keys) are redacted before anything is written; torn last lines from a crash are skipped by readers.
- Bridge journaling and the `note` tool: the bridge writes journal entries for its own events, and agents add intent entries through the `note` MCP tool (in the shared tool list).
- Hook journaling: host hooks (Claude Code and Bob `PostToolUse`/`UserPromptSubmit`/`Stop`) journal their events; hooks are never written without `--hooks` (owner-only rule §9).
- Doorbell journaling: the doorbell journals the host task lifecycle, including the `blocked` event.
- Resume tools: `buildResume` produces a summary of ≤ ~2,000 tokens (8,000 chars) with the sections "Open goals", "Evidence", "Blocked on"; `readForResume` reads a seat's journal through the per-task offset index (rebuilt when missing or stale), so a 50,000-entry journal resumes in under 1 s.
- Auto-resume: on a reload with the host task gone and the request unfinished, exactly one new task is started whose text begins with the resume summary plus "You were interrupted; continue from here.", one `RESUMED <message id>` note is sent, nothing is re-run; session-start prints the seat's open goal from its journal (the resume note, kept alongside the #51 fallbackSeat in the merged CLI).
- #31 interim: after a swap the window reloads without a prompt when idle; an open doorbell task defers the reload (never reloads mid-task).

Tests: 222/222 on Node 24 and on Node 20.12.2 (`node --import tsx --test --test-timeout=120000 test/*.test.ts`); run output in `tmp/v065-gate-node24.txt` and `tmp/v065-gate-node20.txt`.

## 0.6.4 (2026-10-26)
- #62: the owner's approved command lists reach roo-family hosts. Owner's words: "that will mean i am a bottleneck". `policy.json` `workers.commands {allow, deny}` is validated (single-line prefixes, at most 500 each). The doorbell applies the lists with the next task it starts, through the task's own configuration: in Zoo 3.91, startNewTask → createTask → contextProxy.setValues plus the global setting. That never touches the provider (API) profile, which `setConfiguration` would re-save. The lists are applied only when they change, and every application is recorded in the audit trail and broadcast (`COMMAND POLICY APPLIED`). doctor's new `command-policy` check shows any seat still pending. Zoo reads `allowedCommands` from settings only once, so editing settings.json alone had no effect.

## 0.6.3 (2026-10-26)
- #57: in a multi-root window the doorbell no longer attaches to the first folder holding any `.agent-bridge/`. Seats had split across a stray mailbox in a parent folder and the real one, so a live seat looked dead and its mail went unread. Owner's words: "i need this to be fixed properly". The fix detects dynamically, with nothing hard-coded:
  - **Ranking.** Folders are ranked: this host's own config naming agent-bridge, then the init marker, then any registered host's config. A tie at the best rank attaches to nothing, and the owner and the tied mailboxes are told.
  - **Init marker.** `agent-bridge init` writes `.agent-bridge/init.json` (`bridgeVersion`, `hosts`, `at`, `via`). A folder configured before the marker existed keeps working and gets the marker on first use (`via: "legacy"`).
  - **No mailbox without init.** No send, read, heartbeat, seat name, audit entry, cache or in-flight write creates `.agent-bridge/`, or writes into one that was never initialised. Such a call errors with "run `agent-bridge init`". The server's walk-up from the cwd passes over a stray mailbox.
  - **Stray mailboxes.** One that was never initialised is reported to the owner by path, and is never attached to or deleted.
  - **Updater.** It starts on every activation path, including a window that attaches to no workspace (none configured, ambiguous, or no agent extension). With no mailbox it broadcasts nothing and records why in its state file (`status: not-attached`, plus `attach` on every later record).
  - **CLI.** A folder that was never set up gives a one-line `agent-bridge: … not initialised …` and exit 1, not a stack trace.
  - **Doctor.** A new `mailboxes` check covers the open folders, plus those of any workspace file in the folder or its parent that lists it. It WARNs on a stray or a second mailbox, and FAILs when two folders are configured for one host.

## 0.6.2 (2026-10-26)
- #45 hotfix: a seat is never blocked for good after a window reload. Owner's words: "fixed in an update … without hardcoding any fixes". Decisions use the host's own signals, with no per-host timeouts:
  - A request re-attached after a reload is released with an `INTERRUPTED` note when the host shows its task is not running: no event since activation, and history last active before activation. It is also released when the task is not open and the host cannot report its history.
  - A task restored into the panel that is not running no longer blocks queued requests. It is set aside, it stays in the host's history, and the requester is told.
  - A task that shows activity is never evicted.
- Heartbeat on its own timer. Seats declare `beatEveryMs` and report an `inbox` state (attached / busy / waiting). `listAgents`, `agents` and session-start show a seat as STALE once it misses 3 of its own beats.
- The doorbell logs which build activated, and where. A tick error is broadcast once (`DOORBELL ERROR`) instead of only being logged.

## 0.6.1 (2026-10-26)
- Hotfix: one installed Zoo produced two doorbells in each window, because extension ids were compared case-sensitively (registry `zoocodeorganization.zoo-code`, VS Code `ZooCodeOrganization.zoo-code`); two doorbells polling one inbox could start a request twice. Ids are now compared case-insensitively, and one window never runs two doorbells for the same seat. Owner's instruction: fix urgently.
## 0.6.2 (2026-10-26)

- #32 (A): `init` records the host ids it configured in `.agent-bridge/policy.json` `initHosts` (merged, never overwriting other keys); repairs restore exactly that set, and a workspace with no recorded hosts restores nothing and WARNs to run `agent-bridge init`.
- #32 (B): `doctor --fix` repairs bridge-owned files only, through the same functions `init` uses (mergeJson, the `.gitignore` append): the agent-bridge entry in each recorded host's MCP config (other servers untouched), the `.agent-bridge/` line in `.gitignore`, and `alwaysAllow` for the bridge tools in roo-format configs. One line per repair, `BRIDGE HEALED <what>` broadcast to the workspace's seats. Hooks are never written without `--hooks` (owner-only, rules §9); the Claude Code project-server approval, stale seats, another-branch host configs and the session-wide IPC variables stay WARN with the exact fix.
- #32 (C): automatic healing — the doorbell repairs a workspace whose recorded host config is missing or lacks agent-bridge on activation, then registers as usual and broadcasts `BRIDGE HEALED`; when it cannot, it broadcasts `DOORBELL IDLE <reason>`. The `session-start` CLI command (Claude Code SessionStart hook) runs `doctor --fix` without `--hooks`: fast, always exits 0, one summary line.
- #32 (D): two new doctor WARNs — a workspace with `.agent-bridge/` but no live doorbell seat for an installed roo-family host, and session-wide `ZOO_CODE_IPC_SOCKET_PATH`/`ROO_CODE_IPC_SOCKET_PATH` (launchctl getenv on macOS, process environment elsewhere).
- zod security upgrade (GHSA-mrhx-c7xc-m3w5): the server now depends on `zod ^4.6.7` (MIT); official zod v4 docs fetched into the workspace corpus with golden queries; invalid tool input still returns `isError`, not a crash; `npm audit` shows no high or critical advisories in `server/`.
- G (opstrading, Windows): a staging handle inside VS Code's own process tree that survives a window reload makes `rmSync` fail with EPERM on every call while `renameSync` still succeeds — the updater completes the update via rename-aside and later checks keep logging the undeletable aside folders without ever failing or blocking.

## 0.6.0 (2026-10-25)
- #2 (F1): a release tag is cut only after `npm run setup && npm test` passes on macOS and Windows against the exact commit, with each run recorded in the release claim (hosted CI is not available: owner's ruling 2026-10-25).
- #3 (F2): the updater keeps a real clone — `~/.agent-bridge` is a git checkout, updates are staged in `~/.agent-bridge-staging`, verified (`npm run setup && npm test`), then swapped in atomically; the previous version stays in `~/.agent-bridge-previous` for rollback.
- #4 (F3): `agent-bridge doctor` checks the whole install (environment, versions, MCP configs, alwaysAllow, seats, multi-root, policy, git identity) and says exactly what to fix; exit 1 on any FAIL, `--json` for structured output.
- #21 (F20): estate-unique handles — `policy.json` maps seats to handles, `init --handle <seat>=<handle>` writes them, every message carries `fromHandle`, and `whoami`/`list_agents`/`discover`/the audit trail report them.
- #24 (F7a): the doorbell instruction is policy-driven — `policy.json` (`workers.git`, `workers.shell`, `lead`) states what a seat may do, and `ask`/`send` take a `needs` array that the bridge refuses at once when the recipient's policy forbids it (refusal recorded in the audit trail).
- #25 (F4): `agent-bridge cancel <messageId> [reason]` cancels a request (issuer-only, or any request from the human seat at the terminal): queued requests are dropped; a running one is cancelled through the host only when it is the host's current task; one `CANCELLED` reply; a reload never replays it.
- #27: delegation is not an abort — when a doorbell host (Zoo) hands a bridge request to one of its own subtasks, the requester gets a `delegated to subtask <id>` note instead of a false `ABORTED`, and the real result arrives when the parent task finishes (a parent abort is held briefly in case the delegation event follows it).
- Host registry: no agent is hard-coded — every host is an entry in `hosts/registry.json` (vendor-evidence-cited) or the workspace's `.agent-bridge/policy.json` `hosts` (owner's instruction), and `init --hosts <id>` configures any of them.
- #30 (E): the updater recovers by itself — a staging folder that cannot be deleted (Windows EPERM/EBUSY) is retried (`fs.rmSync` `maxRetries`/`retryDelay`), then renamed aside to `<staging>-aside-<timestamp>` while the update continues on a fresh staging clone; aside copies are swept on later checks and never fail one; a half-built staging folder left by a deferred run is removed on the next check; a failed or deferred check retries with backoff (1, 2, 5, 15 minutes, then the normal 6-hour interval).
- #30 (E): update alerts — `UPDATE FAILED <version>: <reason>` is broadcast to the workspace's seats (subject `update`) at most once per failure kind per version, `UPDATE DEFERRED <version>: <reason>` once per deferral, `UPDATE APPLIED <version>` before a reload; the last result is recorded in the updater's state file under the bridge's own data, and `doctor` reports it (new `updater` check).
- #31 interim (E): no prompt on reload — when the swap succeeds and every doorbell host's task stack is empty, the window reloads without asking; when a task is open the reload waits for it to end, never while any host task is open, including one the owner started; the ask-first prompt stays behind the new setting `agentBridge.update.confirmReload` (default false).

Notes:
- Node 20.12+ is supported (the owner's Windows PC runs Node v20.15.0): `engines` in the root and server package.json declares `>=20.12`, the minimum the updater's Windows `.cmd` shell handling relies on (CVE-2024-27980). An earlier note here said Node 20 was no longer supported; that was wrong, and the doctor CLI test now copies `server/package.json` into its temp repo so Node 20 loads the built server as ESM (`"type": "module"`) exactly as Node 24 detects it.
- `policy.json` is JSON, not YAML — the extension ships without node_modules, so nothing must be parsed that `JSON.parse` cannot.

## 0.5.2 (2026-10-24)
- A VS Code reload during a bridge request no longer orphans it: the in-flight request is persisted to `<workspace>/.agent-bridge/inflight-zoo.json`, restored on activation, and replied to when Zoo's task completes — or, if Zoo finished while the bridge was down, detected from Zoo's task history and replied to then (fallback text when the result cannot be read). Zoo API members relied on: `isTaskInHistory`, `getTaskHistoryItem` (docs/zoo-api-observed.md O6–O9).

## 0.5.1
- Maintenance release (see git history).

## 0.5.0
- Maintenance release (see git history).

## 0.4.0
- Maintenance release (see git history).

## 0.3.1
- Maintenance release (see git history).

## 0.3.0
- Maintenance release (see git history).

## 0.2.0
- Initial workspace-scoped mailbox, MCP server, CLI and VS Code doorbell extension.
