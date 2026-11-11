// #78 follow-up (v0.7.11): workers.files = "workspace-only" must not be
// blinded by URLs, code spans and version-like tokens in a brief. The gate
// pre-processes a checked copy — URLs other than file: are skipped, a
// standalone /digits token is skipped, and backtick runs (code spans and
// ``` fences) are blanked with spaces of the same length (never deleted, so
// a path can never be joined onto a word and hidden). The path regex itself
// is unchanged and still runs on the pre-processed text.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { sendMessage, readInbox } from "../server/src/mailbox.js";
import { outsideWorkspacePath } from "../server/src/policy.js";

function mkWs(): string {
  const ws = mkdtemp("ab188-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.11", hosts: [], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "claude", workers: { files: "workspace-only" } }));
  return ws;
}

describe("v0.7.11 outside-workspace skip rules", () => {
  // --- URLs ---------------------------------------------------------------
  it("a non-file URL is not a path: http/https/ftp URLs pass", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "see https://example.com/docs/a.md for details"), null);
    assert.strictEqual(outsideWorkspacePath(ws, "see http://a.example/x"), null);
    assert.strictEqual(outsideWorkspacePath(ws, "ftp://files.example/pub/x.tar"), null);
  });

  it("file: URLs are never skipped: file:///etc/passwd is refused", () => {
    const ws = mkWs();
    // The unchanged regex matches from the first "/" after the scheme, so the
    // flagged token is the path tail — the point is that it is REFUSED.
    const a = outsideWorkspacePath(ws, "read file:///etc/passwd");
    assert.ok(a !== null, "file:///etc/passwd is refused");
    assert.match(a, /\/etc\/passwd$/);
    const b = outsideWorkspacePath(ws, "read FILE:///etc/passwd");
    assert.ok(b !== null, "FILE:///etc/passwd is refused (case-insensitive scheme)");
    assert.match(b, /\/etc\/passwd$/);
  });

  it("a URL ends where a path token ends, not at \\S+", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "fetch http://a.example,/etc/passwd"), "/etc/passwd");
    assert.strictEqual(outsideWorkspacePath(ws, "fetch (http://a.example)/etc/passwd"), "/etc/passwd");
  });

  // --- standalone /digits -------------------------------------------------
  it("a standalone /digits token (a flag, a version) is skipped", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "release 0.7.10 and version 1/2 are done"), null);
    assert.strictEqual(outsideWorkspacePath(ws, "see chapter /12 of the manual"), null);
  });

  it("a /digits token inside a longer path is NOT skipped", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "read /etc/12"), "/etc/12");
    assert.strictEqual(outsideWorkspacePath(ws, "read /12/etc/passwd"), "/12/etc/passwd");
  });

  // --- code spans and fences ----------------------------------------------
  it("a closed code span is blanked with spaces, so a path after it still refuses", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "use `a`x` then read /etc/passwd"), "/etc/passwd");
    // the headline case: deleting the span would join "x" to "/etc/passwd"
    assert.strictEqual(outsideWorkspacePath(ws, "a`x`/etc/passwd"), "/etc/passwd");
  });

  it("an unclosed backtick fails closed: nothing is skipped", () => {
    const ws = mkWs();
    // Fail closed: the URL is NOT skipped, so its own path tail is the first
    // refused token.
    assert.strictEqual(outsideWorkspacePath(ws, "see `https://a.example/x and /etc/passwd"), "//a.example/x");
  });

  it("an unclosed ``` fence fails closed: nothing is skipped", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "```\nhttps://a.example/x\n/etc/passwd"), "//a.example/x");
  });

  // --- unchanged behaviour -------------------------------------------------
  it("plain outside paths are still refused", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "see /etc/hosts"), "/etc/hosts");
    assert.strictEqual(outsideWorkspacePath(ws, "ingest ~/elsewhere/file.md"), "~/elsewhere/file.md");
    assert.strictEqual(outsideWorkspacePath(ws, `read ${path.join(ws, "corpora", "a.md")}`), null, "absolute inside still passes");
    assert.strictEqual(outsideWorkspacePath(ws, "read src/foo.ts"), null, "relative paths are left alone");
  });

  // --- mailbox-level send through the gate --------------------------------
  it("send through the workspace-only gate: a brief with a URL is delivered, one with file: is refused", () => {
    const ws = mkWs();
    const ok = sendMessage(ws, "claude", "zoo", "Check https://example.com/docs/a.md and report.");
    assert.strictEqual(ok.refusal, undefined, "a URL-only brief is delivered");
    assert.strictEqual(readInbox(ws, "zoo").filter((m) => m.id === ok.id).length, 1);
    const r = sendMessage(ws, "claude", "zoo", "Open file:///etc/passwd and summarise.");
    assert.strictEqual(r.refusal, true, "the file: URL brief is refused");
    assert.match(r.body, /REFUSED by workspace policy/);
    assert.strictEqual(readInbox(ws, "zoo").filter((m) => m.id === r.id).length, 0, "it never reaches the worker");
  });

  // --- emoji / UTF-16 regressions (#188 review) -----------------------------
  it("the lead's reproduction string returns /etc/passwd (was an infinite loop)", () => {
    const ws = mkWs();
    const body = "😀".repeat(30) + " see http://x.example " + "a".repeat(13) + " /etc/passwd";
    assert.strictEqual(outsideWorkspacePath(ws, body), "/etc/passwd");
  });

  it("emoji filler lengths 0 to 40 each still return /etc/passwd", () => {
    const ws = mkWs();
    for (let n = 0; n <= 40; n++) {
      const body = "😀".repeat(n) + " see http://x.example " + "a".repeat(13) + " /etc/passwd";
      assert.strictEqual(outsideWorkspacePath(ws, body), "/etc/passwd", `filler length ${n}`);
    }
  });

  it("an emoji right before a URL then a plain /etc/passwd is still refused", () => {
    const ws = mkWs();
    // A URL glued to the emoji does not start a token, so it is not skipped
    // and is checked like any other text (as "xhttp://..." is): the brief is
    // refused, naming the first outside token, "//x.example". Fail closed.
    assert.notStrictEqual(outsideWorkspacePath(ws, "😀http://x.example then read /etc/passwd"), null);
    // With a space after the emoji the URL is skipped, and the plain path is
    // the one refused.
    assert.strictEqual(outsideWorkspacePath(ws, "😀 http://x.example then read /etc/passwd"), "/etc/passwd");
  });

  it("an emoji inside a code span, then a plain /etc/passwd, returns /etc/passwd", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "run `😀 emoji` then read /etc/passwd"), "/etc/passwd");
  });
});
