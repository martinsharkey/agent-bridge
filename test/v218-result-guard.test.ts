import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { writeInitMarker } from "../server/src/workspace.js";
import { allMessages, replyTo, sendMessage } from "../server/src/mailbox.js";

describe("terminal reply guard regression", () => {
  it("second reply does not publish after a request is closed", () => {
    const ws = mkdtemp("ab-v218-reply-guard-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    const request = sendMessage(ws, "claude", "zoo", "work");
    const dir = path.join(ws, ".agent-bridge", "requests");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${request.id}.json`), JSON.stringify({ msgId: request.id }));
    replyTo(ws, "zoo", request.id, "first");
    assert.throws(() => replyTo(ws, "zoo", request.id, "late"), /already closed/i);
    assert.strictEqual(allMessages(ws).filter((m) => m.replyTo === request.id && m.from === "zoo").length, 1);
  });
});
