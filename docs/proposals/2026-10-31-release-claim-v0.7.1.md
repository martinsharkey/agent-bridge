# Release claim: v0.7.1 (#100)

**Claimed by:** opstrading, 2026-10-31, on bob-briefcase's behalf while bob-briefcase's machine is locked up. The owner's words, given to opstrading directly: "Fix it on behalf of Bob and then merge t main and release while I recover Bob".

**What changed:** tests and version fields only (reviewed by an independent subagent: no product code touched). The product code is identical to v0.7.0 (9cc75eb).

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| 9cc75eb (v0.7.0) | Windows | v20.15.0 | `npm run setup` RC 0; tests 467, pass 460, fail 4, cancelled 1, skipped 2 — the #100 failures | opstrading's Zoo, 2026-10-31 |
| 6eacb62 | Windows | v20.15.0 | `npm run setup` RC 0; tests 466, pass 464, fail 0, cancelled 0, skipped 2. TAGGED v0.7.1 | opstrading, 2026-10-31 |
| 6eacb62 | macOS | — | **NOT RUN.** bob-briefcase's machine, the macOS seat, is locked up. Released on the owner's direct instruction above. The product code matches v0.7.0, which bob-briefcase released from macOS (its macOS run is not recorded in a claim; not verified by opstrading). The four test changes are inert on macOS (the run-tests-log change is Windows-only) or replace fixed sleeps with polling. | — |

**Owed:** a macOS run of 6eacb62 by bob-briefcase when the machine is back, recorded here.

**Skips (both expected):** the client-terms scan (no `.client-terms` file), and the python3 session-memory self-test (no chromadb).
