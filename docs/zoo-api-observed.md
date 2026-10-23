> Evidence tier: B (observed behaviour — Zoo publishes no API documentation for these details)
> Observed: 2026-10-23 by Claude (Bob Briefcase session)
> Subject: Zoo Code 3.91.100662 (zoocodeorganization.zoo-code), VS Code Insiders 1.144.0-insider
> Artefact: /Users/martinsharkey/.vscode-insiders/extensions/zoocodeorganization.zoo-code-3.91.100662/dist/extension.js
> Artefact SHA-256: 0029a7098f8f793b222f475538298649bef83529e8a8735f2a31b95781e083fd
> Upstream reference (not vendored): github.com/Zoo-Code-Org/Zoo-Code src/extension/api.ts, packages/types/src/events.ts

# Zoo Code — observed extension API and configuration locations

## O1 — activate() returns the public API object
`activate()` ends with `return new Zft(zc,h,p,f,u)`; `Zft` extends Node's `EventEmitter`. Another extension can obtain it with `vscode.extensions.getExtension("zoocodeorganization.zoo-code").exports` (VS Code: `Extension<T>.exports`, corpora/vendor/vscode/vscode-api.d.ts.md). This object is per window (per extension host).

## O2 — startNewTask
`async startNewTask({configuration, text, images, newTab})` focuses the sidebar, **evicts the current task** (`evictCurrentTask()`), creates a task and **returns its taskId**. `newTab: true` closes all editors — never use. `configuration` is persisted into the user's settings — always pass `{}`.

## O3 — Events
The API re-emits task events registered per provider, including `taskCreated`, `message` (payload `{taskId, message}`), `taskCompleted`, `taskAborted` (same names the IPC server forwards as TaskEvent). A task's turn ends with `message.type === "ask" && message.ask === "completion_result"`; the text is in the preceding `say === "completion_result"` message; `ask === "followup"` is a question for the user. `taskCompleted` fires only after the user accepts the result.

## O4 — IPC socket is process-wide
`let f=process.env.ROO_CODE_IPC_SOCKET_PATH` is the only source of the IPC path; all windows of one VS Code process share it, and the last window to bind wins.

## O5 — Project configuration locations
- Project MCP servers: `<workspace>/.roo/mcp.json` (`getProjectMcpPath`), watched for changes; per-server `timeout` 1–3600 s (default 60), `alwaysAllow`.
- Project modes: `<workspace>/.roomodes`.
- Project slash commands: `<workspace>/.roo/commands/*.md`.
- URI handler supports only auth callbacks (`/openrouter`, `/requesty`, `/auth-callback`, `/auth/clerk/callback`) — cannot start tasks.
