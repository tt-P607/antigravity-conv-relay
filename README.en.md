# Antigravity Conversation Relay (`conv-relay`)

English | [简体中文](./README.md)

A zero-dependency global plugin for **Google Antigravity App (Desktop)** that enables independent top-level conversations to discover, read, message, wake up, and spawn tasks across **workspaces** and **peered machines** — with AI-managed one-paste cross-machine pairing.

---

## Highlights

- **Real Project & Conversation Discovery**: Reads Antigravity's local project definitions to surface custom project names, all attached workspace folders, and empty projects (while hiding internal sidecar projects).
- **AI-Managed Multi-Machine Direct Peer Setup (Live Hot-Reload & One-Paste Pairing)**:
  - Zero-config local-only mode by default (no open network ports, zero outbound traffic).
  - Universal **Direct Peer mode** works over any LAN or virtual LAN (**Radmin VPN**, **Tailscale**, **ZeroTier**, **WireGuard**, or local Wi-Fi/Ethernet) with no central server required.
  - Built-in local-only `manage_network` MCP tool automatically inspects OS & routable interfaces (skipping local-only WSL/Docker/proxy TUN adapters), generates and remembers a standardized local VPN room name & 14-char password (`vpn_room`), live hot-reloads the peer listener without restarting the plugin, self-heals after delayed VPN boot, and completes **bidirectional pairing in a single paste** via a 10-minute one-time pairing code.
  - **Resilient Retry Policy**: Health probes (`list_nodes` / `pair`) and strictly read-only idempotent calls automatically retry transient VPN tunnel handshakes or network jitter with short backoff, while write routes (`send_message` / `create_conversation`) never blind-retry to prevent duplicate deliveries; per-peer `timeout_ms` (default `30000`) is configurable in `network.json`.
- **Unified Single-Line Attribution Header**:
  - Every relayed prompt starts with `[跨对话 AI 消息 | 来源: <project> / <conversation>]` (prefixed with `<node>` for cross-machine calls) and stays in the target conversation's chat history.
  - Default sync workflow uses `read_conversation` and `wait_conversation`; optional async callbacks add `| Reply-To: <target>` to the same header line.
- **Concrete Model Control**:
  - 22 verified concrete official model IDs (Gemini Neon / Carbon / Helium / Hydrogen, Claude Opus 5.5 / Sonnet 5.5, Orchestrator) with shorthand/UI-name normalization and silent-fallback protection.
  - `send_message` preserves the target conversation's current model unless `model` is explicitly passed; `create_conversation` defaults to `gemini-helium-high`.
  - Automatically discovers newer models from local conversation transcripts without manual updates.
- **Security & Loop Protection**:
  - Peer listener refuses public IP binds by default (private/VPN IPs only), authenticates with Bearer tokens, and encrypts payloads end-to-end with **AES-256-GCM**.
  - `manage_network` is strictly localhost-only (remote peer requests are rejected with `403`); supports read-only peer mode (`allow_remote_write: false`) and explicit peer allowlists (`allowed_peers`).
  - Persistent anti-loop hop caps (default 6), per-pair/global rate limiting, 5-second deduplication, strict `execFile` arg-array invocation, and automatic secret redaction.

---

## Installation (Local Mode)

Requirements: **Google Antigravity App (Desktop)** and **Node.js 20+**.

### Option A (Easiest — Let AI Install & Configure Everything)

Paste this prompt into Antigravity chat:

> **"Install and set up the `antigravity-conv-relay` plugin for me:  
> 1. Clone `https://github.com/tt-P607/antigravity-conv-relay.git` and run `node scripts/install.mjs`;  
> 2. Tell me to enable **Conversation Relay** under Plugins > Installed and wait for my confirmation;  
> 3. Once enabled, call `manage_network(action="inspect")` to detect my OS and VPN/LAN status. If I need a virtual LAN, install the OS-recommended VPN via CLI (Radmin VPN on Windows via `winget`, or Tailscale on Linux/macOS/cross-OS/headless). For Radmin VPN, call `manage_network(action="vpn_room")` to auto-generate and persistently remember a standardized room name & 14-char strong password locally, then give me the exact 2 lines to fill into Create/Join Network;  
> 4. Run `manage_network(action="init")` to generate a pairing code (or `manage_network(action="pair")` with the pairing code I provide), handle any firewall rule if needed, and verify with `list_nodes` that both machines are `ONLINE`."**

### Option B (Manual CLI)

```bash
git clone https://github.com/tt-P607/antigravity-conv-relay.git antigravity-conv-relay
cd antigravity-conv-relay
node scripts/install.mjs
```

Open Antigravity App → **Plugins > Installed** → ensure **Conversation Relay** is enabled (toggle off/on when upgrading an existing install).

---

## Multi-Machine Setup (AI-Managed, Minimal Human Steps)

### 1. Connect Both Machines to a Shared LAN or Virtual LAN

- **Windows ↔ Windows (Recommended)**: [**Radmin VPN**](https://www.radmin-vpn.com/) (free, no account needed, auto-starts on boot via `RvControlSvc`; `winget install --id Famatech.RadminVPN --exact`) → both machines must join the **same private network room** (recommended room name `ag-relay-<6-random-chars>` with a 12+ char alphanumeric password; use Tailscale instead if the remote machine is headless/unreachable via GUI).
- **Linux / macOS / Cross-OS / Headless (Recommended)**: [**Tailscale**](https://tailscale.com/download) (free personal plan, auto-starts on boot; Radmin VPN is Windows-only):
  - Linux: `curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`
  - Windows: `winget install --id Tailscale.Tailscale --exact`
  - macOS: `brew install --cask tailscale` or Mac App Store
  - Sign in with the same account on both machines.
- **Same Wi-Fi / Router**: No VPN required; use your LAN IP (`192.168.x.x` / `10.x.x.x`) directly.

> **Auto-Start & Defense-in-Depth**: Both Radmin VPN and Tailscale auto-reconnect on boot as system services, and the plugin automatically self-heals its peer listener once the VPN adapter comes online. Even inside a shared LAN/VPN, every peer call requires a 64-hex Bearer token + AES-256-GCM encryption + single-use 10-minute pairing tickets (`manage_network(action="init", rotate_token=true)` rotates keys instantly).

### 2. One-Paste Bidirectional Pairing Inside Antigravity Chat

1. **On Machine A**, ask Antigravity: *"Enable cross-machine relay and give me a pairing code."*
   - The AI calls `manage_network(action="init")` (**omitting `node_name` automatically uses the normalized OS hostname `os.hostname()`**, and you can pass a custom `node_name` at any time without rotating tokens), hot-starts the peer listener live, and returns a single 10-minute pairing code (`conv-relay-pair:v1:...`).
2. **On Machine B**, paste that code into Antigravity chat: *"Pair with `conv-relay-pair:v1:...`"*
   - The AI calls `manage_network(action="pair", pairing_code=...)`, automatically picks the matching VPN/LAN interface, hot-starts Machine B's listener, adds Machine A (with multi-attempt backoff to survive initial Radmin VPN tunnel setup), and completes reverse registration back on Machine A in one step.
3. If probes still time out, confirm both machines are in the same Radmin VPN room (initial handshake can take a few seconds) and allow inbound TCP `19420` on the flagged machine (`New-NetFirewallRule` on Windows or `sudo ufw allow 19420/tcp` on Linux).

*(Prefer CLI? `node scripts/setup-network.mjs init` — `--name` defaults to OS hostname — and `node scripts/setup-network.mjs add-peer --code "conv-relay-pair:v1:..."` are also available. When upgrading plugin code via `git pull && node scripts/install.mjs`, toggle **Conversation Relay** off/on once under **Plugins > Installed** to load the updated code.)*

---

## MCP Tools (`conv-relay_relay`)

Every conversation tool accepts an optional `node` parameter to execute transparently on a remote peer:

- `list_nodes` — List local and paired remote machines with live online status and latency.
- `manage_network` — Local-only network inspector, live hot-reload listener setup, one-paste bidirectional pairing, peer removal, and disable toggle.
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
