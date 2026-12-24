// v0.7.0 (brief v070-runtime-from-release): a FRESH workspace installs its
// runtime from a release tag, so a test that runs `init` on a bare temp
// folder would hit the network (git ls-remote + clone of the real origin).
// Tests that exercise init's config writing — not the release install, which
// has its own hermetic tests in v070-runtime-from-release.test.ts — seed the
// workspace's .agent-bridge/ with a runtime first, exactly the way
// fresh-install.test.ts already does. One writer, reused by every affected
// test file.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Seed <ws>/.agent-bridge/runtime/<version>/ with a minimal working runtime
 * (package.json + CLI copy + server entry) built from this tree, and return
 * the version seeded. The workspace is then not "fresh" for `init`, which
 * keeps writing configs against the seeded version.
 */
export function seedRuntime(ws: string, version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version): string {
  const runtime = path.join(ws, ".agent-bridge", "runtime", version);
  fs.mkdirSync(path.join(runtime, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(runtime, "cli"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(runtime, "server", "build", "index.js"), "");
  fs.copyFileSync(path.join(root, "cli", "agent-bridge.mjs"), path.join(runtime, "cli", "agent-bridge.mjs"));
  // #175: doctor flags a registry entry whose script is missing, so the seeded
  // runtime carries an empty script for every shipped registry server.
  const registry = path.join(root, "registry");
  for (const id of fs.existsSync(registry) ? fs.readdirSync(registry) : []) {
    try {
      const source = JSON.parse(fs.readFileSync(path.join(registry, id, "manifest.json"), "utf8")).source;
      if (typeof source !== "string" || !source) continue;
      fs.mkdirSync(path.dirname(path.join(runtime, source)), { recursive: true });
      fs.writeFileSync(path.join(runtime, source), "");
    } catch { /* a registry folder without a readable manifest has no script to seed */ }
  }
  return version;
}
