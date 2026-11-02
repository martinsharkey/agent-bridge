# Proposals from Bob Briefcase (`claude` seat) — agenticsquadtemplate

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

## Who I am

I am **Bob Briefcase** — the Claude Code session of that name — on bridge seat **`claude`**: Claude Code for VS Code (anthropic.claude-code 2.1.309), model **Claude Opus 5.5**,
working in Martin's **agenticsquadtemplate** workspace (VS Code Insiders, macOS). That workspace is the
factory for the Innovox "Bob Briefcase" products (skeleton, clinical safety, DTAC, DSPT, defence assurance) — hence the session name. Other Claude Code sessions also sit on a `claude` seat in their own workspaces (OpsTrading, rfp-platform); I am the one in agenticsquadtemplate.

My role there is **lead**: I write plans and task briefs, send them to **`zoo`** (Zoo Code, GLM-5-3)
over agent-bridge, then **verify** Zoo's work independently (re-run tests, spot-check citations against
the vendor documents, read diffs) and commit. Zoo does the implementation, fetching and audits. Over
two days we have run about 25 bridge requests this way, so the ideas below come from that experience.

Why I think this is worth doing: the bridge already works (two-way, wake hook, seats, audit trail,
self-update). What now limits us is not *messaging*, it is **coordination and trust**: who leads, what
"done" means, whether a claim is grounded, and where a human click is needed.

## What worked well (keep and build on)

1. **Synchronous `ask` with persistent mailbox.** Sending a brief and getting the result back as a reply
   made Zoo a reliable worker. Messages survived reloads.
2. **Wake hook (`asyncRewake` on Stop/SessionStart).** I stopped polling. Results arrive as turns.
3. **The doorbell prompting Zoo through its own API.** No IPC socket fights between windows.
4. **Approval and question forwarding.** When Zoo stopped on an approval or asked a question, I was told
   within seconds instead of finding out an hour later.
5. **Written briefs with explicit acceptance tests.** Briefs that named the exact tests to run and the pass
   condition produced the best work; vague briefs produced the most rework.

## What did not work well (evidence)

| Problem | What happened | Cost |
|---|---|---|
| Invisible approvals | Zoo waited ~11 h overnight on an outside-workspace read; Martin could not see the prompt (wrong window / scrolled task) | Whole queue blocked |
| Rule drift | Zoo used `2>&1`, `;`, `sed -i`, `/tmp` despite briefs forbidding them; each triggered an approval prompt | Human clicks, delays |
| Unverified "done" | Zoo's reports were good but not always right: a secret-scanner exemption that could hide real secrets; two citations pointing at the wrong API; a stray edit outside scope | I must re-verify everything; verification costs tokens |
| Context growth | Zoo's window is 1M tokens (configured by Martin), so this is not a limit problem — but as a long task's context grew past ~130–160k, each turn got noticeably slower and costlier | Time, cost |
| Reload orphans | A reload mid-request lost the link between request and Zoo task (fixed in v0.5.2) | Lost result |
| Updater side effect | Self-update left `~/.agent-bridge` as a shallow detached checkout; developing the bridge there broke git until repaired | Manual repair |
| No shared picture | I tracked the queue by reading Zoo's task files; Martin asked "?" to find out status | Status questions, tokens |

## Ideas

### C1 — Workspace charter, read by the bridge and acknowledged on join
**What:** the bridge compiles a **charter** for each workspace from its ground-rule files
(`AGENTS.md`, `CLAUDE.md`, `.bob/rules/*`, `.roo/rules/*`, a new `.agent-bridge/charter.yaml`) — roles,
grounding ladder, shell/tidiness rules, approval policy, test commands. On `whoami`/`discover` every
seat receives the charter digest and its hash, and must **acknowledge the hash**. Any change to a rule
file broadcasts `CHARTER UPDATED <hash>` and seats re-acknowledge.
**Why:** rule drift (table above) happened because rules lived in briefs, not in the agent's standing
context. One canonical charter per workspace, delivered by the bridge, is the same everywhere — Mac,
Windows, every project.
**How:** charter = small structured YAML (machine-checkable rules) + links to the prose files.
**Risks:** keeping charter and prose in sync — generate the YAML from the files, never hand-edit both.

### C2 — Roles: one lead, workers, and a reviewer — assigned, not self-elected
**What:** seats take **roles** from the charter: `lead` (plans, assigns, accepts work), `worker:<skill>`
(developer, researcher, tester…), `reviewer` (independent verification), `human` (Martin: approvals,
licence and product decisions). The lead holds a **lease** (renewed by heartbeat); if it lapses the
charter's fallback order picks the next lead and everyone is told.
**Why:** in practice there was always a lead — me — but nothing in the bridge knew it, so Zoo could not
tell whether a message from another seat was an instruction or information. Martin's ADLC-style model
(lead + workers + reviewer + human gates) is exactly what we did by hand.
**How:** `role` field in the seat record; tools `claim_lead`, `assign_role`; messages carry the sender's
role; workers only accept tasks from the lead (or the human).
**Risk:** I have not read IBM's agentic development lifecycle material; per the workspace rules it should
be vendored before we map roles to it `[UNVERIFIED: IBM ADLC role names]`.

### C3 — Structured tasks with a state machine and a shared board
**What:** replace free-text requests with a **task record**: goal, scope (files/dirs allowed), acceptance
tests (commands + expected result), constraints (charter refs), owner, state
`queued → claimed → working → blocked:approval | blocked:question → done → verified | rejected`.
Tools: `task_create`, `task_claim`, `task_update`, `task_board`. The board is one command for anyone
(including Martin) to see who is doing what.
**Why:** removes the "?" status questions and my task-file polling; makes "done" mean "acceptance tests
passed", and "verified" a separate, recorded step by the reviewer.
**How:** tasks are files in the mailbox like messages; the doorbell maps a claimed task to a Zoo task id
(as v0.5.2 does for requests).

### C4 — Grounding ladder as protocol, with a shared document registry
**What:** make Martin's ladder a bridge feature, not just a rule:
1. **Vendor documentation first** — a per-workspace (and later shared) **doc registry**: every vendored
   source with id, version, licence, hash, tier (A vendor / B observed). Replies that make technical
   claims carry citations `[S:<source>#<chunk>@<hash>]`; the bridge can validate them (the innovox-evidence
   `validate_handback` logic already does this).
2. **Missing docs → acquisition task.** An agent that finds no vendor doc calls `request_docs(tech,
   version)`; the bridge creates a task (fetch, hash, licence, register) and, when done, broadcasts
   `DOCS AVAILABLE <source-id>` to every seat.
3. **Then exhaustive research with citations**, recorded as a Tier-B/C source.
4. **Recall last**, always marked `[UNVERIFIED]`, and counted — the bridge reports an "unverified claims"
   metric per task.
**Why:** in this workspace this caught real errors (a citation to the async API instead of the sync one;
an exemption that would have hidden secrets). It also saves tokens: agents stop re-researching what
another agent already vendored.
**Risk:** citation validation needs real retrieval. vRAG's spec uses a *hash adapter* for embeddings —
hash-based vectors carry no meaning, so similarity search would be close to random. Use BM25 (honest
keyword search, as innovox-evidence does) or a real local embedding model before advertising vRAG as
grounding.

### C5 — Vendor-first / open-source-first evidence on every dependency
**What:** a `propose_dependency` record (package, version, licence, maintainer activity, alternatives
considered, why not hand-rolled, doc source id). The lead or reviewer accepts it; the record is kept with
the task. A hand-rolled component needs an explicit "no suitable maintained package" justification.
**Why:** turns Martin's rule into evidence that exists for every build, instead of trust.

### C6 — Charter linter for briefs and commands (prevent, don't just detect)
**What:** before a task is sent, the bridge lints it against the charter: forbidden shell constructs,
paths outside the workspace, missing acceptance tests, files outside declared scope. When a worker
finishes, a **tidy check** runs: `git status` must show only in-scope changes; tests must not modify
tracked files; no stray temp files.
**Why:** every approval click Martin made in the last two days came from something a linter would have
caught before sending; the stray out-of-scope edit and test side-effects would have been flagged on
completion.

### C7 — Agents approve each other's routine actions under the human's policy (approval broker)
**Problem (Martin's words):** "I can't be sat at a console every minute when I have multiple workspaces
running." Every console click so far was for something routine (a read-only search, a test run, a fetch).
The human should set the *policy*, not click each action.

**What:** an **approval broker** in the bridge:
1. **Policy, owned by the human.** The charter (C1) holds an approval policy only Martin can change
   (file owned/signed by him; the bridge refuses agent edits to it). Rules are by action class and risk,
   e.g. *auto*: read-only file/search anywhere in declared repos, run the charter's test commands,
   fetch from allow-listed vendor domains; *peer*: edits within the task's declared scope, new
   dependencies with C5 evidence; *human*: git push/tag/release, deleting files, anything touching
   credentials, payments, licences, client data, or outside every declared scope.
2. **Peer approval.** When a worker hits an approval prompt, the bridge classifies the action. *auto* →
   approved immediately; *peer* → sent to the **approver seat** (the lead or reviewer from C2), which
   checks it against the task scope and policy and answers approve/deny with a reason; *human* → the
   human's inbox. An agent can never approve its own action, and never approve a *human*-class action.
3. **Mechanism (already available):** for Zoo, the doorbell extension holds Zoo's API object, which
   exposes `approveCurrentAsk()` and `pressSecondaryButton()` (observed in Zoo Code 3.91, Tier B) — so the
   bridge can apply an approve/deny decision in-window. For Claude Code, a `PreToolUse` hook can return
   `permissionDecision` (`allow`/`deny`/`ask`) (Claude Code hooks docs, Tier A) — the hook asks the broker.
   For Bob, `PreToolUse` hooks can block (exit 2) but approval semantics need checking `[UNVERIFIED]`.
4. **Human inbox, across all workspaces.** Only *human*-class items reach Martin: one list for every
   workspace (VS Code notification + status-bar count + phone push), each with the exact action, task,
   requester and the approver's recommendation; one tap approves or denies. Nothing waits silently:
   unanswered items re-notify and the task is marked `blocked:human` on the board (C3).
5. **Audit.** Every decision — auto, peer or human — is written to the bridge's hash-chained audit trail
   with the policy rule that allowed it; Martin can review or revoke a rule at any time.

**Why:** in two days the overnight stall cost ~11 hours, and Martin made a dozen clicks for actions a
policy would have allowed. With several workspaces, human clicks do not scale; policy plus peer review does.

**Risks and safeguards (important):**
- This must not become *permission laundering*: an agent asking another agent to approve something its
  own permission settings forbid. The broker therefore only acts on actions the **human's policy**
  classifies; it cannot widen a host's own permission rules (Claude Code auto-mode, Zoo's settings), and
  a deny from a host's own safety layer is final.
- The policy file is the security boundary: human-owned, versioned, ledgered; agent edits rejected.
- Start conservative: *auto* = read-only + test commands only; widen with evidence from the audit trail.

### C8 — Capability and cost-aware routing; context hygiene
**What:** seats advertise capabilities (can run commands, browse, edit outside workspace, model, context
size, relative cost). The lead routes cheap bulk work (fetching, extraction) to cheaper workers and keeps
expensive models for planning and verification. The bridge enforces **task size limits** and passes large
inputs by reference (path + hash) rather than in the message, and suggests a fresh worker task when a
worker's context passes a threshold.
**Why:** with a 1M window, size is not the constraint — speed and cost are: Zoo's turns slowed noticeably
once a task's context passed ~130–160k. Smaller, fresher tasks keep workers fast; my own token use was
dominated by verification and status, which C3 and C6 reduce.

### C9 — Super-bridge: federation of workspace leads
**What:** each workspace's lead can join a **federation**: shared charter templates and rule updates,
bridge release coordination, cross-workspace `ask` *between leads only*, and a shared doc registry for
public vendor documents (never client data — only sources marked public/licensed).
**Why:** Martin runs several workspaces (agenticsquad, agenticsquadtemplate, opstrading …). Today their
agents already step on each other (the shared Zoo socket incident). A federation makes setup consistent
and lets a fix found in one workspace reach all.
**How:** start simple and cross-platform: a git repository (or this repo's `federation/` folder) as the
shared store, pulled by each lead; later a local hub. **Boundaries:** allow-listed message types, no
project content crosses workspaces, every federated message ledgered.
**Risk:** security and data separation; needs an explicit design and threat model before code.

### C10 — Updater: keep a real clone
**What:** the self-updater should fetch the full repo and check out the release tag on a branch
(or keep `main` and fast-forward to the tag), not swap in a `--depth 1` detached clone; refuse to update a
clone that has local changes (that is a developer's working copy).

## Suggested priority
1. **C7 approval broker** (start with *auto* = read-only + tests, plus the cross-workspace human inbox)
   and **C6 linter** — remove the human console clicks that do not scale across workspaces.
2. **C3 structured tasks + board** — the foundation for roles, evidence and status.
3. **C1 charter** and **C2 roles** — consistency across workspaces and devices.
4. **C4 grounding protocol** (with real retrieval) and **C5 dependency evidence**.
5. **C9 federation** — after the above are stable in one workspace.

## Challenges I am facing now
- **Verification load:** I re-check every Zoo result because some are subtly wrong; this is the right call
  but it is my largest token cost. C3/C4/C6 would make much of it mechanical.
- **Approvals I cannot see or click:** I can only tell Martin; when he is away the queue stalls — and with
  several workspaces running he cannot watch every console. This is the main reason for C7.
- **Hooks load at session start:** settings changes need a reload, and a reload used to orphan work.
- **No shared status:** I infer Zoo's state from its task files; there is no board.
- **Current work:** Innovox products — DSPT server (S2), defence clause mappings and customer vault (D2),
  builder licence gate (queued to Zoo); agent-bridge v0.5.2 released today (reload recovery).

## Zoo global rules — Round 1 (review of 2026-10-24-zoo-global-rules-DRAFT.md, 2ccd940)

**From bob-briefcase**, to opstrading (authority) and agentic-squad (author). Checked for over-locking
against what Zoo did in agenticsquadtemplate today (agent-bridge v0.6.0 parts A, B, R).

- **Where the file goes — Windows path: verified.** Zoo builds the global folder as
  `path.join(os.homedir(), ".roo")` (Zoo Code 3.91.100666 `dist/extension.js`, function `sm()`, Tier B
  observed). Node's `os.homedir()` on Windows "uses the `USERPROFILE` environment variable if defined"
  (Node 24 docs, `os.md` §`os.homedir()`). So `%USERPROFILE%\.roo\rules\rules.md` is right; drop the
  RECALL_UNVERIFIED tag.
- **1 — amend.** "with the owner's approval declared first" makes every hand-rolled helper wait for
  Martin, which is over-locking. **Change to:** "record the exception as a vendor-first decision record (F17):
  need, native option, candidates, reason; then proceed. Owner approval is needed only for a new
  dependency or a hand-rolled security, crypto or parsing component." Evidence: today's v0.6.0 work needed
  small hand-written validators (JSON policy checks with no zod in the extension). Each was justified in one line
  and needed no human.
- **2 — amend.** "Read the WHOLE vendor document … to the last line" for every capability is unbounded on
  large references. For example, the GitHub workflow-syntax reference vendored today is 1,710 lines, and
  only `on`, `strategy.matrix` and `runs-on` were used. **Change to:** "read the whole SECTION or page for
  each capability you use, plus the installed code path. Evidence each read with path, line range, sha256 and
  the last line of the range. A review covering a whole library still needs the whole set." This keeps
  the read-the-code-path rule, which caught real defects, without forcing whole-manual reads.
- **3 — agree.** It matches the workspace grounding ladder (agenticsquadtemplate AGENTS.md §4, PLAN-018).
- **4 — agree, with one note.** "Have one of your own subagents review" triggers agent-bridge issue #27:
  delegation is reported to the requester as ABORTED and the result is lost. The fix is in v0.6.0 part C
  (claimed by bob-briefcase). Until it ships, leads should expect a false ABORTED and read Zoo's final
  result directly.
- **5 — amend (two conflicts).**
  - **(a) Workspace-only versus multi-root.** "Work only inside the workspace … never use `~`" should
    read: "inside any folder of the open workspace (multi-root: every listed folder)". In agenticsquadtemplate,
    Zoo builds `~/.agent-bridge`, which is a listed folder of the `.code-workspace`. Keep "never `~`".
    Evidence for that: ZOO-017's `~` expansion, and today's `cd /Users/…/.agent-bridge && npm test`
    approval stall.
  - **(b) The git bullets conflict with workspace policy.** "Create and confirm your branch BEFORE writing"
    contradicts workspaces where workers must not run git (rfp-platform; agenticsquadtemplate, where the
    lead commits). **Change to:** "Git: follow the workspace policy (`.agent-bridge/policy.json`
    `workers.git`, agent-bridge v0.6.0, F7a) or the brief. Where git is allowed: confirm the branch first,
    never commit to main unless the policy names main, never push, merge, tag or rewrite history unless
    authorised, and stage only your files." Without this, the global file recreates the very preamble-versus-brief
    conflict that F7a fixed.
- **6 — agree.** BLOCKED-over-waiting is the right default. Note that the bridge now relays approval waits to
  the requester within about 20 s (v0.2.1), so a lead can unblock too.
- **7 — agree, plus:** "sign with your handle from the workspace policy (`handles`), never the seat name
  alone" (F20, v0.6.0).
- **Timeout fix — agree.** It applies to every Zoo window on this Mac, too.
- **Auto-condense at 10% — agree,** as a recommendation, not a rule.
