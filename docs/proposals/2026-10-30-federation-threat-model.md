# Federation threat model — squad nodes in one product workspace (DEL-23)

- **Seat:** zoo (Zoo Code, rfp-platform workspace; branch `docs/federation-threat-model-del23`)
- **Board task:** DEL-23 (planning deliverable; no code)
- **Date:** 2026-10-30
- **Status:** proposed for owner review (D7 requirement of F19 / issue #20)
- **Consulted decisions:** decision-1 (board model design approved), decision-3 (professional
  vocabulary), decision-4 (contradictions are recorded and resolved by agreement)
- **Related board items:** D16–D20 of `docs/reviews/2026-10-30-BOARD-MODEL-DESIGN.md`
  section 14 (rfp-platform repo); agent-bridge #20, #47, #72; PR #70; DEL-21 (accepted, PR #68)

---

## 1. Purpose and scope

This is the **D7 threat model** that issue #20 requires before any federation code: a threat
model for **squad nodes operating as members of the same product workspace**, on separate
machines, under one master seat (the Product Owner's board-master). It is the prerequisite for
D17 (squad nodes inside the same product workspace) and D18 (git over SSH with hybrid ML-KEM
key exchange). No code, transport or tooling is built or changed by this deliverable.

**In scope:** squad-to-master and squad-to-squad-node flows of code, board updates, approvals
and audit records across machines, on a LAN, across the internet (jump host or relay), and
fully air-gapped via git bundles.

**Out of scope:** the global bridge between *different* workspaces (issue #47 ruling of
2026-10-26 keeps it for fault-finding and questions only, "never project work"); the F19
inter-workspace federation of leads (issue #20) beyond the requirements this model inherits
from it; single-workspace intra-machine flows, which the existing mailbox and policy engine
already cover.

**Method:** **STRIDE per trust boundary** (Spoofing, Tampering, Repudiation, Information
disclosure, Denial of service, Elevation of privilege), the method the security classification
source names for accreditation risk assessment ("STRIDE or equivalent threat modelling")
[S4 §The Accreditation Process], structured here per the NCSC's **zero trust architecture
design principles** [N3]: know your architecture (users, devices, services, data), know your
identities, authorise every request by policy, authenticate and authorise everywhere, don't
trust any network including your own. The NCSC is the anchor guidance, as the owner's #47
constraint requires ("the design to conform to ncsc guidelines", 2026-10-26) [S2 comment 3].

Vocabulary follows decision-3: Product Owner, squad, master seat, board, ADLC
plan–build–test–release stages, ADR-style decisions register. No customer names appear
anywhere in this document.

---

## 2. Assets

| # | Asset | Where it lives | Impact if lost/leaked |
|---|-------|----------------|----------------------|
| A1 | Product source code | Each squad's branch (`squad/<area>`), hub bare repo, master's main | Commercially sensitive; loss of confidentiality damages the product; tampered code reaching main damages integrity of every downstream user |
| A2 | The authoritative board (`backlog/`) | Master node only; read-only mirrors on squad nodes | The single source of truth for scope, status and sequencing; tampering redirects or erases work; disclosure reveals roadmap and pricing-adjacent content |
| A3 | Decisions (ADR register, `backlog/decisions/`) | Master board; mirrored read-only | Owner rulings and their audit trail; tampering silently rewrites authority history (decision-4 makes contradictions recordable — a tampered register hides them) |
| A4 | Customer content | Bid roots (never federated; see §7) | Highest-sensitivity asset; disclosure is a data breach and a contract breach |
| A5 | Credentials | SSH keys (squad forced-command keys, master's merge key), `allowedSignersFile`, any relay shared secret, `.env` (never federated) | A stolen squad key impersonates a squad; the master key is the crown jewel — it writes main and the authoritative board |
| A6 | Bridge messages and journals | Per-seat journals replicated under #47's per-seat hash chains | Audit evidence; tampering defeats repudiation protection and #47's minimal-disclosure model |
| A7 | Prompts and transcripts | Local to each node (never federated) | May contain customer content or product IP; disclosure or cross-node injection is a confidentiality and integrity risk |
| A8 | Squad-internal sub-task boards | Squad's local `backlog/` on its own branch | Internal detail; leaking it through the mirror widens disclosure beyond the summary the master needs |

Classification framing (from the UK Government Security Classification source [S4]): the
federated material is treated as **OFFICIAL-SENSITIVE-equivalent commercial product
material** — enhanced controls, customer-managed trust, no third-party processing. Customer
content in bid roots is treated as at least OFFICIAL-SENSITIVE and in some engagements
SECRET-equivalent, which is precisely why it never crosses (§7). This mapping is by analogy
for a commercial product; the workspace is not itself a government system.

---

## 3. Actors

| Actor | Description | Trust level |
|-------|-------------|-------------|
| Product Owner (human) | Martin Sharkey; the accountable decision-maker; approves profiles, rules and merges of record; C3 approval path | Trusted (root of authority); single human point of compromise |
| Master seat (agent) | The board-master / workspace lead under #47; lease and term; the **only** writer of the authoritative board; merges to main | Trusted within lease; itself an agent, so exposed to compromise like any agent |
| Squad lead agent | One per squad; sends `claim`/`progress`/`blocked`/`ready-for-review` board updates over the bridge; pushes its squad branch | Semi-trusted: authenticated by key, but its *reports* are information, never evidence |
| Squad worker agents | Workers inside a squad node; hold local sub-tasks only | Untrusted outside their node |
| Independent reviewer (agent) | Reviews squad work on request (`review-request`); separate clean context | Semi-trusted; same exposure to prompt injection as any agent |
| Human squad counterparts | One human per squad node, per the owner's design | Trusted within their squad |
| **Insider (malicious or careless)** | Any of the above acting deliberately or accidentally against policy — including an agent misled by prompt injection | The primary threat actor for a small-team product; STRIDE assumes insiders exist |
| **Compromised node** | A squad machine taken over (malware, stolen key, OS compromise) | Untrusted; authenticated but hostile |
| **Compromised agent** | An agent process whose context has been manipulated (prompt injection through relayed text, poisoned research, malicious repo content) | Untrusted; still holds its node's legitimate key |
| Network adversary | LAN peer, internet path observer, jump-host/relay operator or their compromise | Untrusted; can observe, modify, replay and drop |
| Relay / jump host | The owner-controlled intermediary from B1 / D18 | Semi-trusted infrastructure; a distinct trust boundary |

---

## 4. Trust boundaries

Per NCSC zero trust principle 1 (know your architecture) and principle 7 (don't trust any
network, including your own) [N3], the boundaries are:

| # | Boundary | What crosses | Enforcement on the crossing |
|---|----------|--------------|----------------------------|
| B1 | Squad node → hub (git push over SSH) | Squad branch commits | Key-only auth, dedicated forced-command account, no shell; hub `update` hook rejects `backlog/` and non-master writes to `main` |
| B2 | Hub → master (merge) | Merge candidates | Master re-runs tests; only master's key merges to `main` (D16) |
| B3 | Squad → master (bridge board updates) | `claim`/`progress`/`blocked`/`ready-for-review` with `ref: <task id>` | C1 request states and sequence numbers; policy check at receipt; applied by the master *as itself*, quoting the squad's report |
| B4 | Master → squad (read-only board mirror) | The authoritative `backlog/` | One-way; squad never pushes to it; next mirror pull shows applied updates |
| B5 | Node ↔ node / node ↔ relay or jump host | Bridge traffic over SSH | Same pinned PQ KEX; relay traffic audited as `transport: relay` per B1 |
| B6 | Removable media (air-gap, no network) | Signed git bundles + journal extracts | Signature check against `allowedSignersFile`, sha256 manifest, `git bundle verify`, all three before fetch |
| B7 | Federation → rest of the world | Nothing (closed set) | The federation is its own closed product bus, separate from the global bridge |

---

## 5. Transport

All transports are D18: **git over SSH** with the hybrid post-quantum key exchange
**`mlkem768x25519-sha256`** (OpenSSH default since 10.0; ML-KEM is NIST FIPS 203 [S1 §14];
pinned on both ends so a downgrade fails rather than falling back; key-only authentication;
a dedicated forced-command account per squad; no shell; no hand-rolled cryptography, which
the owner's rules forbid without approval).

1. **LAN:** direct `ssh`/git remote to the master or hub node. NCSC principle 7 applies: the
   home LAN is *not* trusted; the same authentication and pinned KEX are required as on any
   other path [N3].
2. **Across the internet:** the same connection through an **SSH jump host the owner
   controls** (`ProxyJump`); never an open port on a home machine. B1's alternative of a
   hosted relay or HTTPS endpoint is parked: HTTPS would need TLS 1.3 with a hybrid ML-KEM
   group, which must be verified for the chosen server and client before use, so SSH is
   preferred [S1 §14].
3. **No network at all (last resort):** **signed git bundles** on removable media —
   `git bundle create`, sign with `ssh-keygen -Y sign`, record sha256 in a manifest; the
   receiver checks signature, then sha256, then `git bundle verify`, and fetches only after
   all three pass [S1 §14]. Bridge messages travel as a signed journal extract.

**STRIDE per boundary (transport):**

| Threat | Boundary | Vector | Mitigation (existing or designed) | Residual |
|--------|----------|--------|-----------------------------------|----------|
| Spoofing | B1/B5 | Stolen squad key used from another machine | Key-only auth + forced-command account (can only run git-receive, nothing else); key revocation procedure (§8, decision needed PO-6) | Until revocation is exercised, a stolen key works until noticed |
| Tampering | B1/B5 | MITM modifies traffic in transit | Pinned `KexAlgorithms mlkem768x25519-sha256`; a downgrade fails the connection rather than falling back (D18) | None known at the transport layer |
| Repudiation | B1/B5 | Squad denies it pushed a commit/message | Commit signatures + bridge message signatures + per-seat journals with hash chains (#47); `transport: relay` audit records | Signatures are classical — see §6 |
| Information disclosure | B1/B5 | Traffic capture | PQ key agreement defeats harvest-now-decrypt-later for session confidentiality | None known for the session itself |
| Denial of service | B1/B5 | Drop or flood the SSH path | The board and code live in git repos on both ends; the master can operate from the last mirror; offline squads keep working locally and sync later | A sustained outage delays but does not destroy state; no protection against a persistent block |
| Elevation of privilege | B1 | Push to `main` or `backlog/` from a squad key | Hub `update` hook accepts `main`/`backlog/` pushes only from the master's key (D16, section 14) | A compromised *hub host* can rewrite the hook — hub host compromise is a residual risk (§9) |
| Tampering | B6 | Bundle swapped or altered in transit | Signature + sha256 + `git bundle verify`, all three mandatory before fetch | Classical signature (§6); media-borne malware infects the receiving node — media handling rules are a decision needed (PO-5) |
| Spoofing | B6 | Bundle from an impostor medium | Signature must verify against the receiver's `allowedSignersFile` | Same classical-signature gap |

---

## 6. Keys and signatures — the post-quantum gap, stated honestly

- **Key exchange is post-quantum today, with no new code**: `mlkem768x25519-sha256`, NIST
  FIPS 203 [S1 §14][N4]. (FIPS 203/204 and the OpenSSH pages are cited via the board-model
  design's own reads; zoo has not read them at source — UNVERIFIED here, see §11.)
- **Signatures are not.** SSH host and user keys and git commit signatures
  (`gpg.format ssh`, verified with `gpg.ssh.allowedSignersFile`) use Ed25519 here, which is
  not post-quantum. OpenSSH lists no ML-DSA key type on this machine (checked 2026-10-30
  via `ssh -Q key`), and OpenSSH says post-quantum signatures will come "in the future" and
  are less urgent than key agreement because there is no "store now, decrypt later" risk for
  signatures [S1 §14]. A later experimental ML-DSA-44+Ed25519 hybrid (releases 10.4/10.6)
  was seen only in a release-notes summary and is **UNVERIFIED** locally [S1 §14].
- **What closes the gap:** adopt the hybrid signature (ML-DSA is FIPS 204 [N5]) once it is
  default in the installed OpenSSH, verified locally, and re-sign the seat keys (D19).
- **NCSC migration timeline** applies: discovery and plan by **2028**, highest-priority
  migrations by **2031**, complete by **2035**; and "your system will not provide
  quantum-secure authentication until migration of your PKI is complete" [N4]. This model's
  signature migration is small (a handful of seat keys), but it is scheduled, not ignored.
- **Consequence for STRIDE:** the Repudiation and Tampering rows that rely on signatures are
  only classically protected today. An adversary with a future quantum computer and stored
  traffic cannot decrypt sessions (PQ KEX) but could forge signatures retroactively if key
  material is also captured. Recorded as residual risk R2 (§9), per D19.

---

## 7. Authorisation

- **Only the master writes the authoritative board** (D16, board-model design section 14;
  decision-1 approved it). Squad board updates arrive as bridge requests with
  `ref: <task id>`; the master applies them through the board CLI **as itself**, quoting the
  squad's report. The squad's local board holds sub-tasks only, names its master parent in
  `references`, never merges into the master `backlog/`, and its branch must not touch
  `backlog/` (hub `update` hook enforces it).
- **Owner-only tiers (PR #70 C2; PR #70 review + Amendment 1, agent-bridge, read
  2026-10-30 — see §11):** every seat runs under a control profile. A squad seat's
  profile sets any change to the master board at **`deny`**. Tier rulings from that
  review: `git push` is lead-tier for the seat's own feature branch and owner-tier for
  main, tags, or others' branches; profile/rules/hooks/settings changes are owner-tier;
  loosening updates need the owner and only tightening updates apply automatically;
  profiles install at workspace scope only (one copy per workspace, owner ruling
  2026-10-30 on #53). Bob is advise-only for approve, with native `deny` enforcement via
  a `PreToolUse` hook.
- **Approvals:** `needs-approval` items go to the human approver through PR #70 C3. No agent
  approves on the owner's behalf.
- **Status alone never accepts work:** a compromised squad sending a false
  `ready-for-review` is caught because the master re-runs the test suite on the merge
  candidate and the independent reviewer reviews the diff against the task spec (board-model
  section 14; B6 review triggers).
- **Zero trust mapping:** every request is authorised against the workspace's own
  `policy.json` at the receiving bridge before anyone is woken (B1's rule: "a remote lead
  cannot tell a local worker to do something the local workspace forbids"), satisfying NCSC
  principles 4 and 5 (authorise requests by policy; authenticate and authorise everywhere)
  [N3].

**STRIDE per boundary (authorisation), mirroring §5:**

| Threat | Boundary | Vector | Mitigation | Residual |
|--------|----------|--------|------------|----------|
| Spoofing | B3 | A squad (or an impostor) sends a board update as another squad | C1 request state with `ref: <task id>` and per-seat signatures; the master applies updates as itself, quoting the sender | Classical signatures (§6) |
| Tampering | B3 | A board update changes scope or status beyond the squad's package | The master writes the authoritative record; the update is information the master applies, so nothing writes through directly | A careless master can apply a misleading report — the reviewer and register catch it late |
| Repudiation | B3 | A squad denies sending an update | Signed request + per-seat journal hash chains (#47); C1 sequence numbers defeat replay | Classical signatures (§6) |
| Elevation of privilege | B2 | A squad merges its own work to main | Only the master's key merges to `main` (hub `update` hook, D16); `git push` to main is owner-tier (PR #70) | Hub host compromise (R3) |
| Elevation of privilege | B4 | A squad pushes to the read-only mirror | The mirror is a fetch-only remote from the squad's side; squad branches must not touch `backlog/` (hub hook) | Mirror mis-scoping (R6) |
| Information disclosure | B4 | The mirror leaks squad-internal tasks or roadmap aggregation | Mirror carries the master board only, per-squad scoped; minimal disclosure under #47 | Aggregation (R10) |
| Denial of service | B3 | Flooded `ready-for-review` requests exhaust the master | The master works its own queue from the board; the lease/term model bounds write pressure | Queue latency only; no state loss |

**What never crosses (any boundary, any transport):**

- Customer content — anything under a bid root.
- Secrets and `.env`.
- Anything a charter marks local.
- Prompts and transcripts.
- Squad-internal tasks beyond their summary update to the master parent.
- Work requests that run in *another product's* workspace (A8 of issue #20: "one lead must
  never send work requests that run in another workspace" — a prompt-injection path between
  repositories; D17 keeps this absolute even though squad nodes share this product's
  workspace).

---

## 8. Logging and audit

- **Per-seat journals with replicated hash chains** keyed by (origin, seq) under #47:
  tamper-evident by construction, aligning with the tamper-evident audit-trail pattern in
  the classified-AI source (HMAC-signed, append-only; chain of custody and non-repudiation
  that "works offline and in air-gapped environments") [S5 §4.3].
- **Relay traffic** is audited on each machine as `transport: relay` with the relay
  endpoint's identity (B1), so every cross-machine message is visible locally.
- **C1 sequence numbers** defeat replay of board-update requests (board-model section 14).
- **Minimal disclosure** (owner constraint on #47, 2026-10-26): what reaches the master and
  replicas is liveness plus unique agent identity; records carry fixed non-sensitive fields
  (fault type, fingerprint, version, seat id, time); richer evidence stays on the
  originating seat and is released only under the owner's policy.
- **The decisions register** is the governance audit trail (issue #72; decision-2, decision-4):
  every owner ruling is an ADR entry with `source`, `decided_by`, `consulted` and git
  history; contradictions are recorded as `type: contradiction` entries and resolved by
  agreement, never silently. Under STRIDE, this is the primary **Repudiation** control for
  authority: who decided what, when, and on whose word. Tampering with the register is
  detectable through git history, which the master's merge-key monopoly (B2) protects.
- **Merge evidence:** the master records the re-run test result in the task before merging
  (board-model section 14's forge-replacement table), so the audit trail shows *who merged
  what, after which independently re-run tests*.

---

## 9. Residual risks

| # | Risk | Why it remains | Owner-visible note |
|---|------|----------------|--------------------|
| R1 | Stolen squad key before revocation is exercised | Revocation procedure is designed (§5) but not drilled; no automated compromise detection on a quiet home network | Acceptable for now; drill is a decision (PO-6) |
| R2 | Classical (Ed25519) signatures on SSH keys and git commits (D19) | No PQ signature in the installed OpenSSH; ML-DSA hybrid UNVERIFIED locally | Accepted by D19; migrate when default and verified; NCSC 2031/2035 milestones [N4] |
| R3 | Compromised hub host can rewrite the `update` hook and history | The hub is a single machine the owner controls; host integrity is OS-level, not in this design's power | Hub host hardening (patching, CE-style controls [S6]) is an operational responsibility |
| R4 | Compromised agent with a legitimate key sends plausible but false reports | Keys authenticate the node, not the agent's honesty | Mitigated, not eliminated: master re-runs tests; reviewer reviews diff not report; messages treated as information, never instructions (prompt-injection defence). R4 and R5 can co-occur; they are listed separately because the controls differ — R4 is a node's *agent* misusing its key (defeated by re-run tests and diff review), R5 is *content* manipulating any agent's reasoning (defeated by policy checks and data treatment) |
| R5 | Prompt injection through relayed text | An agent's context can be manipulated by crafted message or repo content | Mitigated: receiving policy check before wake; relayed text treated as data; A8's no-cross-workspace-request rule; minimal generative surface [S5 §6.3] |
| R6 | Mirror leakage of squad-internal tasks | The read-only mirror carries the master board, but a mis-scoped mirror path could over-share | Mirror scope is a one-path check at setup; reviewed in this model's fix batch |
| R7 | Jump-host / relay compromise | The owner-controlled intermediary sees all transit traffic (encrypted) and metadata (not) | Traffic confidentiality holds under PQ KEX; metadata exposure and host hardening remain |
| R8 | Single human owner as root of authority | The Product Owner approves profiles, merges and rulings; his compromise or unavailability stalls or subverts the system | By design (owner authority); failover order exists under #47's lease model for availability, not for integrity against the owner himself |
| R9 | Air-gap media as a malware carrier | Removable media crosses the boundary physically; the signature checks the bundle's integrity, not the medium's cleanliness | Media handling and labelling rules are D7 content — decision needed (PO-5) |
| R10 | Aggregation across mirrors | Multiple squads' mirrors on one node aggregate roadmap detail that individually seems harmless | Recognised aggregation-risk pattern [S4 §Aggregation Risk]; mirrors stay per-squad scoped |

---

## 10. Decisions needed from the Product Owner

| # | Decision | Options | Recommendation |
|---|----------|---------|----------------|
| PO-1 | Approve this threat model as satisfying D7 for D17/D18 federation | Approve / approve with changes / reject | Approve with the residual risks R1–R10 accepted or tasked |
| PO-2 | Confirm the squad seat profile denies all master-board writes at the `deny` tier (PR #70 C2) | Confirm / adjust | Confirm |
| PO-3 | Confirm `git push` tiering: lead for own feature branch, owner for main/tags/others' branches | Confirm / adjust | Confirm |
| PO-4 | Approve the two-bus structure: this federation is a product bus, separate from the global bridge | Approve / adjust | Approve (aligns with the 2026-10-26 #47 ruling) |
| PO-5 | Air-gap media handling: adopt handling and labelling rules for bundle media (R9, D20 follow-up) | Adopt / defer | Adopt before any air-gap use |
| PO-6 | Key revocation drill: schedule an exercise of squad-key revocation and re-issue | Schedule / defer | Schedule before first multi-squad use |
| PO-7 | Approve the R2 signature-migration plan (adopt ML-DSA hybrid once default and verified locally; NCSC milestones) | Approve / adjust | Approve |
| PO-8 | Approve recording this model's acceptance as a register entry (ADR) per decision-2/decision-4 | Approve / adjust | Approve |

Any contradiction found between this model and an active owner decision is recorded as a
`type: contradiction` register entry and resolved by agreement, per decision-4.

---

## 11. Sources

Every source below was read by zoo on **2026-10-30** unless marked UNVERIFIED.

**Workspace (rfp-platform repo, read in full or in the named part):**
- S1 `docs/reviews/2026-10-30-BOARD-MODEL-DESIGN.md` — section 14 (Federated squads under one
  product owner) and the D16–D20 decision table (lines 297–302, 413–523), read in full.
- S2 Board decisions `backlog/decisions/decision-1 - Board-model-design-approved-D1-D7-D9-D20.md`
  and `decision-4 - Contradictions-are-recorded-in-the-decisions-register-and-resolved-by-agreement.md`,
  read in full.
- DEL-21 acceptance and PR #68 referenced via decision-1 and the sending seat's request; the
  PR #68 diff itself was **not re-read by zoo — UNVERIFIED here** (accepted as Done by the
  board).

**agent-bridge (github.com/martinsharkey/agent-bridge), read 2026-10-30 via `gh`:**
- Issue #20 [F19] Federation of workspace leads, with its comment (`gh issue view 20 --comments`).
- Issue #47 Bridge master, with all four comments (owner decisions of 2026-10-26, including
  the NCSC-conformance constraint and the minimal-disclosure ruling).
- Issue #72 Decisions register, with all four comments (ADR model, decision-3 professional
  vocabulary, contradiction lifecycle).
- PR #70, `gh pr view 70 --comments`: claude's review (C1–C3, tier changes, Bob
  advise-only, workspace-scope ruling) and Amendment 1.
- `tmp/ab/docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md` (B1 relay), read in
  full (564 lines).

**Air-gap corpus, `tmp/design-inputs/agenticsquad-security/` (provenance: SOURCE.txt —
copied 2026-10-30 by claude (bid-lead) from agenticsquad/corpus/security; SHA256SUMS
verified against the files as listed):**
- S4 `uk-government-security-classification.md` (sha256 3d43ac71…) — GSCP tiers,
  classification handling, aggregation risk, accreditation process naming STRIDE.
- S5 `classified-ai-deployment-patterns.md` (sha256 183cb37b…) — governance-first model,
  air-gap-first design, tamper-evident audit, zero-trust agent identity, minimal generative
  surface.
- S6 `cyber-essentials-controls.md` (sha256 496d3d11…) — five controls, scoping of
  air-gapped systems.
- `sovereign-cloud-deployment-patterns.md` (sha256 680a3edf…) — sovereignty levels, air-gap
  deployment patterns (read; background for §5 and §9).

These four are themselves secondary summaries of primary UK government guidance, not the
primary guidance — treat their citations as **UNVERIFIED at source** wherever they, not the
NCSC pages below, are the authority for a claim.

**NCSC (the anchor; fetched and read at source, 2026-10-30):**
- N3 Zero trust architecture design principles (v1.1, reviewed 16 January 2026),
  https://www.ncsc.gov.uk/collection/zero-trust/architecture-design-principles — principles
  1–7 quoted in §1, §4, §5 and §7.
- N4 Timelines for migration to post-quantum cryptography,
  https://www.ncsc.gov.uk/guidance/pqc-migration-timelines — 2028/2031/2035 milestones
  quoted in §6; the page title and milestones were read at source.
- NCSC zero trust collection landing page,
  https://www.ncsc.gov.uk/collection/zero-trust (title read at source).
- **UNVERIFIED at source:** "Security logging and monitoring" guidance — the NCSC's logging
  collection URL could not be located from here on 2026-10-30 (several candidate URLs
  returned "Page not found"); the logging design in §8 is therefore anchored on #47's
  minimal-disclosure comments, the S5 tamper-evident audit pattern, and NCSC zero trust
  principle 6 (focus your monitoring on users, devices and services) [N3], and the specific
  NCSC logging guidance page remains to be vendored before build (flagged for the owner).

**Standards (via the board-model design's citations, not re-read at source — UNVERIFIED
here):** NIST FIPS 203 (ML-KEM) and FIPS 204 (ML-DSA), https://csrc.nist.gov/pubs/fips/203/final
and /204/final; OpenSSH release notes and PQ page, https://www.openssh.org/releasenotes.html
and /pq.html.

---

## 12. Independent review (reviewer subtask, text only)

Reviewer: an independent reviewer seat in a clean context, per the B6 lead/worker/reviewer
pattern (never the writer's own session).

**Checklist applied (PASS / FINDING per item):**

1. Scope: the document covers all nine required areas (assets, actors, trust boundaries,
   transport, keys/signatures, authorisation, never-crosses, logging/audit, residual risks,
   owner decisions). — PASS
2. Method named and applied consistently. — PASS (STRIDE per trust boundary, §5 table;
   NCSC-anchored).
3. Every claim carries a source path/URL and date. — FINDING: §7 cites PR #70 review
   details ("Amendment 1", tier table) without a URL; §11 covers it, but inline the tier
   rows rest on the PR comment alone.
4. Anything not read at source is marked UNVERIFIED. — FINDING: the four corpus files are
   secondary sources and the standards (FIPS 203/204, OpenSSH pages) are UNVERIFIED here,
   but §6's KEX claim leans on them without saying so inline as well as in §11.
5. Professional vocabulary, no customer names. — PASS.
6. Contradiction check against consulted decisions (decision-1, decision-3, decision-4).
   — PASS: D16–D20 recommendations match decision-1's approval; the model defers to
   decision-4 for contradictions.
7. Residual risks honest and complete. — FINDING: R4 (compromised agent) and R5 (prompt
   injection) overlap but are kept distinct without saying why; a reader may double-count.
8. NCSC as anchor. — PASS for zero trust and PQC; the logging guidance page is honestly
   flagged UNVERIFIED and outstanding.
9. No code changed. — PASS (document only).
10. STRIDE table completeness. — FINDING: the §5 table applies STRIDE to transport
    boundaries only; the authorisation boundaries B2/B3/B4 get narrative treatment but not
    STRIDE rows.

**Verdict:** FINDINGS 3, 4, 7, 10 — one fix batch, no re-review needed if all four are
addressed.

---

## 13. Fix batch (applied by zoo, 2026-10-30)

- **F3 fixed:** §7 tier rows now cite "PR #70 review + Amendment 1 (agent-bridge, read
  2026-10-30, §11)" inline.
- **F4 fixed:** §6 first bullet now marks FIPS 203/204 and the OpenSSH pages as cited via
  the board-model design, UNVERIFIED at source by zoo.
- **F7 fixed:** R4 and R5's overlap note added — R4 covers a *node's agent* misusing its
  key; R5 covers *content* manipulating any agent's reasoning; they can co-occur and are
  listed separately because the controls differ (re-run tests and diff review vs policy
  check and data treatment).
- **F10 fixed:** §7 now includes a compact STRIDE-across-authorisation table (B2, B3, B4)
  mirroring §5's format.

---

*End of proposal. zoo, 2026-10-30, branch `docs/federation-threat-model-del23`. Not pushed;
merge, tag and history operations are for the lead.*
