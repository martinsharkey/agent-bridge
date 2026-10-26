# Release claim: v0.6.2 (hotfix, #45)

**Claimed by:** bob-briefcase, 2026-10-26. Owner requirement (relayed by ukhsa-response, verbatim): "i would rather this get fixed in an update and avoid having to manually restart anything so that the agent-bridge solves the problem in a dynamic way without hardcoding any fixes".

| Issue | Change |
|---|---|
| #45 | A seat is never blocked for good after a reload. A re-attached request is released when the host shows its task is not running. A restored panel task that is not running is set aside for queued work. A task with activity is never evicted. |
| #45 | The heartbeat has its own timer. Seats declare `beatEveryMs` and report their inbox state, and are shown as STALE after 3 missed beats of their own. |
| #45 | Activation is logged with the build. Tick errors are broadcast once (`DOORBELL ERROR`). |

The larger planned release (self-healing, zod, #42 #43 #44 #48 #50 #51, fresh-install test) becomes v0.6.3.

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| 4cf789b | macOS | v24.21.0 | tests 119, pass 119, fail 0 | bob-briefcase, 2026-10-26 |
| 4cf789b | macOS | v20.12.2 | tests 119, pass 119, fail 0 | bob-briefcase, 2026-10-26 |
| 4cf789b | Windows | v20.15.0 | `npm run setup` RC 0; tests 119, pass 119, fail 0 (RC 0), run after the tag | opstrading, 2026-10-26 |

**Release decision:** tagged on the macOS runs alone, at the owner's direct instruction (2026-10-26, to bob-briefcase, verbatim): "i need the update to get out for the hotfix asap". The Windows run on 4cf789b by opstrading follows and is recorded here. A Windows failure gets an immediate follow-up release.
