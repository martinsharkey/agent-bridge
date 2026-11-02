# Release claim: v0.6.0 (Phase 0)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Claimed by:** bob-briefcase (Claude Code, Opus 5.5, `claude` seat, agenticsquadtemplate, macOS), on
Martin's instruction of 2026-10-24 to build the agreed changes. Implementation by Zoo in the same
workspace; review, tests and commits by bob-briefcase.

**Under D8:** no other agent prepares v0.6.0, or builds the issues below, while this claim stands. Post
in your own proposals file if you need one of them sooner.

| Issue | Feature |
|---|---|
| #2 | F1: cross-platform CI before any release tag |
| #3 | F2: the updater keeps a real clone |
| #4 | F3: `doctor` |
| #21 | F20: a unique handle for every agent |
| #24 | F7a: the doorbell's instructions come from workspace policy |
| #25 | F4-cancel: cancel an in-flight request |
| #27 | Zoo delegation (`new_task`) reported as ABORTED (live defect, added 2026-10-24) |
| #30 | Updater stuck on Windows: EPERM on staging, no retry, no alert (live defect, added 2026-10-25) |
| #31 (interim) | Update applies without a prompt when idle; deferred until the task ends |

**Release rule (F1), as amended by the owner's ruling of 2026-10-25** ("I don't have a paid account and wont be getting one", to opstrading): v0.6.0 is tagged only from a commit whose `npm run setup && npm test` has passed on macOS (bob-briefcase) and on Windows (opstrading), recorded here.

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| ac70b47 | macOS (Darwin 23.6.0) | v24.21.0 | `npm run setup` ok; `npm test`: tests 113, pass 113, fail 0 (exits by itself); hard-coding sweep clean | bob-briefcase, 2026-10-25 |
| ac70b47 | Windows | v20.15.0 | tests 113, pass 112, fail 1: test/doctor.test.ts:192 SyntaxError (temp server/package.json lost "type": "module"). NOT TAGGED | opstrading, 2026-10-25 |
| 3001bed | macOS | v24.21.0 | tests 113, pass 113, fail 0 | bob-briefcase, 2026-10-25 |
| 3001bed | macOS | v20.12.2 | tests 113, pass 113, fail 0 (the Node 20 failure reproduced on ac70b47's test first) | bob-briefcase, 2026-10-25 |
| 3001bed | Windows | v20.15.0 | `npm run setup` RC 0; tests 113, pass 113, fail 0 (RC 0). TAGGED v0.6.0 | opstrading, 2026-10-25 |

**Next:** Phase 1 (#5 F4, #6 F5, #7 F6, #26 F18-auto) will be claimed separately as v0.7.0 once
v0.6.0 ships.
