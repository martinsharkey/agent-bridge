/**
 * mcp-agent-bridge/src/host.ts
 *
 * What the bridge can learn about the agent that launched it, beyond the MCP
 * `clientInfo` handshake. An agent frequently cannot say which application it
 * runs in or which model it is, and some clients report a generic library name
 * (IBM Bob's agent says "mcp-use"), so the bridge looks for itself:
 *
 * - IDE: the nearest ancestor process inside a macOS `.app` bundle
 *   ("IBM Bob - Insiders", "Visual Studio Code"), or on Linux the
 *   executable name of a known editor.
 * - Extension: an ancestor launched from `<editor>/extensions/<publisher.name>-<version>/`
 *   (Claude Code runs its CLI from there).
 * - Model, Claude Code: the session transcript Claude Code writes, named by
 *   `CLAUDE_CODE_SESSION_ID`; its last assistant entry records the model.
 *
 * Everything here is best effort and never throws: an unknown answer is
 * reported as unknown, not guessed.
 *
 * Grounding: `ps -o ppid=,command= -p <pid>` (POSIX ps, macOS and procps);
 * Node.js fs/child_process docs for readSync and execFileSync.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const LINUX_EDITORS: Record<string, string> = {
  code: "Visual Studio Code",
  "code-insiders": "Visual Studio Code - Insiders",
  codium: "VSCodium",
  cursor: "Cursor",
  windsurf: "Windsurf",
};

/** The application named by a process command line, if it is one. */
export function ideFromCommand(command: string): string | undefined {
  const bundle = /\/([^/]+)\.app\/Contents\//.exec(command);
  if (bundle) return bundle[1];
  const exe = path.basename(command.split(" ")[0] ?? "");
  return LINUX_EDITORS[exe];
}

/** `publisher.name version` of an editor extension a process was launched from. */
export function extensionFromCommand(command: string): string | undefined {
  const m = /\/extensions\/([a-z0-9-]+\.[a-z0-9-]+)-(\d+\.\d+\.\d+[^/\s]*?)(?:-(?:darwin|linux|win32|universal)[^/\s]*)?\//i.exec(command);
  return m ? `${m[1]} ${m[2]}` : undefined;
}

function parentOf(pid: number): { ppid: number; command: string } | null {
  try {
    const line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    const m = /^(\d+)\s+(.*)$/.exec(line);
    return m ? { ppid: Number(m[1]), command: m[2] } : null;
  } catch {
    return null;
  }
}

/** Walk up from this process; the first IDE and extension found win. */
export function detectAncestry(startPid: number = process.ppid): { ide?: string; extension?: string } {
  const found: { ide?: string; extension?: string } = {};
  if (process.platform === "win32") return found;
  let pid = startPid;
  for (let depth = 0; depth < 10 && pid > 1; depth++) {
    const p = parentOf(pid);
    if (!p) break;
    found.extension ??= extensionFromCommand(p.command);
    found.ide ??= ideFromCommand(p.command);
    if (found.ide) break;
    pid = p.ppid;
  }
  return found;
}

/** The model on the last assistant entry of a Claude Code transcript. */
export function lastModelInTranscript(text: string): string | undefined {
  let model: string | undefined;
  // `"message":{"model":…` is an API response; a bare "model" key can be a tool's input.
  for (const m of text.matchAll(/"message":\{"model":"([^"<>]+)"/g)) model = m[1];
  return model;
}

/**
 * The model behind this Claude Code session, read from its transcript. Read on
 * every call rather than once, because `/model` can change it mid-session.
 */
export function claudeCodeModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const session = env.CLAUDE_CODE_SESSION_ID;
  if (!session || !/^[0-9a-f-]{8,64}$/i.test(session)) return undefined;
  const projects = path.join(env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
  try {
    for (const dir of fs.readdirSync(projects)) {
      const file = path.join(projects, dir, `${session}.jsonl`);
      if (!fs.existsSync(file)) continue;
      const size = fs.statSync(file).size;
      const length = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(length);
      const fd = fs.openSync(file, "r");
      try {
        fs.readSync(fd, buf, 0, length, size - length);
      } finally {
        fs.closeSync(fd);
      }
      return lastModelInTranscript(buf.toString("utf8"));
    }
  } catch {
    /* no transcript: unknown */
  }
  return undefined;
}
