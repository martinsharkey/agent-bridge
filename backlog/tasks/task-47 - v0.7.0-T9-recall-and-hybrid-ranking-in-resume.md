---
id: TASK-47
title: 'v0.7.0 T9: recall and hybrid ranking in resume'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-46
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 9
priority: high
ordinal: 47000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`server/src/recall.ts`: `recall(ws, seat, query, opts)` returns entries and mode "hybrid"|"text-only" using reciprocal rank fusion (k = 60) over exact-text and embedding search; MCP tool `recall` registered. Golden exact-text and paraphrase queries return the planted entry first; without a model the mode is text-only and the exact query still works. Tested in `test/recall.test.ts`. Plan Task 9 (Stage 2); the lead merges stage 2 to main.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Golden exact-text and paraphrase queries pass; text-only fallback works
<!-- AC:END -->
