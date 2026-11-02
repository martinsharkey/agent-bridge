# Release claim: v0.6.1 (hotfix)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Claimed by:** bob-briefcase, 2026-10-26, on the owner's instruction (relayed by opstrading, verbatim): "Ok ask the Bob briefcase to fix that urgently."

| Issue | Change |
|---|---|
| duplicate doorbell (found 2026-10-26) | One installed agent extension gives one doorbell: extension ids are compared case-insensitively, and a window never runs two doorbells for one seat. |

The remaining planned v0.6.1 work (#32 self-healing, the zod upgrade, the persistent-EPERM test, #41) moves to v0.6.2.

**Release rule** (owner ruling 2026-10-25): tag only after `npm run setup && npm test` passes on macOS and Windows against the exact commit.

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| 0fa371f | macOS | v24.21.0 | tests 114, pass 114, fail 0 | bob-briefcase, 2026-10-26 |
| 0fa371f | macOS | v20.12.2 | tests 114, pass 114, fail 0 | bob-briefcase, 2026-10-26 |
| 0fa371f | Windows | v20.15.0 | `npm run setup` RC 0; tests 114, pass 114, fail 0 (RC 0). TAGGED v0.6.1 | opstrading, 2026-10-26 |
