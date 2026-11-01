# The ADLC process, applied to agent work

**Source:** IBM, "What is the agent development lifecycle (ADLC)?" — facts and
URL only (licence forbids copying the text): read log
`library/read-logs/ibm-adlc.md`. The owner rules (`library/owner-rules.md`) are
organised by these phases. This document says how each phase works for a
workspace whose agents coordinate through agent-bridge.

**The owner's words:** "We should be following the ibm adlc" and "it would be
good to configure backlog.md to use ADLC as a methodology when using agentic
developers" (2026-10-28, 2026-10-31).

## 1. Plan
- Every change starts as an issue or a board task: the owner's words where
  they exist, the use case, and the acceptance tests.
- The simplest solution first, and native before custom (owner rules §1, §3).
- Anything waiting on the owner is split out; it never holds a release.

## 2. Code and build
- A worker builds from a brief, on a branch, in its own worktree. The lead
  creates or approves the worktree (worker-command rulebook §4).
- **Identity per agent:** every commit carries the worker's own handle as
  author; every bridge action is recorded under its seat in the hash-chained
  audit.
- **Least privilege:** worker commands follow the worker-command rulebook
  (`library/worker-commands.md`).
- **Evidence order:** the workspace's sources first (RAG/library), cited
  research second, recall last (owner rules §4).

## 3. Test and release
- Tests are written first and seen failing. The worker's own subagent reviews
  the work; the lead re-runs the gate (owner rules §6).
- The gate scales with the release: targeted tests for a patch, the full suite
  for a minor, plus cross-platform runs for anything risky.
- No silent skips: a missing prerequisite fails the gate, naming what is
  missing. A test may be skipped only when it cannot apply on that OS, and the
  reason must name the OS.
- Behavioural tests use the fake hosts; behaviour only a live editor shows is
  listed as NOT VERIFIED in the release notes.
- A failed gate goes back to the worker with the failing lines; it is never
  patched by hand in the release.

## 4. Deploy
- Tiered activation: each machine stages the release and runs its tests before
  swapping; a failure keeps the old version serving and reports it.
- Rollback: a failed swap rolls back, including across a reload.
- Sandboxing: each workspace has its own runtime; workers are kept inside the
  workspace.

## 5. Operate
- doctor, the owner notifications, and the update-failure states are the
  real-time signals.
- A fault found after release ships as a patch through the same gate.
- Approval prompts are answered by the lead with `decide` under the rulebook,
  not left waiting.

## 6. Monitor
- Ongoing audit: the hash-chained audit and journals, and doctor's drift
  checks.
- Catalogue: each workspace keeps its catalogue of agents, tools and sources,
  with owner, version and evidence (owner rules §9).
- The owner's rulings are recorded word for word with their date, and rulebook
  changes go through approval by sha.
