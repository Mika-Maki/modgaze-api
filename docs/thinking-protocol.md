# DeepSeek 思考回传与 Anthropic Messages

DeepSeek 工具调用续轮需要带回上游产生的思考内容：Responses 使用 reasoning 项中的 content[].reasoning_text，Chat 使用 reasoning_content / reasoning_text，Messages 使用 thinking 内容块及 signature。中转保持思考模式和客户端显式参数，不通过关闭思考绕过错误。

路由器为 DeepSeek 模型或官方 api.deepseek.com 路由提供进程内回传补全。收到完整响应后，按访问 Key、分组、模型、协议、上游 URL 和上游凭据隔离记录；后续工具调用的 ID、名称及参数完全匹配时，补回客户端遗漏的思考。已有完整内容优先，未知工具调用保持原样。此功能与 responseCompatibility 开关独立。

MergedGroup 默认顺序使用 Key，成功后保持当前 Key，报错后切换下一个。工具续轮先根据已记录的调用确定 URL/Key 并补回思考内容；该 Key 报错时，将已补全的请求交给下一个候选，成功后迁移思考缓存和工具归属。新的 Idempotency-Key 遵循工具归属，已有幂等绑定冲突或原始路由被配置移除时返回 409。调用者、模型和协议之间的缓存保持隔离。

缓存（含工具路由索引）最多 2048 条、16 MiB、保留 1 小时；单条记录最多 1 MiB，单个响应的捕获预算为 2 MiB。超限、过期或进程重启后仍可正常透传客户端提供的完整历史；缓存不落盘，不记录到审计或管理台。修复启用前已经丢失的思考内容不会凭空生成。

成功的 Messages JSON / SSE 响应按协议位置保留 thinking.signature、redacted_thinking.data、tool_use.input 和对应的签名、工具参数增量。普通文本、metadata、错误响应及管理台预览仍进行密文过滤，API 凭据脱敏继续生效。

官方 DeepSeek Messages 路由支持根地址和 /v1 配置，自动补成 /anthropic/v1/messages；原有 /anthropic 和 /anthropic/v1 配置保持兼容。其他主机的地址仍按配置拼接。协议实测和实际请求共用这一规则。

开启非标准回复兼容后，Responses JSON 转 SSE 同时产生 response.reasoning_text.delta 和 response.reasoning_text.done，保留思考内容块及最终快照。

协议参考：

- https://api-docs.deepseek.com/api/create-message
- https://api-docs.deepseek.com/api/create-response
- https://api-docs.deepseek.com/guides/responses_api
