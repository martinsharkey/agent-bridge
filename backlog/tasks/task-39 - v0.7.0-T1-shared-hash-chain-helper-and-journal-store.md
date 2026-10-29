---
id: TASK-39
title: 'v0.7.0 T1: shared hash-chain helper and the journal store'
status: Test
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies: []
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 1
  - commit 1a7ea3d (stage 1, as given by the lead; not verified with git)
priority: high
ordinal: 39000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Committed, release gate pending. Extract `withLock` and hash/append/verify into `server/src/chain.ts` (audit keeps its signatures); add `server/src/journal.ts` with per-seat hash-chained journal at `<workspace>/.agent-bridge/journal/<seat>.jsonl`, 4 KB text cap, `redact` for registered secret patterns, `verifyJournal`, and a doctor `journal` check (torn last line WARN). Concurrent appenders and torn-line handling tested in `test/journal.test.ts`. Plan Task 1 (Stage 1, branch feat/v0.7.0-s1-journal).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Test suite green under Node 24 and Node 20.12 (release gate pending)
<!-- AC:END -->
