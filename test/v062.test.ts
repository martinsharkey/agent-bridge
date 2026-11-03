// v0.6.2 follow-up: #42 (init alwaysAllow missing cancel) and #43 (doctor
// VSIX lookup across registered hosts + numeric version sort).
// H (#42): for EVERY registry host with an alwaysAllowKey, init's alwaysAllow
// equals toolsList() — and no literal copy of the tool list exists outside
// server/src/hosts.ts.
// I (#43): findInstalledVsix searches every registered host's extensionsDirs
// (registry-driven, `~` expanded via os.homedir()), $VSCODE_EXTENSIONS_DIR
// wins, and the highest version is picked numerically (compareVersions).
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { loadRegistry, toolsList } from "../server/src/hosts.js";
import { findInstalledVsix } from "../server/src/doctor.js";
import { createRequire } from "node:module";
import { seedRuntime } from "./helpers/seed-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const require = createRequire(import.meta.url);
// The updater's own compareVersions, reused (never a new one).
const { compareVersions } = require(path.join(root, "extension", "updater.js"));
const tmp = (p: string) => mkdtemp(p);

describe("H (#42): init writes the shared tool list into every alwaysAllow host", () => {
  const reg = loadRegistry(root);
  for (const host of reg.hosts.filter((h) => h.mcpConfig.alwaysAllowKey)) {
    if (!host.mcpConfig.path || host.mcpConfig.scope === "user") continue;
    it(`init --hosts ${host.id}: alwaysAllow equals toolsList()`, () => {
      const ws = tmp("ab-42-");
      seedRuntime(ws);
      execFileSync(process.execPath, [cli, "init", ws, "--hosts", host.id]);
      const cfg = JSON.parse(fs.readFileSync(path.join(ws, ...host.mcpConfig.path.split("/")), "utf8"));
      const entry = (cfg.servers ?? cfg.mcpServers)["agent-bridge"];
      assert.ok(entry, `agent-bridge entry in ${host.mcpConfig.path}`);
      assert.deepStrictEqual(
        entry[host.mcpConfig.alwaysAllowKey!],
        toolsList(),
        `${host.id}: alwaysAllow must be exactly the shared tool list (was missing cancel — #42)`
      );
    });
  }

  it("no literal copy of the tool list outside server/src/hosts.ts (noliterals-style sweep)", () => {
    // Any file (other than server/src/hosts.ts and test files) that contains a
    // literal array holding the tool names is a second copy waiting to drift.
    const tools = toolsList();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        // v0.7.7: tmp/ is git-ignored scratch — the test runner's per-run
        // folders live there (<repo root>/tmp/abt), holding this very test's
        // init output; not repo code.
        if (e.name === "node_modules" || e.name === "build" || e.name === ".git" || (dir === root && e.name === "tmp")) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(mjs|js|ts|json)$/.test(e.name)) files.push(p);
      }
    };
    walk(root);
    // Generated files are copied from hosts.ts by scripts/setup.mjs
    // (extension/hosts.mjs, extension/registry.json) — not hand copies.
    const GENERATED = new Set(["extension/hosts.mjs", "extension/registry.json", "extension/policy.mjs", "extension/mailbox.mjs"]);
    walk(root);
    for (const file of files) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (rel === "server/src/hosts.ts" || rel.startsWith("test/") || rel.startsWith("hosts/") || GENERATED.has(rel)) continue;
      const text = fs.readFileSync(file, "utf8");
      // A literal copy is a dense cluster of tool-name literals (an array), not
      // individual `registerTool("whoami", …)` registrations far apart: flag a
      // window of 12 lines holding 5 or more of the tool names as strings.
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const window = lines.slice(i, i + 12).join("\n");
        const hits = tools.filter((t) => window.includes(`"${t}"`)).length;
        if (hits >= 5) {
          assert.fail(`${rel}:${i + 1}: holds a literal copy of the bridge tool list — use hosts.toolsList() instead (#42)`);
        }
      }
    }
  });
});

describe("I (#43): doctor's installed-VSIX lookup", () => {
  const reg = loadRegistry(root);
  const dirs = reg.hosts.flatMap((h) => h.extensionsDirs ?? []);
  it("the registry carries extensionsDirs for the VS Code hosts, `~`-relative", () => {
    assert.ok(dirs.length > 0, "at least one host has extensionsDirs");
    for (const d of dirs) assert.match(d, /^~\//, "registry entries are `~`-relative so code expands them with os.homedir()");
  });

  it("picks the highest version numerically: -0.6.0 and -0.10.0 gives 0.10.0", () => {
    const dir = tmp("ab-43-ver-");
    for (const v of ["0.6.0", "0.10.0"]) {
      fs.mkdirSync(path.join(dir, `martinsharkey.agent-bridge-${v}`), { recursive: true });
      fs.writeFileSync(path.join(dir, `martinsharkey.agent-bridge-${v}`, "package.json"), JSON.stringify({ version: v }));
    }
    const found = findInstalledVsix(dir);
    assert.strictEqual(found, "0.10.0", "lexicographic sort would have picked 0.6.0");
    assert.ok(compareVersions("0.10.0", "0.6.0") > 0, "compareVersions is numeric (updater's own)");
  });

  it("finds the VSIX in a registry host's extensionsDir (a Bob-only machine), reporting nothing hard-coded", () => {
    // Every registered dir (except the explicit one) is empty; the VSIX sits in
    // one of the registry's dirs. Simulated by pointing HOME at a temp root
    // whose ~/.bobide-insiders/extensions holds the install.
    const home = tmp("ab-43-home-");
    const dir = path.join(home, ".bobide-insiders", "extensions");
    fs.mkdirSync(path.join(dir, "martinsharkey.agent-bridge-0.6.2"), { recursive: true });
    fs.writeFileSync(path.join(dir, "martinsharkey.agent-bridge-0.6.2", "package.json"), JSON.stringify({ version: "0.6.2" }));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete (env as any).VSCODE_EXTENSIONS_DIR;
    const found = findInstalledVsix(undefined, env);
    assert.strictEqual(found, "0.6.2", "a Bob-only machine must find its VSIX");
  });

  it("$VSCODE_EXTENSIONS_DIR still wins", () => {
    const home = tmp("ab-43-h2-");
    const envDir = tmp("ab-43-env-");
    for (const [base, v] of [[path.join(home, ".vscode", "extensions"), "0.6.0"], [envDir, "0.6.2"]] as const) {
      fs.mkdirSync(path.join(base, `martinsharkey.agent-bridge-${v}`), { recursive: true });
      fs.writeFileSync(path.join(base, `martinsharkey.agent-bridge-${v}`, "package.json"), JSON.stringify({ version: v }));
    }
    const env = { ...process.env, HOME: home, USERPROFILE: home, VSCODE_EXTENSIONS_DIR: envDir };
    assert.strictEqual(findInstalledVsix(undefined, env), "0.6.2");
  });
});
