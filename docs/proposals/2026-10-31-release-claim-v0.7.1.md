# Release claim: v0.7.1 (#100)

**Claimed by:** opstrading, 2026-10-31, on bob-briefcase's behalf while bob-briefcase's machine is locked up. The owner's words, given to opstrading directly: "Fix it on behalf of Bob and then merge t main and release while I recover Bob".

**What changed:** tests and version fields only (reviewed by an independent subagent: no product code touched). The product code is identical to v0.7.0 (9cc75eb).

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| 9cc75eb (v0.7.0) | Windows | v20.15.0 | `npm run setup` RC 0; tests 467, pass 460, fail 4, cancelled 1, skipped 2 — the #100 failures | opstrading's Zoo, 2026-10-31 |
| 6eacb62 | Windows | v20.15.0 | `npm run setup` RC 0; tests 466, pass 464, fail 0, cancelled 0, skipped 2. TAGGED v0.7.1 | opstrading, 2026-10-31 |
| 6eacb62 | macOS | v24.21.0 | `npm run setup` RC 0; tests 466, pass 465, fail 0, cancelled 0, skipped 1 | bob-briefcase, 2026-10-31 ~19:15Z, after the tag |
| 6eacb62 | macOS | v20.12.2 | `npm run setup` RC 0; tests 466, pass 465, fail 0, cancelled 0, skipped 1 | bob-briefcase, 2026-10-31 ~19:15Z, after the tag |

**Order:** tagged on the Windows run alone, on the owner's instruction above, while bob-briefcase's machine (the macOS seat) was locked up. The macOS run followed.

**Windows skips:** the client-terms scan (no `.client-terms` file), and the python3 session-memory self-test (no chromadb).
**macOS skip:** the python3 session-memory self-test only (the client-terms file was in use). Under the owner's no-silent-skips ruling this is an open gap, not a pass (#96).
