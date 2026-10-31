// #63 (Windows gate of 7509e33): tests that spawn a TypeScript child passed a
// bare `--import tsx`, which resolves only where some parent folder happens to
// hold a tsx install. A clean clone has none (tsx comes from the runner's npx),
// so the child failed with ERR_MODULE_NOT_FOUND. Children must reuse the
// loader this test process already runs under.
import { describe, it } from "node:test";
import assert from "node:assert";
import { tsxLoaderArgs } from "./fixtures/tsx-loader.ts";

describe("tsxLoaderArgs: a spawned child reuses the runner's tsx loader (#63)", () => {
  it("takes the absolute loader paths from the parent's execArgv, in both flag forms", () => {
    const args = tsxLoaderArgs([
      "--test-timeout=0",
      "--require",
      "C:\\cache\\_npx\\abc\\node_modules\\tsx\\dist\\preflight.cjs",
      "--import=file:///C:/cache/_npx/abc/node_modules/tsx/dist/loader.mjs",
      "--inspect-port=127.0.0.1:9229",
    ]);
    assert.deepStrictEqual(args, [
      "--require",
      "C:\\cache\\_npx\\abc\\node_modules\\tsx\\dist\\preflight.cjs",
      "--import=file:///C:/cache/_npx/abc/node_modules/tsx/dist/loader.mjs",
    ]);
  });

  it("falls back to a bare --import tsx only when the parent has no tsx loader path", () => {
    assert.deepStrictEqual(tsxLoaderArgs(["--import", "tsx"]), ["--import", "tsx"]);
    assert.deepStrictEqual(tsxLoaderArgs([]), ["--import", "tsx"]);
  });

  it("this test process itself yields a loader the child can use", () => {
    const args = tsxLoaderArgs();
    assert.ok(args.length >= 2, JSON.stringify(args));
  });
});
