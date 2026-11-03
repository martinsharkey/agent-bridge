// J (v0.6.1 brief): fresh-install acceptance test, per registry host — the
// owner's "deploy in a workspace" path as an automated test. For EACH host in
// hosts/registry.json: a temp workspace, a temp HOME holding that host's
// extension folder with an installed agent-bridge-<version> VSIX folder, run
// the real CLI `init <ws> --hosts <id>` then `doctor --json`, and assert no
// FAIL checks. Would have caught both #42 (incomplete alwaysAllow) and #43
// (missing extension dir).
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { loadRegistry } from "../server/src/hosts.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const ownVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const reg = loadRegistry(root);

describe("J: fresh install is accepted for every registry host", () => {
  for (const host of reg.hosts) {
    it(`${host.id}: init then doctor --json reports no FAIL`, {
      timeout: 60000,
      skip: host.id === "codex" && process.platform === "win32" ? "native CLI shim fixture is POSIX-only" : false,
    }, () => {
      const ws = mkdtemp(`ab-fresh-${host.id}-`);
      // A temp HOME with this host's extension folder and an installed VSIX,
      // so findInstalledVsix resolves the way it would on the owner's machine.
      const home = mkdtemp(`ab-fresh-home-${host.id}-`);
      for (const dir of host.extensionsDirs ?? []) {
        const ext = dir.replace(/^~/, home);
        const vsixDir = path.join(ext, `martinsharkey.agent-bridge-${ownVersion}`);
        fs.mkdirSync(vsixDir, { recursive: true });
        fs.writeFileSync(path.join(vsixDir, "package.json"), JSON.stringify({ name: "agent-bridge", publisher: "martinsharkey", version: ownVersion }));
      }
      const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
      delete env.VSCODE_EXTENSIONS_DIR;
      if (host.id === "codex") {
        // Codex registration is user-scoped and must use Codex's own CLI.
        // Give the fresh synthetic home a fake CLI rather than accidentally
        // consulting the developer's real user registration.
        const fakeCli = path.join(root, "test", "fixtures", "fake-codex-cli.mjs");
        const codexState = path.join(home, "fake-codex-state.json");
        const codexExecutable = path.join(home, ...host.cliPath!.replace(/^~[\\/]/, "").split(/[\\/]/));
        fs.mkdirSync(path.dirname(codexExecutable), { recursive: true });
        const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
        fs.writeFileSync(codexExecutable, "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(fakeCli) + " \"$@\"\n");
        fs.chmodSync(codexExecutable, 0o755);
        env.AB_FAKE_CODEX_STATE = codexState;
      }
      // v0.6.8 (#53): init writes workspace-runtime paths, so the workspace
      // needs the runtime the release installs (server entry + CLI), as setup
      // puts there. Seeded from this tree's own build.
      const runtime = path.join(ws, ".agent-bridge", "runtime", ownVersion);
      fs.mkdirSync(path.join(runtime, "server", "build"), { recursive: true });
      fs.mkdirSync(path.join(runtime, "cli"), { recursive: true });
      fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "agent-bridge", version: ownVersion }));
      fs.writeFileSync(path.join(runtime, "server", "build", "index.js"), "");
      fs.copyFileSync(path.join(root, "cli", "agent-bridge.mjs"), path.join(runtime, "cli", "agent-bridge.mjs"));
      // The real CLI, exactly as the owner runs it.
      execFileSync(process.execPath, [cli, "init", ws, "--hosts", host.id], { encoding: "utf8", env });
      const out = execFileSync(process.execPath, [cli, "--workspace", ws, "doctor", "--json"], { encoding: "utf8", env });
      const report = JSON.parse(out);
      const fails = (report.checks ?? []).filter((c: any) => c.status === "FAIL");
      assert.deepStrictEqual(fails.map((c: any) => `${c.name}: ${c.detail}`), [], `no FAIL checks for ${host.id}`);
      // The init marker and recorded host are the merged #57 design.
      const init = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "init.json"), "utf8"));
      assert.ok(init.hosts.includes(host.id), `${host.id} recorded in init.json`);
    });
  }
});
