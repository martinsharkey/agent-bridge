// `npm run setup`: build the MCP server, copy its mailbox into the extension, package the extension.
// One Node script rather than a shell one-liner, so it runs the same on macOS and Windows:
// Windows' cmd has no `cp` or `chmod`, and `npm install --prefix server` there wrote an
// `agent-bridge: file:..` dependency into server/package.json.
import { chmodSync, copyFileSync, readFileSync, writeFileSync, cpSync, rmSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const win = process.platform === "win32";
function run(cmd, args, cwd) {
  // npm/npx are .cmd scripts on Windows, which need a shell there.
  const r = spawnSync(win ? `${cmd}.cmd` : cmd, args, { cwd, stdio: "inherit", shell: win });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

// The root's own dependencies (yaml, copied into the extension below) come
// first: a fresh clone has no root node_modules (found cutting v0.7.0).
run("npm", ["install"], ".");
run("npm", ["install"], "server");
run("npm", ["run", "build"], "server");
if (!win) chmodSync("server/build/index.js", 0o755); // executable bit; Windows has none
copyFileSync("server/build/mailbox.js", "extension/mailbox.mjs");
copyFileSync("server/build/policy.js", "extension/policy.mjs");
copyFileSync("server/build/hosts.js", "extension/hosts.mjs");
copyFileSync("server/build/workspace.js", "extension/workspace.mjs");
// v0.7.0 Tasks 4+6: the journal (and its chain helper) and the resume summary
// ship with the extension too — the doorbell journals and auto-resumes through
// these copies.
copyFileSync("server/build/journal.js", "extension/journal.mjs");
copyFileSync("server/build/chain.js", "extension/chain.mjs");
copyFileSync("server/build/resume.js", "extension/resume.mjs");
copyFileSync("hosts/registry.json", "extension/registry.json");
// #62 (v070 brief): the owner-approved worker-command list ships with the
// extension — the doorbell reads it to apply the effective list per workspace.
mkdirSync("extension/rules", { recursive: true });
copyFileSync("rules/worker-commands.json", "extension/rules/worker-commands.json");
// v0.7.0 (brief v070-board-autostart, defect 5): the tools registry ships
// with the extension too — the board tool's id and version come from it.
mkdirSync("extension/registry", { recursive: true });
copyFileSync("registry/tools.json", "extension/registry/tools.json");
// v0.6.6: the yaml dependency (owner's decision, 2026-10-30) ships with the
// extension — extension/integrations.js and board-auto-open.js require it.
rmSync("extension/node_modules/yaml", { recursive: true, force: true });
cpSync("node_modules/yaml", "extension/node_modules/yaml", { recursive: true });
copyFileSync("node_modules/yaml/package.json", "extension/node_modules/yaml/package.json");
// Host integration bundles (modes, rules, skills) ship inside the extension.
rmSync("extension/integrations", { recursive: true, force: true });
cpSync("integrations", "extension/integrations", { recursive: true });
// #85/#95: the shared library (owner rules, worker-command rulebook, ADLC
// process, read logs, catalogue) ships with the extension too — the runtime
// install carries it into every workspace, and guide.js reads it from there.
rmSync("extension/library", { recursive: true, force: true });
cpSync("library", "extension/library", { recursive: true });
// The copied modules are ESM; their compiled imports of sibling .js modules must name the .mjs copies.
for (const f of ["extension/mailbox.mjs", "extension/hosts.mjs", "extension/workspace.mjs", "extension/journal.mjs", "extension/chain.mjs", "extension/resume.mjs"]) {
  // mailbox⇄journal import each other (journal needs bridgeRoot; mailbox
  // re-exports the journal writers) — ESM resolves the cycle at call time.
  writeFileSync(f, readFileSync(f, "utf8").replace(/from "\.\/(policy|hosts|workspace|journal|chain|mailbox|resume)\.js"/g, 'from "./$1.mjs"'));
}
run("npx", ["--yes", "@vscode/vsce@3", "package", "--no-dependencies", "--skip-license", "-o", "agent-bridge.vsix"], "extension");
// setup is python-free by construction (owner ruling, 2026-10-31: session-memory
// is withdrawn from the shipped registry until v0.8.0): no venv, no pip, no
// python probe — it builds and packages on any machine that has node.
