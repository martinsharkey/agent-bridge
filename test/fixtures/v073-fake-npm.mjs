// #95 test fixture: the injectable npm install. The CLI honours
// AGENT_BRIDGE_NPM_INSTALL (a module path) so tests never hit the network:
// it imports this module and calls its install(prefix, spec). The fake lays
// out the package exactly where a real `npm install --prefix` puts it, and
// records every spec it was asked for in AB_V073_INSTALLS (newline-separated),
// so a test can assert the pin.
import * as fs from "node:fs";
import * as path from "node:path";

export async function install(prefix, spec) {
  const m = /^([^@]+)@(\d+\.\d+\.\d+)$/.exec(spec);
  if (!m) throw new Error(`fake npm: expected a pinned spec, got ${spec}`);
  const [, id, version] = m;
  const dir = path.join(prefix, "node_modules", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: id, version }));
  fs.writeFileSync(path.join(dir, "cli.js"), `// ${id} ${version} (test fake)\n`);
  fs.writeFileSync(path.join(dir, "mcp-server.js"), `// ${id} ${version} mcp-server (test fake)\n`);
  if (process.env.AB_V073_INSTALLS !== undefined) {
    const lines = process.env.AB_V073_INSTALLS.split("\n").filter(Boolean);
    lines.push(`${prefix}|${spec}`);
    process.env.AB_V073_INSTALLS = lines.join("\n");
  }
}
