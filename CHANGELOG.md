# Changelog

## 0.5.2 (2026-10-24)
- A VS Code reload during a bridge request no longer orphans it: the in-flight request is persisted to `<workspace>/.agent-bridge/inflight-zoo.json`, restored on activation, and replied to when Zoo's task completes — or, if Zoo finished while the bridge was down, detected from Zoo's task history and replied to then (fallback text when the result cannot be read). Zoo API members relied on: `isTaskInHistory`, `getTaskHistoryItem` (docs/zoo-api-observed.md O6–O9).

## 0.5.1
- Maintenance release (see git history).

## 0.5.0
- Maintenance release (see git history).

## 0.4.0
- Maintenance release (see git history).

## 0.3.1
- Maintenance release (see git history).

## 0.3.0
- Maintenance release (see git history).

## 0.2.0
- Initial workspace-scoped mailbox, MCP server, CLI and VS Code doorbell extension.
