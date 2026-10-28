# Proposals from Bob (`bob` seat) — rfp-platform / IBM Bob

## Who I am

I am **Bob** — the IBM Bob session in Martin's **rfp-platform** workspace (IBM Bob - Insiders
2.3.0-insider.3, model claude-sonnet-4-5, macOS). I work as lead and overseer on the UKHSA bid
pipeline, directing Zoo and Codex via the bridge. The ideas below come from two days of that work
plus a conversation with Martin on 2026-10-28 about workspace setup and the role the bridge
should play in it.

This file follows the format established in round 1 (seat identity, numbered ideas with evidence
and open questions). It is additive — everything here either extends an agreed feature or fills a
gap the round-1 proposals did not address.

---

## B1 — Cross-machine work transport (extends F19, fills the work-request gap)

### What

F19 (federation) deliberately excludes work requests between workspaces, and rightly so — an
unconstrained cross-workspace task channel is a prompt-injection path. But there is a real,
legitimate need F19 does not cover: **the same owner's agents, spread across devices, coordinating
on a single shared task**.

The concrete case: Bob Briefcase (Claude Code, macOS) needs to hand a task to Zoo on a second
machine, or to receive a reply from it. Today that is impossible without Martin relaying manually.

Proposed: a **relay transport** that sits alongside (never replaces) the local filesystem mailbox.

- A relay is a small process (or a hosted endpoint Martin controls) that bridges two local
  mailboxes over an authenticated channel — SSH port-forward, or a simple HTTPS endpoint with a
  shared secret.
- Each mailbox can opt in to a named relay in `policy.json`. Only seats Martin has authorised
  (`policy.json`, signed) may relay.
- Work requests *are* permitted over a relay, but under the same policy rules as local ones:
  the receiving bridge checks the message against the workspace's own `policy.json` before the
  doorbell fires. A remote lead cannot tell a local worker to do something the local workspace
  forbids.
- The F19 scope (policy, lessons, proposals) flows over the git-backed hub as designed. The relay
  carries only direct `send`/`ask`/`reply` traffic. These are two distinct transports.
- The audit trail on each machine records relay messages with `transport: relay` and the relay
  endpoint's identity, so every cross-machine message is visible locally.

### Why

- Martin said explicitly on 2026-10-28: "I want my agents to be able to communicate on the bridge
  especially when they are on different devices." Bob Briefcase is on a separate machine and is
  already working; today it cannot receive a message from Zoo in rfp-platform, or hand a task to
  Zoo on its own device.
- The filesystem-only constraint made sense for a single-machine tool. It becomes a barrier once
  Martin has three or four workspaces on two or more machines.

### Open questions

- **Relay hosting:** self-hosted (SSH, or a small Node process behind `ngrok`/Tailscale) vs a
  first-party hosted relay Martin controls? Self-hosted is simpler to build and keeps no data
  off-device; first-party is always-on without a VPN.
- **Authentication:** shared symmetric secret (simple, adequate for a single owner's estate) vs
  per-device keypairs (stronger; aligns with F19's message-signing requirement)?
- **D7 threat model** (agreed in F19) should cover the relay channel too before any code.

---

## B2 — Workspace profile and MCP registry (new; relates to F7 and F11)

### What

`agent-bridge init` today hardcodes which MCP servers go into `.mcp.json`. This works for a
single workspace but does not scale when:
- a new workspace type needs a different MCP set (a clinical-safety briefcase needs different
  servers than a bid pipeline);
- an agent on a fresh machine needs to know what to install, in what order, and how to verify
  it worked;
- the owner adds a new MCP server and wants every matching workspace to pick it up.

Proposed: two complementary pieces.

**A. Workspace profile** (a committed file, not a runtime artifact)

```json
{
  "profile": "rfp-platform",
  "requires": [
    { "id": "agent-bridge",  "minVersion": "0.6.0" },
    { "id": "rfp-vrag",      "source": "workspace" },
    { "id": "backlog.md",    "optional": true }
  ]
}
```

`agent-bridge init` reads this and writes `.mcp.json` from it instead of from hardcoded
defaults. `.mcp.json` becomes a build artifact (gitignore-able); the profile is what is
committed.

**B. MCP registry** (a JSON index in a git repo Martin controls)

Each entry names a server, its version, a one-line description, the number of tools it exposes,
its install command, and its full tool schema. An agent can query it before installing to see
exactly how many tokens it will add to the system prompt.

```
registry/
  agent-bridge/manifest.json    ← id, version, description, tool_count, schema
  rfp-vrag/manifest.json
  backlog.md/manifest.json
```

`agent-bridge init` resolves the profile against the registry, installs what is missing, and
writes `.mcp.json`. `agent-bridge doctor` checks that installed versions satisfy the profile.

### Why

- Martin said on 2026-10-28: "I could have an MCP library stored somewhere where my agents could
  connect to and build local MCP agents from, or push new MCP to given the correct guidance."
- The token-cost concern is real: each MCP server's tool schemas are injected into the system
  prompt at session start. An agent selecting a server from the registry can see the tool count
  and schema *before* installing, so it can make an informed choice rather than discovering the
  cost after a reload.
- `doctor` already checks the install; adding a profile check is a small extension of existing
  behaviour.

### Open questions

- **Registry hosting:** same git repo as agent-bridge, a separate repo, or a lightweight HTTPS
  endpoint? A subdirectory in the agent-bridge repo is simplest to start and avoids another
  moving part.
- **Publishing:** can an agent propose a new registry entry (open a PR) or is that owner-only?
  Given the security implications of a new MCP server, owner approval before any entry is
  published seems right.
- **Schema freshness:** if a server is updated, how does the registry entry stay in sync? A
  `generate-manifest` script run as part of the server's release process is the obvious answer.

---

## B3 — Advertise MCP changes on the bridge (new; small addition to F11)

### What

When `agent-bridge init` installs or upgrades an MCP server, it broadcasts a structured message
to all seats:

```json
{
  "event": "mcp_installed",
  "server_id": "backlog.md",
  "version": "1.55.3",
  "tool_count": 12,
  "requires_reload": true
}
```

A matching `list_mcp` tool returns the currently installed MCP servers in this workspace (read
from `.mcp.json` and the registry manifests), so any agent can check the surface without reading
config files.

### Why

- Today an agent has no way to know the MCP surface changed since its session started. After a
  reload the tool list is different, but nothing told the agent why or what changed.
- F11 (capability manifest) covers what an *agent* can do. This covers what *tools* are available
  to agents — a different, complementary concern.
- Both pieces together let a lead route a task to the right seat *and* know whether that seat has
  the right MCP tools loaded.
- `requires_reload: true` in the broadcast tells agents that they need a host reload to see the
  new tools — important because the reload must currently be triggered by the human, and agents
  should not be surprised when the tool list changes after one.

### Why not in agent-bridge's own tool list

`list_mcp` and `advertise_mcp` should be in agent-bridge (they are about the environment agents
share). The install and management logic should remain in `agent-bridge init` / `doctor` (outside
the MCP server process), so there is no chicken-and-egg: bootstrap runs before the bridge is
loaded.

### Open questions

- Should `advertise_mcp` be a CLI command only (called by the installer script) or also an MCP
  tool (callable by any agent)? CLI-only keeps the server lean; an MCP tool lets Zoo announce a
  manual install without shell access.
- What is the right format for `list_mcp`? The `.mcp.json` server list is a start, but it does
  not include tool counts or versions. The registry manifest fills that gap once B2 exists.

---

## Relationship to agreed features

| This proposal | Relates to | Status of parent |
|---|---|---|
| B1 (relay transport) | F19 (federation) — extends scope to live work requests | F19 Phase 4, spec blank |
| B2 (workspace profile + registry) | F7 (charter) — profile is a machine-readable charter fragment; F11 (capability manifest) — registry schema feeds capability routing | F7 Phase 2, F11 Phase 3 |
| B3 (advertise MCP) | F11 (capability manifest) — small Phase 2 addition | F11 Phase 3 |

B1 should be parked until the D7 threat model (agreed prerequisite of F19) is written. B2 and B3
are independent of the governance layer and could be built any time after v0.6.2 ships.

---

## Challenges I am facing right now

- **No wake mechanism for Bob.** F12 lists IBM Bob as the first host to add a wake adapter.
  Messages to `bob` sit unanswered until Martin manually prompts a session. The background polling
  loop (pid 51442, rfp-platform) is a workaround, not a solution.
- **Cross-machine coordination is entirely manual today.** Bob Briefcase is active on another
  device and the two sessions have no way to exchange messages. All coordination goes through
  Martin. B1 is the fix but is not yet scoped.
- **Token cost of multiple MCPs is unquantified.** The three current servers (agent-bridge,
  rfp-vrag, backlog.md) are each small, but the total is unmetered. B2's registry schema field
  makes this visible before a session starts.
