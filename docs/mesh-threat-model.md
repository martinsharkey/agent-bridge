# Agent mesh threat model (D7)

Scope: the mesh gateway that links paired agent-bridge workspaces over a home LAN and over the
public internet, peer to peer. Written before the code, as the 2026-10-28 cross-machine proposal
(B1) required. Plan: `mesh-plan.md`. Spike evidence: `docs/mesh-spike-notes.md`.

## Assets

1. The workspaces' mailboxes, journals and approvals: agents act on what arrives, so message
   integrity is also command integrity.
2. The lead and interrupt powers on each seat: a forged or hijacked control request can stop work,
   approve a command or reload a window.
3. Each workspace's long-term mesh identity key (`.agent-bridge/mesh/identity.json`).
4. The confidentiality of message bodies and briefs in transit, today and after a future quantum
   computer exists ("harvest now, decrypt later").
5. The audit chain on each side.

## Trust boundaries

- Inside one workspace: unchanged. Seats trust the local mailbox exactly as before.
- Between workspaces: nothing is trusted by network position. A peer is trusted only after the
  owner pairs it (invite plus a short authentication string both owners confirm), and only for the
  capabilities the owner grants in `mesh/config.json`. A remote seat is represented locally by a
  proxy seat name, so every existing authority check (issuer, `policy.lead`, `interruptibleBy`,
  `ownerOnly`, the main-checkout git guard) still decides, on the receiving side.
- The public HyperDHT bootstrap nodes and the DHT are untrusted infrastructure. They see that a
  pseudonymous topic is being announced and looked up, and the IP addresses involved. They see no
  content, and they cannot authenticate as a peer.

## Cryptographic design and what it defends

| Layer | Choice | Defends |
| --- | --- | --- |
| Channel confidentiality and integrity | TLS 1.3 only, key exchange group restricted to hybrid X25519MLKEM768 (ML-KEM-768 is NIST FIPS 203), cipher TLS_AES_256_GCM_SHA384 only | Recorded traffic cannot be decrypted later, even by a quantum computer. A peer that cannot do the hybrid group is refused (verified in the spike). |
| Peer authentication | Application-layer `hello`: hybrid signature, ML-DSA-65 (FIPS 204) plus Ed25519, both must verify, over a transcript that includes the TLS exporter value, both aliases, both nonces and the protocol version | A peer cannot be impersonated by forging a classical signature later. Binding to the exporter defeats relay and man-in-the-middle terminations. |
| Identity pinning | The owner pins the SHA-384 of the peer's hybrid public key at pairing. No certificate authority, no trust on first use | Unpaired hosts cannot join. |
| Per-frame signatures | Every message and control frame is also signed by the sender's hybrid key | Attribution in the audit trail after the session ends. |
| Certificates | A throwaway self-signed certificate per process, never trusted | The TLS layer needs a certificate; trust comes only from the `hello`. |
| Hyperswarm outer layer | Noise with X25519/Ed25519 (classical) | Defence in depth only. Nothing depends on it: the post-quantum TLS runs inside it. |
| Pairing | SAS computed with SHA-384 over both public keys and both nonces, read out by both owners; a random 256-bit pairing secret derives the discovery topic | Invite tampering and invite interception. |
| Symmetric strength | 256-bit AES-GCM keys, SHA-384 | Remains safe against quantum attack (Grover halves the effective strength to 128 bits). |

Standards and implementations used are the platform's own (`node:crypto` and Node's TLS, OpenSSL
3.5). Nothing is hand-rolled; the code only frames, encodes and orders what those libraries sign,
verify and encrypt. The OpenSSL PQC modules are not claimed to be FIPS 140 validated.

## Attackers and mitigations

| Attacker | Attempt | Mitigation | Task |
| --- | --- | --- | --- |
| Unpaired host on the LAN | Probe the gateway port, join the mesh | No banner. TLS then `hello` with an unpaired key closes silently. No reply detail. Rate limit per source. | 3, 4 |
| Active subnet scanner (our own scan) misused | Our probe floods the LAN | Opt-in only, RFC1918 only, one port, host cap, rate limit. | 4 |
| Internet attacker | Find the topic on the DHT, connect | Topic derives from a 256-bit secret known only to the pair. Transport key must be recorded for the peer. Then `hello`. | 4 |
| Recording attacker, now or later quantum | Store traffic and decrypt or forge later | Hybrid ML-KEM key exchange, ML-DSA signatures, 256-bit symmetric keys. | 3 |
| Downgrade | Force TLS 1.2 or a classical group | `minVersion`=`maxVersion`=TLSv1.3, one group, one cipher; verified to fail closed. | 3, 4 |
| Man in the middle | Terminate TLS on both legs | The `hello` signature covers the exporter value, which differs per leg. | 3 |
| Replay | Resend a captured frame or message | Per-peer sequence, timestamp window, bounded persisted dedupe by message id. | 3 |
| Revoked or removed peer | Keep a live link | Revoke closes live links and removes the key from the allowlist. | 2, 4 |
| Compromised paired peer | Send hostile instructions or control requests | Default-deny capability list per peer. Receiving workspace's own policy still decides (lead, interruptibleBy, needs, ownerOnly, workers.files, main-checkout git guard). Everything audited on both sides. Messages carry a `via` mesh marker. Residual risk, see below. | 5, 6 |
| Impersonation of a local seat or the human | A remote message claims `from: human` or a local seat | `from` is always rewritten to the peer's proxy name. `human` and the bridge's own name are refused. A name that is already a real local seat (a seat record not marked `mesh:`) is refused at call time, in mirror and in presence; adding or re-mapping a peer is refused while it would claim such a name or another peer's. `discover` refuses a local seat name inside a paired peer's namespace. A local name belongs to one peer's seat only: overlapping mappings or namespaces are refused at config validation and, for a config edited by hand, at call time. Bridge-generated replies and refusal relays go through the same checks. | 1, 5 |
| Resource exhaustion | Oversize frames, floods, RPC storms, deeply nested JSON | Frame size cap, per-peer rate limit, in-flight RPC cap, bounded replay cache, connection caps. Nesting depth is capped at 64 before any signature work, and a frame that fails to process closes only its own link. A frame too large to send is refused before it takes a sequence number; an oversized result is answered with a short error. | 3 |
| Local attacker with file access | Read or replace the identity key | File mode 0600, ownership check at load, refuse to start otherwise. Same trust as the mailbox files themselves. | 2 |
| Log leakage | Secrets in logs | Structured logs, never keys, pairing secrets, bodies. Fingerprints only. | 7 |

## Residual risks the owner accepts

1. **Metadata.** Peer IP addresses, timing and message sizes are visible to the network and, for
   the WAN, to the DHT nodes. Content is not.
2. **Endpoint compromise.** A compromised machine or a stolen identity key defeats everything on
   that side. Revoke the peer from the other side.
3. **A compromised paired peer** with full capabilities can act as the proxy seat it is mapped to.
   If that proxy seat is the receiving workspace's `lead`, it has lead power there. The owner
   controls this by choosing which seat names `policy.json` makes lead and the `caps` per peer, and
   can revoke at any time. A new peer gets only `message`, `list_agents` and `status`. A policy name
   such as `lead: "alpha-zoo"` that has no local seat record is read as the remote seat, on purpose;
   once a real local seat of that name exists, the remote caller is refused instead.
4. **Prompt injection by a paired peer.** Peer text reaches local agents. Mitigated by pairing,
   signing, the receiver's policy refusals and a visible `via` marker, not eliminated.
5. **Bootstrap availability.** First contact over the internet depends on the community-run
   HyperDHT bootstrap nodes (free). A peer reachable on the LAN does not need them, and the
   `bootstrap` setting can point at a node the owner runs.
6. **NAT.** Symmetric or carrier-grade NAT can defeat hole punching. No relay exists; the gateway
   reports the failure.
7. **Library maturity.** Hyperswarm is community maintained and the ML-KEM and ML-DSA bindings in
   Node are recent. Versions are pinned in lock files and `npm audit` is part of verification.

8. **The local broker is inside the workspace trust boundary.** A remote call from a local tool is
   a request file in `.agent-bridge/mesh/rpc/` (mode 0600) that the gateway answers. Any local
   process that can write that folder can already act as any seat through the mailbox files, so
   the broker adds no authority. It refuses `message` and unknown operations, and it never
   accepts a remote caller: only the gateway's own links carry a peer's requests.
9. **Your IP address is visible to a WAN peer and to the DHT.** Hole punching needs it. On the
   LAN-only setting (`agent-bridge mesh set wan.enabled false`) nothing leaves the network.
10. **A cancel for a peer that is offline is local only.** The local request is cancelled at once
    and `remoteError` says the peer was not told; a message not yet delivered is dropped from the
    queue and never sent. The queue keeps a message for at most 7 days; the age and the peer's `forwardBroadcasts` setting are re-checked at the moment of sending, so a broadcast switched off or a message past the limit is dropped, not delivered late.
11. **Windows.** mDNS binds the multicast address with one interface address; where that is not
    possible the gateway falls back to the subnet scan or a fixed `lan-address`.
12. **Transport settings apply at the next gateway start** (`lan.*`, `wan.*`). Peers, caps and
    `forwardBroadcasts` are read live.
13. **mDNS and scan tags are not trusted.** A LAN announcement only says "try this address"; the
    authenticated handshake decides whether anything happens.

## Decisions

- D-A: TLS 1.3 with X25519MLKEM768 and TLS_AES_256_GCM_SHA384 satisfies the IBM TLS 1.2+ rule and
  its listed cipher suite and is quantum safe; no exception is needed for the channel.
- D-G: `rejectUnauthorized: false` appears once, in `channel.ts`, and is not a disabled check. The
  TLS certificate is a throwaway and X.509 signatures are classical, so trusting it would make the
  channel's authenticity depend on a non-quantum-safe signature. Authentication is instead the
  mandatory `hello` (ML-DSA-65 + Ed25519, pinned key hash, bound to the TLS exporter); the link is
  closed before any frame is processed if it fails, and a test covers an impostor and a downgrade.
- Hyperswarm's classical Noise layer is accepted only as an outer, non-relied-on layer.
- The gateway needs Node 24.7 or newer and fails closed below it. There is no fallback for the key
  exchange.
- Mesh configuration lives in `.agent-bridge/mesh/config.json`, not `policy.json`, so the closed
  policy schema and the extension's policy merging are untouched.
- Licence: Apache-2.0. Dependencies are MIT, Apache-2.0, ISC or BSD and are optional: a workspace
  that never runs the mesh loads none of them.
- No broadcast forwarding by default; `transcript` is per peer.
