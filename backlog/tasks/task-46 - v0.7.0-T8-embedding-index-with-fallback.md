---
id: TASK-46
title: 'v0.7.0 T8: embedding index with fallback'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-45
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 8
priority: high
ordinal: 46000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`server/src/embed.ts`: `loadModel()` downloads once to the bridge's data folder, checks the sha256 recorded in the decision record, returns null on any failure; `embed(texts)`; `indexFile(ws, seat)` → `journal/<seat>.vec.jsonl`; `updateIndex` embeds unindexed entries and rebuilds a missing index. A corrupted model file is detected by its sha256; nothing throws when the model is absent. Tested in `test/embed.test.ts`. Plan Task 8 (Stage 2, branch feat/v0.7.0-s2-recall). Blocked on the Task 7 owner approval.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Index rebuilds after deletion; absent model degrades to null; corrupted model detected
<!-- AC:END -->
