# Writing-workspace bundle

A `kind: "workspace"` bundle for a writing workspace with one lead seat (prose,
canon, style) and one worker seat (mechanical work only: renames inside file
contents, builds, sweeps). Opt-in per workspace: it installs only when the
workspace's `.workspace-profile.json` lists it under `bundles`.

## What it ships

| Item | Where | Notes |
|---|---|---|
| Workspace notes | `.agent-bridge/bundles/creative-writing.md` | a short reminder of the seat split and the source-checking rule; edit or delete freely |
| Starter policy keys (stage 1, part 2) | `policyKeys` merge into `.agent-bridge/policy.json` | `workers.git` `commit-only`; `workers.shell` `plain-only`; a read-only `allow` list plus a destructive/outward `deny` list; `approvals.ownerOnly` empty. Per-key merge: `lead`, `handles`, `workspace` and every other key stay the workspace's own |

### The owned policy keys (stage 1, part 2)

The bundle owns exactly five keys, each on its own:

| Key | Shipped value | Loosening (held for the owner) |
|---|---|---|
| `workers.git` | `commit-only` | moving to `full` (`none` is tightening) |
| `workers.shell` | `plain-only` | moving to `any` |
| `workers.commands.allow` | a read-only command list | adding any command |
| `workers.commands.deny` | a destructive/outward command list | removing any command |
| `approvals.ownerOnly` | `[]` | removing an entry |

The two command lists are owned separately, so a `deny` addition applies even
when an `allow` addition in the same update is held. Every other key — `lead`,
`handles`, `workspace`, `owner`, `hosts`, `initHosts`, `interruptibleBy`,
`lease` — is never written: seats come from the handshake and names from
`init`.

Outcomes per key: `installed`, `up-to-date`, `updated`, `owner-edited` (the
owner changed it: left alone), `deleted` (we wrote it, the owner removed it:
stays removed), `held-for-owner` (a loosening: announced once per held value,
through `notify` and one bridge message to the policy lead), `skipped` (no
validator injected, or the merged policy fails `validatePolicy`: nothing is
written).

### System tools (stage 1, part 3)

The registry pins the two tools a manuscript build needs — `pandoc` (floor
3.12, GPL-2.0-or-later, https://github.com/jgm/pandoc) and `python3` (floor
3.9, PSF-2.0, https://www.python.org) — with `install: "system"`: the bridge
never installs, bundles or redistributes either. `doctor` checks them only in
a workspace whose `.workspace-profile.json` lists them under
`workspace_tools`, running `<command> --version` and comparing with the
existing `compareVersions`: OK at or above the floor, WARN below it or when
the tool is missing (with the pin's source URL in the fix).

## What it never ships

Manuscripts, canon, source texts, their catalogue, or any seat name: content
lives in the workspace, and seats come from the handshake. The bundle names no
book, author, path or seat.

## How it installs

`extension/integrations.js installBundle` handles it, driven by
`installWorkspaceTools` for every `profile.bundles` entry whose `install.json`
has `"kind": "workspace"`:

- **Opt-in per workspace.** Not listed in `.workspace-profile.json` → nothing
  is written.
- **Per-key policy merge, not a whole-file copy.** The bundle owns only the
  listed policy keys; `init`'s handles and workspace name are never touched.
- **Owner edits win.** A shipped key the owner changed is left alone and
  reported `owner-edited`; a key the owner deleted stays deleted (`deleted`).
- **Tighten applies, loosen holds.** An update that loosens a rule is
  `held-for-owner` with one notification and one bridge message; a tightening
  update applies by itself.
- **Validated before write.** The merged policy must pass `validatePolicy` or
  nothing is written and the item is `skipped` with the error.
- **Workspace only.** Every path the bundle writes is inside the workspace.

## Versioning

The folder is the bundle's own version (`1.0`). An upgrade is a new folder,
never an edit.
