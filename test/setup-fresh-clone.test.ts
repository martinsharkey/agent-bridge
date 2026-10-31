// A fresh clone has no root node_modules. setup.mjs copies the root's `yaml`
// dependency into the extension, so it must install the root's dependencies
// first; otherwise `npm run setup` fails on every fresh clone (the updater's
// staged install and a new workspace's release install among them). Found by
// the lead when cutting v0.7.0 in a clean worktree, 2026-10-31.
import { describe, it } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const setup = readFileSync(path.join(root, "scripts", "setup.mjs"), "utf8");

describe("setup.mjs on a fresh clone", () => {
  it("installs the root dependencies before copying anything out of the root node_modules", () => {
    const rootInstall = setup.search(/run\("npm", \["(?:ci|install)"[^\]]*\], "\."\)/);
    const firstRootCopy = setup.indexOf('"node_modules/');
    assert.ok(firstRootCopy > 0, "setup copies from the root node_modules");
    assert.ok(rootInstall >= 0, "setup runs npm install in the repo root");
    assert.ok(rootInstall < firstRootCopy, "the root install comes before the first copy from node_modules/");
  });
});
