import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  ENCRYPTED_HEADER,
  PAIRING_CODE_PREFIX,
  RETRYABLE_READ_ROUTES,
  callRemotePeer,
  classifyNetworkAddress,
  decodePairingCode,
  decryptPayload,
  encodePairingCode,
  encryptPayload,
  generateVpnRoomCredentials,
  getFirewallCommand,
  getRecommendedVpnGuide,
  isLocalVirtualAdapter,
  isPrivateOrVpnIp,
  normalizeNodeName,
  parseTargetReference,
  probeRemotePeer,
  selectBestLocalCandidate,
  validatePeerBindConfig,
  verifyBearerToken,
} from '../plugin/scripts/network.mjs';

test('isPrivateOrVpnIp allows LAN/VPN ranges and rejects public/wildcard binds', () => {
  assert.equal(isPrivateOrVpnIp('127.0.0.1'), true);
  assert.equal(isPrivateOrVpnIp('26.10.20.30'), true); // Radmin VPN
  assert.equal(isPrivateOrVpnIp('100.88.1.5'), true); // Tailscale CGNAT
  assert.equal(isPrivateOrVpnIp('192.168.1.25'), true);
  assert.equal(isPrivateOrVpnIp('10.0.0.5'), true);
  assert.equal(isPrivateOrVpnIp('172.20.1.2'), true);

  assert.equal(isPrivateOrVpnIp('0.0.0.0'), false);
  assert.equal(isPrivateOrVpnIp('::'), false);
  assert.equal(isPrivateOrVpnIp('8.8.8.8'), false);
  assert.equal(isPrivateOrVpnIp('1.1.1.1'), false);
});

test('classifyNetworkAddress identifies VPNs, LAN, and filters local-only virtual/proxy adapters', () => {
  assert.equal(classifyNetworkAddress('Radmin VPN', '26.1.2.3'), 'Radmin VPN');
  assert.equal(classifyNetworkAddress('Tailscale', '100.64.1.2'), 'Tailscale / CGNAT');
  assert.equal(classifyNetworkAddress('ZeroTier One', '10.147.17.5'), 'ZeroTier');
  assert.equal(classifyNetworkAddress('Wi-Fi', '192.168.1.10'), 'LAN');

  // Local-only virtual / proxy adapters must be classified as Virtual/Proxy
  assert.equal(isLocalVirtualAdapter('vEthernet (WSL)', '172.26.224.1'), true);
  assert.equal(classifyNetworkAddress('vEthernet (WSL)', '172.26.224.1'), 'Virtual/Proxy');
  assert.equal(classifyNetworkAddress('Mihomo', '198.18.0.1'), 'Virtual/Proxy');
  assert.equal(classifyNetworkAddress('docker0', '172.17.0.1'), 'Virtual/Proxy');
});

test('selectBestLocalCandidate matches remote peer network kind and LAN subnet', () => {
  const candidates = [
    { interface: 'Radmin VPN', ip: '26.10.0.2', kind: 'Radmin VPN' },
    { interface: 'Tailscale', ip: '100.80.1.2', kind: 'Tailscale / CGNAT' },
    { interface: 'Ethernet', ip: '192.168.50.12', kind: 'LAN' },
    { interface: 'Wi-Fi', ip: '192.168.1.20', kind: 'LAN' },
  ];

  assert.equal(selectBestLocalCandidate(candidates, 'http://26.10.0.99:19420').ip, '26.10.0.2');
  assert.equal(selectBestLocalCandidate(candidates, 'http://100.99.2.3:19420').ip, '100.80.1.2');
  assert.equal(selectBestLocalCandidate(candidates, 'http://192.168.1.55:19420').ip, '192.168.1.20');
  assert.equal(selectBestLocalCandidate(candidates, 'http://127.0.0.1:19420').ip, '127.0.0.1');
  assert.equal(selectBestLocalCandidate(candidates).ip, '26.10.0.2');
});

test('pairing code encodes, decodes (even with backticks), and rejects invalid payloads', () => {
  const token = 'c3'.repeat(32);
  const code = encodePairingCode({
    node_name: 'My Desktop',
    url: 'http://26.0.0.10:19420/',
    token,
    pair_secret: 'one-time-secret-xyz',
  });
  assert.ok(code.startsWith(PAIRING_CODE_PREFIX));

  const decoded = decodePairingCode(` \`${code}\` \n`);
  assert.equal(decoded.node_name, 'my-desktop');
  assert.equal(decoded.url, 'http://26.0.0.10:19420');
  assert.equal(decoded.host, '26.0.0.10');
  assert.equal(decoded.token, token);
  assert.equal(decoded.pair_secret, 'one-time-secret-xyz');

  assert.throws(() => decodePairingCode('not-a-pairing-code'));
  assert.throws(() => decodePairingCode(`${PAIRING_CODE_PREFIX}!!!bad-base64!!!`));
});

test('generateVpnRoomCredentials creates unambiguous room name and strong 14-char password', () => {
  const cred = generateVpnRoomCredentials();
  assert.equal(cred.provider, 'radmin_vpn');
  assert.match(cred.room_name, /^ag-relay-[a-z2-9]{6}$/);
  assert.equal(cred.room_password.length, 14);
  assert.match(cred.room_password, /[A-Z]/);
  assert.match(cred.room_password, /[a-z]/);
  assert.match(cred.room_password, /[2-9]/);
  const suffix = cred.room_name.slice('ag-relay-'.length);
  assert.equal(/[0O1lI]/.test(suffix), false);
  assert.equal(/[0O1lI]/.test(cred.room_password), false);
});

test('OS-specific VPN and firewall guides cover Windows, Linux, and macOS cleanly', () => {
  const winGuide = getRecommendedVpnGuide('win32');
  assert.equal(winGuide.primary.name, 'Radmin VPN');
  assert.match(winGuide.primary.official_url, /radmin-vpn\.com/);
  assert.match(winGuide.primary.install_command, /Famatech\.RadminVPN/);

  const linuxGuide = getRecommendedVpnGuide('linux');
  assert.equal(linuxGuide.primary.name, 'Tailscale');
  assert.match(linuxGuide.primary.install_command, /tailscale\.com\/install\.sh/);

  const macGuide = getRecommendedVpnGuide('darwin');
  assert.equal(macGuide.primary.name, 'Tailscale');

  assert.match(getFirewallCommand(19420, 'win32').command, /New-NetFirewallRule.*19420/);
  assert.match(getFirewallCommand(19420, 'linux').command, /ufw allow 19420\/tcp/);
});

test('AES-256-GCM payload encryption round-trips and rejects wrong token or tampering', () => {
  const token = 'a'.repeat(64);
  const payload = { msg: '中文测试 "quotes" $VAR', nested: [1, 2, 3] };
  const enc = encryptPayload(payload, token);
  assert.ok(!enc.includes('中文测试'));

  const dec = decryptPayload(enc, token);
  assert.deepEqual(dec, payload);

  assert.throws(() => decryptPayload(enc, 'b'.repeat(64)));

  const tampered = JSON.parse(enc);
  tampered.ct = Buffer.from('tampered-bytes').toString('base64');
  assert.throws(() => decryptPayload(JSON.stringify(tampered), token));
});

test('parseTargetReference splits <node>:<uuid> cleanly', () => {
  assert.deepEqual(parseTargetReference('desktop:1111-2222'), {
    node: 'desktop',
    conversation_id: '1111-2222',
  });
  assert.deepEqual(parseTargetReference('1111-2222', 'Laptop_01'), {
    node: 'laptop_01',
    conversation_id: '1111-2222',
  });
  assert.deepEqual(parseTargetReference('1111-2222'), {
    node: '',
    conversation_id: '1111-2222',
  });
  assert.equal(normalizeNodeName(' My Desktop! '), 'my-desktop');
});

test('validatePeerBindConfig blocks public bind by default and short tokens', () => {
  const badPublic = validatePeerBindConfig({
    enabled: true,
    listen_host: '0.0.0.0',
    token: 'x'.repeat(32),
    allow_public_bind: false,
  });
  assert.equal(badPublic.shouldListen, false);
  assert.match(badPublic.error, /refused_public_bind/);

  const badShort = validatePeerBindConfig({
    enabled: true,
    listen_host: '26.0.0.10',
    token: 'short',
    allow_public_bind: false,
  });
  assert.equal(badShort.shouldListen, false);

  const ok = validatePeerBindConfig({
    enabled: true,
    listen_host: '26.0.0.10',
    token: 'x'.repeat(32),
    allow_public_bind: false,
  });
  assert.equal(ok.shouldListen, true);
  assert.equal(verifyBearerToken('Bearer ' + 'x'.repeat(32), 'x'.repeat(32)), true);
  assert.equal(verifyBearerToken('Bearer wrong', 'x'.repeat(32)), false);
});

test('probeRemotePeer retries transient timeout/503 and fast-fails on 401 auth errors', async () => {
  const token = 'd4'.repeat(32);
  let healthHits = 0;
  let mode = 'timeout-once';

  const srv = http.createServer((req, res) => {
    healthHits++;
    if (mode === 'timeout-once' && healthHits === 1) {
      // Hold open longer than test timeoutMs to simulate initial VPN tunnel stall
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 400);
      return;
    }
    if (mode === 'unauth') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, node_name: 'flaky-peer', platform: 'win32', allow_remote_write: true }));
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const peer = { name: 'flaky-peer', transport: 'direct', url: `http://127.0.0.1:${port}`, token };

  try {
    const recovered = await probeRemotePeer(peer, 'tester', { timeoutMs: 120, retries: 2, retryDelayMs: 20 });
    assert.equal(recovered.online, true);
    assert.equal(recovered.attempts, 2);
    assert.equal(recovered.remote_node_name, 'flaky-peer');

    // Deterministic 401 must NOT retry
    mode = 'unauth';
    healthHits = 0;
    const denied = await probeRemotePeer(peer, 'tester', { timeoutMs: 500, retries: 2, retryDelayMs: 20 });
    assert.equal(denied.online, false);
    assert.equal(denied.attempts, 1);
    assert.equal(healthHits, 1);
  } finally {
    await new Promise((r) => srv.close(() => r()));
  }
});

test('callRemotePeer retries strictly read-only routes on transient failure but never blind-retries write routes', async () => {
  const token = 'e5'.repeat(32);
  let readHits = 0;
  let writeHits = 0;

  assert.equal(RETRYABLE_READ_ROUTES.has('/api/projects/list'), true);
  assert.equal(RETRYABLE_READ_ROUTES.has('/api/messages/send'), false);
  assert.equal(RETRYABLE_READ_ROUTES.has('/api/conversations/create'), false);

  const srv = http.createServer((req, res) => {
    if (req.url === '/api/projects/list') {
      readHits++;
      if (readHits === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient_unavailable' }));
        return;
      }
      const enc = encryptPayload({ projects: [{ project_name: 'Demo' }] }, token);
      res.writeHead(200, { 'Content-Type': 'application/json', [ENCRYPTED_HEADER]: '1' });
      res.end(enc);
      return;
    }
    if (req.url === '/api/messages/send') {
      writeHits++;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'transient_unavailable' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const peer = { name: 'retry-peer', transport: 'direct', url: `http://127.0.0.1:${port}`, token, timeout_ms: 2000 };

  try {
    // Read-only route succeeds automatically on 2nd attempt
    const readRes = await callRemotePeer(peer, '/api/projects/list', {}, { callerNode: 'tester', retryDelayMs: 20 });
    assert.equal(readHits, 2);
    assert.equal(readRes.projects[0].project_name, 'Demo');

    // Write route MUST fail after single attempt without blind retry
    await assert.rejects(
      () => callRemotePeer(peer, '/api/messages/send', { message: 'hi' }, { callerNode: 'tester', retryDelayMs: 20 }),
      /transient_unavailable/,
    );
    assert.equal(writeHits, 1);
  } finally {
    await new Promise((r) => srv.close(() => r()));
  }
});
