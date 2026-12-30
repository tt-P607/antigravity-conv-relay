# Antigravity Conversation Relay (`conv-relay`)

[English](./README.en.md) | 简体中文

让 **Google Antigravity App（桌面端）** 中彼此独立的顶层对话能够**跨工作区、跨项目、跨电脑**直接互通协作的全局开源插件（零外部依赖，纯 Node.js 原生运行）。

无需再由人工充当中转复制粘贴：在任意对话里直接查看全部工作区与在线电脑、读取其他对话回复、发送带统一来源标头的消息并唤醒对方、等待结果返回、精准指定具体模型，或在指定项目里直接新开对话派活；跨电脑配网也全程托管给 AI，一次复制配对码即可自动双向打通。

---

## 核心特性

- **真实工作区与对话发现**：直接读取 Antigravity 本机项目配置，展示用户自定义项目名、全部关联文件夹与尚无对话的空项目（自动隐藏后台 sidecar 内部项目）。
- **AI 托管式跨电脑直连（一次复制、双向打通、实时热生效）**：
  - 单机默认零配置、零网络端口暴露；
  - 跨电脑采用**通用直连模式（Direct Peer）**：支持任意局域网或虚拟局域网（**Radmin VPN**、**Tailscale**、**ZeroTier**、**WireGuard** 或同一局域网 Wi-Fi/网线），不依赖第三方中转服务器；
  - 内置 `manage_network` 本机配网工具：AI 自动探测系统与网卡（自动避开 WSL / Docker / 代理 TUN 等本地虚拟网卡）、生成并本地持久化记住规范的专属 VPN 房间名与 14 位强密码、实时热启停监听（配置变更无需开关插件），支持 **10 分钟一次性双向配对码**——在电脑 B 粘贴一次即可自动完成双向注册与连通性检测，并自带**开机网卡延迟自愈**。
  - **稳健重试策略**：节点健康探测（`list_nodes` / `pair`）与严格只读幂等请求遇 VPN 首次握手或瞬时网络抖动会自动短退避重试；写操作（`send_message` / `create_conversation`）默认不盲目重试，防止重复发消息或重复建对话；支持按对端节点配置 `timeout_ms`（默认 `30000` ms）。
- **统一规范的消息格式**：
  - 所有跨对话消息以单行标头开头：`[跨对话 AI 消息 | 来源: <项目> / <对话>]`（跨机自动带上电脑名），人与目标 AI 一眼识别来源，完整保留在聊天历史气泡中。
  - 默认采用 **读/等结果模式**（`read_conversation` + `wait_conversation`），需要长任务异步回调时才在同一行追加 `| Reply-To: ...`。
- **精准模型控制（免维护）**：
  - 内置 22 个已验证具体官方模型（Gemini Neon / Carbon / Helium / Hydrogen、Claude Opus 5.5 / Sonnet 5.5、Orchestrator）及日常简称/界面名自动映射，拦截非法名称与未开放档位防止静默降级；
  - `send_message` 不传 `model` 时自动沿用对方原有模型不切换；`create_conversation` 不传 `model` 时默认使用 `gemini-helium-high`；
  - 自动扫描本地对话记录发现未来官方上线的新模型，无需手动维护。
- **安全与防死循环**：
  - 跨机默认仅允许绑定私网 / VPN 网卡 IP（拒绝意外暴露公网 `0.0.0.0`），全程 Bearer Token 鉴权 + **AES-256-GCM 载荷端到端加密**；
  - `manage_network` 严格限制仅本机可调用（远端节点调用直接返回 `403`）；支持每台电脑独立配置只读模式（`allow_remote_write: false`）与白名单（`allowed_peers`）；
  - 后台静默维护跨重启防循环跳数上限（默认 6 跳）、频率限制、5 秒去重与令牌脱敏。

---

## 快速开始（单机 1 分钟安装）

### 前置要求
- **Google Antigravity App（桌面端）**（Windows / macOS / Linux；纯 CLI 与云端 Remote Agents 不运行本地 sidecar）
- **Node.js 20+**

### 方式 A（最省事）：直接把下面这段提示词发给 Antigravity 里的 AI

> **“帮我安装并配置跨电脑协作插件 `antigravity-conv-relay`：  
> 1. 克隆仓库 `https://github.com/tt-P607/antigravity-conv-relay.git` 到本地目录，执行 `node scripts/install.mjs` 安装全局插件；  
> 2. 告诉我到 Antigravity 左侧 Plugins > Installed 启用 **Conversation Relay**，我启用后回复你继续；  
> 3. 启用后先调用 `manage_network(action="inspect")` 体检本机系统和网络：  
>    - 如果我还没装虚拟局域网且两台电脑不在同一路由器下，Windows 优先帮我用 `winget install --id Famatech.RadminVPN --exact --accept-package-agreements --accept-source-agreements` 安装 Radmin VPN（跨系统、Linux 或无桌面远端用 Tailscale 一键脚本）；  
>    - 若使用 Radmin VPN，由你直接调用 `manage_network(action="vpn_room")` 为我生成并持久化记住规范的专属房间名和 14 位强密码（或把我提供的房间名和密码保存下来，以后加新电脑随时找回），然后用大白话教我直接照着填入 Radmin VPN 的「创建网络 / 加入网络」，确认对方亮绿灯后再继续；  
>    - 网络通了以后，由你调用 `manage_network(action="init")` 生成配对码，或者直接用我给你的配对码调用 `manage_network(action="pair")` 完成双向配对；  
>    - 如果探测超时被防火墙挡住，直接帮我弹出或给出对应系统的单行防火墙放行命令，放行后调用 `list_nodes` 验证双方均 `ONLINE`。”**

### 方式 B（手动命令行安装）

```bash
git clone https://github.com/tt-P607/antigravity-conv-relay.git antigravity-conv-relay
cd antigravity-conv-relay
node scripts/install.mjs
```

安装脚本会将 `plugin/` 复制到 `~/.gemini/config/plugins/conv-relay/`。打开 Antigravity App，在左侧 **Plugins > Installed** 中确认 **Conversation Relay** 已启用即可开始使用（更新已有插件时关闭再重新开启一次即可生效）。

### 日常对话示例

- *“列出我本机所有工作区和活跃对话。”*
- *“读一下 `backend-api` 里那个接口排查对话的最新回复。”*
- *“给 `frontend-web` 里的主对话发条消息，同步最新的接口字段，顺便等它确认完把回复拿回来。”*
- *“去 `data-pipeline` 用 `Claude Opus 5.5 High` 新开一个对话，帮我审查清洗脚本并等结果返回。”*

---

## 多机跨电脑互联指南（推荐：全程托管给 AI 配置）

只需在两台电脑都装好 Antigravity App 与本插件，其余网络检测、配置写入、热启动监听与双向配对都可以直接交给对话里的 AI 完成。

### 第 1 步：让两台电脑处于同一内网或虚拟局域网

| 使用场景 | 首选方案 | 官方下载 / 一键安装 | 仅需人工操作的步骤 |
| :--- | :--- | :--- | :--- |
| **Windows ↔ Windows** | **Radmin VPN**（免费、免注册、系统服务开机自启） | 官网：[radmin-vpn.com](https://www.radmin-vpn.com/)<br>`winget install --id Famatech.RadminVPN --exact` | 两台电脑必须进**同一个私人网络房间**（房间名建议 `ag-relay-<随机6位>`，密码 12 位以上字母+数字）：电脑 A 点「网络 → 创建网络」，电脑 B 点「网络 → 加入网络」输入同一房间名和密码，看到对方亮绿灯即通；若远端无桌面可操作，请改用 Tailscale |
| **Linux / 跨系统 / 无桌面远端** | **Tailscale**（个人免费、系统服务开机自启；Radmin VPN 仅支持 Windows） | Linux：[tailscale.com/download/linux](https://tailscale.com/download/linux)<br>`curl -fsSL https://tailscale.com/install.sh \| sh && sudo tailscale up`<br>Windows：[tailscale.com/download/windows](https://tailscale.com/download/windows)<br>`winget install --id Tailscale.Tailscale --exact`<br>macOS：[tailscale.com/download/macos](https://tailscale.com/download/macos) 或 `brew install --cask tailscale` | 两台电脑分别在浏览器里登录同一个账号（Google / GitHub / Microsoft）即可自动连通 |
| **同一 Wi-Fi / 路由器** | **直接局域网（免安装）** | 无需安装任何软件 | 无，直接使用局域网 `192.168.x.x` / `10.x.x.x` IP |

> **开机自启与双重安全**：Radmin VPN（`RvControlSvc` 服务）与 Tailscale 均开机自启并在后台自动重连，插件也会在 VPN 网卡就绪后自动恢复监听，**配对一次后重启免再配置**。安全上采用双层隔离：第一层是虚拟局域网房间密码 / 账号隔离，第二层是插件自带的 64 位随机 Bearer Token + AES-256-GCM 端到端加密 + 10 分钟一次性不可重放配对票据；若配对码误泄露，调用 `manage_network(action="init", rotate_token=true)` 即可一键作废旧密钥。

### 第 2 步：在对话里一步双向配对（无需手敲命令行，无需重启插件）

1. **在电脑 A 的 Antigravity 对话里说**：
   > *“帮我开启跨电脑互联并生成配对码。”*
   - AI 会调用 `manage_network(action="init")`（**`node_name` 留空时默认自动取规范化后的系统设备名 `os.hostname()`**，例如 Windows 设备名称转小写；也可随时显式传入自定义名称改名而不更换密钥），自动选好 VPN/局域网网卡、热启动监听，并给你一段 `conv-relay-pair:v1:...` 配对码（10 分钟内有效，仅粘贴给自己另一台电脑）。

2. **在电脑 B 的 Antigravity 对话里粘贴这段配对码并说**：
   > *“帮我配对 `conv-relay-pair:v1:...`”*
   - 电脑 B 的 AI 会调用 `manage_network(action="pair", pairing_code=...)`，**自动匹配同网段网卡、热启动本机监听、保存电脑 A 并通过一次性票据自动反向注册回电脑 A**，一步完成双向互通与延迟检测（首次配对内置多次短退避重试，兼容 Radmin VPN 初始建立隧道的几秒延迟）。

3. **若探测超时（初始握手 / 防火墙拦截）**：
   - 先确认两台电脑处于同一个 Radmin VPN 房间且彼此亮绿灯（刚加入房间时首次隧道握手可能需要几秒）；
   - 如确系防火墙拦截入站，工具会明确提示是哪台电脑的端口被拦截并给出对应命令（Windows 管理员 PowerShell 执行一次 `New-NetFirewallRule` 放行 TCP `19420`，或 Linux 执行 `sudo ufw allow 19420/tcp`），放行后让 AI 再查一次 `list_nodes` 即可看到两台电脑均为 `ONLINE`。

<details>
<summary>命令行备选方式（<code>scripts/setup-network.mjs</code>）</summary>

如果习惯手动命令行操作，也可以使用随附的零依赖脚本（`--name` 可省略，默认取本机系统设备名）：

```bash
# 电脑 A 初始化并输出配对码（默认取系统设备名，也可用 --name 自定义）
node scripts/setup-network.mjs init

# 电脑 B 使用配对码添加对端
node scripts/setup-network.mjs add-peer --code "conv-relay-pair:v1:..."

# 查看本机配置与所有对端在线延迟
node scripts/setup-network.mjs status
```

</details>

> **更新插件提示**：通过 `git pull && node scripts/install.mjs` 更新插件代码后，需在 Antigravity 左侧 **Plugins > Installed** 关闭再重新开启一次 **Conversation Relay** 使新代码生效（日常使用 `manage_network` 修改配网则实时热重载，无需重开插件）。

### 跨电脑对话示例
- *“看看 `workstation` 上有哪些工作区和对话。”*
- *“让 `workstation` 的 `ml-training` 工作区用 `Gemini Neon High` 新开一个对话跑评估，跑完把结果拿回来。”*
- *“给 `workstation` 上那个训练对话发消息（要求异步回调），跑完把指标发回我当前对话。”*

---

## MCP 工具清单（`conv-relay_relay`）

除 `list_nodes` 与本机专用的 `manage_network` 外，全部工具均支持可选 `node` 参数（省略为本机，传入对端节点名如 `"desktop"` 即跨电脑执行）：

| 工具名 | 作用 |
| :--- | :--- |
| `list_nodes` | 列出本机与已配对远端电脑的实时在线状态和延迟 |
| `manage_network` | 本机专用跨机配网与配对管理（体检环境、生成并持久化记住专属 VPN 房间名/强密码、热启动监听、生成一次性双向配对码、一键配对、移除节点、停用监听） |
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

本仓库自带零依赖自动化测试套件（覆盖单机工具、模型校验、配对码与加密传输、热启停与一步双向配对、权限隔离、Hook 注入、MCP 协议与脱敏扫描）：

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
