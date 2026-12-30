import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  BRIDGE_FILENAME,
  clampInt,
  createRedactor,
  decodeFileUri,
  ensureDirSync,
  formatWorkspaceSummary,
  generateMessageId,
  loadProjectsRegistry,
  readJsonSafeSync,
  resolveAppDataDir,
  resolveDispatcherDataDir,
  resolvePluginDataDir,
  resolveProjectsConfigDir,
  truncateText,
  writeJsonAtomicSync,
} from './shared.mjs';
import {
  DEFAULT_CREATE_MODEL,
  buildModelCatalog,
  discoverLocalTranscriptModels,
  resolveModelInput,
} from './model-registry.mjs';
import {
  DEFAULT_PEER_PORT,
  ENCRYPTED_HEADER,
  NODE_HEADER,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  callRemotePeer,
  decodePairingCode,
  decryptPayload,
  encodePairingCode,
  encryptPayload,
  generateVpnRoomCredentials,
  getFirewallCommand,
  inspectLocalEnvironment,
  isPrivateOrVpnIp,
  listLocalNetworkCandidates,
  loadNetworkConfig,
  normalizeNodeName,
  parseTargetReference,
  probeRemotePeer,
  resolveNetworkConfigPath,
  saveNetworkConfig,
  selectBestLocalCandidate,
  validatePeerBindConfig,
  verifyBearerToken,
} from './network.mjs';

const execFileAsync = promisify(execFile);

const WRITE_ROUTES = new Set(['/api/messages/send', '/api/conversations/create']);
const MAX_BODY_BYTES = 1024 * 1024;
const PAIR_TICKET_TTL_MS = 10 * 60 * 1000;
const PINGPONG_WINDOW_MS = 30 * 60 * 1000;
const STALE_PENDING_MS = 10 * 60 * 1000;
const METADATA_CACHE_TTL_MS = 60_000;

export async function createDispatcherApp(options = {}) {
  const MAX_HOPS = clampInt(options.maxHops ?? process.env.CONV_RELAY_MAX_HOPS, 6, 1, 12);
  const PAIR_RPM = clampInt(options.pairRpm ?? process.env.CONV_RELAY_PAIR_RPM, 10, 1, 60);
  const GLOBAL_RPM = clampInt(options.globalRpm ?? process.env.CONV_RELAY_GLOBAL_RPM, 30, 1, 200);
  const DEDUPE_WINDOW_MS = clampInt(options.dedupeWindowMs ?? process.env.CONV_RELAY_DEDUPE_MS, 5000, 0, 60000);

  const lsAddress = options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '';
  const csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
  const agentApiExe = options.agentApiExe ?? process.env.ANTIGRAVITY_AGENTAPI_EXE ?? '';
  const appDataDir = options.appDataDir ?? resolveAppDataDir();
  const dataDir = options.dataDir ?? resolveDispatcherDataDir();
  const pluginDataDir = options.pluginDataDir ?? resolvePluginDataDir();
  const projectsDir = options.projectsDir ?? resolveProjectsConfigDir();
  const networkConfigPath = options.networkConfigPath ?? resolveNetworkConfigPath();
  const writeBridgeFiles = options.writeBridgeFiles !== false;
  const silent = Boolean(options.silent);

  const queueDir = path.join(dataDir, 'queue');
  const recordsDir = path.join(dataDir, 'records');
  const historyPath = path.join(dataDir, 'history.jsonl');
  ensureDirSync(queueDir);
  ensureDirSync(recordsDir);
  ensureDirSync(pluginDataDir);

  let netCfg = loadNetworkConfig(networkConfigPath);
  let peerServer = null;
  let actualPeerPort = 0;
  let activePeerBindHost = '';
  let activePeerRequestedPort = -1;
  let lastPeerBindError = '';
  let activePairTicket = null; // { secret, expires_at }
  let peerSyncChain = Promise.resolve();
  const bridgeToken = crypto.randomBytes(32).toString('hex');

  function getActiveSecrets() {
    const secrets = [csrfToken, bridgeToken, netCfg.token, activePairTicket?.secret, netCfg.vpn_room?.room_password];
    for (const p of Object.values(netCfg.peers || {})) {
      if (p?.token) secrets.push(p.token);
    }
    return secrets;
  }

  const sanitize = (text) => createRedactor(getActiveSecrets())(text);

  const log = (...parts) => {
    if (!silent) {
      console.log(`[conv-relay] ${new Date().toISOString()} ${sanitize(parts.join(' '))}`);
    }
  };
  const logErr = (...parts) => {
    if (!silent) {
      console.error(`[conv-relay] ${new Date().toISOString()} ERROR: ${sanitize(parts.join(' '))}`);
    }
  };

  if (!options.convRpc && (!lsAddress || !csrfToken)) {
    logErr('ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is missing; LS calls will fail.');
  }

  // ---- Language Server ConversationService helper ----
  const convRpc = options.convRpc || (async function defaultConvRpc(method, payload) {
    const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(payload ?? {}),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: sanitize(text) };
    }
    if (!res.ok) {
      const msg = parsed?.message || parsed?.error || `HTTP ${res.status}`;
      const err = new Error(`ConversationService/${method} failed: ${sanitize(msg)}`);
      err.statusCode = res.status;
      err.rpcCode = parsed?.code || '';
      throw err;
    }
    return parsed;
  });

  // ---- agentapi CLI wrapper (strict arg-array, never shell string) ----
  const runAgentApi = options.runAgentApi || (async function defaultRunAgentApi(args, timeoutMs = 25000) {
    const exe = agentApiExe || 'agentapi';
    const isLsBin =
      exe.toLowerCase().endsWith('language_server.exe') ||
      path.basename(exe).toLowerCase() === 'language_server';
    const argv = isLsBin ? ['agentapi', ...args] : [...args];
    try {
      const { stdout, stderr } = await execFileAsync(exe, argv, {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: process.env,
      });
      return { ok: true, stdout: stdout.trim(), stderr: sanitize(stderr.trim()) };
    } catch (err) {
      const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
      const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
      let detail = '';
      if (stdout) {
        try {
          const parsed = JSON.parse(stdout);
          detail = parsed?.error || stdout;
        } catch {
          detail = stdout;
        }
      }
      if (!detail) detail = stderr || err.message || 'agentapi execution failed';
      return { ok: false, stdout, stderr: sanitize(stderr), error: sanitize(detail) };
    }
  });

  // ---- Metadata cache (conversationId -> workspace paths) ----
  const metaCache = new Map();

  async function getWorkspacePaths(conversationId) {
    if (!conversationId) return [];
    const now = Date.now();
    const hit = metaCache.get(conversationId);
    if (hit && now - hit.at < METADATA_CACHE_TTL_MS) {
      return hit.paths;
    }
    const res = await runAgentApi(['get-conversation-metadata', conversationId], 10000);
    if (!res.ok) return hit ? hit.paths : [];
    try {
      const parsed = JSON.parse(res.stdout);
      const uris = parsed?.response?.conversationMetadata?.metadata?.workspaceUris || [];
      const paths = uris.map(decodeFileUri).filter(Boolean);
      metaCache.set(conversationId, { paths, at: now });
      if (metaCache.size > 500) {
        metaCache.delete(metaCache.keys().next().value);
      }
      return paths;
    } catch {
      return [];
    }
  }

  function transcriptFilePath(conversationId) {
    if (!conversationId || !/^[0-9a-zA-Z_-]+$/.test(conversationId)) return '';
    return path.join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  function cleanUserInputText(raw) {
    let text = String(raw ?? '');
    const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
    if (m) text = m[1];
    return text.trim();
  }

  function extractSystemMessageText(raw) {
    const text = String(raw ?? '');
    const m = /<SYSTEM_MESSAGE>[\s\S]*?\[Message\][^\n]*?content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i.exec(text);
    if (!m) return '';
    return m[1].trim();
  }

  function readTranscriptTurns(conversationId, { lastTurns = 6, maxCharsPerTurn = 4000, includeSystemMessages = true } = {}) {
    const p = transcriptFilePath(conversationId);
    if (!p || !fs.existsSync(p)) {
      return { total_turns: 0, latest_step_index: -1, latest_reply: '', latest_model: '', latest_error: '', turns: [] };
    }
    const rawLines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    const turns = [];
    let latestStepIndex = -1;
    let latestReply = '';
    let latestModel = '';
    let latestError = '';

    for (const ln of rawLines) {
      let entry;
      try {
        entry = JSON.parse(ln);
      } catch {
        continue;
      }
      const stepIdx = typeof entry.step_index === 'number' ? entry.step_index : -1;
      if (stepIdx > latestStepIndex) latestStepIndex = stepIdx;
      if (entry.error) latestError = String(entry.error);

      const type = entry.type || '';
      if (type === 'USER_INPUT') {
        latestError = '';
        const content = cleanUserInputText(entry.content);
        if (content) {
          turns.push({ step_index: stepIdx, role: 'user', created_at: entry.created_at || '', content });
        }
      } else if (type === 'PLANNER_RESPONSE') {
        if (entry.model) latestModel = entry.model;
        const content = String(entry.content || '').trim();
        if (content) {
          latestReply = content;
          latestError = '';
          turns.push({
            step_index: stepIdx,
            role: 'assistant',
            model: entry.model || '',
            created_at: entry.created_at || '',
            content,
          });
        }
      } else if (type === 'SYSTEM_MESSAGE' && includeSystemMessages) {
        const content = extractSystemMessageText(entry.content);
        if (content) {
          latestError = '';
          turns.push({ step_index: stepIdx, role: 'message', created_at: entry.created_at || '', content });
        }
      }
    }

    const cap = clampInt(lastTurns, 6, 1, 30);
    const charCap = clampInt(maxCharsPerTurn, 4000, 200, 20000);
    const sliced = turns.slice(-cap).map((t) => ({
      ...t,
      content: t.content.length > charCap ? t.content.slice(0, charCap) + '\n…(已截断)' : t.content,
    }));

    return {
      total_turns: turns.length,
      latest_step_index: latestStepIndex,
      latest_reply: latestReply.length > charCap ? latestReply.slice(0, charCap) + '\n…(已截断)' : latestReply,
      latest_model: latestModel,
      latest_error: latestError,
      turns: sliced,
    };
  }

  async function enrichConversation(conv, callerConversationId = '', projectRegistry = null) {
    const id = conv?.id || '';
    const projectId = conv?.metadata?.projectId || 'outside-of-project';
    const reg = projectRegistry || loadProjectsRegistry(projectsDir);
    const projInfo = reg.get(projectId) || null;
    const convWorkspacePaths = await getWorkspacePaths(id);
    const mergedPaths =
      projectId === 'outside-of-project'
        ? []
        : Array.from(new Set([...(projInfo?.workspace_paths || []), ...convWorkspacePaths]));
    const projectName = projInfo?.project_name || formatWorkspaceSummary(mergedPaths, projectId);
    const title = conv?.annotations?.title || '';
    const summary = conv?.state?.summary || '';
    return {
      id,
      display_name: title || summary || '(未命名对话)',
      title,
      summary,
      project_id: projectId,
      project_name: projectName,
      environment_id: conv?.metadata?.environmentId || '',
      workspace_paths: mergedPaths,
      workspace_name: projectName,
      run_state: conv?.state?.runState || 'RUN_STATE_UNSPECIFIED',
      update_time: conv?.state?.updateTime || '',
      create_time: conv?.metadata?.createTime || '',
      tags: conv?.metadata?.tags || [],
      annotation_tags: conv?.annotations?.tags || [],
      archived: Boolean(conv?.annotations?.archived),
      pinned: Boolean(conv?.annotations?.pinned),
      is_current: Boolean(callerConversationId && id === callerConversationId),
    };
  }

  function resolveProjectReference(projectIdRaw, projectNameRaw, projectRegistry) {
    const pid = String(projectIdRaw || '').trim();
    if (pid) {
      return { ok: true, project_id: pid, project_name: projectRegistry.get(pid)?.project_name || '' };
    }
    const pname = String(projectNameRaw || '').trim();
    if (!pname) {
      return { ok: true, project_id: '', project_name: '' };
    }

    const q = pname.toLowerCase();
    const userProjects = Array.from(projectRegistry.values()).filter((p) => !p.is_sidecar);

    const exact = userProjects.filter(
      (p) => p.project_name.toLowerCase() === q || p.raw_name.toLowerCase() === q,
    );
    if (exact.length === 1) {
      return { ok: true, project_id: exact[0].project_id, project_name: exact[0].project_name };
    }

    const partial = userProjects.filter(
      (p) =>
        p.project_name.toLowerCase().includes(q) ||
        p.raw_name.toLowerCase().includes(q) ||
        p.workspace_paths.some((fp) => fp.toLowerCase().includes(q)),
    );
    if (partial.length === 1) {
      return { ok: true, project_id: partial[0].project_id, project_name: partial[0].project_name };
    }
    if (partial.length > 1) {
      const names = partial.map((p) => `${p.project_name} (${p.project_id})`).join('、');
      return {
        ok: false,
        error: `ambiguous_project_name: "${pname}" 匹配到多个工作区项目：${names}，请提供更精确的项目名或 project_id。`,
      };
    }
    return {
      ok: false,
      error: `project_not_found: 未找到名为 "${pname}" 的工作区项目，请先调用 list_projects 查看全部项目。`,
    };
  }

  // ---- Persistent records, rate limits & anti-loop tracking ----
  const pairTimestamps = new Map();
  const globalTimestamps = [];
  const recentFingerprints = new Map();
  const recentPairHops = new Map();

  function recordPath(messageId) {
    return path.join(recordsDir, `${messageId}.json`);
  }

  function queuePath(messageId) {
    return path.join(queueDir, `${messageId}.json`);
  }

  function loadRecord(messageId) {
    if (!messageId || !/^[a-zA-Z0-9_-]+$/.test(messageId)) return null;
    return readJsonSafeSync(recordPath(messageId)) || readJsonSafeSync(queuePath(messageId));
  }

  function saveRecord(record) {
    writeJsonAtomicSync(recordPath(record.message_id), record);
  }

  function pairKeyFor(fromNode, fromId, targetNode, targetId) {
    return `${fromNode || 'local'}:${fromId || 'unknown'}->${targetNode || 'local'}:${targetId}`;
  }

  function appendHistory(record) {
    const entry = {
      message_id: record.message_id,
      status: record.status,
      created_at: record.created_at,
      updated_at: record.updated_at,
      from_node: record.from_node || '',
      from_conversation_id: record.from_conversation_id,
      from_title: record.from_title,
      from_workspace: record.from_workspace,
      target_node: record.target_node || '',
      target_conversation_id: record.target_conversation_id,
      target_title: record.target_title,
      target_workspace: record.target_workspace,
      in_reply_to: record.in_reply_to,
      hop: record.hop,
      max_hops: record.max_hops,
      delivery_mode_used: record.delivery_mode_used,
      preview: record.preview,
      error: record.error || '',
    };
    fs.appendFileSync(historyPath, JSON.stringify(entry) + '\n', 'utf8');
  }

  function hydrateRecentPairHops() {
    if (!fs.existsSync(historyPath)) return;
    const cutoff = Date.now() - PINGPONG_WINDOW_MS;
    try {
      const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n').filter(Boolean).slice(-100);
      for (const ln of lines) {
        const entry = JSON.parse(ln);
        if (entry?.status !== 'sent' || !entry.from_conversation_id || !entry.target_conversation_id) continue;
        const ts = Date.parse(entry.updated_at || entry.created_at || '');
        if (!Number.isFinite(ts) || ts < cutoff) continue;
        const pk = pairKeyFor(entry.from_node, entry.from_conversation_id, entry.target_node, entry.target_conversation_id);
        recentPairHops.set(pk, {
          hop: clampInt(entry.hop, 1, 1, MAX_HOPS),
          at: ts,
          message_id: entry.message_id || '',
        });
      }
    } catch {
      // ignore corrupted history lines
    }
  }
  hydrateRecentPairHops();

  function listRecentRecords(limit = 20) {
    const cap = clampInt(limit, 20, 1, 100);
    if (!fs.existsSync(historyPath)) return [];
    const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n').filter(Boolean);
    const byId = new Map();
    for (const ln of lines.slice(-500)) {
      try {
        const obj = JSON.parse(ln);
        if (obj?.message_id) byId.set(obj.message_id, obj);
      } catch {
        // skip malformed line
      }
    }
    return Array.from(byId.values()).reverse().slice(0, cap);
  }

  function checkAndRecordRateLimit(fromKey, targetKey) {
    const now = Date.now();
    const cutoff = now - 60_000;

    while (globalTimestamps.length > 0 && globalTimestamps[0] < cutoff) {
      globalTimestamps.shift();
    }
    if (globalTimestamps.length >= GLOBAL_RPM) {
      return { ok: false, error: `global_rate_limit_exceeded: 60 秒内最多投递 ${GLOBAL_RPM} 条消息` };
    }

    const pairKey = `${fromKey}->${targetKey}`;
    const arr = (pairTimestamps.get(pairKey) || []).filter((ts) => ts >= cutoff);
    if (arr.length >= PAIR_RPM) {
      pairTimestamps.set(pairKey, arr);
      return { ok: false, error: `pair_rate_limit_exceeded: 同一对对话 60 秒内最多互发 ${PAIR_RPM} 条消息` };
    }

    arr.push(now);
    pairTimestamps.set(pairKey, arr);
    globalTimestamps.push(now);
    return { ok: true };
  }

  function computeEffectiveHop(fromNode, fromId, targetNode, targetId, inReplyTo, requestedHop) {
    let hop = clampInt(requestedHop, 1, 1, MAX_HOPS + 1);

    if (inReplyTo) {
      const parent = loadRecord(inReplyTo);
      if (parent && Number.isFinite(parent.hop)) {
        hop = Math.max(hop, parent.hop + 1);
      }
    }

    if (fromId && targetId) {
      const reverseKey = pairKeyFor(targetNode, targetId, fromNode, fromId);
      const rev = recentPairHops.get(reverseKey);
      if (rev && Date.now() - rev.at <= PINGPONG_WINDOW_MS) {
        hop = Math.max(hop, rev.hop + 1);
      }
    }
    return hop;
  }

  function buildRelayHeader({
    fromNode = '',
    fromWorkspace = '',
    fromTitle = '',
    fromId = '',
    requestReply = false,
    replyHint = '',
    reachedMaxHops = false,
  }) {
    const isRemoteOrigin = Boolean(fromNode && fromNode !== netCfg.node_name);
    const parts = ['跨对话 AI 消息'];
    const sourceParts = [];
    if (isRemoteOrigin) sourceParts.push(fromNode);
    if (fromWorkspace) sourceParts.push(fromWorkspace);
    if (fromTitle) sourceParts.push(truncateText(fromTitle, 48));
    if (sourceParts.length > 0) {
      parts.push(`来源: ${sourceParts.join(' / ')}`);
    } else if (fromId) {
      parts.push(`来源: ${isRemoteOrigin ? `${fromNode}:${fromId}` : fromId}`);
    }

    if (requestReply || replyHint) {
      if (reachedMaxHops) {
        parts.push('No-Reply: max relay hops reached');
      } else if (fromId) {
        const replyTarget = isRemoteOrigin ? `${fromNode}:${fromId}` : fromId;
        parts.push(`Reply-To: ${replyTarget}`);
        if (replyHint) parts.push(replyHint);
      }
    }
    return `[${parts.join(' | ')}]`;
  }

  function formatOutgoingMessage(item) {
    const header = buildRelayHeader({
      fromNode: item.from_node,
      fromWorkspace: item.from_workspace,
      fromTitle: item.from_title,
      fromId: item.from_conversation_id,
      requestReply: Boolean(item.request_reply),
      replyHint: item.reply_hint,
      reachedMaxHops: item.hop >= item.max_hops,
    });
    return `${header}\n\n${item.message}`;
  }

  // ---- Serialized persistent delivery worker ----
  const pendingWaiters = new Map();
  let draining = false;

  function resolveWaiters(record) {
    const list = pendingWaiters.get(record.message_id);
    if (!list) return;
    pendingWaiters.delete(record.message_id);
    for (const fn of list) {
      try {
        fn(record);
      } catch {
        // ignore
      }
    }
  }

  function waitForRecord(messageId, timeoutMs = 10000) {
    const existing = loadRecord(messageId);
    if (existing && existing.status !== 'pending') {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = pendingWaiters.get(messageId) || [];
        const idx = list.indexOf(onDone);
        if (idx >= 0) list.splice(idx, 1);
        resolve(loadRecord(messageId));
      }, timeoutMs);
      const onDone = (rec) => {
        clearTimeout(timer);
        resolve(rec);
      };
      const list = pendingWaiters.get(messageId) || [];
      list.push(onDone);
      pendingWaiters.set(messageId, list);
    });
  }

  async function processQueueItem(item) {
    const qFile = queuePath(item.message_id);
    const nowIso = () => new Date().toISOString();

    try {
      let targetConv;
      try {
        const rawTarget = await convRpc('GetConversation', { conversationId: item.target_conversation_id });
        targetConv = rawTarget?.conversation || rawTarget;
      } catch (err) {
        item.status = 'failed';
        item.updated_at = nowIso();
        item.error = sanitize(`target_lookup_failed: ${err.message}`);
        saveRecord(item);
        appendHistory(item);
        try { fs.unlinkSync(qFile); } catch { /* ignore */ }
        resolveWaiters(item);
        return;
      }

      const targetEnriched = await enrichConversation(targetConv);
      item.target_title = targetEnriched.display_name;
      item.target_workspace = targetEnriched.workspace_name;
      item.target_run_state_before = targetEnriched.run_state;
      const beforeSnapshot = readTranscriptTurns(item.target_conversation_id, {
        lastTurns: 1,
        includeSystemMessages: false,
      });
      item.target_step_index_before = beforeSnapshot.latest_step_index;

      let effectiveMode = item.delivery_mode_requested || 'as_user';
      if (effectiveMode === 'auto') effectiveMode = 'as_user';
      item.delivery_mode_used = effectiveMode;

      const outgoingText = formatOutgoingMessage(item);
      const notifTitle = item.title || truncateText(item.from_title || item.from_workspace || '跨对话消息', 40);

      const args = ['send-message'];
      if (effectiveMode === 'as_user') {
        args.push('--as-user');
        if (item.model) {
          args.push(`--model=${item.model}`);
        }
      } else {
        args.push(`--title=${notifTitle}`);
      }
      args.push(item.target_conversation_id, outgoingText);

      const res = await runAgentApi(args, 25000);
      item.updated_at = nowIso();

      if (res.ok) {
        item.status = 'sent';
        item.error = '';
        if (item.from_conversation_id) {
          const pk = pairKeyFor(item.from_node, item.from_conversation_id, item.target_node, item.target_conversation_id);
          recentPairHops.set(pk, { hop: item.hop, at: Date.now(), message_id: item.message_id });
        }
        log(
          `sent ${item.message_id} mode=${effectiveMode} hop=${item.hop}/${item.max_hops} ` +
          `${item.from_node ? `${item.from_node}:` : ''}${(item.from_conversation_id || 'unknown').slice(0, 8)} -> ${item.target_conversation_id.slice(0, 8)}`,
        );
      } else {
        item.status = 'failed';
        item.error = res.error || 'agentapi send-message failed';
        logErr(`failed ${item.message_id}: ${item.error}`);
      }
    } catch (err) {
      item.status = 'failed';
      item.updated_at = nowIso();
      item.error = sanitize(err?.message || String(err));
      logErr(`exception processing ${item.message_id}: ${item.error}`);
    }

    saveRecord(item);
    appendHistory(item);
    try { fs.unlinkSync(qFile); } catch { /* ignore */ }
    resolveWaiters(item);
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (true) {
        const files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json')).sort();
        if (files.length === 0) break;

        for (const f of files) {
          const full = path.join(queueDir, f);
          const item = readJsonSafeSync(full);
          if (!item || !item.message_id) {
            try { fs.unlinkSync(full); } catch { /* ignore */ }
            continue;
          }
          const createdMs = Date.parse(item.created_at || '');
          if (Number.isFinite(createdMs) && Date.now() - createdMs > STALE_PENDING_MS) {
            item.status = 'failed';
            item.updated_at = new Date().toISOString();
            item.error = 'expired_after_restart: 队列消息在重启恢复时已超时未投递';
            saveRecord(item);
            appendHistory(item);
            try { fs.unlinkSync(full); } catch { /* ignore */ }
            resolveWaiters(item);
            continue;
          }
          await processQueueItem(item);
        }
      }
    } finally {
      draining = false;
    }
  }

  // ---- Remote peer lookup helper ----
  function refreshNetworkConfig() {
    netCfg = loadNetworkConfig(networkConfigPath);
    return netCfg;
  }

  function resolveRemotePeer(requestedNodeRaw, isFromPeerSocket) {
    const requested = normalizeNodeName(requestedNodeRaw);
    if (!requested) return null;
    refreshNetworkConfig();
    if (requested === netCfg.node_name || requested === 'local' || requested === 'self') {
      return null;
    }
    if (isFromPeerSocket) {
      throw new Error(`multi_hop_routing_blocked: 远端请求只能在当前目标节点 "${netCfg.node_name}" 执行，不支持二次跨机转发`);
    }
    const peer = netCfg.peers[requested];
    if (!peer) {
      const known = Object.keys(netCfg.peers);
      const hint = known.length > 0 ? `已配置的远端节点：${known.join('、')}` : '当前尚未配置任何远端节点（请运行 setup-network 配置 network.json）';
      throw new Error(`unknown_peer_node: 未找到名为 "${requested}" 的远端电脑。${hint}`);
    }
    return peer;
  }

  function serializePeersMap(peersObj) {
    const out = {};
    for (const [k, v] of Object.entries(peersObj || {})) {
      const pname = normalizeNodeName(k);
      if (!pname || !v?.url || !v?.token) continue;
      const timeoutMs = Number.parseInt(String(v.timeout_ms ?? ''), 10);
      out[pname] = {
        url: String(v.url).trim().replace(/\/+$/, ''),
        token: String(v.token).trim(),
        ...(v.description ? { description: String(v.description).trim() } : {}),
        ...(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs !== 30000 ? { timeout_ms: timeoutMs } : {}),
      };
    }
    return out;
  }

  function buildPersistableConfig(cfg, overrides = {}) {
    const vpnRoom = overrides.vpn_room !== undefined ? overrides.vpn_room : cfg.vpn_room;
    const base = {
      enabled: overrides.enabled !== undefined ? Boolean(overrides.enabled) : Boolean(cfg.enabled),
      node_name: normalizeNodeName(overrides.node_name ?? cfg.node_name ?? os.hostname()) || 'node-1',
      listen_host: String(overrides.listen_host !== undefined ? overrides.listen_host : cfg.listen_host || '').trim(),
      listen_port:
        overrides.listen_port !== undefined
          ? overrides.listen_port
          : (Number.isInteger(cfg.listen_port) ? cfg.listen_port : DEFAULT_PEER_PORT),
      token: String(overrides.token !== undefined ? overrides.token : cfg.token || '').trim(),
      allow_public_bind:
        overrides.allow_public_bind !== undefined
          ? Boolean(overrides.allow_public_bind)
          : Boolean(cfg.allow_public_bind),
      allow_remote_write:
        overrides.allow_remote_write !== undefined
          ? Boolean(overrides.allow_remote_write)
          : cfg.allow_remote_write !== false,
      allowed_peers: Array.isArray(overrides.allowed_peers)
        ? Array.from(new Set(overrides.allowed_peers.map(normalizeNodeName).filter(Boolean)))
        : [...(cfg.allowed_peers || [])],
      peers: overrides.peers !== undefined ? serializePeersMap(overrides.peers) : serializePeersMap(cfg.peers),
    };
    if (vpnRoom && vpnRoom.room_name && vpnRoom.room_password) {
      base.vpn_room = {
        provider: String(vpnRoom.provider || 'radmin_vpn').trim() || 'radmin_vpn',
        room_name: String(vpnRoom.room_name).trim(),
        room_password: String(vpnRoom.room_password).trim(),
        updated_at: String(vpnRoom.updated_at || new Date().toISOString()),
      };
    }
    return base;
  }

  function issuePairTicket() {
    const secret = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + PAIR_TICKET_TTL_MS;
    activePairTicket = { secret, expires_at: expiresAt };
    return activePairTicket;
  }

  function verifyAndConsumePairTicket(candidateSecret) {
    if (!activePairTicket || !candidateSecret) return false;
    if (Date.now() > activePairTicket.expires_at) {
      activePairTicket = null;
      return false;
    }
    const a = Buffer.from(String(candidateSecret));
    const b = Buffer.from(activePairTicket.secret);
    const matched = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (matched) {
      activePairTicket = null;
    }
    return matched;
  }

  function createPeerHttpServer() {
    return http.createServer(async (req, res) => {
      const currentNet = refreshNetworkConfig();
      const shouldEncryptResponse = req.headers[ENCRYPTED_HEADER] === '1';
      const replyToken = shouldEncryptResponse ? currentNet.token : '';
      try {
        if (!currentNet.enabled || !verifyBearerToken(req.headers.authorization, currentNet.token)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }

        const callerPeerNode = normalizeNodeName(req.headers[NODE_HEADER] || '');
        const isOneTimePairHandshake = req.method === 'POST' && req.url === '/api/network/complete-pair';
        if (
          !isOneTimePairHandshake &&
          currentNet.allowed_peers.length > 0 &&
          !currentNet.allowed_peers.includes(callerPeerNode)
        ) {
          return sendJson(
            res,
            403,
            { error: `peer_not_allowed: 节点 "${callerPeerNode || '(unknown)'}" 不在 allowed_peers 白名单中` },
            replyToken,
          );
        }

        if (req.method === 'GET' && req.url === '/health') {
          return sendJson(
            res,
            200,
            {
              ok: true,
              node_name: currentNet.node_name,
              platform: process.platform,
              allow_remote_write: currentNet.allow_remote_write,
            },
            replyToken,
          );
        }

        if (req.method !== 'POST') {
          return sendJson(res, 405, { error: 'method_not_allowed' }, replyToken);
        }

        if (WRITE_ROUTES.has(req.url) && !currentNet.allow_remote_write) {
          return sendJson(
            res,
            403,
            { error: `remote_write_disabled: 节点 "${currentNet.node_name}" 当前配置为只读模式（allow_remote_write=false）` },
            replyToken,
          );
        }

        const raw = await readRawBody(req);
        let body = {};
        if (raw) {
          if (req.headers[ENCRYPTED_HEADER] === '1') {
            body = decryptPayload(raw, currentNet.token);
          } else {
            try {
              body = JSON.parse(raw);
            } catch {
              return sendJson(res, 400, { error: 'invalid JSON body' }, replyToken);
            }
          }
        }

        const result = await dispatchRoute(req.url, body, true, callerPeerNode);
        return sendJson(res, 200, result, replyToken);
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { error: sanitize(err?.message || String(err)) }, replyToken);
      }
    });
  }

  function closePeerServerInstance(srv) {
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  function syncPeerListener() {
    const run = async () => {
      const current = refreshNetworkConfig();
      const bindCheck = validatePeerBindConfig(current);

      if (!bindCheck.shouldListen) {
        lastPeerBindError = bindCheck.error || '';
        if (bindCheck.error) logErr(bindCheck.error);
        if (peerServer) {
          const old = peerServer;
          peerServer = null;
          actualPeerPort = 0;
          activePeerBindHost = '';
          activePeerRequestedPort = -1;
          await closePeerServerInstance(old);
          log('peer listener stopped');
        }
        return { listening: false, reason: bindCheck.reason || '', error: lastPeerBindError };
      }

      if (
        peerServer &&
        activePeerBindHost === current.listen_host &&
        activePeerRequestedPort === current.listen_port
      ) {
        lastPeerBindError = '';
        return {
          listening: true,
          host: activePeerBindHost,
          port: actualPeerPort,
          url: `http://${activePeerBindHost}:${actualPeerPort}`,
        };
      }

      if (peerServer) {
        const old = peerServer;
        peerServer = null;
        actualPeerPort = 0;
        activePeerBindHost = '';
        activePeerRequestedPort = -1;
        await closePeerServerInstance(old);
      }

      const nextServer = createPeerHttpServer();
      try {
        await new Promise((resolve, reject) => {
          nextServer.once('error', reject);
          nextServer.listen(current.listen_port, current.listen_host, resolve);
        });
        peerServer = nextServer;
        actualPeerPort = nextServer.address().port;
        activePeerBindHost = current.listen_host;
        activePeerRequestedPort = current.listen_port;
        lastPeerBindError = '';
        log(
          `peer listener active on http://${current.listen_host}:${actualPeerPort} ` +
          `(node=${current.node_name}, remote_write=${current.allow_remote_write})`,
        );
        return {
          listening: true,
          host: activePeerBindHost,
          port: actualPeerPort,
          url: `http://${activePeerBindHost}:${actualPeerPort}`,
        };
      } catch (err) {
        lastPeerBindError = sanitize(`failed to bind peer listener on ${current.listen_host}:${current.listen_port}: ${err.message}`);
        logErr(lastPeerBindError);
        await closePeerServerInstance(nextServer);
        peerServer = null;
        actualPeerPort = 0;
        activePeerBindHost = '';
        activePeerRequestedPort = -1;
        return { listening: false, error: lastPeerBindError };
      }
    };

    peerSyncChain = peerSyncChain.then(run, run);
    return peerSyncChain;
  }

  async function handleCompletePair(body, isFromPeerSocket) {
    if (!isFromPeerSocket) {
      const err = new Error('complete_pair_peer_only: 该接口仅用于跨机自动反向配对握手');
      err.statusCode = 400;
      throw err;
    }

    const pairSecret = String(body.pair_secret || '').trim();
    if (!verifyAndConsumePairTicket(pairSecret)) {
      const err = new Error('invalid_or_expired_pair_ticket: 一次性配对票据无效或已过期，请使用手动配对码完成反向配对');
      err.statusCode = 403;
      throw err;
    }

    const current = refreshNetworkConfig();
    const peerName = normalizeNodeName(body.peer_name);
    const peerUrl = String(body.peer_url || '').trim().replace(/\/+$/, '');
    const peerToken = String(body.peer_token || '').trim();
    const description = String(body.description || '').trim();

    if (!peerName || !peerUrl || peerToken.length < 16) {
      throw new Error('invalid_reverse_pair_payload: 缺少有效的对端节点名、URL 或密钥');
    }
    if (peerName === current.node_name) {
      throw new Error(`duplicate_node_name: 两台电脑节点名均为 "${peerName}"，请在发起端通过 node_name 指定不同名称`);
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(peerUrl);
    } catch {
      throw new Error('invalid_peer_url: 对端 URL 格式无效');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('invalid_peer_url: 对端 URL 必须为 http:// 或 https://');
    }
    if (!current.allow_public_bind && !isPrivateOrVpnIp(parsedUrl.hostname)) {
      throw new Error(`refused_public_peer: 拒绝自动注册非私网/VPN 地址 "${parsedUrl.hostname}"`);
    }

    const peers = serializePeersMap(current.peers);
    peers[peerName] = {
      url: peerUrl,
      token: peerToken,
      ...(description ? { description } : {}),
    };
    const nextAllowed =
      current.allowed_peers.length > 0 && !current.allowed_peers.includes(peerName)
        ? [...current.allowed_peers, peerName]
        : current.allowed_peers;

    const updated = buildPersistableConfig(current, { peers, allowed_peers: nextAllowed });
    saveNetworkConfig(updated, networkConfigPath);
    refreshNetworkConfig();

    const reverseProbe = await probeRemotePeer(
      { name: peerName, transport: 'direct', url: peerUrl, token: peerToken, description },
      updated.node_name,
      { retries: 2, timeoutMs: 5500, retryDelayMs: 800 },
    );
    log(`auto-paired remote peer "${peerName}" (${peerUrl}) reverse_online=${reverseProbe.online}`);

    return {
      paired: true,
      remote_node_name: updated.node_name,
      registered_peer: peerName,
      reverse_probe: reverseProbe,
    };
  }

  async function handleManageNetwork(body, isFromPeerSocket) {
    if (isFromPeerSocket) {
      const err = new Error('local_only_operation: 远端电脑无权修改本机网络与配对配置');
      err.statusCode = 403;
      throw err;
    }

    const action = String(body.action || 'inspect').trim().toLowerCase();
    const current = refreshNetworkConfig();
    const env = inspectLocalEnvironment(process.platform);

    if (action === 'inspect') {
      const peerNames = Object.keys(current.peers || {});
      const isListening = Boolean(peerServer && actualPeerPort > 0);
      let nextStep = '';
      if (!env.best_candidate) {
        nextStep = '未检测到可用的局域网或 VPN IPv4 网卡，请先按 recommended_vpn_guide 引导用户安装并连接虚拟局域网。';
      } else if (!isListening) {
        nextStep = env.has_vpn_connected
          ? `已检测到 ${env.best_candidate.kind} (${env.best_candidate.ip})，可直接调用 manage_network(action="init") 立即热启动监听并生成一次性配对码。`
          : `当前仅检测到局域网网卡 (${env.best_candidate.ip})，未检测到 VPN 连接。若两台电脑在同一 Wi-Fi/路由器下可直接 init；若跨网络使用，请先按 recommended_vpn_guide 引导用户安装 VPN。`;
      } else if (peerNames.length === 0) {
        nextStep = '本机监听已就绪但尚未配对任何远端电脑；可调用 manage_network(action="create_pairing_code") 生成配对码粘贴到另一台电脑，或直接调用 manage_network(action="pair", pairing_code=...)。';
      } else {
        nextStep = `跨机监听运行中且已配对 ${peerNames.length} 台电脑（${peerNames.join('、')}），可调用 list_nodes 探测实时在线状态。`;
      }

      return {
        action: 'inspect',
        environment: env,
        network_config: {
          configured: current.configured,
          enabled: current.enabled,
          config_path: current.config_path,
          node_name: current.node_name,
          listen_host: current.listen_host,
          listen_port: current.listen_port,
          allow_remote_write: current.allow_remote_write,
          allowed_peers: current.allowed_peers,
          peer_count: peerNames.length,
          peer_names: peerNames,
          peer_listening: isListening,
          peer_url: isListening ? `http://${activePeerBindHost}:${actualPeerPort}` : '',
          last_bind_error: lastPeerBindError,
          vpn_room_saved: Boolean(current.vpn_room?.room_name),
          vpn_room_name: current.vpn_room?.room_name || '',
        },
        next_step: nextStep,
      };
    }

    if (action === 'vpn_room') {
      const explicitName = String(body.room_name || '').trim();
      const explicitPass = String(body.room_password || '').trim();
      const regenerate = Boolean(body.regenerate);

      if ((explicitName && !explicitPass) || (!explicitName && explicitPass)) {
        throw new Error('incomplete_vpn_room: 手动保存房间信息时必须同时提供 room_name 和 room_password');
      }

      if (explicitName && explicitPass) {
        const savedRoom = {
          provider: String(body.provider || 'radmin_vpn').trim() || 'radmin_vpn',
          room_name: explicitName,
          room_password: explicitPass,
          updated_at: new Date().toISOString(),
        };
        const updated = buildPersistableConfig(current, { vpn_room: savedRoom });
        saveNetworkConfig(updated, networkConfigPath);
        refreshNetworkConfig();
        return {
          action: 'vpn_room',
          ok: true,
          created: false,
          saved: true,
          vpn_room: savedRoom,
          config_path: networkConfigPath,
          note: '已将私人网络房间名和密码保存在本机私有配置文件（仅本机可读），以后添加新电脑随时调用 manage_network(action="vpn_room") 即可找回。',
        };
      }

      if (current.vpn_room && !regenerate) {
        return {
          action: 'vpn_room',
          ok: true,
          created: false,
          saved: true,
          vpn_room: current.vpn_room,
          config_path: networkConfigPath,
          note: '已读取本机记录的私人网络房间名和密码，可直接用于新电脑加入同一 Radmin VPN 房间。',
        };
      }

      const generated = {
        ...generateVpnRoomCredentials(body.prefix || 'ag-relay'),
        updated_at: new Date().toISOString(),
      };
      const updated = buildPersistableConfig(current, { vpn_room: generated });
      saveNetworkConfig(updated, networkConfigPath);
      refreshNetworkConfig();
      return {
        action: 'vpn_room',
        ok: true,
        created: true,
        saved: true,
        vpn_room: generated,
        config_path: networkConfigPath,
        note: '已按安全规范生成并记住专属私人网络房间名和 14 位强密码（已去除易混淆字符 0/O/1/l/I）。请在一台电脑 Radmin VPN 点“网络 → 创建网络”填入，其他电脑点“网络 → 加入网络”填同样内容；以后要加第 3/4 台电脑时随时调用本工具即可找回。',
      };
    }

    if (action === 'init' || action === 'create_pairing_code') {
      const requestedHost = String(body.listen_host || '').trim();
      const existingHostStillActive =
        current.listen_host &&
        (current.listen_host === '127.0.0.1' ||
          current.listen_host === '::1' ||
          env.candidates.some((c) => c.ip === current.listen_host));
      const existingValidHost =
        existingHostStillActive && (current.allow_public_bind || isPrivateOrVpnIp(current.listen_host))
          ? current.listen_host
          : '';
      const chosenHost = requestedHost || existingValidHost || env.best_candidate?.ip || '';

      if (!chosenHost) {
        return {
          action,
          ok: false,
          error: 'no_private_or_vpn_ip: 未检测到可用的局域网或 VPN IPv4 地址，请先安装并连接 VPN 或手动提供 listen_host。',
          environment: env,
        };
      }

      const allowPublicBind = Boolean(body.allow_public_bind ?? current.allow_public_bind);
      if (!allowPublicBind && !isPrivateOrVpnIp(chosenHost)) {
        throw new Error(
          `refused_public_bind: listen_host "${chosenHost}" 不是私网或 VPN IP（请使用 Radmin VPN 26.x.x.x、Tailscale 100.x.x.x 或局域网 192.168.x.x）。`,
        );
      }

      const nodeName = normalizeNodeName(body.node_name || current.node_name || env.default_node_name) || 'node-1';
      const parsedPort =
        body.listen_port !== undefined && body.listen_port !== null
          ? Number.parseInt(String(body.listen_port), 10)
          : (Number.isInteger(current.listen_port) ? current.listen_port : DEFAULT_PEER_PORT);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error('invalid_listen_port: listen_port 必须是 0–65535 之间的整数');
      }

      const shouldRotate = Boolean(body.rotate_token) || !current.token || current.token.length < 16;
      const token = shouldRotate ? crypto.randomBytes(32).toString('hex') : current.token;

      const updated = buildPersistableConfig(current, {
        enabled: true,
        node_name: nodeName,
        listen_host: chosenHost,
        listen_port: parsedPort,
        token,
        allow_public_bind: allowPublicBind,
        allow_remote_write:
          body.allow_remote_write !== undefined ? Boolean(body.allow_remote_write) : current.allow_remote_write,
      });

      saveNetworkConfig(updated, networkConfigPath);
      const bindRes = await syncPeerListener();
      if (!bindRes.listening) {
        throw new Error(bindRes.error || 'failed_to_start_peer_listener');
      }

      const ticket = issuePairTicket();
      const listenUrl = `http://${chosenHost}:${actualPeerPort}`;
      const pairingCode = encodePairingCode({
        node_name: nodeName,
        url: listenUrl,
        token,
        pair_secret: ticket.secret,
      });
      const selectedInterface = env.candidates.find((c) => c.ip === chosenHost) || null;

      return {
        action,
        ok: true,
        hot_reloaded: true,
        node_name: nodeName,
        listen_host: chosenHost,
        listen_port: actualPeerPort,
        listen_url: listenUrl,
        selected_interface: selectedInterface,
        allow_remote_write: updated.allow_remote_write,
        config_path: networkConfigPath,
        pairing_code: pairingCode,
        pairing_ticket_expires_in_seconds: Math.round(PAIR_TICKET_TTL_MS / 1000),
        firewall: getFirewallCommand(actualPeerPort, process.platform),
        security_note: '配对码包含本机访问密钥与 10 分钟一次性双向配对票据，请仅粘贴给你自己的另一台电脑，切勿发到公开群聊或代码仓库。',
        next_step: '将 pairing_code 复制粘贴到另一台电脑的 Antigravity 对话中并发送“帮我配对 <配对码>”，对方 AI 会一步自动完成双向配对与连通性检测。',
      };
    }

    if (action === 'pair') {
      let peerName = normalizeNodeName(body.peer_name);
      let peerUrl = String(body.peer_url || '').trim().replace(/\/+$/, '');
      let peerToken = String(body.peer_token || '').trim();
      let pairSecret = '';

      if (body.pairing_code) {
        const decoded = decodePairingCode(body.pairing_code);
        peerName = peerName || decoded.node_name;
        peerUrl = decoded.url;
        peerToken = decoded.token;
        pairSecret = decoded.pair_secret;
      }

      if (!peerName || !peerUrl || peerToken.length < 16) {
        throw new Error('missing_peer_info: 请提供 pairing_code，或同时提供 peer_name、peer_url 和 peer_token（至少 16 位）');
      }

      let parsedPeerUrl;
      try {
        parsedPeerUrl = new URL(peerUrl);
      } catch {
        throw new Error('invalid_peer_url: peer_url 格式无效');
      }
      if (parsedPeerUrl.protocol !== 'http:' && parsedPeerUrl.protocol !== 'https:') {
        throw new Error('invalid_peer_url: peer_url 必须为 http:// 或 https://');
      }

      const description = String(body.description || '').trim();
      let selfNodeName = normalizeNodeName(body.node_name || current.node_name || env.default_node_name) || 'node-1';
      if (selfNodeName === peerName) {
        if (!current.configured || !current.enabled) {
          selfNodeName = normalizeNodeName(`${selfNodeName}-2`) || 'node-2';
        } else {
          throw new Error(
            `duplicate_node_name: 本机节点名与对端均为 "${peerName}"，请在调用 pair 时传入不同的 peer_name 别名（例如 peer_name: "${peerName}-remote"）。`,
          );
        }
      }

      const peers = serializePeersMap(current.peers);
      peers[peerName] = {
        url: peerUrl,
        token: peerToken,
        ...(description ? { description } : {}),
      };

      let autoInitialized = false;
      let localListening = Boolean(peerServer && actualPeerPort > 0);
      let nextListenHost = current.listen_host;
      let nextListenPort = Number.isInteger(current.listen_port) ? current.listen_port : DEFAULT_PEER_PORT;
      let nextToken = current.token && current.token.length >= 16 ? current.token : crypto.randomBytes(32).toString('hex');
      let nextEnabled = current.enabled;
      let localBindError = '';

      if (!localListening) {
        const requestedHost = String(body.listen_host || '').trim();
        const matchedCand = selectBestLocalCandidate(env.candidates, peerUrl);
        const existingHostStillActive =
          current.listen_host &&
          (current.listen_host === '127.0.0.1' ||
            current.listen_host === '::1' ||
            env.candidates.some((c) => c.ip === current.listen_host));
        const existingValidHost =
          existingHostStillActive && (current.allow_public_bind || isPrivateOrVpnIp(current.listen_host))
            ? current.listen_host
            : '';
        const chosenHost = requestedHost || matchedCand?.ip || existingValidHost || '';

        if (chosenHost) {
          nextListenHost = chosenHost;
          if (body.listen_port !== undefined && body.listen_port !== null) {
            const p = Number.parseInt(String(body.listen_port), 10);
            if (!Number.isInteger(p) || p < 0 || p > 65535) {
              throw new Error('invalid_listen_port: listen_port 必须是 0–65535 之间的整数');
            }
            nextListenPort = p;
          }
          nextEnabled = true;
          autoInitialized = true;
        }
      }

      const updated = buildPersistableConfig(current, {
        enabled: nextEnabled,
        node_name: selfNodeName,
        listen_host: nextListenHost,
        listen_port: nextListenPort,
        token: nextToken,
        allow_remote_write:
          body.allow_remote_write !== undefined ? Boolean(body.allow_remote_write) : current.allow_remote_write,
        peers,
      });
      saveNetworkConfig(updated, networkConfigPath);

      if (nextEnabled) {
        const bindRes = await syncPeerListener();
        localListening = bindRes.listening;
        localBindError = bindRes.error || '';
      } else {
        refreshNetworkConfig();
      }

      const forwardProbe = await probeRemotePeer(
        { name: peerName, transport: 'direct', url: peerUrl, token: peerToken, description },
        updated.node_name,
        { retries: 2, timeoutMs: 5500, retryDelayMs: 800 },
      );

      let reverseRegistered = false;
      let reverseProbe = null;
      let reverseError = '';
      if (forwardProbe.online && pairSecret && localListening && actualPeerPort > 0) {
        try {
          const selfUrl = `http://${activePeerBindHost}:${actualPeerPort}`;
          const reverseRes = await callRemotePeer(
            { name: peerName, transport: 'direct', url: peerUrl, token: peerToken, timeout_ms: 12000 },
            '/api/network/complete-pair',
            {
              pair_secret: pairSecret,
              peer_name: updated.node_name,
              peer_url: selfUrl,
              peer_token: updated.token,
              description: String(body.self_description || '').trim(),
            },
            { callerNode: updated.node_name, timeoutMs: 12000 },
          );
          reverseRegistered = Boolean(reverseRes?.paired);
          reverseProbe = reverseRes?.reverse_probe || null;
        } catch (err) {
          reverseError = sanitize(err?.message || String(err));
        }
      }

      const bidirectionalCompleted = Boolean(forwardProbe.online && reverseRegistered && reverseProbe?.online);

      let selfPairingCode = '';
      if (!bidirectionalCompleted && localListening && actualPeerPort > 0) {
        const ticket = issuePairTicket();
        selfPairingCode = encodePairingCode({
          node_name: updated.node_name,
          url: `http://${activePeerBindHost}:${actualPeerPort}`,
          token: updated.token,
          pair_secret: ticket.secret,
        });
      }

      const firewallHints = [];
      if (!forwardProbe.online) {
        firewallHints.push({
          side: 'remote',
          node: peerName,
          reason: forwardProbe.error,
          hint: `本机无法连到对端 "${peerName}" (${peerUrl})，原因：${forwardProbe.error}（已重试 ${forwardProbe.attempts || 1} 次）。请确认两台电脑在同一个虚拟局域网/Wi-Fi 下（如刚加入 Radmin VPN 可稍等几秒再测），且对端电脑防火墙已放行 TCP 端口。`,
        });
      }
      if (reverseRegistered && reverseProbe && !reverseProbe.online) {
        firewallHints.push({
          side: 'local',
          node: updated.node_name,
          reason: reverseProbe.error,
          firewall: getFirewallCommand(actualPeerPort, process.platform),
          hint: `对端 "${peerName}" 已注册本机，但反向探测本机 (${activePeerBindHost}:${actualPeerPort}) 失败（${reverseProbe.error}，已重试 ${reverseProbe.attempts || 1} 次），通常是本机防火墙拦截了入站端口，请执行 firewall.command 放行一次。`,
        });
      }

      return {
        action: 'pair',
        ok: forwardProbe.online,
        self_node: updated.node_name,
        peer_name: peerName,
        peer_url: peerUrl,
        auto_initialized_local_listener: autoInitialized,
        local_listening: localListening,
        local_listen_url: localListening ? `http://${activePeerBindHost}:${actualPeerPort}` : '',
        local_bind_error: localBindError,
        forward_ok: forwardProbe.online,
        forward_probe: forwardProbe,
        reverse_registered: reverseRegistered,
        reverse_probe: reverseProbe,
        reverse_error: reverseError,
        bidirectional_completed: bidirectionalCompleted,
        ...(selfPairingCode ? { self_pairing_code: selfPairingCode } : {}),
        ...(firewallHints.length > 0 ? { firewall_hints: firewallHints } : {}),
        next_step: bidirectionalCompleted
          ? `双向配对已全部自动完成！本机 (${updated.node_name}) ↔ 对端 (${peerName}) 均在线，现在可以直接在任意对话中使用跨电脑工具。`
          : !forwardProbe.online
            ? `已保存对端 "${peerName}"，但当前连通性探测失败（${forwardProbe.error}）。请先检查 VPN/局域网连通性与对端防火墙，完成后再调用 list_nodes 复测。`
            : reverseRegistered && reverseProbe && !reverseProbe.online
              ? '对端已自动添加本机，只需在本机防火墙放行入站端口即可完成双向直连，放行后在对话中调用 list_nodes 确认。'
              : '本机已成功连通对端！若希望对方也能主动访问本机，请将 self_pairing_code 粘贴到对端电脑的对话中完成反向配对。',
      };
    }

    if (action === 'remove_peer') {
      const peerName = normalizeNodeName(body.peer_name);
      if (!peerName) throw new Error('peer_name is required for remove_peer');
      const peers = serializePeersMap(current.peers);
      if (!peers[peerName]) {
        throw new Error(`peer_not_found: 未找到名为 "${peerName}" 的远端节点`);
      }
      delete peers[peerName];
      const nextAllowed = (current.allowed_peers || []).filter((n) => n !== peerName);
      const updated = buildPersistableConfig(current, { peers, allowed_peers: nextAllowed });
      saveNetworkConfig(updated, networkConfigPath);
      refreshNetworkConfig();
      return {
        action: 'remove_peer',
        ok: true,
        removed_peer: peerName,
        remaining_peers: Object.keys(peers),
      };
    }

    if (action === 'disable') {
      activePairTicket = null;
      const updated = buildPersistableConfig(current, { enabled: false });
      saveNetworkConfig(updated, networkConfigPath);
      await syncPeerListener();
      return {
        action: 'disable',
        ok: true,
        hot_reloaded: true,
        peer_listening: false,
        preserved_peers: Object.keys(updated.peers),
      };
    }

    throw new Error(`unsupported_action: 不支持的操作 "${action}"，可选值：inspect / vpn_room / init / create_pairing_code / pair / remove_peer / disable`);
  }

  // ---- API Handlers ----
  async function handleListNodes() {
    refreshNetworkConfig();
    const selfInfo = {
      node: netCfg.node_name,
      is_self: true,
      online: true,
      platform: process.platform,
      network_enabled: Boolean(netCfg.enabled && peerServer),
      listen: peerServer ? `${activePeerBindHost}:${actualPeerPort}` : '',
      allow_remote_write: netCfg.allow_remote_write,
      config_path: netCfg.config_path,
      ...(lastPeerBindError ? { bind_error: lastPeerBindError } : {}),
    };
    const peerEntries = Object.values(netCfg.peers);
    const peerStatuses = await Promise.all(peerEntries.map((p) => probeRemotePeer(p, netCfg.node_name)));
    return {
      self_node: netCfg.node_name,
      count: 1 + peerStatuses.length,
      nodes: [selfInfo, ...peerStatuses],
    };
  }

  async function handleListConversations(body, isFromPeerSocket) {
    const peer = resolveRemotePeer(body.node, isFromPeerSocket);
    if (peer) {
      const remote = await callRemotePeer(peer, '/api/conversations/list', { ...body, node: '', caller_conversation_id: '' }, { callerNode: netCfg.node_name });
      return { node: peer.name, ...remote };
    }

    const reg = loadProjectsRegistry(projectsDir);
    const pageSize = clampInt(body.page_size, 25, 1, 100);
    const reqPayload = {
      pageSize,
      includeArchived: Boolean(body.include_archived),
    };
    const projRef = resolveProjectReference(body.project_id, body.project_name, reg);
    if (!projRef.ok) throw new Error(projRef.error);
    if (projRef.project_id) reqPayload.projectId = projRef.project_id;
    if (body.page_token) reqPayload.pageToken = String(body.page_token);
    if (Array.isArray(body.tags) && body.tags.length > 0) reqPayload.tags = body.tags.map(String);

    const raw = await convRpc('ListConversations', reqPayload);
    const callerId = String(body.caller_conversation_id || '');
    let items = await Promise.all((raw.conversations || []).map((c) => enrichConversation(c, callerId, reg)));

    const query = String(body.query || '').trim().toLowerCase();
    if (query) {
      items = items.filter((c) =>
        c.id.toLowerCase().includes(query) ||
        c.display_name.toLowerCase().includes(query) ||
        c.project_id.toLowerCase().includes(query) ||
        c.project_name.toLowerCase().includes(query) ||
        c.workspace_name.toLowerCase().includes(query) ||
        c.workspace_paths.some((p) => p.toLowerCase().includes(query)),
      );
    }

    return {
      node: netCfg.node_name,
      count: items.length,
      next_page_token: raw.nextPageToken || '',
      conversations: items,
    };
  }

  async function handleListProjects(body, isFromPeerSocket) {
    const peer = resolveRemotePeer(body.node, isFromPeerSocket);
    if (peer) {
      const remote = await callRemotePeer(peer, '/api/projects/list', { ...body, node: '' }, { callerNode: netCfg.node_name });
      return { node: peer.name, ...remote };
    }

    const includeSidecars = Boolean(body.include_sidecars);
    const includeArchived = Boolean(body.include_archived);
    const reg = loadProjectsRegistry(projectsDir);

    const projects = new Map();
    for (const [pid, info] of reg.entries()) {
      if (!includeSidecars && info.is_sidecar) continue;
      projects.set(pid, {
        project_id: pid,
        project_name: info.project_name,
        workspace_name: info.project_name,
        workspace_paths: [...info.workspace_paths],
        is_sidecar: info.is_sidecar,
        conversation_count: 0,
        latest_conversation_id: '',
        latest_update_time: '',
      });
    }

    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const req = { pageSize: 100, includeArchived };
      if (pageToken) req.pageToken = pageToken;
      const raw = await convRpc('ListConversations', req);
      for (const c of raw.conversations || []) {
        const pid = c?.metadata?.projectId || 'outside-of-project';
        const regInfo = reg.get(pid);
        if (!includeSidecars && regInfo?.is_sidecar) continue;
        if (!projects.has(pid)) {
          const wpaths = pid === 'outside-of-project' ? [] : await getWorkspacePaths(c.id);
          const pname = regInfo?.project_name || formatWorkspaceSummary(wpaths, pid);
          projects.set(pid, {
            project_id: pid,
            project_name: pname,
            workspace_name: pname,
            workspace_paths: wpaths,
            is_sidecar: Boolean(regInfo?.is_sidecar),
            conversation_count: 0,
            latest_conversation_id: '',
            latest_update_time: '',
          });
        }
        const entry = projects.get(pid);
        entry.conversation_count += 1;
        const upd = c?.state?.updateTime || '';
        if (!entry.latest_conversation_id || (upd && upd > entry.latest_update_time)) {
          entry.latest_conversation_id = c.id;
          entry.latest_update_time = upd;
        }
      }
      pageToken = raw.nextPageToken || '';
      if (!pageToken) break;
    }

    let list = Array.from(projects.values());
    const query = String(body.query || '').trim().toLowerCase();
    if (query) {
      list = list.filter((p) =>
        p.project_id.toLowerCase().includes(query) ||
        p.project_name.toLowerCase().includes(query) ||
        p.workspace_paths.some((fp) => fp.toLowerCase().includes(query)),
      );
    }

    list.sort((a, b) => {
      if (a.latest_update_time !== b.latest_update_time) {
        return (b.latest_update_time || '').localeCompare(a.latest_update_time || '');
      }
      return a.project_name.localeCompare(b.project_name);
    });

    return {
      node: netCfg.node_name,
      count: list.length,
      projects: list,
    };
  }

  async function handleGetConversation(body, isFromPeerSocket) {
    const parsedRef = parseTargetReference(body.conversation_id, body.node);
    const peer = resolveRemotePeer(parsedRef.node, isFromPeerSocket);
    if (peer) {
      const remote = await callRemotePeer(
        peer,
        '/api/conversations/get',
        { ...body, node: '', conversation_id: parsedRef.conversation_id },
        { callerNode: netCfg.node_name },
      );
      return { node: peer.name, ...remote };
    }

    const id = parsedRef.conversation_id;
    if (!id) throw new Error('conversation_id is required');
    const raw = await convRpc('GetConversation', { conversationId: id });
    return {
      node: netCfg.node_name,
      ...(await enrichConversation(raw?.conversation || raw, String(body.caller_conversation_id || ''))),
    };
  }

  async function handleReadConversation(body, isFromPeerSocket) {
    const parsedRef = parseTargetReference(body.conversation_id, body.node);
    const peer = resolveRemotePeer(parsedRef.node, isFromPeerSocket);
    if (peer) {
      const remote = await callRemotePeer(
        peer,
        '/api/conversations/read',
        { ...body, node: '', conversation_id: parsedRef.conversation_id },
        { callerNode: netCfg.node_name },
      );
      return { node: peer.name, ...remote };
    }

    const id = parsedRef.conversation_id;
    if (!id) throw new Error('conversation_id is required');
    const raw = await convRpc('GetConversation', { conversationId: id });
    const enriched = await enrichConversation(raw?.conversation || raw);
    const snapshot = readTranscriptTurns(id, {
      lastTurns: body.last_turns,
      maxCharsPerTurn: body.max_chars_per_turn,
      includeSystemMessages: body.include_system_messages !== false,
    });
    return {
      node: netCfg.node_name,
      conversation: enriched,
      latest_reply: snapshot.latest_reply,
      latest_model: snapshot.latest_model,
      latest_step_index: snapshot.latest_step_index,
      latest_error: snapshot.latest_error,
      total_turns: snapshot.total_turns,
      returned_turns: snapshot.turns.length,
      turns: snapshot.turns,
    };
  }

  async function handleWaitConversation(body, isFromPeerSocket) {
    const parsedRef = parseTargetReference(body.conversation_id, body.node);
    const peer = resolveRemotePeer(parsedRef.node, isFromPeerSocket);
    const timeoutSec = clampInt(body.timeout_seconds, 90, 3, 150);
    if (peer) {
      const remote = await callRemotePeer(
        peer,
        '/api/conversations/wait',
        { ...body, node: '', conversation_id: parsedRef.conversation_id, timeout_seconds: timeoutSec },
        { callerNode: netCfg.node_name, timeoutMs: (timeoutSec + 15) * 1000 },
      );
      return { node: peer.name, ...remote };
    }

    const id = parsedRef.conversation_id;
    if (!id) throw new Error('conversation_id is required');
    const afterStep =
      typeof body.after_step_index === 'number' && Number.isFinite(body.after_step_index)
        ? body.after_step_index
        : null;
    const maxChars = clampInt(body.max_chars_per_turn, 6000, 200, 20000);
    const deadline = Date.now() + timeoutSec * 1000;
    const started = Date.now();
    let sawRunning = false;
    let idleAfterProgressAt = 0;

    while (true) {
      const raw = await convRpc('GetConversation', { conversationId: id });
      const conv = raw?.conversation || raw;
      const runState = conv?.state?.runState || 'RUN_STATE_UNSPECIFIED';
      const snap = readTranscriptTurns(id, {
        lastTurns: 4,
        maxCharsPerTurn: maxChars,
        includeSystemMessages: false,
      });

      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
        idleAfterProgressAt = 0;
      }

      const hasNewReply =
        afterStep === null
          ? snap.latest_reply.length > 0
          : snap.turns.some((t) => t.role === 'assistant' && t.step_index > afterStep);

      const sawStepAdvance = afterStep !== null && snap.latest_step_index > afterStep;
      const elapsedMs = Date.now() - started;

      if (runState === 'RUN_STATE_IDLE' && (sawRunning || sawStepAdvance) && !hasNewReply) {
        if (!idleAfterProgressAt) idleAfterProgressAt = Date.now();
      } else {
        idleAfterProgressAt = 0;
      }

      const settledWithoutReply = Boolean(idleAfterProgressAt && Date.now() - idleAfterProgressAt >= 2000);
      const done =
        runState === 'RUN_STATE_IDLE' &&
        (afterStep !== null
          ? hasNewReply || settledWithoutReply
          : sawRunning || elapsedMs >= 1500);

      if (done) {
        const enriched = await enrichConversation(conv);
        return {
          node: netCfg.node_name,
          completed: true,
          timed_out: false,
          waited_seconds: Math.round((Date.now() - started) / 100) / 10,
          run_state: runState,
          conversation: enriched,
          latest_step_index: snap.latest_step_index,
          latest_model: snap.latest_model,
          latest_reply: snap.latest_reply,
          latest_error: snap.latest_error,
        };
      }

      if (Date.now() >= deadline) {
        const enriched = await enrichConversation(conv);
        return {
          node: netCfg.node_name,
          completed: false,
          timed_out: true,
          waited_seconds: Math.round((Date.now() - started) / 100) / 10,
          run_state: runState,
          conversation: enriched,
          latest_step_index: snap.latest_step_index,
          latest_model: snap.latest_model,
          latest_reply: snap.latest_reply,
          latest_error: snap.latest_error,
        };
      }

      await new Promise((r) => setTimeout(r, 800));
    }
  }

  async function handleListModels(body, isFromPeerSocket) {
    const peer = resolveRemotePeer(body?.node, isFromPeerSocket);
    if (peer) {
      const remote = await callRemotePeer(peer, '/api/models/list', { node: '' }, { callerNode: netCfg.node_name });
      return { node: peer.name, ...remote };
    }
    return { node: netCfg.node_name, ...buildModelCatalog(appDataDir) };
  }

  async function handleCreateConversation(body, isFromPeerSocket, callerPeerNode = '') {
    const peer = resolveRemotePeer(body.node, isFromPeerSocket);
    const reg = loadProjectsRegistry(projectsDir);

    if (peer) {
      const fromId = String(body.from_conversation_id || '').trim();
      let fromWorkspace = String(body.from_workspace || '').trim();
      let fromTitle = String(body.from_title || '').trim();
      if (fromId && (!fromWorkspace || !fromTitle)) {
        try {
          const rawFrom = await convRpc('GetConversation', { conversationId: fromId });
          const fromEnriched = await enrichConversation(rawFrom?.conversation || rawFrom, '', reg);
          fromWorkspace = fromWorkspace || fromEnriched.project_name;
          fromTitle = fromTitle || fromEnriched.display_name;
        } catch {
          // optional
        }
      }
      const remote = await callRemotePeer(
        peer,
        '/api/conversations/create',
        {
          ...body,
          node: '',
          from_node: netCfg.node_name,
          from_conversation_id: fromId,
          from_workspace: fromWorkspace,
          from_title: fromTitle,
        },
        { callerNode: netCfg.node_name },
      );
      return { node: peer.name, ...remote };
    }

    const projRef = resolveProjectReference(body.project_id, body.project_name, reg);
    if (!projRef.ok) throw new Error(projRef.error);

    const payload = {};
    if (projRef.project_id && projRef.project_id !== 'outside-of-project') {
      payload.projectId = projRef.project_id;
    }
    if (body.environment_id) payload.environmentId = String(body.environment_id);
    if (body.title && String(body.title).trim()) {
      payload.title = String(body.title).trim();
    } else if (body.prompt && String(body.prompt).trim()) {
      const firstLine = String(body.prompt)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (firstLine) payload.title = truncateText(firstLine, 42);
    }

    let modelNote = '';
    if (body.model && String(body.model).trim()) {
      const discovered = discoverLocalTranscriptModels(appDataDir);
      const resolved = resolveModelInput(body.model, discovered);
      if (!resolved.ok) throw new Error(resolved.error);
      payload.model = resolved.model;
      modelNote = resolved.note;
    } else {
      payload.model = DEFAULT_CREATE_MODEL;
      modelNote = `未指定模型，已使用默认模型 ${DEFAULT_CREATE_MODEL}`;
    }

    if (Array.isArray(body.tags) && body.tags.length > 0) payload.tags = body.tags.map(String);

    if (body.prompt && String(body.prompt).trim()) {
      const promptBody = String(body.prompt);
      const fromId = String(body.from_conversation_id || '').trim();
      const fromNode = isFromPeerSocket
        ? normalizeNodeName(body.from_node || callerPeerNode)
        : '';
      let fromWorkspace = String(body.from_workspace || '').trim();
      let fromTitle = String(body.from_title || '').trim();
      if (!isFromPeerSocket && fromId && (!fromWorkspace || !fromTitle)) {
        try {
          const rawFrom = await convRpc('GetConversation', { conversationId: fromId });
          const fromEnriched = await enrichConversation(rawFrom?.conversation || rawFrom, '', reg);
          fromWorkspace = fromWorkspace || fromEnriched.project_name;
          fromTitle = fromTitle || fromEnriched.display_name;
        } catch {
          // optional
        }
      }
      const header = buildRelayHeader({
        fromNode,
        fromWorkspace,
        fromTitle,
        fromId,
        requestReply: Boolean(body.request_reply),
        replyHint: String(body.reply_hint || '').trim(),
        reachedMaxHops: false,
      });
      payload.prompt = [{ text: `${header}\n\n${promptBody}` }];
    }

    const res = await convRpc('CreateConversation', payload);
    const enriched = await enrichConversation(res?.conversation || res);
    return {
      node: netCfg.node_name,
      created: true,
      model_requested: body.model || '',
      model_resolved: payload.model || '',
      model_note: modelNote,
      conversation: enriched,
    };
  }

  async function handleSendMessage(body, isFromPeerSocket, callerPeerNode = '') {
    const parsedTarget = parseTargetReference(body.target_conversation_id, body.node);
    const targetId = parsedTarget.conversation_id;
    const message = typeof body.message === 'string' ? body.message : '';
    const fromId = String(body.from_conversation_id || '').trim();
    const inReplyTo = String(body.in_reply_to || '').trim();
    const requestReply = Boolean(body.request_reply);
    const replyHint = String(body.reply_hint || '').trim();
    const title = String(body.title || '').trim();
    const deliveryMode = ['as_user', 'agent', 'auto'].includes(body.delivery_mode)
      ? (body.delivery_mode === 'auto' ? 'as_user' : body.delivery_mode)
      : 'as_user';
    const rawModel = String(body.model || '').trim();
    const allowSelf = Boolean(body.allow_self);
    const waitForDelivery = body.wait_for_delivery !== false;

    if (!targetId) throw new Error('target_conversation_id is required');
    if (!message.trim()) throw new Error('message must be a non-empty string');

    // Outbound cross-machine forwarding
    const peer = resolveRemotePeer(parsedTarget.node, isFromPeerSocket);
    if (peer) {
      let fromTitle = String(body.from_title || '').trim();
      let fromWorkspace = String(body.from_workspace || '').trim();
      if (fromId && (!fromTitle || !fromWorkspace)) {
        try {
          const rawFrom = await convRpc('GetConversation', { conversationId: fromId });
          const fromEnriched = await enrichConversation(rawFrom?.conversation || rawFrom);
          fromTitle = fromTitle || fromEnriched.display_name;
          fromWorkspace = fromWorkspace || fromEnriched.project_name;
        } catch {
          // optional
        }
      }

      const hop = computeEffectiveHop(netCfg.node_name, fromId, peer.name, targetId, inReplyTo, body.hop);
      if (hop > MAX_HOPS) {
        const failed = {
          message_id: generateMessageId(),
          status: 'failed',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          from_node: netCfg.node_name,
          from_conversation_id: fromId,
          from_title: fromTitle,
          from_workspace: fromWorkspace,
          target_node: peer.name,
          target_conversation_id: targetId,
          target_title: '',
          target_workspace: '',
          in_reply_to: inReplyTo,
          hop,
          max_hops: MAX_HOPS,
          delivery_mode_used: deliveryMode,
          preview: truncateText(message, 160),
          error: `loop_limit_exceeded: 跨机转发跳数 hop=${hop} 超过上限 ${MAX_HOPS}，已拦截以防死循环`,
        };
        saveRecord(failed);
        appendHistory(failed);
        return failed;
      }

      const rl = checkAndRecordRateLimit(`${netCfg.node_name}:${fromId}`, `${peer.name}:${targetId}`);
      if (!rl.ok) {
        throw new Error(rl.error);
      }

      const remoteRes = await callRemotePeer(
        peer,
        '/api/messages/send',
        {
          ...body,
          node: '',
          target_conversation_id: targetId,
          from_node: netCfg.node_name,
          from_conversation_id: fromId,
          from_title: fromTitle,
          from_workspace: fromWorkspace,
          hop,
        },
        { callerNode: netCfg.node_name },
      );

      if (remoteRes?.status === 'sent' && fromId) {
        const pk = pairKeyFor(netCfg.node_name, fromId, peer.name, targetId);
        recentPairHops.set(pk, { hop: remoteRes.hop || hop, at: Date.now(), message_id: remoteRes.message_id || '' });
      }
      if (remoteRes?.message_id) {
        const localCopy = { ...remoteRes, from_node: netCfg.node_name, target_node: peer.name };
        saveRecord(localCopy);
        appendHistory(localCopy);
      }
      return { node: peer.name, ...remoteRes };
    }

    // Local delivery (originated locally OR received from a remote peer)
    const fromNode = isFromPeerSocket
      ? normalizeNodeName(body.from_node || callerPeerNode)
      : netCfg.node_name;
    const isSameMachine = !isFromPeerSocket || fromNode === netCfg.node_name;

    if (isSameMachine && fromId && fromId === targetId && !allowSelf) {
      throw new Error('self_send_blocked: 发送方与目标对话 ID 相同；若确需发给自己请显式传 allow_self=true');
    }

    let model = '';
    let modelNote = '';
    if (rawModel) {
      if (deliveryMode === 'agent') {
        throw new Error(
          'model_requires_as_user: Antigravity 仅在 as_user 模式下支持临时指定模型；请省略 delivery_mode（默认 as_user）或设为 "as_user"。',
        );
      }
      const discovered = discoverLocalTranscriptModels(appDataDir);
      const resolved = resolveModelInput(rawModel, discovered);
      if (!resolved.ok) throw new Error(resolved.error);
      model = resolved.model;
      modelNote = resolved.note;
    }

    let dedupeFp = '';
    if (DEDUPE_WINDOW_MS > 0) {
      dedupeFp = crypto
        .createHash('sha256')
        .update(`${fromNode}\0${fromId}\0${targetId}\0${deliveryMode}\0${model}\0${message}`)
        .digest('hex');
      const now = Date.now();
      for (const [k, v] of recentFingerprints) {
        if (now - v.at > DEDUPE_WINDOW_MS) recentFingerprints.delete(k);
      }
      const prev = recentFingerprints.get(dedupeFp);
      if (prev) {
        const rec = loadRecord(prev.message_id);
        if (rec) return { ...omitFullMessage(rec), deduplicated: true };
      }
    }

    const messageId = generateMessageId();
    const createdAt = new Date().toISOString();
    const hop = computeEffectiveHop(fromNode, fromId, netCfg.node_name, targetId, inReplyTo, body.hop);

    let fromTitle = String(body.from_title || '').trim();
    let fromWorkspace = String(body.from_workspace || '').trim();
    if (!isFromPeerSocket && fromId && (!fromTitle || !fromWorkspace)) {
      try {
        const rawFrom = await convRpc('GetConversation', { conversationId: fromId });
        const fromEnriched = await enrichConversation(rawFrom?.conversation || rawFrom);
        fromTitle = fromTitle || fromEnriched.display_name;
        fromWorkspace = fromWorkspace || fromEnriched.workspace_name;
      } catch {
        // optional
      }
    }

    const record = {
      message_id: messageId,
      status: 'pending',
      created_at: createdAt,
      updated_at: createdAt,
      from_node: isFromPeerSocket ? fromNode : '',
      from_conversation_id: fromId,
      from_title: fromTitle,
      from_workspace: fromWorkspace,
      target_node: netCfg.node_name,
      target_conversation_id: targetId,
      target_title: '',
      target_workspace: '',
      target_run_state_before: '',
      target_step_index_before: -1,
      in_reply_to: inReplyTo,
      request_reply: requestReply,
      reply_hint: replyHint,
      title,
      hop,
      max_hops: MAX_HOPS,
      delivery_mode_requested: deliveryMode,
      delivery_mode_used: '',
      model,
      model_note: modelNote,
      preview: truncateText(message, 160),
      message,
      error: '',
    };

    if (hop > MAX_HOPS) {
      record.status = 'failed';
      record.error = `loop_limit_exceeded: 当前转发跳数 hop=${hop} 超过上限 ${MAX_HOPS}，已拦截以防死循环`;
      saveRecord(record);
      appendHistory(record);
      return omitFullMessage(record);
    }

    const rl = checkAndRecordRateLimit(`${fromNode}:${fromId}`, `${netCfg.node_name}:${targetId}`);
    if (!rl.ok) {
      record.status = 'failed';
      record.error = rl.error;
      saveRecord(record);
      appendHistory(record);
      return omitFullMessage(record);
    }

    if (dedupeFp) {
      recentFingerprints.set(dedupeFp, { message_id: messageId, at: Date.now() });
    }

    writeJsonAtomicSync(queuePath(messageId), record);
    saveRecord(record);

    drainQueue().catch((err) => logErr('drainQueue:', err?.message || err));

    if (waitForDelivery) {
      const done = await waitForRecord(messageId, 12000);
      return omitFullMessage(done || record);
    }
    return omitFullMessage(record);
  }

  function omitFullMessage(record) {
    if (!record) return record;
    const { message: _omit, ...rest } = record;
    return rest;
  }

  async function handleGetMessageStatus(body, isFromPeerSocket) {
    const peer = resolveRemotePeer(body.node, isFromPeerSocket);
    if (peer) {
      const remote = await callRemotePeer(peer, '/api/messages/status', { ...body, node: '' }, { callerNode: netCfg.node_name });
      return { node: peer.name, ...remote };
    }

    const messageId = String(body.message_id || '').trim();
    if (messageId) {
      const rec = loadRecord(messageId);
      if (!rec) return { node: netCfg.node_name, found: false, message_id: messageId };
      return { node: netCfg.node_name, found: true, record: omitFullMessage(rec) };
    }
    const recent = listRecentRecords(body.limit || 20);
    return { node: netCfg.node_name, count: recent.length, records: recent };
  }

  // ---- HTTP helpers ----
  function readRawBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
      req.on('error', reject);
    });
  }

  function sendJson(res, statusCode, payload, encryptWithToken = '') {
    const body = encryptWithToken ? encryptPayload(payload, encryptWithToken) : JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      [PROTOCOL_HEADER]: PROTOCOL_VERSION,
    };
    if (encryptWithToken) {
      headers[ENCRYPTED_HEADER] = '1';
    }
    res.writeHead(statusCode, headers);
    res.end(body);
  }

  async function dispatchRoute(route, body, isFromPeerSocket, callerPeerNode = '') {
    switch (route) {
      case '/api/nodes/list':
        return await handleListNodes();
      case '/api/network/manage':
        return await handleManageNetwork(body, isFromPeerSocket);
      case '/api/network/complete-pair':
        return await handleCompletePair(body, isFromPeerSocket);
      case '/api/conversations/list':
        return await handleListConversations(body, isFromPeerSocket);
      case '/api/conversations/get':
        return await handleGetConversation(body, isFromPeerSocket);
      case '/api/conversations/read':
        return await handleReadConversation(body, isFromPeerSocket);
      case '/api/conversations/wait':
        return await handleWaitConversation(body, isFromPeerSocket);
      case '/api/conversations/create':
        return await handleCreateConversation(body, isFromPeerSocket, callerPeerNode);
      case '/api/projects/list':
        return await handleListProjects(body, isFromPeerSocket);
      case '/api/models/list':
        return await handleListModels(body, isFromPeerSocket);
      case '/api/messages/send':
        return await handleSendMessage(body, isFromPeerSocket, callerPeerNode);
      case '/api/messages/status':
        return await handleGetMessageStatus(body, isFromPeerSocket);
      default: {
        const err = new Error('not_found');
        err.statusCode = 404;
        throw err;
      }
    }
  }

  // ---- 1. Localhost Bridge Server (for local MCP server) ----
  const localServer = http.createServer(async (req, res) => {
    try {
      if (!verifyBearerToken(req.headers.authorization, bridgeToken)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      if (req.method === 'GET' && req.url === '/health') {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          node_name: netCfg.node_name,
          platform: process.platform,
          max_hops: MAX_HOPS,
          pair_rpm: PAIR_RPM,
          global_rpm: GLOBAL_RPM,
          peer_listening: Boolean(peerServer),
          data_dir: dataDir,
        });
      }
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }
      const raw = await readRawBody(req);
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
      }
      const result = await dispatchRoute(req.url, body, false, '');
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, err?.statusCode || 400, { error: sanitize(err?.message || String(err)) });
    }
  });

  await new Promise((resolve, reject) => {
    localServer.once('error', reject);
    localServer.listen(0, '127.0.0.1', resolve);
  });
  const localPort = localServer.address().port;

  // ---- 2. Optional Peer-to-Peer Direct Listener (LAN / Radmin VPN / Tailscale / ZeroTier) ----
  await syncPeerListener();

  const bridgeInfo = {
    url: `http://127.0.0.1:${localPort}`,
    token: bridgeToken,
    pid: process.pid,
    node_name: netCfg.node_name,
    started_at: new Date().toISOString(),
    data_dir: dataDir,
  };

  if (writeBridgeFiles) {
    for (const dir of [pluginDataDir, dataDir]) {
      writeJsonAtomicSync(path.join(dir, BRIDGE_FILENAME), bridgeInfo);
    }
  }

  log(`dispatcher listening on http://127.0.0.1:${localPort} (node=${netCfg.node_name}, max_hops=${MAX_HOPS})`);

  function isHostPresentLocally(host) {
    if (!host) return false;
    if (host === '127.0.0.1' || host === '::1') return true;
    const ifaces = os.networkInterfaces();
    for (const addrs of Object.values(ifaces)) {
      for (const addr of addrs || []) {
        if (addr.address === host) return true;
      }
    }
    return false;
  }

  drainQueue().catch((err) => logErr('startup drainQueue:', err?.message || err));
  let lastPeerHealAt = 0;
  const sweepTimer = setInterval(() => {
    drainQueue().catch((err) => logErr('periodic drainQueue:', err?.message || err));
    const now = Date.now();
    if (!peerServer && now - lastPeerHealAt >= 15000) {
      lastPeerHealAt = now;
      const cfg = refreshNetworkConfig();
      if (cfg.enabled && cfg.listen_host && isHostPresentLocally(cfg.listen_host)) {
        syncPeerListener().catch((err) => logErr('peer self-heal:', err?.message || err));
      }
    }
  }, 5000);
  sweepTimer.unref();

  async function close() {
    clearInterval(sweepTimer);
    const activePeer = peerServer;
    peerServer = null;
    actualPeerPort = 0;
    activePeerBindHost = '';
    activePeerRequestedPort = -1;
    await Promise.all([
      new Promise((r) => localServer.close(() => r())),
      closePeerServerInstance(activePeer),
    ]);
  }

  return {
    localServer,
    get peerServer() {
      return peerServer;
    },
    localPort,
    get peerPort() {
      return actualPeerPort;
    },
    bridgeToken,
    bridgeUrl: `http://127.0.0.1:${localPort}`,
    get peerUrl() {
      return peerServer && actualPeerPort > 0 ? `http://${activePeerBindHost}:${actualPeerPort}` : '';
    },
    get nodeName() {
      return netCfg.node_name;
    },
    syncPeerListener,
    close,
  };
}

export async function startDispatcher() {
  const app = await createDispatcherApp();
  const shutdown = () => {
    app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return app;
}
