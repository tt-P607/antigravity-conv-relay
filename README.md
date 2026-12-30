# Antigravity Conversation Relay (`conv-relay`)

[English](./README.en.md) | 简体中文

让 **Google Antigravity App（桌面端）** 中彼此独立的顶层对话能够**跨工作区、跨项目、跨电脑**直接互通协作的全局开源插件（零外部依赖，纯 Node.js 原生运行）。

无需再由人工充当中转复制粘贴：在任意对话里直接查看全部工作区与在线电脑、读取其他对话回复、发送带统一来源标头的消息并唤醒对方、等待结果返回、精准指定具体模型，或在指定项目里直接新开对话派活。

---

## 核心特性

- **真实工作区与对话发现**：直接读取 Antigravity 本机项目配置，展示用户自定义项目名、全部关联文件夹与尚无对话的空项目（自动隐藏后台 sidecar 内部项目）。
- **跨工作区 & 跨电脑直连协作**：
  - 单机默认零配置、零网络端口暴露；
  - 跨电脑采用**通用直连模式（Direct Peer）**：支持任意局域网或虚拟局域网（**Radmin VPN**（Windows 免费轻量）、**Tailscale**（全平台免费）、**ZeroTier**、**WireGuard** 或同一局域网 WiFi/网线），不绑定任何单一软件、不依赖第三方中转服务器。
- **统一规范的消息格式**：
  - 所有跨对话消息以单行标头开头：`[跨对话 AI 消息 | 来源: <项目> / <对话>]`（跨机自动带上电脑名），人与目标 AI 一眼识别来源，完整保留在聊天历史气泡中。
  - 默认采用 **读/等结果模式**（`read_conversation` + `wait_conversation`），需要长任务异步回调时才在同一行追加 `| Reply-To: ...`。
- **精准模型控制（免维护）**：
  - 内置 22 个已验证具体官方模型（Gemini Neon / Carbon / Helium / Hydrogen、Claude Opus 5.5 / Sonnet 5.5、Orchestrator）及日常简称/界面名自动映射，拦截非法名称与未开放档位防止静默降级；
  - `send_message` 不传 `model` 时自动沿用对方原有模型不切换；`create_conversation` 不传 `model` 时默认使用 `gemini-helium-high`；
  - 自动扫描本地对话记录发现未来官方上线的新模型，无需手动维护。
- **安全与防死循环**：
  - 跨机默认仅允许绑定私网 / VPN 网卡 IP（拒绝意外暴露公网 `0.0.0.0`），全程 Bearer Token 鉴权 + **AES-256-GCM 载荷端到端加密**；
  - 支持每台电脑独立配置只读模式（`allow_remote_write: false`）与白名单（`allowed_peers`）；
  - 后台静默维护跨重启防循环跳数上限（默认 6 跳）、频率限制、5 秒去重与令牌脱敏。

---

## 快速开始（单机 1 分钟安装）

### 前置要求
- **Google Antigravity App（桌面端）**（Windows / macOS / Linux；纯 CLI 与云端 Remote Agents 不运行本地 sidecar）
- **Node.js 20+**

### 安装插件

```bash
git clone <your-repo-url> antigravity-conv-relay
cd antigravity-conv-relay
node scripts/install.mjs
```

安装脚本会将 `plugin/` 复制到 `~/.gemini/config/plugins/conv-relay/`。打开 Antigravity App，在左侧 **Plugins > Installed** 中确认 **Conversation Relay** 已启用即可开始使用（若更新已有插件，关闭再重新开启一次即可生效）。

### 日常对话示例

- *“列出我本机所有工作区和活跃对话。”*
- *“读一下 `backend-api` 里那个接口排查对话的最新回复。”*
- *“给 `frontend-web` 里的主对话发条消息，同步最新的接口字段，顺便等它确认完把回复拿回来。”*
- *“去 `data-pipeline` 用 `Claude Opus 5.5 High` 新开一个对话，帮我审查清洗脚本并等结果返回。”*

---

## 多机跨电脑互联指南（Radmin VPN / Tailscale / ZeroTier / 局域网）

假设你有两台安装好 Antigravity App 和本插件的电脑：**`desktop`** 与 **`laptop`**。

### 第 1 步：让两台电脑处于同一内网或虚拟局域网
任选一种即可（插件本身完全通用）：
- **Windows 双机推荐**：安装免费的 [Radmin VPN](https://www.radmin-vpn.com/)，两台电脑加入同一个自建私有网络（各自获得 `26.x.x.x` 虚拟局域网 IP）；
- **跨系统推荐（Windows / macOS / Linux）**：安装 [Tailscale](https://tailscale.com/) 或 ZeroTier（获得 `100.x.x.x` 内网 IP）；
- **同一路由器下**：直接使用局域网 IP（`192.168.x.x`）。

### 第 2 步：在两台电脑上分别初始化并互加对端

在 **电脑 A（`desktop`）** 上运行：
```bash
node scripts/setup-network.mjs init --name desktop
```
脚本会自动识别 Radmin VPN / Tailscale / 局域网 IP，生成 64 位随机密钥并保存到 `~/.gemini/antigravity/plugin_data/conv-relay/network.json`，同时打印：
1. 一条 Windows 防火墙放行命令（如入站被拦截，在管理员 PowerShell 运行一次）；
2. 一条现成的 `add-peer` 配对命令。

在 **电脑 B（`laptop`）** 上同样运行 `init --name laptop`，然后互相执行对方打印的 `add-peer` 命令即可：
```bash
# 在 laptop 上执行（把 desktop 加为对端）：
node scripts/setup-network.mjs add-peer --name desktop --url http://26.0.0.10:19420 --token <desktop-token>

# 在 desktop 上执行（把 laptop 加为对端）：
node scripts/setup-network.mjs add-peer --name laptop --url http://26.0.0.11:19420 --token <laptop-token>
```

### 第 3 步：生效与验证
1. 在两台电脑的 Antigravity App **Plugins > Installed** 中把 **Conversation Relay** 关闭再开启一次；
2. 运行 `node scripts/setup-network.mjs status`（或在对话里问 *“看看有哪些在线节点”*），看到 `ONLINE` 与毫秒延迟即打通！

### 跨电脑对话示例
- *“看看 `desktop` 上有哪些工作区和对话。”*
- *“让 `desktop` 的 `ml-training` 工作区用 `Gemini Neon High` 新开一个对话跑评估，跑完把结果拿回来。”*
- *“给 `desktop` 上那个训练对话发消息（要求异步回调），跑完把指标发回我当前对话。”*

---

## MCP 工具清单（`conv-relay_relay`）

全部工具均支持可选 `node` 参数（省略为本机，传入对端节点名如 `"desktop"` 即跨电脑执行）：

| 工具名 | 作用 |
| :--- | :--- |
| `list_nodes` | 列出本机与已配对远端电脑的实时在线状态和延迟 |
| `list_projects` | 列出全部真实 Antigravity 工作区项目及关联文件夹 |
| `list_conversations` | 列出活跃对话（支持 `project_name`、`query` 过滤与当前对话标记） |
| `list_models` | 查看 22 个已验证具体官方模型及历史自动发现模型 |
| `get_conversation` | 查询单条对话元数据与实时运行状态 |
| `read_conversation` | 直接读取目标对话最近问答与最新回复（不打扰对方） |
| `wait_conversation` | 等待目标对话执行完成并直接返回最新回复 |
| `send_message` | 发送消息并唤醒/排队目标对话（支持 `<node>:<uuid>`、可选切换模型与 `request_reply` 异步回调） |
| `create_conversation` | 按 `project_name` 或 `project_id` 新建对话并执行初始任务（默认 `gemini-helium-high`） |
| `get_message_status` | 查询单条投递状态或最近投递记录 |

---

## 架构概览

```mermaid
flowchart LR
    A1["本地对话 A (MCP Client)"] -->|stdio JSON-RPC| M1["mcp-server.mjs"]
    H1["PreToolUse Hook<br/>(inject-caller.mjs)"] -.->|自动补齐对话 ID| A1
    M1 -->|127.0.0.1 + Bearer Token| D1["Sidecar Dispatcher<br/>(节点 A)"]
    D1 -->|ConversationService + agentapi| LS1["Antigravity LS (节点 A)"]
    D1 <-->|LAN / Radmin VPN / Tailscale<br/>Bearer + AES-256-GCM| D2["Sidecar Dispatcher<br/>(节点 B)"]
    D2 -->|ConversationService + agentapi| LS2["Antigravity LS (节点 B)"]
```

---

## 测试与验证

本仓库自带零依赖自动化测试套件（覆盖单机工具、模型校验、加密传输、双节点跨机联调、权限隔离、Hook 注入、MCP 协议与脱敏扫描）：

```bash
npm test
```

## 目录结构

- `plugin/`：完整可安装的 Antigravity 全局插件本体（无第三方依赖）
- `scripts/install.mjs`：跨平台插件安装脚本
- `scripts/setup-network.mjs`：跨机直连配网与状态探测 CLI
- `examples/network.example.json`：脱敏跨机配置示例
- `tests/`：完整自动化测试用例

## 许可证

[MIT](./LICENSE)
