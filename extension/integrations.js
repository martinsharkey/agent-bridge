// Agent Bridge: installs a host's integration bundle (integrations/<host>/<version>/install.json)
// into a workspace, and keeps it installed.
//
// install.json lists:
//   files:      { from, to }        copied into the workspace;
//   modes:      { slug, file, entry } a mode entry appended to a YAML modes file
//                                    (the entry file is a YAML list holding one item);
//   mcpTimeout: { server, timeoutMs, configs } the MCP request timeout to set on
//                                    the bridge server entry in each existing config.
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

/**
 * Install or repair the bundle. Returns { actions: [{item, result}], changed }.
 * result: installed | reinstalled | updated | up-to-date | owner-edited | skipped
 */
function installBundle({ ws, bundleDir, host, home = os.homedir() }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "install.json"), "utf8"));
  const sp = statePath(ws, host);
  const state = JSON.parse(readOr(sp, "{}"));
  state.files = state.files || {};
  state.modes = state.modes || {};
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

module.exports = { installBundle, pickBundle, appendMode };
