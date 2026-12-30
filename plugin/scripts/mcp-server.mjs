import readline from 'node:readline';
import { bridgePathCandidates, readJsonSafeSync } from './shared.mjs';

const SERVER_INFO = {
  name: 'conv-relay',
  version: '1.0.0',
};

const SERVER_INSTRUCTIONS = [
  'Conversation Relay connects independent Antigravity App conversations across workspaces on this machine and optionally across peered machines over LAN/VPN.',
  'Workflow: call list_nodes to inspect online machines (optional), manage_network to inspect/auto-configure/pair cross-machine networking without CLI commands or plugin restarts, list_projects / list_conversations to find targets, read_conversation to inspect replies, send_message or create_conversation (defaults to gemini-helium-high) with optional model selection, and wait_conversation to fetch finished replies directly.',
  'All conversation tools accept an optional `node` parameter to operate on a configured remote peer machine (omit for local). Cross-machine send_message also accepts "<node>:<conversation_id>" directly.',
  'Only pass request_reply=true when you explicitly want the recipient to wake you up asynchronously later via send_message.',
].join('\n');

const NODE_PROP = {
  type: 'string',
  description:
    'Optional remote peer node name (from list_nodes) to run this operation on another connected machine. Omit for the local machine.',
};

const TOOLS = [
  {
    name: 'list_nodes',
    description:
      'List the local machine node and all configured remote peer machines with live online status and latency.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'manage_network',
    description:
      'Local-only cross-machine setup & pairing manager (live hot-reload without restarting the plugin). Use "inspect" to detect OS, VPN/LAN interfaces, and exact install links; "vpn_room" to auto-generate, persistently remember locally, or recall the standardized Radmin VPN private room name & strong password for adding future machines; "init" to auto-bind a private/VPN IP, hot-start the peer listener, and generate a 1-paste bidirectional pairing code; "pair" to consume a pairing code from another computer (auto-initializing this machine and completing reverse pairing in one step); "create_pairing_code", "remove_peer", or "disable".',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'vpn_room', 'init', 'create_pairing_code', 'pair', 'remove_peer', 'disable'],
          description:
            'Network management action: "inspect" (detect OS/interfaces/VPN status), "vpn_room" (get/auto-generate/save standardized local VPN room name & password so future conversations remember it), "init" (enable/update local peer listener and issue pairing code), "create_pairing_code" (issue fresh 10-minute 1-paste pairing code), "pair" (pair with another computer via pairing_code or manual peer_url/peer_token), "remove_peer", or "disable".',
        },
        room_name: {
          type: 'string',
          description: 'For action="vpn_room": optional existing VPN room name to save locally alongside room_password.',
        },
        room_password: {
          type: 'string',
          description: 'For action="vpn_room": optional existing VPN room password to save locally alongside room_name.',
        },
        regenerate: {
          type: 'boolean',
          description: 'For action="vpn_room": set true to generate a brand-new room name and strong password replacing the saved one.',
        },
        node_name: {
          type: 'string',
          description: 'Optional local node name (for init / pair auto-init; defaults to sanitized hostname).',
        },
        listen_host: {
          type: 'string',
          description: 'Optional local private/VPN IP to bind (for init / pair auto-init; auto-detected when omitted).',
        },
        listen_port: {
          type: 'integer',
          description: 'Optional TCP port for peer listener (default 19420).',
          minimum: 0,
          maximum: 65535,
        },
        allow_remote_write: {
          type: 'boolean',
          description: 'Whether paired remote computers may send messages / create conversations on this machine (default true).',
        },
        rotate_token: {
          type: 'boolean',
          description: 'Force regenerating this machine peer access token during init (default false).',
        },
        pairing_code: {
          type: 'string',
          description: 'For action="pair": the conv-relay-pair:v1:... pairing code copied from the other computer.',
        },
        peer_name: {
          type: 'string',
          description: 'For action="pair" or "remove_peer": remote node name (optional override when using pairing_code).',
        },
        peer_url: {
          type: 'string',
          description: 'For manual action="pair" without pairing_code: remote peer URL (e.g. "http://26.x.x.x:19420").',
        },
        peer_token: {
          type: 'string',
          description: 'For manual action="pair" without pairing_code: remote peer Bearer token.',
        },
        description: {
          type: 'string',
          description: 'Optional human note for the remote peer (e.g. "Office desktop").',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'list_conversations',
    description:
      'List active Antigravity conversations with real custom project names, workspace folder paths, titles/summaries, and current run state.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        query: {
          type: 'string',
          description: 'Optional keyword filter matching title, summary, project name, folder path, or conversation ID.',
        },
        project_id: {
          type: 'string',
          description: 'Optional projectId filter to return only conversations in that project.',
        },
        project_name: {
          type: 'string',
          description: 'Optional custom project/workspace name (e.g. "backend-api") or folder keyword to filter by project.',
        },
        page_size: {
          type: 'integer',
          description: 'Maximum results to return (default 25, max 100).',
          minimum: 1,
          maximum: 100,
        },
        include_archived: {
          type: 'boolean',
          description: 'Whether to include archived conversations (default false).',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional metadata tags filter.',
        },
        page_token: {
          type: 'string',
          description: 'Pagination token returned by a previous list_conversations call.',
        },
        caller_conversation_id: {
          type: 'string',
          description: 'Optional current conversation ID (auto-injected by plugin hook) used to mark is_current.',
        },
      },
    },
  },
  {
    name: 'list_projects',
    description:
      'List all real Antigravity workspace projects (custom project names, all attached folders, and projects with 0 conversations).',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        query: {
          type: 'string',
          description: 'Optional keyword filter matching custom project name, folder path, or project_id.',
        },
        include_archived: {
          type: 'boolean',
          description: 'Whether to include archived conversations in counts (default false).',
        },
        include_sidecars: {
          type: 'boolean',
          description: 'Whether to include internal sidecar projects (default false).',
        },
      },
    },
  },
  {
    name: 'list_models',
    description:
      'List verified concrete official Antigravity model IDs (Gemini Neon/Carbon/Helium/Hydrogen, Claude Opus 5.5/Sonnet 5.5, Orchestrator) and any newer model IDs automatically discovered from conversation history.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
      },
    },
  },
  {
    name: 'get_conversation',
    description:
      'Get a single conversation metadata, readable workspace paths, annotations, and live run_state (IDLE / RUNNING / CANCELLING).',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        conversation_id: {
          type: 'string',
          description: 'Target conversation UUID (or "<node>:<uuid>" for a remote peer).',
        },
      },
      required: ['conversation_id'],
    },
  },
  {
    name: 'read_conversation',
    description:
      'Read recent messages and the latest assistant reply from another conversation without interrupting it.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        conversation_id: {
          type: 'string',
          description: 'Target conversation UUID (or "<node>:<uuid>").',
        },
        last_turns: {
          type: 'integer',
          description: 'Number of recent message turns to return (default 6, max 30).',
          minimum: 1,
          maximum: 30,
        },
        max_chars_per_turn: {
          type: 'integer',
          description: 'Maximum characters per turn before truncation (default 4000, max 20000).',
          minimum: 200,
          maximum: 20000,
        },
        include_system_messages: {
          type: 'boolean',
          description: 'Whether to include incoming agent-mode messages alongside user/assistant turns (default true).',
        },
      },
      required: ['conversation_id'],
    },
  },
  {
    name: 'wait_conversation',
    description:
      'Wait until a target conversation finishes running (returns to IDLE) and directly return its latest reply. Pass after_step_index (from send_message target_step_index_before) to guarantee waiting for the new turn.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        conversation_id: {
          type: 'string',
          description: 'Target conversation UUID (or "<node>:<uuid>").',
        },
        timeout_seconds: {
          type: 'integer',
          description: 'Max seconds to wait before returning current state (default 90, range 3–150).',
          minimum: 3,
          maximum: 150,
        },
        after_step_index: {
          type: 'integer',
          description: 'Optional step_index watermark (e.g. target_step_index_before returned by send_message) so wait_conversation waits for a newer assistant reply.',
        },
        max_chars_per_turn: {
          type: 'integer',
          description: 'Maximum characters for returned latest_reply (default 6000, max 20000).',
          minimum: 200,
          maximum: 20000,
        },
      },
      required: ['conversation_id'],
    },
  },
  {
    name: 'send_message',
    description:
      'Send a message to another independent conversation (same workspace, different workspace, or a peered machine), waking it up if idle or queuing if running. Prepends a unified single-line [跨对话 AI 消息 | 来源: ...] header. Returns target_step_index_before for wait_conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        target_conversation_id: {
          type: 'string',
          description: 'Recipient conversation UUID, or "<node>:<uuid>" when targeting a peered machine.',
        },
        message: {
          type: 'string',
          description: 'Message body to deliver (a unified single-line origin header is automatically prepended).',
        },
        title: {
          type: 'string',
          description: 'Optional short notification title for agent-mode delivery.',
        },
        from_conversation_id: {
          type: 'string',
          description: 'Sender conversation UUID. Usually auto-filled by plugin hook.',
        },
        request_reply: {
          type: 'boolean',
          description: 'Optional (default false). Set true only when you want the recipient to wake you up asynchronously later via send_message; adds Reply-To to the single-line header.',
        },
        reply_hint: {
          type: 'string',
          description: 'Optional short callback instruction (implies request_reply=true), appended inside the single-line header.',
        },
        in_reply_to: {
          type: 'string',
          description: 'Optional previous message_id when replying to an async callback.',
        },
        delivery_mode: {
          type: 'string',
          enum: ['as_user', 'agent'],
          description:
            'Delivery mode: "as_user" (default: preserves full message bubble in target chat history and keeps the target conversation existing model when model is omitted) or "agent" (system notification turn; cannot override model).',
        },
        model: {
          type: 'string',
          description:
            'Optional concrete model ID to switch to for this turn (e.g. "gemini-4-neon-xhigh", "gemini-4-carbon-high", "gemini-helium-low", "gemini-4-hydrogen-high", "claude-opus-5-5-high", "claude-sonnet-5-5-high", "gemini-pro-orchestrator", or shorthands like "neon xhigh" / "he high" / "opus high"). Omit to keep the target conversation existing model unchanged.',
        },
        allow_self: {
          type: 'boolean',
          description: 'Allow sending to your own conversation (default false).',
        },
        wait_for_delivery: {
          type: 'boolean',
          description: 'Wait until the dispatcher completes enqueue & delivery (default true).',
        },
      },
      required: ['target_conversation_id', 'message'],
    },
  },
  {
    name: 'get_message_status',
    description:
      'Check delivery status (pending / sent / failed and error details) for a specific message_id, or list recent relay deliveries when message_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        message_id: {
          type: 'string',
          description: 'Optional message_id returned by send_message. Omit to list recent deliveries.',
        },
        limit: {
          type: 'integer',
          description: 'Number of recent records to return when message_id is omitted (default 20, max 100).',
          minimum: 1,
          maximum: 100,
        },
      },
    },
  },
  {
    name: 'create_conversation',
    description:
      'Create a new top-level conversation in a specified project (or outside-of-project) on the local or a peered machine, and optionally send an initial task prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        node: NODE_PROP,
        project_id: {
          type: 'string',
          description: 'Optional target project_id (UUID). Omit if using project_name or creating outside-of-project.',
        },
        project_name: {
          type: 'string',
          description: 'Optional custom project/workspace name (e.g. "backend-api", "frontend-web") or unique folder keyword; automatically resolved to project_id.',
        },
        environment_id: {
          type: 'string',
          description: 'Optional execution environment ID within project_id.',
        },
        title: {
          type: 'string',
          description: 'Optional human-visible conversation title (auto-derived from prompt first line when omitted).',
        },
        model: {
          type: 'string',
          description:
            'Optional concrete model ID or shorthand (defaults to "gemini-helium-high" when omitted; e.g. "gemini-4-neon-xhigh", "gemini-4-carbon-high", "claude-opus-5-5-high", "claude-sonnet-5-5-high", "gemini-pro-orchestrator"). Call list_models to see all verified concrete IDs.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags attached to conversation metadata.',
        },
        prompt: {
          type: 'string',
          description: 'Optional initial task prompt sent immediately on creation (automatically prefixed with a unified single-line [跨对话 AI 消息 | 来源: ...] header).',
        },
        from_conversation_id: {
          type: 'string',
          description: 'Optional initiating conversation ID (auto-filled by hook; used to populate the single-line origin header).',
        },
        request_reply: {
          type: 'boolean',
          description: 'Optional (default false). Set true only if you want the new conversation to send an async callback message back to the initiating conversation upon completion.',
        },
        reply_hint: {
          type: 'string',
          description: 'Optional short callback instruction (implies request_reply=true).',
        },
      },
    },
  },
];

const TOOL_ROUTES = {
  list_nodes: '/api/nodes/list',
  manage_network: '/api/network/manage',
  list_conversations: '/api/conversations/list',
  list_projects: '/api/projects/list',
  list_models: '/api/models/list',
  get_conversation: '/api/conversations/get',
  read_conversation: '/api/conversations/read',
  wait_conversation: '/api/conversations/wait',
  send_message: '/api/messages/send',
  get_message_status: '/api/messages/status',
  create_conversation: '/api/conversations/create',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readBridgeConfig() {
  for (const candidate of bridgePathCandidates()) {
    const cfg = readJsonSafeSync(candidate);
    if (cfg && typeof cfg.url === 'string' && typeof cfg.token === 'string') {
      return cfg;
    }
  }
  return null;
}

async function callDispatcher(route, args) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const cfg = readBridgeConfig();
    if (!cfg) {
      lastErr = new Error(
        'Conversation Relay 后台转发器未运行。请确认正在使用 Antigravity App（桌面端）且已在 Plugins > Installed 中启用 Conversation Relay 插件。',
      );
      await sleep(400);
      continue;
    }

    try {
      const res = await fetch(`${cfg.url}${route}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.token}`,
        },
        body: JSON.stringify(args ?? {}),
      });
      const text = await res.text();
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { raw: text };
      }
      if (!res.ok) {
        if (res.status === 401 && attempt < 3) {
          await sleep(400);
          continue;
        }
        throw new Error(parsed?.error || `Dispatcher HTTP ${res.status}`);
      }
      return parsed;
    } catch (err) {
      lastErr = err;
      if (attempt < 3 && (err?.cause?.code === 'ECONNREFUSED' || err?.name === 'TypeError')) {
        await sleep(500);
        continue;
      }
      break;
    }
  }
  throw lastErr || new Error('无法连接到 Conversation Relay 后台转发器');
}

function writeResponse(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleRequest(req) {
  const { id, method, params } = req;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientVersion = typeof params?.protocolVersion === 'string'
        ? params.protocolVersion
        : '2025-03-26';
      return writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        },
      });
    }

    if (method === 'ping') {
      return writeResponse({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const route = TOOL_ROUTES[toolName];
      if (!route) {
        return writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${toolName}` }) }],
            isError: true,
          },
        });
      }

      try {
        const data = await callDispatcher(route, toolArgs);
        const isFailure = toolName === 'send_message' && data?.status === 'failed';
        return writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            isError: Boolean(isFailure),
          },
        });
      } catch (err) {
        return writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ error: err?.message || String(err) }, null, 2) }],
            isError: true,
          },
        });
      }
    }

    return writeResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    return writeResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || 'Internal error' },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRequest(req).catch((err) => {
    console.error('[conv-relay/mcp] unhandled error:', err?.message || err);
  });
});
