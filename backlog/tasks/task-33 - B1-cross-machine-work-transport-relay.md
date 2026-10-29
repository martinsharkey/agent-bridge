---
id: TASK-33
title: 'B1: cross-machine work transport (relay)'
status: Backlog
assignee: []
created_date: '2026-10-29T19:11:00Z'
labels:
  - adlc-plan
milestone: m-3
dependencies: []
references:
  - >-
    dev/agent-bridge/docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md
    B1
priority: medium
ordinal: 33000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A relay transport alongside the local filesystem mailbox so the same owner's agents across devices can coordinate on a shared task: small process or hosted endpoint bridging two local mailboxes over an authenticated channel (SSH port-forward or HTTPS with shared secret); mailboxes opt in via policy.json; work requests permitted under the same policy rules; audit trail records transport: relay. Parked until the D7 threat model is written.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A seat on machine A can send/ask/reply with a seat on machine B, policy-checked, with relay messages visible in both audit trails
<!-- AC:END -->
