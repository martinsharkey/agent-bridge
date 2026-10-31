// mcp-agent-bridge/src/front-state.ts
//
// v0.7.0 Task 12 (#31): the front's SDK-FREE helpers — the newest release in
// a workspace runtime, and the front's own state file. They live in their own
// module (not front.ts) because doctor.ts imports them, and doctor must stay
// loadable in a tree without server/node_modules (a temp repo, a stripped
// install): front.ts imports the MCP SDK, this file imports only node:fs and
// node:path.
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The newest release folder in a workspace's runtime
 * (<ws>/.agent-bridge/runtime/<version>), or null when there is none. The
 * front's poll watches this to catch a version bump; doctor's front check
 * reports the version it names.
 */
export function newestRuntimeRelease(ws: string): string | null {
  const runtime = path.join(ws, ".agent-bridge", "runtime");
  try {
    const versions = fs
      .readdirSync(runtime)
      .filter((d) => /^\d+\.\d+\.\d+$/.test(d) && fs.existsSync(path.join(runtime, d, "server", "build", "index.js")))
      .sort(cmpVersions);
    if (versions.length === 0) return null;
    return path.join(runtime, versions[versions.length - 1]);
  } catch {
    return null;
  }
}

/** Newest-last semver comparison for folder names (x.y.z). */
export function cmpVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** The front's own state file, read by doctor's front check. */
export function frontStateFile(ws: string): string {
  return path.join(ws, ".agent-bridge", "front-state.json");
}

export interface FrontState {
  at: string;
  result: "OK" | "WARN";
  version?: string;
  reason?: string;
}

/** Record a swap outcome for doctor (best effort; never throws). */
export function writeFrontState(ws: string, state: FrontState): void {
  try {
    fs.mkdirSync(path.dirname(frontStateFile(ws)), { recursive: true });
    fs.writeFileSync(frontStateFile(ws), JSON.stringify({ ...state, at: new Date().toISOString() }, null, 2) + "\n");
  } catch { /* disk failure: doctor reports what exists */ }
}

/** Read the front's state file, or null when none exists. */
export function readFrontState(ws: string): FrontState | null {
  try {
    return JSON.parse(fs.readFileSync(frontStateFile(ws), "utf8")) as FrontState;
  } catch {
    return null;
  }
}
