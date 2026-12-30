---
name: conv-relay
description: >-
  在 Antigravity App 的不同独立对话、不同工作区或已互联的多台电脑之间列出项目和对话、读取对话内容、发送消息并等待回复、指定具体模型，或在指定工作区项目中新建对话执行任务。当用户提到跨对话发消息、跨工作区协作、跨电脑派活、查看其他对话内容、列出工作区/对话或在指定项目新建对话时启用。
---

# Conversation Relay 使用指引

通过 MCP 服务 `conv-relay_relay` 与本机或已互联的远端电脑上的独立顶层对话协作。所有工具均支持可选的 `node` 参数（不填为本机，填入远端节点名如 `"workstation"` 即透明路由到对应电脑）。

## 标准工作流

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
