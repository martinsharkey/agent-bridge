// Agent Bridge: installs a host's integration bundle (integrations/<host>/<version>/install.json)
// into a workspace, and keeps it installed.
//
// install.json lists:
//   files:      { from, to }        copied into the workspace;
//   modes:      { slug, file, entry } a mode entry appended to a YAML modes file
//                                    (the entry file is a YAML list holding one item);
//   mcpTimeout: { server, timeoutMs, configs } the MCP request timeout to set on
//                                    the bridge server entry in each existing config;
//   documents:  { from, to }        Markdown documents copied into the workspace
//                                    (Backlog.md Documents: guides, templates).
//                                    Board content (tasks/, milestones/, decisions/,
//                                    drafts/) must never be listed;
//   configKeys: { file, template, keys } a per-key merge into a YAML config file
//                                    (DEL-21, design section 13, gap 1). The bundle
//                                    owns only the listed keys; every other key
//                                    (project_name, task_prefix, ports) stays the
//                                    workspace's own. A shipped key the owner changed
//                                    is owner-edited. An update that removes a
//                                    status, label or DoD item is held for the
//                                    owner with a notification (loosening, gap 2);
//                                    tightening updates apply by themselves.
//
// The owner's edits always win: a file the owner changed since the bridge wrote
// it is left alone and reported. What the bridge wrote and later finds missing
// is reinstalled and reported, so a lost install is noticed rather than silent.
// State lives in <workspace>/.agent-bridge/integrations/<host>.json.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const readOr = (p, d) => { try { return fs.readFileSync(p, "utf8"); } catch { return d; } };
const expand = (p, home) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

function statePath(ws, host) { return path.join(ws, ".agent-bridge", "integrations", `${host}.json`); }

/** The newest bundle for `host` under `root` whose version is <= the installed one (or the newest). */
function pickBundle(root, host, version) {
  const dir = path.join(root, host);
  let versions = [];
  try { versions = fs.readdirSync(dir).filter((v) => fs.existsSync(path.join(dir, v, "install.json"))); } catch { return null; }
  const num = (v) => String(v).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const cmp = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
  versions.sort(cmp);
  const usable = version ? versions.filter((v) => cmp(v, version) <= 0) : versions;
  const v = (usable.length ? usable : versions).pop();
  return v ? path.join(dir, v) : null;
}

/** Append one YAML list entry to a modes file, matching its list indentation. */
function appendMode(fileText, entryText) {
  if (!fileText || !/^customModes:/m.test(fileText)) return `customModes:\n${entryText.replace(/\s*$/, "\n")}`;
  const m = /^( *)- slug:/m.exec(fileText);
  const indent = m ? m[1] : "";
  const entry = entryText.replace(/\s*$/, "").split("\n").map((l) => (l ? indent + l : l)).join("\n");
  return `${fileText.replace(/\s*$/, "")}\n${entry}\n`;
}

// --- configKeys: a per-key merge into a YAML config file (DEL-21) ------------
// Only the top-level keys the manifest lists are taken from the template and
// merged into the workspace file. The workspace file's other keys, order and
// comments are preserved by replacing or inserting whole key blocks.

/** Split a YAML file into top-level blocks: [{ key, start, end }] (end exclusive). */
function topBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_]+):/.exec(lines[i]);
    if (m) {
      if (cur) cur.end = i;
      cur = { key: m[1], start: i, end: lines.length };
      blocks.push(cur);
    }
  }
  return blocks;
}

/** The raw text block (with trailing newline) of a top-level key, or null. */
function blockFor(text, key) {
  const b = topBlocks(text).find((x) => x.key === key);
  if (!b) return null;
  const lines = text.split("\n");
  // Trim trailing blank lines out of the block.
  let end = b.end;
  while (end > b.start && lines[end - 1].trim() === "") end--;
  return lines.slice(b.start, end).join("\n") + "\n";
}

/** Parse an inline YAML list ("[a, \"b c\"]") into a string array. */
function parseInlineList(s) {
  const m = /^\[(.*)\]\s*$/.exec(s.trim());
  if (!m) return null;
  const out = [];
  let cur = "";
  let q = null;
  for (const ch of m[1]) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === ",") { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.map((x) => x.replace(/^["']|["']$/g, ""));
}

/** A scalar/list value of a YAML block, for tighten/loosen comparison. */
function blockValue(block) {
  const first = block.split("\n")[0];
  const inline = parseInlineList(first.slice(first.indexOf(":") + 1));
  if (inline) return inline;
  // A block list: "  - item" lines.
  const items = block.split("\n").slice(1).filter((l) => /^\s*-\s+/.test(l));
  if (items.length) return items.map((l) => l.replace(/^\s*-\s+/, "").replace(/^["']|["']$/g, ""));
  const v = first.slice(first.indexOf(":") + 1).trim();
  return v === "" ? null : v.replace(/^["']|["']$/g, "");
}

/** True when the shipped template LOOSENS a rule versus what we wrote before:
 *  removing a status, label or definition-of-done item (design section 13,
 *  gap 2: tightening applies, loosening is held for the owner). */
function loosensRule(oldVal, newVal) {
  if (Array.isArray(oldVal) && Array.isArray(newVal)) {
    return oldVal.some((x) => !newVal.includes(x));
  }
  return false;
}

/** Replace or insert a top-level key block in a YAML text, preserving the rest. */
function setBlock(text, key, block) {
  const existing = blockFor(text, key);
  if (existing === null) return `${text.replace(/\s*$/, "")}\n${block}`;
  return text.replace(existing, block);
}

/**
 * Install or repair the bundle. Returns { actions: [{item, result}], changed }.
 * result: installed | reinstalled | updated | up-to-date | owner-edited |
 *         held-for-owner | skipped
 */
function installBundle({ ws, bundleDir, host, home = os.homedir(), notify }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "install.json"), "utf8"));
  const sp = statePath(ws, host);
  const state = JSON.parse(readOr(sp, "{}"));
  state.files = state.files || {};
  state.modes = state.modes || {};
  state.configKeys = state.configKeys || {};
  const actions = [];
  const note = (item, result) => actions.push({ item, result });

  for (const f of manifest.files || []) {
    const shipped = fs.readFileSync(path.join(bundleDir, f.from), "utf8");
    const target = path.join(ws, f.to);
    const current = readOr(target, null);
    const wrote = state.files[f.to];
    let result;
    if (current === null) result = wrote ? "reinstalled" : "installed";
    else if (current === shipped) { note(f.to, "up-to-date"); state.files[f.to] = sha(shipped); continue; }
    else if (wrote && sha(current) === wrote) result = "updated";
    else { note(f.to, "owner-edited"); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, shipped);
    state.files[f.to] = sha(shipped);
    note(f.to, result);
  }

  for (const m of manifest.modes || []) {
    const target = path.join(ws, m.file);
    const current = readOr(target, "");
    const present = new RegExp(`^\\s*-\\s*slug:\\s*["']?${m.slug.replace(/[-]/g, "\\-")}["']?\\s*$`, "m").test(current);
    if (present) { note(`${m.file}#${m.slug}`, "up-to-date"); state.modes[m.slug] = true; continue; }
    const entry = fs.readFileSync(path.join(bundleDir, m.entry), "utf8");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, appendMode(current, entry));
    note(`${m.file}#${m.slug}`, state.modes[m.slug] ? "reinstalled" : "installed");
    state.modes[m.slug] = true;
  }

  // DEL-21: documents (Backlog.md guides and templates). Board content is
  // refused outright: the bundle never manages a team's tasks, milestones,
  // decisions or drafts (design section 13).
  for (const d of manifest.documents || []) {
    if (/^(backlog\/)?(tasks|milestones|decisions|drafts)\//.test(d.to)) {
      throw new Error(`bundle must not manage board content: ${d.to}`);
    }
    const shipped = fs.readFileSync(path.join(bundleDir, d.from), "utf8");
    const target = path.join(ws, d.to);
    const current = readOr(target, null);
    const wrote = state.files[d.to];
    let result;
    if (current === null) result = wrote ? "reinstalled" : "installed";
    else if (current === shipped) { note(d.to, "up-to-date"); state.files[d.to] = sha(shipped); continue; }
    else if (wrote && sha(current) === wrote) result = "updated";
    else { note(d.to, "owner-edited"); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, shipped);
    state.files[d.to] = sha(shipped);
    note(d.to, result);
  }

  // DEL-21: configKeys — a per-key merge into a YAML config file. Only the
  // listed keys are owned; every other key in the file is left byte-for-byte.
  const ck = manifest.configKeys;
  if (ck) {
    const target = path.join(ws, ck.file);
    const template = fs.readFileSync(path.join(bundleDir, ck.template), "utf8");
    let text = readOr(target, null);
    const hadState = Object.keys(state.configKeys).length > 0;
    if (text === null) {
      // No config yet (or one we wrote has gone missing): install the
      // template's owned keys as a fresh file.
      let fresh = "";
      for (const k of ck.keys) {
        const b = blockFor(template, k);
        if (b !== null) fresh += b;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, fresh);
      for (const key of ck.keys) {
        const b = blockFor(fresh, key);
        if (b !== null) { state.configKeys[key] = sha(b); note(`${ck.file}#${key}`, hadState ? "reinstalled" : "installed"); }
      }
    } else {
      for (const key of ck.keys) {
        const item = `${ck.file}#${key}`;
        const shippedBlock = blockFor(template, key);
        if (shippedBlock === null) { note(item, "skipped"); continue; }
        const currentBlock = blockFor(text, key);
        if (currentBlock === null) {
          // The key is missing from the owner's file: add it (tightening).
          text = setBlock(text, key, shippedBlock);
          fs.writeFileSync(target, text);
          state.configKeys[key] = sha(shippedBlock);
          note(item, "installed");
          continue;
        }
        if (currentBlock === shippedBlock) { note(item, "up-to-date"); state.configKeys[key] = sha(shippedBlock); continue; }
        const wroteHash = state.configKeys[key];
        if (!wroteHash || sha(currentBlock) !== wroteHash) {
          // We never wrote this key, or the owner changed it since we did.
          note(item, "owner-edited");
          continue;
        }
        // We wrote the current value. Loosening is held for the owner.
        const oldVal = blockValue(currentBlock);
        const newVal = blockValue(shippedBlock);
        if (loosensRule(oldVal, newVal)) {
          note(item, "held-for-owner");
          const removed = Array.isArray(oldVal) ? oldVal.filter((x) => !newVal.includes(x)) : [];
          const msg = `Agent Bridge: a bundle update would remove ${key} (${removed.join(", ")}). It was held for you; edit ${ck.file} yourself if you want the looser rules.`;
          if (notify) { try { notify({ message: msg }); } catch {} }
          continue;
        }
        text = setBlock(text, key, shippedBlock);
        fs.writeFileSync(target, text);
        state.configKeys[key] = sha(shippedBlock);
        note(item, "updated");
      }
    }
  }

  const t = manifest.mcpTimeout;
  if (t) {
    for (const c of t.configs || []) {
      const p = path.isAbsolute(expand(c, home)) ? expand(c, home) : path.join(ws, c);
      const text = readOr(p, null);
      if (text === null) { note(`${c}#timeout`, "skipped"); continue; }
      let cfg;
      try { cfg = JSON.parse(text); } catch { note(`${c}#timeout`, "skipped"); continue; }
      const entry = (cfg.mcpServers || cfg.servers || {})[t.server];
      if (!entry) { note(`${c}#timeout`, "skipped"); continue; }
      if (entry.timeout === t.timeoutMs) { note(`${c}#timeout`, "up-to-date"); continue; }
      // An explicit timeout is the owner's choice: only a missing one is set.
      if (typeof entry.timeout === "number") { note(`${c}#timeout`, "owner-edited"); continue; }
      entry.timeout = t.timeoutMs;
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
      state.timeoutSet = { ...(state.timeoutSet || {}), [c]: t.timeoutMs };
      note(`${c}#timeout`, "installed");
    }
  }

  fs.mkdirSync(path.dirname(sp), { recursive: true });
  fs.writeFileSync(sp, JSON.stringify({ ...state, bundle: path.basename(path.dirname(bundleDir)) + "/" + path.basename(bundleDir), checkedAt: new Date().toISOString() }, null, 2));
  const changed = actions.filter((a) => ["installed", "reinstalled", "updated"].includes(a.result));
  return { actions, changed };
}

module.exports = { installBundle, pickBundle, appendMode, _yaml: { topBlocks, blockFor, blockValue, loosensRule, setBlock, parseInlineList } };
