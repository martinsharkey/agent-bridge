// What GUIDE.md tells an agent must be true: real Backlog.md tool names and CLI forms,
// the board's setup, and the bridge's control tools (interrupt, queue, needs, discover,
// lookup_integration, mesh) that agents otherwise never learn about.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { BRIDGE_TOOLS } from "../server/src/hosts.js";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const { guideText } = require(path.join(root, "extension", "guide.js"));
const catalog = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
const backlogTools: string[] = JSON.parse(fs.readFileSync(path.join(root, "test", "fixtures", "backlog-md-1.55.3-tools-list.json"), "utf8")).tools;

const withBoard = guideText("/ws", catalog, { tools: [{ id: "backlog.md", version: "1.55.3", path: "tools/backlog.md" }] });
const optedOut = guideText("/ws", catalog, { tools: [] });

describe("GUIDE.md text an agent relies on", () => {
  it("names only Backlog.md tools and commands that exist in 1.55.3", () => {
    for (const invented of ["create_task", "list_tasks", "update_task", "get_task", "backlog_help", "backlog list", "backlog create"]) {
      assert.ok(!withBoard.includes(invented), `${invented} is not a 1.55.3 tool or command`);
    }
    for (const real of ["task_list", "task_view", "task_create", "task_edit", "get_backlog_instructions"]) {
      assert.ok(backlogTools.includes(real), `${real} is in the recorded tools/list`);
      assert.ok(withBoard.includes(real), `the guide names ${real}`);
    }
    for (const cmd of ["backlog task list", "backlog task create", "backlog task edit"]) assert.ok(withBoard.includes(cmd), cmd);
  });

  it("tells the agent the board is already set up and not to run backlog init", () => {
    assert.match(withBoard, /Already set up/);
    assert.match(withBoard, /Do not run `backlog init`/);
    assert.match(withBoard, /No Backlog\.md project found/);
    assert.doesNotMatch(optedOut, /Do not run `backlog init`/);
  });

  it("explains interrupt, the queue tools, who may use them and that they are audited", () => {
    for (const must of ["interruptibleBy", "audited", "queue_drop", "queue_reorder", "INTERRUPTED", "`reload", "update_check"]) {
      assert.ok(withBoard.includes(must), `the guide mentions ${must}`);
    }
  });

  it("covers needs, discover, lookup_integration, the reply exception and the mesh defaults", () => {
    for (const must of ["`needs`", "git:push", "shell:any", "`discover", "`lookup_integration", "attempt_completion", "mesh caps", "Node 24.7"]) {
      assert.ok(withBoard.includes(must), `the guide mentions ${must}`);
    }
  });

  it("only names bridge tools that exist when it writes them as MCP tools", () => {
    for (const t of ["interrupt", "queue", "queue_drop", "queue_reorder", "reload", "update_check", "discover", "lookup_integration", "note", "resume", "transcript"]) {
      assert.ok((BRIDGE_TOOLS as readonly string[]).includes(t), `${t} is a registered bridge tool`);
    }
  });
});
