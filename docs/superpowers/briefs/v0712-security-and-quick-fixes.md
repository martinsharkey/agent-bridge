# Brief: v0.7.12: close the security holes, and four quick fixes

Owner ruling, 2026-11-12 ("Yes" to the lead's proposal after the 2026-11-11 triage): v0.7.12 is two groups.
- The security and data-loss group: #145, #151, #147, #153, #120.
- Four quick fixes that slow every lead today: #182, #135, #193, and two doctor findings from the v0.7.11 canary.

#190 (refinements for the three-host team) is the next release. #115 (Zoo stalls after an approval) gets its own investigation.

Read each issue in full on GitHub before starting its part, including every comment. Each part has a test list. Run each new test against the code before your change, and report the failing output. Then make the change.

**Parts 6 and 7 need a proposal first.** They change how authority and requests are stored. Report your design, with the files and data shapes, and stop for the lead's review before writing code.

## Part 1: #182. The CLI keeps the whole reason
- In cli/agent-bridge.mjs, the trailing text starts at the wrong argument. On main the lines are:
  - `decide` :1058, `argv.slice(5)`;
  - `reload` :1072, `argv.slice(3)`;
  - `interrupt` :1098, `argv.slice(3)` and then `.slice(1)`;
  - `queue-drop` :1113, `argv.slice(5)`;
  - `cancel` keeps only `a2`.
  The issue has the table.
- **Fix:** one helper that returns the text after N positional arguments, used by all five commands.
- **Tests:** drive the real CLI for each command, with `--workspace` first and last, and the reason quoted and unquoted. The audit or reply must carry the full reason.

## Part 2: #135. The #98 guard keys on the working folder
These are the false refusals seen on 2026-11-11 (see the last two comments on #135). The lead also saw them repeatedly while building v0.7.11:
- A brief whose stated working folder is a worktree, but which also names a read-only path in the main checkout (a reference folder, or the workspace's tmp/), is refused as if it ran in the main checkout.
- At decide time, `cd <workspace>/dev/<worktree> && git … commit` is refused as "git in the main checkout", because the cd target is prefix-matched against the workspace root.

**Fix:**
- At start: decide by the folder the work runs in (the brief's stated working folder, or the worktree the worker is pinned to), not by every path the body mentions.
- At decide: resolve a `cd` target with `git -C <target> rev-parse --show-toplevel` (or the worktree list) before treating it as the main checkout.
- Keep the #98 protection exactly as it is for a worker really working in, or running git in, the main checkout.

**Tests:**
- A brief with a worktree working folder that names `<ws>/corpora/...` and `<ws>/tmp/t` starts, pinned to the worktree.
- `cd <worktree> && git commit` is approvable.
- `cd <ws> && git commit` and `git -C <ws> commit` are still refused.
- A brief whose working folder is the main checkout is still refused.

## Part 3: #193. The prompt after a vanished one still gets its alert
- Read #193 and the #180 comment it cites.
- Report first: the exact lines and state in extension/doorbell.js that decide an alert, and why a new prompt after a vanished one sent none on v0.7.10. Then check whether v0.7.11's last-ask tracking (#180) already covers it.
- **Test:** a prompt replaced before its decision arrives, then a new real prompt. Assert exactly one alert for the new prompt, carrying its hash. If it passes on v0.7.11 unchanged, say so: then this part is the test only.

## Part 3b: #194. The rejection reason reaches the worker in full
Found in live use on 2026-11-12, a regression of v0.7.11's #181. `decideApproval` saves `reason.slice(0, 500)` in the decision file (server/src/mailbox.ts:1350), and the doorbell delivers that saved copy to the worker. A ~590-character reason reached Zoo cut off, and Zoo missed the instruction at its end.

**Fix:**
- The decision file keeps the full reason, up to a generous cap such as 4,000 characters.
- A reason over the cap is delivered cut, ending with a plain marker such as "[reason cut at N characters]", and the `decide` result says it was cut.
- The audit and journal caps stay at 500.

**Tests:**
- a 1,200-character reject reason on a waiting command ask reaches `sendMessage` in full;
- a reason over the cap is delivered cut, with the marker, and the result says so.

## Part 4: two doctor findings from the v0.7.11 canary
1. The `updater` line said "no update state recorded yet", although `.agent-bridge/runtime/update-state.json` recorded `updates-paused`. Doctor reads a home-style path (the triage cites doctor.ts:1840). Read the workspace runtime's update-state.json.
2. The `doorbell` line listed `zoo, zoo`. Report each seat once.

**Tests:** one per finding, in a fake workspace with that state.

## Part 5: #147. A torn journal tail is quarantined before the next append
- `appendJournal` (server/src/journal.ts, append at :168) appends with no tail check.
- **Fix:** before appending, detect a torn last line. Move it to a sidecar file with a note, and start the append on a fresh line. An unreadable middle line makes verify return `ok:false`, naming the offset.
- **Tests:** the two acceptance tests in #147.

## Part 6: #145. Authority does not come from `discover`. PROPOSE FIRST
- `discover` sets the seat from any valid name (server/src/index.ts:222-224), and the authority checks compare that string with `human` or the lead.
- **Propose:**
  - how a connection proves it is the lead or the owner's CLI;
  - how `discover` refuses reserved names (`human`, and the lead's name from a non-lead connection);
  - what happens to existing clients that call `discover` today.
  No new dependency; use what the host handshake and policy.json already give. If the only workable design needs an owner-held secret or a new binding file, say so plainly: the lead takes that to the owner.
- **Tests (after the review):** the four acceptance tests in #145.

## Part 7: #151 and #120. A request's full brief survives a reload, and dispatch can't steal its task. PROPOSE FIRST
- **#151:** the journal goal is `body.slice(0, 500)` (server/src/mailbox.ts:768), and auto-resume starts the new task from that. Work has been lost: a two-part brief resumed with only Part 1.
- **#120:** auto-resume clears `current` and the in-flight marker before awaiting `startNewTask`, so the queue dispatches into the same task.
- **Propose:**
  - an immutable request envelope (the full brief, the worktree pin, the preamble, the command settings) that the journal refers to and resume rebuilds from;
  - keeping the seat busy, or the queue held, across the `startNewTask` await;
  - exactly one terminal outcome per request.
  Say where the envelope lives, how big it can be, and how it is cleaned up.
- **Tests (after the review):**
  - a brief with a constraint after character 550: the resumed task's prompt contains it and the worktree pin;
  - a reload with a queued request: the resumed request and the queued one each get their own task and exactly one terminal entry.

## Part 8: #153. Audit write failures are recorded, and audited bodies are redacted
- `appendAudit` (server/src/mailbox.ts, :1884 and :1888) returns null on failure, and its comment claims "a gap shows up as a missing seq". It doesn't.
- **Fix:**
  - record a failed append durably in a sidecar file, as the journal does with `journalWriteFailuresFile`, and have doctor report it;
  - make the next sequence number account for the failure;
  - apply the journal's existing redaction to audited message bodies, reusing that function with no new pattern code;
  - make the docs say "local tamper evidence for retained records".
- **Tests:** the two acceptance tests in #153.

## Rules
- **Worktree:** `/Users/martinsharkey/Documents/agenticsquadtemplate/dev/ab-c712`, branch `candidate/v0.7.12`, made from v0.7.11 (3f9050c). Run `npm run setup` there first.
- **Your shell starts at the workspace root, not in the worktree.** In every command, name files by their full worktree path, and run git as `git -C <worktree> …`. A bare relative path hits the main checkout, which holds the owner's work.
- **Commits:** as `bob-briefcase/zoo`, email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -C <worktree> -c user.name=... -c user.email=...`. One commit per part. Stage by explicit path, and git-add new files first. Don't push.
- **Never:** a new dependency, `git stash`, workspace or customer names in code, tests or docs, or temp folders under os.tmpdir().
- **Test temp:** set `AGENT_BRIDGE_TEST_TMP` to the workspace's tmp/t (absolute). Run a single file with `node scripts/run-tests.mjs test/<file>.test.ts`, from inside the worktree.
- **Edit sources only:** never the git-ignored builds (extension/mailbox.mjs, extension/policy.mjs, server/build/).
- **A test that might hang:** run it through the runner, which has a per-file timeout. Never through a script with no time limit.

## Report, after each part
- the commit id;
- the failing output seen before the change;
- the passing output after it;
- any doubt, plainly.

Stop after each part and wait for the lead's review before starting the next.
