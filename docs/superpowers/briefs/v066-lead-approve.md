# Brief: the lead approves a worker's prompt through the bridge, and stuck requests are flagged (v0.6.6, top priority)

> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

**Owner's direction (Martin, 2026-10-30, verbatim):** "i also asked for a way to allow you to click the run request on zoo its in the backlog and if this is stopping you then maybe this is a priority"
**Why:** Zoo waited 17 hours (2026-10-29 21:16 to 2026-10-30 14:17) on one approval prompt for `npm test`. Nothing else ran, and nobody pressed the button.
**Design source:** PR #70, `docs/proposals/2026-10-30-claude-rfp-platform.md` on branch `docs/control-profiles-20261030`, sections C1 (lease only) and C3, plus Amendment 1. Build only what this brief lists. Profiles, tiers and classification (C2 and C4) are out of scope.
**Worktree:** `dev/ab-wt-approve`, branch `feat/lead-approve-v066`, based on d8126be. Only this worktree is edited. Commit there as `bob-briefcase/zoo`, staging files by explicit path. Do not push; the lead pushes.

## Read first (owner rules §2)
- Zoo's exported API at the installed version (`zoocodeorganization.zoo-code-3.93.100687`, its `dist/` and any `.d.ts`): the code path of `pressPrimaryButton`, `pressSecondaryButton`, how a pending approval is represented, and what the buttons do for a command prompt versus other asks. Record a read log in `corpora/vendor/zoo-code/observed/approve-buttons-3.93.md`, using the same pattern as `command-policy-3.91.md`. If the API cannot press approve on a waiting command, stop and report BLOCKED.
- `extension/extension.js`: `current.pendingApproval` (line ~432), the waiting notice (~598), and the inflight and journal handling.

## Build
1. **MCP tool `decide`** with parameters `requestId`, `decision` (`approve` | `reject`), `reason` and `approvalHash`.
   - Only the seat that issued the request, or the policy `lead` seat, may decide. Any other seat is refused, and the refusal is audited.
   - The `zoo-approval` message the doorbell sends now carries `approvalHash`: a sha256 of the exact pending text (the kind plus the full detail).
   - The doorbell acts only if the prompt now waiting has that same hash. If it has changed or gone, the result is `NOT APPLIED`, and nothing is pressed.
   - On a match, it presses approve or reject through the host's own API, gives the reason to the worker, journals the decision, and audits who decided, the hash and the reason.
   - This is an equality check on a hash, not text matching. No command classification is built.
2. **Owner-only actions are never pressed.** If the pending command starts with `git push`, `git merge`, `git tag`, `git rebase`, `git reset` or `--force`, or contains `--no-verify`, the result is `REFUSED: owner-only`. The bridge notifies the owner instead. This is a fixed list, and it needs the owner's approval in the report (rules §3).
3. **Lease.** A request that stays busy with no new step and no approval wait for N minutes, or with an approval wait older than M minutes, sends the requester one `possibly stuck` message.
   - Defaults are N = 30 and M = 10, configurable in `policy.json` as `lease.stepMinutes` and `lease.approvalMinutes`.
   - It is sent once per stall, and again only after progress resumes.
4. **`agent-bridge.mjs decide <requestId> approve|reject <hash> [reason]`**, the same through the CLI.

## Tests (write first, see them fail, then pass)
- A fake host API, following the pattern of `test/bob-wake.test.ts`: approve with a matching hash presses the primary button once and audits it; reject presses the secondary button.
- A changed prompt gives `NOT APPLIED`, and nothing is pressed.
- A non-lead, non-issuer seat is refused and audited.
- An owner-only command is refused, and the owner notification is sent.
- The lease: after a step stall, one `possibly stuck` message, not repeated; and the same after an approval-wait stall.
- The CLI `decide` works end to end against the fake host.
- The full gate passes: `npm run setup` and `npm test` on Node 24, and the Node 20.12.2 command in the CHANGELOG.

## Report
The read-log path, test names with the fail-then-pass evidence, the gate result lines, the commit SHAs, and your review subagent's verdict against this brief and the owner rules.
