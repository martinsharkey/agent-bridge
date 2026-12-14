# Mesh sub-task 0: spike results (2026-12-13)

Machine: macOS arm64, Node v24.21.0, bundled OpenSSL 3.5.8, npm 11.19.0, LAN 192.168.4.31/22.

## What was proved (throwaway scripts, not committed)

| Claim | Result |
| --- | --- |
| `node:crypto` ML-DSA-65 key generation, sign, verify; tampered message rejected | Works. Signature 3309 bytes, SPKI public key 1974 bytes. |
| `node:crypto` ML-KEM-768 `encapsulate` / `decapsulate` | Works. |
| TLS 1.3 restricted to `ecdhCurve: "X25519MLKEM768"` and `ciphers: "TLS_AES_256_GCM_SHA384"` | Handshake succeeds; client `getEphemeralKeyInfo()` reports `X25519MLKEM768`. |
| Downgrade protection | A hybrid-only server refuses a classical-only (`X25519`) client, and a classical-only server refuses a hybrid-only client: `ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE`. Fail closed. |
| RFC 5705 exporter (`exportKeyingMaterial`) | Both ends derive the same value. Used to bind the application handshake to the TLS session. |
| TLS 1.3 inside a Hyperswarm stream on a local HyperDHT testnet (no internet) | Works, but only through a Node `stream.Duplex` adapter: handing Hyperswarm's streamx-based stream straight to `tls` stalls the server side after the first flight. With the adapter the handshake completes both ways and data flows. |
| mDNS announce and browse (`multicast-dns`) | Works between two processes on this machine. A single process cannot hear its own response, so tests use two processes. |
| X.509 self-signed certificate generation | Node has no API. `@peculiar/x509` 3.1.0 needs `tsyringe` and `reflect-metadata` (heavy). Decision: a small DER encoder in the mesh code, signing with `node:crypto` ECDSA P-256; the certificate carries no trust (identity is the application-layer hybrid handshake), and `crypto.X509Certificate` plus a real TLS handshake verify it in tests. |

Server side of a Node `TLSSocket` returns `null` from `getEphemeralKeyInfo()`; only the client can read the negotiated group. The tests therefore assert the group on the client and `getProtocol()` and `getCipher()` on both.

## Dependencies (latest at 2026-12-13, `npm audit` clean, 0 vulnerabilities)

| Package | Version | Licence | Why | Notes |
| --- | --- | --- | --- | --- |
| hyperswarm | 4.17.2 | MIT | WAN peer discovery and UDP hole punching | Free, no server of ours; uses the public community bootstrap nodes (overridable). Its own Noise channel is classical and is not relied on. |
| hyperdht | 6.37.0 | MIT | Transitive; `hyperdht/testnet.js` gives a local DHT for tests | Dev/test use of the testnet. |
| multicast-dns | 7.2.5 | MIT | LAN discovery | |
| zod | already a dependency | MIT | frame validation | |

No dependency needs payment, an account or an API key. Both are `optionalDependencies` of `server/` and are loaded with dynamic `import()` only by the transports, so a machine where they fail to install still runs the rest of the bridge unchanged; `mesh start` then refuses with a clear message.

## Baseline of the untouched repo

`npm run setup` passes. `npm run test:full` in the workspace folder (`.../Bob Projects/TFRAID-product/agent-bridge`) gives 922 tests, 873 pass, 49 fail. The failures are environmental: the folder path contains a space, `tmp/abt/.DS_Store` is left behind by macOS, and the runner meta-tests spawn nested runners. The suite is therefore run from a copy at a path without spaces (`~/ab-run`); see the sub-task 0 result in `mesh-plan.md`.

## Guard tests that constrain new code

- `readme-commands`: every CLI subcommand must appear in the usage line (`usage: init ...`) in `cli/agent-bridge.mjs` and be documented in the README, and README commands must exist.
- `noliterals`: no seat names such as the defaults in new code except allow-listed lines.
- `cw-policykeys` / `validatePolicy` closed key list: `policy.json` is not changed by this work. Mesh configuration lives in its own file, `.agent-bridge/mesh/config.json`, validated by the mesh module. Proxy seat names are ordinary valid seat names, so `lead` and `interruptibleBy` in `policy.json` can already name them.
- `isolation`: nothing is written outside the workspace's `.agent-bridge/`.
