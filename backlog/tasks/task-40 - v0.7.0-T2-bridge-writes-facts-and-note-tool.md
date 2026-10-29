---
id: TASK-40
title: 'v0.7.0 T2: bridge writes journal facts; the note tool'
status: Test
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-39
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 2
  - commit 1a7ea3d (stage 1, as given by the lead; not verified with git)
priority: high
ordinal: 40000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Committed, release gate pending. `sendMessage`/`replyTo`/`cancelRequest` append goal/done/abandoned journal entries; new MCP tool `note` ({kind: decision|promise|step|blocked, text, task?, refs?}) writes `source:"agent"`, defaulting to the seat's most recent open goal; server version read from `server/package.json` instead of a literal; `note`/`resume`/`recall` added to the shared hosts tool list. Tested in `test/journal-writers.test.ts`. Plan Task 2 (Stage 1).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Test suite green under Node 24 and Node 20.12 (release gate pending)
<!-- AC:END -->
