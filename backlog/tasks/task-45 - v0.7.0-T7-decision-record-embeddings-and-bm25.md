---
id: TASK-45
title: 'v0.7.0 T7: decision record for embeddings and BM25 — owner approval gate'
status: Plan
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-plan
milestone: m-2
dependencies:
  - TASK-43
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 7
priority: high
ordinal: 45000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Decision record (F17) choosing (a) the embedding runtime, (b) the model, (c) the BM25 library, each checked against its official pages for licence, disk size, memory, CPU speed on a 1,000-entry journal, offline use, maintenance and Node 20 support, with a written reason hand-rolling was not chosen. Candidate model names in the spec are RECALL_UNVERIFIED until checked here. Vendored docs under `docs/vendor/<runtime>/` and `docs/vendor/<model>/` with Source/Retrieved/Licence headers; measurement scripts in `test/decision-bench.test.ts` (skipped unless AGENT_BRIDGE_BENCH=1). Plan Task 7 (Stage 2). STOP: the owner must approve the new dependencies before anything after this task starts.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Owner approval recorded for the embedding runtime, model and BM25 library
<!-- AC:END -->
