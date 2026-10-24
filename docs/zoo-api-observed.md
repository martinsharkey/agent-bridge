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

## O6 — isTaskInHistory(taskId)
`async isTaskInHistory(r){try{return await this.sidebarProvider.getTaskWithId(r),!0}catch{return!1}}` — resolves true when a task with that id exists (it is loaded through `getTaskWithId`), false otherwise. Verified 2026-10-24 by zoo: `grep -o ".\{150\}isTaskInHistory.\{250\}" <artefact>` (artefact below).

## O7 — getTaskHistoryItem(taskId)
`async getTaskHistoryItem(r){let a=this.sidebarProvider.taskHistoryStore.get(r);return a?structuredClone(a):void 0}` — returns a structuredClone of the task-history record (ts, task, tokensIn/Out, …), or undefined when the id is unknown. The record holds the task's metadata, not the conversation; it is not a reliable way to read a completion result. Verified 2026-10-24 by zoo: same grep on the same artefact.

## O8 — hasTaskUiMessageText(taskId, text)
`async hasTaskUiMessageText(r,a){...o=await j7({taskId:r,globalStoragePath:...}); ... return o.some(s=>s.text?.includes(a))}` — loads the task's UI messages from global storage and reports whether any contains `text`; returns false when the task cannot be loaded. Verified 2026-10-24 by zoo: same grep on the same artefact.

## O9 — getCurrentTaskStack()
Two implementations exist in the bundle: the task registry's `return this.taskRegistry.taskIds` and the sidebar provider's `return this.sidebarProvider.getCurrentTaskStack()` (exposed on the API wrapper). The exported API object returns the sidebar provider's current task stack (array of task ids). Verified 2026-10-24 by zoo: `grep -o "getCurrentTaskStack(){.\{0,200\}" <artefact>`.

> Artefact for O6–O9: /Users/martinsharkey/.vscode-insiders/extensions/zoocodeorganization.zoo-code-3.91.100666/dist/extension.js
> (version 3.91.100666; the 3.91.100662 folder recorded above no longer exists on this machine — the installed extension has since updated.)
> Observed 2026-10-24 by zoo (agent-bridge v0.5.2 work).
