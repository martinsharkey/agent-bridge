# Brief: the creative-writing bundle, stage 1 (#79)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Spec:** `docs/superpowers/specs/2026-10-31-creative-writing-bundle.md`. Read it in full first. Where this brief and the spec differ, the spec wins; report the difference.

**Where:**
- Work in this clone, on the branch `feat/creative-writing-bundle`, which is based on `origin/feat/v067`. The lead does not write here while you work.
- Commit as `creative-writing/zoo`: `git -c user.name=creative-writing/zoo -c user.email=creative-writing-zoo@users.noreply.github.com commit ...`. One commit per part, staging by explicit path.
- Never push, merge, rebase, tag or reset.
- No co-author or "Generated with" lines.

**Rules:**
- Use plain commands only: no pipes, no `&&`, no `2>&1`.
- Write each part's tests first and run them to see them fail. Record the failing result line.
- Add no new dependency. If a part seems to need one, report it as BLOCKED.
- No hard-coding:
  - no seat names, agent names, workspace names, book names or paths in code, tests or the bundle;
  - test data is invented;
  - `test/noliterals.test.ts`, `test/v069-no-seat-literal.test.ts`, `test/client-terms.test.ts` and `scripts/sweep-hardcoding.mjs` stay clean.
- Before changing a file, read all of it, plus every function you call from it.

Work through the parts in order. If a part is blocked, report it as BLOCKED with the reason and go on to the next part.

## Part 1: workspace bundles (spec §3.1; tests 1 and 9)
- Add `integrations/creative-writing/1.0/install.json` (`schemaVersion` 1, `host` `creative-writing`, `kind` `workspace`) and a `README.md`. Use the backlog-md bundle README as the model.
- `installWorkspaceTools` (`extension/integrations.js`) must also install every `profile.bundles` entry whose `install.json` has `"kind": "workspace"`, through `pickBundle` and `installBundle`. The return value lists it under `bundles`.
- Check that `doctor` lists the bundle's items. Add the test if it doesn't.

## Part 2: `policyKeys` (spec §3.2; tests 2 to 8)
- Add a `policyKeys` section to `installBundle`, the JSON twin of `configKeys`. Its template is `policy.template.json`, and its owned keys are `workers.git`, `workers.shell`, `workers.commands.allow`, `workers.commands.deny` and `approvals.ownerOnly`.
- **The target is `.agent-bridge/policy.json`.** Never write any key outside the owned list.
- **The direction rules are in spec §3.2.** A change that loosens a key is `held-for-owner`. It calls the injected `notify` once (from the owner-run `init`, a stderr line; see spec §3.2) and sends one bridge message to the policy lead through the existing mailbox API, once per held value. With no validator injected, write nothing (fail closed), and `doctor` never writes `policy.json`. Do not create a new channel.
- Validate the merged result with the existing `validatePolicy` before writing. If it is invalid, write nothing and report `skipped` with the error.
- Ship `integrations/creative-writing/1.0/policy.template.json` with exactly the approved table in spec §3.3.

## Part 3: `install: "system"` registry tools (spec §3.4; tests 10 and 10a)
- Add the `pandoc` and `python3` entries to `registry/tools.json`, with `install` `system`, `minVersion`, `licence` and `source` as in the spec table.
- `installWorkspaceTools` never installs a `system` tool.
- Add `systemToolVersion(stdout)`. It is the only new parsing.
- **Doctor:** a check that runs `<command> --version` through an injectable runner (tests use invented output and no real binaries). It compares versions with the existing `compareVersions` (`extension/updater.js`) or `cmpVersions` (`server/src/front-state.ts`); don't write a new comparator. Report which one you used.
- Doctor reports OK when the version is at or above `minVersion`. It reports WARN, with the source URL, when the version is below it or the tool is missing.

## Part 4: hard-coding and the full gate (test 11)
- Run `node scripts/sweep-hardcoding.mjs` and fix anything it finds in your changes.
- Gate:
  - `npm run setup`
  - `npm run test:full`
  - `npx -y -p node@20.12.2 npm run test:full -- --log tmp/gate-node20.txt`

## Report
- For each part: done or BLOCKED, the commit sha, file:line for the key changes, and each test seen failing (with the result line) and then passing.
- The comparator you reused.
- The gate result lines for Node 24 and Node 20.12.2, copied exactly.
- A self-check against this brief and against spec §4 tests 1 to 11.
- List every file you changed.
