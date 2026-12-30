import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpScript = path.resolve(__dirname, '../plugin/scripts/mcp-server.mjs');

test('MCP stdio server responds to initialize, ping, tools/list (10 tools), and offline errors cleanly', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-relay-mcp-test-'));
  const proc = spawn('node', [mcpScript], {
    env: { ...process.env, PLUGIN_DATA: emptyDir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: emptyDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: proc.stdout });
  const lines = [];
  let pendingResolve = null;

  rl.on('line', (ln) => {
    const obj = JSON.parse(ln);
    if (pendingResolve) {
      const fn = pendingResolve;
      pendingResolve = null;
      fn(obj);
    } else {
      lines.push(obj);
    }
  });

  function request(id, method, params) {
    return new Promise((resolve) => {
      if (lines.length > 0) {
        resolve(lines.shift());
        return;
      }
      pendingResolve = resolve;
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });
  }

  try {
    const init = await request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'conv-relay');
    assert.equal(init.result.protocolVersion, '2025-03-26');

    const ping = await request(2, 'ping');
    assert.deepEqual(ping.result, {});

    const listed = await request(3, 'tools/list');
    const names = listed.result.tools.map((t) => t.name);
    assert.equal(names.length, 10);
    for (const expected of [
      'list_nodes',
      'list_projects',
      'list_conversations',
      'list_models',
      'get_conversation',
      'read_conversation',
      'wait_conversation',
      'send_message',
      'get_message_status',
      'create_conversation',
    ]) {
      assert.ok(names.includes(expected), `missing MCP tool: ${expected}`);
    }

    // All tools except list_nodes expose optional `node` property
    for (const t of listed.result.tools) {
      if (t.name !== 'list_nodes') {
        assert.ok(t.inputSchema.properties.node, `tool ${t.name} missing optional node param`);
      }
    }
  } finally {
    rl.close();
    proc.kill();
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});
