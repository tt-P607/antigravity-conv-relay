import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clampInt,
  createRedactor,
  decodeFileUri,
  formatWorkspaceSummary,
  generateMessageId,
  loadProjectsRegistry,
  readJsonSafeSync,
  truncateText,
  writeJsonAtomicSync,
} from '../plugin/scripts/shared.mjs';

test('decodeFileUri decodes Chinese and encoded paths safely', () => {
  const p = decodeFileUri('file:///C:/Users/demo/%E6%B5%8B%E8%AF%95%26%E9%A1%B9%E7%9B%AE');
  assert.ok(p.includes('测试&项目'));
  assert.equal(decodeFileUri('plain/path'), 'plain/path');
  assert.equal(decodeFileUri(''), '');
});

test('formatWorkspaceSummary hides synthetic-workspace and labels outside-of-project', () => {
  assert.equal(formatWorkspaceSummary(['/tmp/synthetic-workspace'], 'outside-of-project'), '无项目(全局)');
  assert.equal(formatWorkspaceSummary(['/work/backend-api', '/work/frontend-web'], 'proj-1'), 'backend-api, frontend-web');
  assert.equal(formatWorkspaceSummary([], 'abcdef123456'), 'project:abcdef12');
});

test('createRedactor strips secrets and auth/csrf headers', () => {
  const redact = createRedactor(['super_secret_token_123456']);
  const out = redact(
    'token=super_secret_token_123456 x-antigravity-csrf-token: abcdef999 Authorization: Bearer xyz123',
  );
  assert.ok(!out.includes('super_secret_token_123456'));
  assert.ok(!out.includes('abcdef999'));
  assert.ok(!out.includes('xyz123'));
  assert.ok(out.includes('<REDACTED>'));
});

test('writeJsonAtomicSync and loadProjectsRegistry parse multi-folder & sidecar projects', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-relay-shared-'));
  try {
    const p1 = path.join(tmp, 'proj-a.json');
    writeJsonAtomicSync(p1, {
      id: 'proj-a',
      name: 'Backend-Hub',
      projectResources: {
        resources: [
          { folderUri: 'file:///C:/work/api-core' },
          { gitFolder: { folderUri: 'file:///C:/work/api-sdk' } },
        ],
      },
    });
    writeJsonAtomicSync(path.join(tmp, 'proj-sidecar.json'), {
      id: 'proj-sidecar',
      name: 'conv-relay/dispatcher',
      sidecar: { sidecarId: 'conv-relay/dispatcher' },
    });

    const parsed = readJsonSafeSync(p1);
    assert.equal(parsed.name, 'Backend-Hub');

    const reg = loadProjectsRegistry(tmp);
    assert.equal(reg.get('proj-a').project_name, 'Backend-Hub');
    assert.equal(reg.get('proj-a').workspace_paths.length, 2);
    assert.equal(reg.get('proj-a').is_sidecar, false);
    assert.equal(reg.get('proj-sidecar').is_sidecar, true);
    assert.equal(reg.get('outside-of-project').project_name, '无项目(全局)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('utility helpers clampInt, truncateText, generateMessageId', () => {
  assert.equal(clampInt('999', 10, 1, 100), 100);
  assert.equal(clampInt('bad', 10, 1, 100), 10);
  assert.equal(truncateText('a   b   c   d', 5), 'a b …');
  assert.match(generateMessageId(), /^msg_\d{8}_\d{6}_[0-9a-f]{8}$/);
});
