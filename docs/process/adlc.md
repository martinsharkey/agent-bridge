# How agent-bridge is built and released: the ADLC, applied to ourselves

**Owner (Martin, 2026-10-31, verbatim):**
- "So long as we ensure that for small releases we have targeted testing that ensure we don't have test g running for hours on end unless it's a major release. I need us to follow the ibm adlc here too"
- "Or consider how we adopt adlc in the same way we are building into our agent bridge"
- On releases: "release often with smaller changes" (earlier the same day).

**Source:** IBM, "What is the agent development lifecycle (ADLC)?". Read log: `corpora/vendor/ibm-adlc/READ-LOG.md` in the lead's workspace, retrieved 2026-10-31. The owner rules (`rules/owner-rules.md`) are already organised by these phases. This file says how each phase works for agent-bridge's own development, using the same controls agent-bridge gives other workspaces.

## 1. Plan
- Every change starts as a GitHub issue or board task: the owner's words where they exist, the use case, and the acceptance tests.
- Anything waiting on the owner is split out to the board for a later release. It never holds a release (owner, 2026-10-31).
- The simplest solution first, and native before custom (owner rules §1, §3).

## 2. Code and build
- A worker builds from a brief, on a branch, in its own worktree. The lead creates or approves the worktree (worker-command rulebook §4).
- **Identity per agent:** every commit carries the worker's own handle as author. Every bridge action is recorded under its seat in the hash-chained audit (the ADLC's "distinct identity … for auditing").
- **Least privilege:** worker commands follow `rules/worker-commands.md` (owner-approved, rev 8, sha 56ec04b3…).
- **Observability:** the journal, the audit chain and doctor are our traces.

## 3. Test and release
Tests are written first and seen failing. The worker's own subagent reviews the work; the lead re-runs the gate (owner rules §6). The gate scales with the release:

| Release | When | Gate before the tag | After the tag |
|---|---|---|---|
| **Patch** (x.y.Z) | Fixes, docs, tests | Fresh-clone `npm run setup`, then the targeted tests (the tests for the changed modules, plus `fresh-install`, `client-terms` and `noliterals`) on Node 24 and Node 20.12.2. Minutes, not hours. | Windows run when the Windows seat is free |
| **Minor** (x.Y.0) | New features | Fresh-clone setup plus the full suite on Node 24 and Node 20.12.2 (about 1 minute each today) | Windows run when the Windows seat is free |
| **Major** (X.0.0), or anything that changes the update path or the shim | Breaking or risky | The full suite on both Node versions, **and** the Windows run, before the tag | Live acceptance on every machine |

- Releases are cut from a clean worktree; that caught v0.7.0's fresh-clone setup defect. The client-term scan runs with the terms file.
- **No silent skips** (owner, 2026-10-31: "You can't just skip silently unless it's a requirement for another os"). A missing prerequisite fails the gate, with a NOT RUN line naming what's missing. A test may be skipped only when it can't apply on that operating system, and the reason must name the OS. The client-term scan always runs with the terms file. Applied in code (#96): the client-terms self-test FAILs with a NOT RUN line when its prerequisite is missing (`test/client-terms.test.ts`). The session-memory self-test followed the same rule until the owner ruling of 2026-10-31 withdrew session-memory from the shipped registry until v0.8.0; its test (`test/v067-registry-selftest.test.ts`) left with the server.
- **Release checklist entry:** the gate runner reports `# skipped 0` — any nonzero skip count fails the release check unless every skip is behind a `process.platform` check naming the OS.
- **The release commit is merged into `main` through a PR, then tagged.** Updaters install only tags whose commit is on `origin/main`. v0.7.0 was first tagged off `main`, and every updater refused it until the merge. The merge needs the owner's review or his direct instruction.
- Behavioural tests use the fake hosts (Zoo, Bob, VS Code), which are our "high-fidelity simulations". Behaviour only a live editor shows is listed as NOT VERIFIED in the release notes.
- **Loops back to build:** a failed gate goes back to the worker with the failing lines. It's never patched by hand in the release.

## 4. Deploy
- **Tiered activation:** each machine's updater stages the release and runs its tests on that machine first. It swaps only if they pass; otherwise it keeps the old version and reports UPDATE FAILED. In the ADLC's words, that's a canary on every machine.
- **Rollback:** the doorbell hot-swap rolls back a failed swap, including across a reload (v0.7.0). The front end keeps the old core serving if the new one fails.
- **Sandboxing:** each workspace has its own runtime (#53). Workers are kept inside the workspace (#78, approved 2026-10-31).

## 5. Operate
- doctor, the owner notifications (#55) and the `UPDATE FAILED` and `skipped-locked` states are our real-time signals.
- A fault found after release ships as a patch through the same gate.
- Approval prompts are answered by the lead with `decide` under the rulebook, not left waiting.

## 6. Monitor
- Ongoing audit: the hash-chained audit and journals, and doctor's drift checks (command policy against the worker's live list; front version against the runtime).
- **Catalogue:** each workspace keeps its catalogue of agents, tools and sources, with owner, version and evidence (owner rules §9). The registry (`registry/tools.json`) and `hosts/registry.json` are agent-bridge's own.
- The owner's rulings are recorded word for word with their date, and rulebook changes go through his approval by sha.

## Gaps against IBM's ADLC (board tasks for the next release)
- **No hosted CI** (owner: no paid GitHub). Evaluations run on the lead's gate and the updaters' staged tests, not automatically on each push. A local pre-push hook running the targeted tests would close part of this.
- **No LLM-as-a-judge or red-team suite for agent behaviour:** prompt injection through bridge messages is the obvious case. These are research tasks.
- **No metrics dashboard** (accuracy, latency or cost per seat). The journal and audit hold the data. A doctor summary is the cheapest first step.
- **Targeted-test selection is manual today.** A small map from source module to test files, kept by a test, would make "the tests for the changed modules" mechanical.
