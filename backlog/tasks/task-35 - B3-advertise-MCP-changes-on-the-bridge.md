---
id: TASK-35
title: 'B3: advertise MCP changes on the bridge'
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
    B3
priority: low
ordinal: 35000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
When init installs or upgrades an MCP server, broadcast a structured mcp_installed event (server_id, version, tool_count, requires_reload) to all seats; a list_mcp tool returns the currently installed MCP servers so any agent can check the surface without reading config files.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Install/upgrade broadcasts the event; list_mcp reports installed servers with versions and tool counts
<!-- AC:END -->
