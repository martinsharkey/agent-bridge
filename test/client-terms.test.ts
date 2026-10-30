// Issue #74: no client names in tracked files.
// The terms come from a git-ignored file named by AGENT_BRIDGE_CLIENT_TERMS
// (default .client-terms at the repo root), so the terms themselves are never
// committed. The test scans every tracked file and HEAD's author and committer
// names, case-insensitively. A hit fails naming the file and line but never
// prints the term. With no terms file it passes with a note (skipped, not silent).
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

test("no client terms in tracked files or HEAD identity", { skip: false }, (t) => {
  const terms = loadTerms();
  if (terms.length === 0) {
    t.skip(`skipped: no terms file at ${termsPath()} (AGENT_BRIDGE_CLIENT_TERMS may point elsewhere)`);
    return;
  }
  const hits = findHits(terms);
  // Never print the term itself, only where it was found.
  const described = hits.map((h) => (h.line ? `${h.file}:${h.line}` : h.file)).join(", ");
  assert.equal(hits.length, 0, `client term(s) found in: ${described}`);
});
