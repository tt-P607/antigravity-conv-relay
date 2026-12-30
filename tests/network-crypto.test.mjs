import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyNetworkAddress,
  decryptPayload,
  encryptPayload,
  isPrivateOrVpnIp,
  normalizeNodeName,
  parseTargetReference,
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

test('classifyNetworkAddress identifies Radmin VPN, Tailscale, ZeroTier, LAN', () => {
  assert.equal(classifyNetworkAddress('Radmin VPN', '26.1.2.3'), 'Radmin VPN');
  assert.equal(classifyNetworkAddress('Tailscale', '100.64.1.2'), 'Tailscale / CGNAT');
  assert.equal(classifyNetworkAddress('ZeroTier One', '10.147.17.5'), 'ZeroTier');
  assert.equal(classifyNetworkAddress('Wi-Fi', '192.168.1.10'), 'LAN');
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
