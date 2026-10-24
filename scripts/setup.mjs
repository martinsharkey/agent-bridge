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
// mailbox.mjs is ESM; its compiled import of ./policy.js must name the .mjs copy.
writeFileSync(
  "extension/mailbox.mjs",
  readFileSync("extension/mailbox.mjs", "utf8").replace(/from "\.\/policy\.js"/g, 'from "./policy.mjs"')
);
run("npx", ["--yes", "@vscode/vsce@3", "package", "--no-dependencies", "--skip-license", "-o", "agent-bridge.vsix"], "extension");
