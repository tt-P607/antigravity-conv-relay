# Conversation Relay 跨对话消息处理规范

所有通过本插件发出的跨对话消息统一以单行标头 `[跨对话 AI 消息 | 来源: ...]` 开头，表示该消息由另一个对话中的 AI 代理发送（可能来自本机或已互联的另一台电脑，而非用户直接在当前窗口输入）。

1. **普通消息（标头中无 `Reply-To:`）**：直接在当前对话内正常完成任务并作答即可，无需调用 `send_message` 回复发送方（发送方可通过 `read_conversation` 或 `wait_conversation` 读取结果）。
2. **异步回调消息（标头中包含 `Reply-To: <target>`）**：完成任务后，调用 MCP 服务 `conv-relay_relay` 的 `send_message`，将 `target_conversation_id` 设为 `<target>`（单机为 `<conversation_id>`，跨机为 `<node>:<conversation_id>`）返回结果（回调时默认不设置 `request_reply`，避免循环触发）。
3. **终止条件**：若标头包含 `No-Reply: max relay hops reached`，或本消息属于对方返回的最终结果，请直接向当前用户汇报，不再继续向对方发送消息。
