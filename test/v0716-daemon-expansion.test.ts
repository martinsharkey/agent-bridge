// Review of PR #224: a path the judge cannot resolve itself (a home or variable
// path, a command substitution) must never be approved by confinement, and a
// `cd` to anything but a literal folder inside a root must not move the base
// folder later relative paths are checked against.
import { describe, it } from "node:test";
import assert from "node:assert";
// @ts-ignore: plain JS module
import * as daemon from "../extension/approval-daemon.js";

const ctx = { seat: "zoo", worktree: "/work/wt", allowedRoots: [] as string[], config: { allowedRoots: [], forbiddenText: ["apikey"], forbiddenActions: ["rm", "push"] } };
const judge = (c: string) => (daemon as any).judgeCommand(ctx, c).action;

describe("PR #224 review: expansion and cd", () => {
  it("never approves a home or variable path", () => {
    for (const c of ["cat ~/notes.txt", "cat $HOME/x", 'cat "$HOME/x"', "cat ~user/x", "ls ~", "cat ${HOME}/x"]) {
      assert.notStrictEqual(judge(c), "approve", `${c} must not approve`);
    }
  });
  it("never approves a command substitution, backtick, newline, background & or pipe into a shell", () => {
    for (const c of ["cat $(echo /etc/passwd)", "cat `echo x`", "ls\ncat x", "sleep 5 & cat x", "echo hi | sh", "echo hi | bash -s"]) {
      assert.notStrictEqual(judge(c), "approve", `${JSON.stringify(c)} must not approve`);
    }
  });
  it("does not let a cd to home, a variable, a previous folder or nowhere set the base folder", () => {
    for (const c of ["cd ~ && cat .ssh/x", "cd $HOME && cat x", "cd - && cat x", "cd && cat x", "cd .. && cat x", "cd ../.. ; cat x"]) {
      assert.notStrictEqual(judge(c), "approve", `${c} must not approve`);
    }
    for (const c of ["cd ~", "cd -", "cd", "cd .."]) assert.notStrictEqual(judge(c), "approve", `lone ${c} must not approve`);
  });
  it("still approves the shapes the bridge's own brief requires", () => {
    assert.strictEqual(judge("cd /work/wt && git status"), "approve");
    assert.strictEqual(judge("cd /work/wt/sub && cat file.txt"), "approve");
    assert.strictEqual(judge("cd /work/wt && npm run test:full -- test/a.test.ts 2>&1 | tail -20"), "approve");
    assert.strictEqual(judge("node scripts/run-tests.mjs test/a.test.ts 2>&1 | tail -25"), "approve");
    assert.strictEqual(judge("ls /work/wt/src"), "approve");
  });
});
