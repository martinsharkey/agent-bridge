// v0.7.7: `npm test` must not look like a gate. Since #142 round 4 it is the
// integrity check only (scripts/test.mjs: build outputs exist, versions
// match) and runs 0 tests; the suite and the release gate are
// `npm run test:full`. A reader who runs `npm test` as the gate gets a green
// line and no tests. This file pins:
//   - scripts/test.mjs's success line says it is an integrity check, that 0
//     tests ran, and that the release gate is `npm run test:full`;
//   - no CURRENT doc (tracked *.md outside the historical folders) mentions
//     `npm test` / `npm run test` except on a line that calls it the
//     integrity check;
//   - every HISTORICAL record that mentions it (dated briefs and plans under
//     docs/superpowers/, proposals and release claims under docs/proposals/,
//     CHANGELOG.md) carries the dated note at its top instead of a rewrite.
// Written first and seen failing against the round-4 tree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const NOTE = "> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.";
// `npm test` or `npm run test`, but not `npm run test:full`.
const NPM_TEST = /npm (?:run )?test(?![:\w-])/;
const isHistorical = (rel: string) => rel.startsWith("docs/superpowers/") || rel.startsWith("docs/proposals/") || rel === "CHANGELOG.md";
// Not instructions to the reader of this repo: vendored third-party docs, and
// the worker command allow-lists (they list commands a worker may run in any
// project; changing them needs the owner's approval by sha256).
const isExempt = (rel: string) =>
  rel.startsWith("docs/vendor/") || rel.startsWith("integrations/") || rel === "rules/worker-commands.md" || rel === "library/worker-commands.md";

function trackedMarkdown(): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, `git ls-files failed: ${r.stderr}`);
  return r.stdout.split("\0").filter(Boolean);
}

test("scripts/test.mjs's success line says integrity check, 0 tests ran, and names the release gate", { timeout: 30000 }, () => {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "test.mjs")], { cwd: root, encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `the built tree passes the integrity check; out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /integrity check/);
  assert.match(r.stdout, /0 tests ran/);
  assert.match(r.stdout, /release gate is `npm run test:full`/);
});

test("no current doc tells the reader to run `npm test` as a test gate", () => {
  const bad: string[] = [];
  for (const rel of trackedMarkdown()) {
    if (isHistorical(rel) || isExempt(rel)) continue;
    fs.readFileSync(path.join(root, rel), "utf8").split("\n").forEach((line, i) => {
      if (NPM_TEST.test(line) && !/integrity/i.test(line)) bad.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], "each mention must call `npm test` the integrity check, or name `npm run test:full`");
});

test("every historical record that mentions `npm test` carries the dated note at its top", () => {
  const missing: string[] = [];
  for (const rel of trackedMarkdown()) {
    if (!isHistorical(rel)) continue;
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    if (!NPM_TEST.test(text)) continue;
    if (!text.split("\n").slice(0, 8).includes(NOTE)) missing.push(rel);
  }
  assert.deepEqual(missing, [], `these files need the note within their first lines:\n${NOTE}`);
});
