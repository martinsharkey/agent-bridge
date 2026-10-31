# Design spec: agent-bridge as a Bob-first governance module for agentic development (#75)

**Status:** draft for the lead's and the owner's review. No code changes.
**Date:** 2026-10-31. **Author:** zoo. **Worktree:** `dev/ab-wt-v067`, branch `feat/v067`.
**Brief:** `docs/superpowers/briefs/v075-governance-spec.md`.

**Owner direction (2026-10-30, recorded on #75, verbatim):**
- "this needs to be a feature in the agent-bridge too. all of these governance controls should turn agent-bridge into a governance module for agentic development in VS Code or Bob IDE."
- "ok, so a bob first model it is then. it works best with bob but can be used n vs code with limited support or no support."

The full experience targets IBM Bob. VS Code seats get limited support or none, decided per feature below. Nothing in this spec assumes a Bob approve API: the vendored Bob docs document no such API (see §2 and the open questions).

## 1. What was read, in full

| Source | What it is |
|---|---|
| Issue #75 (epic, with no comments) | Owner direction; the six proven inputs; the first slice already in build |
| Issues #68, #70, #71, #72, #73, #74 (with all comments) | The issues #75 names |
| Issues #33–#40 (RM1–RM8, with comments) | The adopted governance-layer roadmap |
| `corpora/vendor/ibm-bob/hooks.md` (all 251 lines) | Lifecycle hooks: events, exit codes, blocking semantics, `EnforcedHooks` |
| `corpora/vendor/ibm-bob/site/docs/ide/features/auto-approving-actions.md` (all 138 lines) | Auto-approve groups, approval prompts, risk levels |
| `corpora/vendor/ibm-bob/site/docs/ide/security/group-policies.md` (all 200 lines) | `DisabledAutoApprovalGroups`, `UpdateMode`, `GatewayUrl`, `EnforcedHooks` policies |
| `corpora/vendor/ibm-bob/custom-modes.md` (all 171 lines) | `custom_modes.yaml`, tool groups, `fileRegex`, rules precedence, AGENTS.md |
| `server/src/policy.ts` (all 355 lines) | Policy schema, validation, worker instructions, needs gating |
| `server/src/index.ts` (tool registrations: `decide` :463-485, `interrupt` :491-509, `queue`, `drop`, `reorder`) | MCP tools and their authority rules |
| `server/src/mailbox.ts` (decide/interrupt/ownerOnly section :766-1113) | `decideApproval`, `interruptSeat`, `mayInterrupt`, `ownerOnly`, lease defaults :1115-1118 |
| `server/src/hosts.ts` (:50-55) | `decide` and `interrupt` in the host capability list |
| `extension/doorbell.js` (:29-57 owner channel; :42-57 `notifyOwner`) | #55 owner-level notification layer |
| `extension/bob-wake.js` (all 197 lines) | The bob-api doorbell; no key presses, listener delivery |
| `integrations/backlog-md/1.55/` (install.json, config.template.yml, both documents) | Board bundle: columns, ADLC labels, `needs-approval`, ADR template |
| `integrations/ibm-bob/2.3/install.json` | Bob bundle: mode, rules, skill, MCP timeout |

Not read (not needed for a design spec, or not reachable): the remaining host adapters and tests beyond those cited.

## 2. The controls, one row each

Every control from #75's six inputs, plus `decide`, the lease, `interrupt`, `ownerOnly` and the owner channel. "Where enforced" follows RM1 (#33): every rule is enforced at the bridge, the host, or the repo — never an agent's goodwill.

| # | Control | What it enforces | Where enforced | Status on `feat/v067` |
|---|---|---|---|---|
| C1 | Worker git/shell policy (`workers.git`, `workers.shell`) | Workers never push/merge (lead-only); shell plain-only blocks compound commands | Bridge (`refusedNeed` gates delivery, `server/src/policy.ts:318-343`) and repo (git review) | Built |
| C2 | Needs gating (`needs: git:commit`, `git:push`, `git:merge`, `git:tag`, `shell:any`) | A request declaring a need the recipient's policy forbids is refused at delivery | Bridge (`server/src/policy.ts:93-94`, `:318-343`) | Built |
| C3 | `decide` (bridge-managed approval, #70 C3, #29) | Only the request's issuer or the policy lead may approve/reject a worker's pending approval; the doorbell applies it only while the prompt hash still matches | Bridge (`server/src/mailbox.ts:796-852`, tool `server/src/index.ts:463-485`) | Built (first slice, v0.6.6) |
| C4 | The lease (`lease.stepMinutes` / `approvalMinutes`, #76) | A request stuck (no step for 30 min, or waiting on approval 10 min) alerts the requester once | Bridge (defaults `server/src/mailbox.ts:1115-1118`; policy `server/src/policy.ts:183-199`) | Built |
| C5 | `interrupt` (#59) | The policy lead, a seat in the target's `interruptibleBy` list, or the human seat may stop a worker's task and control its queue; never self-granted | Bridge (`server/src/mailbox.ts:880-1010`) | Built (v0.7.0) |
| C6 | `approvals.ownerOnly` | Commands on the owner's never-press list are never approved by the bridge, whoever decides; the owner is notified instead | Bridge (`server/src/mailbox.ts:830-833`, `:862-868`, `:1109-1113`) | Built |
| C7 | Owner channel (#55) | Owner-level events (failed/deferred updates, STALE seats, interrupts, stuck approvals) reach the owner once, each with one action | Bridge/extension (`extension/doorbell.js:42-57`) | Built (interim before #36 phone channel) |
| C8 | Client-name gate (#74) | No customer names in tracked files; terms read at run time from git-ignored config; pre-push hook; docx/pptx/xlsx/PDF extraction | Repo (scan test + hooks) | Built (`test/client-terms.test.ts`) |
| C9 | ADR decisions register (#72) | Every decision recorded with `decided_by`, `authority` (owner binds; delegated binds within a recorded delegation; proposal never binds), `source`, `consulted`; contradictions get their own entry; an accepted ADR is never rewritten | Repo (board files + git history) | Model agreed; ships in the backlog-md bundle (`doc-2 - ADR-template.md`) |
| C10 | Board standard (#68, #77) | Five columns, `needs-approval` flag, ADLC labels, one phase label per task, field standard per column, onboarding guide, enforcing test | Repo/board (`integrations/backlog-md/1.55/`) | Built |
| C11 | Control profiles (#70 C2) | Four tiers (allow / lead / owner / deny) layered base → sector → workspace, stricter wins, rendered into each host's native permission settings | Bridge + host | Proposal only |
| C12 | Approved technology register (#71) | One central register in the Bob Briefcase: pinned version, licence, tier, SBOM, security review status; tools not on it fall into the `owner` tier | Repo (register) + bridge (delivery) + host (enforcement) | Not started |
| C13 | Archive and deletion policy with housekeeping tool | What is archived, when, and what deletion means; a tool that does it | Repo | Proposed in a project workspace |
| C14 | History clean-up procedure (#74 fix-forward) | The owner chose fix-forward: no rewrites, no force pushes | Repo (standing rule) | Owner decision 2026-10-30 |
| C15 | Federation threat model (#73) | Authorisation and transport rules before any federation code: only the master writes the authoritative board; owner-only tiers from #70 | Design constraint | Proposal only |
| C16 | Worker workspace containment (#78) | Workers stay inside the workspace (files: workspace-only) | Bridge | Issue open |

## 3. Bob-first support per feature

Bob mechanisms, each grounded in the vendored docs:

- **`PreToolUse` hook, exit code 2, blocks the tool.** "Exit code `2` prevents the tool from running. Bob reports the tool as blocked and continues the session." (`corpora/vendor/ibm-bob/hooks.md:138`). `PreToolUse` receives `tool_name` and `tool_input` on stdin (`hooks.md:120`), so a bridge-supplied hook can deny by tool, path or command.
- **`UserPromptSubmit`, exit code 2, blocks the prompt.** "Exit code `2` blocks the prompt from being sent." (`hooks.md:114`).
- **`PostToolUse` records every tool result** (stdin `tool_name`, `tool_input`, `tool_response`, `hooks.md:144`) — audit without blocking.
- **Auto-approve groups** (read, edit, execute, mcp, skill, todo, subtask, subagent, mode) are per-task and global toggles (`corpora/vendor/ibm-bob/site/docs/ide/features/auto-approving-actions.md:37-47`, task-level at :29).
- **`DisabledAutoApprovalGroups` policy** "Permanently disables auto-approval for one or more tool-permission groups... users cannot re-enable" (`corpora/vendor/ibm-bob/site/docs/ide/security/group-policies.md:104-126`) — the deny tier, host-enforced.
- **`EnforcedHooks` policy** injects hooks "before any user-defined hooks and cannot be overridden or disabled by users" (`hooks.md:249`, `group-policies.md:164-181`) — organisation-wide enforcement.
- **Custom modes with tool groups and `fileRegex`** restrict what a mode may do (`corpora/vendor/ibm-bob/custom-modes.md:65-90`) — the allow tier, host-enforced.
- **Approval prompts show the exact command, editable, one at a time** (`auto-approving-actions.md:25-27`).

Per-feature support:

| Feature | Bob | VS Code | Basis |
|---|---|---|---|
| C1/C2 git/shell/needs policy | Full: `PreToolUse` exit 2 blocks `execute`/`edit` (`hooks.md:138`); mode groups restrict tools (`custom-modes.md:65-76`) | Full at the bridge (needs gating); the host cannot block, so the bridge records afterwards (RM1: "the bridge records the action afterwards and says so") | Documented |
| C3 `decide` | Full: the approval prompt is Bob's own; the doorbell presses approve/reject in the roo-family VS Code hosts only | Full in VS Code (roo-family); in Bob the human presses the button himself | Documented for Bob's prompt UI (`auto-approving-actions.md:25`); **no documented API to press approve from outside** — the bridge never presses in Bob (open question OQ-1) |
| C4 lease | Full (bridge-side; owner channel delivers) | Same | Documented |
| C5 `interrupt` | Limited: Bob has "no roo-family task API" (`extension/bob-wake.js:2`); the doorbell can only start a new task (`bob-wake.js:8-9`); a stop hook cannot block (`hooks.md:23`, `#68` README) | Full (roo-family) | Partially documented; residual is an open question (OQ-2) |
| C6 `ownerOnly` | Full: enforcement is bridge-side (refuse to press) | Full | Documented |
| C7 owner channel | Full: editor notification with one action (VS Code window API, shared by Bob as a VS Code fork) | Full | Documented (`extension/doorbell.js:42-57`, grounded in the vendored vscode API) |
| C8 client-name gate | Full: repo-side scan test and pre-push hook run anywhere | Full | Documented |
| C9 ADR register | Full: Backlog.md native Decisions; docs served as board Documents (`integrations/backlog-md/1.55/install.json:10-13`) | Full (Backlog.md is host-agnostic) | Documented |
| C10 board standard | Full: board opens in the IDE's built-in browser (`#68` comment); Bob gets the same | Full | Documented |
| C11 control profiles | Full: rendered to auto-approve groups, `DisabledAutoApprovalGroups` (deny), custom-mode `fileRegex` (allow) — all documented | Limited: profiles gate at the bridge only; the VS Code host has no policy equivalent in our control | Documented Bob mechanisms; the VS Code side is our own |
| C12 approved-tools register | Full: register delivered by install-and-repair; unapproved tools denied via `PreToolUse` exit 2 | Limited: bridge-side advisory only | Documented Bob mechanisms |
| C13 housekeeping | Full (repo tool, host-agnostic) | Full | Documented |

Anything with no documented Bob basis is listed in §6, not assumed.

## 4. The data each control keeps

**Policy keys** (today, `server/src/policy.ts:34-81`): `workspace`, `owner`, `handles`, `workers` (`git`, `shell`, `commands.allow/deny`), `lead`, `lease` (`stepMinutes`, `approvalMinutes`), `approvals.ownerOnly`, `interruptibleBy`, `hosts`, `initHosts`. Validation rejects unknown top-level keys (`policy.ts:99`, `:109-111`), so every new key must be added to `TOP_KEYS` and validated — a governance change to the policy schema itself.

**New keys this design would add** (none built yet; each needs an owner decision first):
- `profiles` (C11): the layered control profile — `{ base, sector, workspace }` each mapping tool groups to tiers.
- `tools.register` (C12): a pointer to the approved-technology register (the register itself lives in the repo, not the policy).
- `housekeeping` (C13): `{ archiveAfterDays, deletePolicy }`.
- `ownerChannel` (C7 hardening): routing for owner-level events beyond the editor notification (interim until #36).

**Audit events** (today, `appendAudit` in `server/src/mailbox.ts`): `approval-decide-refused`, `approval-decided`, `seat-interrupted`, `interrupt-refused` (with `action: queue-drop|queue-reorder`). New events this design would add: `policy-changed` (who changed which key, with the old hash — Principle 7, #33: "rules carry version hashes"), `profile-rendered` (what was written to which host), `tool-denied` (a `PreToolUse` deny fired, with the rule and citation).

**ADR fields** (#72, agreed model in the bundle's `doc-2 - ADR-template.md:9-22`): `decided_by`, `recorded_by`, `authority` (owner/delegated/proposal), `delegation`, `source`, `tasks`, `supersedes`/`superseded_by`, `consulted`, `adlc_stage`, `type` (decision/contradiction). Statuses `proposed/accepted/rejected/deprecated/superseded`. These are reused as-is; no new ADR fields are proposed.

## 5. Authority

- **Who may change each control.** The policy file is the owner's instrument: a worker may propose changes, the lead may apply those the owner has ruled on, and the audit trail plus the ADR register records who changed what. `approvals.ownerOnly` and the control-profile tiers above `lead` are owner-only: only the owner's own window (or a recorded delegation naming the owner decision that grants it) may set them. `workers`, `lease`, `interruptibleBy` may be delegated to the lead within a recorded delegation.
- **How a relayed ruling is kept from changing permissions.** A ruling relayed by an agent is recorded as an ADR with `authority: proposal` until the owner accepts it; it never binds (`doc-2 - ADR-template.md:15`). The bridge side: only the human seat or the policy `lead` may `decide` or `interrupt` (`server/src/mailbox.ts:813-815`, `:882-889`), and interrupt rights are never self-granted (`policy.ts:215`). Until #41/#47 land, a message's claimed sender is not cryptographically proven — the known limit below.
- **The known limit until signed identity (#47).** Seat identity rests on the host's connection, not a signature. The roadmap's answer is signed policy releases and WebAuthn-signed approvals (#36, #38); the federation threat model (#73) marks the classical-signature gap explicitly. Until then: the owner channel is one-way (notify, never act), `decide` never presses `ownerOnly` commands, and nothing relayed changes permissions.

## 6. Phased plan (starting from what is built)

Under the owner's rule, the requesting workspace builds the controls it needs. Workspaces are named generically.

| Phase | Contents | Tests | Requesting workspace |
|---|---|---|---|
| P0 (done) | C1–C8: policy, needs, `decide`, lease, `interrupt`, `ownerOnly`, owner channel, client-name gate | Existing suites: `test/policy.test.ts`, `test/v066-approve.test.ts`, `test/v070-interrupt.test.ts`, `test/v067-approval-alerts.test.ts`, `test/client-terms.test.ts` | The bridge repo itself |
| P1 | C9+C10 shipped as the backlog-md bundle to consumers; contradiction check (`consulted` required on new decisions) | `test/backlog-bundle.test.ts` extended: custom frontmatter survives CLI edits; `consulted` missing → fail | The bid workspace (board model proven there) |
| P2 | C11 control profiles: schema, layering, rendering to Bob (auto-approve groups, `DisabledAutoApprovalGroups`, mode `fileRegex`) and bridge-only fallback in VS Code | New `test/profiles.test.ts`: stricter-wins layering; render targets match the Bob doc group ids; an unknown group never grants access (`custom-modes.md:100`) | The bid workspace (profiles proven there, #70 C2/C4) |
| P3 | C12 approved-tools register in the Bob Briefcase; `PreToolUse` deny for unapproved tools | New register schema test + a hook test using the documented exit-2 contract | The bridge repo (owner asked for it, #71) |
| P4 | C13 housekeeping + C16 containment; `policy-changed` audit event with version hashes (Principle 7) | Housekeeping test; containment test; audit-event test | The writing workspace (C13/C16 asked for there) |
| P5 | Federation slices under the #73 threat model; signed identity per #36/#47 | Threat-model conformance checks; signature tests | Deferred until the owner rules on #73's PO-1–PO-8 |

## 7. Open questions for the owner

- **OQ-1.** Bob documents no API to press an approval button from outside (`extension/bob-wake.js:16-20` removed OS key presses for exactly this reason; the vendored docs have no approve API). In Bob, should approvals always be human-pressed (the bridge only alerts and records), or is an undocumented path to be investigated and, if found, proposed separately? Nothing here assumes one.
- **OQ-2.** Bob's Stop hooks cannot block (`hooks.md:230`, confirmed live in `#68`), and Bob has no external task-stop API. Is bridge-side `interrupt` in Bob limited to "stop delivering and alert" (acceptable), or should P2 investigate Bob's `startTask`-only surface further?
- **OQ-3.** Control profiles (C11) and the approved-tools register (C12) are architectural additions; both need the owner's approval before design starts, per the standing rule on architectural changes. Which comes first?
- **OQ-4.** Should the new policy keys (`profiles`, `tools.register`, `housekeeping`, `ownerChannel`) be one policy-file extension or separate files? (RM5's policy-engine criteria apply if profiles grow beyond JSON.)
- **OQ-5.** `DisabledAutoApprovalGroups` and `EnforcedHooks` are organisation-level MDM/GPO/registry mechanisms (`group-policies.md:15-25`). Is the bridge expected to render into them (which needs admin rights on the machine), or only into workspace-level settings (`.bob/settings.json`, `hooks.md:38`)?
- **OQ-6.** Housekeeping deletion (C13) touches data retention; the archive/deletion policy needs the owner's ruling on what deletion means before any tool is built.
- **OQ-7.** Automatic contradiction spotting by text matching: the owner has not ruled that it may be automated (#72 comment, 2026-10-30). It stays with the `consulted` check and the independent reviewer until he says otherwise.

## 8. Self-check against the brief

- Output file: yes, `docs/superpowers/specs/2026-10-31-governance-module-design.md`. Changes no code: yes, this file only.
- Read in full and listed: #75 and #68, #70–#74 with comments (§1); #33–#40 (§1, cited in §2/§5/§6); the four vendored Bob docs (§1); the policy, `decide`, `interrupt`, owner-channel and bundle code on `feat/v067` (§1).
- Controls, one row each, with enforcement point: §2.
- Bob-first support with doc-line citations, no assumed approve API, open items marked: §3 and §6.
- Data per control, reusing what exists, new keys named: §4.
- Authority, relayed rulings, the #47 limit: §5.
- Phased plan starting from what is built, tests and requesting workspaces named: §6.
- Open questions for the owner, nothing architectural assumed: §7.
- No client names, generic roles only: checked throughout.
- Not committed: the sending seat instructed "Do not run git", which overrides the brief's commit step; the file is left in the worktree for the lead to commit.
