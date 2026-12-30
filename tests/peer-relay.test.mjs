import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDispatcherApp } from '../plugin/scripts/dispatcher.mjs';
import { decodePairingCode, encryptPayload, ENCRYPTED_HEADER, NODE_HEADER } from '../plugin/scripts/network.mjs';
import { writeJsonAtomicSync } from '../plugin/scripts/shared.mjs';

function createMockNodeEnv(rootDir, nodeName, projectDefs) {
  const appDataDir = path.join(rootDir, nodeName, 'app_data');
  const dataDir = path.join(rootDir, nodeName, 'sidecar_data');
  const pluginDataDir = path.join(rootDir, nodeName, 'plugin_data');
  const projectsDir = path.join(rootDir, nodeName, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  for (const p of projectDefs) {
    writeJsonAtomicSync(path.join(projectsDir, `${p.id}.json`), p);
  }

  const conversations = new Map();
  const sentCalls = [];
  let seq = 0;

  function appendTranscript(cid, entry) {
    const logDir = path.join(appDataDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'transcript.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
  }

  function addConv({ id, projectId = 'outside-of-project', title = '', model = 'gemini-helium-high', reply = 'ready' }) {
    const cid = id || `${nodeName}-conv-${++seq}`;
    const conv = {
      id: cid,
      metadata: { projectId, createTime: new Date().toISOString(), tags: [] },
      annotations: { title, archived: false, pinned: false, tags: [] },
      state: { summary: title, runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() },
    };
    conversations.set(cid, conv);
    appendTranscript(cid, { step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>\ninit\n</USER_REQUEST>` });
    appendTranscript(cid, { step_index: 1, type: 'PLANNER_RESPONSE', model, content: reply });
    return conv;
  }

  async function convRpc(method, payload) {
    if (method === 'ListConversations') {
      let list = Array.from(conversations.values());
      if (payload.projectId) {
        list = list.filter((c) => c.metadata.projectId === payload.projectId);
      }
      return { conversations: list, nextPageToken: '' };
    }
    if (method === 'GetConversation') {
      const c = conversations.get(payload.conversationId);
      if (!c) throw new Error('conversation not found');
      return c;
    }
    if (method === 'CreateConversation') {
      const cid = `${nodeName}-conv-${++seq}`;
      const promptText = payload?.prompt?.[0]?.text || '';
      const conv = {
        id: cid,
        metadata: { projectId: payload.projectId || 'outside-of-project', createTime: new Date().toISOString(), tags: payload.tags || [] },
        annotations: { title: payload.title || '', archived: false, pinned: false, tags: [] },
        state: { summary: payload.title || '', runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() },
      };
      conversations.set(cid, conv);
      if (promptText) {
        appendTranscript(cid, { step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>` });
        appendTranscript(cid, { step_index: 1, type: 'PLANNER_RESPONSE', model: payload.model, content: `reply-from-${nodeName}` });
      }
      return { conversation: conv };
    }
    throw new Error(`Unsupported mock RPC: ${method}`);
  }

  async function runAgentApi(args) {
    if (args[0] === 'get-conversation-metadata') {
      return { ok: true, stdout: JSON.stringify({ response: { conversationMetadata: { metadata: { workspaceUris: [] } } } }), stderr: '' };
    }
    if (args[0] === 'send-message') {
      const targetId = args[args.length - 2];
      const content = args[args.length - 1];
      const modelFlag = args.find((a) => a.startsWith('--model='));
      const model = modelFlag ? modelFlag.slice('--model='.length) : 'gemini-helium-high';
      sentCalls.push({ args, targetId, content, model });
      appendTranscript(targetId, { step_index: 10 + sentCalls.length * 2, type: 'USER_INPUT', content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>` });
      appendTranscript(targetId, { step_index: 11 + sentCalls.length * 2, type: 'PLANNER_RESPONSE', model, content: `echo-from-${nodeName}` });
      return { ok: true, stdout: JSON.stringify({ response: { sendMessage: { recipientId: targetId } } }), stderr: '' };
    }
    return { ok: false, error: 'unknown command' };
  }

  return { appDataDir, dataDir, pluginDataDir, projectsDir, conversations, sentCalls, addConv, convRpc, runAgentApi };
}

async function localPost(app, route, body = {}) {
  const res = await fetch(`${app.bridgeUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.bridgeToken}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('two peered nodes exchange encrypted cross-machine calls, callbacks, and enforce permissions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-relay-e2e-'));
  const tokenA = 'a1'.repeat(32);
  const tokenB = 'b2'.repeat(32);

  const envA = createMockNodeEnv(tmp, 'laptop', [
    { id: 'proj-front', name: 'Frontend-App', projectResources: { resources: [{ folderUri: 'file:///C:/work/frontend' }] } },
  ]);
  const envB = createMockNodeEnv(tmp, 'desktop', [
    { id: 'proj-ml', name: 'ML-Trainer', projectResources: { resources: [{ folderUri: 'file:///D:/work/ml-trainer' }] } },
  ]);

  const convA = envA.addConv({ id: 'conv-a-1', projectId: 'proj-front', title: 'UI Dashboard' });
  const convB = envB.addConv({ id: 'conv-b-1', projectId: 'proj-ml', title: 'GPU Benchmark' });

  const netPathA = path.join(envA.pluginDataDir, 'network.json');
  const netPathB = path.join(envB.pluginDataDir, 'network.json');

  // Boot node B first on ephemeral loopback port
  writeJsonAtomicSync(netPathB, {
    enabled: true,
    node_name: 'desktop',
    listen_host: '127.0.0.1',
    listen_port: 0,
    token: tokenB,
    allow_remote_write: true,
    allowed_peers: ['laptop'],
    peers: {},
  });

  const appB = await createDispatcherApp({
    ...envB,
    networkConfigPath: netPathB,
    writeBridgeFiles: false,
    silent: true,
  });

  // Boot node A pointing to node B
  writeJsonAtomicSync(netPathA, {
    enabled: true,
    node_name: 'laptop',
    listen_host: '127.0.0.1',
    listen_port: 0,
    token: tokenA,
    allow_remote_write: true,
    allowed_peers: ['desktop'],
    peers: {
      desktop: { url: appB.peerUrl, token: tokenB, description: 'GPU workstation' },
    },
  });

  const appA = await createDispatcherApp({
    ...envA,
    networkConfigPath: netPathA,
    writeBridgeFiles: false,
    silent: true,
  });

  // Register node A back on node B for bidirectional callbacks
  writeJsonAtomicSync(netPathB, {
    enabled: true,
    node_name: 'desktop',
    listen_host: '127.0.0.1',
    listen_port: appB.peerPort,
    token: tokenB,
    allow_remote_write: true,
    allowed_peers: ['laptop'],
    peers: {
      laptop: { url: appA.peerUrl, token: tokenA },
    },
  });

  try {
    // 1. list_nodes probes desktop ONLINE
    const nodes = await localPost(appA, '/api/nodes/list');
    assert.equal(nodes.status, 200);
    assert.equal(nodes.data.count, 2);
    const desktopNode = nodes.data.nodes.find((n) => n.node === 'desktop');
    assert.equal(desktopNode.online, true);

    // 2. Remote list_projects on desktop
    const projs = await localPost(appA, '/api/projects/list', { node: 'desktop' });
    assert.equal(projs.status, 200);
    assert.ok(projs.data.projects.some((p) => p.project_name === 'ML-Trainer'));

    // 3. Remote create_conversation by project_name with default gemini-helium-high & auto-title
    const created = await localPost(appA, '/api/conversations/create', {
      node: 'desktop',
      project_name: 'ML-Trainer',
      from_conversation_id: convA.id,
      prompt: 'Run benchmark suite on GPU\nReport FPS.',
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.model_resolved, 'gemini-helium-high');
    assert.equal(created.data.conversation.title, 'Run benchmark suite on GPU');
    assert.equal(created.data.conversation.project_name, 'ML-Trainer');

    // 4. Cross-machine send_message with request_reply=true using <node>:<uuid> shorthand
    const sent = await localPost(appA, '/api/messages/send', {
      from_conversation_id: convA.id,
      target_conversation_id: `desktop:${convB.id}`,
      request_reply: true,
      message: 'Please run check and reply back.',
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.status, 'sent');
    assert.equal(sent.data.delivery_mode_used, 'as_user');
    assert.equal(envB.sentCalls.length, 1);
    assert.ok(
      envB.sentCalls[0].content.startsWith(
        `[跨对话 AI 消息 | 来源: laptop / Frontend-App / UI Dashboard | Reply-To: laptop:${convA.id}]\n\nPlease run check and reply back.`,
      ),
    );

    // 5. Remote read_conversation from laptop -> desktop
    const read = await localPost(appA, '/api/conversations/read', {
      node: 'desktop',
      conversation_id: convB.id,
      last_turns: 4,
    });
    assert.equal(read.status, 200);
    assert.equal(read.data.latest_reply, 'echo-from-desktop');

    // 6. Desktop replies back to laptop using Reply-To target "laptop:conv-a-1" (verifies hop=2)
    const replyBack = await localPost(appB, '/api/messages/send', {
      from_conversation_id: convB.id,
      target_conversation_id: `laptop:${convA.id}`,
      message: 'Benchmark passed at 120 FPS.',
    });
    assert.equal(replyBack.status, 200);
    assert.equal(replyBack.data.status, 'sent');
    assert.equal(replyBack.data.hop, 2);
    assert.equal(envA.sentCalls.length, 1);
    assert.ok(envA.sentCalls[0].content.includes('[跨对话 AI 消息 | 来源: desktop / ML-Trainer / GPU Benchmark]'));

    // 7. Enforce allow_remote_write=false (read-only peer blocks remote send_message with 403)
    writeJsonAtomicSync(netPathB, {
      enabled: true,
      node_name: 'desktop',
      listen_host: '127.0.0.1',
      listen_port: appB.peerPort,
      token: tokenB,
      allow_remote_write: false,
      allowed_peers: ['laptop'],
      peers: { laptop: { url: appA.peerUrl, token: tokenA } },
    });
    const blockedWrite = await localPost(appA, '/api/messages/send', {
      node: 'desktop',
      from_conversation_id: convA.id,
      target_conversation_id: convB.id,
      message: 'Should be rejected in readonly mode',
    });
    assert.equal(blockedWrite.status, 403);
    assert.match(blockedWrite.data.error, /remote_write_disabled/);

    // Read-only peer still allows list_projects!
    const stillReadable = await localPost(appA, '/api/projects/list', { node: 'desktop' });
    assert.equal(stillReadable.status, 200);

    // 8. Unauthorized direct request to peer listener is rejected with 401
    const unauth = await fetch(`${appB.peerUrl}/health`);
    assert.equal(unauth.status, 401);
  } finally {
    await appA.close();
    await appB.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('manage_network supports live hot-start, 1-paste bidirectional auto-pairing, replay protection, and remote blocking', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-relay-autopair-'));
  const envA = createMockNodeEnv(tmp, 'workstation', [
    { id: 'proj-gpu', name: 'GPU-Lab', projectResources: { resources: [{ folderUri: 'file:///D:/work/gpu-lab' }] } },
  ]);
  const envB = createMockNodeEnv(tmp, 'notebook', [
    { id: 'proj-web', name: 'Web-Client', projectResources: { resources: [{ folderUri: 'file:///C:/work/web-client' }] } },
  ]);

  const netPathA = path.join(envA.pluginDataDir, 'network.json');
  const netPathB = path.join(envB.pluginDataDir, 'network.json');

  // Start BOTH nodes with ZERO network.json (pure local-only mode)
  const appA = await createDispatcherApp({
    ...envA,
    networkConfigPath: netPathA,
    writeBridgeFiles: false,
    silent: true,
  });
  const appB = await createDispatcherApp({
    ...envB,
    networkConfigPath: netPathB,
    writeBridgeFiles: false,
    silent: true,
  });

  try {
    assert.equal(appA.peerUrl, '');
    assert.equal(appB.peerUrl, '');

    // 1. inspect reports unconfigured local-only state + OS guide
    const inspected = await localPost(appA, '/api/network/manage', { action: 'inspect' });
    assert.equal(inspected.status, 200);
    assert.equal(inspected.data.network_config.peer_listening, false);
    assert.equal(inspected.data.network_config.vpn_room_saved, false);
    assert.ok(inspected.data.environment.recommended_vpn_guide.primary.name);

    // 1b. vpn_room auto-generates & persists locally, recalls identically, and survives init/disable
    const room1 = await localPost(appA, '/api/network/manage', { action: 'vpn_room' });
    assert.equal(room1.status, 200);
    assert.equal(room1.data.created, true);
    assert.match(room1.data.vpn_room.room_name, /^ag-relay-/);
    assert.equal(room1.data.vpn_room.room_password.length, 14);

    const room2 = await localPost(appA, '/api/network/manage', { action: 'vpn_room' });
    assert.equal(room2.status, 200);
    assert.equal(room2.data.created, false);
    assert.deepEqual(room2.data.vpn_room.room_name, room1.data.vpn_room.room_name);
    assert.deepEqual(room2.data.vpn_room.room_password, room1.data.vpn_room.room_password);

    const inspectedWithRoom = await localPost(appA, '/api/network/manage', { action: 'inspect' });
    assert.equal(inspectedWithRoom.data.network_config.vpn_room_saved, true);
    assert.equal(inspectedWithRoom.data.network_config.vpn_room_name, room1.data.vpn_room.room_name);
    assert.equal(JSON.stringify(inspectedWithRoom.data).includes(room1.data.vpn_room.room_password), false);

    // 2. init on Node A hot-starts peer listener live & issues a 1-paste pairing code
    const initA = await localPost(appA, '/api/network/manage', {
      action: 'init',
      node_name: 'workstation',
      listen_host: '127.0.0.1',
      listen_port: 0,
    });
    assert.equal(initA.status, 200);
    assert.equal(initA.data.ok, true);
    assert.equal(initA.data.hot_reloaded, true);
    assert.ok(appA.peerUrl.startsWith('http://127.0.0.1:'));
    assert.ok(initA.data.pairing_code.startsWith('conv-relay-pair:v1:'));

    const decodedA = decodePairingCode(initA.data.pairing_code);
    assert.ok(decodedA.pair_secret.length >= 16);

    // 3. pair on Node B with that single pairing code auto-starts B AND auto-registers B back on A!
    const pairB = await localPost(appB, '/api/network/manage', {
      action: 'pair',
      pairing_code: initA.data.pairing_code,
      node_name: 'notebook',
      listen_host: '127.0.0.1',
      listen_port: 0,
    });
    assert.equal(pairB.status, 200);
    assert.equal(pairB.data.ok, true);
    assert.equal(pairB.data.auto_initialized_local_listener, true);
    assert.equal(pairB.data.forward_ok, true);
    assert.equal(pairB.data.reverse_registered, true);
    assert.equal(pairB.data.reverse_probe.online, true);
    assert.equal(pairB.data.bidirectional_completed, true);
    assert.ok(appB.peerUrl.startsWith('http://127.0.0.1:'));

    // 4. Both sides immediately see each other ONLINE and can query remote projects!
    const nodesA = await localPost(appA, '/api/nodes/list');
    assert.equal(nodesA.data.nodes.find((n) => n.node === 'notebook')?.online, true);
    const nodesB = await localPost(appB, '/api/nodes/list');
    assert.equal(nodesB.data.nodes.find((n) => n.node === 'workstation')?.online, true);

    const remoteFromA = await localPost(appA, '/api/projects/list', { node: 'notebook' });
    assert.equal(remoteFromA.status, 200);
    assert.ok(remoteFromA.data.projects.some((p) => p.project_name === 'Web-Client'));

    const remoteFromB = await localPost(appB, '/api/projects/list', { node: 'workstation' });
    assert.equal(remoteFromB.status, 200);
    assert.ok(remoteFromB.data.projects.some((p) => p.project_name === 'GPU-Lab'));

    // 5. Replaying the consumed one-time pair_secret is strictly rejected (403)
    const replayRes = await fetch(`${appA.peerUrl}/api/network/complete-pair`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${decodedA.token}`,
        [ENCRYPTED_HEADER]: '1',
        [NODE_HEADER]: 'intruder',
      },
      body: encryptPayload(
        {
          pair_secret: decodedA.pair_secret,
          peer_name: 'intruder',
          peer_url: 'http://127.0.0.1:19999',
          peer_token: 'z'.repeat(32),
        },
        decodedA.token,
      ),
    });
    assert.equal(replayRes.status, 403);

    // 6. Calling /api/network/manage remotely over peer socket is strictly blocked (403)
    const remoteManageRes = await fetch(`${appA.peerUrl}/api/network/manage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${decodedA.token}`,
        [ENCRYPTED_HEADER]: '1',
        [NODE_HEADER]: 'notebook',
      },
      body: encryptPayload({ action: 'disable' }, decodedA.token),
    });
    assert.equal(remoteManageRes.status, 403);

    // 7. Local disable hot-stops peer listener live while preserving peers and saved vpn_room
    const disabled = await localPost(appA, '/api/network/manage', { action: 'disable' });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.data.peer_listening, false);
    assert.deepEqual(disabled.data.preserved_peers, ['notebook']);
    assert.equal(appA.peerUrl, '');

    const roomAfterDisable = await localPost(appA, '/api/network/manage', { action: 'vpn_room' });
    assert.equal(roomAfterDisable.data.created, false);
    assert.equal(roomAfterDisable.data.vpn_room.room_name, room1.data.vpn_room.room_name);
    assert.equal(roomAfterDisable.data.vpn_room.room_password, room1.data.vpn_room.room_password);
  } finally {
    await appA.close();
    await appB.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
