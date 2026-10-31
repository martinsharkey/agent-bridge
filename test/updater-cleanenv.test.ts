// The staged build and its tests run in cleanEnv(). An updater or `doctor
// --fix` started from an npx-launched process inherits npm_config_package,
// which makes every npx inside the staged build (setup's `npx @vscode/vsce`,
// the runner's `npx tsx`) install the wrong package and fail with "No such
// file" (#92 family; seen in the v0.7.3 gate under Node 20.12.2).
import { describe, it } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { cleanEnv } = require(path.join(root, "extension", "updater.js"));

describe("cleanEnv for the staged build", () => {
  it("drops npm_config_package so a nested npx resolves its own package", () => {
    const env = cleanEnv({ PATH: "/bin", npm_config_package: "node@20.12.2", npm_config_yes: "true" });
    assert.strictEqual(env.npm_config_package, undefined);
    assert.strictEqual(env.PATH, "/bin");
  });

  it("still drops the editor's own variables", () => {
    const env = cleanEnv({ ELECTRON_RUN_AS_NODE: "1", VSCODE_PID: "1", HOME: "/h" });
    assert.deepStrictEqual(env, { HOME: "/h" });
  });
});
