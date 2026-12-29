// #237: a mailbox write that fails must leave a trace. An empty catch around a
// send, reply or close means an alert or an answer vanishes and the seat looks
// stalled with nothing in the log.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SILENT = /mb\.(sendMessage|replyTo|closeRequest)\(.*catch\s*\{\s*\}/;

describe("#237: failed mailbox writes are logged", () => {
  for (const file of ["extension/doorbell.js", "extension/extension.js"]) {
    it(`${file} has no mailbox write inside a silent catch`, () => {
      const hits = fs.readFileSync(path.join(root, file), "utf8").split("\n")
        .flatMap((line, i) => (SILENT.test(line) ? [`${file}:${i + 1}`] : []));
      assert.deepStrictEqual(hits, []);
    });
  }
});
