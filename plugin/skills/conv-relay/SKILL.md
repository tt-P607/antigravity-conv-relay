---
name: conv-relay
description: >-
  在 Antigravity App 的不同独立对话、不同工作区或已互联的多台电脑之间列出项目和对话、读取对话内容、发送消息并等待回复、指定具体模型、在指定工作区项目中新建对话，以及全自动引导与配置跨电脑互联配对。当用户提到跨对话发消息、跨工作区协作、跨电脑派活、配置跨电脑互联、跨机配对、连接另一台电脑、安装 Radmin VPN / Tailscale 联机、查看其他对话内容、列出工作区/对话或在指定项目新建对话时启用。
---

# Conversation Relay 使用与托管配网指引

通过 MCP 服务 `conv-relay_relay` 与本机或已互联的远端电脑上的独立顶层对话协作。除 `list_nodes` 与本机专用的 `manage_network` 外，所有工具均支持可选的 `node` 参数（不填为本机，填入远端节点名如 `"workstation"` 即透明路由到对应电脑）。

---

## 一、日常跨对话 / 跨工作区 / 跨电脑协作流程

1. **查看在线节点、工作区与对话**
   - `list_nodes`：列出本机与所有已配对远端电脑的在线状态和延迟。
   - `list_projects`：列出全部真实 Antigravity 工作区项目（含自定义项目名如 `backend-api`、关联文件夹与空项目）。
   - `list_conversations`：列出活跃对话，支持按 `node`、`project_name` 或 `query` 过滤，自动标记 `is_current`。
   - `get_conversation`：查询单个对话的元数据与实时运行状态。

2. **读取其他对话上下文**
   - `read_conversation`：直接读取指定对话最近几轮消息与最新回复，不触发目标对话运行。

3. **发送消息并获取结果（统一单行来源标头 + 保留历史记录）**
   - `send_message`：向同工作区、跨工作区或远端电脑的对话发送消息并唤醒目标对话（支持 `node` 参数或 `target_conversation_id="<node>:<uuid>"`），默认统一以 `as_user` 方式写入对方对话历史并附顶部单行标头 `[跨对话 AI 消息 | 来源: ...]`。
     - `model`（可选）：不传时自动沿用目标对话原有模型不切换；传入具体官方模型（22 个已验证具体模型，支持简称/界面名，不确定时先调用 `list_models`）时切换至指定模型。
     - **同步等待结果（默认推荐）**：发送后调用 `wait_conversation(conversation_id, after_step_index=target_step_index_before, node=...)`，等目标对话执行完成并直接返回 `latest_reply`。
     - **异步回调通知（长任务可选）**：仅在希望目标对话完成后主动唤醒当前对话时设置 `request_reply=true`（或 `reply_hint`），插件会在同一行标头中附加 `| Reply-To: ...`。

4. **跨项目 / 跨电脑新建对话**
   - `create_conversation`：传 `project_name`（如 `"backend-api"`）或 `project_id`（可配 `node`），指定 `title`、`model`（不传时默认 `gemini-helium-high`）、`prompt`（自动附统一单行来源标头），可配合 `wait_conversation` 获取结果或通过 `request_reply=true` 触发异步回调。

5. **查询投递状态**
   - `get_message_status`：按 `message_id` 查询投递状态，或不传参数查看最近投递记录。

---

## 二、跨电脑互联托管配置流程（AI 全程代办，用户最少操作）

当用户提出“帮我配置跨电脑互联 / 连接另一台电脑 / 帮我配对 <配对码>”时，全程由 AI 通过本机专用的 `manage_network` 工具自动完成（配置变更实时热生效，无需重启插件），**只把真正需要人工点击的步骤用大白话教给用户**：

### 第 1 步：自动体检本机网络与 VPN 状态
- 先调用 `manage_network(action="inspect")`，一次性拿齐本机系统（Windows / Linux / macOS）、可用私网/VPN 网卡（已自动跳过 WSL、Docker、代理 TUN 等本地虚拟网卡）、Radmin VPN / Tailscale 安装与连接状态，以及对应系统的官方安装指引。

### 第 2 步：若未打通虚拟局域网（且不在同一 Wi-Fi/路由器下），按系统引导安装首选 VPN
能用终端自动安装的先征得用户同意后直接代装，**绝不让用户自己到处找链接**：

- **Windows ↔ Windows 首选：Radmin VPN（免费、免注册账号、系统服务开机自启自动重连）**
  - 官方下载页：`https://www.radmin-vpn.com/`
  - AI 可直接代跑安装命令（会弹一次系统 UAC 确认框）：
    `winget install --id Famatech.RadminVPN --exact --accept-package-agreements --accept-source-agreements`
  - **房间命名、强密码托管与同房间规范（务必由 AI 主动生成并持久化记住，不让用户费心起名/记密码）**：
    - Radmin VPN 的私人网络名全局唯一且必须让**两台电脑加入同一个房间**（即使之前装过 Radmin 并在线，处于不同房间也无法互通）；
    - **由 AI 自动生成并记住**：在首次建房或用户后续要加入第 3/4 台电脑时，直接调用 `manage_network(action="vpn_room")`——工具会按规范自动生成易于手动输入（不含 `0/O/1/l/I` 易混字符）的 `ag-relay-<随机6位>` 房间名与 14 位强密码并持久化保存在本机私有 `network.json`（仅本机可读，不对外暴露）；若用户已从另一台电脑拿到房间名和密码，调用 `manage_network(action="vpn_room", room_name=..., room_password=...)` 在本机同步记住，方便以后扩充新电脑；
    - 仅需用户手动完成 1 步：把 AI 给出的房间名和密码填进 Radmin VPN——第一台电脑点顶部「网络 → 创建网络」填入，其他电脑点「网络 → 加入网络」输入同一套房间名和密码，看到对方电脑在房间列表里**亮绿灯**后告诉 AI 继续；
    - **纯远程无桌面兜底**：若另一台电脑碰不到桌面界面无法点 Radmin 窗口，直接建议改用 **Tailscale**（两端均可命令行安装并通过浏览器点一次登录链接打通）。
  - **开机自启与双重安全**：Radmin VPN（Windows 服务 `RvControlSvc`）与 Tailscale 均为系统服务开机自启自动重连；插件启动时自动恢复监听（若 VPN 网卡启动略晚会在后台自动检测并自愈绑定）。即使同房间/同局域网内有其他设备，插件自身仍强制 64 位 Bearer Token + AES-256-GCM 端到端加密与 10 分钟一次性配对票据；若配对码意外泄露，可随时调用 `manage_network(action="init", rotate_token=true)` 立即作废旧密钥。

- **Linux 首选 / 跨系统（Win ↔ Linux / macOS）首选：Tailscale（个人免费、开机自启；Radmin VPN 仅支持 Windows）**
  - Linux 官方页：`https://tailscale.com/download/linux`
    一键安装：`curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`
  - Windows 官方页：`https://tailscale.com/download/windows`
    命令安装：`winget install --id Tailscale.Tailscale --exact --accept-package-agreements --accept-source-agreements`
  - macOS 官方页：`https://tailscale.com/download/macos`（或 Mac App Store / `brew install --cask tailscale`）
  - 仅需用户手动完成 1 步：打开终端输出或托盘弹出的登录页，在两台电脑上登录同一个账号（Google / GitHub / Microsoft），两边拿到 `100.x.x.x` 地址后告诉 AI 继续。

- **同一局域网（同一路由器 / Wi-Fi）**：无需装任何 VPN，直接用检测到的 `192.168.x.x` / `10.x.x.x` 网卡即可。

### 第 3 步：电脑 A 一键启动监听并生成配对码
- 在电脑 A 上调用 `manage_network(action="init")`（**`node_name` 留空时默认自动取规范化后的本机系统设备名 `os.hostname()`**，如 Windows 设备名称转小写；仅在需要自定义别名或改名时再显式传入 `node_name`，改名时不传 `rotate_token` 即保留原有密钥与对端）。
- 工具会自动选好最优私网/VPN 网卡、热启动监听（无需开关插件），并返回 1 段 10 分钟内有效的一次性双向配对码 `conv-relay-pair:v1:...`。
- 明确提醒用户：这段配对码包含本机密钥，请**直接复制发给自己另一台电脑的 Antigravity 对话**（不要发到公开群聊）。

### 第 4 步：电脑 B 一次粘贴，自动完成双向配对与连通性检测
- 用户在电脑 B 对话中粘贴配对码并说“帮我配对”。
- 电脑 B 的 AI 直接调用 `manage_network(action="pair", pairing_code="conv-relay-pair:v1:...")`（本机 `node_name` 同样默认留空自动采用系统设备名）。
- 工具会自动完成全部动作：匹配同网段网卡（如收到 `26.x.x.x` 自动选本机 Radmin VPN 网卡）→ 热启动本机监听 → 保存并探测电脑 A（首次建连内置最多 3 次短退避重试，兼容 Radmin VPN 初始握手）→ 用一次性票据自动把电脑 B 反向注册回电脑 A 并双向测通。
- 若返回 `bidirectional_completed: true`，直接告知用户“双向已全部打通”，并可顺手调用 `list_nodes` 展示两台电脑的在线延迟。

### 第 5 步：若探测超时（初始握手 / 防火墙拦截）的精准排障
- **容错与重试说明**：连通性探测（`list_nodes` / `pair`）与严格只读请求（列项目/对话/读回复/查模型/查投递状态）遇到 VPN 首次建连或网络瞬时抖动会自动短退避重试；写操作（`send_message` / `create_conversation`）默认不盲目重试以防重复投递；如链路延迟偏高，可在 `network.json` 对端条目中调大 `timeout_ms`（默认 `30000`）。
- 若 `pair` 重试后仍返回 `firewall_hints`，先确认两台电脑在 Radmin VPN 同一房间且彼此亮绿灯（刚加入房间可稍等几秒再测），再按 `side`（`remote` 还是 `local`）明确告诉用户是哪台电脑的防火墙挡住了入站端口，并给出该电脑对应系统的单行放行命令：
  - Windows：用 `firewall.elevated_launcher`（只需用户点一次 UAC“是”）或在管理员 PowerShell 运行 `firewall.command`；
  - Linux：运行 `sudo ufw allow 19420/tcp`（或 `firewalld` 命令）。
- 放行后直接调用 `list_nodes` 复测确认 `ONLINE`；若一次性票据已过期或未自动反向注册，把返回的 `self_pairing_code` 粘贴回电脑 A 再执行一次 `manage_network(action="pair")` 即可。
- 若后续通过 `git pull && node scripts/install.mjs` 更新了插件代码，提醒用户在 **Plugins > Installed** 关闭再重新开启一次 **Conversation Relay** 使新代码生效（日常改配网则实时热重载，无需重开插件）。
