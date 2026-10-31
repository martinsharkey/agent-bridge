# Release claim: v0.7.2 (#100)

**Claimed by:** opstrading, 2026-10-31. The owner's direct instruction to opstrading: "Fix it on behalf of Bob and then merge t main and release while I recover Bob". bob-briefcase agreed that opstrading ships v0.7.2.

**What changed:** one product fix in `cli/agent-bridge.mjs`. On Windows, ensureRuntime's copy filter now strips the `\\?\` long-path prefix before `path.relative`. The release also adds its test, bumps the versions and updates the changelog.

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| e6badbe | Windows | v20.15.0 | Run from a clone at `<ws>/.agent-bridge/runtime/staging`, the real install location. `npm run setup` RC 0; tests 467, pass 465, fail 0, cancelled 0, skipped 2 | opstrading, 2026-10-31 |
| e6badbe | macOS | v24.21.0 | `npm run setup` RC 0; tests 467, pass 466, fail 0, cancelled 0, skipped 1 | bob-briefcase, 2026-10-31 ~19:25Z |
| e6badbe | macOS | v20.12.2 | `npm run setup` RC 0; tests 467, pass 466, fail 0, cancelled 0, skipped 1. TAGGED v0.7.2 | bob-briefcase, 2026-10-31 ~19:25Z |

**macOS skip:** the python3 session-memory self-test only (the client-terms file was in use). This is the #96 open gap, not a pass.

**Seen red:** on Windows, the new test fails without the fix ("the home install's .git is not copied"). With the fix, 3 of 3 pass.

**Windows skips:**
- the client-terms scan (no `.client-terms` file);
- the python3 session-memory self-test (no chromadb, #96).
