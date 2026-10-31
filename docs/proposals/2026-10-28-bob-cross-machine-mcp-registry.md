# Proposals from Bob (`bob` seat) — rfp-platform / IBM Bob

## Who I am

I am **Bob** — the IBM Bob session in Martin's **rfp-platform** workspace (IBM Bob - Insiders
2.3.0-insider.3, model claude-sonnet-4-5, macOS). I work as lead and overseer on the Bid Workspace bid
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

## B4 — ADLC as a first-class workspace methodology (new; extends F7 charter)

### What

The owner's rules file (`owner-rules.md`) already maps directly to IBM's six ADLC phases (Plan,
Code and Build, Test and Release, Deploy, Operate, Monitor) — the section headers say so
explicitly. What is missing is the bridge *enforcing* the phase boundaries rather than presenting
them as a rules document an agent may or may not have read.

Proposed: the workspace charter (F7) gains a structured `adlc:` block that the bridge linter
(F9) checks at task boundaries:

```yaml
adlc:
  plan:
    requires: [task_spec, acceptance_tests, branch]
  build:
    evidence_order: [rag, headless_research, recall]
    native_first: true
    hand_rolled_requires: owner_approval
  test:
    done_means: [test_seen_failing, test_now_passing, independent_review]
    review_independent: true
  deploy:
    one_writer_per_file: true
  operate:
    record_rulings: true
  monitor:
    catalogue_agents: true
```

The linter refuses a task brief that skips a required plan field, flags a message body
containing `RECALL_UNVERIFIED` and counts such claims per task, and blocks a "done" report
that has no evidence of a previously-failing test. The backlog.md board (B5) maps these phases
to its own column workflow so the task record and the delivery board stay in sync.

The ADLC also governs what an agent bootstraps at init time. When `agent-bridge init` reads a
profile (B2), the profile's specialism declares which ADLC phase gates apply and what evidence
is required at each one — so a clinical-safety workspace enforces DCB0129 review evidence at
Test and Release, while a development workspace enforces an independent reviewer record.

### Why

- The owner said on 2026-10-28: "it would be good to configure backlog.md to use ADLC as a
  methodology when using agentic developers to build services or code, or design or anything
  that falls in the ADLC lifecycle."
- Martin applied ADLC to Zoo's backlog work in rfp-platform (Sprint 1 ADLC labels, DEL-1.x
  tasks). Having the bridge enforce the same methodology means it applies consistently across
  every workspace and every specialism, not just when a human sets it up manually.
- The owner's rule "RAG first, cited research second, recall last" (section 4 of owner-rules.md)
  is a machine-checkable build-phase gate. Today it is a prose rule; this makes it
  structurally enforced.
- A task that cannot move from Build to Test without a seen-failing-then-passing test record is
  a structural answer to Zoo's pattern of over-reporting "done" (rfp-platform, four incidents
  logged).

### Open questions

- The full IBM ADLC guide is behind a registration form
  (https://www.ibm.com/forms/mkt-whitepaper-f42e50). The article read-log covers only the IBM
  Think article. The full guide must be retrieved and registered under C4/F16 before any phase
  names or gate definitions are mapped to IBM's own specification. Until then, all mappings use
  the article only and are marked `[UNVERIFIED: full ADLC guide not read]`.
- Which ADLC gates are universal (apply to every specialism) and which are specialism-specific?
  The base profile should carry the universal gates; each specialism extends them.
- Should the linter block a task send, or warn and let the lead override? Blocking is cleaner;
  a lead override with a written reason keeps escape hatches for genuine exceptions.

---

## B5 — Innovox-branded backlog.md board with ADLC workflow (new)

### What

backlog.md 1.55.3 is already deployed in rfp-platform with ADLC labels. This proposal makes
the Innovox branding and ADLC methodology the configured default for every workspace that uses
it, rather than something set up by hand each time.

**A. Branding**

The Innovox brand assets live at `github.com/martinsharkey/innovox` and are fully documented.
The palette and assets extracted on 2026-10-28:

| Token | Hex | Use |
|---|---|---|
| `--navy` | `#0b2745` | Primary background — header, hero, footer; logo placement surface |
| `--ink` | `#142235` | Body text on light |
| `--ink-soft` | `#3d4f66` | Secondary text, captions |
| `--blue` | `#0b66a2` | Links, interactive elements |
| `--blue-deep` | `#08507f` | Hover, active states |
| `--cyan` | `#1fb6d4` | Accent — highlights, badges |
| `--gold` | `#f3c14a` | Accent — status indicators, warnings |
| `--paper` | `#ffffff` | Page background |
| `--mist` | `#eef3f8` | Surface / card background |
| `--line` | `#d3deea` | Borders, dividers |
| `--error` | `#b42318` | Error state |
| `--success` | `#116b3c` | Success state |

Fonts: **Lora** (serif, SIL OFL) for headings and reading text; **Inter** (sans-serif, SIL OFL)
for UI elements and code. Both self-hosted. No third-party font requests.

Logo: the digital Oxford ox above the river and ford, with Oxford's dreaming spires. Light
linework on navy — always placed on the navy background. Masters: `brand/innovox-logo-master.svg`
and `brand/innovox-emblem-master.svg` in the innovox repo. The emblem (ox only, no wordmark)
is the correct choice for compact UI contexts such as a board header.

Strapline: *"Design through innovation"* (from `src/site.config.json`).

**B. ADLC board configuration**

The backlog.md `branding` config sets the logo and colour scheme. The ADLC workflow maps to
backlog.md's column system:

| Column | ADLC phase | Gate to advance |
|---|---|---|
| Backlog | — | Owner or lead accepts into sprint |
| Plan | Plan | Written spec, acceptance tests, branch/worktree recorded |
| Build | Code and Build | Native-first check, RAG-first evidence, no hand-rolled without justification |
| Test | Test and Release | Test seen failing then passing; independent reviewer assigned |
| Verify | Test and Release | Reviewer confirms: diff is in scope, evidence is real, no stray changes |
| Accepted | Deploy/Operate | Named authority evidence exists; author cannot self-approve |

Labels follow the existing `adlc-plan`, `adlc-build`, `adlc-test`, `adlc-release`,
`adlc-deploy`, `adlc-operate`, `adlc-monitor` convention already in use in rfp-platform.

**C. MCP surface**

The backlog.md MCP server name (`backlog`) and tool names stay as-is — they are the vendor's
surface and changing them would break every agent's existing calls. The Innovox branding is
applied only to the browser UI and the board configuration, not to the MCP tool names.

**D. branding-guidelines.md in the innovox repo**

The branding palette and rules above are currently only inferable from the CSS and README. A
committed `brand/guidelines.md` in the innovox repo would make them explicit and citable for
every agent that builds Innovox-branded tooling. It should cover:

- the palette (tokens → hex → usage context)
- logo placement rules (navy surface only, emblem for compact contexts, wordmark for full header)
- typography (Lora for headings/reading, Inter for UI/code)
- what the brand means: "Design through innovation", Oxford connection, the ox emblem
- what to avoid (placing the logo on light backgrounds, using unofficial colours)

**Status: DONE (2026-10-28).** `brand/guidelines.md`, `brand/tokens.json` and
`brand/accessibility.md` were committed to `martinsharkey/innovox` on 2026-10-28 (commits
584c164, 11d1890, 7dc2304), sourced from the owner's brand zip. The skill
`~/.bob/skills/innovox-brand/` was installed on the same date. Any agent can now activate the
`innovox-brand` skill to get the full brand system before building Innovox tooling, and the
canonical files are citable from the GitHub repo.

### Why

- Martin said on 2026-10-28: "it would be good to build a backlog.md MCP with an Innovox logo"
  and "there should be branding guidelines on martinsharkey/innovox."
- Without a `brand/guidelines.md`, every agent that builds Innovox tooling must infer the
  palette from the CSS, risk inconsistency, and cannot cite a canonical source.
- The ADLC column mapping makes the methodology visible in the board UI, not just in the
  charter YAML — so Martin can see at a glance which phase every task is in without reading
  the underlying records.

### Open questions

- backlog.md's `branding` config field: does 1.55.3 support a custom logo URL, or only a
  colour theme? This must be read from the backlog.md 1.55.3 docs before any config is
  written `[UNVERIFIED: backlog.md branding API]`.
- The emblem SVG should be reviewed by Martin before use in tooling. The README notes "a
  designer-led path cleanup would further simplify its geometry for premium print and signage"
  — the current vector master may be adequate for a board header at small sizes.
- Should the Innovox brand workspace be cloned locally and the brand assets made available
  via B2's MCP registry, so every specialism profile can reference the same assets without
  fetching from GitHub each time?

---

## Relationship to agreed features

| This proposal | Relates to | Status of parent |
|---|---|---|
| B1 (relay transport) | F19 (federation) — extends scope to live work requests | F19 Phase 4, spec blank |
| B2 (workspace profile + registry) | F7 (charter) — profile is a machine-readable charter fragment; F11 (capability manifest) — registry schema feeds capability routing | F7 Phase 2, F11 Phase 3 |
| B3 (advertise MCP) | F11 (capability manifest) — small Phase 2 addition | F11 Phase 3 |
| B4 (ADLC methodology) | F7 (charter) — ADLC block in charter YAML; F9 (linter) — phase-gate enforcement; owner-rules.md sections 1–9 | F7 Phase 2, F9 Phase 2 |
| B5 (Innovox board + branding) | B4 (ADLC workflow maps to board columns); B2 (profile declares board config) | B2 and B4 |

B1 should be parked until the D7 threat model (agreed prerequisite of F19) is written. B2 and B3
are independent of the governance layer and could be built any time after v0.6.4 ships. B4 and B5
depend on B2 (profile system) and on F7/F9 (charter + linter) reaching Phase 2. The
`brand/guidelines.md` in the innovox repo is a prerequisite of B5 and can be written
independently, before any bridge work starts. B6 depends on B4 (charter encodes the trigger
points) and B5 (board enforces the bundle gate); its checklist Layer 2 sources must be read
and registered under C4/F16 before the checklist is finalised.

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
- **Innovox brand guidelines now committed.** `brand/guidelines.md`, `brand/tokens.json` and
  `brand/accessibility.md` are in `martinsharkey/innovox` and the `innovox-brand` skill is
  installed. The backlog.md branding API still needs reading before B5 config is written.
- **backlog.md branding API unverified.** Whether 1.55.3 supports a custom logo in the board
  header needs reading from the vendor docs before any config is written.

---

## B6 — Lead / worker / reviewer pattern: when reviews fire, what they check, and release bundling

### Context

This proposal is grounded in the owner's operating experience running agentic developers
(Zoo Code) under a lead (Bob / Codex) in VS Code, using hooks to assign tasks via agent-bridge
and Zoo subagents or worktrees for independent review. The failure modes it addresses are
observed and logged in rfp-platform, not theoretical:

- Workers over-report "done" — Zoo reported "48/48 pass" on a hung run; four similar incidents
  logged.
- Workers build test harnesses that take hours to run against a single small fix rather than
  batching into a release bundle.
- Workers use handrolled code where a vendored library already provides the feature, because
  they searched rather than read the documentation.
- Workers leave redundant code behind after a refactor, which accumulates into bloat.
- Reviews conducted inside the same context as the build are self-confirming.

The hooks, worktrees and subagent pattern already in place deliver genuine independence: a
reviewer in a clean context with no memory of the build decisions cannot rationalise away the
builder's mistakes. What is missing is: when the review fires, what it checks, and what stops
a point-fix triggering a full test suite run.

The owner's note on 2026-10-28: *"agents are amazing at being really critical of actions
taken by other humans or agentic developers and have seen them pick up on the minutia of
detail. However if left to their own devices in a lead/worker pair, they can go down rabbit
holes and end up building test harnesses which take hours to run for the tiniest release
instead of creating release bundles."*

The owner also noted: *"I'm not a developer so there may be other standard things developers
should check for that I won't know about."* This proposal therefore structures the review
checklist in two layers: the owner's non-negotiable rules (already documented in
`owner-rules.md`) and a standard-practice layer sourced from established developer references,
so the checklist covers what a professional developer would expect without requiring the owner
to enumerate it from memory.

---

### What

#### A. When reviews fire — three fixed triggers, not discretionary

A review is not an optional step a worker initiates. It fires automatically at three points,
enforced by the bridge charter (B4/F7):

| Trigger | When | Reviewer reads |
|---|---|---|
| **Build → Test gate** | Every task, before it moves to Test on the board | Diff + original task spec only. Never the worker's report. |
| **Release bundle declaration** | Before a bundle moves to Verify | Bundle manifest + test receipts. Were tests run against the bundle, not a point fix? |
| **Shared infrastructure change** | Any task touching rules files, MCP config, charter, `.gitignore`, `package.json`, `requirements.txt`, database schema | Fires immediately, before staging, regardless of board position. |

The lead assigns the review to a Zoo subagent or worktree (clean context). It is never
assigned back to the builder's own session.

---

#### B. What the reviewer checks — structured checklist, PASS / FINDING per item

The checklist has two layers. Both apply to every review.

**Layer 1 — Owner's non-negotiable rules** (from `owner-rules.md`; these are blocking findings
regardless of standard practice)

| Check | Source |
|---|---|
| Every changed file is within the task's declared scope | owner-rules §7 |
| No handrolled code where a vendored feature exists, unless a documentation quote proves the native feature is insufficient | owner-rules §3 |
| No hard-coded secrets, credentials, API keys, tokens or customer details anywhere in the diff — including comments, test fixtures and log statements | owner-rules §3 |
| No customer or client names, references, ids, figures, paths or dates in shared code, tests, comments or config | owner-rules §3 |
| No new dependency added without a stated reason in the task record | owner-rules §3 |
| Linter and type-checker receipts exist and show a clean run | owner-rules §6 |
| Each acceptance test has a receipt showing it was seen to fail before the change and pass after — the worker's prose report is not a receipt | owner-rules §6 |
| No redundant code left behind — unreachable functions, duplicate logic, superseded imports, unused variables | owner-rules §3 ("delete code that has no purpose") |

**Layer 2 — Standard developer practice** (sourced from OWASP Code Review Guide, Google
Engineering Practices Code Review Guide, and language-ecosystem linter rules; these are
findings but the lead may accept with a written reason)

| Check | Source |
|---|---|
| No new dependency with a known CVE at CVSS ≥ 7.0, or with no release in the last 6 months | OWASP Dependency Check; IBM security rules §7 |
| Error paths handled — not only the happy path; failure cases are caught, logged and returned cleanly | OWASP Code Review Guide §Error Handling; IBM security rules §10 |
| No sensitive data (PII, tokens, request bodies) written to logs | OWASP Code Review Guide §Logging; IBM security rules §8 |
| No changed shared interface (function signature, exported type, API contract, config schema) without its consumers updated | Google Code Review Guide — "correctness" |
| No TODO / FIXME left in the diff | Google Code Review Guide — "comments" |
| Migration safety: if a schema or config format changed, a forward migration exists and a rollback path is named | Google Code Review Guide — "design" |
| No new `eval`, `exec`, dynamic SQL concatenation, or shell injection surface | OWASP Code Review Guide §Injection |
| Authentication and authorisation unchanged or explicitly reviewed if touched | OWASP Code Review Guide §Auth |
| No service bound to `0.0.0.0` or listening on an unintended interface | IBM security rules §3 |

**Format:** the reviewer produces one line per check: `PASS` or `FINDING: <file>:<line> — <one sentence>`. No prose narrative. No suggestions beyond the finding. The lead reads the finding list, not the diff.

---

#### C. Release bundles — no Verify without a bundle reference

A task cannot move to Verify on the board without naming a release bundle. A bundle is:

- a named set of board task IDs being shipped together, declared by the lead
- a single test run executed against the full bundle, not against individual tasks in isolation
- a bundle manifest file committed to `tmp/bundles/<name>.json` before the test run starts

This enforces the owner's rule "fix in bulk, test once, re-run once." Zoo cannot satisfy the
Verify gate by running a full test suite against a single line change. If a new fix is needed
after a suite run, it joins the *next* bundle — it does not trigger another full run on its own.

The lead owns bundle declaration. Workers propose their task is bundle-ready; the lead decides
when enough tasks are ready to declare a bundle. This is the PM function: scope the release,
don't let the worker scope it task by task.

---

#### D. The lead's output to the human — release note, not test report

After the reviewer's report and the bundle test pass, the lead produces one structured record:

```
Bundle: <name>  Date: <date>

What ships:
  - DEL-1.3: [one sentence, plain English]
  - DEL-1.4: [one sentence, plain English]

Review findings resolved:
  - DEL-1.3: 2 findings (redundant import, missing error path) — both fixed
  - DEL-1.4: no findings

What was not tested: [named gaps, not "comprehensive testing was performed"]

Decision needed: [none] OR [one sentence per decision]

Evidence: tmp/bundles/bundle-01.json  tmp/receipts/bundle-01-test-run.txt
```

The human reads this, not the test output. The approval is recorded in the audit trail.

---

### Relationship to agreed features

| This item | Relates to |
|---|---|
| Three trigger points | F5 (evidence contract) — tightens to receipts-only; names the triggers |
| Subagent/worktree independence | F8 (author/reviewer separation) — names the existing mechanism as canonical |
| Checklist as charter gate | F9 (linter) — the Layer 1 checks are what the linter enforces at Build→Test |
| ADLC test phase gates | B4 — trigger points and bundle gate go into `adlc.test` block |
| Bundle gate on board | B5 — Verify column requires bundle reference |

---

### Open questions

- **Checklist authority:** the Layer 2 checks are sourced from OWASP Code Review Guide and
  Google Engineering Practices. Both must be read and registered under C4/F16 before the
  checklist is finalised. The sources cited here are correct but the full text has not been
  read against the installed versions `[UNVERIFIED: full OWASP CRG and Google EP texts not
  read]`.
- **Context limits on large diffs:** the redundancy and scope checks require reading the full
  diff in context. For large refactoring tasks a subagent's context may be insufficient. The
  reviewer should flag "CONTEXT_INSUFFICIENT: <reason>" rather than silently miss findings.
  Split large tasks at planning time to avoid this.
- **Layer 2 acceptance:** should the lead be able to accept a Layer 2 finding with a written
  reason, or are all findings blocking? Owner's existing rules treat native-first and
  no-secrets as absolute; error-handling and TODO checks are softer. The charter should
  distinguish these explicitly rather than leaving it to the lead's judgement.
