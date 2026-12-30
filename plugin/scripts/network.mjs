import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafeSync, resolvePluginDataDir, writeJsonAtomicSync } from './shared.mjs';

export const NETWORK_CONFIG_FILENAME = 'network.json';
export const DEFAULT_PEER_PORT = 19420;
export const ENCRYPTED_HEADER = 'x-conv-relay-encrypted';
export const NODE_HEADER = 'x-conv-relay-node';
export const PROTOCOL_HEADER = 'x-conv-relay-protocol';
export const PROTOCOL_VERSION = '1';

export function resolveNetworkConfigPath() {
  if (process.env.CONV_RELAY_NETWORK_CONFIG) {
    return path.resolve(process.env.CONV_RELAY_NETWORK_CONFIG);
  }
  return path.join(resolvePluginDataDir(), NETWORK_CONFIG_FILENAME);
}

/**
 * Validate whether an IP address belongs to loopback, RFC1918 LAN,
 * CGNAT/Tailscale (100.64.0.0/10), Radmin VPN (26.0.0.0/8), ZeroTier/ULA IPv6,
 * etc. Rejects wildcard 0.0.0.0 / :: and public routable IPs by default.
 */
export function isPrivateOrVpnIp(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '::1') return true;
  if (h === '0.0.0.0' || h === '::') return false;

  // IPv6 private/link-local ranges
  if (h.includes(':')) {
    return h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:');
  }

  const parts = h.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127) return true; // Loopback
  if (a === 10) return true; // RFC 1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 (Tailscale / CGNAT)
  if (a === 26) return true; // Radmin VPN virtual LAN
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking / virtual tunnel
  return false;
}

export function classifyNetworkAddress(ifaceName, ip) {
  const name = String(ifaceName || '').toLowerCase();
  if (ip.startsWith('26.') || name.includes('radmin')) return 'Radmin VPN';
  if (ip.startsWith('100.') || name.includes('tailscale')) return 'Tailscale / CGNAT';
  if (name.includes('zerotier')) return 'ZeroTier';
  if (name.includes('wireguard') || name.includes('wg')) return 'WireGuard';
  if (ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) return 'LAN';
  return 'Other';
}

export function listLocalNetworkCandidates() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      if (!isPrivateOrVpnIp(addr.address)) continue;
      list.push({
        interface: name,
        ip: addr.address,
        kind: classifyNetworkAddress(name, addr.address),
      });
    }
  }
  const priority = { 'Radmin VPN': 0, 'Tailscale / CGNAT': 1, ZeroTier: 2, WireGuard: 3, LAN: 4, Other: 5 };
  list.sort((a, b) => (priority[a.kind] ?? 9) - (priority[b.kind] ?? 9));
  return list;
}

export function normalizeNodeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/**
 * Parse a conversation reference that may optionally include a "<node>:<uuid>" prefix.
 * Explicit `nodeParam` takes precedence if both are supplied.
 */
export function parseTargetReference(targetIdRaw, nodeParamRaw = '') {
  const explicitNode = normalizeNodeName(nodeParamRaw);
  const raw = String(targetIdRaw || '').trim();
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const prefix = normalizeNodeName(raw.slice(0, colonIdx));
    const rest = raw.slice(colonIdx + 1).trim();
    if (prefix && rest) {
      return {
        node: explicitNode || prefix,
        conversation_id: rest,
      };
    }
  }
  return {
    node: explicitNode,
    conversation_id: raw,
  };
}

// ---- Authenticated Payload Encryption (AES-256-GCM derived from peer token) ----
function deriveKey(token) {
  return crypto.createHash('sha256').update(`conv-relay:v1:${token}`).digest();
}

export function encryptPayload(obj, token) {
  const key = deriveKey(token);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj ?? {}), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: encrypted.toString('base64'),
  });
}

export function decryptPayload(rawText, token) {
  let envelope;
  try {
    envelope = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch {
    throw new Error('invalid_encrypted_envelope');
  }
  if (!envelope || envelope.v !== 1 || !envelope.iv || !envelope.tag || !envelope.ct) {
    throw new Error('malformed_encrypted_envelope');
  }
  const key = deriveKey(token);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ct, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

export function verifyBearerToken(authHeader, expectedToken) {
  if (!expectedToken) return false;
  const expected = `Bearer ${expectedToken}`;
  const a = Buffer.from(String(authHeader || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- Network Configuration Loader & Validator ----
export function loadNetworkConfig(configPath = resolveNetworkConfigPath()) {
  const raw = readJsonSafeSync(configPath);
  if (!raw || typeof raw !== 'object') {
    return {
      configured: false,
      enabled: false,
      config_path: configPath,
      node_name: normalizeNodeName(os.hostname()) || 'local',
      listen_host: '',
      listen_port: DEFAULT_PEER_PORT,
      token: '',
      allow_public_bind: false,
      allow_remote_write: true,
      allowed_peers: [],
      peers: {},
    };
  }

  const nodeName = normalizeNodeName(raw.node_name || os.hostname()) || 'local';
  const enabled = Boolean(raw.enabled);
  const listenHost = String(raw.listen_host || '').trim();
  const parsedPort = Number.parseInt(String(raw.listen_port ?? DEFAULT_PEER_PORT), 10);
  const listenPort =
    Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
      ? parsedPort
      : DEFAULT_PEER_PORT;
  const token = String(raw.token || '').trim();
  const allowPublicBind = Boolean(raw.allow_public_bind);
  const allowRemoteWrite = raw.allow_remote_write !== false;
  const allowedPeers = Array.isArray(raw.allowed_peers)
    ? raw.allowed_peers.map(normalizeNodeName).filter(Boolean)
    : [];

  const peers = {};
  if (raw.peers && typeof raw.peers === 'object') {
    for (const [k, v] of Object.entries(raw.peers)) {
      const pname = normalizeNodeName(k);
      if (!pname || !v || typeof v !== 'object') continue;
      const url = String(v.url || '').trim().replace(/\/+$/, '');
      const ptoken = String(v.token || '').trim();
      if (!url || !ptoken) continue;
      peers[pname] = {
        name: pname,
        transport: 'direct',
        url,
        token: ptoken,
        description: String(v.description || '').trim(),
        timeout_ms: Number.parseInt(String(v.timeout_ms ?? 30000), 10) || 30000,
      };
    }
  }

  return {
    configured: true,
    enabled,
    config_path: configPath,
    node_name: nodeName,
    listen_host: listenHost,
    listen_port: listenPort,
    token,
    allow_public_bind: allowPublicBind,
    allow_remote_write: allowRemoteWrite,
    allowed_peers: allowedPeers,
    peers,
  };
}

export function saveNetworkConfig(config, configPath = resolveNetworkConfigPath()) {
  writeJsonAtomicSync(configPath, config);
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // chmod may be a no-op on Windows
  }
}

export function validatePeerBindConfig(netCfg) {
  if (!netCfg.enabled) return { shouldListen: false, reason: 'disabled' };
  if (!netCfg.listen_host) return { shouldListen: false, reason: 'no_listen_host' };
  if (!netCfg.token || netCfg.token.length < 16) {
    return { shouldListen: false, error: 'network.json token must be at least 16 characters' };
  }
  if (!netCfg.allow_public_bind && !isPrivateOrVpnIp(netCfg.listen_host)) {
    return {
      shouldListen: false,
      error:
        `refused_public_bind: listen_host "${netCfg.listen_host}" is not a private/VPN IP. ` +
        `Bind to a LAN/VPN IP (e.g. Radmin VPN 26.x.x.x, Tailscale 100.x.x.x, or 192.168.x.x), ` +
        `or explicitly set "allow_public_bind": true only behind TLS.`,
    };
  }
  return { shouldListen: true };
}

/**
 * Call a remote direct-mode peer over HTTP with Bearer token + AES-256-GCM body encryption.
 */
export async function callRemotePeer(peer, route, body, { callerNode = '', timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const effectiveTimeout = Math.max(timeoutMs, peer.timeout_ms || 30000);
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    const encryptedBody = encryptPayload(body ?? {}, peer.token);
    const res = await fetch(`${peer.url}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${peer.token}`,
        [ENCRYPTED_HEADER]: '1',
        [NODE_HEADER]: callerNode || '',
        [PROTOCOL_HEADER]: PROTOCOL_VERSION,
      },
      body: encryptedBody,
      signal: controller.signal,
    });

    const rawText = await res.text();
    let parsed;
    if (res.headers.get(ENCRYPTED_HEADER) === '1') {
      parsed = decryptPayload(rawText, peer.token);
    } else {
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        parsed = { raw: rawText };
      }
    }

    if (!res.ok) {
      const errMsg = parsed?.error || `Peer HTTP ${res.status}`;
      const err = new Error(`远端节点 "${peer.name}" 返回错误: ${errMsg}`);
      err.statusCode = res.status;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`连接远端节点 "${peer.name}" 超时 (${Math.round(effectiveTimeout / 1000)}s)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeRemotePeer(peer, callerNode = '') {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(`${peer.url}/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        [NODE_HEADER]: callerNode || '',
        [PROTOCOL_HEADER]: PROTOCOL_VERSION,
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let data = {};
    try {
      data = res.headers.get(ENCRYPTED_HEADER) === '1'
        ? decryptPayload(text, peer.token)
        : JSON.parse(text || '{}');
    } catch {
      data = {};
    }
    if (!res.ok) {
      return {
        node: peer.name,
        is_self: false,
        transport: peer.transport,
        url: peer.url,
        online: false,
        latency_ms: Date.now() - t0,
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    return {
      node: peer.name,
      remote_node_name: data.node_name || peer.name,
      is_self: false,
      transport: peer.transport,
      url: peer.url,
      online: true,
      latency_ms: Date.now() - t0,
      platform: data.platform || '',
      allow_remote_write: data.allow_remote_write !== false,
      description: peer.description || '',
    };
  } catch (err) {
    return {
      node: peer.name,
      is_self: false,
      transport: peer.transport,
      url: peer.url,
      online: false,
      latency_ms: Date.now() - t0,
      error: err?.name === 'AbortError' ? 'timeout' : (err?.cause?.code || err?.message || 'unreachable'),
    };
  } finally {
    clearTimeout(timer);
  }
}
