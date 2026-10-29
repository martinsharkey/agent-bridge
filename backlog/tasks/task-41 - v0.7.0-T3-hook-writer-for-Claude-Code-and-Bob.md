---
id: TASK-41
title: 'v0.7.0 T3: hook writer for Claude Code and Bob'
status: Test
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-39
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 3
  - commit 1a7ea3d (stage 1, as given by the lead; not verified with git)
priority: high
ordinal: 41000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Committed, release gate pending. New CLI command `journal-hook` reads hook JSON on stdin: PostToolUse → step with output sha256 and byte length only (no payload), UserPromptSubmit → busy, Stop → idle; `seatBusy(ws, seat)` true when the last busy marker is under 30 minutes old; `hosts/registry.json` gives ibm-bob `"hooksPath": ".bob/settings.json"`; hook writers added only in owner-run `init --hooks` or `doctor --fix --hooks`; plain `init` never writes hooks. Payload fields grounded in the vendored hook references. Tested in `test/journal-hook.test.ts`. Plan Task 3 (Stage 1).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Test suite green under Node 24 and Node 20.12 (release gate pending)
<!-- AC:END -->
