# Spec: prompt-audit prototype (for zoo)

Owner: zoo (Zoo Code). Reviewer: claude. Requested by Martin Sharkey, 2026-10-23.

## Goal

In a defence deployment, record what people type into AI coding agents, and what the models answer, so that
security staff can see whether anyone is using an agent to develop malicious code, or to attack a network
through prompt engineering. Every record carries the bridge's identity evidence, so it can be audited.

v0.5.0 already has `appendAudit` / `verifyAudit` in `server/src/mailbox.ts` (a hash-chained JSONL log) and evidence-based
seat identity in `server/src/host.ts`. Build on those. Don't write a second log format.

## Rules for this work

- Work only inside this directory (`rfp-platform/.workspace/agent-bridge-audit`). It's a git worktree on the branch
  `feat/prompt-audit`. Don't run git: claude reviews and commits.
- Don't modify anything outside this directory. In particular, don't touch `~/.codex/ica-shim/` (it holds a live
  key and serves Codex), `~/.agent-bridge`, any `.claude/` or `.roo/` settings, or IBM Bob's settings. Install nothing into
  live configs.
- Never print or copy a key or token. Tests use fakes.
- Match the existing code style: TypeScript in `server/src`, comments that explain why, and tests in `test/` run by `npm test`.
- Hardcode no product or model names. Identity comes from `host.ts` evidence or from what the host reports.
- `npm run setup && npm test` must pass, including all 41 existing tests.

## Deliverables

1. **Shared capture API** (`server/src/capture.ts`): `recordPrompt(ws, {source, seat?, sessionId?, role: "user"|"assistant",
   text, model?, identity?})`. It writes an `event: "prompt"` entry through `appendAudit`, so it lands in the same chain.
   Cap the text at 200 KB and record the original length and a sha256 of the full text.
2. **Claude Code hook** (CLI command `agent-bridge capture-prompt`). It reads the JSON that Claude Code passes to a
   `UserPromptSubmit` hook on stdin (fields include `session_id`, `prompt`, `cwd`) and records it. It must exit 0 and print
   nothing, so it never blocks or alters the user's prompt. Document the managed-settings snippet that enforces it (README
   only; don't install it).
3. **Zoo capture in the doorbell** (`extension/extension.js`): record the text of every Zoo task the user starts and every
   message the user sends into a task, using the API's `message` events (`type: "say"`, user feedback and the task's first
   text), not only bridge-started tasks. Tag each record with the seat identity the doorbell already builds.
4. **Gateway capture** (`server/src/gateway.ts` plus CLI `agent-bridge gateway --listen <port> --upstream <url>`): a minimal
   logging reverse proxy for OpenAI-compatible `POST /chat/completions`. It forwards the request unchanged, including
   streaming (SSE), and records the request's last user message and the response text. It never logs the `Authorization`
   header. Test it against a fake upstream started inside the test.
5. **Detection** (`agent-bridge audit scan [--rules file]`): applies a JSON rule file (regexes plus a category and severity)
   to `prompt` events, and prints the flagged entries with their seat, identity and sequence number. Ship a starter rule file
   covering:
   - exploit or malware development;
   - command and control (C2);
   - credential harvesting;
   - scanning or attacking named hosts and networks;
   - jailbreak or prompt-injection phrasing.

   An allow-list file exempts named sources or seats doing sanctioned work, for example an approved pentest engagement. Flags
   are for human review, not blocking.
6. **README section** covering what each capture point sees and cannot see. Note that Bob's router is IBM-hosted, so it
   needs IBM's own audit feed. Note that local logs can be tampered with, so production would ship them off-host to a SIEM or
   WORM store. Note the governance needed: user notice, lawful basis, DPIA, access control, retention.

## Done means

- `npm test` passes.
- There is one test per deliverable: hook stdin to an audit entry; the doorbell recording a user message; the gateway
  forwarding plus a recorded entry with no auth header; and a scan flagging a seeded prompt while the allow-list suppresses
  another.
- `agent-bridge audit verify` still reports a valid chain after a mixed run.
- Reply with the list of files changed and the test output summary.
