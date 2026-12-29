# Backlog.md ADLC board standard — generic export bundle

This bundle exports an operating standard for running the agent development
lifecycle (ADLC) on a Backlog.md board. It is written **generically**: no
client, project or workspace names, no workspace-specific sets, nothing that
assumes a particular product. An adopting team lifts the files into its own
Backlog.md board (for example, an `integrations/backlog-md` bundle) and
adapts the few marked placeholders.

## Contents

| File | What it is |
|---|---|
| `FIELD-STANDARD.md` | The board operating standard: columns, roles, ADLC phase labels, needs-approval flag, per-column field requirements, ADR frontmatter |
| `ONBOARDING.md` | Getting-started guide for humans and agents: how to open the board, read a card, drive the CLI |
| `config-fragment.yml` | Backlog.md `config.yml` fragment with the statuses, labels and safe-operation settings the standard assumes |
| `test_adlc_board.py` | A generic, parameterised enforcing test that runs against any Backlog.md board path |
| `fixtures/` | A minimal conforming fixture board and a non-conforming one, so the test can be seen red first |

## Where the ADLC phases come from

Three sources are cited separately:

1. **agent-bridge, `docs/process/adlc.md`** at commit `e8784e3` (feat/v067):
   "How agent-bridge is built and released: the ADLC, applied to ourselves".
   It maps agent-bridge's own process onto the ADLC, with patch, minor and
   major test tiers. This bundle is written to sit alongside it.

2. **IBM, "What is the Agent Development Lifecycle (ADLC)?"** IBM Think,
   Dave Bergmann, retrieved 2026-10-31.
   https://www.ibm.com/think/topics/agent-development-lifecycle-adlc
   Facts used (IBM copyright, so facts and URL only): the ADLC phases are
   **plan, code and build, test and release, deploy, operate, monitor**, with
   a build–test loop and a deploy–operate loop.

3. **LangChain, agent development lifecycle documentation**, a different
   publisher's source: https://docs.langchain.com/_llms/agent-development-lifecycle.txt
   (and its build/ subpages), as referenced in the originating workspace.
   Cited as a separate source; nothing in this bundle depends on its wording.

The board standard maps each ADLC phase to exactly one Backlog.md label:
`adlc-plan`, `adlc-build`, `adlc-test-release`, `adlc-deploy`,
`adlc-operate`, `adlc-monitor`. It pairs the phases with two gates — a
plan gate before build and a release gate before deploy — enforced through
dependencies and the approver flag, not bespoke columns.

## Origin

The standard was first operated on a production delivery board (Backlog.md
1.55.x) and is exported here in generic form for adoption elsewhere, at the
request of the board's owner. Cite this bundle's upstream path and commit
when lifting it.

## Running the enforcing test

```text
python3 test_adlc_board.py --board <path-to-a-backlog.md-board>
```

The test takes any board path (parameterised; the default is the fixture
conforming board). It checks the exported standard:

- `config.yml` has the five standard statuses and the ADLC/flag labels, and
  the safe-operation settings (`filesystem_only: true`, no auto-commit, no
  remote operations, no git-hook bypass);
- every task carries **exactly one** ADLC phase label;
- every task has a native type from the standard dropdown;
- no task sits outside the five statuses;
- `needs-approval` tasks are assigned to someone and sit in review;
- Done tasks have all acceptance criteria and definition-of-done ticked
  (an unticked owner-approval DoD is allowed only when the card itself
  records the approval as pending at a named gate) and carry a final
  summary;
- no hand-written Markdown sections sit outside the native section markers
  in any task file (hand-written sections are invisible to the web board).

Seen red first: `fixtures/board-broken/` breaks the standard (a card with
two ADLC phase labels, a card with no type, a Done card with unticked AC and
no final summary, a stray hand-written section, a `needs-approval` card with
no assignee, and a status outside the five). Run the test against it to see
it fail; then run it against `fixtures/board-good/` to see it pass. The
history of that red run in this workspace is recorded in the delivery
board's DEL-42 evidence.

## Adoption notes

- Nothing in this bundle posts to, or modifies, any external repository.
- The `decided_by`/`authority`/`source`/`consulted` ADR frontmatter fields
  and the sweep cadence are part of the standard; the enforcing test checks
  the task-level rules only, so adopting teams can extend it to decisions.
- The CLI path in the examples (`node .../backlog.md/cli.js`) assumes the
  pinned Backlog.md CLI installed per board; substitute your own path.
