# Brief: v0.7.11 — approvals that land, and notices that arrive

Owner ruling, 2026-11-11: v0.7.11 is "Approvals + notices": #160, #186, #189, #180, #178, #181. Noise reduction and the owner's status view are v0.7.12 (#190).

Read each issue in full on GitHub before starting its part. Each part has a test list. Run each new test against the code before your change and report the failing output. Then make the change.

## Part 1: #160 — doctor's versions check after a hot-swap
- The VSIX is the shim. An update hot-swaps doorbell.js and reinstalls the VSIX only when the shim changes. `checkVersions` (server/src/doctor.ts, around :120-139) FAILs whenever the installed VSIX version differs from the release.
- **Fix:** FAIL only when the installed shim is older than the shim this release needs. How the release records its shim (a fingerprint of extension/extension.js, as #160 suggests, or a minimum-shim version in the release) is your proposal: report it before building. Report the running doorbell's version beside it.
- **Tests:**
  - an installed shim unchanged since an older version, with the doorbell and front at the release, gives OK;
  - a changed shim not yet installed gives FAIL with the reinstall hint;
  - no installed VSIX keeps today's WARN.

## Part 2: #186 — a pinned workspace hears about new releases
- In extension/updater.js, the `pinned` return (around :915-918) logs only.
- **Fix:** broadcast `UPDATE AVAILABLE vX (pinned at vY; raise runtime.pin to accept)` once per new tag, kept like `_pinMissingTold` is today. It must survive a window reload: record the last tag told in the updater state, not only in memory.
- **Tests:**
  - at the pin with a newer tag: exactly one broadcast naming both versions;
  - the same tag again, including after a new Updater instance (a simulated reload): no broadcast;
  - a newer tag again: one more broadcast;
  - `updates.paused`: no fetch and no broadcast;
  - nothing is staged in any case.

## Part 3: #189 — decide NOT APPLIED says what is waiting now
- When the doorbell finds the waiting prompt is not the one decided, its NOT APPLIED message carries the prompt waiting now: the kind, the text (truncated as alerts are), and its approvalHash. Or it says nothing is pending.
- **Tests:** a stale hash while another prompt waits gives the new prompt and hash, and a decide with that hash then applies. A stale hash with nothing pending says so.

## Part 4: #180 — no approval alert for an ask that already ran
- Find, in extension/doorbell.js, when and how it decides to send `<seat>-approval`. Report the exact lines and conditions before changing anything.
- **Fix:** send only while an approval is really waiting. Check again just before sending, and send nothing for an ask the host answered by itself (allow list or auto-approve).
- **Tests:** an auto-approved command ask gives no alert. A real waiting ask gives exactly one alert. An ask answered between detection and send gives no alert.

## Part 5: #178 — interrupt while an approval is open
- **Expected:**
  1. An `interrupt` that lands while an approval prompt is open settles any pending decision at once, reporting NOT APPLIED with the reason "the task was interrupted". It then either dismisses the prompt or reports that it is still open.
  2. `status` shows an open prompt even when no request owns it.
  3. A decision that cannot be applied is reported within seconds, never at the next task start.
- **Tests:** one per expected point, driving the doorbell with the existing fake Zoo API helpers.

## Part 6: #181 — a rejection's reason reaches the worker
- **Research first:** read the Zoo Code API at the installed version: the vendored or observed sources under corpora/vendor/zoo-code/ in the lead workspace, and the extension's own API typings. Find whether a pending ask can be answered with text, not only by a button press. Cite the file and line you read. Don't guess. If the corpus doesn't have the API source, report BLOCKED with what's missing; the lead brings sources in.
- **If there is such an API:** a rejection with a reason answers the ask with that reason, and the approval-decided message says so.
- **If there is none:** `decide` reports plainly that the reason was not delivered to the worker, and the CLI and the GUIDE say `interrupt` with an instruction is the way to redirect.
- **Tests:** whichever branch applies, the visible result says what happened to the reason.

## Part 7: #188 — the workspace-only filter skips quoted text
Owner approved 2026-11-11, directly: "Approve, in v0.7.11". This is a parsing change, so keep it to exactly this scope.
- `outsideWorkspacePath` (server/src/policy.ts) skips three things:
  1. a token that is part of a URL with a scheme (`scheme://...`);
  2. a bare `/` followed only by digits (`/32`);
  3. text the sender marks as quoted. Propose the marker before building, as one simple form such as a code span or fence.
- Everything else is unchanged.
- **Tests (seen failing first):**
  - `http://localhost:8080`, `allow /32`, and a quoted `/var/lib/containerd` all pass;
  - `/etc/passwd`, `~/x` and `C:\x` in plain text are still refused;
  - a URL followed by a plain `/etc/passwd` is still refused.

## Rules
- **Worktree:** `/Users/martinsharkey/Documents/agenticsquadtemplate/dev/ab-c711`, branch `candidate/v0.7.11`, made from main 1b6f620. Run `npm run setup` there first.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c user.name=... -c user.email=...`. One commit per part. Stage by explicit path. Don't push.
- No new dependency. Never use `git stash`. No workspace or customer names in code, tests or docs.
- Test temp goes in `AGENT_BRIDGE_TEST_TMP=/Users/martinsharkey/Documents/agenticsquadtemplate/tmp/t`, outside the repo.
- Run a single file with `node scripts/run-tests.mjs test/<file>.test.ts`; a positional .test.ts argument restricts the run.

## Report, after each part
- the commit id;
- the failing output seen before the change;
- the passing output after it;
- any doubt, plainly.

Stop after each part and wait for the lead's review before starting the next.
