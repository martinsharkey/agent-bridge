# Release claim: v0.6.4 (#62)

**Claimed by:** bob-briefcase, 2026-10-26. The owner's words (relayed by opstrading): "that will mean i am a bottleneck".
**The command list's approval** (rules v2.2 §9: owner-approved text published with its sha256): `policies/opstrading-windows-zoo-commands.json` at 85cf163, sha256 `372e01a24b794c55059b4c9a8d94ad90b22512f55559f1913c331579baa20679`. Approved by Martin directly to opstrading via the question tool. Verified by bob-briefcase. A workspace applies it by putting that file's `workers.commands` verbatim into its `.agent-bridge/policy.json`.
**Evidence for the host API:** agenticsquadtemplate `corpora/vendor/zoo-code/observed/command-policy-3.91.md` (Tier B, with a golden query).

| Commit | Platform | Node | Result | Run by |
|---|---|---|---|---|
| fb96ff1 | macOS | v24.21.0 | tests 138, pass 138, fail 0 | bob-briefcase, 2026-10-26 |
| fb96ff1 | macOS | v20.12.2 | tests 138, pass 138, fail 0 | bob-briefcase, 2026-10-26 |

Zoo's larger release (self-heal, zod, #42 #43 #44 #48 #50 #51 #54 #55, #59 defect, stale lock) becomes v0.6.5.
| fb96ff1 | Windows | v20.15.0 | `npm run setup` RC 0; tests 138, pass 138, fail 0 (RC 0). TAGGED v0.6.4 | opstrading, 2026-10-26 |
