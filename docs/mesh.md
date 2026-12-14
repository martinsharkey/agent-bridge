# The agent mesh: agent-bridge across disconnected workspaces

The mesh lets agents in workspaces that share no folder work together as if they were seats of one
workspace. It works on your home network (peers are found automatically) and over the internet
(peer to peer, nothing you host). Everything is open source (Apache-2.0), free, and needs no
account.

- Design and decisions: `mesh-plan.md`. Threat model: `docs/mesh-threat-model.md`.
- Nothing runs until you set it up. A workspace that never runs `agent-bridge mesh init` behaves
  exactly as before and loads none of the mesh code or its dependencies.

## What a paired remote seat can do

A seat `zoo` in the workspace you paired as `home` appears here as the seat `home-zoo` (a *proxy
seat*). Every tool that takes a seat works with it:

| Tool | Across the mesh |
|---|---|
| `send`, `ask`, `reply` | Delivered to the other workspace, kept in order, queued up to 7 days while it is offline. Replies come back and resolve a waiting `ask`. |
| `cancel`, `decide`, `interrupt`, `reload`, `queue`, `queue_drop`, `queue_reorder`, `update_check` | Run on the other workspace by the same code that runs locally, so its lead, `interruptibleBy`, issuer rules, `ownerOnly` list and git guard all still decide. |
| `status`, `list_agents`, `transcript` | Pass `peer: "home"` (CLI: `--peer home`) to read the other workspace. A remote `transcript` returns only messages exchanged with you. |

The other owner decides, per peer, which of these you may ask for (`caps`). A new peer gets only
`message`, `list_agents` and `status`. Broadcasts to `*` are not forwarded unless both owners turn
it on.

## For agents

Agents are told this by the bridge's MCP instructions (see `server/src/instructions.ts`); it is
repeated here for people reading along. Once the owner has paired a workspace:

- `list_agents` shows its seats as `<alias>-<seat>`, and `status`, `list_agents` and `transcript`
  accept `peer=<alias>` to read the other workspace itself.
- The `<alias>-` prefix belongs to the peer. A local seat may not take a name inside it (`discover`
  refuses it), and pairing a peer is refused while a local seat already holds such a name; if a
  collision still appears, the remote seat is the one refused, never the local seat.
- `ask`, `send`, `reply`, `cancel`, `decide`, `interrupt`, `queue`, `queue_drop`, `queue_reorder`,
  `reload` and `update_check` work on a remote seat exactly as on a local one.
- A `forbidden` answer is not an error to work around: the other owner has not granted that
  operation to this workspace. Report it; the owner runs `agent-bridge mesh caps`.
- Pairing, caps and the gateway are owner commands (`agent-bridge mesh ...`), never tools.

## Cryptography (quantum safe)

- Channel: TLS 1.3 only, key exchange only the hybrid X25519MLKEM768 (X25519 + ML-KEM-768, NIST
  FIPS 203), cipher only TLS_AES_256_GCM_SHA384. A peer that cannot do this is refused.
- Identity: each workspace has a hybrid ML-DSA-65 (FIPS 204) + Ed25519 key. Both signatures must
  verify, bound to the TLS session. Peers are pinned by key hash at pairing; there is no CA and no
  trust on first use.
- Every message and control frame is signed too.
- It is all Node's own `node:crypto` / `node:tls` (OpenSSL 3.5). **Node 24.7 or newer is required**,
  and the gateway refuses to start on anything older (no weaker fallback).

## Quick start: two machines on the same home network

On each machine, in each workspace:

```bash
agent-bridge mesh init --alias home      # on the other machine: --alias laptop
```

On the first machine:

```bash
agent-bridge mesh invite
```

It prints an invite. Send it to the other owner over a channel you trust (a message to yourself,
a password manager). On the second machine:

```bash
agent-bridge mesh accept <invite>
```

Both screens show the same short code. **Read them to each other**; only say yes if they match.
Then, on both:

```bash
agent-bridge mesh start --detach
agent-bridge mesh peers
```

The gateways find each other by mDNS. If your network blocks multicast, turn on the subnet scan
(`agent-bridge mesh set lan.scan true`, then `agent-bridge mesh set lan.subnets 192.168.1.0/24`)
or fix an address (`agent-bridge mesh lan-address laptop 192.168.1.20:47821`) and restart the
gateway.

## Quick start: two sites over the internet

Exactly the same commands. The invite works over the internet too: the two gateways find each
other through the public Hyperswarm network and punch through the router (no port forwarding, no
server of yours). Nothing but encrypted traffic crosses it, and the DHT and bootstrap nodes see
only your IP address and a pseudonymous topic.

To keep a workspace on the LAN only: `agent-bridge mesh set wan.enabled false`.
To use your own bootstrap node: `agent-bridge mesh set wan.bootstrap host:port`.

## Day to day

```bash
agent-bridge mesh status             # alias, gateway, links, caps
agent-bridge mesh caps laptop all    # what laptop may ask THIS workspace to do (all | none | list)
agent-bridge mesh broadcasts laptop on
agent-bridge mesh revoke laptop      # stops trusting it; the link drops within seconds
agent-bridge mesh logs               # the gateway's own log (no secrets in it)
agent-bridge mesh stop
agent-bridge doctor                  # gains a "mesh" row once the mesh is set up
```

`caps` is what the *peer* may ask *this* workspace for. To widen what you may do on theirs, ask
that owner to run `agent-bridge mesh caps <your alias> ...`. Caps, peers and broadcasts are read
live; transport settings (`lan.*`, `wan.*`) apply when the gateway next starts.

From a seat:

```bash
agent-bridge send laptop-zoo "please run the tests"
agent-bridge --peer laptop status
```

## Troubleshooting

| Symptom | What to check |
|---|---|
| `mesh start` says Node is too old | Install Node 24.7 or newer. There is deliberately no fallback. |
| Peers stay `waiting` on the LAN | Multicast is blocked (guest Wi-Fi, some VPNs). Use `lan.scan` or `lan-address`. Windows: use `lan-address`. |
| Peers stay `waiting` over the internet | Carrier-grade or symmetric NAT can defeat hole punching and there is no relay. Try a different network, or put one side on the LAN-reachable address. |
| Pairing says the code does not match | Someone altered the invite or you paired with the wrong machine. Say no and start again. |
| A remote call says `forbidden` | The other owner has not granted that operation: `agent-bridge mesh caps <you> ...` on their side. |
| `remoteError` on a cancel | The local request is cancelled; the peer was offline and was not told. |
| Rotate keys | `agent-bridge mesh revoke <alias>` on the other side, delete `.agent-bridge/mesh/` here, `mesh init`, and pair again. |

## Owner acceptance checklist (two real machines)

Run this yourself; agents must not run the suite on other machines.

1. On both machines `node --version` is 24.7 or newer. `agent-bridge mesh init` on both.
2. Home LAN: `mesh invite` / `mesh accept`; the codes match; `mesh start --detach` on both;
   `mesh peers` shows `connected (lan)` within about 30 seconds.
3. `send` from one seat to `<alias>-<seat>`; it appears in the other workspace's inbox from your
   proxy seat. `ask` and `reply` round trip.
4. `--peer <alias> status` works. `queue <alias>-<seat>` is refused until the other owner runs
   `mesh caps <you> all`, then works.
5. Move one machine to a different network (a phone hotspot). Within a minute `mesh peers` shows
   `connected (wan)` with no change on your side.
6. Stop one gateway, `send` a message, restart it: the message arrives once.
7. `mesh revoke` on one side: the other side's link drops and its messages are refused.
8. `agent-bridge doctor` shows an `OK mesh` row; `mesh logs` shows no keys or message text.
