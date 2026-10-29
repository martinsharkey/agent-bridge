---
id: TASK-48
title: 'v0.7.0 T10: meaning search for innovox-evidence (#5)'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-47
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 10
  - gh issue 5 (agenticsquadtemplate)
priority: medium
ordinal: 48000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
In agenticsquadtemplate (separate repo): add hybrid meaning search to `.bob/mcp-servers/innovox-evidence/src/` with the same model and fusion as Task 9; BM25 stays the default when the model is absent; golden paraphrase queries for two vendored sources, seen failing first; the catalogue gap entry for meaning search is closed. Plan Task 10 (Stage 2). Lead commits in agenticsquadtemplate and closes #5.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Golden paraphrase queries pass and the catalogue gap entry is closed; #5 closed with evidence
<!-- AC:END -->
