# Codex — agent-bridge integration

| Field | Value |
|---|---|
| Vendor | OpenAI Codex |
| Extension ID | <code>openai.codex-audio</code> |
| API | <code>mcp-only</code> |
| CLI observed | <code>~/.local/bin/codex</code>, version 0.153.4 on 2026-11-03 |
| Bridge seat | <code>codex</code> |

## MCP registration

Codex CLI manages MCP servers in its user-level configuration. The bridge does
not write a Claude-style workspace <code>.mcp.json</code> for Codex.

Run <code>agent-bridge init /path/to/workspace --hosts codex</code>. Init calls
the configured Codex CLI's supported <code>mcp get</code>, <code>mcp remove</code>,
and <code>mcp add</code> commands, registers an absolute path into that
workspace's runtime, and sets <code>AGENT_BRIDGE_NAME=codex</code> for a stable
bridge seat regardless of the client's handshake name. Doctor checks the same
native registration; doctor <code>--fix</code> can refresh it.

Codex's entry is global per user, not per workspace. A single registration named
<code>agent-bridge</code> can therefore target only one workspace at a time.
Init and self-heal refuse to replace an entry that is not already owned by the
workspace being configured. If several workspaces need Codex, they need distinct
server names and explicit host configuration; the default shared name cannot
be silently redirected.

The bridge registers only its own MCP server. It does not add workspace tool
servers to Codex's user-wide configuration.

## Wake and availability

Codex is MCP-only: while Codex is running with the registered server, it can use
the bridge to send and receive messages. The bridge has no verified mechanism
to wake an idle or closed Codex session. The earlier proposal that Codex
supports a Claude-style asynchronous Stop hook was not supported by a verified
Codex hook configuration or end-to-end test and has been withdrawn. No hook is
installed or claimed here.

To resume work, start or resume Codex through its own interface, then ask it to
check the bridge inbox. A successful MCP registration is not proof of automatic
wake delivery.

## Evidence and limits

- On 2026-11-03, Codex CLI 0.153.4 at <code>~/.local/bin/codex</code> reported
  its MCP server via <code>codex mcp get &lt;name&gt; --json</code>, including a
  stdio command, argument list, enabled state, and environment. Its CLI help
  documents the <code>--env</code> option used for the stable bridge seat.
- The integration code uses the Codex CLI rather than editing its TOML file.
- This verifies native registration behavior for the observed CLI version. It
  does not establish compatibility with every future Codex CLI release.
- No supported wake hook, hook configuration path, or idle wake test is
  currently documented.
