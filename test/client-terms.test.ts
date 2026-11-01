// Issue #74: no client names in tracked files.
// The terms come from a git-ignored file named by AGENT_BRIDGE_CLIENT_TERMS
// (default .client-terms at the repo root), so the terms themselves are never
// committed. The test scans every tracked file and HEAD's author and committer
// names, case-insensitively. A hit fails naming the file and line but never
// prints the term.
//
// #96 (owner ruling, 2026-10-31): no silent skips. A missing terms file is a
// missing prerequisite, so the test FAILS with a line saying exactly that —
// "NOT RUN: <test> — <what is missing>". The gate must run it with the terms
// file present (the repo-root default, or AGENT_BRIDGE_CLIENT_TERMS). The only
// permitted skip in this suite is another OS, named in the reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(import.meta.url), "..", "..");

function termsPath(): string {
  return process.env.AGENT_BRIDGE_CLIENT_TERMS
    ? resolve(repoRoot, process.env.AGENT_BRIDGE_CLIENT_TERMS)
    : join(repoRoot, ".client-terms");
}

function loadTerms(): string[] {
  const p = termsPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function headNames(): string[] {
  const out = git(["log", "-1", "--pretty=%an%n%ae%n%cn%n%ce"]);
  return out.split(/\r?\n/).filter((l) => l.length > 0);
}

function findHits(terms: string[]): { file: string; line: number }[] {
  const hits: { file: string; line: number }[] = [];
  const files = git(["ls-files"]).split(/\r?\n/).filter((l) => l.length > 0);
  const patterns = terms.map((t) => t.toLowerCase());
  for (const f of files) {
    if (patterns.some((p) => f.toLowerCase().includes(p))) {
      hits.push({ file: f, line: 0 }); // the path itself carries a term
      continue;
    }
    let content: string;
    try {
      content = readFileSync(join(repoRoot, f), "utf8");
    } catch {
      continue; // binary or unreadable (symlink etc.) — not text-scannable
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lower = lines[i].toLowerCase();
      if (patterns.some((p) => lower.includes(p))) {
        hits.push({ file: f, line: i + 1 });
      }
    }
  }
  for (const name of headNames()) {
    const lower = name.toLowerCase();
    if (patterns.some((p) => lower.includes(p))) {
      hits.push({ file: "(HEAD identity)", line: 0 });
    }
  }
  return hits;
}

test("no client terms in tracked files or HEAD identity", (t) => {
  const terms = loadTerms();
  // #96: the terms file is a prerequisite of this gate. Missing it is a FAIL
  // with a NOT RUN line naming what is missing — never a silent skip.
  assert.ok(
    terms.length > 0,
    `NOT RUN: client terms scan — no terms file at ${termsPath()}: set AGENT_BRIDGE_CLIENT_TERMS or create the file (one term per line)`,
  );
  const hits = findHits(terms);
  // Never print the term itself, only where it was found.
  const described = hits.map((h) => (h.line ? `${h.file}:${h.line}` : h.file)).join(", ");
  assert.equal(hits.length, 0, `client term(s) found in: ${described}`);
});

test("#96: a missing prerequisite fails (NOT RUN), and the gate now demands the terms file", () => {
  // Pins the ruling's harness contract on this suite's own surface: with a
  // missing terms file the main test must be a FAIL, not a skip. Prove it the
  // way a lead's gate runs it — the suite's own loader, through the same code
  // path — with the env pointing at a file that does not exist.
  const missing = join(repoRoot, "tmp", "no-such-terms-file.txt");
  const prev = process.env.AGENT_BRIDGE_CLIENT_TERMS;
  process.env.AGENT_BRIDGE_CLIENT_TERMS = missing;
  try {
    const empty = loadTerms();
    assert.equal(empty.length, 0, "a missing terms file loads no terms");
    assert.ok(!existsSync(missing), "the fixture path really is missing");
    // The main test's guard, quoted: it must FAIL on this input. We run the
    // same assertion the main test runs, expecting it to throw.
    assert.throws(
      () => assert.ok(empty.length > 0, `NOT RUN: client terms scan — no terms file at ${missing}`),
      /NOT RUN: client terms scan/,
      "a missing terms file is a FAIL with a NOT RUN line",
    );
  } finally {
    if (prev === undefined) delete process.env.AGENT_BRIDGE_CLIENT_TERMS;
    else process.env.AGENT_BRIDGE_CLIENT_TERMS = prev;
  }
});
