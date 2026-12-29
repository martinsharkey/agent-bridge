// #212: a prompt the approval daemon queues for triage is not pre-approved and
// not rejected, so the lead must be told at once, with what is needed to decide it.
import { describe, it } from "node:test";
import assert from "node:assert";
// @ts-ignore: plain JS module
import * as daemon from "../extension/approval-daemon.js";

describe("#212 queued prompt notice for the lead", () => {
  const hash = "a".repeat(64);
  const text = (daemon as any).queuedNoticeText({ seat: "zoo", rule: "odd-shape", command: "perl -0pi -e 's/a/b/' file.ts", hash });

  it("names the seat, the rule and the command", () => {
    assert.match(text, /seat zoo/);
    assert.match(text, /odd-shape/);
    assert.match(text, /perl -0pi/);
  });

  it("carries the full hash and says how to decide it", () => {
    assert.ok(text.includes(hash), "the full hash is in the notice");
    assert.match(text, /decide/i);
  });

  it("says it was not approved or rejected by the helper", () => {
    assert.match(text, /not (been )?(approved|rejected)|neither approved nor rejected/i);
  });

  it("truncates a very long command", () => {
    const long = (daemon as any).queuedNoticeText({ seat: "zoo", rule: "odd-shape", command: "x".repeat(5000), hash });
    assert.ok(long.length < 1200, `notice stays short, got ${long.length}`);
  });
});
