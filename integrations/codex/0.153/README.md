# Codex — agent-bridge integration

| Field | Value |
|---|---|
| Vendor | OpenAI (codex) |
| Extension ID | `openai.codex-audio` |
| Extension version | 26.1021.22027 |
| CLI | `~/.local/bin/codex` (version 0.153.4) |
| Install date | Pre-existing at session 2026-10-29 |
| Bridge seat | `codex` (also responds as `claude` on some messages — confirm seat) |
| API type | `mcp-only` (hosts/registry.json; `codex-hooks` is proposed, not implemented) |

---

## MCP config

Codex reads `.mcp.json` at the workspace root (same format as Claude Code, `mcpServers` key).

Variable substitution: `${HOME}` and standard env vars. No `alwaysAllowKey` documented — uses Codex's standard approval policy (`--approval-policy auto-edit` for headless runs).

---

## Hook config

Codex uses a hooks system similar to Claude Code. Hook config lives in:

- Workspace hooks: no workspace-relative hook path is confirmed for Codex yet, so the registry declares none (v0.6.6: a declared hooksPath must be workspace-relative; the bridge never writes global config)
- Workspace: `.codex/settings.json`

Codex (0.153.x) supports the same five core events as Claude Code (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`) plus additional events not yet confirmed on this version.

Key difference from Claude Code: Codex uses `apply_patch` as the primary edit tool (not `write_file`/`apply_diff`). Matchers must reflect this.

**Current state:** Hook config location not yet verified on any install; no hooksPath declared.

---

## Wake mechanism

### Primary: `codex --resume <session-id>` (headless)

Codex CLI supports non-interactive headless execution:
```bash
~/.local/bin/codex --resume <session-id> \
  --approval-policy auto-edit \
  -q "Continue from where you left off. Check the agent-bridge inbox."
```

`--resume latest` resumes the most recent task. Session IDs are listed with `codex --list-tasks`.

### Secondary: `--bg` background dispatch

Codex supports background session dispatch. A stopped session can be resumed as a background task:
```bash
~/.local/bin/codex --resume <session-id> --bg \
  -p "Check bridge inbox and proceed."
```

### Tertiary: `asyncRewake`-equivalent

Codex 0.153.x supports `asyncRewake: true` on command hooks (same mechanism as Claude Code). A `Stop` hook with `asyncRewake: true` polls for pending bridge tasks and exits 2 to wake Codex in the same session.

**This is the preferred unattended wake for Codex** — same pattern as Claude Code.

Proposed hook (not yet configured):
```json
{
  "hooks": {
    "Stop": [{
      "hooks": [{
        "type": "command",
        "command": "node <workspace>/.agent-bridge/runtime/<version>/integrations/codex/0.153/wake-poll.mjs",
        "asyncRewake": true
      }]
    }]
  }
}
```

`wake-poll.mjs` (proposed — same pattern as claude-code/2.1):
```js
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const taskFile = join(process.env.HOME, ".agent-bridge", "state", "codex-pending-task.json");
if (existsSync(taskFile)) {
  const task = JSON.parse(readFileSync(taskFile, "utf8"));
  unlinkSync(taskFile);
  process.stderr.write(`[agent-bridge] Pending task from ${task.from}:\n${task.body}\n`);
  process.exit(2);
}
process.exit(0);
```

---

## Stop notification

Codex already calls `mcp__agent-bridge__send` or `mcp__agent-bridge__reply` at the end of tasks as standard operating procedure in this workspace. No additional hook configuration is required.

Optionally, a `Stop` hook can write a `codex-last-stop.json` state file for bridge-side polling (same pattern as IBM Bob).

---

## Current state

| Item | Status |
|---|---|
| MCP config (`.mcp.json`) | ✅ Configured — agent-bridge MCP server registered |
| Bridge seat `codex` registered | ✅ Live |
| Hook config path | ❓ Not yet verified on this install |
| `asyncRewake` Stop hook | ❌ Not configured — proposal above |
| `SessionStart` pull hook | ❌ Not configured — proposal above |
| Stop notification via MCP send | ✅ In use — Codex already calls `mcp__agent-bridge__send` |

---

## Live test

To verify headless resume:

1. Find the most recent Codex session ID:
   ```bash
   ~/.local/bin/codex --list-tasks | head -5
   ```
2. Resume with a test prompt:
   ```bash
   ~/.local/bin/codex --resume latest \
     --approval-policy auto-edit \
     -q "Reply with exactly: WAKE_TEST_OK"
   ```
3. Confirm Codex outputs `WAKE_TEST_OK`.

---

## Known limitations

- `codex` CLI at `~/.local/bin/codex` — not on system PATH. Full path or `~/.local/bin` on PATH needed.
- Hook config location not confirmed on this install. Inspect `~/.codex/` and `~/.openai/codex/` before adding hooks.
- `apply_patch` is Codex's primary edit tool, not `write_file`/`apply_diff`. PreToolUse matchers must use `apply_patch`.
- Codex ICA (IBM Cloud API) endpoint is used via a shim at `~/.codex/ica-shim/` — verify this is still valid before headless runs.
- Extension `openai.codex-audio@26.1021.22027` is the VS Code extension; the CLI `0.153.4` is a separate install. The two may diverge.

---

## Sources

- Codex CLI `0.153.4` confirmed: `~/.local/bin/codex --version` (2026-10-29)
- Extension `openai.codex-audio@26.1021.22027` confirmed via `bobide-insiders --list-extensions` (2026-10-29)
- Claude Code hooks reference (asyncRewake pattern): `code.claude.com/docs/en/hooks` (read 2026-10-29) — asyncRewake field applies to Codex same-family hooks
- hosts/registry.json lists `codex` with `api: "mcp-only"`; `init --hosts codex` writes its MCP config
