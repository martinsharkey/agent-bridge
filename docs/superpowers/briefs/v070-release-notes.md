# Brief: release notes and README for the feat/v067 line (plan Task 15, step 1, docs only)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Why:** `feat/v067` now holds the v0.6.7 to v0.7.0 work: the bundle fixes, the per-workspace runtime, journal gaps, hot-load (shim, doorbell and front end), the two bug sweeps, interrupt and the owner channel. The release claim needs accurate notes and README sections before the lead tags anything.

**Scope:**
- `CHANGELOG.md`: one entry per release on this line (0.6.7, 0.6.8, 0.6.9 and 0.7.0). For each change, give the issue number and the commit. Write it from `git log` and the briefs in `docs/superpowers/briefs/` (v067-bundle, v068-workspace-runtime, v069-stage1-gaps, v070-*). Never write it from memory.
- `README.md`: sections for the journal, `note`, `resume`, the front end, the shim and doorbell hot swap, `decide`, `interrupt` and queue control, the owner notifications, and the per-workspace runtime. Each section covers what it does, the command or tool, and the doctor check that reports on it.
- Recall and meaning search (plan Tasks 7 to 10) are not built. Do not document them as built; list them under "Not in this release".
- OUT of scope:
  - version numbers in any `package.json`;
  - tags;
  - code changes.
  The lead decides the version and tags.

**Checks:**
- Every command, tool and flag named in the README must exist in today's code. Add a test, `test/readme-commands.test.ts`, that reads the README's command and tool names and checks each one against the registered tool list and the CLI's subcommands. See it fail on a deliberately wrong name first, then remove that name.
- No client names, home paths or hard-coded seat names in the docs (`test/client-terms.test.ts`, `scripts/sweep-hardcoding.mjs`).

**Rules:**
- **Worktree:** `dev/ab-wt-v067`, `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c`.
- One commit for the test, one for the docs. Stage by explicit path. Do not push.
- Plain commands only: no `;`, `&&`, `|` or `2>&1`. Redirect output to `tmp/` and read the file.
- Never use `git stash`.

## Gate
- `npm run setup`, then `npm test` on Node 24.
- `npx -y -p node@20.12.2 -c "node --import tsx --test --test-timeout=120000 test/*.test.ts"` on Node 20.12.2.
- Report the result lines.

## Report
- The commits.
- The list of README sections, with the evidence (file:line) behind each command named.
- The gate lines.
- A self-check against this brief.
