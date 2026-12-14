/**
 * server/src/mesh/admin.ts
 *
 * The owner's commands over mesh state: init, peers, revoke, caps. Pure
 * config/identity operations; the daemon notices the config change and applies it.
 */
import { ALIAS_RE, defaultConfig, loadConfig, parseCaps, saveConfig, updateConfig, type MeshConfig, type MeshPeer } from "./config.js";
import { createIdentity, identityExists, loadIdentity, type Identity } from "./identity.js";

/** Make this workspace's identity and an (initially disabled) config. Idempotent for an existing alias. */
export function initMesh(ws: string, alias: string, opts: { port?: number } = {}): { identity: Identity; config: MeshConfig; created: boolean } {
  if (!ALIAS_RE.test(alias)) throw new Error(`alias "${alias}" is not valid: lowercase letters, digits and dashes, 1 to 12 characters, starting with a letter or digit`);
  const existing = loadConfig(ws);
  if (existing) {
    if (existing.alias !== alias) throw new Error(`this workspace is already "${existing.alias}" on the mesh; changing alias means re-pairing every peer, so remove .agent-bridge/mesh by hand if you mean it`);
    return { identity: loadIdentity(ws), config: existing, created: false };
  }
  const identity = identityExists(ws) ? loadIdentity(ws) : createIdentity(ws);
  const config = defaultConfig(alias);
  if (opts.port !== undefined) config.lan.port = opts.port;
  saveConfig(ws, config);
  return { identity, config, created: true };
}

export function setEnabled(ws: string, enabled: boolean): MeshConfig {
  return updateConfig(ws, (c) => ({ ...c, enabled }));
}

export function listPeers(ws: string): MeshPeer[] {
  return loadConfig(ws)?.peers ?? [];
}

export function revokePeer(ws: string, alias: string): MeshPeer {
  let gone: MeshPeer | undefined;
  updateConfig(ws, (c) => {
    gone = c.peers.find((p) => p.alias === alias);
    if (!gone) throw new Error(`no peer called "${alias}"`);
    return { ...c, peers: c.peers.filter((p) => p.alias !== alias) };
  });
  return gone!;
}

export function setPeerCaps(ws: string, alias: string, caps: string): MeshPeer {
  const list = parseCaps(caps);
  let out: MeshPeer | undefined;
  updateConfig(ws, (c) => {
    const peers = c.peers.map((p) => (p.alias === alias ? (out = { ...p, caps: list }) : p));
    if (!out) throw new Error(`no peer called "${alias}"`);
    return { ...c, peers };
  });
  return out!;
}

export function setPeerOption(ws: string, alias: string, key: "forwardBroadcasts", value: boolean): MeshPeer {
  let out: MeshPeer | undefined;
  updateConfig(ws, (c) => {
    const peers = c.peers.map((p) => (p.alias === alias ? (out = { ...p, [key]: value }) : p));
    if (!out) throw new Error(`no peer called "${alias}"`);
    return { ...c, peers };
  });
  return out!;
}
