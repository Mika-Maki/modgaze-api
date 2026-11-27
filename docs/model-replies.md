# 模型提示词和上游回复兼容

DeepSeek 工具调用思考回传、Messages 签名透传与官方地址规则见 [思考协议兼容](thinking-protocol.md)。

在管理台的模型编辑器里，可分别设置系统提示词和响应兼容开关。配置只影响这个模型；客户端继续使用原来的模型名和 API。私有配置里的模型条目示例：

```json
{
  "id": "support",
  "systemPrompt": "回答售后问题时，先给解决步骤，再解释原因。",
  "responseCompatibility": true,
  "fernetKeyEnv": "MODGAZE_SUPPORT_FERNET_KEY"
}
```

**系统提示词。** 代理向上游生成接口发送请求时才合并提示词。Chat 使用 system 消息，Responses 使用 instructions，Anthropic 使用 system，Google 使用 systemInstruction。调用方的指令和消息保留，清空模型提示词即可恢复原行为。公开模型目录不显示配置。Responses 的结构化 instructions 回显不会返回代理加上的前缀。提示词会发送给上游模型，不能依靠这个设置阻止模型在生成的正文中复述指令。

**回复兼容。** 给返回非标准答复的 Chat Completions 或 Responses 模型打开此开关。例如上游返回 `{"reply":"已完成"}` 时，Chat 客户端从 `choices[0].message.content` 读到 `已完成`，Responses 客户端从消息的 `output_text` 内容块读到相同文本。已存在的公开答案或工具调用优先，避免把相同回复发送两遍；套餐事件和轮次状态仍会过滤。

如果答复字段是 Fernet 密文，`fernetKeyEnv` 填**环境变量名**。在代理服务环境里将该变量设为上游加密时使用的同一把 Fernet 密钥（32 字节的 URL-safe Base64 表示）。不要把密钥值填在模型配置中。普通 Linux 启动继承进程环境；Android 自启入口会清空宿主环境，需要在 chroot 内为代理进程提供该变量，不能依赖交互终端里的 export。更换环境变量后要重启代理。

代理先验证签名，再解密回复。缺少密钥或验签失败不能恢复明文；新生成一把密钥也不能解开已有的密文。内部推理、工具参数和轮次状态不会因为看起来像 Fernet 就被当成回复。

**协议载荷透传。** 成功的 Responses 响应会按字段位置保留 `function_call.arguments`、`custom_tool_call.input`、数组形式的 `encrypted_function_args`、消息/推理/压缩项的 `encrypted_content`，以及 `agent_message` 的加密内容块；对应的 SSE 参数增量、完成事件和响应快照同样保留。此行为不依赖 `responseCompatibility` 或本地解密密钥。普通文本、metadata、错误响应及管理台预览不获得该例外，API 凭证脱敏仍然生效。
