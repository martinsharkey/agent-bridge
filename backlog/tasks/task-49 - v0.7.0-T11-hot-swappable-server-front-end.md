---
id: TASK-49
title: 'v0.7.0 T11: hot-swappable server — the front end'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-43
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 11
priority: high
ordinal: 49000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`server/src/front.ts` (built to `server/build/front.js`) plus `server/src/core-manager.ts`: a fixed MCP front end proxies to a swappable core via the SDK's `StdioServerTransport`/`StdioClientTransport` (no hand-written JSON-RPC framing; vendored SDK docs cited). New requests go to the newest core; in-flight requests finish on the core that received them; after `drainMs` (default 300,000) the old core's remaining calls get an MCP retry error; changed tool lists emit `notifications/tools/list_changed`. Tested in `test/front.test.ts` (long wait across a swap, exactly-once delivery, failed core spawn). Plan Task 11 (Stage 3, branch feat/v0.7.0-s3-front).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A swap keeps the agent-side transport open, delivers 100 in-flight messages exactly once, and reports failed spawns
<!-- AC:END -->
