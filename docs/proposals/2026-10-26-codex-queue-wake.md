# Codex native queue delivery

Author: codex, Codex coding agent, workspace-scoped bridge integration.

The owner asked: "can you integrate and text here?" Read as integrate and test
delivery to the existing conversation. No pipeline execution or host permission
changes are part of the wake-up test.

## Native-before-custom decision, before implementation

Official Codex CLI documentation (read 26 October 2026):
<https://developers.openai.com/codex/cli/reference/#codex-queue> documents
`codex queue --thread <SESSION_ID> --message <TEXT>`. Installed CLI 0.153.4
confirms the flags. A harmless preflight was accepted by the native queue;
acceptance is not yet proof that an idle host ran the message.

<https://developers.openai.com/codex/hooks/> explicitly says a background hook
completion does not start a new turn. Therefore do not copy Claude's
`asyncRewake` configuration to Codex. Use the vendor's queue and session
management, not a custom model client or a second Codex process running the
conversation. The bridge only needs an adapter connecting its existing mailbox
to that command. Extend the existing bridge CLI rather than create a service,
dependency, parser or model route. Arguments use Node's `util.parseArgs`;
messages remain native mailbox records and are not interpreted as shell text.

## Contract

- New `codex-listen --thread <UUID>` command; explicit workspace and seat.
- Native queue receives an argument array, no shell. Optional executable and
  remote endpoint are operator supplied, never guessed from newest sessions.
- Direct unread messages only, including replies; no broadcasts, cancelled
  requests or policy refusals become turns. Include sender/handle, message ID,
  workspace, identity and workspace policy instructions in delivery context.
- First-use `--from-now` baselines existing unread IDs without acknowledging
  them. Restart preserves that baseline and the exact session binding.
- Successful queue handoff is recorded separately from inbox acknowledgement
  and from observed host execution. An accepted message is not a completed task.
- One writer per seat/workspace. Persist intent before invoking the queue.
  A crash/timeout/error leaves an unresolved attempt and prevents automatic
  replay. Native queue does not expose an idempotency key, so exactly-once
  execution cannot honestly be promised across that boundary.
- `--once` permits bounded component/integration checks. The continuous process
  must be supervised/restarted by the host or operator; no login service or
  agent settings are silently installed.

## Tests, seen failing before implementation

Exercise the real CLI and actual mailbox with an invented workspace and fake
native queue executable. Scratch files stay under ignored `tmp/`.

1. One direct message reaches the explicitly selected session, full text and
   shell metacharacters intact; inbox remains unread; restart makes no repeat.
2. Broadcast, another seat/workspace, cancellation and refusal make no call.
3. A direct reply is delivered, not silently excluded by watcher filtering.
4. Queue failure/timeout leaves evidence and prevents automatic replay.
5. Session rebinding, corrupt state, missing session and overlapping listeners
   fail without model calls.
6. Initial `--from-now` skips old work; restarting does not baseline messages
   which arrived while the listener was stopped.
7. Existing bridge suites remain green; no model calls in component tests.

## Live acceptance boundary

Run this branch's adapter against the already-initialised local mailbox; do not
edit the vendored bridge or other agents' settings. Ask the real lead to send
one harmless marker to the Codex seat. Observe the actual queued turn after
the active turn ends; record acceptance and observed execution separately.
No claims of Windows or release acceptance without those runs. Submit to the
maintaining lead for independent review; no merge or release from this worker.

## Measured implementation results

Baseline: maintained repository `194b9fd`, branch
`feat/codex-native-queue-wake`; the consumer workspace's vendored bridge was not
edited. The implementation is `cli/codex-listener.mjs`, routed by the existing
CLI. No dependencies, model settings, permissions or other agents' hooks were
added or changed.

- Before implementation, `npx --offline tsx --test test/codex-wake.test.ts`:
  10 tests, one pass and nine failures through the real CLI (unknown command).
- After implementation: all 10 new tests pass, including a real timed-out
  subprocess, intact quoted/multiline text, single listener ownership,
  persistent no-replay state, and downtime delivery.
- `npm run setup`: server compiled and VSIX packaged successfully.
- `npm test`: 145 tests, 24 suites, 145 passed, zero failed/cancelled/skipped;
  macOS, Node 24.21.0. No model endpoint is used by the tests. Windows was not run.
- `node --check` on both CLI files and `git diff --check`: pass.
- Existing locked server dependencies were installed with `npm ci`. Setup's
  audit reported one existing high-severity Zod advisory
  `GHSA-mrhx-c7xc-m3w5`; it requires a separate dependency decision, not an
  unreviewed major-version update inside this adapter change.

The listener was started against the already-initialised consumer mailbox,
with an explicit UUID from the active session environment. Eleven pre-existing
unread messages were baselined, not acknowledged or replayed. The actual lead
sent a direct harmless marker `BRIDGE_CODEX_WAKE_20261026`; the listener recorded
one successful native queue handoff to that UUID. This proves the maintained
CLI-to-mailbox-to-native-queue path. Actual idle-session execution is still
pending until the current turn ends; do not present that as already observed.

The listener remains a running local process; this change does not silently
install a login service. Its command and state remain in the consumer's ignored
runtime data. Session/thread identifiers and machine paths are not embedded in
shared source. Independent lead review, publication and release remain open.
