import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { writeInitMarker } from "../server/src/workspace.js";
import { allMessages, replyTo, sendMessage } from "../server/src/mailbox.js";

function workspaceWithRequest() {
  const ws = mkdtemp("ab-v171-reply-");
  writeInitMarker(ws, { hosts: [], via: "init" });
  const request = sendMessage(ws, "claude", "zoo", "complete this task");
  const requests = path.join(ws, ".agent-bridge", "requests");
  fs.mkdirSync(requests, { recursive: true });
  fs.writeFileSync(path.join(requests, `${request.id}.json`), JSON.stringify({ msgId: request.id }));
  return { ws, request, requests };
}

describe("v171 closed request replies", () => {
  it("refuses a second reply before publishing anything after terminal close", () => {
    const { ws, request } = workspaceWithRequest();
    replyTo(ws, "zoo", request.id, "first answer");

    assert.throws(() => replyTo(ws, "zoo", request.id, "late answer"), /already closed/i);
    const replies = allMessages(ws).filter((message) => message.replyTo === request.id && message.from === "zoo");
    assert.strictEqual(replies.length, 1, "a closed request has one terminal reply");
    assert.strictEqual(replies[0].body, "first answer");
  });

  it("does not publish a reply when a terminal tombstone already exists", () => {
    const { ws, request, requests } = workspaceWithRequest();
    fs.renameSync(path.join(requests, `${request.id}.json`), path.join(requests, `closed-${request.id}.json`));

    assert.throws(() => replyTo(ws, "zoo", request.id, "late answer"), /already closed/i);
    assert.strictEqual(allMessages(ws).filter((message) => message.replyTo === request.id && message.from === "zoo").length, 0);
  });
});
