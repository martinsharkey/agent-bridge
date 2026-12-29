# One Repository Per Project Workspace: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A workspace can name the one repository it works on, and the main-checkout git guard protects that clone.

**Architecture:** A `project` key in `policy.json`, a check in the mailbox module that compares it with the clone's
`origin`, and the existing #98 guard applied to the project clone as well as the workspace's own repository.

**Tech Stack:** TypeScript (server), JavaScript (doorbell), `node:test` run with `tsx`, git.

**Spec:** `docs/superpowers/specs/2026-12-23-mesh-project-queue-design.md`, section 1 and "Project clone guard".
This is plan 1 of the spec's build order (step 1). Later steps get their own plans.

## Global Constraints

- Node `>=20.12`; no new dependency.
- "A workspace with no `project` key behaves as today."
- Repository strings are compared exactly: `item.repo`, `project.repo` and `git -C <path> remote get-url origin`.
- `policy.json` is checked by hand-written checks with errors that name the field, as `validatePolicy` does now.
- Every test is seen failing before the code is written.
- Tests make their folders with `mkdtemp` from `test/helpers/temp-dir.js`.
- Commit under the worker's handle, staging by explicit path. No co-author or attribution line. No push to `main`.
- No version bump or tag here: a release needs the full suite on macOS and Windows.

## Review Focus

1. `project.path` missing or not a git clone: refused and reported, never treated as matching (Tasks 2, 4).
2. The same repository written two ways (`.git` suffix, SSH and HTTPS): refused, showing both strings (Task 2).
3. `project.path` is a link that leads outside the workspace: refused (Task 2).
4. The workspace folder is not itself a repository, only the clone is: the guard still works (Task 3).
5. An invalid `policy.json`: the guard on the workspace's own repository still applies (Task 3).

Known limit, unchanged: the guard only fires when the prompt text names the main checkout's path.

## Setup

- [ ] Run `git switch -c <handle>/project-setting design/mesh-project-queue`
- [ ] Run `npm run setup`. It installs from the lock files and builds `extension/*.mjs`, which doorbell tests load.
  Run it again after any change under `server/src`.

---

### Task 1: The `project` policy key

**Files:**
- Modify: `server/src/policy.ts` (`Policy`, `TOP_KEYS`, `validatePolicy`)
- Test: `test/project-setting.test.ts` (create)

**Interfaces:**
- Produces: `Policy.project?: { repo: string; path: string }`

- [ ] **Step 1: Write the failing test**

```ts
it("accepts project {repo, path} and rejects anything else", () => {
  const p = validatePolicy({ project: { repo: "https://example.test/o/r.git", path: "r" } });
  assert.deepStrictEqual(p.project, { repo: "https://example.test/o/r.git", path: "r" });
  assert.throws(() => validatePolicy({ project: { path: "r" } }), /project\.repo/);
  assert.throws(() => validatePolicy({ project: { repo: "x" } }), /project\.path/);
  for (const bad of ["../r", "a/../../r", path.resolve("r")]) {
    assert.throws(() => validatePolicy({ project: { repo: "x", path: bad } }), /project\.path/);
  }
  assert.throws(() => validatePolicy({ project: { repo: "x", path: "r", branch: "y" } }), /project\.branch/);
});
```

- [ ] **Step 2:** Run `npx tsx --test test/project-setting.test.ts`. Expected: FAIL, "project is not a known policy key".
- [ ] **Step 3:** Add the key. `path` is relative and, once normalised, does not start with `..`; `"."` is allowed.
  Add `project` to the schema comment at the top of the file.
- [ ] **Step 4:** Run the same command and `npx tsx --test test/policy.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `server/src/policy.ts` and the test: "Add the project policy key".

### Task 2: Check a repository against the project

**Files:**
- Modify: `server/src/mailbox.ts` (beside `gitLayout`)
- Test: `test/project-setting.test.ts`

**Interfaces:**
- Consumes: `Policy.project`
- Produces:
  - `projectCheckout(ws: string): string | null`: the real path of the clone, or null when there is no `project`,
    the folder is missing or not a git repository, or its real path is outside the real workspace path.
  - `projectCheck(ws: string, repo: string): { ok: true; path: string } | { ok: false; reason: string }`

- [ ] **Step 1: Write the failing tests.** `mkProject(origin)` makes a workspace with a clone at `r` (`git init`,
  `git remote add origin <origin>`) and `policy.json` naming `repo: "https://example.test/o/r.git", path: "r"`.

```ts
it("accepts the project's repository", () => {
  const ws = mkProject("https://example.test/o/r.git");
  const r = projectCheck(ws, "https://example.test/o/r.git");
  assert.strictEqual(r.ok, true);
});
it("refuses another repository, another spelling, and a clone whose origin differs", () => {
  const ws = mkProject("https://example.test/o/r.git");
  assert.match(reason(projectCheck(ws, "https://example.test/o/other.git")), /other\.git.*r\.git|r\.git.*other\.git/);
  assert.strictEqual(projectCheck(ws, "https://example.test/o/r").ok, false);
  const moved = mkProject("git@example.test:o/r.git");
  assert.match(reason(projectCheck(moved, "https://example.test/o/r.git")), /origin/);
});
it("refuses when the clone is missing, is not a repository, or the workspace has no project", () => { /* three asserts: ok === false */ });
it("refuses a project path that links outside the workspace", () => {
  // fs.symlinkSync(outsideClone, path.join(ws, "r"), "junction")
  assert.strictEqual(projectCheck(ws, "https://example.test/o/r.git").ok, false);
});
```

- [ ] **Step 2:** Run the test file. Expected: FAIL, `projectCheck` is not exported.
- [ ] **Step 3:** Implement both. Use `execFileSync("git", ["-C", dir, "remote", "get-url", "origin"])` with the
  options `gitLayout` uses. "Is a repository" means `gitLayout(dir)` is not null and its `main` is `dir`.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5:** Commit: "Check a repository against the workspace's project".

### Task 3: Guard the project clone's main checkout

**Files:**
- Modify: `server/src/mailbox.ts` (`isGitWriteInMainCheckout`, its caller in `decideApproval` near the
  "approval-decide-refused-main-checkout" audit)
- Modify: `extension/doorbell.js` (the #98 dispatch refusal in `tick`, and `runWorkspaceWrongWatch`)
- Test: `test/project-guard.test.ts` (create; model the repos and `FakeZoo` on `test/v071-worktree-pin.test.ts`)

**Interfaces:**
- Consumes: `projectCheckout(ws)`
- Produces:
  - `guardedLayouts(ws: string): GitLayout[]`: the workspace's layout and the project clone's, without nulls or
    duplicates.
  - `gitWriteMainCheckout(ws: string, pendingText: string): string | null`: the main checkout a write would hit.
  - `isGitWriteInMainCheckout(ws, pendingText)` stays, as `gitWriteMainCheckout(...) !== null`.

- [ ] **Step 1: Write the failing tests.** In each, the workspace folder is **not** a git repository.

```ts
it("refuses decide approve on a git write in the project clone's main checkout", () => {
  // pending text: `command:git -C ${main} commit -m x`
  assert.strictEqual(result.applied, false);
  assert.match(result.result, /main checkout/);
  assert.ok(result.result.includes(main));
});
it("allows the same write scoped to a worktree of the project clone", () => { assert.strictEqual(result.applied, true); });
it("refuses to start a task whose named folder is the project clone's main checkout", () => {
  // the reply to the sender starts with "REFUSED (#98)"; FakeZoo started no task
});
it("still guards the workspace's own repository when policy.json is invalid", () => { /* workspace is a repo; applied === false */ });
```

- [ ] **Step 2:** Run `npm run setup`, then `npx tsx --test test/project-guard.test.ts`. Expected: the first and third
  tests FAIL; the others may already pass.
- [ ] **Step 3:** Run the existing per-layout logic over `guardedLayouts(ws)` in the three places. The refusal
  message and audit entry name the checkout that matched. `runWorkspaceWrongWatch` treats either main checkout as wrong.
- [ ] **Step 4:** Run `npm run setup`, then the new file and `test/v071-worktree-pin.test.ts`,
  `test/v135-nested-worktree.test.ts`, `test/v135-working-folder.test.ts`, `test/v066-approve.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `server/src/mailbox.ts`, `extension/doorbell.js`, the test, and any tracked file
  `npm run setup` changed: "Guard the project clone's main checkout".

### Task 4: Doctor row and documentation

**Files:**
- Modify: `server/src/doctor.ts` (new `checkProject`, listed in `runDoctor` after `checkPolicy`)
- Modify: `README.md` (the policy table under "Workspace policy"), `CHANGELOG.md`
- Test: `test/project-setting.test.ts`

**Interfaces:**
- Consumes: `projectCheck`, `loadPolicy`
- Produces: `checkProject(ws: string): CheckResult` named `"project"`

- [ ] **Step 1: Write the failing test**

```ts
it("doctor: OK with no project or a matching clone, FAIL otherwise", () => {
  assert.strictEqual(checkProject(mkPlainWs()).status, "OK");
  assert.strictEqual(checkProject(mkProject("https://example.test/o/r.git")).status, "OK");
  const bad = checkProject(mkProject("https://example.test/o/other.git"));
  assert.strictEqual(bad.status, "FAIL");
  assert.match(bad.detail, /other\.git/);
});
```

- [ ] **Step 2:** Run the test file. Expected: FAIL, `checkProject` is not exported.
- [ ] **Step 3:** Implement it with `projectCheck(ws, policy.project.repo)`, using doctor's `ok` and `fail` helpers.
  Document the key, who edits it, and the known limit of the guard. Add an "Unreleased" CHANGELOG entry.
- [ ] **Step 4:** Run `npm run setup`, then `npm run test:full -- --log tmp/gate.txt`. Expected: no new failures
  against the same command on `main`. Record both summary lines.
- [ ] **Step 5:** Commit: "Report the project setting in doctor".
