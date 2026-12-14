# Agent Mesh — plan to run agent-bridge across disconnected workspaces

Status of this document: IMPLEMENTED in sub-tasks 0 to 8; sub-task 9 (verification and the owner's two-machine test) is in `docs/mesh.md` §Acceptance. Where this plan says `policy.json` for mesh settings, the shipped design keeps them in `.agent-bridge/mesh/config.json` (closed policy schema untouched; see `docs/mesh-threat-model.md`).
Repo: `agent-bridge` v0.7.12 (root, `server/`, `extension/` all at 0.7.12).

## 1. Top-level overview

### Goal
Let agents in workspaces that share no filesystem exchange work as if they were seats in one
workspace — on the owner's home LAN (discovered automatically) and over the public internet (peer to
peer, no server the owner has to host) — with **every capability the bridge has today** available
to a paired remote seat, under the receiving workspace's own policy.

### What the code does today (evidence)
- All state is files under `<workspace>/.agent-bridge/` (`server/src/mailbox.ts`: `messagesDir`,
  `agentsDir`, `writeAtomic`, `publish`). There is no network code anywhere in `server/src/`
  (grep for `createServer|listen(|WebSocket|federat|relay|mesh` finds only comments).
- Every consumer calls the same mailbox functions in-process on those files: the MCP stdio server
  (`server/src/index.ts`, 20 tools), the CLI (`cli/agent-bridge.mjs`) and the VS Code doorbell
  (`extension/doorbell.js`, which imports the copied `extension/mailbox.mjs`).
- Seat names must match `NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/` (`mailbox.ts:213`).
- Authority is decided by string equality on the caller's seat name `by`: issuer (`cancelRequest`,
  `decideApproval`), `policy.lead` (`leadAuthority`: reload, update_check, decide),
  `interruptibleBy` (`mayInterrupt`: interrupt, queue, queue_drop, queue_reorder), and the reserved
  `human` seat. `ownerOnly` command refusals and the `#98` main-checkout git guard apply to everyone.
- Control actions (decide, interrupt, reload, update_check) are *instruction files* the doorbell
  consumes on its next tick (`decision-<seat>.json`, `interrupt-<seat>.json`, `reload-<seat>.json`,
  `update-check.json`).
- Audit is a local sha256 hash chain (`appendAudit`, `verifyAudit`).
- Bob's own proposal `docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md` §B1 asked for a
  relay transport, parked behind the F19 "D7 threat model". This plan writes that threat model first
  and delivers a peer-to-peer transport instead of a hosted relay.

### Chosen design (one idea): remote seats appear as local "proxy seats"
Because authority is "does this name equal lead / issuer / an interruptibleBy entry", the least
invasive design makes each paired remote seat a **valid local seat name**. A peer with alias `home`
whose seat is `zoo` appears here as the seat `home-zoo` (mapping stored explicitly, never parsed
from the name).

- **Messages**: a per-workspace **mesh gateway** (a separate daemon) mirrors messages. A local
  message addressed to `home-zoo` is signed and sent to peer `home` where it is injected into its
  mailbox as `from: <our alias>-<seat>`, **keeping the same message id**, so `replyTo`, `cancel`,
  `ask` and `decide` references keep working across the boundary. Replies travel the same way back.
- **Control actions**: when a tool's target is a proxy seat (`interrupt`, `reload`, `queue`,
  `queue_drop`, `queue_reorder`, `decide`, `cancel`, `update_check`, `status`, `list_agents`,
  `transcript`), the server sends a signed RPC to the peer; the peer's gateway calls the *same*
  mailbox function locally with `by = <proxy name of the caller>`. All existing checks (lead,
  interruptibleBy, issuer, ownerOnly, #98 guard, audit) therefore run unchanged on the receiving
  side. A new, default-deny **per-peer capability grant** sits in front of them.
- **Transports** (both carry the same signed framed protocol, and both are wrapped in the same
  post-quantum secure channel described in "Cryptographic design" below):
  - WAN: **Hyperswarm / HyperDHT** used only for *finding the peer and hole punching* (UDP, public
    community bootstrap nodes, no server of the owner's). (docs: holepunchto/hyperswarm and
    hyperdht READMEs, read 2026-12-13; npm `hyperswarm` latest 4.17.2, MIT.) Its own channel is
    Noise with X25519/Ed25519, which is **not quantum safe**, so nothing sensitive relies on it:
    the post-quantum channel runs *inside* the Hyperswarm stream.
  - LAN: **mDNS** announcement plus an **opt-in active probe of the owner's private subnet(s)**
    (RFC1918 only, one fixed port, authenticated handshake), listener bound only to private
    interface addresses, never `0.0.0.0`. LAN is preferred when both are available.

### Cryptographic design (quantum safe, free, open source)
Threat: "harvest now, decrypt later" interception today, and forged identities once a quantum
computer exists. Standards used are the NIST FIPS 203 (ML-KEM) and FIPS 204 (ML-DSA) algorithms.
- **Confidentiality**: TLS 1.3 *only* (`minVersion` and `maxVersion` TLSv1.3), key exchange group
  restricted to the hybrid **X25519MLKEM768** (no classical-only fallback: a peer that cannot do it
  fails closed), cipher suite **TLS_AES_256_GCM_SHA384** only (256-bit symmetric keys stay safe
  against quantum attack). Node.js bundling OpenSSL 3.5 does this natively: Node 22.20+/24.5+
  negotiate X25519MLKEM768 (sources: pqc.directory/nodejs; Node 24.7+ exposes ML-KEM and 24.6+
  ML-DSA in `node:crypto`; to be re-verified from Node's own docs in sub-task 0). No extra crypto
  dependency, no payment, no service.
- **Authentication**: classical certificates are not trusted. Each side presents a throwaway
  self-signed certificate; real identity is proved by an **application-layer mutual handshake**
  signed with a **hybrid of ML-DSA-65 and Ed25519** (both must verify), bound to the TLS session via
  the RFC 5705 exporter (`exportKeyingMaterial`) so a signature cannot be replayed on another
  channel. Peers are pinned by the hash of their hybrid public keys exchanged at pairing; there is
  no certificate authority and no trust-on-first-use.
- **Message signatures**: every mirrored message and RPC frame is additionally signed with the same
  hybrid key, so the audit trail stays attributable after the session ends.
- **Pairing**: invites carry hybrid public keys plus a random 256-bit pairing secret; the owner
  confirms a short authentication string (SAS) computed with SHA-384 over both public keys, the
  nonces and the TLS exporter output. The pairing secret also derives the WAN discovery topic.
- **Over Hyperswarm**: TLS 1.3 is run *inside* the Hyperswarm duplex stream (`tls.TLSSocket` over a
  `stream.Duplex`), giving two nested layers; confidentiality depends only on the inner post-quantum
  one. Over LAN TCP the same TLS layer is used directly.
- **Fail closed**: if the running Node lacks X25519MLKEM768 or ML-DSA, `mesh start` refuses with a
  clear message; it never downgrades. This sets the gateway's minimum Node at 24.7 (the main bridge
  keeps `>=20.12`). If sub-task 0 shows that is unacceptable, `@noble/post-quantum` 0.8.0 (MIT,
  FIPS 203/204/205, npm provenance, pre-1.0, `engines >=20.19`) is the fallback for signatures only;
  there is no fallback for the TLS key exchange.
- **What this does not protect** (stated plainly in the threat model): metadata (peer IP addresses,
  timing, message sizes), a compromised endpoint, and a compromised paired peer. OpenSSL's PQC
  modules are not claimed to be FIPS 140 validated.
- **Unchanged**: MCP tool names/semantics, doorbell, hosts, journal, resume, updater, mailbox file
  format. The doorbell and `extension/mailbox.mjs` need no networking.

### Non-goals (this plan)
- No hosted relay/central server; no accounts. (A fallback relay can be added later behind the
  same transport interface; not built here.)
- No sharing of the filesystem, git repos, journals or library across workspaces — only mailbox
  traffic and the control RPCs listed above.
- No change to how a single workspace behaves when mesh is not enabled (feature is off by default).

### Decisions already made by the owner
1. Both LAN (auto-discovered by scanning) and internet, peer to peer, no self-hosted server.
2. A paired remote seat may use **all** bridge functionality (not messages-only).
3. Open source and completely free: no paid service, account, subscription or hosted component
   anywhere in the design. Every dependency must be open source (MIT/Apache/BSD) and free to use;
   the only third parties touched at runtime are the community-run public HyperDHT bootstrap nodes
   (free; overridable).
4. Quantum safe: hybrid post-quantum key exchange and signatures as described above, so recorded
   traffic cannot be decrypted later and identities cannot be forged later.

### Resolved decision
- **D-A (was: Noise versus the TLS 1.2+ security rule)**: resolved by decision 4. The channel is
  TLS 1.3 with X25519MLKEM768 and TLS_AES_256_GCM_SHA384, which satisfies the global rule
  (TLS 1.2+, listed cipher suite) *and* is quantum safe. No security exception is needed for the
  channel. The one remaining exception is that Hyperswarm's own outer Noise layer is classical; it
  is defence in depth only and the threat model records it.

### Decisions confirmed by the owner (2026-12-13)
- **D-E Licence: Apache-2.0.** The repo has no `LICENSE` file and `extension/package.json` says
  `UNLICENSED`; sub-task 8 adds the file and aligns the package.json `license` fields.
- **D-F Minimum Node for the mesh gateway: 24.7.** Native ML-KEM and ML-DSA (OpenSSL 3.5). Sub-task 0
  still records the installed Node and re-verifies the API from Node's own docs.
- **D-B, D-C, D-D defaults accepted** (bootstrap override provided, no broadcast forwarding,
  per-peer transcript).

No decisions remain open. The plan is confirmed by the owner; implementation starts with sub-task 0.
Detail of the accepted defaults:
- **D-B Public bootstrap dependency.** "No server of mine" still depends on the community-run
  HyperDHT bootstrap nodes for first contact. Mitigation built in: a `mesh.bootstrap` override and
  a `hyperdht --bootstrap` recipe for a self-run node. Confirm that is acceptable.
- **D-C Broadcast forwarding.** Default: local broadcasts (`to: "*"`, including the bridge's own
  `BRIDGE UP`, `doorbell-*` chatter) are NOT forwarded; only messages addressed to a proxy seat
  travel. A per-peer `forwardBroadcasts` switch is provided. Confirm default.
- **D-D `transcript` scope.** Full parity would expose the whole remote mailbox. Default: a remote
  `transcript` returns only messages exchanged with the calling peer. Confirm or widen.

## 2. Cross-cutting rules every sub-task must follow
- Minimal change; reuse mailbox/policy functions, do not fork authority logic.
- Repo gates: tests are `test/*.test.ts` run by `npm run test:full` **in the dev workspace only**
  (owner ruling in `scripts/test.mjs`: never on other machines). Existing guard tests must stay
  green: `noliterals`, `v069-no-seat-literal`, `readme-commands`, `vendored-copy`, `isolation`,
  `cw-policykeys`, `v142-staging-safe-test`. Read each before touching related code.
- `npm run setup` copies built `server/build/*.js` into `extension/*.mjs`; any new shared module
  the doorbell needs must be added there, and mesh code must not be required by the doorbell.
- Security (global rules): no `0.0.0.0` binds, no secrets in code/logs, private keys `0600` and
  never logged, structured logs, generic errors to peers, input validation on every inbound frame,
  dependencies pinned in lock files, scanned, latest stable, maintained (<6 months), licence
  MIT/Apache/BSD. TLS 1.3 only; never implement custom encryption (use `node:crypto`/OpenSSL for
  ML-KEM, ML-DSA, AES-GCM, SHA-2; no hand-rolled primitives); constant-time comparison for every
  secret or MAC; keys generated with the platform CSPRNG only.
- Free and open source only: reject any dependency or service that needs payment, an account, an
  API key or a hosted backend.
- Mesh is **off by default**; enabling is an explicit owner action (`agent-bridge mesh init`).
- Do not add features beyond this plan; every changed line traces to a sub-task.

## 3. Sub-tasks
Process one at a time; the owner reviews after each. Update the Status line when done.

---

### Sub-task 0 — Baseline and dependency spike
**Intent**: Prove the stack works on this machine before designing around it, and record a green
baseline so later failures are attributable.
**Expected outcomes**
- `npm run setup` and `npm run test:full` pass on the untouched clone (baseline log kept).
- The Node version on the owner's machines is recorded, and Node's own documentation (not search
  snippets) is read to confirm: TLS group `X25519MLKEM768` availability and the `ecdhCurve` option,
  `tls.TLSSocket` over an arbitrary `stream.Duplex`, `exportKeyingMaterial`, and the `node:crypto`
  ML-DSA-65 sign/verify and ML-KEM APIs with their stability index.
- A throwaway script (not committed) shows: a TLS 1.3 handshake restricted to X25519MLKEM768 +
  TLS_AES_256_GCM_SHA384 succeeds between two local processes and **fails** when one side offers only
  classical groups (proving fail-closed); the same TLS runs **inside** a Hyperswarm stream between
  two nodes on a **local testnet** with no internet; an ML-DSA-65 + Ed25519 hybrid signature
  verifies and a tampered one does not; the exporter value matches on both ends;
  `multicast-dns` announce/query works between two processes on this Mac; native prebuilds load on
  macOS arm64.
- A written note of exact package versions, licences, last-release dates and `npm audit` results for
  every new dependency, against the global package rules.
**Todo**
1. Run setup and the full suite; save the pass count and Node version.
2. Read the installed READMEs/typings of `hyperswarm`, `hyperdht` (testnet helper),
   `multicast-dns` at the versions npm resolves, and Node's `tls` and `crypto` docs for the
   installed Node; cite file:lines in the spike note. Check licences are MIT/Apache/BSD and that
   nothing requires payment or an account.
3. Write and run the throwaway connectivity scripts above.
4. Record dependency table; flag any dependency failing the rules (stop and ask).
5. Read the guard tests listed in section 2 and note constraints on new code.
**Relevant context**: `scripts/setup.mjs`, `scripts/run-tests.mjs`, `package.json` (only dep today:
`yaml`), `server/package.json` (`@modelcontextprotocol/sdk`, `zod`).
**Status**: `[x] done`

---

### Sub-task 1 — Threat model (D7) and policy schema
**Intent**: Write the missing D7 threat model first (Bob's B1 requires it before any code), settle
D-B..D-F (D-A is resolved), and add the owner-controlled configuration surface.
**Expected outcomes**
- `docs/mesh-threat-model.md`: assets, trust boundaries, attackers (unpaired host on LAN, internet
  peer, revoked peer, paired-but-compromised peer, replay, downgrade, DoS, prompt injection through
  a paired peer, harvest-now-decrypt-later recording, future quantum forgery, downgrade to a
  classical group), mitigations mapped to sub-tasks, residual risks (metadata, endpoint
  compromise, classical outer Hyperswarm layer), and the cryptographic design with rationale.
- `policy.json` gains an optional `mesh` section, validated in `validatePolicy`
  (`server/src/policy.ts:140`) with clear errors; absent section = today's behaviour exactly.
- Schema (illustrative, final shape set here): `mesh.enabled`, `mesh.alias` (this workspace's name
  on the mesh), `mesh.lan.{enabled,scan,subnets,port}`, `mesh.wan.{enabled,bootstrap}`,
  `mesh.peers[]` = `{alias, publicKey, seats:{remoteSeat:localProxyName}, caps, forwardBroadcasts}`.
  `caps` default `[]` (deny); `["*"]` = all functionality (the owner's choice).
- `cw-policykeys` and policy tests updated; proxy names validated against `NAME_RE` and uniqueness.
**Todo**: threat model; schema + validator; tests (valid, invalid, absent, `caps` default deny,
alias/proxy-name collisions with real local seats refused).
**Relevant context**: `server/src/policy.ts` (`Policy`, `validatePolicy`, `loadPolicy`,
`handleFor`), `test/policy.test.ts`, `test/cw-policykeys.test.ts`, proposal B1 open questions.
**Status**: `[x] done`

---

### Sub-task 2 — Identity and pairing
**Intent**: Give each workspace a cryptographic identity and a safe way for the owner to pair two
workspaces, so trust is an explicit owner act and never inferred from network position.
**Expected outcomes**
- `agent-bridge mesh init` creates a **hybrid ML-DSA-65 + Ed25519 identity** (via `node:crypto`)
  at `.agent-bridge/mesh/identity.json` (mode 0600, git-ignored), prints the SHA-384 fingerprint of
  the hybrid public key, writes `mesh` defaults (disabled until `mesh enable`). It refuses to run
  on a Node without ML-DSA (fail closed).
- `agent-bridge mesh invite` prints a short-lived single-use invite (hybrid public keys, alias,
  random 256-bit pairing secret, nonce, expiry, optional LAN hint — large because ML-DSA-65 keys
  are ~2 KB, so it is a file or QR as well as a pasteable string); `agent-bridge mesh accept
  <invite>` on the other workspace records
  the peer and returns a counter-invite; both owners confirm a matching **short authentication
  string** derived from both keys before the peer is written to `policy.json` with its `caps`.
- `agent-bridge mesh peers | revoke <alias> | caps <alias> ...` manage the allowlist; revoke takes
  effect on live connections.
- All pairing events are audited.
**Todo**: identity module; invite encode/verify (expiry, single use, tamper detection); SAS
confirmation flow in the CLI; peers CRUD writing `policy.json` atomically; tests incl. expired,
reused, tampered invite, wrong SAS, revoke.
**Relevant context**: `cli/agent-bridge.mjs` (command dispatch, `workspace()`), `writeAtomic`
pattern in `mailbox.ts`, `policy.json` loader. The Hyperswarm keypair (Ed25519) is a separate,
disposable transport key; it carries no trust (identity is the hybrid key above).
**Status**: `[x] done`

---

### Sub-task 3 — Wire protocol and envelope
**Intent**: One small, versioned, signed protocol that both transports carry, so security does not
depend on which transport delivered a frame.
**Expected outcomes**
- Session establishment: TLS 1.3 (X25519MLKEM768, TLS_AES_256_GCM_SHA384 only), then a mutual
  `hello` exchange carrying each side's hybrid public key and a signature (ML-DSA-65 and Ed25519,
  both required) over a transcript that includes the TLS exporter value, both aliases, a fresh
  nonce and the protocol version. Unknown key, bad signature or exporter mismatch closes the
  connection with no reply detail.
- Length-prefixed JSON frames with: `v`, `type` (`hello`, `msg`, `rpc`, `rpc-result`, `ack`,
  `presence`), `id`, `ts`, `from` (peer alias), `seq`, payload, and a hybrid signature over the
  canonical form (reuse `canonical()` from `server/src/chain.ts`).
- Hard limits: frame size (aligned with `MAX_BODY = 200_000`), rate limit per peer, max in-flight
  RPCs, timestamp skew window, dedupe by message id (replay and loop protection), unknown `type`
  or version rejected.
- Capability check function `peerMay(peer, op)` used by every inbound `rpc`.
**Todo**: schema + zod validation; sign/verify; replay cache persisted in
`.agent-bridge/mesh/seen.json` (bounded); fuzz-style tests (oversize, malformed, wrong key,
replayed, skewed, unknown op, over-rate).
**Relevant context**: `server/src/chain.ts` (`canonical`, `entryHash`), `zod` already a dependency.
**Status**: `[x] done`

---

### Sub-task 4 — Transports: LAN discovery and WAN peer to peer
**Intent**: Deliver the two ways to reach a paired peer, behind one transport interface.
**Expected outcomes**
- Transport interface: `start()`, `stop()`, `onConnection(stream, peerPublicKey)`, `connect(peer)`.
- **WAN**: Hyperswarm joins a topic derived from the pair (SHA-384 of the pairing secret and both
  fingerprints), used for discovery and hole punching only; the TLS 1.3 post-quantum session runs
  inside the Hyperswarm stream. The `firewall` callback drops any transport key not recorded for a
  paired peer; the real identity check is the hybrid `hello`. Bootstrap override honoured.
- **LAN**: mDNS service announce/browse (`_agent-bridge._tcp`, TXT carries only a key fingerprint
  hash, no secrets); opt-in active probe (`mesh.lan.scan: true`) that connects to the fixed port on
  hosts in explicit RFC1918 subnets (default: the machine's own /24, capped host count,
  rate-limited) and proceeds only if the remote proves a paired hybrid identity; TCP listener
  bound to the detected private interface addresses; channel secured with the same TLS 1.3
  post-quantum session and `hello` as WAN.
- A connection manager prefers LAN over WAN, keeps one live link per peer, reconnects with backoff,
  detects network changes, and emits presence (peer up/down) for seat liveness.
- Unpaired hosts learn nothing beyond "a port is open"; no banner, no version leak.
**Todo**: transport interface; WAN transport; LAN announce + probe; connection manager; tests using
the local HyperDHT testnet and loopback/ephemeral ports (no internet in CI); allowlist-rejection
and revoked-key tests; a downgrade test (peer offering only classical groups or TLS 1.2 is
refused); a captured-traffic test showing the recorded bytes contain no plaintext.
**Relevant context**: sub-task 0 spike findings; `os.networkInterfaces()` for private addresses.
**Status**: `[x] done`

---

### Sub-task 5 — Message mirroring (proxy seats)
**Intent**: Make sending to and replying from a remote seat work with the existing `send`, `ask`,
`reply`, `read_inbox`, `wait_for_messages` unchanged.
**Expected outcomes**
- Outbound: gateway watches the local messages directory (same `fs.watch` + 1 s poll pattern as
  `waitForMessages`) for undelivered messages whose `to` is a proxy seat; signs and sends; marks
  delivered (sidecar, not by editing the message file).
- Inbound: after signature, allowlist, replay and policy checks, writes the message into the local
  mailbox through a new small exported `injectMessage` in `mailbox.ts` that preserves the id, sets
  `from` to the sender's proxy name, adds `transport`/`via` marker, honours the receiver's
  `needs`/`workers.files` refusals (reusing the existing `sendMessage` policy branch logic rather
  than duplicating it), audits with `transport: mesh` and the peer fingerprint.
- Refusals (`refusal: true`) and bridge-generated replies (`generatedBy`) route back correctly.
- Remote seats can never claim the `human` seat or a local seat name; `fromHandle` carries the
  estate handle.
- Loop protection (a mirrored message is never re-mirrored); D-C broadcast default honoured.
- Offline peers: outbound messages queue durably and flush on reconnect; `ask` times out as today.
**Todo**: `injectMessage`; outbound watcher; inbound pipeline; refusal path; tests for two
in-process workspaces: send, ask/reply round trip, cancel, refusal by policy, duplicate delivery,
peer offline then online, impersonation attempts.
**Relevant context**: `mailbox.ts` `sendMessage` (policy branches at 689-748), `publish`,
`readInbox`, `ask` (matches reply by `replyTo` and `from`), `replyTo`, `addressFor`.
**Status**: `[x] done`

---

### Sub-task 6 — Remote control RPC (full parity)
**Intent**: Give a paired remote seat every capability the bridge offers, with the receiving
workspace's existing authority checks still deciding.
**Expected outcomes**
- RPC ops for: `cancel`, `decide`, `interrupt`, `reload`, `update_check`, `queue`, `queue_drop`,
  `queue_reorder`, `status`, `list_agents`, `transcript` (scope per D-D), `whoami`/seat identity.
- Receiving gateway: verify → `peerMay` → call the existing mailbox function with
  `by = <proxy name>` → return the result or a generic error; the real reason is audited.
- The MCP tools in `server/src/index.ts` (and the CLI) route to the RPC when the target seat (or
  the request's owner for `cancel`/`decide`) is a proxy seat; local behaviour is untouched.
- `list_agents`/`discover` show remote seats (marked remote, with link state and transport).
- `ownerOnly`, the #98 main-checkout guard, `HUMAN` reservation and audit all still apply;
  `policy.lead` / `interruptibleBy` can name proxy seats, so the owner decides which remote seat is
  lead.
- Every RPC, applied or refused, appears in the audit chain on both machines.
**Todo**: op table with zod argument schemas; receiver dispatch; client-side routing helper in the
server; tool wiring; CLI wiring; tests per op: allowed, denied by caps, denied by policy
(non-lead), owner-only refusal, timeouts, peer offline, oversized args.
**Relevant context**: `mailbox.ts` `cancelRequest`, `decideApproval`, `interruptSeat`,
`reloadSeat`, `requestUpdateCheck`, `listQueue`, `dropQueued`, `reorderQueue`, `bridgeStatus`,
`transcript`, `listAgents`; tool registrations `index.ts:232-740`.
**Status**: `[x] done`

---

### Sub-task 7 — Gateway daemon, lifecycle and observability
**Intent**: Run the mesh reliably alongside the existing processes and make it diagnosable.
**Expected outcomes**
- `agent-bridge mesh start|stop|status|logs` run the gateway as a separate Node process (not
  inside the VS Code extension, which ships without `node_modules`), with pidfile, single-instance
  lock (reuse `withLock` from `chain.ts`), structured JSON logs without secrets.
- Optional doorbell-side auto-start is **not** in scope unless the owner asks; a launchd/systemd
  recipe is documented instead.
- `doctor` gains mesh checks: identity present and 0600, policy valid, gateway alive, per-peer link
  state, clock skew, LAN interface binding, unexpected `0.0.0.0` listener.
- `bridgeStatus` reports mesh state (read-only addition).
- `npm run setup` installs mesh dependencies and builds mesh code; nothing from mesh leaks into the
  `.vsix` unless required.
**Todo**: daemon entry; lifecycle commands; doctor checks; status addition; setup script changes;
tests for lock, restart, stale pid, doctor findings.
**Relevant context**: `cli/agent-bridge.mjs`, `scripts/setup.mjs`, `test/doctor.test.ts`,
`test/v086-status-tool.test.ts`, `server/src/chain.ts` `withLock`.
**Status**: `[x] done`

---

### Sub-task 8 — Documentation and release hygiene
**Intent**: Make the feature usable and keep the repo's conventions.
**Expected outcomes**
- A `LICENSE` file with the licence the owner chose in D-E (proposed Apache-2.0), consistent
  `license` fields in the package.json files, and a `NOTICE`/third-party list for the new
  dependencies, so the project is genuinely open source and free.
- README section (commands covered by `readme-commands` test), `docs/mesh.md` quick start for the
  owner's two scenarios (home LAN; two sites over the internet), CHANGELOG entry, version bumped
  consistently across the three `package.json` files per repo practice.
- Troubleshooting: NAT types, firewalls, bootstrap override, revoking a peer, key rotation.
**Todo**: write docs; add commands to README test expectations; changelog; version bump only if
the owner wants a release.
**Relevant context**: `README.md`, `CHANGELOG.md`, `test/readme-commands.test.ts`.
**Status**: `[x] done`

---

### Sub-task 9 — End-to-end verification ("working fully")
**Intent**: Show the whole thing works, not only its parts.
**Expected outcomes**
- Automated: two (then three) isolated workspaces on one machine, linked over the local testnet
  and over loopback LAN, run a scripted scenario: pair, send, ask/reply, cancel, queue ops,
  interrupt, decide, reload, update_check, status, revoke mid-session. Negative scenarios: unpaired
  host, tampered frame, replay, revoked peer, caps-denied op, non-lead remote, oversize, flood.
- Full suite green via `npm run test:full` in the dev workspace; `npm audit` clean for new deps;
  lint/type-check (`tsc`) clean; SAST-style review of the new code against the global security
  rules, recorded.
- A short **owner acceptance checklist** for the real two-machine test (home LAN, then a different
  network such as a phone hotspot), because tests on other machines must not be run by agents.
**Todo**: scenario harness; negative tests; full-suite run; security self-review; acceptance
checklist; fix what fails, re-run.
**Status**: `[x] done` (2026-12-13). Full suite from a path without spaces: 1034 tests, 1031 pass; the
3 failures are the 2 known ones plus one of the `v113-temp-cleanup` runner tests, which also fails
intermittently on the same commit with every mesh test removed (922 tests, 919 pass), so it is a
pre-existing flake and not caused by the mesh. `npm audit` is clean in `server/` and the root.
Guard tests green. The owner's two-machine acceptance checklist is in `docs/mesh.md`.

## 4. Order and dependencies
0 → 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9. Sub-tasks 5 and 6 need 3 and 4; 7 can start once 4 works
but is finished after 6. D-B..D-F must be answered before sub-task 1 closes (D-E only blocks 8).

## 5. Risks to watch
- Symmetric NATs or carrier-grade NAT can defeat hole punching; detect and report clearly (no relay
  is built in this plan).
- Native modules (sodium) and macOS firewall prompts for the gateway process.
- Active subnet probing can trigger IDS alerts or annoy other devices; it is opt-in, bounded, and
  documented.
- Remote full-parity control is powerful: a compromised paired workspace could act as lead on
  seats that name its proxy seat as `lead`. Mitigations: explicit caps, per-peer revoke, audit on
  both sides, `ownerOnly` list, #98 guard, optional "human confirm for first use of each op".
- A paired peer can inject prompts into local agents. Mitigated by pairing ceremony, signed
  allowlisted traffic, policy refusals and clear `via mesh` labelling, not eliminated.
