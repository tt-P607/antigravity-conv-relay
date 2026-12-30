# Antigravity Conversation Relay (`conv-relay`)

English | [简体中文](./README.md)

A zero-dependency global plugin for **Google Antigravity App (Desktop)** that enables independent top-level conversations to discover, read, message, wake up, and spawn tasks across **workspaces** and **peered machines**.

---

## Highlights

- **Real Project & Conversation Discovery**: Reads Antigravity's local project definitions to surface custom project names, all attached workspace folders, and empty projects (while hiding internal sidecar projects).
- **Local & Multi-Machine Direct Peer Collaboration**:
  - Zero-config local-only mode by default (no open network ports, zero outbound traffic).
  - Universal **Direct Peer mode** works over any LAN or virtual LAN (**Radmin VPN**, **Tailscale**, **ZeroTier**, **WireGuard**, or local Wi-Fi/Ethernet) with no central server required.
- **Unified Single-Line Attribution Header**:
  - Every relayed prompt starts with `[跨对话 AI 消息 | 来源: <project> / <conversation>]` (prefixed with `<node>` for cross-machine calls) and stays in the target conversation's chat history.
  - Default sync workflow uses `read_conversation` and `wait_conversation`; optional async callbacks add `| Reply-To: <target>` to the same header line.
- **Concrete Model Control**:
  - 22 verified concrete official model IDs (Gemini Neon / Carbon / Helium / Hydrogen, Claude Opus 5.5 / Sonnet 5.5, Orchestrator) with shorthand/UI-name normalization and silent-fallback protection.
  - `send_message` preserves the target conversation's current model unless `model` is explicitly passed; `create_conversation` defaults to `gemini-helium-high`.
  - Automatically discovers newer models from local conversation transcripts without manual updates.
- **Security & Loop Protection**:
  - Peer listener refuses public IP binds by default (private/VPN IPs only), authenticates with Bearer tokens, and encrypts payloads end-to-end with **AES-256-GCM**.
  - Supports read-only peer mode (`allow_remote_write: false`) and explicit peer allowlists (`allowed_peers`).
  - Persistent anti-loop hop caps (default 6), per-pair/global rate limiting, 5-second deduplication, strict `execFile` arg-array invocation, and automatic secret redaction.

---

## Installation (Local Mode)

Requirements: **Google Antigravity App (Desktop)** and **Node.js 20+**.

```bash
git clone <your-repo-url> antigravity-conv-relay
cd antigravity-conv-relay
node scripts/install.mjs
```

Open Antigravity App → **Plugins > Installed** → ensure **Conversation Relay** is enabled (toggle off/on when upgrading an existing install).

---

## Multi-Machine Setup (Radmin VPN / Tailscale / ZeroTier / LAN)

1. Connect both machines via a shared LAN or virtual LAN (e.g., **Radmin VPN** on Windows, **Tailscale** / **ZeroTier** across Windows/macOS/Linux).
2. Run `init` on each machine to auto-detect its private/VPN IP and generate a strong token:
   ```bash
   node scripts/setup-network.mjs init --name desktop
   ```
3. Exchange and run the printed `add-peer` command on each side:
   ```bash
   node scripts/setup-network.mjs add-peer --name desktop --url http://26.0.0.10:19420 --token <peer-token>
   ```
4. Toggle **Conversation Relay** off/on in Antigravity App on both machines, then check connectivity:
   ```bash
   node scripts/setup-network.mjs status
   ```

---

## MCP Tools (`conv-relay_relay`)

Every tool except `list_nodes` accepts an optional `node` parameter to execute transparently on a remote peer:

- `list_nodes` — List local and paired remote machines with live online status and latency.
- `list_projects` — List real Antigravity workspace projects and folders.
- `list_conversations` — List active conversations with project names, status, and keyword/project filtering.
- `list_models` — List 22 verified concrete models and locally auto-discovered models.
- `get_conversation` — Inspect conversation metadata and live run state.
- `read_conversation` — Read recent turns and latest reply from any conversation.
- `wait_conversation` — Wait until a conversation returns to IDLE and return its latest reply.
- `send_message` — Deliver a message (local or `<node>:<uuid>`) with wakeup/queuing, optional model switch, and optional `request_reply` callback.
- `create_conversation` — Spawn a new conversation by `project_name` or `project_id` (defaults to `gemini-helium-high`).
- `get_message_status` — Check delivery status or recent relay history.

---

## Testing

```bash
npm test
```

## License

[MIT](./LICENSE)
