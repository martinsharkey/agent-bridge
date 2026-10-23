/**
 * mcp-agent-bridge/src/capture.ts
 *
 * Shared prompt-capture API: one place every capture point (a host hook, the
 * doorbell, the gateway) funnels what a person typed and what a model answered
 * into the workspace's existing hash-chained audit trail, so there is no second
 * log format to reconcile or trust.
 *
 * Each entry lands as `event: "prompt"` through `appendAudit`, carrying the
 * seat identity the bridge already established (from host.ts evidence or what
 * the host reported) — never a product or model name written into this code.
 *
 * Text is capped at 200 KB so one huge paste cannot balloon the trail, but the
 * entry still records the original length and a sha256 of the full text, so an
 * investigator can tell a truncated record from a complete one and match the
 * record against the original if it is ever produced.
 */

import * as crypto from "node:crypto";
import { appendAudit, type AuditEntry } from "./mailbox.js";

export type PromptRole = "user" | "assistant";

export interface PromptRecord {
  /** The capture point: a host-reported hook name, "doorbell", "gateway", … */
  source: string;
  /** The seat whose user typed the text, when known. */
  seat?: string;
  /** The host's own session/task id, when it supplied one. */
  sessionId?: string;
  role: PromptRole;
  text: string;
  /** The model that answered, when the host reported one. */
  model?: string;
  /** The seat identity evidence the bridge already holds for this capture. */
  identity?: Record<string, unknown>;
}

/** 200 KB, matching the mailbox's own body cap. */
export const MAX_PROMPT_TEXT = 200_000;

/** Record one prompt or answer in the workspace's audit chain. Never throws. */
export function recordPrompt(ws: string, rec: PromptRecord): AuditEntry | null {
  try {
    const text = typeof rec.text === "string" ? rec.text : "";
    const sha256 = crypto.createHash("sha256").update(text, "utf8").digest("hex");
    const truncated = text.length > MAX_PROMPT_TEXT;
    return appendAudit(ws, {
      event: "prompt",
      source: rec.source,
      ...(rec.seat ? { seat: rec.seat } : {}),
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      role: rec.role,
      text: truncated ? text.slice(0, MAX_PROMPT_TEXT) : text,
      ...(truncated ? { truncated: true } : {}),
      // The original length and the hash of the *full* text, so truncation is
      // visible and the record can be matched against the original.
      length: text.length,
      sha256,
      ...(rec.model ? { model: rec.model } : {}),
      ...(rec.identity ? { identity: rec.identity } : {}),
    });
  } catch {
    // Capture must never disturb the agent being audited; a missing entry
    // shows up in the chain's own bookkeeping rather than as a crash here.
    return null;
  }
}
