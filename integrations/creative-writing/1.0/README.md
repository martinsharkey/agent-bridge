# Writing-workspace bundle

A `kind: "workspace"` bundle for a writing workspace with one lead seat (prose,
canon, style) and one worker seat (mechanical work only: renames inside file
contents, builds, sweeps). Opt-in per workspace: it installs only when the
workspace's `.workspace-profile.json` lists it under `bundles`.

## What it ships

| Item | Where | Notes |
|---|---|---|
| Workspace notes | `.agent-bridge/bundles/creative-writing.md` | a short reminder of the seat split and the source-checking rule; edit or delete freely |
| Starter policy keys (stage 1, part 2) | `policyKeys` merge into `.agent-bridge/policy.json` | `workers.git` `commit-only`; `workers.shell` `plain-only`; read-only `allow` list plus a destructive/outward `deny` list; `approvals.ownerOnly` empty. Per-key merge: `lead`, `handles`, `workspace` and every other key stay the workspace's own |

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
