# Brief: draft the design spec for the Bob-first governance module (#75). Spec only, no code.

**Owner (2026-10-30, verbatim, relayed by a project workspace's lead and recorded on #75):**
- "this needs to be a feature in the agent-bridge too. all of these governance controls should turn agent-bridge into a governance module for agentic development in VS Code or Bob IDE."
- "ok, so a bob first model it is then. it works best with bob but can be used n vs code with limited support or no support."

**Output:** `docs/superpowers/specs/2026-10-31-governance-module-design.md`. It is a draft for the lead's and the owner's review, and changes no code.

**Read in full first, and list each in the spec with what you read:**
- #75 and every issue it names (#68, #70 to #74), with comments;
- the roadmap issues #33 to #40;
- the vendored IBM Bob docs in the workspace root, `corpora/vendor/ibm-bob/`, at the installed version: hooks, modes, auto-approve and group policy;
- the policy, `decide`, `interrupt`, owner-channel and bundle code on `feat/v067`.

**The spec must cover:**
1. **The controls, one row each.** For every control in #75's inputs plus `decide`, the lease, `interrupt`, `ownerOnly` and the owner channel: what it enforces, and where it is enforced (the bridge, the host or the repo).
2. **Bob-first support per feature:** full in Bob, limited in VS Code, or none. Cite the Bob doc line that makes each Bob mechanism possible: a `PreToolUse` hook exiting 2 to block, the auto-approve groups, `DisabledAutoApprovalGroups`. Mark anything with no documented basis as an open question. Don't assume an approve API: the vendored Bob docs have none.
3. **The data each control keeps:** the policy keys, the audit events and the ADR fields from #72. Reuse what exists. Name every new key.
4. **Authority:**
   - who may change each control: the owner only, or a delegated lead;
   - how a relayed ruling is kept from changing permissions;
   - the known limit until signed identity (#47).
5. **A phased plan** that starts from what is already built. Each phase lists its tests and names the workspace that asked for each control. Under the owner's rule, the requesting workspace builds the controls it needs.
6. **Open questions for the owner.** Every architectural or new-dependency item is listed for him, not assumed.

## Rules
- No client names, and nothing about any single workspace's content: use generic roles.
- Every claim about Bob cites a vendored doc line. Every claim about our code cites file:line on `feat/v067`.
- **Worktree:** `dev/ab-wt-v067`, `feat/v067`.
- Commit as `bob-briefcase/zoo` with the email `bob-briefcase-zoo@users.noreply.github.com`, set per commit with `git -c`. One commit. Do not push.
- No `cd`, `;`, `&&`, `|` or `>`. Run `test/client-terms.test.ts` through the runner with `--log` before committing.

## Report
- The spec path and commit.
- The list of what you read.
- The open questions.
- A self-check against this brief.
