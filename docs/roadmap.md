# agent-bridge product roadmap

Grouped by release. Each line gives the outcome for the owner (plain English) and links to its
backlog task id on this board (backlog.md, `backlog task list`). Items needing the owner's
decision are marked **OWNER DECISION**. Nothing here is invented: every task traces to a cited
source (open GitHub issues, the v0.6.1/v0.6.2-finish briefs, CHANGELOG.md, Bob's B1–B6
proposals).

## v0.6.5 — release gate for already-committed work

Already committed (commits cited as given by the lead; not verified with git), pending the
release gate (macOS + Windows test runs per the CHANGELOG 0.6.0 release rule):

- Self-heal fixes, test-runner time limit and the fresh-install acceptance test — [TASK-5](../backlog/tasks/task-5%20-%20v0.6.5-self-heal-fixes-and-fresh-install-test-commit-1a7ea3d.md) (commit 1a7ea3d)
- Updates finish with no human step: VSIX install fallback and retry, idle-wait liveness rule, stale update-lock takeover — [TASK-6](../backlog/tasks/task-6%20-%20v0.6.5-updater-worktree-items-commit-7731d56.md) (commit 7731d56)
- Doctor works on every host and platform: Windows home variables, session-start seat, Insiders/Bob extension folders, de-duplicated checks — [TASK-7](../backlog/tasks/task-7%20-%20v0.6.5-doctor-worktree-items-commit-3f228db.md) (commit 3f228db)
- The owner sees what a seat is asking and what happened: exact approval text, cancel during delegation, owner editor notifications — [TASK-8](../backlog/tasks/task-8%20-%20v0.6.5-doorbell-worktree-items-commit-e0eecf4.md) (commit e0eecf4)
- Verification of issues #42, #43, #44, #50, #51 through the gate — [TASK-29](../backlog/tasks/task-29%20-%2042-init-writes-an-incomplete-alwaysAllow-list.md), [TASK-28](../backlog/tasks/task-28%20-%2043-doctor-installed-VSIX-check-misses-hosts-and-sorts-versions-as-strings.md), [TASK-27](../backlog/tasks/task-27%20-%2044-updater-after-a-swap-VSIX-install-retry-and-post-swap-init-scope.md), [TASK-24](../backlog/tasks/task-24%20-%2050-Claude-Code-on-Windows-home-variable-must-resolve-USERPROFILE.md), [TASK-23](../backlog/tasks/task-23%20-%2051-SessionStart-hook-seat-should-come-from-workspace-config.md)
- Staged tests under the Windows extension host stop discarding their output — [TASK-14](../backlog/tasks/task-14%20-%2063-updater-staged-tests-fail-only-under-the-extension-host-Windows.md) (issue #63)

## v0.6.6 — close the deferred defects

- A seat can never be silently stuck after a reload (remaining path of #45, wake no-op) — [TASK-26](../backlog/tasks/task-26%20-%2045-doorbell-silently-stops-reading-its-inbox-after-a-reload-with-an-open-task.md)
- An update installs even when the only busy seat is the one the update would fix (#54 remainder) — [TASK-20](../backlog/tasks/task-20%20-%2054-updater-deadlock-waitIdle-blocked-by-the-stuck-doorbell-the-update-fixes.md)
- The lead can stop and re-prioritise a worker's running task (#59 remainder) — [TASK-17](../backlog/tasks/task-17%20-%2059-interrupt-and-queue-control-remainder-beyond-the-v0.6.5-defect-half.md)
- Security releases reach every machine within minutes (urgent releases, item L) — [TASK-10](../backlog/tasks/task-10%20-%20L-urgent-releases.md)
- CLI ask waits for the real reply; new wait command (item N/#49) — [TASK-11](../backlog/tasks/task-11%20-%20N-49-CLI-ask-waits-for-the-real-reply-new-wait-command.md)
- Bridge-generated replies are attributed to the bridge, not the recipient (#41) — [TASK-12](../backlog/tasks/task-12%20-%2041-bridge-signed-replies-must-not-be-signed-as-the-recipient-seat.md)
- Bob hosts start the bridge server (#46: init writes a variable Bob does not expand) — [TASK-25](../backlog/tasks/task-25%20-%2046-init-hosts-ibm-bob-writes-an-unexpanded-home-variable-so-the-server-never-starts.md)
- The command policy reaches every roo-family seat (#62 remainder) — [TASK-15](../backlog/tasks/task-15%20-%2062-apply-the-approved-command-policy-to-each-roo-family-seat.md)
- Owner-level events reach the owner durably (#55 remainder) — [TASK-19](../backlog/tasks/task-19%20-%2055-owner-channel-interim-before-36.md)
- The bridge is contained in the workspace; the CLI copy refreshes on update (#53) — [TASK-21](../backlog/tasks/task-21%20-%2053-bridge-is-not-contained-in-the-workspace.md) — **OWNER DECISION** (changes where bridge data lives, i.e. today's ~/.agent-bridge home)
- Persistent-EPERM test (item G) — [TASK-9](../backlog/tasks/task-9%20-%20G-persistent-EPERM-test-staging-folder-never-deletable.md)

## v0.7.0 — hot load and resume, profiles

Seeded from the approved spec and plan (`docs/superpowers/specs/2026-10-25-hot-load-and-resume-design.md`, `docs/superpowers/plans/2026-10-25-hot-load-and-resume.md`), one backlog task per plan task, with Task 12b for workspace isolation (#53). Commit 1a7ea3d carries v0.7.0 stage 1 (plan Tasks 1, 2, 3, 5, 6), so those tasks sit in Test as "committed, release gate pending".

- Shared hash-chain helper and the per-seat journal store (plan Task 1) — [TASK-39](../backlog/tasks/task-39%20-%20v0.7.0-T1-shared-hash-chain-helper-and-journal-store.md) — committed, release gate pending
- Bridge writes journal facts; the `note` tool (plan Task 2) — [TASK-40](../backlog/tasks/task-40%20-%20v0.7.0-T2-bridge-writes-facts-and-note-tool.md) — committed, release gate pending
- Hook writer for Claude Code and Bob (plan Task 3) — [TASK-41](../backlog/tasks/task-41%20-%20v0.7.0-T3-hook-writer-for-Claude-Code-and-Bob.md) — committed, release gate pending
- Doorbell writes host events (plan Task 4) — [TASK-44](../backlog/tasks/task-44%20-%20v0.7.0-T4-doorbell-writes-host-events.md)
- The `resume` tool (plan Task 5) — [TASK-42](../backlog/tasks/task-42%20-%20v0.7.0-T5-the-resume-tool.md) — committed, release gate pending
- Automatic resume after a reload and at session start (plan Task 6) — [TASK-43](../backlog/tasks/task-43%20-%20v0.7.0-T6-automatic-resume-after-a-reload-and-at-session-start.md) — committed, release gate pending
- Decision record for embeddings and BM25 — owner approval gate (plan Task 7) — [TASK-45](../backlog/tasks/task-45%20-%20v0.7.0-T7-decision-record-embeddings-and-bm25.md) — **OWNER DECISION** (new dependencies)
- Embedding index with fallback (plan Task 8) — [TASK-46](../backlog/tasks/task-46%20-%20v0.7.0-T8-embedding-index-with-fallback.md)
- `recall` and hybrid ranking in `resume` (plan Task 9) — [TASK-47](../backlog/tasks/task-47%20-%20v0.7.0-T9-recall-and-hybrid-ranking-in-resume.md)
- Meaning search for innovox-evidence (#5) — [TASK-48](../backlog/tasks/task-48%20-%20v0.7.0-T10-meaning-search-for-innovox-evidence.md)
- Hot-swappable server front end (plan Task 11) — [TASK-49](../backlog/tasks/task-49%20-%20v0.7.0-T11-hot-swappable-server-front-end.md)
- Front-end triggers, failure reporting and migration (plan Task 12) — [TASK-50](../backlog/tasks/task-50%20-%20v0.7.0-T12-front-end-triggers-failure-reporting-and-migration.md)
- Workspace isolation (#53, plan Task 12b) — [TASK-54](../backlog/tasks/task-54%20-%20v0.7.0-T12b-workspace-isolation-53.md) — coordinates with the v0.6.6 line TASK-21
- Shim + doorbell split (plan Task 13) — [TASK-51](../backlog/tasks/task-51%20-%20v0.7.0-T13-split-the-extension-into-a-shim-and-doorbell.md)
- Swap on update, rollback, reload only for shim changes (plan Task 14) — [TASK-52](../backlog/tasks/task-52%20-%20v0.7.0-T14-swap-on-update-rollback-and-shim-reload.md)
- Release v0.7.0, closing #31 and #14 (plan Task 15) — [TASK-53](../backlog/tasks/task-53%20-%20v0.7.0-T15-release-v0.7.0.md)
- Updates apply without a prompt and agents never lose their place (#31, umbrella) — [TASK-13](../backlog/tasks/task-13%20-%2031-v0.7.0-hot-load-updates-apply-without-a-prompt-and-agents-never-lose-their-place.md)
- A committed workspace profile plus an MCP registry replaces hardcoded .mcp.json (B2) — [TASK-34](../backlog/tasks/task-34%20-%20B2-workspace-profile-and-MCP-registry.md) — **OWNER DECISION** (registry hosting: agent-bridge repo subdirectory vs separate repo; owner-only publishing)

## Later

- Cross-machine work transport / relay (B1, owner's request for agents on different devices) — [TASK-33](../backlog/tasks/task-33%20-%20B1-cross-machine-work-transport-relay.md) — **OWNER DECISION** (relay hosting and authentication model; parked until the D7 threat model is written)
- MCP changes advertised on the bridge (B3) — [TASK-35](../backlog/tasks/task-35%20-%20B3-advertise-MCP-changes-on-the-bridge.md)
- ADLC enforced at task boundaries (B4) — [TASK-36](../backlog/tasks/task-36%20-%20B4-ADLC-as-a-first-class-workspace-methodology.md) — **OWNER DECISION** (block vs warn at the linter gate)
- Innovox branding on the board (B5) — [TASK-37](../backlog/tasks/task-37%20-%20B5-Innovox-branding-for-the-backlog.md-board-OPEN-QUESTION-branding-config-does-not-exist-in-backlog.md-1.55.3.md) — **OWNER DECISION / OPEN QUESTION: backlog.md 1.55.3 has no branding config; needs a newer backlog.md version or an upstream feature request**
- Lead/worker/reviewer pattern with release bundles (B6) — [TASK-38](../backlog/tasks/task-38%20-%20B6-lead-worker-reviewer-pattern-review-triggers-checklist-release-bundles.md)
- Peer review over the bridge (#61) — [TASK-16](../backlog/tasks/task-16%20-%2061-peer-review-over-the-bridge.md)
- Agent onboarding: wake levels and context-injection hook (#52) — [TASK-22](../backlog/tasks/task-22%20-%2052-agent-onboarding-wake-level-and-context-injection-hook.md) — **OWNER DECISION** (context injection needs owner consent)
- Bridge master: central intake and estate log (#47) — [TASK-30](../backlog/tasks/task-30%20-%2047-bridge-master-central-issue-intake-and-estate-log.md)
- Self-enhancing bridge under a master/worker model (#56) — [TASK-18](../backlog/tasks/task-18%20-%2056-self-enhancing-bridge-with-47.md)
- Governance roadmap RM1–RM8 (#33–#40) — [TASK-31](../backlog/tasks/task-31%20-%20RM1-RM8-governance-roadmap-items.md)
- Agreed federation features F4–F22 (#5–#29) — [TASK-32](../backlog/tasks/task-32%20-%20F4-F22-agreed-federation-feature-proposals.md)

## Already shipped (Accepted column)

- v0.6.1 duplicate-doorbell hotfix — [TASK-1](../backlog/tasks/task-1%20-%20Ship-v0.6.1-duplicate-doorbell-hotfix.md)
- v0.6.2 #45 hotfix: no seat blocked after reload — [TASK-2](../backlog/tasks/task-2%20-%20Ship-v0.6.2-45-hotfix-no-seat-blocked-after-reload.md)
- v0.6.3 #57 multi-root mailbox fix — [TASK-3](../backlog/tasks/task-3%20-%20Ship-v0.6.3-57-multi-root-mailbox-fix.md)
- v0.6.4 #62 command policy — [TASK-4](../backlog/tasks/task-4%20-%20Ship-v0.6.4-62-command-policy.md)

## Open questions for the owner

1. **Branding**: backlog.md 1.55.3 has no `branding` config field (checked across the vendored
   README, the full ADVANCED-CONFIG option table, and the npm package). Innovox branding of the
   board needs a newer backlog.md version or an upstream feature request — see TASK-37.
2. **M/#45 restored-idle**: the brief's "NOT in scope" line listed M/#45 as deferred, but
   CHANGELOG 0.6.2 shows the restored-idle rule shipped in v0.6.2; the remaining silent-stop
   path is tracked as TASK-26 rather than re-seeded from item M.
