# Writing workspace bundle

This file marks this workspace as using the writing-workspace bundle. It is
bridge-owned: edit or delete it freely — a deletion is respected and never
reinstalled (the bridge reports it through `agent-bridge doctor`).

What this workspace's seats should keep in mind:

- The lead seat owns prose, canon and style decisions.
- The worker seat does mechanical work only: renames inside file contents,
  builds, and sweeps. Push, merge, tag and history rewrites stay with the lead.
- Sources are checked against the workspace's own stored texts, never against
  model recall.
