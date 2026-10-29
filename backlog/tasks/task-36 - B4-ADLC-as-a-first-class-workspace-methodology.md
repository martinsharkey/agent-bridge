---
id: TASK-36
title: 'B4: ADLC as a first-class workspace methodology'
status: Backlog
assignee: []
created_date: '2026-10-29T19:12:00Z'
labels:
  - adlc-plan
milestone: m-3
dependencies: []
references:
  - >-
    dev/agent-bridge/docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md
    B4
priority: low
ordinal: 36000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A structured adlc: block in the workspace charter (F7) checked by the linter (F9) at task boundaries: plan requires task_spec, acceptance_tests, branch; build enforces evidence_order and native_first; test requires seen-failing-then-passing records and independent review; deploy one_writer_per_file; operate record_rulings; monitor catalogue_agents. Depends on B2 and F7/F9 Phase 2. Note: the full IBM ADLC guide is behind a registration form; mappings are marked UNVERIFIED until it is retrieved and registered.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 The linter refuses a brief missing required plan fields, flags RECALL_UNVERIFIED claims, and blocks a done report with no seen-failing test record
<!-- AC:END -->
