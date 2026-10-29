---
id: TASK-38
title: 'B6: lead/worker/reviewer pattern - review triggers, checklist, release bundles'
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
    B6
priority: low
ordinal: 38000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Three fixed review triggers (Build-to-Test gate, release bundle declaration, shared infrastructure change); two-layer reviewer checklist (owner non-negotiable rules plus standard developer practice from OWASP CRG and Google EP) producing PASS/FINDING lines; release bundles - no Verify without a named bundle manifest and one test run against the full bundle; the lead produces a release note for the human, not a test report. Depends on B4 and B5; Layer 2 sources must be read and registered before the checklist is finalised.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Reviews fire at the three triggers; checklist output is one PASS/FINDING line per check; no task reaches Verify without a bundle reference
<!-- AC:END -->
