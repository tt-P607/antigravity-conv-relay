import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hookScript = path.resolve(__dirname, '../plugin/scripts/inject-caller.mjs');

function runHook(payload) {
  const out = execFileSync('node', [hookScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 5000,
  });
  return JSON.parse(out);
}

test('inject-caller injects from_conversation_id into send_message and create_conversation', () => {
  const res = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'aaaa-bbbb-cccc',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'conv-relay_relay',
        ToolName: 'send_message',
        Arguments: { target_conversation_id: 'dddd-eeee', message: 'hi' },
      },
    },
  });
  assert.equal(res.overwrite.Arguments.from_conversation_id, 'aaaa-bbbb-cccc');

  const resCreate = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'aaaa-bbbb-cccc',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'conv-relay_relay',
        ToolName: 'create_conversation',
        Arguments: { project_name: 'backend-api', prompt: 'check tests' },
      },
    },
  });
  assert.equal(resCreate.overwrite.Arguments.from_conversation_id, 'aaaa-bbbb-cccc');
});

test('inject-caller preserves explicit caller ID and ignores unrelated MCP servers', () => {
  const explicit = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'aaaa-bbbb',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'conv-relay_relay',
        ToolName: 'send_message',
        Arguments: { from_conversation_id: 'custom-id', target_conversation_id: 'xxxx', message: 'hi' },
      },
    },
  });
  assert.deepEqual(explicit, {});

  const unrelated = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'aaaa-bbbb',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'other_server',
        ToolName: 'send_message',
        Arguments: { target_conversation_id: 'xxxx', message: 'hi' },
      },
    },
  });
  assert.deepEqual(unrelated, {});
});
