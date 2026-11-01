# Prose & Bid Audit Module — Requirements Specification

_As of 6 October 2026. Companion design: [hld.md](hld.md)._

## Purpose and scope

The module audits a document, book or voice transcript against professional editing standards, then checks bid answers against the buyer's own questions, limits and scoring criteria. It reports findings with quoted evidence and suggests changes. It never rewrites submitted content without a writer accepting the change.

**In scope:** Markdown, DOCX and plain-text input; voice transcripts; single answers and whole bids.

**Out of scope:** typesetting, pricing schedules and legal sign-off.

**How to read each requirement**

| Field | Meaning |
| --- | --- |
| ID | `AUD-` = general prose audit, `BID-` = bid-specific, `NFR-` = non-functional |
| Priority | MoSCoW: Must, Should, Could, Won't (this release) |
| Type | **D** = deterministic (code or rules, same result every run); **L** = LLM-judged (scored against a rubric, quote required) |
| Acceptance | How a tester proves the requirement is met |

Every check runs in a fixed order: transcript normalisation first, then deterministic checks, then LLM checks, which receive the deterministic findings so they don't flag the same issues twice.

## General prose audit requirements

These 34 requirements apply to any document type. Thresholds (e.g. 35 words, 15%) are defaults, overridden per document profile (NFR-04).

### Transcript normalisation (AUD-NORM)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| AUD-NORM-01 | Remove disfluencies (um, uh, you know), false starts and immediate word repeats | Must | D | 20 planted disfluencies in a test transcript: at least 19 removed, no content words removed |
| AUD-NORM-02 | Correct likely mis-heard words (e.g. pros/prose) using surrounding context and the project glossary | Must | L | Each correction is logged with original, replacement and reason; 90% match a human reviewer on a test set |
| AUD-NORM-03 | Restore sentence boundaries and punctuation in run-on speech-to-text output | Should | L | Average sentence length on the test transcript lands within 20% of the human-edited version |
| AUD-NORM-04 | Keep the original text and a change log so every edit can be audited and reversed | Must | D | Original is recoverable byte-for-byte from output plus log |

### Structure (AUD-STR)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| AUD-STR-01 | Build a heading tree and flag skipped levels and empty sections | Must | D | Planted H1→H3 skip and empty section are both reported |
| AUD-STR-02 | Check required sections against the document-type template | Must | D | Removing a required section produces a blocker finding naming it |
| AUD-STR-03 | Flag sections whose length deviates from the profile's expected proportion by more than 50% | Should | D | Report shows words per section and flags the outliers |
| AUD-STR-04 | Detect sections that duplicate each other (embedding similarity above a set threshold) | Should | D | Two near-identical planted sections are flagged as a pair |
| AUD-STR-05 | Summarise each section in one sentence and judge whether the sequence builds logically | Should | L | Output lists each section's summary and any ordering issue, quoting the text |

### Line editing (AUD-LINE)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| AUD-LINE-01 | Report readability scores (Flesch Reading Ease, Gunning Fog) per section and document | Must | D | Scores match a reference implementation within ±1 |
| AUD-LINE-02 | Flag sentences over 35 words | Must | D | All planted long sentences flagged with location |
| AUD-LINE-03 | Flag filler and padding phrases from a maintained list (e.g. "in order to", "it is important to note") | Must | D | Every listed phrase in the test text is flagged with a shorter alternative |
| AUD-LINE-04 | Flag passive voice and report the passive share per section; warn above 15% | Must | D | Count matches `retext-passive` on the same text |
| AUD-LINE-05 | Flag clichés, weasel words and AI-isms from maintained lists | Must | D | Every listed term in the test text is flagged |
| AUD-LINE-06 | Flag words or phrases repeated within a 100-word window, excluding glossary terms | Must | D | Planted repeats flagged; glossary terms not flagged |
| AUD-LINE-07 | Measure sentence-length variation and flag passages with too little variety | Could | D | A passage of ten 12-word sentences is flagged |
| AUD-LINE-08 | Score tone against the profile's target (e.g. confident, formal, first-person plural) | Must | L | Every tone finding quotes the passage and names the target it misses |
| AUD-LINE-09 | Score the transition between each pair of paragraphs and flag abrupt jumps | Should | L | Each flagged break names the two paragraphs and suggests a bridging sentence |
| AUD-LINE-10 | Suggest rewrites for flagged sentences without changing their meaning | Should | L | A reviewer judges at least 90% of a sample of rewrites to keep the original meaning |

### Copy editing (AUD-COPY)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| AUD-COPY-01 | Spell-check against the profile's locale (en-GB default) plus the project glossary | Must | D | Planted misspellings flagged; glossary terms not flagged |
| AUD-COPY-02 | Flag mixed spelling variants within a document (organisation/organization, email/e-mail) | Must | D | 5 planted variant pairs all reported with locations |
| AUD-COPY-03 | Flag inconsistent capitalisation of the same term | Must | D | "Data Lake" and "data lake" in one document are reported as a pair |
| AUD-COPY-04 | Extract names, dates and figures and flag contradictions between them | Must | L + D | LLM extracts; code compares; £2m vs £2.5m for the same item is flagged |
| AUD-COPY-05 | Apply house style rules from a config file (number style, Oxford comma, date format) | Should | D | Each rule has a passing and failing test case |
| AUD-COPY-06 | Flag inconsistent number and unit formats (10% vs ten per cent, 5k vs 5,000) | Should | D | Planted inconsistencies reported |

### Proofreading (AUD-PROOF)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| AUD-PROOF-01 | Flag doubled words, double spaces and missing spaces after punctuation | Must | D | All planted cases flagged |
| AUD-PROOF-02 | Flag unmatched quotes, brackets and Markdown markers | Must | D | All planted cases flagged |
| AUD-PROOF-03 | Flag leftover placeholders (`{{...}}`, TBC, TODO, [INSERT]) as blockers | Must | D | Any placeholder fails the audit |
| AUD-PROOF-04 | Check cross-references, figure and table numbering resolve and run in order | Must | D | "See Section 4.2" with no 4.2 is flagged |
| AUD-PROOF-05 | Flag inconsistent heading and list formatting | Could | D | Mixed bullet styles in one list are flagged |

### Reporting (AUD-RPT)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| AUD-RPT-01 | Return every finding in one shape: layer, rule ID, severity, location, quoted evidence, suggestion, source (D or L) | Must | D | Output validates against the published JSON schema |
| AUD-RPT-02 | Reject any LLM finding whose quoted evidence is not found word-for-word in the text | Must | D | A finding with an invented quote is dropped and logged |
| AUD-RPT-03 | Produce a scorecard: score per layer, counts by severity, pass/fail against the profile | Must | D | Scorecard renders for a sample document |
| AUD-RPT-04 | Produce an annotated copy of the document with findings shown inline | Should | D | Each finding appears at its location in the annotated output |

## Bid-writing requirements

These 26 requirements measure each answer against what this buyer asked for, not a general standard. They depend on a **bid profile** built from the tender documents: questions, word or page limits, mandatory requirements, evaluation criteria and score descriptors, win themes and the approved fact bank.

### Tender ingestion and compliance (BID-CMP)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-CMP-01 | Parse the tender into a compliance matrix: question ID, question text, word/page limit, weighting, mandatory flags | Must | L + D | Matrix for a sample tender matches a human-built one for at least 95% of rows; a human confirms it before use |
| BID-CMP-02 | Fail any answer over its word or page limit, counted the way the buyer's instructions define | Must | D | An answer 1 word over the limit is a blocker |
| BID-CMP-03 | Check each "must", "shall" and "will" in a question is explicitly addressed in the answer | Must | L | Each unaddressed obligation is listed with the question text it comes from |
| BID-CMP-04 | Check submission format rules: font, size, page count, file names, required attachments | Should | D | Each rule in the profile has a passing and failing test file |
| BID-CMP-05 | Show compliance status for every question in one view | Must | D | Matrix shows answered / over limit / gaps for every question |

### Responsiveness (BID-RSP)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-RSP-01 | Split multi-part questions into parts and map each part to the paragraph answering it | Must | L | Every part is mapped to a quoted paragraph or flagged as unanswered |
| BID-RSP-02 | Check the answer follows the question's order and headings | Should | L | An answer that covers part (b) before part (a) is flagged |
| BID-RSP-03 | Flag generic content that doesn't refer to the buyer, their problem or stated outcomes | Must | L | A paragraph that would fit any buyer unchanged is flagged |
| BID-RSP-04 | Flag content that goes beyond the question and uses up the word limit | Could | L | Off-question paragraphs are listed with their word count |

### Scoring alignment (BID-SCR)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-SCR-01 | Score each answer against the buyer's own score descriptors, as a simulated evaluator | Must | L | Each score cites the descriptor and quotes the evidence it relied on |
| BID-SCR-02 | Say what is missing to reach the next score band | Must | L | Every answer below the top band gets at least one specific gap |
| BID-SCR-03 | Weight answer scores by question weighting to give a predicted overall quality score | Should | D | Weighted total matches a hand calculation |
| BID-SCR-04 | Run the simulated evaluator three times and report the spread | Should | L + D | A spread of more than one band is flagged as "unstable score" |

### Evidence and proof (BID-EVD)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-EVD-01 | Flag claims with no supporting evidence (figures, case study, accreditation) | Must | L | "We are market leaders" with no support is flagged |
| BID-EVD-02 | Check case studies follow STAR (Situation, Task, Action, Result) with a measurable result | Must | L | A case study missing a quantified result is flagged |
| BID-EVD-03 | Check figures and facts against the approved fact bank (headcount, accreditations, revenue) | Must | D | A figure that differs from the fact bank is a blocker |
| BID-EVD-04 | Flag accreditations or certificates that are past their expiry date in the fact bank | Should | D | An expired ISO certificate is flagged |

### Win themes and buyer language (BID-WIN)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-WIN-01 | Report where each win theme appears across the bid, and flag questions where an expected theme is missing | Must | L | Coverage table: theme × question |
| BID-WIN-02 | Measure use of the buyer's terminology from the tender, and flag our own jargon where the buyer uses a different term | Should | D | "Service users" in the tender vs "customers" in the answer is flagged |
| BID-WIN-03 | Flag features stated without the benefit to the buyer | Should | L | A feature sentence with no "so that" or benefit is flagged |

### Whole-bid consistency (BID-CON)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-CON-01 | Flag contradictions between answers (service hours, team members, timelines, commitments) | Must | L + D | "24/7 support" in Q3 and "business hours" in Q7 is flagged as a pair |
| BID-CON-02 | Check named people and roles are the same across all answers | Must | D | A named bid manager who changes between answers is flagged |
| BID-CON-03 | Check voice and tone are consistent across answers written by different authors | Should | L | Answers outside the profile's tone target are listed |

### Risk and confidentiality (BID-RSK)

| ID | Requirement | Priority | Type | Acceptance |
| --- | --- | --- | --- | --- |
| BID-RSK-01 | Detect other clients' names and old tender references left over from reused content | Must | D | Any name on the "other clients" list is a blocker |
| BID-RSK-02 | Flag over-commitments for commercial or legal review (guarantee, unlimited, 100%, penalty-free) | Must | D | Each listed term is flagged and routed to a named reviewer role |
| BID-RSK-03 | Flag personal data and content marked confidential that shouldn't go to the buyer | Must | D | Planted email addresses, phone numbers and "internal only" text are flagged |

## Non-functional requirements

| ID | Requirement | Priority | Acceptance |
| --- | --- | --- | --- |
| NFR-01 | Audit a 50-page (about 25,000-word) bid in under 10 minutes, with deterministic checks alone in under 30 seconds | Must | Timed on the reference bid |
| NFR-02 | Deterministic checks give identical output on identical input | Must | Two runs produce byte-identical findings |
| NFR-03 | Every finding links to a requirement ID and quotes the text it refers to | Must | Schema validation rejects findings without both |
| NFR-04 | Thresholds, word lists, style rules, tone targets and severity levels live in profile config files, not code | Must | Changing a threshold in config changes results with no code change |
| NFR-05 | Suggest changes only; a writer accepts or rejects each one, and accepted changes are logged | Must | No output file differs from the input except through accepted changes |
| NFR-06 | Run as a CLI, as a pipeline stage in `squad/run.ts`, and per section during writing | Should | All three entry points pass the same test suite |
| NFR-07 | Keep tender and bid content inside the workspace; LLM calls use the configured provider only | Must | No network calls other than the configured LLM endpoint and the self-hosted tracing endpoint during a test run |
| NFR-08 | Record the model, prompt version and profile used for each run so scores can be compared over time | Should | Run metadata is written with every report |
| NFR-09 | Run each check separately so one failing check doesn't stop the audit | Should | A forced error in one check still returns all other findings plus an error entry |

## Architecture, orchestration and observability requirements

The audit is built as a set of independent, open-source MCP tool packages that can later be chained into a pipeline. Every component must be open source and self-hostable; no proprietary SaaS (e.g. LangSmith) and no dependency on a specific AI coding tool (e.g. Kilo).

### Packaging and open source (ARC)

| ID | Requirement | Priority | Acceptance |
| --- | --- | --- | --- |
| ARC-01 | Ship each capability as a standalone MCP server package with its own README, dependencies, tests and release version | Must | The package builds, tests and runs from a fresh clone of its own folder |
| ARC-02 | No package imports from `squad/`, `.kilo/` or any tool-specific configuration | Must | A dependency check in CI fails on any such import |
| ARC-03 | Publish under an OSI-approved licence (MIT or Apache 2.0) | Must | LICENSE file present; licence declared in package metadata |
| ARC-04 | Use only OSI-licensed runtime dependencies | Must | A licence scan in CI fails on any non-OSI dependency |
| ARC-05 | Build on the official open-source MCP SDK and work with any MCP-compliant client | Must | Tested with at least two different MCP clients |
| ARC-06 | Support stdio transport for local use and Streamable HTTP for shared or server use | Should | The same tool test suite passes over both transports |
| ARC-07 | Define every tool's input and output as a versioned JSON schema; breaking changes increase the major version | Must | Contract tests validate every tool response against its published schema |
| ARC-08 | Install and run without the rest of this repository (npm package or container image) | Should | Installs and runs on a clean machine with Node 20 only |

### Reports (REP)

| ID | Requirement | Priority | Acceptance |
| --- | --- | --- | --- |
| REP-01 | Provide a separate `render_report` tool that turns findings into a report, so any tool producing findings in the standard shape gets reports | Must | A findings file from a different producer renders correctly |
| REP-02 | Render HTML (default), DOCX, XLSX and JSON | Must (HTML, JSON); Should (DOCX, XLSX) | Each format opens in its standard viewer |
| REP-03 | Export the bid compliance matrix as XLSX with one row per question | Must | Matrix opens in Excel and LibreOffice with filters on |
| REP-04 | Include a summary scorecard, findings grouped by severity, and an annotated copy of the text | Must | All three appear in a sample HTML report |
| REP-05 | Write reports to a caller-specified output folder and return their paths | Must | Paths are returned in the tool response |

### Orchestration (ORC)

| ID | Requirement | Priority | Acceptance |
| --- | --- | --- | --- |
| ORC-01 | Tools are stateless; pipeline state lives in the orchestrator, not in the MCP servers | Must | Restarting a tool server mid-pipeline doesn't lose pipeline state |
| ORC-02 | Chain tools with an open-source orchestrator; LangGraph JS (MIT) is the reference choice | Must | Reference pipeline runs end-to-end using only the published MCP tools |
| ORC-03 | Persist pipeline state with a durable checkpointer (SQLite locally, Postgres for shared deployments) | Must | A run killed mid-way resumes from its last completed step after a restart |
| ORC-04 | Let a user stop, pause and resume a run | Must | Each action works from the CLI and the status view |
| ORC-05 | Pause for human approval at defined points: confirm the bid profile, approve fixes for blockers | Must | The run waits at each point until approved or rejected, and records who decided |
| ORC-06 | Provide job-based tools (`start_audit`, `get_audit_status`, `get_audit_result`, `cancel_audit`) for long audits | Should | A 25,000-word audit can be started, polled and cancelled from any MCP client |
| ORC-07 | Send MCP progress notifications during long-running tool calls | Should | A client shows progress percentage during a whole-document audit |
| ORC-08 | Keep the orchestrator replaceable: no tool depends on LangGraph | Must | Tools run in the test suite without LangGraph installed |
| ORC-09 | Limit automatic fix-and-re-audit loops to a configurable maximum (default 2) | Must | A document that never passes stops after the limit with an "unresolved" status |

### Observability (OBS)

| ID | Requirement | Priority | Acceptance |
| --- | --- | --- | --- |
| OBS-01 | Instrument tools and the pipeline with OpenTelemetry (vendor-neutral) | Must | Traces arrive in any OTLP collector |
| OBS-02 | Support self-hosted Langfuse as the reference trace viewer, with Jaeger or Grafana Tempo as alternatives | Should | A sample run is viewable in self-hosted Langfuse showing each step, LLM call, tokens and duration |
| OBS-03 | Exclude proprietary or cloud-only tracing services from the default configuration | Must | Default config sends no telemetry outside the deployment |
| OBS-04 | Switch tracing on and off with a setting, and optionally redact document content from traces | Must | With redaction on, no document text appears in the trace store |
| OBS-05 | Show bid writers a run-status view: current step, waiting approvals, findings so far, report links | Should | A non-developer can see where a run is and what it is waiting for |
| OBS-06 | Log every run with its ID, profile version, tool versions, model and outcome | Must | Every run can be traced back to the exact versions used |

Still to decide: MIT or Apache 2.0 as the project licence. Apache 2.0 adds an explicit patent grant; MIT is shorter and more common in the MCP ecosystem.

## Validation, fit with the repo and open questions

The module is accepted when its predicted scores track the real evaluator scores on past bids.

**Validation steps**

1. Build a test set of at least 5 past bids with known evaluator feedback and scores, including wins and losses.
2. Build a planted-error corpus: documents seeded with known errors for every deterministic rule.
3. Run the deterministic checks on the planted corpus; target at least 95% detection with under 5% false positives.
4. Run the simulated evaluator (BID-SCR-01) on the past bids; target at least 70% of answers within one score band of the real score.
5. Have a bid writer review 50 LLM findings; target at least 80% judged useful.
6. Tune profile thresholds until the targets are met, then freeze the profile version.

**What already exists in this repo**

| Asset | Covers | Gap |
| --- | --- | --- |
| `scripts/proofread-section.mjs` | One LLM pass on repetition, grammar, flow, relevance, word count, tone, specificity and STAR | Objective checks are done by the LLM rather than code; no quoted evidence or requirement IDs |
| `scripts/humanise.mjs` | AI-ism removal and prose rewriting | Rewrites directly instead of suggesting changes (conflicts with NFR-05) |
| `write-good`, `retext`, `retext-passive` packages | Weasel words, passive voice | Not yet wired into a findings report |
| `squad/templates/` | Required sections per document type | Bid profiles and tender ingestion don't exist yet |
| ChromaDB | Embeddings for duplicate detection (AUD-STR-04) and fact-bank lookup | No fact-bank collection yet |

**Open questions**

- [ ] Which tender formats must ingestion handle first: PDF, DOCX, portal exports or spreadsheets?
- [ ] Who owns the approved fact bank and the other-clients list, and how often are they refreshed?
- [ ] Should a blocker stop the pipeline, or only mark the answer as failing?
- [ ] Which past bids with evaluator feedback can be used for validation?
- [ ] Do word limits count headings, tables and captions? This varies by buyer, so it may need to be a profile setting.
- [ ] Should exceeding a word limit block the whole bid, or only fail that answer? (comment on BID-CMP-02)
