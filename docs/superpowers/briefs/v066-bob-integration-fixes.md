# Brief: rebuild PR #68 (Bob onboarding and the board bundle) to the owner's rules (v0.6.6)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Worktree:** `dev/ab-wt-bob066b`, branch `feat/bob-integration-v066b`.
- It is based on `feat/lead-approve-v066` (4790cc4), with PR #68's four commits cherry-picked and the client-named author re-authored.
- `npm test` currently gives 281 tests, 281 pass.
- Commit here as `bob-briefcase/zoo`, staging by explicit path. Do not push.

**Review to fix:** the lead's review on PR #68 (`gh pr view 68 --repo martinsharkey/agent-bridge --comments`). Fix every High and Medium item, and add tests for each untested behaviour listed there.

**Owner decisions (Martin, 2026-10-30, verbatim answers):**
- Bundles: "Opt-in per workspace (Recommended)". A bundle installs only if the workspace's `.workspace-profile.json` lists it. Approval is recorded there once. A file or mode the owner deletes stays deleted (no reinstall), and `doctor` reports it as WARN.
- YAML: "Add the yaml library (Recommended)". Add the `yaml` npm package (ISC), pinned exactly. Delete the hand-written YAML parser in `extension/integrations.js` and use the library. Vendored docs are in `corpora/vendor/yaml/` in the workspace; read them before use.
- Standing rule, "one copy per workspace": nothing is read or written under the home folder. That means:
  - `lookup_integration` reads the bundles that ship with the extension, validates `vendor` and `version` (no `..`), and uses a semantic version sort;
  - remove every `~/` and absolute-path expansion from `integrations.js`;
  - fix the codex `hooksPath`;
  - change the READMEs so they no longer recommend global hooks.

## Also
- Write `.bob/mcp.json` changes without reformatting the rest of the file.
- Fix `setBlock`'s `$&` mangling, or remove it with the parser.
- Remove the `current-chat` OS Return key press.
- Keep the Bob MCP timeout inside the documented range of 30 s to 5 min.
- Don't record "confirmed" without checking.
- Board auto-open:
  - find the Backlog.md CLI through the registry entry, pinned to 1.55.3, not a fixed `tools/backlog/...` path;
  - require workspace trust;
  - retry the probe.
- Remove the workspace name, the owner's first name and machine paths from the READMEs.
- Fix the stale and contradictory README lines.
- Tests write their scratch files under the repo's `tmp/` and clean up.

## Gate
- Write the tests first and see them fail.
- `npm run setup` and `npm test` pass on Node 24, and on Node 20.12.2 with the CHANGELOG command.
- Report: the review items, each marked fixed with file:line, the gate result lines, the commit SHAs, and a self-check against this brief.
