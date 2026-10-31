// v0.6.8 Part 4: setup from .workspace-profile.json (layout spec §3 rules 2-3,
// §7 tests). init reads the profile and installs each registry tool listed in
// it, along with the bundles it names (the v0.6.6 opt-in bundles). Example:
// `backlog` installs backlog.md 1.55.3, pinned in registry/tools.json. The
// generated host configs use host variables only, and are git-ignored;
// .workspace-profile.json itself is not.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { seedRuntime } from "./helpers/seed-runtime.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const integ = require(path.join(root, "extension", "integrations.js"));

const runCli = (ws: string, args: string[], env: Record<string, string> = {}) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, "init", ws, ...args], { encoding: "utf8", env: { ...process.env, ...env } }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

describe("v0.6.8 Part 4: setup from .workspace-profile.json", () => {
  it("installWorkspaceTools installs the pinned backlog.md 1.55.3 and its bundle", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-prof-"));
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: [{ id: "backlog.md" }] }));
    // The npm install is injectable: a fake that records the pin and lays out
    // the CLI where a real npm install puts it.
    const installs: string[] = [];
    const r = await integ.installWorkspaceTools(ws, {
      bundlesRoot: path.join(root, "integrations"),
      npmInstall: async (prefix: string, spec: string) => {
        installs.push(`${prefix}|${spec}`);
        const m = /^backlog\.md@(\d+\.\d+\.\d+)$/.exec(spec);
        assert.ok(m, `pinned spec, got ${spec}`);
        const cliJs = path.join(prefix, "node_modules", "backlog.md", "cli.js");
        fs.mkdirSync(path.dirname(cliJs), { recursive: true });
        fs.writeFileSync(cliJs, `// backlog.md ${m[1]}\n`);
        fs.writeFileSync(path.join(prefix, "node_modules", "backlog.md", "package.json"), JSON.stringify({ name: "backlog.md", version: m[1] }));
      },
    });
    // Pinned to 1.55.3 from registry/tools.json.
    assert.deepStrictEqual(installs, [`${path.join(ws, "tools", "backlog.md")}|backlog.md@1.55.3`], JSON.stringify(installs));
    // The bundle the tool maps to (backlog.md -> backlog-md) installed too.
    assert.ok(r.tools.some((t: any) => t.id === "backlog.md" && t.version === "1.55.3"), JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")), "bundle config installed");
    assert.ok(fs.existsSync(path.join(ws, "tools", "backlog.md", "node_modules", "backlog.md", "cli.js")), "CLI installed at the profile's default path");
  });

  it("init with a profile listing backlog writes host configs with host variables only, git-ignores them, and keeps the profile tracked", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-prof-init-"));
    seedRuntime(ws);
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: [{ id: "backlog.md" }] }));
    const r = runCli(ws, ["--hosts", "claude-code,zoo,ibm-bob"]);
    assert.strictEqual(r.code, 0, r.out);
    // The backlog MCP server entry is written into each host config, with
    // host variables only (no /Users/, C:\, ~ or ${HOME} anywhere).
    const files = [path.join(ws, ".mcp.json"), path.join(ws, ".roo", "mcp.json"), path.join(ws, ".bob", "mcp.json")];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      assert.ok(!/\/Users\/|C:\\|~\/|\$\{HOME\}/.test(text), `no home or absolute path in ${f}: ${text}`);
      const cfg = JSON.parse(text);
      const entry = (cfg.mcpServers ?? cfg.servers ?? {})["backlog.md"];
      assert.ok(entry, `backlog entry in ${f}`);
      assert.match(JSON.stringify(entry.args), /\$\{workspaceFolder\}|\$\{CLAUDE_PROJECT_DIR/);
    }
    // The generated configs are git-ignored; the profile is not.
    const gi = fs.readFileSync(path.join(ws, ".gitignore"), "utf8");
    for (const rel of [".mcp.json", ".roo/mcp.json", ".bob/mcp.json"]) assert.ok(new RegExp(`^${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").test(gi), `${rel} git-ignored`);
    assert.ok(!/^\.workspace-profile\.json$/m.test(gi), "the profile is not git-ignored");
  });

  it("init's closing Next hint points at the workspace runtime's VSIX, not the home install", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-prof-hint-"));
    const version = seedRuntime(ws);
    const r = runCli(ws, ["--hosts", "zoo"]);
    assert.strictEqual(r.code, 0, r.out);
    // The hint must name <ws>/.agent-bridge/runtime/<version>/extension/agent-bridge.vsix
    // (the README's once-per-machine install section), never the legacy home path.
    assert.ok(r.out.includes(path.join(ws, ".agent-bridge", "runtime", version, "extension", "agent-bridge.vsix")), `hint names the runtime VSIX: ${r.out}`);
    assert.ok(!/extension\/agent-bridge\.vsix/.test(r.out.replace(path.join(ws, ".agent-bridge", "runtime", version, "extension", "agent-bridge.vsix"), "")), `no non-runtime VSIX path in the hint: ${r.out}`);
  });

  it("init writes the registry tool entries the profile lists (session-memory), data under the workspace", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-prof-reg-"));
    seedRuntime(ws);
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "session-memory" }] }));
    const r = runCli(ws, ["--hosts", "zoo"]);
    assert.strictEqual(r.code, 0, r.out);
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    const sm = cfg.mcpServers["session-memory"];
    assert.ok(sm, "session-memory entry written");
    assert.match(JSON.stringify(sm.args), /registry\/session-memory\/server\.py/);
    assert.match(JSON.stringify(sm.args), /\$\{workspaceFolder\}/);
    assert.ok(!/\/Users\/|~\/|\$\{HOME\}/.test(JSON.stringify(sm)), "no home or absolute path");
  });
});
