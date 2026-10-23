#!/usr/bin/env node
// agent-bridge CLI — talk to the workspace mailbox from a shell (e.g. Claude Code's Bash tool),
// and set a workspace up for the bridge.
//
//   agent-bridge init [workspace]                 write Claude Code + Zoo config into a workspace
//   agent-bridge ask <to> <text|file|-> [secs]   send and wait for the reply (exit 5 on timeout)
//   agent-bridge send <to> <text|file|->
//   agent-bridge inbox                            unread messages for me (marks them read)
//   agent-bridge watch                            exit when an unsolicited message arrives (for background use)
//   agent-bridge agents | transcript [n] | session-start
//   agent-bridge audit verify | audit tail [n]   check or read the hash-chained audit trail
//   agent-bridge audit scan [--rules file] [--allow file]   flag prompt events for human review
//   agent-bridge capture-prompt                  Claude Code UserPromptSubmit hook (reads JSON on stdin)
//   agent-bridge gateway --listen <port> --upstream <url>   logging reverse proxy for /chat/completions
//
// Identity: $AGENT_BRIDGE_NAME (required; no default).
// Workspace: --workspace <dir>, else $CLAUDE_PROJECT_DIR, else git top-level, else cwd.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const wsFlag = argv.indexOf("--workspace");
const explicitWs = wsFlag >= 0 ? argv.splice(wsFlag, 2)[1] : undefined;
const [cmd, a1, a2, a3] = argv;

function workspace() {
  if (explicitWs) return path.resolve(explicitWs);
  if (process.env.CLAUDE_PROJECT_DIR) return path.resolve(process.env.CLAUDE_PROJECT_DIR);
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return process.cwd();
  }
}
// No default seat: the CLI cannot see an MCP handshake, so it cannot discover
// who it is. Guessing here is how a caller silently sends as another agent.
const me = process.env.AGENT_BRIDGE_NAME || "";
const requireMe = () => {
  if (!me) {
    console.error("agent-bridge: set AGENT_BRIDGE_NAME to your seat (e.g. AGENT_BRIDGE_NAME=claude) — refusing to guess.");
    process.exit(2);
  }
  return me;
};
const out = (x) => console.log(JSON.stringify(x, null, 2));
const body = (src) => (src === "-" ? fs.readFileSync(0, "utf8") : fs.existsSync(src) ? fs.readFileSync(src, "utf8") : src);

// Paths written into workspace config. Prefer a $HOME-relative form so configs travel between machines
// that install the bridge at ~/.agent-bridge.
const homeRel = HOME_DIR.startsWith(os.homedir() + path.sep) ? HOME_DIR.slice(os.homedir().length) : null;
const serverFor = (style) =>
  homeRel ? (style === "zoo" ? `\${env:HOME}${homeRel}/server/build/index.js` : `\${HOME}${homeRel}/server/build/index.js`) : path.join(HOME_DIR, "server/build/index.js");
const cliFor = () => (homeRel ? `"$HOME${homeRel}/cli/agent-bridge.mjs"` : JSON.stringify(path.join(HOME_DIR, "cli/agent-bridge.mjs")));

function mergeJson(file, mutate) {
  let data = {};
  if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, "utf8"));
  mutate(data);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function init(ws) {
  const tools = ["whoami", "send", "read_inbox", "wait_for_messages", "ask", "reply", "list_agents", "transcript"];
  // Claude Code project MCP config (.mcp.json); workspace comes from CLAUDE_PROJECT_DIR.
  mergeJson(path.join(ws, ".mcp.json"), (d) => {
    d.mcpServers ??= {};
    d.mcpServers["agent-bridge"] = { command: "node", args: [serverFor("claude")] }; // seat comes from the MCP handshake
  });
  // Zoo project MCP config (.roo/mcp.json); Zoo substitutes ${workspaceFolder} and ${env:VAR}.
  mergeJson(path.join(ws, ".roo", "mcp.json"), (d) => {
    d.mcpServers ??= {};
    d.mcpServers["agent-bridge"] = {
      command: "node",
      args: [serverFor("zoo"), "--workspace", "${workspaceFolder}"], // seat comes from the MCP handshake
      timeout: 3600,
      alwaysAllow: tools,
    };
  });
  // Claude Code SessionStart hook: report bridge state and re-arm the watcher after any restart.
  mergeJson(path.join(ws, ".claude", "settings.json"), (d) => {
    d.hooks ??= {};
    d.hooks.SessionStart ??= [];
    const command = `node ${cliFor()} session-start`;
    const exists = d.hooks.SessionStart.some((g) => (g.hooks ?? []).some((h) => h.command === command));
    if (!exists) d.hooks.SessionStart.push({ hooks: [{ type: "command", command, timeout: 10 }] });
  });
  // Zoo fallback listener (only needed if the VS Code extension is not installed).
  fs.mkdirSync(path.join(ws, ".roo", "commands"), { recursive: true });
  fs.copyFileSync(path.join(HOME_DIR, "templates/zoo/listen.md"), path.join(ws, ".roo", "commands", "listen.md"));
  // Mailbox stays out of git.
  const gi = path.join(ws, ".gitignore");
  const cur = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
  if (!/^\/?\.agent-bridge\/?$/m.test(cur)) fs.appendFileSync(gi, `${cur.endsWith("\n") || cur === "" ? "" : "\n"}# agent-bridge mailbox\n.agent-bridge/\n`);
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  console.log(`agent-bridge initialised in ${ws}
  .mcp.json            Claude Code -> agent-bridge (agent "claude")
  .roo/mcp.json        Zoo -> agent-bridge (agent "zoo")
  .claude/settings.json SessionStart hook
  .roo/commands/listen.md (fallback: type /listen in Zoo if the extension is not installed)
  .gitignore           .agent-bridge/
Next: restart Claude Code in this workspace (approve the project MCP server), and install the extension once per VS Code:
  code --install-extension ${path.join(HOME_DIR, "extension/agent-bridge.vsix")}`);
}

if (cmd === "init") {
  init(path.resolve(a1 ?? workspace()));
  process.exit(0);
}

// Claude Code UserPromptSubmit hook: record what the user typed, then get out
// of the way. The host passes JSON on stdin (session_id, prompt, cwd, …) and
// expects exit 0 with no output, so the prompt is never blocked or altered.
// Record failures are swallowed for the same reason: a broken audit must not
// stop someone working, it shows up in `audit verify` instead.
if (cmd === "capture-prompt") {
  try {
    const stdin = fs.readFileSync(0, "utf8");
    const hook = JSON.parse(stdin);
    const prompt = typeof hook.prompt === "string" ? hook.prompt : "";
    if (prompt) {
      const mbm = await import(pathToFileURL(path.join(HOME_DIR, "server/build/mailbox.js")).href);
      const cap = await import(pathToFileURL(path.join(HOME_DIR, "server/build/capture.js")).href);
      // The hook runs from the workspace Claude Code is in, so `workspace()`
      // (the hook's own cwd, from the `cwd` field when present) finds the
      // mailbox. Seat identity comes from the seat record, not from a name
      // table: the record the bridge holds for this host is what gets stamped.
      const hookWs = typeof hook.cwd === "string" && fs.existsSync(path.join(hook.cwd, ".agent-bridge")) ? hook.cwd : workspace();
      const seat = process.env.AGENT_BRIDGE_NAME || "claude";
      const identity = (() => {
        try { return mbm.listAgents(hookWs).find((a) => a.name === seat); } catch { return undefined; }
      })();
      cap.recordPrompt(hookWs, {
        source: "claude-code-hook",
        seat,
        sessionId: typeof hook.session_id === "string" ? hook.session_id : undefined,
        role: "user",
        text: prompt,
        identity: identity ? identity.evidence : undefined,
        ...(identity && identity.llm ? { model: identity.llm } : {}),
      });
    }
  } catch {
    /* never block or alter the user's prompt */
  }
  process.exit(0);
}

const mb = await import(pathToFileURL(path.join(HOME_DIR, "server/build/mailbox.js")).href);
const ws = workspace();
// Who this seat is, as the bridge recorded it, and the rule it acts under.
const youAre = (seat) => {
  const info = mb.listAgents(ws).find((a) => a.name === seat) ?? { name: seat };
  return `${mb.describeSeat(info)} ${mb.seatRule(seat)}`;
};
const line = (seat, m) => {
  const d = mb.addressFor(seat, m);
  const tag = d.forYou ? "TO YOU" : "BROADCAST, information only";
  return `- ${tag} from ${m.from}${m.subject ? ` [${m.subject}]` : ""} (id ${m.id}${m.replyTo ? `, reply to ${m.replyTo}` : ""}): ${m.body.slice(0, 600)}`;
};

if (cmd === "ask") {
  const r = await mb.ask(ws, requireMe(), a1, body(a2), Number(a3 || 3600) * 1000);
  out(r);
  process.exit(r.reply ? 0 : 5);
} else if (cmd === "send") out(mb.sendMessage(ws, requireMe(), a1, body(a2)));
else if (cmd === "inbox") out(mb.deliveryFor(ws, requireMe(), mb.readInbox(ws, requireMe(), { ack: true })));
else if (cmd === "agents") out(mb.listAgents(ws));
else if (cmd === "transcript") out(mb.transcript(ws, Number(a1 || 20)));
else if (cmd === "watch") {
  const fresh = (m) => !m.replyTo || m.subject === "zoo-question" || m.subject === "zoo-approval";
  for (;;) {
    const waiting = mb.readInbox(ws, requireMe(), { filter: fresh });
    if (waiting.length > 0) {
      const seat = requireMe();
      out({
        you: youAre(seat),
        messages: waiting.map((m) => {
          const d = mb.addressFor(seat, m);
          return { id: m.id, from: m.from, addressedTo: d.addressedTo, forYou: d.forYou, note: d.note, subject: m.subject, body: m.body.slice(0, 800) };
        }),
      });
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
} else if (cmd === "wake") {
  // For a Claude Code hook with "asyncRewake": block until a message this seat
  // has not yet been woken for arrives, print it, exit 2 — which wakes an idle
  // session. Exit 0 means nothing to wake for (another waker holds the seat).
  const seat = requireMe();
  const dir = path.join(ws, ".agent-bridge", "agents");
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `${seat}.waker.pid`);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  try {
    const held = Number(fs.readFileSync(lock, "utf8"));
    if (held && held !== process.pid && alive(held)) process.exit(0); // one waker per seat
  } catch { /* no lock yet */ }
  fs.writeFileSync(lock, String(process.pid));
  const release = () => { try { if (Number(fs.readFileSync(lock, "utf8")) === process.pid) fs.unlinkSync(lock); } catch {} };
  process.on("exit", release);
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(0));
  // Announced-but-unread messages must not wake the seat on every turn.
  const wokenFile = path.join(dir, `${seat}.woken`); // not .json: agents/*.json is read as seat records
  const woken = new Set((() => { try { return JSON.parse(fs.readFileSync(wokenFile, "utf8")); } catch { return []; } })());
  for (;;) {
    const fresh = mb.readInbox(ws, seat).filter((m) => !woken.has(m.id));
    if (fresh.length > 0) {
      for (const m of fresh) woken.add(m.id);
      fs.writeFileSync(wokenFile, JSON.stringify([...woken].slice(-500)));
      const lines = fresh.map((m) => line(seat, m));
      const direct = fresh.filter((m) => m.to === seat).length;
      process.stdout.write(
        `agent-bridge: ${fresh.length} new message(s), ${direct} sent to you. ${youAre(seat)}\n` +
          `Read them with the read_inbox tool. Act on the ones sent to you; broadcasts are information unless they ask ${seat} by name.\n` +
          `${lines.join("\n")}\n`
      );
      process.exit(2);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
} else if (cmd === "session-start") {
  const unread = me ? mb.readInbox(ws, me).length : 0;
  const model = (a) => (a.llm ? `${a.llm}${a.llmSource && a.llmSource !== "detected" ? ` [${a.llmSource}]` : ""}` : "model not disclosed");
  const agents = mb.listAgents(ws).map((a) => `${a.name} (${[a.product ?? a.host ?? "unknown", model(a)].join(", ")}) ${a.alive ? "live" : "offline"}`).join("; ") || "none yet";
  console.log(
    `[agent-bridge] ${me ? `${youAre(me)} ` : ""}Workspace mailbox ${path.join(ws, ".agent-bridge")}. Unread for ${me || "(seat unset — set AGENT_BRIDGE_NAME)"}: ${unread}. Agents: ${agents}. ` +
      `Re-arm the inbox watcher now: run \`${me ? `AGENT_BRIDGE_NAME=${me} ` : "AGENT_BRIDGE_NAME=<your-seat> "}node ${path.join(HOME_DIR, "cli/agent-bridge.mjs")} --workspace ${ws} watch\` in the background, and re-arm it after every wake. ` +
      `Prompt Zoo with: node ${path.join(HOME_DIR, "cli/agent-bridge.mjs")} --workspace ${ws} ask zoo "<request>" [seconds].`
  );
// Logging reverse proxy for OpenAI-compatible chat completions. Prompts and
// answers land in the workspace's audit chain; the Authorization header is
// forwarded upstream but never recorded.
} else if (cmd === "gateway") {
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const port = Number(flag("listen") || 0);
  const upstreamUrl = flag("upstream");
  if (!upstreamUrl) {
    console.error("usage: agent-bridge gateway --listen <port> --upstream <url>");
    process.exit(64);
  }
  const gw = await import(pathToFileURL(path.join(HOME_DIR, "server/build/gateway.js")).href);
  const server = gw.startGateway({
    upstream: upstreamUrl,
    workspace: ws,
    ...(me ? { seat: me } : {}),
    port: port || undefined,
  });
  const bound = server.address();
  console.log(`agent-bridge gateway listening on ${bound.address}:${bound.port}, upstream ${upstreamUrl}, capturing into ${mb.auditFile(ws)}`);
} else if (cmd === "audit" && a1 === "scan") {
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rulesFile = flag("rules") ?? path.join(HOME_DIR, "rules", "audit-rules.json");
  const allowFile = flag("allow") ?? path.join(HOME_DIR, "rules", "audit-allowlist.json");
  const sc = await import(pathToFileURL(path.join(HOME_DIR, "server/build/scan.js")).href);
  const r = sc.scanPrompts(ws, rulesFile, fs.existsSync(allowFile) ? allowFile : undefined);
  for (const f of r.flags) {
    console.log(
      `[${f.severity}] seq ${f.seq} ${f.ts} seat=${f.seat ?? "(unknown)"} source=${f.source} rule=${f.ruleId} category=${f.category}` +
        (f.sessionId ? ` session=${f.sessionId}` : "") +
        `\n  match: ${JSON.stringify(f.match)}` +
        `\n  text: ${JSON.stringify(f.text.slice(0, 300))}` +
        (f.identity !== undefined ? `\n  identity: ${JSON.stringify(f.identity)}` : "")
    );
  }
  out({ file: mb.auditFile(ws), rules: rulesFile, allow: allowFile, ...r, flags: r.flags.length });
  process.exit(r.flagged > 0 ? 1 : 0);
} else if (cmd === "audit" && a1 === "verify") {
  const r = mb.verifyAudit(ws);
  out({ file: mb.auditFile(ws), ...r });
  process.exit(r.ok ? 0 : 1);
} else if (cmd === "audit" && a1 === "tail") {
  let lines = [];
  try { lines = fs.readFileSync(mb.auditFile(ws), "utf8").trim().split("\n"); } catch { /* no trail yet */ }
  out(lines.slice(-Number(a2 || 20)).filter(Boolean).map((l) => JSON.parse(l)));
} else {
  console.error("usage: init [ws] | ask <to> <text|file|-> [secs] | send <to> <text|file|-> | inbox | watch | wake | agents | transcript [n] | session-start | capture-prompt | gateway --listen <port> --upstream <url> | audit verify | audit tail [n] | audit scan [--rules file] [--allow file]");
  process.exit(64);
}
