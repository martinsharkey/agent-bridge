// The `project` policy key: a workspace names the one repository it works on
// (docs/superpowers/specs/2026-12-23-mesh-project-queue-design.md section 1).
import { describe, it } from "node:test";
import assert from "node:assert";
import * as path from "node:path";
import { validatePolicy } from "../server/src/policy.js";

describe("project policy key", () => {
  it("accepts project {repo, path} and rejects anything else", () => {
    const p = validatePolicy({ project: { repo: "https://example.test/o/r.git", path: "r" } });
    assert.deepStrictEqual(p.project, { repo: "https://example.test/o/r.git", path: "r" });
    assert.strictEqual(validatePolicy({ project: { repo: "x", path: "." } }).project?.path, ".");
    assert.throws(() => validatePolicy({ project: { path: "r" } }), /project\.repo/);
    assert.throws(() => validatePolicy({ project: { repo: "x" } }), /project\.path/);
    for (const bad of ["..", "../r", "a/../../r", path.resolve("r")]) {
      assert.throws(() => validatePolicy({ project: { repo: "x", path: bad } }), /project\.path/, bad);
    }
    assert.throws(() => validatePolicy({ project: { repo: "x", path: "r", branch: "y" } }), /project\.branch/);
    assert.throws(() => validatePolicy({ project: "r" }), /project must be an object/);
  });
});
