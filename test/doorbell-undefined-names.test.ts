// #237: every name the doorbell uses must exist. An undefined name throws at
// run time, often inside a catch that hides it.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(path.join(root, "server", "package.json"))("typescript");

describe("#237: no undefined names in the doorbell", () => {
  it("extension/doorbell.js refers only to declared names", () => {
    const file = path.join(root, "extension", "doorbell.js");
    const program = ts.createProgram([file], { allowJs: true, checkJs: true, noEmit: true, noResolve: true, types: ["node"], typeRoots: [path.join(root, "server", "node_modules", "@types")], target: ts.ScriptTarget.ES2022 });
    const source = program.getSourceFile(file);
    // 2304 / 2552: "Cannot find name"; 18004: missing shorthand property value.
    const missing = program.getSemanticDiagnostics(source)
      .filter((d: any) => [2304, 2552, 18004].includes(d.code))
      // CommonJS globals are real; the checker may not load Node's types.
      .filter((d: any) => !/'(__dirname|__filename|require|module|process|Buffer)'/.test(ts.flattenDiagnosticMessageText(d.messageText, " ")))
      .map((d: any) => `${source.getLineAndCharacterOfPosition(d.start).line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
    assert.deepStrictEqual(missing, []);
  });
});
