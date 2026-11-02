// Agent Bridge: installs a host's integration bundle (integrations/<host>/<version>/install.json)
// into a workspace, and keeps it installed.
//
// v0.6.6 (brief: docs/superpowers/briefs/v066-bob-integration-fixes.md, the
// owner's decisions of 2026-10-30):
// - Bundles are opt-in per workspace: a bundle installs only if the
//   workspace's .workspace-profile.json lists it (`bundles` by host id, or
//   `workspace_tools` naming the tool whose id maps to the bundle — the
//   backlog-md bundle opts in through `workspace_tools: ["backlog.md"]`).
// - A file, mode or config key the owner deleted STAYS DELETED: never
//   reinstalled, reported as `deleted` (doctor shows it as WARN).
// - YAML is parsed and written by the `yaml` npm package (ISC, pinned
//   2.9.1). The hand-written YAML block parser is gone; the library's
//   document model keeps the owner's other keys, order and comments.
// - Nothing is read or written outside the workspace (one copy per
//   workspace): no `~/` or absolute-path expansion anywhere here.
// - `.bob/mcp.json` (JSON) is edited with the yaml library's node ranges so
//   the rest of the file is not reformatted.
//
// install.json lists:
//   files:      { from, to }        copied into the workspace;
//   modes:      { slug, file, entry } a mode entry appended to a YAML modes file
//                                    (the entry file is a YAML list holding one item);
//   mcpTimeout: { server, timeoutMs, configs } the MCP request timeout to set on
//                                    the bridge server entry in each existing config
//                                    (workspace-relative configs only);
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
// State lives in <workspace>/.agent-bridge/integrations/<host>.json.

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const crypto = require("node:crypto");
const YAML = require("yaml");

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const readOr = (p, d) => { try { return fs.readFileSync(p, "utf8"); } catch { return d; } };

function statePath(ws, host) { return path.join(ws, ".agent-bridge", "integrations", `${host}.json`); }

/**
 * The workspace's bundle opt-in list (the owner's decision, 2026-10-30):
 * `bundles` names host ids directly; `workspace_tools` names tools (by id or
 * name) whose bundle maps through toolToHost. Returns [] when there is no
 * profile. `optIn` (the caller's explicit flag) overrides for tests and the
 * activation wiring, which checks the profile itself.
 */
function profileBundles(ws, { optIn } = {}) {
  if (optIn === true) return null; // forced on (tests, explicit wiring)
  if (optIn === false) return [];
  const raw = readOr(path.join(ws, ".workspace-profile.json"), null);
  if (raw === null) return [];
  let profile;
  try { profile = JSON.parse(raw); } catch { return []; }
  const list = new Set([...(profile.bundles ?? [])].map(String));
  for (const t of profile.workspace_tools ?? []) {
    const id = typeof t === "string" ? t : t?.id;
    const host = TOOL_TO_HOST.get(String(id));
    if (host) list.add(host);
  }
  return [...list];
}

// A workspace tool's id maps to the bundle that ships it.
const TOOL_TO_HOST = new Map([["backlog.md", "backlog-md"]]);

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

/**
 * Install or repair the bundle. Returns { actions: [{item, result}], changed }.
 * result: installed | reinstalled | updated | up-to-date | owner-edited |
 *         held-for-owner | deleted | skipped
 * A `deleted` item is one the owner removed after we wrote it: it stays
 * deleted (never reinstalled) and is reported so doctor can WARN.
 */
function installBundle({ ws, bundleDir, host, notify, optIn, validatePolicy, sendLead }) {
  const allowed = profileBundles(ws, { optIn });
  if (allowed && !allowed.includes(host)) {
    return { actions: [], changed: [] }; // not opted in: nothing happens
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "install.json"), "utf8"));
  const sp = statePath(ws, host);
  const state = JSON.parse(readOr(sp, "{}"));
  state.files = state.files || {};
  state.modes = state.modes || {};
  state.configKeys = state.configKeys || {};
  state.policyKeys = state.policyKeys || {};
  const actions = [];
  const note = (item, result) => actions.push({ item, result });

  for (const f of manifest.files || []) {
    const shipped = fs.readFileSync(path.join(bundleDir, f.from), "utf8");
    const target = path.join(ws, f.to);
    const current = readOr(target, null);
    const wrote = state.files[f.to];
    let result;
    if (current === null) {
      // Missing. If we wrote it before, the OWNER deleted it: respect that.
      if (wrote) { note(f.to, "deleted"); continue; }
      result = "installed";
    }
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
    const doc = current ? YAML.parseDocument(current) : null;
    const modes = doc ? doc.get("customModes", true) : null;
    const present = modes && modes.items
      ? modes.items.some((it) => String(it.get?.("slug") ?? "") === m.slug || (it instanceof YAML.Scalar && String(it.value?.slug) === m.slug))
      : false;
    if (present) { note(`${m.file}#${m.slug}`, "up-to-date"); state.modes[m.slug] = true; continue; }
    // Missing. If we wrote it before, the owner deleted it: respect that.
    if (state.modes[m.slug]) { note(`${m.file}#${m.slug}`, "deleted"); continue; }
    const entryText = fs.readFileSync(path.join(bundleDir, m.entry), "utf8");
    const entry = YAML.parseDocument(entryText).toJS(); // one-item list
    const out = doc ?? new YAML.Document();
    let list = out.get("customModes", true);
    if (!list) { out.set("customModes", []); list = out.get("customModes", true); }
    for (const e of entry) list.items.push(out.createNode(e));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(out));
    note(`${m.file}#${m.slug}`, "installed");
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
    if (current === null) {
      if (wrote) { note(d.to, "deleted"); continue; }
      result = "installed";
    }
    else if (current === shipped) { note(d.to, "up-to-date"); state.files[d.to] = sha(shipped); continue; }
    else if (wrote && sha(current) === wrote) result = "updated";
    else { note(d.to, "owner-edited"); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, shipped);
    state.files[d.to] = sha(shipped);
    note(d.to, result);
  }

  // DEL-21: configKeys — a per-key merge into a YAML config file, through the
  // yaml library's document model. Only the listed keys are owned; every other
  // key in the file is preserved with its order and comments.
  const ck = manifest.configKeys;
  if (ck) {
    const target = path.join(ws, ck.file);
    const templateText = fs.readFileSync(path.join(bundleDir, ck.template), "utf8");
    const tdoc = YAML.parseDocument(templateText);
    let text = readOr(target, null);
    const hadState = Object.keys(state.configKeys).length > 0;
    if (text === null && !hadState) {
      // No config yet: install the template's owned keys as a fresh file.
      const fresh = new YAML.Document();
      for (const k of ck.keys) {
        const pair = tdoc.contents.items.find((p) => String(p.key) === k);
        if (pair) fresh.set(k, pair.value);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(fresh));
      for (const key of ck.keys) {
        if (fresh.has(key)) {
          state.configKeys[key] = sha(keyValueText(tdoc, key));
          note(`${ck.file}#${key}`, "installed");
        }
      }
    } else if (text === null && hadState) {
      // We wrote a config before and it is gone: the owner deleted it.
      for (const key of ck.keys) if (state.configKeys[key]) note(`${ck.file}#${key}`, "deleted");
    }
    if (text === null && !hadState) {
      // The fresh file was just written; nothing more to merge this run.
    } else if (text !== null) {
      const doc = YAML.parseDocument(text);
      for (const key of ck.keys) {
        const item = `${ck.file}#${key}`;
        const shippedPair = tdoc.contents.items.find((p) => String(p.key) === key);
        if (!shippedPair) { note(item, "skipped"); continue; }
        const has = doc.has(key);
        if (!has) {
          // Missing from the owner's file. If we wrote it before, the owner
          // deleted the key: respect that.
          if (state.configKeys[key]) { note(item, "deleted"); continue; }
          // A key the workspace never had: add it (tightening).
          doc.set(key, shippedPair.value);
          fs.writeFileSync(target, String(doc));
          state.configKeys[key] = sha(keyValueText(tdoc, key));
          note(item, "installed");
          continue;
        }
        const currentBlock = keyValueText(doc, key);
        const shippedBlock = keyValueText(tdoc, key);
        if (currentBlock === shippedBlock) { note(item, "up-to-date"); state.configKeys[key] = sha(shippedBlock); continue; }
        const wroteHash = state.configKeys[key];
        if (!wroteHash || sha(currentBlock) !== wroteHash) {
          // We never wrote this key, or the owner changed it since we did.
          note(item, "owner-edited");
          continue;
        }
        // We wrote the current value. Loosening is held for the owner.
        // (Plain JS values for comparison: the key's text, re-parsed.)
        const oldVal = YAML.parse(keyValueText(doc, key))?.[key];
        const newVal = YAML.parse(keyValueText(tdoc, key))?.[key];
        if (loosensRule(oldVal, newVal)) {
          note(item, "held-for-owner");
          const removed = Array.isArray(oldVal) ? oldVal.filter((x) => !(Array.isArray(newVal) ? newVal : []).includes(x)) : [];
          const msg = `Agent Bridge: a bundle update would remove ${key} (${removed.join(", ")}). It was held for you; edit ${ck.file} yourself if you want the looser rules.`;
          if (notify) { try { notify({ message: msg }); } catch {} }
          continue;
        }
        doc.set(key, shippedPair.value);
        fs.writeFileSync(target, String(doc));
        state.configKeys[key] = sha(shippedBlock);
        note(item, "updated");
      }
    }
  }

  // #79 (spec §3.2): policyKeys — a per-key merge into .agent-bridge/policy.json,
  // the JSON twin of configKeys. Only the listed keys are owned; seats and
  // names come from the handshake and init, never from a bundle. The merged
  // result must pass the injected validatePolicy before anything is written;
  // a change that LOOSENS a rule is held for the owner (one notification
  // through the injected notify, one bridge message through sendLead).
  // Fail closed (#79 lead review, fix 1): with no validatePolicy injected,
  // NOTHING is written — every owned key is reported `skipped` ("no
  // validator"). There is no structural-copy fallback.
  const pk = manifest.policyKeys;
  // The body is a function (not an inline block) so its early `return`s —
  // e.g. a fresh install whose merged policy fails validation — exit only
  // policyKeys, never installBundle: the actions list and the state file
  // still get written for the parts that did run.
  const applyPolicyKeys = () => {
    const file = ".agent-bridge/policy.json";
    const target = path.join(ws, ...file.split("/"));
    const template = JSON.parse(fs.readFileSync(path.join(bundleDir, pk.template), "utf8"));
    // Declared ABOVE the no-validator guard (fix 1): the guard reads `text`
    // and `note`, so declaring them below it threw a TDZ ReferenceError on
    // every no-validator call (the doctor path included).
    const text = readOr(target, null);
    const item = (k) => `${file}#${k}`;
    const note = (k, result, error) => actions.push(error === undefined ? { item: item(k), result } : { item: item(k), result, error });
    // Fail closed: no validator injected → write nothing (fix 1). The one
    // read-only outcome still reported is `deleted` (the policy file is gone
    // and we wrote keys before): doctor WARNs on it without writing.
    if (typeof validatePolicy !== "function") {
      if (text === null && Object.keys(state.policyKeys).length > 0) {
        for (const k of pk.keys) if (state.policyKeys[k]) note(k, "deleted");
      } else {
        for (const k of pk.keys) note(k, "skipped", "no validator");
      }
      return;
    }
    const validate = validatePolicy;
    const getAt = (obj, dotted) => dotted.split(".").reduce((o, part) => (o == null ? undefined : o[part]), obj);
    const setAt = (obj, dotted, value) => {
      const parts = dotted.split(".");
      let o = obj;
      for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]] ?? (o[parts[i]] = {});
      o[parts[parts.length - 1]] = value;
    };
    const hasAt = (obj, dotted) => {
      const parts = dotted.split(".");
      let o = obj;
      for (let i = 0; i < parts.length - 1; i++) {
        if (o == null || typeof o !== "object" || !(parts[i] in o)) return false;
        o = o[parts[i]];
      }
      return o != null && typeof o === "object" && parts[parts.length - 1] in o;
    };
    const valEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const write = (obj) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(obj, null, 2) + "\n");
    };
    if (text === null) {
      // No policy yet. If we wrote one before, the owner deleted it: every
      // owned key stays deleted.
      const hadState = Object.keys(state.policyKeys).length > 0;
      if (hadState) {
        for (const k of pk.keys) if (state.policyKeys[k]) note(k, "deleted");
      } else {
        // Fresh install: only the owned keys, then the whole file validates.
        // A template without one of the owned keys would throw in
        // sha(undefined) below: guard with hasAt (fix 8) and report skipped.
        // Fix 10: when a template key is missing, the PRESENT keys are noted
        // skipped too ("fresh install aborted: ..."), never silently dropped.
        const fresh = {};
        const missingKeys = pk.keys.filter((k) => !hasAt(template, k));
        if (missingKeys.length) {
          const why = `fresh install aborted: template missing ${missingKeys.join(", ")}`;
          for (const k of pk.keys) note(k, "skipped", why);
          return;
        }
        for (const k of pk.keys) setAt(fresh, k, getAt(template, k));
        try { validate(JSON.parse(JSON.stringify(fresh))); } catch (e) { for (const k of pk.keys) note(k, "skipped", String(e.message ?? e)); return; }
        write(fresh);
        for (const k of pk.keys) { state.policyKeys[k] = sha(JSON.stringify(getAt(template, k))); note(k, "installed"); }
      }
    } else {
      let doc;
      try { doc = JSON.parse(text); } catch { for (const k of pk.keys) note(k, "skipped", "policy.json is not valid JSON"); doc = null; }
      if (doc) {
        // Fix 4: the merge is WHOLE-FILE, not per-key. All owned changes are
        // applied to a deep copy; the copy is validated ONCE; only a passing
        // copy is written ("if it fails, nothing is written" — spec §3.2).
        // A failed validation leaves the owner's file untouched and reports
        // every changed key as skipped with the validator's error; held keys
        // stay held. Working on a copy also means no empty intermediate
        // objects (fix 8): a failed merge is discarded, never partially
        // written, and deleteAt is gone — nothing ever needs undoing.
        const copy = JSON.parse(JSON.stringify(doc));
        const toApply = [];
        for (const k of pk.keys) {
          if (!hasAt(template, k)) { note(k, "skipped", `the template has no ${k}`); continue; }
          if (!hasAt(doc, k)) {
            // Missing from the owner's file. If we wrote it before, the owner
            // deleted the key: respect that.
            if (state.policyKeys[k]) { note(k, "deleted"); continue; }
            toApply.push({ k, result: "installed", shipped: getAt(template, k) });
            setAt(copy, k, getAt(template, k));
            continue;
          }
          const current = getAt(doc, k);
          const shipped = getAt(template, k);
          if (valEq(current, shipped)) { state.policyKeys[k] = sha(JSON.stringify(shipped)); note(k, "up-to-date"); continue; }
          const wroteHash = state.policyKeys[k];
          if (!wroteHash || sha(JSON.stringify(current)) !== wroteHash) {
            // We never wrote this key, or the owner changed it since we did.
            note(k, "owner-edited");
            continue;
          }
          // We wrote the current value. Loosening is held for the owner.
          if (loosensPolicyKey(k, current, shipped)) {
            note(k, "held-for-owner");
            // Announce each hold ONCE per held value (fix 5): state.held
            // records the sha256 of the announced shipped value; re-announce
            // only when the held value changes.
            state.held = state.held || {};
            const heldHash = sha(JSON.stringify(shipped));
            if (state.held[k] !== heldHash) {
              state.held[k] = heldHash;
              const msg = `Agent Bridge: a bundle update would loosen ${k} in ${file}. It was held for you; edit ${file} yourself if you want the looser rules.`;
              if (notify) { try { notify({ message: msg, key: k }); } catch {} }
              if (sendLead) { try { sendLead({ message: msg, key: k }); } catch {} }
            }
            continue;
          }
          toApply.push({ k, result: "updated", shipped });
          setAt(copy, k, shipped);
        }
        if (toApply.length) {
          try {
            validate(copy);
            write(copy);
            for (const { k, result, shipped } of toApply) {
              state.policyKeys[k] = sha(JSON.stringify(shipped));
              note(k, result);
            }
          } catch (e) {
            for (const { k } of toApply) note(k, "skipped", String(e.message ?? e));
          }
        }
      }
    }
  };
  if (pk) applyPolicyKeys();

  const t = manifest.mcpTimeout;
  if (t) {
    for (const c of t.configs || []) {
      // One copy per workspace: only workspace-relative configs. A `~/` or
      // absolute path is skipped, never expanded.
      if (c.startsWith("~") || path.isAbsolute(c)) { note(`${c}#timeout`, "skipped"); continue; }
      const p = path.join(ws, c);
      const text = readOr(p, null);
      if (text === null) { note(`${c}#timeout`, "skipped"); continue; }
      // JSON configs (and YAML ones) are parsed with the yaml library (JSON
      // is YAML 1.2) to find the entry node; the timeout is then inserted as
      // source text at the node's own range, so every other byte of the file
      // — spacing, layout, other servers — is untouched.
      let doc;
      try { doc = YAML.parseDocument(text); } catch { note(`${c}#timeout`, "skipped"); continue; }
      if (doc.errors.length) { note(`${c}#timeout`, "skipped"); continue; }
      const section = doc.getIn(["mcpServers"], true) ? "mcpServers" : (doc.getIn(["servers"], true) ? "servers" : null);
      if (!section) { note(`${c}#timeout`, "skipped"); continue; }
      const entry = doc.getIn([section, t.server], true);
      if (!entry || typeof entry.get !== "function") { note(`${c}#timeout`, "skipped"); continue; }
      const current = entry.get("timeout");
      if (current === t.timeoutMs) { note(`${c}#timeout`, "up-to-date"); continue; }
      // An explicit timeout is the owner's choice: only a missing one is set.
      if (typeof current === "number") { note(`${c}#timeout`, "owner-edited"); continue; }
      const inserted = insertTimeoutText(text, entry, t.timeoutMs);
      if (inserted === null) { note(`${c}#timeout`, "skipped"); continue; }
      fs.writeFileSync(p, inserted);
      state.timeoutSet = { ...(state.timeoutSet || {}), [c]: t.timeoutMs };
      note(`${c}#timeout`, "installed");
    }
  }

  fs.mkdirSync(path.dirname(sp), { recursive: true });
  fs.writeFileSync(sp, JSON.stringify({ ...state, bundle: path.basename(path.dirname(bundleDir)) + "/" + path.basename(bundleDir), checkedAt: new Date().toISOString() }, null, 2));
  const changed = actions.filter((a) => ["installed", "reinstalled", "updated"].includes(a.result));
  return { actions, changed };
}

/**
 * Insert a timeout into a JSON (or YAML) config as plain source text at the
 * entry mapping's own range, keeping every other byte of the file unchanged.
 * The yaml library's node range points at the entry's `{...}`; the insertion
 * goes just before its closing bracket. Returns the new text, or null when
 * the node carries no usable range.
 */
function insertTimeoutText(text, entry, timeoutMs) {
  const range = entry.range;
  if (!range || typeof range[1] !== "number" || typeof range[2] !== "number") return null;
  // Find the entry's closing bracket: the last `}` or `]` before the node's
  // end. JSON entries are flow mappings, so this is the closing brace.
  const end = range[2];
  let close = -1;
  for (let i = end - 1; i >= range[0]; i--) {
    const ch = text[i];
    if (ch === "}" || ch === "]") { close = i; break; }
  }
  if (close < 0) return null;
  // Anything but whitespace between the mapping's start and its closing
  // bracket means it already has members: the insertion needs a leading comma.
  let hasMembers = false;
  for (let i = range[0]; i < close; i++) {
    if (!/\s/.test(text[i])) { hasMembers = true; break; }
  }
  const insertion = `${hasMembers ? "," : ""}"timeout":${timeoutMs}`;
  return text.slice(0, close) + insertion + text.slice(close);
}

/** A key's value as its own YAML document text, for hashing and comparison. */
function keyValueText(doc, key) {
  const pair = doc.contents.items.find((p) => String(p.key) === key);
  if (!pair) return null;
  return String(new YAML.Document({ [key]: pair.value }));
}

/**
 * True when moving from `current` (what we wrote before) to `shipped` LOOSENS
 * the policy key (spec §3.2): adding a command to workers.commands.allow, or
 * removing one from workers.commands.deny or approvals.ownerOnly, is loosening;
 * moving workers.git right (none < commit-only < full) or workers.shell right
 * (plain-only < any) is loosening. Everything else tightens or is neutral.
 */
function loosensPolicyKey(key, current, shipped) {
  // The two command lists are owned SEPARATELY (lead review, fix 6): there is
  // no whole-object `workers.commands` branch, so a deny addition applies
  // even when an allow addition in the same update is held.
  if (key === "workers.commands.allow") {
    return Array.isArray(shipped) && shipped.some((x) => !(Array.isArray(current) ? current : []).includes(x));
  }
  if (key === "workers.commands.deny" || key === "approvals.ownerOnly") {
    return Array.isArray(current) && current.some((x) => !(Array.isArray(shipped) ? shipped : []).includes(x));
  }
  if (key === "workers.git") {
    const order = ["none", "commit-only", "full"];
    return order.indexOf(String(shipped)) > order.indexOf(String(current));
  }
  if (key === "workers.shell") {
    const order = ["plain-only", "any"];
    return order.indexOf(String(shipped)) > order.indexOf(String(current));
  }
  return false;
}

/** True when the shipped value LOOSENS a rule versus what we wrote before:
 *  removing a status, label or definition-of-done item (design section 13,
 *  gap 2: tightening applies, loosening is held for the owner). */
function loosensRule(oldVal, newVal) {
  if (Array.isArray(oldVal) && Array.isArray(newVal)) {
    return oldVal.some((x) => !newVal.includes(x));
  }
  return false;
}

// --- v0.6.8 Part 4: setup from .workspace-profile.json ----------------------
//
// The workspace's tool registry entry list (layout spec §3 rule 2): each
// registry/<id>/ ships in the bridge release; the profile names what this
// workspace needs; third-party tools are pinned by version in
// registry/tools.json. installWorkspaceTools installs each listed tool into
// <ws>/<defaultPath>/ and its bundle (the v0.6.6 opt-in bundles), through an
// injectable npm install so tests never hit the network.
//
// #95 (owner, 2026-10-31: "The bridge is not enabling the environment tools on
// first deployment"): the registry's `default: true` tools install on FIRST
// DEPLOYMENT without the profile naming them — the profile can only ADD tools
// or opt a default tool out explicitly ({ "id": ..., "optOut": true }).

/**
 * The tool entries this workspace installs: the registry's default tools plus
 * the profile's additions, minus explicit opt-outs. A profile entry may be a
 * bare id string, or { id, path?, optOut? }. An optOut entry names a default
 * tool the workspace refuses; it never installs, and its bundle never rides
 * along. Returns [{id, path?}] in install order (defaults first).
 */
function toolEntriesFor(ws, catalog) {
  const defaults = (catalog.tools ?? []).filter((t) => t.default === true).map((t) => ({ id: t.id }));
  let profile = {};
  try { profile = JSON.parse(readOr(path.join(ws, ".workspace-profile.json"), "{}")); } catch { profile = {}; }
  const entries = [...defaults];
  const optedOut = new Set();
  for (const t of profile.workspace_tools ?? []) {
    const entry = typeof t === "string" ? { id: t } : (t ?? {});
    if (!entry.id) continue;
    if (entry.optOut) {
      // The profile can only add tools or opt out explicitly (#95): remove
      // the default and never install it.
      optedOut.add(String(entry.id));
      const i = entries.findIndex((e) => e.id === entry.id);
      if (i >= 0) entries.splice(i, 1);
      continue;
    }
    if (!entries.some((e) => e.id === entry.id)) entries.push(entry);
  }
  return entries.filter((e) => !optedOut.has(e.id));
}

/**
 * Install the workspace's toolset: the registry's DEFAULT tools (#95) plus the
 * profile's workspace_tools (registry/tools.json pins), plus every
 * profile.bundles entry whose bundle is kind "workspace". Returns
 * { tools: [{id, version, path}], bundles: [hostId] }.
 * `opts.npmInstall(prefix, spec)` runs the actual install (default: npm
 * install --prefix <prefix> <spec>, or the module named by
 * $AGENT_BRIDGE_NPM_INSTALL whose export `install(prefix, spec)` the CLI's
 * tests inject so they never touch the network); `opts.bundlesRoot` is where
 * the shipped bundles live (default: <bridgeRoot>/integrations).
 */
async function installWorkspaceTools(ws, opts = {}) {
  const { npmInstall, bundlesRoot } = opts;
  const bridgeRoot = path.resolve(__dirname, "..");
  const toolsRoot = bundlesRoot ?? path.join(bridgeRoot, "integrations");
  const catalog = JSON.parse(readOr(path.join(bridgeRoot, "registry", "tools.json"), '{"tools":[]}'));
  const entries = toolEntriesFor(ws, catalog);
  let install = npmInstall;
  if (!install && process.env.AGENT_BRIDGE_NPM_INSTALL) {
    // Injectable for hermetic tests: a module with install(prefix, spec).
    const mod = require(path.resolve(process.env.AGENT_BRIDGE_NPM_INSTALL));
    install = mod.install;
  }
  install ??= (prefix, spec) => new Promise((resolve, reject) => {
    const { spawn } = require("node:child_process");
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const child = spawn(npm, ["install", "--prefix", prefix, spec], { stdio: "ignore", shell: process.platform === "win32" });
    child.on("exit", (code) => (code === 0 ? resolve(null) : reject(new Error(`npm install ${spec} into ${prefix} exited ${code}`))));
    child.on("error", reject);
  });
  const installed = [];
  const bundles = [];
  // Policy items skipped for want of a validator (fix 1): reported, never
  // silently degraded.
  let skippedPolicy = [];
  for (const t of entries) {
    const id = typeof t === "string" ? t : t?.id;
    const tool = (catalog.tools ?? []).find((x) => x.id === id);
    if (!tool) continue; // not a registry tool: the workspace's own business
    // #79 (spec §3.4): a system tool is pinned for doctor to CHECK, never
    // installed, bundled or redistributed by the bridge (owner rules §3).
    if (tool.install === "system") continue;
    const dir = (typeof t === "object" && t.path) || tool.defaultPath || `tools/${id}`;
    const prefix = path.join(ws, dir);
    // Already installed at the pinned version: keep it (the owner may have
    // edited); reinstall only when the pin is missing or different.
    let have = null;
    try { have = JSON.parse(readOr(path.join(prefix, "node_modules", id, "package.json"), "null"))?.version ?? null; } catch { have = null; }
    if (have !== tool.version) {
      fs.mkdirSync(prefix, { recursive: true });
      await install(prefix, `${id}@${tool.version}`);
    }
    installed.push({ id, version: tool.version, path: dir });
    // The bundle the tool maps to (backlog.md -> backlog-md) rides along.
    if (tool.bundle && !bundles.includes(tool.bundle)) {
      const bundleDir = pickBundle(toolsRoot, tool.bundle, tool.version);
      if (bundleDir) {
        installBundle({ ws, bundleDir, host: tool.bundle, optIn: true });
        bundles.push(tool.bundle);
      }
    }
  }
  // #79 (spec §3.1): every profile.bundles entry whose bundle declares
  // "kind": "workspace" installs too, through pickBundle (newest version) and
  // installBundle. Host bundles keep their doorbell path; this is the route
  // for bundles that ride on no tool and no host extension.
  const listed = profileBundles(ws) ?? [];
  // #79 (spec §3.2): policyKeys validates the merged policy before writing,
  // and a loosening hold notifies the policy lead through the mailbox. Both
  // come from the extension's own .mjs copies of the server modules (made by
  // `npm run setup`); the copies are ESM, so they load through dynamic
  // import() — this function is async. FAIL CLOSED (lead review, fix 1): when
  // either module cannot load, installBundle gets NO validator and NO sendLead
  // — applyPolicyKeys then writes nothing and reports every owned key
  // `skipped` ("no validator"), never a silent structural merge.
  let policyMod = null;
  let mailboxMod = null;
  // Fix 9: the caller's opts are never mutated — the stderr default for the
  // CLI path is a LOCAL notifyOwner, applied only to the bundles installed
  // below.
  let notifyOwner = opts.notifyOwner;
  if (listed.some((host) => host && fs.existsSync(path.join(toolsRoot, host)))) {
    try { policyMod = await import(pathToFileURL(path.join(__dirname, "policy.mjs")).href); } catch { policyMod = null; }
    if (policyMod && typeof policyMod.validatePolicy !== "function") policyMod = null;
    try { mailboxMod = await import(pathToFileURL(path.join(__dirname, "mailbox.mjs")).href); } catch { mailboxMod = null; }
    if (mailboxMod && typeof mailboxMod.sendMessage !== "function") mailboxMod = null;
    // The CLI path (init, owner-run) has no UI channel: the hold is announced
    // as a plain line on stderr naming the held key (fix 3).
    if (policyMod && notifyOwner === undefined && typeof process.stderr.write === "function") {
      notifyOwner = (n) => { try { process.stderr.write(`Agent Bridge: held for owner: ${n.key}\n`); } catch {} };
    }
  }
  for (const host of listed) {
    if (bundles.includes(host)) continue;
    const bundleDir = pickBundle(toolsRoot, host, null);
    if (!bundleDir) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "install.json"), "utf8")); } catch { continue; }
    if (manifest.kind !== "workspace") continue;
    // With no loadable validator the policy items are reported skipped, not
    // degraded silently (fix 1): run installBundle anyway so the bundle's
    // other sections still install, and so its actions report the skips.
    // EVERY skipped policy action is collected, whatever skipped it (fix 12,
    // #79 lead round 2): a key the REAL validator rejects is just as much a
    // skip as a no-validator one, and the CLI prints both the same way. The
    // old `if (!policyMod)` guard kept validator-rejected keys out of
    // skippedPolicy, so the caller never saw them.
    const r = installBundle({
      ws, bundleDir, host,
      notify: notifyOwner,
      validatePolicy: policyMod ? policyMod.validatePolicy.bind(policyMod) : undefined,
      sendLead: mailboxMod
        ? ({ message }) => {
            const pol = policyMod ? policyMod.loadPolicy(ws) : null;
            const to = pol && !pol.error && pol.policy?.lead ? pol.policy.lead : "*";
            mailboxMod.sendMessage(ws, "bridge", to, message, { subject: "integration" });
          }
        : undefined,
    });
    // Surface every skip in the return value so no caller misses it.
    skippedPolicy = skippedPolicy.concat(
      (r.actions ?? []).filter((a) => a.result === "skipped").map((a) => ({ host, item: a.item, error: a.error ?? "no validator" })),
    );
    bundles.push(host);
  }
  return { tools: installed, bundles, skippedPolicy };
}

module.exports = { installBundle, pickBundle, profileBundles, installWorkspaceTools, toolEntriesFor, _TOOL_TO_HOST: TOOL_TO_HOST };
