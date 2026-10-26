/**
 * mcp-agent-bridge/src/host.ts
 *
 * Who launched this bridge process, established from evidence on the machine
 * rather than from a table of known products or models. Nothing here names a
 * product or a model: every answer is read from what is running and what is
 * installed, so a new agent, a renamed fork or a different model is reported
 * as it is, and an answer that cannot be established is reported as unknown.
 *
 * - IDE: the nearest ancestor process inside an application bundle; its
 *   `product.json` (the VS Code product file every fork ships) gives the
 *   product name, version and the folder that holds user extensions.
 * - Extension, by ancestry: an ancestor launched from inside an extension
 *   folder (Claude Code and Codex run their agent binary from there).
 * - Extension, by attribution: an MCP client that is spawned straight from the
 *   shared extension host (Zoo, IBM Bob) leaves no trace in the process tree,
 *   only the name it sends in `clientInfo`. The bridge searches the IDE's
 *   installed extensions for the one whose code declares that client name and
 *   attributes the seat to it only when exactly one does.
 * - Model: read from a record the agent's own host keeps, found by evidence:
 *   a Claude Code session id in the environment points at that session's
 *   transcript; a Codex agent binary in the ancestry points at Codex's newest
 *   session log. A host that routes each request to a model it does not disclose
 *   (IBM Bob) yields no model, and the bridge says so rather than guessing.
 *
 * Everything is best effort and never throws.
 *
 * Grounding: `ps -o ppid=,command= -p <pid>` (POSIX ps, macOS and procps);
 * VS Code `product.json` fields `nameLong`, `version`, `dataFolderName`;
 * extension manifest fields `publisher`, `name`, `displayName`, `version`, `main`
 * (VS Code extension manifest reference); Node.js fs/child_process/crypto docs.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export interface ProcessLink {
  pid: number;
  /** The executable path, without arguments, which may carry secrets. */
  exe: string;
}

export interface IdeInfo {
  name: string;
  version?: string;
  /** The application bundle or install directory. */
  path: string;
  builtinExtensions?: string;
  userExtensions?: string;
}

export interface ExtensionInfo {
  /** `publisher.name`, lower-cased as VS Code does. */
  id: string;
  version?: string;
  displayName?: string;
  path: string;
  /** How the seat was tied to this extension. */
  via: "ancestry" | "client-name" | "host-api";
  /** sha256 of the extension's package.json, so an audit can tell builds apart. */
  manifestSha256?: string;
}

export interface Ancestry {
  chain: ProcessLink[];
  ide?: IdeInfo;
  /** The extension folder of an ancestor, if one was launched from inside one. */
  extensionDir?: string;
  /** True when an ancestor is a Codex agent binary. */
  codex?: boolean;
}


/** The application bundle or install directory an executable belongs to. */
export function appRootOf(exe: string): string | undefined {
  // Either separator: a macOS path has only '/', and a Windows-built path may carry '\' before it.
  const bundle = /^(.*?[\\/][^\\/]+\.app)[\\/]Contents[\\/]/.exec(exe);
  if (bundle) return bundle[1];
  // Linux and Windows-style installs keep resources/app beside the executable.
  const dir = path.dirname(exe);
  return fs.existsSync(path.join(dir, "resources", "app", "product.json")) ? dir : undefined;
}

/** The IDE described by the product.json inside an application root. */
export function readIde(appRoot: string): IdeInfo | undefined {
  const resources = fs.existsSync(path.join(appRoot, "Contents"))
    ? path.join(appRoot, "Contents", "Resources", "app")
    : path.join(appRoot, "resources", "app");
  try {
    const product = JSON.parse(fs.readFileSync(path.join(resources, "product.json"), "utf8"));
    return {
      name: product.nameLong ?? product.nameShort ?? path.basename(appRoot, ".app"),
      ...(product.version ? { version: product.version } : {}),
      path: appRoot,
      builtinExtensions: path.join(resources, "extensions"),
      ...(product.dataFolderName ? { userExtensions: path.join(os.homedir(), product.dataFolderName, "extensions") } : {}),
    };
  } catch {
    // An app bundle that is not a VS Code fork (a terminal, say) is still where the agent runs.
    return /\.app$/.test(appRoot) ? { name: path.basename(appRoot, ".app"), path: appRoot } : undefined;
  }
}

/** The extension folder an executable lives in: `<…>/extensions/<publisher.name>-<version>[-platform]`. */
export function extensionDirOf(exe: string): string | undefined {
  // Either separator, as in appRootOf: on Windows an extension sits at ...\extensions\<id>\...
  const m = /^(.*[\\/]extensions[\\/][^\\/]+)[\\/]/.exec(exe);
  return m && fs.existsSync(path.join(m[1], "package.json")) ? m[1] : undefined;
}

/** Identity of the extension in `dir`, read from its manifest. */
export function readExtension(dir: string, via: ExtensionInfo["via"]): ExtensionInfo | undefined {
  try {
    const raw = fs.readFileSync(path.join(dir, "package.json"));
    const pkg = JSON.parse(raw.toString("utf8"));
    if (!pkg.publisher || !pkg.name) return undefined;
    // A localised manifest names a key ("%extension.displayName%") resolved from package.nls.json.
    const key = /^%(.+)%$/.exec(pkg.displayName ?? "");
    if (key) {
      try {
        pkg.displayName = JSON.parse(fs.readFileSync(path.join(dir, "package.nls.json"), "utf8"))[key[1]];
      } catch {
        delete pkg.displayName;
      }
    }
    return {
      id: `${pkg.publisher}.${pkg.name}`.toLowerCase(),
      ...(pkg.version ? { version: pkg.version } : {}),
      ...(typeof pkg.displayName === "string" && pkg.displayName ? { displayName: pkg.displayName } : {}),
      path: dir,
      via,
      manifestSha256: crypto.createHash("sha256").update(raw).digest("hex"),
    };
  } catch {
    return undefined;
  }
}

/**
 * A process's parent and executable path. The executable comes from the
 * kernel, never from parsing a command line: paths contain spaces and dashes
 * ("IBM Bob - Insiders.app"), and arguments can carry secrets. Linux exposes
 * it as /proc/<pid>/exe; macOS `ps -o comm=` prints the full path.
 */
function parentOf(pid: number): { ppid: number; exe: string } | null {
  try {
    const ps = (field: string) =>
      execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim();
    const ppid = Number(ps("ppid"));
    let exe = "";
    try {
      exe = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      exe = ps("comm");
    }
    return Number.isInteger(ppid) && exe ? { ppid, exe } : null;
  } catch {
    return null;
  }
}

/** Walk up from this process, recording the chain until the enclosing IDE. */
export function detectAncestry(startPid: number = process.ppid): Ancestry {
  const found: Ancestry = { chain: [] };
  if (process.platform === "win32") return found;
  let pid = startPid;
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    const p = parentOf(pid);
    if (!p) break;
    const exe = p.exe;
    found.chain.push({ pid, exe });
    found.extensionDir ??= extensionDirOf(exe);
    if (path.basename(exe) === "codex") found.codex = true;
    const root = appRootOf(exe);
    if (root) {
      found.ide = readIde(root);
      if (found.ide) break;
    }
    pid = p.ppid;
  }
  return found;
}

/** Whether an extension's code declares an MCP client with this exact name. */
function declaresClient(dir: string, client: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (!pkg.main) return false;
    let main = path.resolve(dir, pkg.main);
    if (!fs.existsSync(main) && fs.existsSync(`${main}.js`)) main = `${main}.js`;
    const stat = fs.statSync(main);
    if (!stat.isFile() || stat.size > 256 * 1024 * 1024) return false;
    const code = fs.readFileSync(main, "latin1");
    const quoted = JSON.stringify(client);
    // `{name:"X",version:…}` as bundlers emit an object literal, or `"name":"X"`.
    return new RegExp(`name\\s*:\\s*${escape(quoted)}|"name"\\s*:\\s*${escape(quoted)}`).test(code);
  } catch {
    return false;
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function extensionDirs(ide: IdeInfo): string[] {
  const dirs: string[] = [];
  for (const root of [ide.userExtensions, ide.builtinExtensions]) {
    if (!root) continue;
    try {
      for (const name of fs.readdirSync(root)) {
        const dir = path.join(root, name);
        if (fs.existsSync(path.join(dir, "package.json"))) dirs.push(dir);
      }
    } catch {
      /* not installed here */
    }
  }
  return dirs;
}

/**
 * Attribute an MCP client name to the one installed extension whose code
 * declares it. Ambiguity is reported, never resolved by guessing. Results are
 * cached per client against the extension folders and their mtimes, so the
 * search runs once per install rather than per connection.
 */
export function attributeClient(
  client: string,
  ide: IdeInfo | undefined,
  cacheFile?: string
): { extension?: ExtensionInfo; candidates: string[] } {
  if (!ide || !client) return { candidates: [] };
  const dirs = extensionDirs(ide);
  const fingerprint = crypto
    .createHash("sha256")
    .update(dirs.map((d) => `${d}:${safeMtime(d)}`).join("\n"))
    .digest("hex");
  let cache: Record<string, { fingerprint: string; matches: string[] }> = {};
  if (cacheFile) {
    try {
      cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    } catch {
      /* first search */
    }
  }
  let matches = cache[client]?.fingerprint === fingerprint ? cache[client].matches : undefined;
  if (!matches) {
    matches = dirs.filter((d) => declaresClient(d, client));
    if (cacheFile) {
      cache[client] = { fingerprint, matches };
      try {
        // #57: never create the mailbox folder just to hold a cache.
        if (fs.existsSync(path.dirname(cacheFile))) fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
      } catch {
        /* cache is an optimisation only */
      }
    }
  }
  const extension = matches.length === 1 ? readExtension(matches[0], "client-name") : undefined;
  return { ...(extension ? { extension } : {}), candidates: matches.map((d) => path.basename(d)) };
}

function safeMtime(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** The model on the last API response in a JSONL transcript (Claude Code shape). */
export function lastModelInTranscript(text: string): string | undefined {
  let model: string | undefined;
  // `"message":{"model":…` is an API response; a bare "model" key can be a tool's input.
  for (const m of text.matchAll(/"message":\{"model":"([^"<>]+)"/g)) model = m[1];
  return model;
}

/** The model on the last turn context of a Codex session log. */
export function lastModelInCodexLog(text: string): string | undefined {
  let model: string | undefined;
  for (const m of text.matchAll(/"model":"([^"<>]+)"/g)) model = m[1];
  return model;
}

function tail(file: string, bytes = 512 * 1024): string {
  const size = fs.statSync(file).size;
  const length = Math.min(size, bytes);
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, length, size - length);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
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
      if (fs.existsSync(file)) return lastModelInTranscript(tail(file));
    }
  } catch {
    /* no transcript: unknown */
  }
  return undefined;
}

/** The model of the newest Codex session, from Codex's own session logs. */
export function codexModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // Codex files sessions as sessions/YYYY/MM/DD/*.jsonl: descend into the
  // latest folder at each level instead of walking the whole history.
  let dir = path.join(env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "sessions");
  let newest: { file: string; mtime: number } | undefined;
  try {
    for (let depth = 0; depth < 4; depth++) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const p = path.join(dir, e.name);
        const mtime = safeMtime(p);
        if (!newest || mtime > newest.mtime) newest = { file: p, mtime };
      }
      const sub = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().pop();
      if (!sub) break;
      dir = path.join(dir, sub);
    }
    return newest ? lastModelInCodexLog(tail(newest.file)) : undefined;
  } catch {
    return undefined;
  }
}
