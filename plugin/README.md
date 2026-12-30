# Conversation Relay

Antigravity App（桌面端）跨对话、跨工作区与多机直连协作插件。支持列出真实工作区项目与对话、直接读取对话内容、发送带统一来源标头的消息并等待执行结果、精准指定具体模型、按项目名跨工作区或跨电脑新建对话，以及在对话内由 AI 自动托管跨电脑配网与一步双向配对。

## MCP 工具（`conv-relay_relay`）

除 `list_nodes` 与本机专用的 `manage_network` 外，全部工具均支持可选 `node` 参数（不填默认本机，填远端节点名即可跨机操作）：

- `list_nodes`：查看本机与所有已配对远端电脑的在线状态和延迟。
- `manage_network`：本机专用跨机配网管理（检测系统/网卡/VPN 状态、按安全规范自动生成并持久化记住专属 VPN 房间名和 14 位强密码、无需重启插件实时热启停监听、生成 10 分钟一次性双向配对码、一次粘贴自动完成双向配对与防火墙诊断）。
- `list_projects`：读取全部 Antigravity 工作区项目（自定义项目名、关联目录与空项目，自动过滤后台内部项目）。
- `list_conversations`：列出活跃对话，附带真实项目名、关联目录、运行状态与当前对话标记，支持按 `project_name` 或关键词过滤。
- `list_models`：列出 22 个已验证的具体官方模型编号（Gemini Neon / Carbon / Helium / Hydrogen、Claude Opus 5.5 / Sonnet 5.5、Orchestrator）及从历史自动发现的新模型。
- `get_conversation`：查询单个对话的元数据与实时运行状态。
- `read_conversation`：直接读取指定对话的最近几轮问答与最新回复。
- `wait_conversation`：等待目标对话完成运行并返回最新回复（支持 `after_step_index` 精准等待新回复）。
- `send_message`：向同工作区、跨工作区或远端电脑的对话发送消息并唤醒目标对话，默认统一以对话历史气泡形态保存（不传 `model` 保持对方原模型，传 `model` 精准切换），并自动附统一单行标头 `[跨对话 AI 消息 | 来源: ...]`。
- `create_conversation`：按 `project_name` 或 `project_id` 在指定工作区项目中新建对话并执行初始任务（未传标题自动按任务正文提炼标题，未指定模型默认 `gemini-helium-high`）。
- `get_message_status`：查询单条消息投递状态（`pending` / `sent` / `failed`）或查看最近投递历史。

## 安全与防循环机制

- **默认零外联**：未配置 `network.json` 时不监听对外端口，纯本机使用零网络暴露。
- **跨机端到端加密、私网绑定与稳健重试**：跨机直连默认仅允许绑定局域网或虚拟局域网 IP（如 Radmin VPN / Tailscale / ZeroTier / LAN），自动过滤 WSL/Docker/代理虚拟网卡，节点名默认取系统设备名（`os.hostname()`，可随时自定义修改）；全程 Bearer Token 鉴权 + AES-256-GCM 载荷加密；`manage_network` 严格限制仅本机可调；支持只读开关（`allow_remote_write`）、节点白名单（`allowed_peers`）与开机网卡延迟自愈；健康探测与只读幂等请求遇瞬时抖动自动短退避重试，写操作不盲目重试防重复投递，并支持按节点配置 `timeout_ms`。
- **后台防循环**：跳数上限（默认 6 跳，跨重启持久恢复）与往返追踪均在后台静默维护。
- **限流、去重与脱敏**：单对对话 60 秒最多 10 条、全局最多 30 条；5 秒重复内容自动去重；`agentapi` 全程参数数组调用，敏感令牌、房间密码与一次性配对票据自动脱敏。

## 管理与限制

- **启用 / 停用与升级**：在 Antigravity App 左侧 **Plugins > Installed** 中开关 **Conversation Relay**（后台进程随插件同步启停；日常改跨机配网支持实时热重载免重启，更新插件代码后关闭再重新开启一次即可加载新代码）。
- **日志与数据目录**：
  - 日志：`~/.gemini/antigravity/sidecar_data/conv-relay/dispatcher/logs/`
  - 队列与投递记录：`~/.gemini/antigravity/sidecar_data/conv-relay/dispatcher/data/`
  - 跨机配置：`~/.gemini/antigravity/plugin_data/conv-relay/network.json`
- **适用范围**：仅支持 Antigravity App 桌面端（纯 CLI 与云端 Remote Agents 不运行本地后台进程）。
