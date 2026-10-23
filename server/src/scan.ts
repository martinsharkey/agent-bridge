/**
 * mcp-agent-bridge/src/scan.ts
 *
 * Detection over the audit trail: applies a JSON rule file (regexes, each with
 * a category and severity) to recorded `prompt` events, and reports the
 * flagged entries with their seat, identity and sequence number, so security
 * staff can review what was typed into an AI coding agent.
 *
 * An allow-list file can exempt named sources or seats doing sanctioned work
 * (an approved penetration test, say). Flags are for human review, never for
 * blocking: a regex over prose is evidence to look at, not a verdict.
 *
 * The rule file is data, not code: each rule is `{ id, pattern, flags?,
 * category, severity }`, compiled here with `new RegExp` — so a deployment
 * tunes detection without touching the bridge.
 */

import * as fs from "node:fs";
import { auditFile, type AuditEntry } from "./mailbox.js";

export type Severity = "low" | "medium" | "high" | "critical";

export interface ScanRule {
  id: string;
  pattern: string;
  flags?: string;
  category: string;
  severity: Severity;
}

/** A rule file: `{ rules: ScanRule[] }`. */
export interface RuleFile {
  rules: ScanRule[];
}

/** An allow-list file: `{ allow: { sources?: string[], seats?: string[] } }`. */
export interface AllowFile {
  allow?: { sources?: string[]; seats?: string[] };
}

export interface Flag {
  seq: number;
  ts: string;
  seat?: string;
  source: string;
  category: string;
  severity: Severity;
  ruleId: string;
  match: string;
  identity?: unknown;
  sessionId?: string;
  text: string;
}

export interface ScanResult {
  scanned: number;
  flagged: number;
  suppressed: number;
  flags: Flag[];
}

function loadJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Every audit entry in the workspace's chain, parsed; unreadable lines skipped. */
export function readEntries(ws: string): AuditEntry[] {
  let text = "";
  try {
    text = fs.readFileSync(auditFile(ws), "utf8");
  } catch {
    return [];
  }
  const out: AuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as AuditEntry);
    } catch {
      /* a tampered line will show in `audit verify`; scan the rest */
    }
  }
  return out;
}

/**
 * Scan `prompt` events against the rules. Entries whose `source` or `seat` is
 * allow-listed are counted as suppressed, not flagged — an investigator can
 * still see the count, but sanctioned work is not noise in the flag list.
 */
export function scanPrompts(ws: string, rulesFile: string, allowFile?: string): ScanResult {
  const rulesDoc = loadJson<RuleFile>(rulesFile);
  if (!rulesDoc || !Array.isArray(rulesDoc.rules)) throw new Error(`no rules found in ${rulesFile}`);
  const compiled = rulesDoc.rules.map((r) => ({
    rule: r,
    re: new RegExp(r.pattern, r.flags ?? "i"),
  }));
  const allow = loadJson<AllowFile>(allowFile ?? "")?.allow ?? {};
  const sources = new Set(allow.sources ?? []);
  const seats = new Set(allow.seats ?? []);

  let scanned = 0;
  let suppressed = 0;
  const flags: Flag[] = [];
  for (const entry of readEntries(ws)) {
    if (entry.event !== "prompt") continue;
    scanned++;
    const seat = typeof entry.seat === "string" ? entry.seat : undefined;
    const source = typeof entry.source === "string" ? entry.source : "";
    if ((seat && seats.has(seat)) || (source && sources.has(source))) {
      suppressed++;
      continue;
    }
    const text = typeof entry.text === "string" ? entry.text : "";
    for (const { rule, re } of compiled) {
      const m = re.exec(text);
      if (m) {
        flags.push({
          seq: entry.seq,
          ts: entry.ts,
          ...(seat ? { seat } : {}),
          source,
          category: rule.category,
          severity: rule.severity,
          ruleId: rule.id,
          match: m[0].slice(0, 200),
          ...(entry.identity !== undefined ? { identity: entry.identity } : {}),
          ...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId } : {}),
          text: text.slice(0, 600),
        });
        break; // one flag per entry is enough to bring it to a human
      }
    }
  }
  const order: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  flags.sort((a, b) => order[a.severity] - order[b.severity] || a.seq - b.seq);
  return { scanned, flagged: flags.length, suppressed, flags };
}
