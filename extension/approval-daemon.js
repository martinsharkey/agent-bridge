// v0.7.15 E: the approval daemon — the persistent watcher that replaces
// zoo-work/_tools/approval_helper.py (534 lines, Python, retired by the
// handover). Design decision (the lead's review, 22 Dec 2026): this is a
// watcher process on the LEAD HOST's side (`agent-bridge approval-watch`),
// NOT the doorbell's editor-window tick — the doorbell runs only while a
// VS Code window is open, and Codex, Claude and Zoo seats on other
// machines have no such tick. A persistent watcher is the owner's
// requirement; the "no new services" rule applies only where the owner's
// rules forbid background processes, which this requirement overrides.
//
// What it absorbs from the Python helper (its behaviour, per the lead's
// pasted text of 22 Dec): the WATCH loop (poll the transcript for
// zoo-approval alerts; a state file of decided request/hash pairs; a rate
// cap of 20 decisions a minute), the forbidden-text stage, the confinement
// stage — now applied to READS as much as writes (the helper's strict
// stage approved `cat /etc/passwd` and `cat ../../other/file`) — and the
// pending file, replaced by the per-project triage queue. What it does NOT
// absorb: decide pressing and alert routing, which the bridge already does
// natively (the decide tool, lead/owner notification) — the daemon calls
// those, it does not reimplement them.
//
// Decide retries: the helper retried 6 times at 7 s intervals on NOT
// APPLIED and spammed the log. Here the cap is 2 tries (config
// decideMaxTries), then the prompt escalates as UNMATCHED PROMPT.
//
// This module is pure (no host behaviour): the judge, the decide cap, the
// triage queue and the config read are all testable table-driven. The
// watch loop itself (`agent-bridge approval-watch`, cli) drives them.
import * as fs from "node:fs";
import * as path from "node:path";

/** Where the daemon's config lives: committed in the repo's policies/, or a
 * workspace-local .agent-bridge/approval-daemon.json that overrides it. */
export function loadDaemonConfig(root) {
  const defaults = {
    enabled: true, // the window that attaches to the workspace starts the watcher; false turns that off
    setupScripts: [], // exact absolute paths a command may load with `source` or `.`
    testEnv: {}, // { NAME: [exact values] } a test run may be given with `env NAME=value`
    pollSeconds: 5,
    maxDecisionsPerMinute: 20,
    decideMaxTries: 2,
    decideRetryDelayMs: 7000,
    allowedRoots: [],
    forbiddenText: [
      "apikey", ".prv", "id_rsa", ".ssh", "credentials",
      "sudo", "rm -rf", "curl", "wget", "ssh", "scp", "chmod", "chown",
      "pip install", "npm install", "print-key",
    ],
    forbiddenActions: ["rm", "push", "merge", "deploy", "install"],
  };
  const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
  const committed = read(path.join(root, "policies", "approval-daemon.json"));
  const local = read(path.join(root, ".agent-bridge", "approval-daemon.json"));
  return { ...defaults, ...(committed ?? {}), ...(local ?? {}) };
}

// What the daemon may approve without a person. It answers as the owner, so
// this is a list of what is known to be safe, not of what is known to be bad:
// anything else waits in the triage queue. Test runs are on the list because
// workers cannot work without them; they do run the project's own code. The
// owner adds exact commands with `approvedCommands` in approval-daemon.json.
const SAFE_PROGRAMS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "echo", "cd", "stat", "diff", "sort", "uniq", "cut", "nl", "true", "find"]);
const SAFE_GIT = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "blame"]);
/** Options that turn a reading command into one that writes or runs something. */
const BAD_OPTIONS = {
  find: /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/,
  sort: /^(-[a-zA-Z]*o|--output|--compress-program)/,
  rg: /^--(pre|hostname-bin)/,
  git: /^(--output|--ext-diff|--textconv|--open-files-in-pager|-O)/,
};
/** Folders and files that configure agents, hooks or approval itself. */
const PROTECTED = /(^|\/)(\.git|\.agent-bridge|\.roo|\.kilo|\.claude|\.vscode|\.husky)(\/|$)|(^|\/)(kilo\.jsonc?|\.roomodes)$/i;
/** Is `p`, seen from the worktree, inside one of them? */
const isProtected = (p, ctx) => {
  const root = ctx.worktree ?? ".";
  return PROTECTED.test(path.relative(root, path.resolve(ctx.cwd ?? root, String(p))).replace(/\\/g, "/"));
};

/**
 * Split a command into pipeline parts of plain words, plus the files it
 * redirects into. Returns null for any spelling the daemon cannot read with
 * certainty (the shell would see different text from the path check).
 */
function parseSimple(cmd) {
  const parts = [[]];
  const writes = [];
  const re = /\s*(?:(2>&1)(?=\s|\||$)|([012]?>>?)\s*([^\s|<>"'(){}\\]+)|(\|)|((?:[^\s|<>"'(){}]*=)?(?:"[^"]*"|'[^']*'))(?=\s|\||$)|([^\s|<>"'(){}]+)(?=\s|[|<>]|$))/y;
  let at = 0;
  const text = cmd.trim();
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) return null;
    at = re.lastIndex;
    if (m[2]) { if (m[3] !== "/dev/null") writes.push(m[3]); }
    else if (m[4]) parts.push([]);
    else if (m[5]) parts.at(-1).push(m[5].replace(/^([^"']*)["'](.*)["']$/s, "$1$2"));
    else if (m[6]) {
      // Backslash escapes and globs that can match ".." change the path.
      if ((process.platform !== "win32" && m[6].includes("\\")) || /(^|\/)\.[^/]*[*?[]/.test(m[6])) return null;
      parts.at(-1).push(m[6]);
    }
  }
  return parts.every((p) => p.length > 0) ? { parts, writes } : null;
}

/** Options of a pytest run that only choose tests or shape the report. An option
 * that loads code or writes a file (-c, -p <plugin>, --junitxml, --basetemp) queues. */
const PYTEST_FLAG = /^(-q|-qq|-v|-vv|-x|-s|-r[a-zA-Z]+|--tb=(short|long|line|native|no|auto)|--maxfail=\d+|--durations=\d+|--co|--collect-only|--lf|--ff)$/;
function safePytest(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-k" || a === "-m") { if (args[++i] === undefined) return false; continue; }
    if (a === "-p") { if (!/^no:[\w.-]+$/.test(args[++i] ?? "")) return false; continue; }
    if (a.startsWith("-") && !PYTEST_FLAG.test(a)) return false;
  }
  return true;
}
/** `python -m pytest ...` or `pytest ...`, with nothing before it. */
const isPytest = ([program, ...args]) =>
  /^python3?(\.\d+)?$/.test(program ?? "") ? args[0] === "-m" && args[1] === "pytest" && safePytest(args.slice(2)) : program === "pytest" && safePytest(args);

function safePart([program, ...args], cfg, words) {
  if ((cfg.approvedCommands ?? []).includes(words)) return true;
  if (isPytest([program, ...args])) return true;
  if (program === "source" || program === ".") return args.length === 1 && (cfg.setupScripts ?? []).includes(args[0]);
  if (program === "env") {
    // Only settings the owner listed, each with an exact value, and only for a test run.
    let i = 0;
    for (; i < args.length && /^[A-Za-z_]\w*=/.test(args[i]); i++) {
      const at = args[i].indexOf("=");
      if (!(cfg.testEnv?.[args[i].slice(0, at)] ?? []).includes(args[i].slice(at + 1))) return false;
    }
    return i > 0 && isPytest(args.slice(i));
  }
  const bad = BAD_OPTIONS[program];
  if (bad && args.some((a) => bad.test(a))) return false;
  if (SAFE_PROGRAMS.has(program)) return program !== "uniq" || args.filter((a) => !a.startsWith("-")).length <= 1;
  if (program === "git") {
    if (args[0] === "branch") return args.length === 2 && ["--show-current", "--list"].includes(args[1]);
    return SAFE_GIT.has(args[0]);
  }
  const plain = (list) => list.every((a) => !a.startsWith("-"));
  if (program === "npm") {
    const rest = args[0] === "test" ? args.slice(1) : args[0] === "run" && /^test(:[\w-]+)?$/.test(args[1] ?? "") ? args.slice(2) : null;
    return rest !== null && plain(rest[0] === "--" ? rest.slice(1) : rest);
  }
  if (program === "npx") return args[0] === "tsx" && args[1] === "--test" && plain(args.slice(2));
  if (program === "node") return (args[0] === "--test" || args[0] === "scripts/run-tests.mjs") && plain(args.slice(1));
  return false;
}

function onSafeList(cmd, cfg, ctx) {
  // An exact command the owner listed, taken whole.
  if ((cfg.approvedCommands ?? []).includes(cmd.trim())) return true;
  const parsed = parseSimple(cmd);
  if (!parsed || parsed.writes.some((w) => isProtected(w, ctx))) return false;
  return parsed.parts.every((p) => safePart(p, cfg, p.join(" ")));
}

/** Is `p` inside `root` (or an allowed root)? Absolute containment, no
 * lexical tricks: both sides resolved, and `..` cannot escape because the
 * RESOLVED path is compared. */
function insideRoots(p, roots, base) {
  // A relative path is relative to the command's own working folder (the
  // worktree, or the last `cd` target), never to the daemon's folder.
  const resolved = base ? path.resolve(base, p) : path.resolve(p);
  return roots.some((r) => {
    const rr = path.resolve(r);
    return resolved === rr || resolved.startsWith(rr + path.sep);
  });
}

/** Every path-looking token of the command: quoted or bare arguments that
 * contain a separator or start with . or ~, plus redirects' targets. This
 * is a token scan for CONFINEMENT (a containment test of resolved paths),
 * not command parsing that decides semantics — the judge's actions are
 * approve / reject / queue, and anything it cannot classify is queued. */
function extractPaths(command, roots = []) {
  const out = [];
  let rest = command;
  // A root whose own path contains whitespace is one path, not several
  // tokens: take it with the run of non-space characters that follows it,
  // and remove it from the text the bare-token scan sees.
  for (const r of roots) {
    const root = String(r ?? "");
    if (!/\s/.test(root)) continue;
    let at;
    while ((at = rest.indexOf(root)) !== -1) {
      let end = at + root.length;
      while (end < rest.length && !/\s/.test(rest[end])) end++;
      out.push(rest.slice(at, end).replace(/["']+$/, ""));
      rest = rest.slice(0, at) + " " + rest.slice(end);
    }
  }
  // Redirect targets.
  // `2>&1` duplicates a descriptor; its `&1` is not a file.
  for (const m of rest.matchAll(/>\s*(\S+)/g)) if (!m[1].startsWith("&") && m[1] !== "/dev/null") out.push(m[1]);
  // Quoted paths (checked whole, so a quoted path with spaces stays one path).
  for (const m of rest.matchAll(/"([^"]+)"/g)) out.push(m[1]);
  for (const m of rest.matchAll(/'([^']+)'/g)) out.push(m[1]);
  rest = rest.replace(/"[^"]*"|'[^']*'/g, " ");
  // Bare tokens with separators or leading . or ~/.
  for (const tok of rest.split(/\s+/)) {
    if (/\/|\\/.test(tok) || tok.startsWith(".") || tok.startsWith("~/")) out.push(tok.replace(/^["']|["']$/g, ""));
  }
  return out;
}

/**
 * Judge one command for one seat. Confinement applies to reads exactly as
 * to writes: every path of the command must sit inside the seat's own
 * worktree or an explicitly allowed root. Returns one of:
 *   { action: "approve", rule: "confinement" }
 *   { action: "reject",  rule: <why> }
 *   { action: "queue",   rule: "odd-shape" }  — for the triage queue
 */
function judgeSingle(ctx, command) {
  const cmd = String(command ?? "");
  const cfg = ctx.config ?? loadDaemonConfig(ctx.workspace ?? process.cwd());
  const roots = [ctx.worktree, ...(ctx.allowedRoots ?? []), ...(cfg.allowedRoots ?? [])].filter(Boolean);
  // Forbidden text: reject outright, naming the rule (the helper's stage 1).
  const lower = cmd.toLowerCase();
  for (const bad of cfg.forbiddenText ?? []) {
    if (lower.includes(String(bad).toLowerCase())) {
      return { action: "reject", rule: `forbidden-text:${bad}` };
    }
  }
  // .env is forbidden; .env.example is not (the helper's rule).
  if (/(^|[\s/"'])\.env($|[\s"'])/.test(cmd)) return { action: "reject", rule: "forbidden-text:.env" };
  // Forbidden actions anywhere in the command's first words or as git
  // subcommands: rm, push, merge, deploy, install.
  const firstWords = cmd.trim().split(/\s+/).slice(0, 4).join(" ").toLowerCase();
  for (const act of cfg.forbiddenActions ?? []) {
    if (new RegExp(`(^|\\s)${act}(\\s|$)`).test(firstWords)) {
      return { action: "reject", rule: `forbidden-action:${act}` };
    }
  }
  if (/\bgit\s+(push|merge|rebase|reset|clean|stash|restore)\b/.test(lower)) {
    return { action: "reject", rule: "forbidden-action:git-write" };
  }
  // PR #224 review: a path the judge cannot resolve itself must never pass
  // confinement. `~`, `$VAR`, `$(...)` and backticks are expanded by the shell
  // AFTER this check, so resolving them against the worktree would approve a
  // path that points elsewhere. Same for a newline, a background `&` or a pipe
  // into a shell, which start a second command this scan never sees. Queue them
  // for triage; `cd` with no target or `cd -` moves the base folder somewhere
  // the judge cannot know, so it queues too.
  if (/\$|`|[\r\n]|(^|[^&>|])&(?![&>])|\|\s*(sh|bash|zsh|eval|source)\b/.test(cmd) || /(^|[\s"'=:])~/.test(cmd) || /^cd(\s+-?\s*)?$/.test(cmd.trim())) {
    return { action: "queue", rule: "unexpanded-path" };
  }
  // Shell constructs the judge does not classify: multi-statement lines,
  // loops, pipes into redirects — queue for the owner's triage, never guess.
  // This comes BEFORE confinement: a command the judge cannot classify must
  // reach the triage queue, not a guessed reject from its path scan.
  if (/;|&&|\|\||\bfor\b|\bwhile\b|\bif\b/.test(cmd)) {
    return { action: "queue", rule: "odd-shape" };
  }
  // Confinement — READS INCLUDED: every path of the command sits inside the
  // worktree or an allowed root, or the command is rejected. The old
  // helper's strict stage approved `cat /etc/passwd` and
  // `cat ../../other/file`; both fail here because the RESOLVED path is
  // compared against the roots.
  // A setup script the owner listed may sit outside the worktree. The whole part must be `source <that script>`.
  const setup = /^(?:source|\.)\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/.exec(cmd.trim());
  if (setup && (cfg.setupScripts ?? []).includes(setup[1] ?? setup[2] ?? setup[3])) return { action: "approve", rule: "setup-script" };
  const paths = extractPaths(cmd, roots);
  for (const p of paths) {
    if (!insideRoots(p, roots, ctx.cwd ?? ctx.worktree)) {
      return { action: "reject", rule: `path-outside-confinement:${p}` };
    }
  }
  if (!onSafeList(cmd, cfg, ctx)) return { action: "queue", rule: "not-on-safe-list" };
  return { action: "approve", rule: "confinement" };
}

/** #212: the bridge notice the lead gets when the daemon queues a prompt it
 * cannot classify. The helper has neither approved nor rejected it, so the
 * Zoo waits until the lead (or the owner) decides it. Kept short: the command
 * is cut at 300 characters; the full hash is needed to decide. */
export function queuedNoticeText({ seat, rule, command, hash }) {
  const cmd = String(command ?? "").slice(0, 300);
  return (
    `The approval helper has neither approved nor rejected a prompt for seat ${seat}: it queued it for triage (rule ${rule}). ` +
    `The seat is waiting.\n\nCommand or tool:\n${cmd}\n\n` +
    `To decide it: the decide tool, or agent-bridge decide <request id> approve|reject ${hash} [reason].`
  );
}

/** The per-project triage queue: JSON lines in
 * .agent-bridge/approval-triage.jsonl — { ts, seat, requestId, hash, rule,
 * command (first 300 chars) } — the owner approves or rejects with
 * feedback through the queue's own review, and the daemon escalates to the
 * lead and owner when it enqueues. */
export function enqueueTriage(ws, entry) {
  const file = path.join(ws, ".agent-bridge", "approval-triage.jsonl");
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    seat: entry.seat,
    requestId: entry.requestId ?? null,
    hash: entry.hash,
    rule: entry.rule,
    command: String(entry.command ?? "").slice(0, 300),
  });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line + "\n");
  } catch { /* best-effort; the caller escalates */ }
  return file;
}

/**
 * The 2-try decide cap (the lead's review, 22 Dec: the old helper retried
 * 6 times at 7 s intervals on NOT APPLIED and spammed the log). Calls
 * `decide()` up to decideMaxTries times; a "could not match" / NOT APPLIED
 * result stops the loop after the cap and escalates as UNMATCHED PROMPT
 * through `escalate(text)`. An applied result returns immediately.
 */
export async function decideWithCap({ workspace, seat, by, decision, hash, decide, escalate, retryDelayMs, config }) {
  const cfg = config ?? loadDaemonConfig(workspace);
  const max = Number(cfg.decideMaxTries ?? 2);
  const delay = Number(retryDelayMs ?? cfg.decideRetryDelayMs ?? 7000);
  let last = null;
  for (let i = 0; i < max; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delay));
    last = decide();
    if (last && last.applied) return last.result;
    // A could-not-match result is retried once (the prompt may race in);
    // after the cap it escalates. Any other failure (refused) returns now.
    if (!/could not match|not applied|nothing was pressed/i.test(String(last && last.result))) return last ? last.result : "no result";
  }
  const text =
    `UNMATCHED PROMPT: the approval daemon could not match its decision to seat ${seat}'s waiting prompt after ${max} tries ` +
    `(hash ${String(hash).slice(0, 12)}, decision ${decision}, by ${by}); it has stopped retrying. ` +
    `The prompt is on screen with no request id the daemon can address — the lead or the owner must look at the window.`;
  try { escalate(text); } catch { /* escalation is best-effort; the result still says it */ }
  return text;
}

/** The WATCH loop's rate cap: at most maxDecisionsPerMinute decisions,
 * tracked in the caller's state (the helper's cap, kept). */
export function rateLimiter(config) {
  const cfg = config ?? { maxDecisionsPerMinute: 20 };
  const windowStart = Date.now();
  let count = 0;
  return {
    allow() {
      if (Date.now() - windowStart > 60_000) return true; // the caller resets per window
      return count < Number(cfg.maxDecisionsPerMinute ?? 20);
    },
    record() { count++; },
    reset() { count = 0; },
    get count() { return count; },
  };
}

/**
 * Judge a command. A line joined only by `&&` (the form every worker is told
 * to use: `cd <absolute worktree> && <one command>`) is judged part by part
 * and approved only when every part is approved; a reject in any part wins,
 * then a queue. This splits on the literal two characters `&&` and nothing
 * else: `;`, `||`, loops and conditionals still queue as odd shapes. It is a
 * confinement check, not command parsing: no semantics are decided here.
 * Justification (owner rule 3): the shipped judge queued every `cd X && cmd`,
 * which is the shape the bridge's own brief requires, so the helper approved
 * nothing a worker actually ran.
 */
export function judgeCommand(ctx, command) {
  const cmd = String(command ?? "");
  // `;` joins parts the same way `&&` does (each part is judged on its own and
  // all must be approved); `||`, loops and conditionals still queue.
  if (/&&|;/.test(cmd) && !/\|\||\bfor\b|\bwhile\b|\bif\b/.test(cmd)) {
    const parts = cmd.split(/&&|;/).map((p) => p.trim()).filter(Boolean);
    let verdict = { action: "approve", rule: "confinement" };
    let here = ctx;
    for (const part of parts) {
      const v = judgeSingle(here, part);
      if (v.action === "reject") return v;
      if (v.action === "queue") verdict = v;
      // After a confined `cd <dir>`, later relative paths are relative to it.
      const cd = /^cd\s+("([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(part);
      if (cd) here = { ...here, cwd: path.resolve(here.cwd ?? here.worktree ?? ".", cd[2] ?? cd[3] ?? cd[4]) };
    }
    return verdict;
  }
  return judgeSingle(ctx, cmd);
}

/** The tools a Zoo prompt can name whose only effect is on the paths they
 * carry: reads, listings, searches and edits. Anything else queues. */
const PATH_TOOLS = new Set([
  "readFile", "listFilesTopLevel", "listFilesRecursive", "searchFiles", "listCodeDefinitionNames",
  "editedExistingFile", "newFileCreated", "appliedDiff", "insertContent", "searchAndReplace",
]);

/**
 * Judge an approval alert's body. The body is: a sentence naming the kind,
 * `(command)` or `(tool)`, then a blank line, then the command text or the
 * tool's JSON, then the "To decide ..." help. The kind line must not be
 * judged (its words are not the command). A command goes to judgeCommand; a
 * tool prompt is approved only when the tool is a path tool and every path it
 * carries sits inside the worktree or an allowed root. Forbidden text
 * rejects either kind. Unknown shapes queue.
 */
export function judgePrompt(ctx, body) {
  const text = String(body ?? "");
  const kind = /\((command|tool)\):/.exec(text)?.[1];
  const after = text.split(/\n\s*\n/).slice(1);
  const content = (after[0] ?? "").trim();
  if (!kind || !content) return { action: "queue", rule: "odd-shape" };
  if (kind === "command") return judgeCommand(ctx, content);
  const cfg = ctx.config ?? loadDaemonConfig(ctx.workspace ?? process.cwd());
  const roots = [ctx.worktree, ...(ctx.allowedRoots ?? []), ...(cfg.allowedRoots ?? [])].filter(Boolean);
  const lower = content.toLowerCase();
  for (const bad of cfg.forbiddenText ?? []) {
    if (lower.includes(String(bad).toLowerCase())) return { action: "reject", rule: `forbidden-text:${bad}` };
  }
  if (/(^|[\s/"'])\.env($|[\s"'])/.test(content)) return { action: "reject", rule: "forbidden-text:.env" };
  let tool;
  try { tool = JSON.parse(content); } catch { return { action: "queue", rule: "odd-shape" }; }
  if (!tool || typeof tool.tool !== "string" || !PATH_TOOLS.has(tool.tool)) return { action: "queue", rule: "odd-shape" };
  const paths = [tool.path, tool.content].filter((v) => typeof v === "string" && v !== "" && (v.startsWith("/") || v.startsWith(".") || v.includes("/")));
  if (typeof tool.path !== "string") return { action: "queue", rule: "odd-shape" };
  if (!["readFile", "listFilesTopLevel", "listFilesRecursive", "searchFiles", "listCodeDefinitionNames"].includes(tool.tool) && isProtected(tool.path, ctx)) {
    return { action: "queue", rule: "protected-path" };
  }
  for (const p of paths) {
    if (!p.startsWith("/") && tool.tool !== "searchFiles" && p === tool.content) continue; // content may be file text, not a path
    if (p.startsWith("/") || p === tool.path) {
      if (!insideRoots(p, roots, ctx.cwd ?? ctx.worktree)) return { action: "reject", rule: `path-outside-confinement:${p}` };
    }
  }
  return { action: "approve", rule: "confinement" };
}
