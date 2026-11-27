# 模型协议和上游发现

在「上游分组」配置协议的 Base URL 和鉴权，然后从分组详情添加或编辑模型。模型支持哪些协议和这些协议实际转发到哪里是两件事：默认继承路由，手动选择后取模型允许列表与可用路由的交集。修改模型配置无需重启进程。

| 协议 ID | 原生端点 | 默认上游凭据 |
|---|---|---|
| `chat` | POST /v1/chat/completions | Bearer |
| `responses` | POST /v1/responses | Bearer |
| `messages` | POST /v1/messages | x-api-key |
| `embeddings` | POST /v1/embeddings | Bearer |
| `images` | POST /v1/images/generations | Bearer |
| `google` | POST /v1beta/models/{id}:generateContent、:streamGenerateContent?alt=sse | x-goog-api-key |

图片生成不是 Chat 的图片输入，也不包含 multipart 编辑或 variations。Google 原生调用将模型放在 URL 中、消息放在 `contents[].parts` 中；这不是 OpenAI 兼容端点，不会做协议翻译。

**从上游拉取**只读取模型目录。选中一个模型可导入上游实际声明的输入模态、输入/输出 token 上限、上下文、推理等级和协议；上游不提供的字段保持未知。Google 使用 models.list 和 pageToken 分页。已有分组的拉取只使用已经保存的路由及对应上游凭据，不会拿客户端的 MR Key 去试。

已有分组的操作入口：「上游分组」→ 选择分组 →「模型」→「添加模型」。表单顶部默认选择「手动填写」；切换到「从上游获取并自动填入」即读取已保存路由的模型目录，切换协议路由会重新获取，也可点击「获取上游模型列表」重试。选择一个上游模型后自动填入模型 ID、展示名称和上述能力；填入后仍可修改，点击「添加模型」才会保存。切回手动填写会保留当前草稿并取消未完成的获取；目录为空、获取失败或分组尚无路由时仍可手动添加。没有声明协议的模型会保留当前协议选择。

**协议实测**不同于读取目录。需明确选择要测试的协议后确认，每项会向配置的上游发一个真实请求，可能计费；选择图片生成会请求一张图片。只有成功返回对应原生结构才算已确认；鉴权失败、限流、超时、超大或无法识别的响应均属于未确认，不等同于模型不支持。实测不会单独保存配置，仍需在模型表单中保存。

配置示例（分组片段；示例地址不会提供实际服务）：

~~~json
{
  "id": "multiformat",
  "virtualApiKeys": [{"env": "LOCAL_CLIENT_KEY"}],
  "routes": {
    "embeddings": {"baseURL":"https://openai.example.invalid/v1", "upstreamApiKey":{"env":"OPENAI_KEY"}},
    "images": {"baseURL":"https://openai.example.invalid/v1", "upstreamApiKey":{"env":"OPENAI_KEY"}},
    "google": {"baseURL":"https://google.example.invalid/v1beta", "upstreamApiKey":{"env":"GEMINI_KEY"}}
  },
  "models": [
    {"id":"my-embed", "upstreamModel":"provider-embed", "supportedProtocols":["embeddings"]},
    {"id":"my-image", "upstreamModel":"provider-image", "supportedProtocols":["images"]},
    {"id":"my-gemini", "upstreamModel":"provider-gemini", "supportedProtocols":["google"]}
  ]
}
~~~
