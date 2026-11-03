# Agent-Bridge IDE Integration Library

This directory holds the integration bundles that ship with the agent-bridge
extension: per-vendor READMEs (how each agent is onboarded) and, for hosts
with a bundle, the `install.json` manifest the extension installs into a
workspace (modes, rules, skills, MCP timeout).

**Opt-in per workspace (v0.6.6, the owner's decision of 2026-10-30).** A bundle
installs into a workspace only when that workspace's `.workspace-profile.json`
lists it (`bundles: ["ibm-bob"]`, or `workspace_tools: ["backlog.md"]` for the
board bundle). A file, mode or config key the owner deletes stays deleted —
never reinstalled — and `agent-bridge doctor` reports it as WARN. Nothing is
read or written outside the workspace (one copy per workspace): hooks and
settings always live in the workspace's own config files, never in global
(`~/.…`) locations.

---

## Structure

```
integrations/
└── <vendor>/          ← vendor slug matches the VS Code publisher ID prefix
    └── <version>/     ← major.minor of the installed extension at time of documentation
        └── README.md  ← integration spec for that version
```

When an extension is upgraded, create a new `<version>/` subfolder alongside the old one rather than editing it. Old version docs are retained as historical record.

---

## Installed integrations

| Vendor | Version | Extension ID | API type | Wake mechanism | Documented |
|---|---|---|---|---|---|
| [zoo-code](zoo-code/3.83/README.md) | 3.83.100486 | `zoocodeorganization.zoo-code` | `roo-family` | IPC Unix socket — `StartNewTask` JSON | ✅ |
| [claude-code](claude-code/2.1/README.md) | 2.1.310 | `anthropic.claude-code` | `claude-code-hooks` | `asyncRewake: true` Stop hook | ✅ |
| [ibm-bob](ibm-bob/2.3/README.md) | 2.3.0-insider.3 | `ibm.bob-code` | `bob-ide-hooks` | `bobide-insiders chat --reuse-window` | ✅ |
| [codex](codex/0.153/README.md) | CLI 0.153.4 / ext 26.1021 | `openai.codex-audio` | `mcp-only` | No idle wake mechanism verified; start/resume Codex manually | ✅ |

---

## MCP tool: `lookup_integration`

The agent-bridge MCP server exposes a `lookup_integration` tool so agents can inspect the documented integration and its verified availability mechanisms:

```
Tool:   lookup_integration
Input:  { "vendor": "zoo-code" | "claude-code" | "ibm-bob" | "codex",
          "version": "3.83" }   ← optional; omit for latest documented
Output: full text of integrations/<vendor>/<version>/README.md
```

See `registry/agent-bridge/` for the server implementation (not yet built — see §Adding a new integration).

---

## Adding a new integration

1. Create `integrations/<vendor>/<major.minor>/README.md` following the schema in §README schema below.
2. Add a row to the table above.
3. PR the change — no integration is considered live until reviewed.

When a new version of an existing integration is installed:
1. Copy the previous version folder to the new `<major.minor>/` folder.
2. Update fields that changed (version string, hook paths, wake command, known limitations).
3. Add a **Change from previous version** section at the top of the new README.

### README schema

Every integration README must include:

| Section | Content |
|---|---|
| Identity | Vendor, extension ID, exact version, install date, bridge seat name |
| MCP config | Exact file path for `.mcp.json` or equivalent; variable substitution syntax |
| Hook config | Exact file path for `settings.json`; global vs workspace scope |
| Wake mechanism | The exact command or API call; how it routes to the running instance; constraints |
| Stop notification | How the agent signals the bridge when it finishes a task |
| Current state | What is configured today vs. what is proposed |
| Live test | Step-by-step to verify wake works on this machine |
| Known limitations | Version constraints, approval-policy gates, PATH issues, etc. |
| Sources | URLs / docs read; date read |
