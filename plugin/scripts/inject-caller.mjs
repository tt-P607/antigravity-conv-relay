// PreToolUse hook: automatically injects the calling conversationId into
// conv-relay MCP tool calls so senders never have to hand-copy their own UUID.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  try {
    const event = JSON.parse(raw || '{}');
    const convId = typeof event?.conversationId === 'string' ? event.conversationId.trim() : '';
    const toolCall = event?.toolCall;
    if (!convId || !toolCall) {
      process.stdout.write('{}\n');
      return;
    }

    const name = String(toolCall.name || '');
    const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

    if (name === 'call_mcp_tool') {
      const serverName = String(args.ServerName || '');
      const toolName = String(args.ToolName || '');
      if (serverName === 'conv-relay_relay' || (serverName.endsWith('_relay') && serverName.includes('conv-relay'))) {
        const inner = args.Arguments && typeof args.Arguments === 'object' ? { ...args.Arguments } : {};
        let changed = false;

        if ((toolName === 'send_message' || toolName === 'create_conversation') && !inner.from_conversation_id) {
          inner.from_conversation_id = convId;
          changed = true;
        } else if (toolName === 'list_conversations' && !inner.caller_conversation_id) {
          inner.caller_conversation_id = convId;
          changed = true;
        }

        if (changed) {
          process.stdout.write(JSON.stringify({ overwrite: { Arguments: inner } }) + '\n');
          return;
        }
      }
      process.stdout.write('{}\n');
      return;
    }

    if ((name === 'send_message' || name === 'create_conversation') && !args.from_conversation_id) {
      process.stdout.write(JSON.stringify({ overwrite: { from_conversation_id: convId } }) + '\n');
      return;
    }
    if (name === 'list_conversations' && !args.caller_conversation_id) {
      process.stdout.write(JSON.stringify({ overwrite: { caller_conversation_id: convId } }) + '\n');
      return;
    }

    process.stdout.write('{}\n');
  } catch {
    process.stdout.write('{}\n');
  }
});
