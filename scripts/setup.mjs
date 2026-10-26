// `npm run setup`: build the MCP server, copy its mailbox into the extension, package the extension.
// One Node script rather than a shell one-liner, so it runs the same on macOS and Windows:
// Windows' cmd has no `cp` or `chmod`, and `npm install --prefix server` there wrote an
// `agent-bridge: file:..` dependency into server/package.json.
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const win = process.platform === "win32";
function run(cmd, args, cwd) {
  // npm/npx are .cmd scripts on Windows, which need a shell there.
  const r = spawnSync(win ? `${cmd}.cmd` : cmd, args, { cwd, stdio: "inherit", shell: win });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

run("npm", ["install"], "server");
run("npm", ["run", "build"], "server");
if (!win) chmodSync("server/build/index.js", 0o755); // executable bit; Windows has none
copyFileSync("server/build/mailbox.js", "extension/mailbox.mjs");
copyFileSync("server/build/policy.js", "extension/policy.mjs");
copyFileSync("server/build/hosts.js", "extension/hosts.mjs");
copyFileSync("server/build/workspace.js", "extension/workspace.mjs");
copyFileSync("hosts/registry.json", "extension/registry.json");
// The copied modules are ESM; their compiled imports of sibling .js modules must name the .mjs copies.
for (const f of ["extension/mailbox.mjs", "extension/hosts.mjs", "extension/workspace.mjs"]) {
  writeFileSync(f, readFileSync(f, "utf8").replace(/from "\.\/(policy|hosts|workspace)\.js"/g, 'from "./$1.mjs"'));
}
run("npx", ["--yes", "@vscode/vsce@3", "package", "--no-dependencies", "--skip-license", "-o", "agent-bridge.vsix"], "extension");
