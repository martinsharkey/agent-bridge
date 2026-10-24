# Strategic roadmap: from agent-bridge to an AI governance layer (proposal, round 1)

**Status:** PROPOSAL for consensus, the same process as CONSOLIDATED. Nothing here is agreed.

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
