// #95 (owner, 2026-10-31: "The bridge is not enabling the environment tools on
// first deployment and agents don't know what they are supposed to do.
// [one workspace's lead] had no [idea] about backlog md").
//
// Three requirements, P0 for the next minor release:
// 1. A DEFAULT TOOLSET on first deployment, not opt-in: init and doctor --fix
//    install the Backlog.md board (registry-pinned) and the shared library
//    (#85) without the profile naming them. The profile can only add tools or
//    opt a tool out explicitly ({ "id": "backlog.md", "optOut": true }).
// 2. A generated .agent-bridge/GUIDE.md — the workspace's tools and how to use
//    them, the rules, the ADLC process, and where the plan and backlog live —
//    generated from the installed toolset so it is always current. The
//    session-start hook output and every worker task preamble point to it.
// 3. Acceptance: a fresh workspace with only a lead, after one init — the
//    board exists, doctor shows the tools, a new worker's first task text
//    names the board and the rules, the lead's session-start output names them
//    too.
//
// The npm install is injected everywhere (never the network); the board's
// presence is asserted through the bundle files installWorkspaceTools lays
// down (backlog/config.yml) and the tool state, the way profile-setup does.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { seedRuntime } from "./helpers/seed-runtime.js";
import { DEFAULT_INSTRUCTIONS, workerInstructions } from "../server/src/policy.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const integ = require(path.join(root, "extension", "integrations.js"));

const PIN = "1.55.3"; // registry/tools.json pin, asserted below too

/** The fake npm install from profile-setup.test.ts: records the pin, lays out
 *  the CLI where a real install puts it. Injected through env so the CLI's own
 *  default installer is never reached. */
const fakeNpmInstallModule = path.join(root, "test", "fixtures", "v073-fake-npm.cjs");

const runCli = (ws: string, args: string[], env: Record<string, string> = {}) => {
  try {
    return {
      code: 0,
      out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], {
        encoding: "utf8",
        env: { ...process.env, ...env },
      }),
    };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

const fakeNpmEnv = (installs: string[]) => ({
  AGENT_BRIDGE_NPM_INSTALL: fakeNpmInstallModule,
  AB_V073_INSTALLS: installs.join("\n"),
});

// doctor's `versions` check reads the VSIX installed in the REAL home
// (~/.vscode-insiders/extensions, registry extensionsDirs) and compares it to
// the repo — a test must not depend on the machine's installed extension. The
// existing doctor CLI test (doctor.test.ts, "agent-bridge doctor CLI")
// isolates it with AGENT_BRIDGE_REPO pointing at a temp repo; the same
// mechanism is used here. The temp repo carries what doctor needs — the built
// server, extension/updater.js (findInstalledVsix's comparator), the
// extension installer + registry/tools.json (so the toolset check still names
// the board) and its yaml dep — but NO hosts/registry.json, so
// findInstalledVsix finds no extensions dir: no machine VSIX, and `versions`
// WARNs ("no installed VSIX found") instead of comparing against 0.7.2. HOME
// is never touched.
let hermeticRepoCache: string | undefined;
const hermeticRepo = (): string => {
  if (hermeticRepoCache) return hermeticRepoCache;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-95-repo-"));
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  fs.cpSync(path.join(root, "server", "build"), path.join(repo, "server", "build"), { recursive: true });
  // server/package.json declares "type": "module"; without it Node loads the
  // copied server/build as CommonJS (observed on Node 20, doctor.test.ts).
  fs.cpSync(path.join(root, "server", "package.json"), path.join(repo, "server", "package.json"));
  fs.mkdirSync(path.join(repo, "extension"), { recursive: true });
  fs.cpSync(path.join(root, "extension", "updater.js"), path.join(repo, "extension", "updater.js"));
  fs.cpSync(path.join(root, "extension", "integrations.js"), path.join(repo, "extension", "integrations.js"));
  fs.cpSync(path.join(root, "registry"), path.join(repo, "registry"), { recursive: true });
  fs.cpSync(path.join(root, "node_modules", "yaml"), path.join(repo, "node_modules", "yaml"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(repo, "server", "package.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, "server", "package.json"), "utf8")), version }));
  fs.writeFileSync(path.join(repo, "extension", "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  hermeticRepoCache = repo;
  return repo;
};

/** fakeNpmEnv plus the hermetic AGENT_BRIDGE_REPO, for doctor-touching runs. */
const hermeticEnv = (installs: string[]): Record<string, string> => ({
  ...fakeNpmEnv(installs),
  AGENT_BRIDGE_REPO: hermeticRepo(),
});

describe("#95: the default toolset installs without the profile naming it", () => {
  it("registry/tools.json pins backlog.md and marks it a default tool", () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
    const board = catalog.tools.find((t: any) => t.id === "backlog.md");
    assert.ok(board, "backlog.md in the catalog");
    assert.strictEqual(board.version, PIN);
    assert.strictEqual(board.default, true, "backlog.md is a default tool (#95)");
  });

  it("installWorkspaceTools installs the default toolset with NO profile at all", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-def-"));
    // NO .workspace-profile.json: the toolset is default, not opt-in.
    const installs: string[] = [];
    const r = await integ.installWorkspaceTools(ws, {
      bundlesRoot: path.join(root, "integrations"),
      npmInstall: async (prefix: string, spec: string) => {
        installs.push(`${prefix}|${spec}`);
        const m = /^backlog\.md@(\d+\.\d+\.\d+)$/.exec(spec);
        assert.ok(m, `pinned spec, got ${spec}`);
        fs.mkdirSync(path.join(prefix, "node_modules", "backlog.md"), { recursive: true });
        fs.writeFileSync(path.join(prefix, "node_modules", "backlog.md", "cli.js"), `// backlog.md ${m[1]}\n`);
        fs.writeFileSync(path.join(prefix, "node_modules", "backlog.md", "package.json"), JSON.stringify({ name: "backlog.md", version: m[1] }));
      },
    });
    assert.deepStrictEqual(installs, [`${path.join(ws, "tools", "backlog.md")}|backlog.md@${PIN}`], JSON.stringify(installs));
    assert.ok(r.tools.some((t: any) => t.id === "backlog.md" && t.version === PIN), JSON.stringify(r));
    assert.ok(r.bundles.includes("backlog-md"), "the board bundle rides along");
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")), "board config installed");
  });

  it("an explicit profile opt-out skips the default tool", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-def-out-"));
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: [{ id: "backlog.md", optOut: true }] }));
    const r = await integ.installWorkspaceTools(ws, {
      bundlesRoot: path.join(root, "integrations"),
      npmInstall: async () => {
        throw new Error("npm must not run for an opted-out tool");
      },
    });
    assert.deepStrictEqual(r.tools, [], JSON.stringify(r));
    assert.deepStrictEqual(r.bundles, [], JSON.stringify(r));
    assert.ok(!fs.existsSync(path.join(ws, "tools", "backlog.md")), "nothing installed");
  });

  it("init with no profile installs the board and writes its MCP entry with host variables only", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-def-init-"));
    seedRuntime(ws);
    // No .workspace-profile.json: defaults alone must do it.
    const r = runCli(ws, ["init", "--hosts", "claude-code,zoo"], fakeNpmEnv([]));
    assert.strictEqual(r.code, 0, r.out);
    const files = [path.join(ws, ".mcp.json"), path.join(ws, ".roo", "mcp.json")];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      assert.ok(!/\/Users\/|C:\\|~\/|\$\{HOME\}/.test(text), `no home or absolute path in ${f}: ${text}`);
      const cfg = JSON.parse(text);
      const entry = (cfg.mcpServers ?? cfg.servers ?? {})["backlog.md"];
      assert.ok(entry, `backlog entry in ${f}`);
      assert.match(JSON.stringify(entry.args), /\$\{workspaceFolder\}|\$\{CLAUDE_PROJECT_DIR/);
    }
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")), "board config installed by init");
  });

  it("doctor --fix installs the missing default toolset (self-heal path)", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-def-fix-"));
    seedRuntime(ws);
    // A workspace that was initialised BEFORE the default toolset: recorded
    // hosts exist, but no board. doctor --fix must bring it in.
    const r0 = runCli(ws, ["init", "--hosts", "zoo"], fakeNpmEnv([]));
    assert.strictEqual(r0.code, 0, r0.out);
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")));
    fs.rmSync(path.join(ws, "backlog"), { recursive: true, force: true });
    fs.rmSync(path.join(ws, "tools"), { recursive: true, force: true });
    // Wipe the bundle state so the install is genuinely fresh for the fix.
    fs.rmSync(path.join(ws, ".agent-bridge", "integrations"), { recursive: true, force: true });
    // Hermetic AGENT_BRIDGE_REPO: doctor's versions check must not read the
    // VSIX installed in the real home.
    const r = runCli(ws, ["doctor", "--fix"], hermeticEnv([]));
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")), "doctor --fix restored the board");
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    assert.ok(cfg.mcpServers["backlog.md"], "backlog entry restored");
  });
});

describe("#95: the shared library ships with the bridge and lands in the runtime", () => {
  it("library/ holds the owner rules, the worker-command rulebook and the ADLC process, with a catalogue", () => {
    for (const rel of [
      "library/owner-rules.md",
      "library/worker-commands.md",
      "library/adlc.md",
      "library/CATALOG.json",
    ]) {
      assert.ok(fs.existsSync(path.join(root, rel)), `${rel} ships in the tree`);
    }
    const cat = JSON.parse(fs.readFileSync(path.join(root, "library", "CATALOG.json"), "utf8"));
    const ids = (cat.documents ?? []).map((d: any) => d.id);
    for (const id of ["owner-rules", "worker-commands", "adlc"]) {
      assert.ok(ids.includes(id), `${id} catalogued`);
      const doc = cat.documents.find((d: any) => d.id === id);
      assert.match(String(doc.sha256), /^[0-9a-f]{64}$/, `${id} has a sha256`);
    }
  });

  it("a fresh runtime's library matches its catalogue sha256s", () => {
    // The library travels with the runtime (it is copied into
    // .agent-bridge/runtime/<version>/library by the runtime install). This
    // test asserts the CONTENT contract: every catalogue sha256 matches the
    // file on disk in the tree.
    const { createHash } = require("node:crypto");
    const cat = JSON.parse(fs.readFileSync(path.join(root, "library", "CATALOG.json"), "utf8"));
    for (const doc of cat.documents ?? []) {
      const file = path.join(root, "library", doc.file);
      const sha = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      assert.strictEqual(sha, doc.sha256, `${doc.file} matches its catalogue sha256`);
    }
  });
});

describe("#95: the generated .agent-bridge/GUIDE.md", () => {
  it("init generates GUIDE.md naming the tools, the rules, the ADLC and where the plan and backlog live", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-guide-"));
    seedRuntime(ws);
    const r = runCli(ws, ["init", "--hosts", "claude-code,zoo"], fakeNpmEnv([]));
    assert.strictEqual(r.code, 0, r.out);
    const guide = fs.readFileSync(path.join(ws, ".agent-bridge", "GUIDE.md"), "utf8");
    // The board (CLI + MCP) and how to use it.
    assert.match(guide, /backlog\.md/, "the board is named");
    assert.match(guide, /backlog/, "the board CLI is named");
    assert.match(guide, /mcp/i, "the MCP server is named");
    // The bridge's own coordination tools.
    assert.match(guide, /ask/, "the bridge's ask is named");
    assert.match(guide, /decide/, "the bridge's decide is named");
    // The rules: owner rules + worker command rulebook, by name and path.
    assert.match(guide, /owner rules/i);
    assert.match(guide, /worker-commands|worker command/i);
    // The ADLC process.
    assert.match(guide, /ADLC/i);
    // Where the plan and backlog live.
    assert.match(guide, /backlog\//, "the backlog folder is named");
    // Generated, bridge-owned: it says so.
    assert.match(guide, /generated/i);
  });

  it("the GUIDE is generated from the installed toolset: an opted-out board is not named as a tool", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-guide-out-"));
    seedRuntime(ws);
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: [{ id: "backlog.md", optOut: true }] }));
    const r = runCli(ws, ["init", "--hosts", "zoo"], fakeNpmEnv([]));
    assert.strictEqual(r.code, 0, r.out);
    const guide = fs.readFileSync(path.join(ws, ".agent-bridge", "GUIDE.md"), "utf8");
    assert.doesNotMatch(guide, /backlog\.md CLI/, "the opted-out tool is not presented as installed");
  });

  it("regenerating keeps GUIDE.md current (doctor --fix rewrites it)", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-guide-fix-"));
    seedRuntime(ws);
    runCli(ws, ["init", "--hosts", "zoo"], fakeNpmEnv([]));
    // An owner edit is overwritten: the file is bridge-owned and generated.
    fs.writeFileSync(path.join(ws, ".agent-bridge", "GUIDE.md"), "stale by hand\n");
    // Hermetic AGENT_BRIDGE_REPO: doctor's versions check must not read the
    // VSIX installed in the real home.
    const r = runCli(ws, ["doctor", "--fix"], hermeticEnv([]));
    assert.strictEqual(r.code, 0, r.out);
    const guide = fs.readFileSync(path.join(ws, ".agent-bridge", "GUIDE.md"), "utf8");
    assert.match(guide, /ADLC/, "regenerated, not the hand edit");
  });
});

describe("#95: preamble and session-start point at the GUIDE", () => {
  it("the doorbell preamble names the GUIDE path", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-pream-"));
    seedRuntime(ws);
    runCli(ws, ["init", "--hosts", "claude-code,zoo"], fakeNpmEnv([]));
    // The preamble is built by workerInstructions; with no policy it is the
    // default instruction, which must now name the GUIDE. Imported from source
    // (tsx): the built mailbox.js is ESM, and this is the same constant.
    assert.match(
      DEFAULT_INSTRUCTIONS,
      /\.agent-bridge\/GUIDE\.md/,
      "the default instruction points at the GUIDE",
    );
  });

  it("the lead's session-start output names the board and the rules", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-sess-"));
    seedRuntime(ws);
    runCli(ws, ["init", "--hosts", "claude-code,zoo"], fakeNpmEnv([]));
    const out = runCli(ws, ["session-start"], {}).out;
    assert.match(out, /\.agent-bridge\/GUIDE\.md/, `session-start points at the GUIDE: ${out}`);
  });
});

describe("#95 acceptance: a fresh workspace with only a lead, after one init", () => {
  it("the board exists and opens; doctor shows the tools; the worker preamble and session-start name them", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-accept-"));
    const version = seedRuntime(ws);
    // A lead-only workspace: no workers registered, a policy naming the lead.
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "acceptance", lead: "claude" }));

    // One init, run by the lead.
    const r = runCli(ws, ["init", "--hosts", "claude-code,zoo"], fakeNpmEnv([]));
    assert.strictEqual(r.code, 0, r.out);

    // The board exists and opens: installed at the pin, config + guide present.
    const pkg = JSON.parse(fs.readFileSync(path.join(ws, "tools", "backlog.md", "node_modules", "backlog.md", "package.json"), "utf8"));
    assert.strictEqual(pkg.version, PIN, "board installed at the registry pin");
    assert.ok(fs.existsSync(path.join(ws, "backlog", "config.yml")), "board config exists");
    assert.ok(fs.existsSync(path.join(ws, "backlog", "docs", "guides", "board", "doc-1 - How-this-board-works.md")), "board guide exists (opens in the sidebar)");

    // The library landed in the runtime.
    assert.ok(fs.existsSync(path.join(ws, ".agent-bridge", "runtime", version, "library", "adlc.md")), "library in the runtime");

    // doctor shows the tools. Hermetic AGENT_BRIDGE_REPO: the versions check
    // must not read the VSIX installed in the real home.
    const dj = runCli(ws, ["doctor", "--json"], hermeticEnv([])).out;
    const report = JSON.parse(dj);
    const fails = (report.checks ?? []).filter((c: any) => c.status === "FAIL");
    assert.deepStrictEqual(fails.map((c: any) => `${c.name}: ${c.detail}`), [], "no FAIL checks");
    const boardCheck = (report.checks ?? []).find((c: any) => /toolset|tools/.test(c.name));
    assert.ok(boardCheck, `a toolset check exists: ${JSON.stringify(report.checks.map((c: any) => c.name))}`);
    assert.match(boardCheck.detail, /backlog\.md/, "doctor's toolset check names the board");

    // A new worker's first task text names the board and the rules: the
    // doorbell preamble is built from workerInstructions + the GUIDE pointer.
    const mb = require(path.join(root, "server", "build", "mailbox.js"));
    const preamble = mb.workerInstructions(undefined, "zoo");
    assert.match(preamble, /\.agent-bridge\/GUIDE\.md/, "preamble points at the GUIDE");
    const guide = fs.readFileSync(path.join(ws, ".agent-bridge", "GUIDE.md"), "utf8");
    assert.match(guide, /backlog\.md/, "the GUIDE names the board");
    assert.match(guide, /owner rules/i, "the GUIDE names the rules");

    // The lead's session-start output names them too.
    const out = runCli(ws, ["session-start"], {}).out;
    assert.match(out, /\.agent-bridge\/GUIDE\.md/, "session-start points at the GUIDE");
  });
});
