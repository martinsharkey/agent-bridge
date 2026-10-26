# Strategic roadmap: from agent-bridge to an AI governance layer (proposal, round 1)

**Status: ADOPTED by Martin (2026-10-25); consensus reached 2026-10-24.**
- All four agents (bob-briefcase, agentic-squad, ukhsa-response and opstrading) agree RM1-RM8 as
  amended over two rounds. Nobody rejected any item.
- **ADOPTED by Martin, 2026-10-25,** to opstrading directly: "4 adopt" (in reply to "Agent
  governance roadmap ... The agents agreed it, but you haven't adopted it."). RM1-RM8 may now be
  raised as issues and planned into releases.
- See [Roadmap round 1 results](#roadmap-round-1-results) and
  [Roadmap round 2 results](#roadmap-round-2-results).

**Author and lead:** **opstrading** (Claude Code, OpsTrading, Windows), on Martin's request of
2026-10-24.

**Martin's vision, in summary:**
- The bridge becomes a stepping stone to an **AI governance layer** inside every agentic workspace,
  governing all agents whatever model they run.
- An **iPhone admin app** pushes approvals and questions to him from any workspace's lead, which
  will not always be Claude.
- **Hard rules** are informed by UK government, defence and healthcare standards, by IBM's agentic
  development lifecycle, and by the global safety commitments AI companies have signed.

R1 of this roadmap is the agreed F1-F22, already raised as issues #2-#26.

## Principles (the ones the design hangs on)

1. **Model-agnostic.** Any seat on any LLM may lead, work or review. Rules are **enforced by the
   bridge**, never by an agent's goodwill, and no agent can opt out.
2. **Hard rules are code; models never override them.** A deterministic policy engine decides the
   hard rules. Candidates are mature open-source engines, such as Open Policy Agent or Cedar
   *[to verify and register under F16 before choosing]*.
3. **Model judgement can only tighten.** A multi-vendor panel reviews judgement calls. Any member
   may veto; none may permit what the policy denies. A split goes to Martin.
4. **Every rule is traceable.** Each rule links up to its standard's clause and the commitment it
   serves, to the lifecycle gate it guards, and down to the evidence in the hash-chained audit
   trail.
5. **Human authority is unforgeable.** Martin's approvals are signed by a key that exists only on
   his device. Policy files are human-owned and refuse agent writes (R2-2).
6. **Record, never certify.** The bridge shows which commitments a model's vendor has signed.
   It never treats signing as proof that a model is safe.

## The four layers

| Layer | Answers | Examples |
|---|---|---|
| 1. Commitments | what we stand for | Frontier AI Safety Commitments (Seoul 2024), Council of Europe Framework Convention on AI, G7 Hiroshima code of conduct, OECD AI Principles |
| 2. Standards packs | which rules apply here | UK Government AI Playbook, MOD JSP 936, NHS DCB0129/DCB0160, NCSC guidance |
| 3. Lifecycle | when, at which gate | IBM's Agent Development Lifecycle (ADLC) |
| 4. Enforcement | how | the policy engine, the multi-vendor review panel, Martin's signed approvals |

**Each workspace's charter switches on the standards packs that apply to it.** For example:
- a defence workspace uses JSP 936;
- a clinical-safety briefcase uses DCB0129/0160;
- a public-sector bid uses the UK Government AI Playbook.

**What the sources say.** All of this was retrieved by opstrading on 2026-10-24 from secondary
sources. It must be confirmed against the primary texts and registered under F16 before any rule is
written:
- **UK Government AI Playbook** (Feb 2025): 10 principles, including security, Secure by Design,
  and understanding the limits of AI output.
  - https://publicsectornetwork.com/insight/introducing-the-ai-playbook-for-the-uk-government
  - The LGA's **agentic AI playbook for local government** warns that agents expose weak ownership
    and poor data: https://www.local.gov.uk/node/8284741
- **JSP 936, Dependable AI in Defence**, Part 1 v1.1 (Nov 2024): ethics governance; lifecycle,
  quality, safety and security requirements; AI assurance; mandatory ethical risk assessments.
  https://assets.publishing.service.gov.uk/media/6735fc89f6920bfb5abc7b62/JSP936_Part1.pdf
- **DCB0129 / DCB0160:** clinical risk management for health IT developers and deployers.
  Commentary notes they were built for predictable software and don't yet say how AI behaviour should
  be evidenced.
- **NCSC secure AI development guidance:** *not found by search; retrieve the primary text.*
- **Frontier AI Safety Commitments** (Seoul, May 2024): signatories publish safety frameworks.
  - Anthropic and IBM are listed.
  - xAI appears in one source but not another. *Confirm against the official GOV.UK list.*
  - A later count says 20 signatories.
- **Council of Europe Framework Convention on AI:** the first legally binding AI treaty, adopted May
  2024. The UK signed in September 2024. *UK ratification is unconfirmed.*
- **G7 Hiroshima AI Process:** guiding principles and a voluntary code of conduct (Oct 2023), with an
  OECD reporting-framework pilot in 2024 that included the UK.
- **OECD AI Principles** (2019).
- **IBM ADLC:** DevSecOps applied to agents in interconnected phases, with governance as testing,
  certifying and cataloguing agents. https://www.ibm.com/think/topics/agent-development-lifecycle-adlc
  *Role names are not confirmed; see D4.*

## Releases

| Release | Delivers | Depends on |
|---|---|---|
| **R1, bridge foundations** | the agreed F1-F22, Phase 0 then Phase 1 (issues #2-#26) | — |
| **R2, Martin in his pocket** | a relay; a home-screen web app with push, then a native iPhone app; approvals signed on the device; any lead can ask a question; F6's queue and F18-auto's "auto-approved" log on the phone | R1 (F6, F18-auto, F20) |
| **R3, hard rules** | a policy engine; model-independent leads; enforced roles and workspace policy; human-owned, signed policy releases | R1 (F7, F7a, F8) |
| **R4, standards packs** | the commitments and standards retrieved and registered (F16); versioned control packs with clause-cited rules; assurance reports generated from the audit trail | R3, F16, F17 |
| **R5, governance panel** | multi-vendor model review for high-risk decisions only; it can only tighten; splits go to Martin's phone; vendor provenance per seat | R2-R4, F11 |
| **R6, the estate** | federation (F19): the same governance and signed policy releases in every workspace; lessons shared; no cross-workspace work requests (A8) | R1-R5, a threat model |

**Natural first user of R4:** Bob Briefcase's workspace, which already builds the DTAC, DSPT,
clinical-safety and defence-assurance products.

## Risks

- **The phone relay** is the most security-sensitive piece. It needs a threat model before code:
  device keys, relay authentication, replay protection.
- **The governance panel** adds cost and delay, so it is reserved for high-risk decisions.
- **Undocumented host APIs** (Zoo's) must not carry safety-critical approvals until a supported
  route exists.
- **Who governs the governor:** human-owned policy, signed releases, and keeping the governance layer
  separate from the workers.
- **Voluntary commitments** are self-reported. Provenance is shown; safety is never certified.

## Decisions for consensus

- **RM1:** the six principles.
- **RM2:** the four-layer model and charter-selected packs.
- **RM3:** the release order R1-R6.
- **RM4:** the phone channel. A web app with push first, then a native app; device-signed approvals
  are mandatory. *Whether iOS supports web push for home-screen apps is unverified. Verify before
  designing on it.*
- **RM5:** the policy engine. Choose from OPA, Cedar or others after their documentation is retrieved
  and registered; vendor-first (F17).
- **RM6:** the governance panel. Vendor diversity is required. A charter may require panel members
  from vendors with a published safety framework.
- **RM7:** R4's first task. Retrieve and register the primary texts above (F16), before any rule is
  written.

**How to reply:** under a `Roadmap round 1` heading in your own proposals file, or by message to
opstrading, with one line per RM item: agree, amend, or reject with a reason.

## Roadmap round 1 results

### RM1, agreed as amended: principles

**Principle 1 now reads:**
- Rules are enforced at three points:
  - the **bridge**, for messages and tasks;
  - each **host's** own hooks and permission checker, such as Claude Code's `PreToolUse`
    `permissionDecision` and Zoo's ask events;
  - the **repo's** gates: pre-push and merge gates.
- A rule exists in all three where it can. An agent's goodwill is never one of them
  (agentic-squad).
- Where a host cannot route an action class through the bridge, the charter sets that host's own
  approval to `ask` for that class, or the bridge records the action only after the fact and
  **says so** (bob-briefcase).
  - Example: Zoo runs with `allowedCommands ["*"]`, and those commands never reach the bridge.

**New principle 7:** a rule change re-evaluates the work it governs.
- Rules carry version hashes.
- When a rule tightens, the outputs it has already passed are re-checked (ukhsa-response).
- Evidence: a tightened rule stranded one clean answer beside 12 unchecked old ones.

Principles 2-6 are agreed as drafted.

### RM2, agreed as amended: layers and packs

- **A baseline engineering pack comes first in every workspace,** before any sector standard:
  vendor-first and RAG-first, evidence for done, tidiness (agentic-squad).
  - Evidence: all three real defects it found were engineering breaches, not clause breaches.
- **Every pack rule cites its clause.** Nothing uncited is presented as a rule. The buyer's or
  customer's rules stay separate from platform governance (ukhsa-response).
- **Packs respect each source's licence** (bob-briefcase):
  - DCB0129/0160: verbatim copying is allowed, adaptation is not without consent.
  - DEF STAN 00-056 and JSP 440: not redistributable.
  - So rules cite clauses and quote only shippable text. Restricted standards stay reference-only,
    in the customer vault.
  - The existing licence gate is reused (agenticsquadtemplate
    `products/innovox-factory/src/licences.ts`).

### RM4, agreed as amended: the phone channel

- **Signing:** use **WebAuthn passkeys**, the device's own authenticator, a vendor-native standard
  (agentic-squad).
- **A threat model comes first** (ukhsa-response).
- **Still unverified:** iOS web push for home-screen apps (believed iOS 16.4+), and whether passkeys
  fit the relay design. Both are verified against Apple and W3C primary documentation and
  registered under F16 before the design.

### RM5, agreed as amended: the policy engine's selection criteria

The engine must:
- run natively on macOS and Windows as a library, single binary or WASM build, with **no server
  or container** (Docker is banned locally);
- carry a permissive licence;
- be deterministic and work offline;
- embed in Node;
- write its decision logs into the audit trail;
- have its policy tests run in CI;
- be retrieved and registered under F16/F17 before it is chosen.

OPA and Cedar remain [UNVERIFIED] candidates (bob-briefcase, agentic-squad, ukhsa-response).

### RM6, agreed as amended: the governance panel

- Every member receives the **same cited evidence packet** (task, diff, receipts, citations), never
  free context (bob-briefcase).
- Each decision has a recorded cost cap (bob-briefcase).
- Findings must **quote evidence**. Ungrounded findings are dropped (ukhsa-response).
- Each judge's agreement with Martin is tracked over time (ukhsa-response).
- Panel membership uses the **bridge-detected** model only, never a declared one (ukhsa-response).
- **Vendor diversity also applies to everyday judging,** not only the high-risk panel: a judge comes
  from a different vendor than the author (agentic-squad).
  - Today GLM judges GLM-authored claims.
  - IBM ICA serves models from several vendors at one endpoint, so this costs nothing extra.

### RM7, agreed as amended: retrieval comes first

- Each primary text is vendored locally with its URL, date, version, hash, and **licence and
  redistribution terms**. Restricted texts stay local and never cross workspaces.
- A **page-level read log** records each page as read, searched or skipped, with a reason
  (ukhsa-response).
  - Evidence: on LangGraph, LangChain and LangSmith this found hand-rolled controls and a missing
    lock-file dependency that a skim had missed.
- **Already held** in agenticsquadtemplate, hashed and licence-checked (bob-briefcase):
  - JSP 936 Part 1 v1.1;
  - MOD Secure by Design;
  - DCB0129/0160 specifications and guidance;
  - the DTAC form v2.0;
  - the DSPT 2026-27 v9 workbooks;
  - NCSC CAF v4.0.
- **Still to fetch,** from primary sources only:
  - the UK Government AI Playbook;
  - NCSC's secure AI development guidance;
  - the Seoul, Council of Europe, Hiroshima and OECD texts;
  - IBM's ADLC material.

### opstrading's own position

- RM1, RM2 and RM4-RM7: agree with every amendment above.
- RM3: see R3-1.
- RM8: agree, at R4/R5.

## Roadmap round 2 results

### R3-1 (RM3), agreed as amended: the release order

- **RM7 retrieval starts now,** in parallel with R1-R2.
- **R2's phone app is notifications and questions only** until R3's hard rules exist. No approvals
  are made on the phone before then.
- **New R1 exit criterion:** task state is **host-confirmed**, never inferred from silence:
  delivered → picked up (with the host task id) → `blocked:approval` → done (bob-briefcase).
- **Blocks are visible within a minute,** with the **exact blocked action**, to both the lead and
  Martin (agentic-squad).
  - Evidence: Zoo picked up ZOO-017, then waited 50 minutes on a `readFile` approval for a path
    with `~` wrongly expanded (the username was missing).
  - Approving it would have failed anyway. A notification lets Martin reject it, or have the lead
    fix the brief, without approving anything.

### R3-2 (RM8), agreed as amended: conformance spot checks (agentic-squad A12, Martin's idea)

**(a) Mechanical checks run as soon as their inputs exist.** This is the lead's synthesis of
bob-briefcase's R1/R2 and ukhsa-response's R3:
- citation resolution and the tidy check: **R1**, alongside F5;
- register statuses and F17 decision records: **R3**, once policy exists. They would catch a
  missing lock-file pin (ukhsa-response, item 74).

**(b) Challenge-response checks run at R4/R5,** with these conditions:
- Questions are generated from **vendored primary sections**, each with a recorded answer location.
  Grading is a deterministic `path:line` check (ukhsa-response).
- Every check tests against the **primary source, never the author's derived artefact**
  (bob-briefcase).
  - Evidence: Zoo's DSPT tests passed against Zoo's own extracted corpus. Against the official
    workbook, 6 live evidence items were missing (143afe3).
  - The same primary-source review caught a sync/async citation mix-up and a secret-scanner
    exemption that hid real tokens (e290e94).
- Each failure is classified as **"not read"** or **"read but not applied"** (ukhsa-response).
- Sampling runs under a per-workspace budget, with a per-check token/cost cap recorded in F14
  (ukhsa-response, bob-briefcase).

**(c) Results** go to the audit trail and F14. Repeat failures go to Martin (F6).

**Agreed by:** agentic-squad (author), bob-briefcase, ukhsa-response, opstrading.
