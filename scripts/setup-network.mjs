#!/usr/bin/env node
import crypto from 'node:crypto';
import os from 'node:os';
import {
  DEFAULT_PEER_PORT,
  decodePairingCode,
  encodePairingCode,
  getFirewallCommand,
  isPrivateOrVpnIp,
  listLocalNetworkCandidates,
  loadNetworkConfig,
  normalizeNodeName,
  probeRemotePeer,
  resolveNetworkConfigPath,
  saveNetworkConfig,
} from '../plugin/scripts/network.mjs';

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
}

function printHelp() {
  console.log(`
Conversation Relay - Multi-Machine Direct Peer Setup (LAN / Radmin VPN / Tailscale / ZeroTier)

Commands:
  init       Initialize this machine's peer listener & generate a pairing code + CLI command
             Options: [--name <node>] [--host <private_or_vpn_ip>] [--port <19420>] [--readonly] [--rotate-token]
                      (--name defaults to normalized OS hostname when omitted)

  add-peer   Register a remote peer machine (via pairing code or manual URL/token)
             Options: --code <conv-relay-pair:v1:...> [--name <override_name>]
                      OR --name <peer_name> --url <http://ip:port> --token <token> [--description "..."]

  remove-peer  Remove a remote peer machine
             Options: --name <peer_name>

  status     Show current network config (tokens redacted) and probe all peers

  disable    Disable remote listener while preserving saved peer entries
`.trim());
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const flags = parseFlags(rest);
  const cfgPath = flags.config || resolveNetworkConfigPath();
  const current = loadNetworkConfig(cfgPath);

  if (cmd === 'init') {
    const candidates = listLocalNetworkCandidates();
    const chosenHost = String(flags.host || current.listen_host || candidates[0]?.ip || '').trim();
    if (!chosenHost) {
      console.error('未检测到可用的局域网或 VPN IPv4 地址，请通过 --host <ip> 手动指定（例如 Radmin VPN 26.x.x.x 或 Tailscale 100.x.x.x）。');
      process.exit(1);
    }
    if (!flags['allow-public-bind'] && !isPrivateOrVpnIp(chosenHost)) {
      console.error(`已拒绝公网地址 "${chosenHost}"：直连模式仅建议绑定局域网或虚拟局域网 IP（Radmin VPN / Tailscale / ZeroTier / LAN）。`);
      process.exit(1);
    }

    const nodeName = normalizeNodeName(flags.name || current.node_name || os.hostname()) || 'node-1';
    const port = Number.parseInt(String(flags.port || current.listen_port || DEFAULT_PEER_PORT), 10) || DEFAULT_PEER_PORT;
    const token =
      flags['rotate-token'] || !current.token
        ? crypto.randomBytes(32).toString('hex')
        : current.token;

    const next = {
      enabled: true,
      node_name: nodeName,
      listen_host: chosenHost,
      listen_port: port,
      token,
      allow_remote_write: flags.readonly ? false : (current.allow_remote_write !== false),
      allowed_peers: current.allowed_peers || [],
      peers: {},
    };
    for (const [k, v] of Object.entries(current.peers || {})) {
      next.peers[k] = { url: v.url, token: v.token, ...(v.description ? { description: v.description } : {}) };
    }

    saveNetworkConfig(next, cfgPath);

    const pairingCode = encodePairingCode({
      node_name: nodeName,
      url: `http://${chosenHost}:${port}`,
      token,
    });
    const fw = getFirewallCommand(port, process.platform);

    console.log('Detected local private/VPN interfaces:');
    for (const c of candidates) {
      const mark = c.ip === chosenHost ? ' * (selected)' : '';
      console.log(`  - [${c.kind}] ${c.interface}: ${c.ip}${mark}`);
    }
    console.log(`\nSaved network config to: ${cfgPath}`);
    console.log(`Node: ${nodeName} | Listen: http://${chosenHost}:${port} | Remote write: ${next.allow_remote_write}`);
    if (fw.command) {
      console.log(`\n[Step 1] If firewall blocks inbound traffic, run once:\n  ${fw.command}`);
    }
    console.log('\n[Step 2] Copy this pairing code (contains secret token — share only with your own machine):');
    console.log(`  ${pairingCode}`);
    console.log('\nPaste it directly into Antigravity chat on your OTHER computer ("帮我配对 <pairing_code>"), or run:');
    console.log(`  node scripts/setup-network.mjs add-peer --code "${pairingCode}"`);
    console.log('\nNote: When configuring directly via Antigravity AI (manage_network), changes hot-reload immediately without restarting the plugin.');
    return;
  }

  if (cmd === 'add-peer') {
    let peerName = normalizeNodeName(flags.name);
    let url = String(flags.url || '').trim().replace(/\/+$/, '');
    let token = String(flags.token || '').trim();
    if (flags.code) {
      const decoded = decodePairingCode(flags.code);
      peerName = peerName || decoded.node_name;
      url = url || decoded.url;
      token = token || decoded.token;
    }
    if (!peerName || !url || !token) {
      console.error('Usage: node scripts/setup-network.mjs add-peer --code <pairing_code> OR --name <peer_name> --url http://<ip>:<port> --token <token>');
      process.exit(1);
    }
    const next = {
      enabled: current.enabled,
      node_name: current.node_name || normalizeNodeName(os.hostname()) || 'local',
      listen_host: current.listen_host || '',
      listen_port: current.listen_port || DEFAULT_PEER_PORT,
      token: current.token || '',
      allow_remote_write: current.allow_remote_write !== false,
      allowed_peers: current.allowed_peers || [],
      peers: {},
    };
    for (const [k, v] of Object.entries(current.peers || {})) {
      next.peers[k] = { url: v.url, token: v.token, ...(v.description ? { description: v.description } : {}) };
    }
    next.peers[peerName] = {
      url,
      token,
      ...(flags.description ? { description: String(flags.description) } : {}),
    };
    saveNetworkConfig(next, cfgPath);
    console.log(`Added/updated peer "${peerName}" (${url}) in ${cfgPath}`);

    const probe = await probeRemotePeer(
      { name: peerName, transport: 'direct', url, token, description: String(flags.description || '') },
      next.node_name,
    );
    console.log(`Live probe: ${probe.online ? `ONLINE (${probe.latency_ms}ms)` : `OFFLINE (${probe.error})`}`);
    return;
  }

  if (cmd === 'remove-peer') {
    const peerName = normalizeNodeName(flags.name);
    if (!peerName) {
      console.error('Usage: node scripts/setup-network.mjs remove-peer --name <peer_name>');
      process.exit(1);
    }
    const peers = {};
    let removed = false;
    for (const [k, v] of Object.entries(current.peers || {})) {
      if (k === peerName) {
        removed = true;
        continue;
      }
      peers[k] = { url: v.url, token: v.token, ...(v.description ? { description: v.description } : {}) };
    }
    if (!removed) {
      console.error(`Peer "${peerName}" not found.`);
      process.exit(1);
    }
    saveNetworkConfig({ ...current, peers }, cfgPath);
    console.log(`Removed peer "${peerName}" from ${cfgPath}`);
    return;
  }

  if (cmd === 'disable') {
    saveNetworkConfig({ ...current, enabled: false }, cfgPath);
    console.log(`Disabled peer listener in ${cfgPath} (saved peers preserved). Toggle plugin off/on to apply.`);
    return;
  }

  if (cmd === 'status') {
    console.log(`Config file: ${cfgPath} (${current.configured ? 'exists' : 'not created yet'})`);
    console.log(`Node name  : ${current.node_name}`);
    console.log(`Listener   : ${current.enabled ? `ENABLED (http://${current.listen_host}:${current.listen_port})` : 'DISABLED (local-only mode)'}`);
    console.log(`RemoteWrite: ${current.allow_remote_write}`);
    const peerList = Object.values(current.peers || {});
    if (peerList.length === 0) {
      console.log('Peers      : (none)');
      return;
    }
    console.log(`Peers (${peerList.length}):`);
    for (const p of peerList) {
      const res = await probeRemotePeer(p, current.node_name);
      console.log(`  - ${p.name} (${p.url}): ${res.online ? `ONLINE ${res.latency_ms}ms` : `OFFLINE (${res.error})`}`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
