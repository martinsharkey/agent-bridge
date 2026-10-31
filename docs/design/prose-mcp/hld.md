# Prose & Bid Audit Toolkit — High-Level Design

_As of 6 October 2026. Requirements: [requirements.md](requirements.md)._

The toolkit is a set of independent, open-source MCP servers for auditing prose and bid answers, which an open-source orchestrator (LangGraph JS) chains into a pipeline that can be paused and observed. It implements the requirements in [requirements.md](requirements.md).

> **Evidence status (AGENTS.md R3).** This design was written before the owner's rules of 22–23 October 2026. The technology choices, licences and capabilities named below come from model recall and are `RECALL_UNVERIFIED`. Each must be checked against the vendor's official documentation at the installed version (R2, R3) before any implementation starts.
>
> **Open conflict with AGENTS.md R1.** R1 names LangSmith among the vendored technologies to use natively. This design excludes LangSmith because the owner asked for a fully open-source, self-hostable stack (2026-10-06). The owner needs to decide which applies.

## Design principles

1. **Independent tools first, pipeline later.** Each capability ships as its own open-source MCP server and is useful alone from any MCP client. Chaining comes once the tools have matured.
2. **Open source and self-hostable throughout.** OSI-licensed components only; no proprietary SaaS, and no dependency on any AI coding tool (Kilo, Cursor or others).
3. **Stateless tools, stateful orchestrator.** Tools take input and return output. Pause, resume, approvals and run history live in the orchestrator's checkpoint store.
4. **Replaceable orchestrator.** Tools never import LangGraph, so the chain can move to another engine (e.g. Temporal) without changing any tool.
5. **Contracts before code.** Every tool input and output is a versioned JSON schema; one shared finding shape means any producer can feed reports and later steps.
6. **Code where it can be, LLM where it must be.** Deterministic checks run first and are repeatable; LLM judgements must quote evidence that is verified against the text.
7. **Suggest, never silently rewrite.** People approve changes; the pipeline pauses for them.
8. **Visible by default.** Every run is traced with OpenTelemetry and has a status a bid writer can read.

## Architecture at a glance

```mermaid
flowchart TB
  client["Any MCP client<br/>Claude, Cursor, Continue and others"]
  control["CLI and status view<br/>start, stop, pause, resume, approve"]
  pipeline["audit-pipeline (LangGraph JS)<br/>chains tools, approval pauses, fix-loop limit"]
  ckpt[("Checkpoint store<br/>SQLite or Postgres")]
  subgraph servers["MCP servers: open source, stateless, versioned contracts"]
    t["mcp-transcript<br/>normalise_transcript"]
    pa["mcp-prose-audit<br/>audit_document"]
    ba["mcp-bid-audit<br/>audit_bid_answer"]
    r["mcp-report<br/>render_report"]
    core["audit-core: finding schema, profiles, evidence verifier"]
  end
  prof[("Profiles and fact bank<br/>versioned in Git")]
  trace["Tracing<br/>OpenTelemetry to Langfuse"]
  reports[("Reports<br/>HTML, DOCX, XLSX, JSON")]
  client -- direct --> servers
  control --> pipeline
  pipeline -- MCP calls --> servers
  pipeline --> ckpt
  servers -- reads --> prof
  servers -. traces .-> trace
  servers -- writes --> reports
```

Any MCP client can call the tools directly; the pipeline is just another client that adds order, saved state and approval pauses.

## Components

Four MCP servers, their skills and one shared library make up the toolkit; the pipeline, control surface and stores are added only when tools are chained.

| Component | Kind | Responsibility | Key tools / interfaces | Requirements |
| --- | --- | --- | --- | --- |
| `audit-core` | Library (npm) | Finding schema, profile loader, shared types, evidence verifier | TypeScript API, JSON schemas | ARC-07, AUD-RPT-01/02 |
| `mcp-transcript` | MCP server | Clean up voice transcripts and keep a reversible change log | `normalise_transcript` | AUD-NORM |
| `mcp-prose-audit` | MCP server | Structure, line, copy and proof checks for any document | `audit_document`, `list_profiles` | AUD-STR, LINE, COPY, PROOF |
| `mcp-bid-audit` | MCP server | Tender ingestion, compliance, responsiveness, scoring, evidence, win themes, risk | `build_bid_profile`, `audit_bid_answer`, `audit_bid`, job tools | BID-*, ORC-06/07 |
| `mcp-report` | MCP server | Turn any findings into HTML, DOCX, XLSX or JSON reports | `render_report` | REP-* |
| Skills | `SKILL.md` per tool | Tell an AI assistant when to call each tool and how to act on results | Markdown instructions | — |
| `audit-pipeline` | LangGraph JS app | Chain the tools, hold state, pause for approval, limit fix loops | MCP client adapters, checkpointer, `interrupt()` | ORC-01 to 05, 08, 09 |
| Control surface | CLI + web status view | Start, stop, pause, resume and approve runs; show progress and report links | CLI commands, HTTP API | ORC-04, OBS-05 |
| Checkpoint store | SQLite / Postgres | Durable run state so runs survive restarts | LangGraph checkpointer | ORC-03 |
| Profile and fact bank store | Files in Git, optional vector index | Document and bid profiles, glossary, word lists, approved facts, other-clients list | Read by tools at run time | NFR-04, BID-EVD-03, BID-RSK-01 |
| Tracing | OpenTelemetry collector + self-hosted Langfuse | Traces of every step, LLM call, token count and duration | OTLP | OBS-01 to 04, 06 |

## Audit run flow

```mermaid
flowchart LR
  tender["Tender documents<br/>PDF or DOCX"] --> build["Build profile<br/>build_bid_profile"]
  build --> confirm["⏸ Confirm profile<br/>limits and criteria"]
  confirm --> draft["Draft answers<br/>writers or agents"]
  draft --> audit["Audit answers<br/>audit_bid_answer"]
  audit --> blockers{"Blockers?"}
  blockers -- no --> report["Render report<br/>render_report"] --> done["Done<br/>links returned"]
  blockers -- yes --> approve["⏸ Approve fixes<br/>accept or reject each"]
  approve --> apply["Apply fixes<br/>accepted changes only"]
  apply -- re-audit --> audit
  classDef pause fill:#fbf0dc,stroke:#b7791f,stroke-width:2px,color:#17212b;
  class confirm,approve pause
```

⏸ = paused until a person approves (state saved to the checkpoint store).

Each step is one MCP tool call or one pause; the fix loop runs at most twice (ORC-09), after which the report marks remaining blockers as unresolved. A run can also be stopped at any step and resumed later from its last checkpoint.

## Contracts and data

Three contracts let tools be chained without knowing about each other: the finding, the profile and the run record. All three are JSON schemas published in `audit-core` with semantic versions.

**Finding** — the one output shape every check produces:

```json
{
  "schemaVersion": "1.0",
  "rule": "BID-CMP-02",
  "layer": "bid-compliance",
  "severity": "blocker",
  "location": { "documentId": "q3-answer", "section": "3.2", "start": 1840, "end": 1912 },
  "evidence": "exact quoted text",
  "suggestion": "optional proposed change",
  "source": "deterministic",
  "tool": { "name": "mcp-bid-audit", "version": "0.3.1" }
}
```

**Profiles** — configuration, never code:

| Profile | Holds | Built by |
| --- | --- | --- |
| Document profile | Locale, thresholds, tone target, required sections, word lists, house style | Hand-written per document type (book, HLD, RFP answer) |
| Bid profile | Questions, word/page limits, weightings, score descriptors, mandatory obligations, win themes, buyer terminology | `build_bid_profile`, then confirmed by a person |
| Fact bank | Approved figures, accreditations with expiry dates, case studies, other-clients list | Owned by the bid team, versioned in Git |

**Run record** — written by the pipeline for every run: run ID, inputs, profile versions, tool versions, model, approvals (who and when), outcome and report paths (OBS-06).

**Where data lives**

| Data | Store | Notes |
| --- | --- | --- |
| Tender documents and drafts | Local workspace or shared file store | Never sent anywhere except the configured LLM |
| Profiles and fact bank | Git repository | Changes reviewed like code |
| Run state and checkpoints | SQLite (local) or Postgres (shared) | Enables pause, resume and restart recovery |
| Reports | Output folder per run | HTML, DOCX, XLSX, JSON |
| Traces | Self-hosted Langfuse | Content redaction available (OBS-04) |

## Technology stack

Everything is TypeScript on Node 20 to match the existing repo, and every component is OSI-licensed and self-hostable. Licences below are from current knowledge and must be confirmed by the CI licence scan (ARC-04) before adoption.

| Layer | Choice | Licence | Alternative considered | Why this choice |
| --- | --- | --- | --- | --- |
| Tool protocol | MCP, official TypeScript SDK | MIT | — | Open standard; works with any MCP client |
| Schemas and validation | JSON Schema + Zod / Ajv | MIT | — | Contracts usable from any language |
| Prose checks | retext, retext-passive, write-good, custom rules | MIT | Vale (MIT, Go binary) | Already in the repo; runs in-process |
| Orchestration | LangGraph JS | MIT | Temporal (MIT) | Built for LLM steps; `interrupt()` and checkpointers in the open-source library; already in the repo |
| MCP-to-graph bridge | LangChain MCP adapters | MIT | Direct MCP SDK client | Loads MCP tools as graph tools with little code |
| Checkpoint store | SQLite / Postgres checkpointers | MIT (stores: public domain / PostgreSQL) | In-memory (current) | Survives restarts; enables pause and resume |
| Tracing standard | OpenTelemetry JS | Apache 2.0 | Vendor SDKs | Vendor-neutral; tools stay observable under any orchestrator |
| Trace viewer | Langfuse, self-hosted | MIT (core) | Jaeger / Grafana Tempo (Apache 2.0 / AGPL 3.0) | LLM-aware views: prompts, tokens, cost, per-step timing |
| Reports | HTML templates; `docx` and `exceljs` for Office formats | MIT | Pandoc (GPL) | No external binary; permissive licences |
| Vector index (optional) | ChromaDB | Apache 2.0 | pgvector (PostgreSQL) | Already in the repo; used for duplicate detection and fact lookup |

Excluded: LangSmith and LangGraph Platform (proprietary), and any cloud-only service by default (OBS-03).

## Deployment, security and confidentiality

The same packages run in two modes; only transport and stores change.

| Mode | Who it's for | Transport | State store | Tracing |
| --- | --- | --- | --- | --- |
| Local | One writer at a laptop, inside any MCP client | stdio | SQLite file in the workspace | Optional local Langfuse via Docker Compose |
| Shared | A bid team on a server | Streamable HTTP behind authentication | Postgres | Shared self-hosted Langfuse |

A Docker Compose file brings up the shared mode: the four MCP servers, the pipeline, Postgres, an OpenTelemetry collector and Langfuse.

**Confidentiality controls**

- Tender and bid content stays inside the deployment; the only outbound call is to the configured LLM provider, which can itself be self-hosted (e.g. a local model) for the most sensitive bids.
- Trace content redaction is on by default for bid profiles; traces then hold timings, token counts and finding IDs but no document text.
- The other-clients list and personal-data checks (BID-RSK-01, 03) run before any report is produced.
- Shared mode requires authentication on every MCP endpoint and records who approved each pause point.
- Each run record pins tool, profile and model versions so a submitted bid's audit can be reproduced later.

## Decisions, risks and next steps

**Key design decisions**

| # | Decision | Reason | Consequence |
| --- | --- | --- | --- |
| D1 | Separate MCP servers rather than one large server | Each is reusable alone and versioned independently | More packages to release; shared code goes in `audit-core` |
| D2 | LangGraph JS as reference orchestrator, kept replaceable | Open source, LLM-native pause/approval, already used in the repo | Tools must not import it (ORC-08) |
| D3 | OpenTelemetry + self-hosted Langfuse instead of LangSmith | Fully open source; confidential content stays in-house | Langfuse must be run and maintained |
| D4 | Reports as a separate tool | Any future producer of findings gets reports | One extra call per run |
| D5 | Deterministic checks before LLM checks | Cheaper, repeatable, and reduces LLM false positives | Rule lists need curating |
| D6 | Project licence: MIT or Apache 2.0 | To decide | Apache 2.0 adds a patent grant |

**Risks**

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Simulated evaluator scores don't match real evaluators | Writers lose trust in the scores | Validate on past bids; report score spread (BID-SCR-04); show evidence for every score |
| Tender formats vary widely | Profile building fails or misses limits | A person confirms every bid profile; start with the 2 most common formats |
| Overlap with existing quality code in `squad/` | A sixth quality system to maintain | Review existing modules first; retire or wrap them |
| LangGraph API changes | Pipeline breaks on upgrade | Pin versions; pipeline is thin because logic lives in the tools |
| Running Langfuse and Postgres adds operational work | Shared mode is harder to adopt | Local mode needs neither; Docker Compose for shared mode |

**Next steps**

1. Confirm the project licence and package names.
2. Build `audit-core` with the finding schema and evidence verifier.
3. Build `mcp-prose-audit` with deterministic checks only, and `mcp-report` with HTML output; publish both.
4. Test both from two MCP clients.
5. Build `audit-pipeline` with the SQLite checkpointer, one approval point and OpenTelemetry tracing to local Langfuse.
6. Add LLM checks, then `mcp-bid-audit`, then validate against past bids.
