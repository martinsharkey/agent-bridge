# Backlog.md — agent-bridge board bundle

Board model as an agent-bridge product capability (decision-1, design `docs/reviews/2026-10-30-BOARD-MODEL-DESIGN.md` section 13, task DEL-21). It installs the standard board model into any workspace, so every user of the common model gets the same board.

## What it ships

| Item | Where | Notes |
|---|---|---|
| Config template | `configKeys` merge into `backlog/config.yml` | five statuses; labels including `adlc-*`, `blocked`, `needs-approval`, `resolution-*`; types including `epic`; Definition of Done; safe defaults (`auto_open_browser: false`, `remote_operations: false`) |
| Board guide | `backlog/docs/guides/board/doc-1 - How-this-board-works.md` | a Backlog.md Document, visible in the sidebar (D10) |
| ADR template | `backlog/docs/guides/board/doc-2 - ADR-template.md` | the decisions-register model as a Document (decision-2/3/4) |

## What it never ships

Tasks, milestones, decisions and drafts: the workspace's own `backlog/` content. The bundle never rewrites a team's history, and never lists `backlog/tasks/`, `backlog/decisions/`, `backlog/milestones/` or `backlog/drafts/` as managed files.

## How it installs

`extension/integrations.js installBundle` handles it:

- **configKeys merge, not a whole-file copy.** The bundle owns only the listed keys. Per-workspace keys (`project_name`, `task_prefix`, `default_port`, `date_format`, …) are never touched, so an owner's project-name edit never freezes updates (design section 13, gap 1).
- **Owner edits win.** A shipped key the owner changed is left alone and reported `owner-edited`.
- **Tighten applies, loosen holds.** An update that removes a status, label or Definition-of-Done item is `held-for-owner` with a notification; a tightening update (added items) applies by itself (design section 13, gap 2; Bob Briefcase PR #70 Amendment 1).
- **Workspace only.** Every path the bundle writes is inside the workspace (design section 13, gap 3; one copy per workspace, ruling #53).
- **Repair.** A removed document or config is reinstalled and reported.

## Versioning

The folder is the pinned Backlog.md version (`1.55`). A Backlog.md upgrade is a new folder, never an edit. Qualifying an upgrade means re-reading the vendored docs, re-running the pilot tests and re-checking every observed behaviour (design section 13).

## In-IDE auto-open

`extension/board-auto-open.js` (design section 7): on first install and whenever the workspace starts with the backlog MCP server configured, the extension starts `backlog browser --no-open` with the workspace's pinned CLI if nothing listens on the configured port, then opens the board once per window through `simpleBrowser.show`. Workspace settings `agentBridge.board.autoOpen` and `agentBridge.board.autoStart` (both default on) switch each part off. See the bundle README in the extension repo.
