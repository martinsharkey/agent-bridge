---
id: TASK-34
title: 'B2: workspace profile and MCP registry'
status: Backlog
assignee: []
created_date: '2026-10-29T19:11:00Z'
labels:
  - adlc-plan
milestone: m-2
dependencies: []
references:
  - >-
    dev/agent-bridge/docs/proposals/2026-10-28-bob-cross-machine-mcp-registry.md
    B2
priority: medium
ordinal: 34000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A committed workspace profile (requires list with ids, minVersions, sources) replaces hardcoded .mcp.json defaults, plus a JSON MCP registry (manifest per server: id, version, description, tool_count, schema) in a git repo; init resolves the profile against the registry, installs what is missing and writes .mcp.json; doctor checks installed versions satisfy the profile. Can be built any time after v0.6.4 ships.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 init writes .mcp.json from a committed profile; agents can query tool counts before installing; doctor validates profile satisfaction
<!-- AC:END -->
