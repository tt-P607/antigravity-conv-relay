import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafeSync, resolvePluginDataDir, writeJsonAtomicSync } from './shared.mjs';

export const NETWORK_CONFIG_FILENAME = 'network.json';
export const DEFAULT_PEER_PORT = 19420;
export const PAIRING_CODE_PREFIX = 'conv-relay-pair:v1:';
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

export function isLocalVirtualAdapter(ifaceName, ip) {
  const name = String(ifaceName || '').toLowerCase();
  const addr = String(ip || '').trim();
  if (addr.startsWith('26.') || name.includes('radmin')) return false;
  if (addr.startsWith('100.') || name.includes('tailscale')) return false;
  if (name.includes('zerotier') || name.includes('wireguard') || /\bwg\d*\b/.test(name)) return false;

  if (addr.startsWith('198.18.') || addr.startsWith('198.19.')) return true;
  return (
    name.includes('vethernet') ||
    name.includes('wsl') ||
    name.includes('hyper-v') ||
    name.includes('docker') ||
    name.startsWith('br-') ||
    name.startsWith('veth') ||
    name.includes('vmware') ||
    name.includes('vmnet') ||
    name.includes('virtualbox') ||
    name.includes('vbox') ||
    name.includes('clash') ||
    name.includes('mihomo') ||
    name.includes('sing-box') ||
    name.includes('singbox') ||
    name.includes('flclash') ||
    name.includes('loopback') ||
    name.includes('npcap')
  );
}

export function classifyNetworkAddress(ifaceName, ip) {
  const name = String(ifaceName || '').toLowerCase();
  const addr = String(ip || '').trim();
  if (addr.startsWith('26.') || name.includes('radmin')) return 'Radmin VPN';
  if ((addr.startsWith('100.') && isPrivateOrVpnIp(addr)) || name.includes('tailscale')) return 'Tailscale / CGNAT';
  if (name.includes('zerotier')) return 'ZeroTier';
  if (name.includes('wireguard') || /\bwg\d*\b/.test(name)) return 'WireGuard';
  if (isLocalVirtualAdapter(ifaceName, addr)) return 'Virtual/Proxy';
  if (addr.startsWith('192.168.') || addr.startsWith('10.') || addr.startsWith('172.')) return 'LAN';
  return 'Other';
}

export function listLocalNetworkCandidates({ includeVirtual = false } = {}) {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      if (!isPrivateOrVpnIp(addr.address)) continue;
      const kind = classifyNetworkAddress(name, addr.address);
      if (!includeVirtual && kind === 'Virtual/Proxy') continue;
      list.push({
        interface: name,
        ip: addr.address,
        kind,
      });
    }
  }
  const priority = {
    'Radmin VPN': 0,
    'Tailscale / CGNAT': 1,
    ZeroTier: 2,
    WireGuard: 3,
    LAN: 4,
    Other: 5,
    'Virtual/Proxy': 9,
  };
  list.sort((a, b) => (priority[a.kind] ?? 8) - (priority[b.kind] ?? 8));
  return list;
}

export function listIgnoredVirtualInterfaces() {
  return listLocalNetworkCandidates({ includeVirtual: true }).filter((c) => c.kind === 'Virtual/Proxy');
}

export function selectBestLocalCandidate(candidates, peerUrl = '') {
  const list = Array.isArray(candidates) ? candidates : [];
  let peerHost = '';
  if (peerUrl) {
    try {
      peerHost = new URL(peerUrl).hostname.toLowerCase();
    } catch {
      peerHost = '';
    }
  }

  if (peerHost === '127.0.0.1' || peerHost === 'localhost') {
    return { interface: 'loopback', ip: '127.0.0.1', kind: 'Loopback' };
  }

  if (peerHost) {
    const peerKind = classifyNetworkAddress('', peerHost);
    const sameKind = list.filter((c) => c.kind === peerKind);
    if (sameKind.length > 0) {
      if (peerKind === 'LAN') {
        const prefix24 = peerHost.split('.').slice(0, 3).join('.') + '.';
        const sameSubnet = sameKind.find((c) => c.ip.startsWith(prefix24));
        if (sameSubnet) return sameSubnet;
      }
      return sameKind[0];
    }
  }

  return list[0] || null;
}

export function encodePairingCode({ node_name, url, token, pair_secret = '' }) {
  const payload = {
    v: 1,
    n: normalizeNodeName(node_name),
    u: String(url || '').trim().replace(/\/+$/, ''),
    t: String(token || '').trim(),
  };
  if (pair_secret) {
    payload.p = String(pair_secret).trim();
  }
  if (!payload.n || !payload.u || payload.t.length < 16) {
    throw new Error('invalid_pairing_payload: node_name, url, and token (>=16 chars) are required');
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${PAIRING_CODE_PREFIX}${encoded}`;
}

export function decodePairingCode(rawInput) {
  const cleaned = String(rawInput || '')
    .trim()
    .replace(/^[`"'<\s]+|[`"'>\s]+$/g, '');
  if (!cleaned.startsWith(PAIRING_CODE_PREFIX)) {
    throw new Error(`invalid_pairing_code: 配对码必须以 "${PAIRING_CODE_PREFIX}" 开头`);
  }
  const b64 = cleaned.slice(PAIRING_CODE_PREFIX.length).trim();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('invalid_pairing_code: 配对码内容损坏或复制不完整');
  }
  if (!parsed || parsed.v !== 1) {
    throw new Error('unsupported_pairing_code_version: 不支持的配对码格式');
  }
  const nodeName = normalizeNodeName(parsed.n);
  const url = String(parsed.u || '').trim().replace(/\/+$/, '');
  const token = String(parsed.t || '').trim();
  const pairSecret = String(parsed.p || '').trim();

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('invalid_pairing_code: 配对码中的节点 URL 格式无效');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('invalid_pairing_code: 节点 URL 必须为 http:// 或 https://');
  }
  if (!nodeName || token.length < 16) {
    throw new Error('invalid_pairing_code: 配对码缺少有效的节点名或密钥');
  }
  return {
    node_name: nodeName,
    url,
    host: parsedUrl.hostname,
    token,
    pair_secret: pairSecret,
  };
}

export function getFirewallCommand(port = DEFAULT_PEER_PORT, platform = process.platform) {
  const p = Number.parseInt(String(port || DEFAULT_PEER_PORT), 10) || DEFAULT_PEER_PORT;
  if (platform === 'win32') {
    return {
      platform: 'win32',
      requires_elevation: true,
      command: `New-NetFirewallRule -DisplayName "Antigravity Conv-Relay Peer" -Direction Inbound -Protocol TCP -LocalPort ${p} -Action Allow`,
      elevated_launcher: `Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -Command New-NetFirewallRule -DisplayName ''Antigravity Conv-Relay Peer'' -Direction Inbound -Protocol TCP -LocalPort ${p} -Action Allow'`,
      note: '在 Windows 上仅当对端探测超时时执行一次，需在系统 UAC 弹窗点击“是”。',
    };
  }
  if (platform === 'linux') {
    return {
      platform: 'linux',
      requires_elevation: true,
      command: `sudo ufw allow ${p}/tcp`,
      firewalld_command: `sudo firewall-cmd --add-port=${p}/tcp --permanent && sudo firewall-cmd --reload`,
      note: '仅当本机启用了 ufw 或 firewalld 且对端探测超时时执行。',
    };
  }
  return {
    platform,
    requires_elevation: false,
    command: '',
    note: 'macOS 防火墙会在首次收到入站连接时自动弹窗，点击“允许”即可。',
  };
}

export function detectVpnClients(candidates = listLocalNetworkCandidates(), platform = process.platform) {
  const radminCand = candidates.find((c) => c.kind === 'Radmin VPN') || null;
  const tailscaleCand = candidates.find((c) => c.kind === 'Tailscale / CGNAT') || null;
  const zerotierCand = candidates.find((c) => c.kind === 'ZeroTier') || null;

  const existsAny = (paths) => paths.some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  let radminInstalled = Boolean(radminCand);
  let tailscaleInstalled = Boolean(tailscaleCand);

  if (platform === 'win32') {
    radminInstalled = radminInstalled || existsAny([
      'C:\\Program Files (x86)\\Radmin VPN\\RvControlSvc.exe',
      'C:\\Program Files (x86)\\Radmin VPN\\RvRvpnGui.exe',
      'C:\\Program Files\\Radmin VPN\\RvControlSvc.exe',
      'C:\\Program Files\\Radmin VPN\\RvRvpnGui.exe',
    ]);
    tailscaleInstalled = tailscaleInstalled || existsAny([
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files\\Tailscale IPN\\tailscale.exe',
    ]);
  } else if (platform === 'linux') {
    tailscaleInstalled = tailscaleInstalled || existsAny([
      '/usr/bin/tailscale',
      '/usr/local/bin/tailscale',
      '/snap/bin/tailscale',
    ]);
  } else if (platform === 'darwin') {
    tailscaleInstalled = tailscaleInstalled || existsAny([
      '/Applications/Tailscale.app',
      '/usr/local/bin/tailscale',
      '/opt/homebrew/bin/tailscale',
    ]);
  }

  return {
    radmin_vpn: {
      supported_on_os: platform === 'win32',
      installed: radminInstalled,
      connected: Boolean(radminCand),
      ip: radminCand?.ip || '',
    },
    tailscale: {
      supported_on_os: true,
      installed: tailscaleInstalled,
      connected: Boolean(tailscaleCand),
      ip: tailscaleCand?.ip || '',
    },
    zerotier: {
      supported_on_os: true,
      connected: Boolean(zerotierCand),
      ip: zerotierCand?.ip || '',
    },
  };
}

export function getRecommendedVpnGuide(platform = process.platform) {
  if (platform === 'win32') {
    return {
      platform: 'win32',
      primary: {
        name: 'Radmin VPN',
        best_for: 'Windows ↔ Windows（完全免费、免注册账号、系统服务开机自启自动重连）',
        official_url: 'https://www.radmin-vpn.com/',
        install_command: 'winget install --id Famatech.RadminVPN --exact --accept-package-agreements --accept-source-agreements',
        autostart: '通过 Windows 系统服务 RvControlSvc 开机自启并在后台自动重连已加入的私人网络，无需手动启动窗口。',
        naming_and_password_standard: '私人网络名在 Radmin 全局唯一，建议使用“固定前缀 + 随机后缀”（如 ag-relay-k7m9x2），密码使用 12 位以上大小写字母与数字组合；两台电脑必须加入同一个私人网络房间。',
        human_steps: [
          '打开 Radmin VPN，点击顶部“网络”',
          '在其中一台电脑点击“创建网络”，按规范设置带随机后缀的网络名称（如 ag-relay-k7m9x2）和 12 位以上强密码',
          '在另一台 Windows 电脑点击“网络 → 加入网络”，输入完全相同的网络名称和密码（即使之前加过其他房间，也必须让两台电脑处于同一个房间）',
          '在列表里看到另一台电脑亮起绿色在线状态和 26.x.x.x IP 后即完成；若远端电脑无法操作桌面界面，请改用 Tailscale',
        ],
      },
      cross_os_alternative: {
        name: 'Tailscale',
        best_for: 'Windows ↔ Linux / macOS 跨系统互联，或远端电脑无桌面可点时（个人免费、系统服务开机自启）',
        official_url: 'https://tailscale.com/download/windows',
        install_command: 'winget install --id Tailscale.Tailscale --exact --accept-package-agreements --accept-source-agreements',
        autostart: '作为系统服务开机自启并后台自动重连。',
        human_steps: [
          '安装完成后打开浏览器登录链接（或点击托盘区 Tailscale 图标），使用同一账号登录（Google / GitHub / Microsoft）',
          '另一台电脑登录同一个账号即可自动分配 100.x.x.x 内网 IP',
        ],
      },
      same_lan_note: '如果两台电脑连在同一个 Wi-Fi / 路由器下，无需安装任何 VPN，直接使用 192.168.x.x 局域网 IP 即可。',
    };
  }

  if (platform === 'linux') {
    return {
      platform: 'linux',
      primary: {
        name: 'Tailscale',
        best_for: 'Linux 首选（Radmin VPN 仅支持 Windows；Tailscale 个人免费、官方一键脚本、支持 Win/macOS/Linux 互通）',
        official_url: 'https://tailscale.com/download/linux',
        install_command: 'curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up',
        human_steps: [
          '运行上述命令后，打开终端输出的登录链接并登录账号（Google / GitHub / Microsoft）',
          '另一台电脑安装 Tailscale 并登录同一账号，即自动分配 100.x.x.x 内网 IP',
        ],
      },
      same_lan_note: '如果两台电脑在同一局域网下，无需安装 VPN，直接使用局域网 IP 即可。',
    };
  }

  return {
    platform,
    primary: {
      name: 'Tailscale',
      best_for: 'macOS 首选（个人免费，与 Windows / Linux 无缝互通）',
      official_url: 'https://tailscale.com/download/macos',
      install_command: 'brew install --cask tailscale',
      app_store_url: 'https://apps.apple.com/us/app/tailscale/id1475387142',
      human_steps: [
        '打开 Tailscale，在顶部菜单栏点击图标登录账号',
        '另一台电脑登录同一账号，即自动分配 100.x.x.x 内网 IP',
      ],
    },
    same_lan_note: '如果两台电脑在同一局域网下，无需安装 VPN，直接使用局域网 IP 即可。',
  };
}

export function inspectLocalEnvironment(platform = process.platform) {
  const candidates = listLocalNetworkCandidates();
  const ignoredVirtual = listIgnoredVirtualInterfaces();
  const vpnClients = detectVpnClients(candidates, platform);
  const defaultNodeName = normalizeNodeName(os.hostname()) || 'node-1';
  const bestCandidate = candidates[0] || null;
  const hasVpn = Boolean(vpnClients.radmin_vpn.connected || vpnClients.tailscale.connected || vpnClients.zerotier.connected);

  return {
    platform,
    hostname: os.hostname(),
    default_node_name: defaultNodeName,
    has_vpn_connected: hasVpn,
    best_candidate: bestCandidate,
    candidates,
    ignored_virtual_interfaces: ignoredVirtual,
    vpn_clients: vpnClients,
    firewall: getFirewallCommand(DEFAULT_PEER_PORT, platform),
    recommended_vpn_guide: getRecommendedVpnGuide(platform),
  };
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

const ROOM_NAME_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const PASSWORD_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const PASSWORD_DIGITS = '23456789';
const PASSWORD_ALL = PASSWORD_UPPER + PASSWORD_LOWER + PASSWORD_DIGITS;

function randomChars(alphabet, length) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/**
 * Generate a globally unique, easy-to-type Radmin VPN room name and strong password
 * (excludes visually ambiguous chars 0/O/1/l/I).
 */
export function generateVpnRoomCredentials(prefix = 'ag-relay') {
  const safePrefix = normalizeNodeName(prefix) || 'ag-relay';
  const roomName = `${safePrefix}-${randomChars(ROOM_NAME_ALPHABET, 6)}`;

  // Guarantee at least 2 upper, 2 lower, 2 digits in a 14-char shuffled password
  const chars = [
    ...randomChars(PASSWORD_UPPER, 2),
    ...randomChars(PASSWORD_LOWER, 2),
    ...randomChars(PASSWORD_DIGITS, 2),
    ...randomChars(PASSWORD_ALL, 8),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return {
    provider: 'radmin_vpn',
    room_name: roomName,
    room_password: chars.join(''),
  };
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
      vpn_room: null,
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

  let vpnRoom = null;
  if (raw.vpn_room && typeof raw.vpn_room === 'object') {
    const rname = String(raw.vpn_room.room_name || '').trim();
    const rpass = String(raw.vpn_room.room_password || '').trim();
    if (rname && rpass) {
      vpnRoom = {
        provider: String(raw.vpn_room.provider || 'radmin_vpn').trim() || 'radmin_vpn',
        room_name: rname,
        room_password: rpass,
        updated_at: String(raw.vpn_room.updated_at || '').trim(),
      };
    }
  }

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
    vpn_room: vpnRoom,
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

export const DEFAULT_PEER_TIMEOUT_MS = 30000;
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;
export const DEFAULT_PROBE_RETRIES = 1;
export const DEFAULT_READ_RETRIES = 1;
export const DEFAULT_RETRY_DELAY_MS = 600;

export const RETRYABLE_READ_ROUTES = new Set([
  '/api/projects/list',
  '/api/conversations/list',
  '/api/conversations/get',
  '/api/conversations/read',
  '/api/models/list',
  '/api/messages/status',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientNetworkError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  if (typeof err.statusCode === 'number') {
    return err.statusCode === 502 || err.statusCode === 503 || err.statusCode === 504;
  }
  const code = String(err?.cause?.code || err?.code || '').toUpperCase();
  if (
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPIPE',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(code)
  ) {
    return true;
  }
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('fetch failed') || msg.includes('network') || msg.includes('socket');
}

/**
 * Call a remote direct-mode peer over HTTP with Bearer token + AES-256-GCM body encryption.
 * Strictly read-only idempotent routes retry transient network/timeout hiccups once by default;
 * write and stateful routes never blind-retry to avoid duplicate deliveries.
 */
export async function callRemotePeer(
  peer,
  route,
  body,
  {
    callerNode = '',
    timeoutMs = DEFAULT_PEER_TIMEOUT_MS,
    retries,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  } = {},
) {
  const effectiveTimeout = Math.max(timeoutMs, peer.timeout_ms || DEFAULT_PEER_TIMEOUT_MS);
  const maxRetries =
    typeof retries === 'number' && Number.isInteger(retries) && retries >= 0
      ? retries
      : (RETRYABLE_READ_ROUTES.has(route) ? DEFAULT_READ_RETRIES : 0);

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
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
      lastErr = err;
      if (attempt < maxRetries && isTransientNetworkError(err)) {
        const waitMs = Math.max(0, retryDelayMs * (attempt + 1));
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      if (err?.name === 'AbortError') {
        throw new Error(`连接远端节点 "${peer.name}" 超时 (${Math.round(effectiveTimeout / 1000)}s)`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr || new Error(`无法连接远端节点 "${peer.name}"`);
}

/**
 * Probe remote peer health with configurable short backoff retries so initial VPN tunnel
 * handshakes or brief NAT jitter do not produce false offline errors.
 */
export async function probeRemotePeer(
  peer,
  callerNode = '',
  {
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    retries = DEFAULT_PROBE_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  } = {},
) {
  const maxRetries = Number.isInteger(retries) && retries >= 0 ? retries : DEFAULT_PROBE_RETRIES;
  let lastFailure = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        lastFailure = {
          node: peer.name,
          is_self: false,
          transport: peer.transport,
          url: peer.url,
          online: false,
          latency_ms: Date.now() - t0,
          attempts: attempt + 1,
          error: data?.error || `HTTP ${res.status}`,
        };
        if (attempt < maxRetries && (res.status === 502 || res.status === 503 || res.status === 504)) {
          const waitMs = Math.max(0, retryDelayMs * (attempt + 1));
          if (waitMs > 0) await sleep(waitMs);
          continue;
        }
        return lastFailure;
      }
      return {
        node: peer.name,
        remote_node_name: data.node_name || peer.name,
        is_self: false,
        transport: peer.transport,
        url: peer.url,
        online: true,
        latency_ms: Date.now() - t0,
        attempts: attempt + 1,
        platform: data.platform || '',
        allow_remote_write: data.allow_remote_write !== false,
        description: peer.description || '',
      };
    } catch (err) {
      lastFailure = {
        node: peer.name,
        is_self: false,
        transport: peer.transport,
        url: peer.url,
        online: false,
        latency_ms: Date.now() - t0,
        attempts: attempt + 1,
        error: err?.name === 'AbortError' ? 'timeout' : (err?.cause?.code || err?.message || 'unreachable'),
      };
      if (attempt < maxRetries && isTransientNetworkError(err)) {
        const waitMs = Math.max(0, retryDelayMs * (attempt + 1));
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      return lastFailure;
    } finally {
      clearTimeout(timer);
    }
  }

  return lastFailure;
}
