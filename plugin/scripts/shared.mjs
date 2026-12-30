import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_NAME = 'conv-relay';
export const SIDECAR_FOLDER = 'dispatcher';
export const BRIDGE_FILENAME = 'bridge.json';

export function resolveAppDataDir() {
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function resolveProjectsConfigDir() {
  if (process.env.CONV_RELAY_PROJECTS_DIR) {
    return path.resolve(process.env.CONV_RELAY_PROJECTS_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'projects');
}

/**
 * Read Antigravity's local project definitions (~/.gemini/config/projects/*.json)
 * to obtain user-defined project names and all configured workspace folders.
 */
export function loadProjectsRegistry(dir = resolveProjectsConfigDir()) {
  const map = new Map();
  if (!fs.existsSync(dir)) return map;

  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return map;
  }

  for (const file of files) {
    const data = readJsonSafeSync(path.join(dir, file));
    if (!data || typeof data !== 'object') continue;
    const id = String(data.id || path.basename(file, '.json')).trim();
    if (!id) continue;

    const resources = data?.projectResources?.resources || [];
    const folderPaths = [];
    for (const res of resources) {
      const uri =
        res?.folderUri ||
        res?.gitFolder?.folderUri ||
        res?.sshFolder?.folderUri ||
        '';
      const decoded = decodeFileUri(uri);
      if (decoded && !folderPaths.includes(decoded)) {
        folderPaths.push(decoded);
      }
    }

    const isSidecar = Boolean(data.sidecar && data.sidecar.sidecarId);
    const rawName = String(data.name || '').trim();
    const displayName =
      id === 'outside-of-project'
        ? '无项目(全局)'
        : rawName || formatWorkspaceSummary(folderPaths, id);

    map.set(id, {
      project_id: id,
      project_name: displayName,
      raw_name: rawName,
      workspace_paths: folderPaths,
      is_sidecar: isSidecar,
      sidecar_id: data?.sidecar?.sidecarId || '',
      updated_at: data.updatedAt || '',
    });
  }

  if (!map.has('outside-of-project')) {
    map.set('outside-of-project', {
      project_id: 'outside-of-project',
      project_name: '无项目(全局)',
      raw_name: 'Outside of Project',
      workspace_paths: [],
      is_sidecar: false,
      sidecar_id: '',
      updated_at: '',
    });
  }
  return map;
}

export function resolvePluginDataDir() {
  if (process.env.PLUGIN_DATA) {
    return path.resolve(process.env.PLUGIN_DATA);
  }
  return path.join(resolveAppDataDir(), 'plugin_data', PLUGIN_NAME);
}

export function resolveDispatcherDataDir() {
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  }
  return path.join(
    resolveAppDataDir(),
    'sidecar_data',
    PLUGIN_NAME,
    SIDECAR_FOLDER,
    'data',
  );
}

export function bridgePathCandidates() {
  const seen = new Set();
  const list = [];
  for (const dir of [resolvePluginDataDir(), resolveDispatcherDataDir()]) {
    const p = path.join(dir, BRIDGE_FILENAME);
    if (!seen.has(p)) {
      seen.add(p);
      list.push(p);
    }
  }
  return list;
}

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeJsonAtomicSync(filePath, data) {
  ensureDirSync(path.dirname(filePath));
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

export function readJsonSafeSync(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function decodeFileUri(uri) {
  if (typeof uri !== 'string' || !uri) return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    try {
      return decodeURIComponent(uri.replace(/^file:\/\/\/?/, ''));
    } catch {
      return uri;
    }
  }
}

export function formatWorkspaceSummary(workspacePaths, projectId) {
  if (projectId === 'outside-of-project') {
    return '无项目(全局)';
  }
  if (Array.isArray(workspacePaths) && workspacePaths.length > 0) {
    const names = workspacePaths
      .map((p) => path.basename(p.replace(/[\\/]+$/, '')) || p)
      .filter((n) => n && n !== 'synthetic-workspace');
    if (names.length > 0) {
      return names.join(', ');
    }
  }
  if (!projectId) {
    return '无项目(全局)';
  }
  return `project:${projectId.slice(0, 8)}`;
}

export function createRedactor(secrets = []) {
  const active = secrets.filter((s) => typeof s === 'string' && s.length >= 6);
  return function sanitize(text) {
    let out = String(text ?? '');
    for (const secret of active) {
      out = out.split(secret).join('<REDACTED>');
    }
    out = out.replace(/(x-(?:antigravity|codeium)-csrf-token\s*[:=]\s*)[^\s"',}]+/gi, '$1<REDACTED>');
    out = out.replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"',}]+/gi, '$1<REDACTED>');
    return out;
  };
}

export function generateMessageId() {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    '_',
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  return `msg_${stamp}_${crypto.randomBytes(4).toString('hex')}`;
}

export function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function truncateText(text, maxLen = 160) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + '…';
}
