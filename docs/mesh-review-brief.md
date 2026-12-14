# Review brief: the agent mesh

For an independent reviewer (Codex or a person). Review only; do not change code unless asked.
The work is uncommitted in this working tree (`git status` lists it). Everything new is under
`server/src/mesh/`, `test/mesh-*.test.ts`, `test/helpers/mesh.ts` and `docs/mesh*.md`.

## What to read first
1. `mesh-plan.md`: goal, design, decisions D-A to D-F.
2. `docs/mesh-threat-model.md`: assets, attackers, residual risks, decision D-G.
3. `docs/mesh.md`: how it is used.

## Review these areas, most important first
1. **Cryptography and authentication**: `identity.ts`, `cert.ts`, `channel.ts`, `pairing.ts`.
   - Is TLS really 1.3 only, X25519MLKEM768 only, TLS_AES_256_GCM_SHA384 only?
   - Does the `hello` signature (ML-DSA-65 and Ed25519, both required) cover the TLS exporter value, both aliases, both nonces and the version?
   - `channel.ts` sets `rejectUnauthorized: false` on purpose (D-G). Is the application-layer check sufficient, and can any path skip it?
   - Pairing: SAS derivation, invite secret use, single use, expiry, and what an invite interceptor can do.
2. **Authority and impersonation**: `config.ts` (`proxyName`, `resolveProxy`), `rpc.ts`, `mirror.ts`.
   - Can a peer speak as a local seat, as `human`, or as `agent-bridge`?
   - Does every remote operation pass a capability check first, using the caps re-read live?
   - Can a peer relay through a third peer, or loop messages?
3. **Wire handling**: `protocol.ts`, `transport*.ts`, `manager.ts`.
   - Every inbound frame validated (size, schema, sequence, timestamp window, replay)?
   - Flood, oversize and connection limits; what happens on a malformed frame.
4. **Local trust boundary**: `client.ts`, `broker.ts`, `gateway.ts`.
   - Request/response files in `.agent-bridge/mesh/rpc/`: permissions, races, path handling.
   - Key and config files mode 0600; no secrets in `gateway.log`.
   - No bind to `0.0.0.0` (LAN listener only on private interface addresses).
5. **Existing code touched**: `server/src/mailbox.ts` (`via`, `sendMessage` options, `bridgeNotice`), `server/src/index.ts` (routing by proxy seat), `cli/agent-bridge.mjs`, `server/src/doctor.ts`. Check that a workspace with no mesh config behaves exactly as before.
6. **Tests**: do they test what their names claim? What is missing? In particular negative paths.

## Known limits (already documented; do not report as new)
- Hyperswarm's own Noise layer is classical; nothing relies on it.
- A paired peer with broad caps can act as its proxy seat; the owner controls caps.
- Hole punching can fail behind carrier-grade NAT; there is no relay.
- Windows has no mDNS multicast binding; it uses the scan or a fixed address.
- Not yet tested on two physical machines or over the internet.
- `test/v113-temp-cleanup.test.ts` fails intermittently in the full suite; it did so with every mesh test removed.

## How to run things
- Type-check: `cd server && npx tsc --noEmit -p .`
- One test file: `npx tsx --test --test-timeout=30000 test/mesh-rpc.test.ts`
- Mesh tests only: `npx tsx --test --test-timeout=60000 test/mesh-*.test.ts`
- The full suite (`npm run test:full`, about 10 minutes) must run from a path without spaces; this
  workspace path has a space, so about 49 unrelated tests fail here. Copy first:
  `rsync -a --delete --exclude tmp/abt . ~/ab-run/ && cd ~/ab-run && npm run test:full`.
  Expected: 2 known failures (a "(4) under a live runner..." test and "a malformed manifest field...").
- `server/build` must be rebuilt (`cd server && npm run build`) before `test/mesh-e2e.test.ts`, which runs the real CLI.

## Report format
Findings as a list: severity (critical, high, medium, low), file:line, what is wrong, how to
exploit or trigger it, suggested fix. Then a short list of things checked and found sound.
