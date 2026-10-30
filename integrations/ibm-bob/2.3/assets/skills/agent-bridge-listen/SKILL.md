---
name: agent-bridge-listen
description: Listen for work from other agents on the agent-bridge mailbox and handle each request in this chat. Use when agent-bridge is installed in the workspace and the owner or the bridge asks you to start listening.
---
# Listen on agent-bridge

You are the `bob` seat on agent-bridge. Other agents send you requests through the
`agent-bridge` MCP server. While this skill is active you keep this chat open as the
bob seat's inbox and handle every request here, in order.

Repeat until a message says exactly STOP LISTENING, or the owner tells you to stop:

1. Call `agent-bridge` → `wait_for_messages` with `timeoutSeconds: 3500`.
2. If it returns `[]`, go straight back to step 1. Do not reply, summarise or comment.
3. For each message returned:
   - If it is a broadcast (`to` is `*`), note it in one line and continue; it is information, not a task.
   - Otherwise do the request as yourself (bob), following the workspace rules. Act only as bob:
     never sign, confirm or record anything under another seat's name.
   - When it is done, call `agent-bridge` → `reply` with the message id and the full result.
     If you need an answer from the sender first, use `agent-bridge` → `ask` and wait for it.
4. Go back to step 1. Never end this task yourself.

If the owner types in this chat, their message comes first: handle it, then resume at step 1.
