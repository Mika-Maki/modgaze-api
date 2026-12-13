# MergedGroup

MergedGroup 使用 `type: "merged"`，将上游连接统一保存在分组的 `upstreams` 池中。普通分组继续使用 `routes`，已有配置保持兼容。

## 管理台操作

1. 打开「上游分组 → 新建」，分组类型选择 **MergedGroup · 共享上游池**。
2. 添加上游，填写唯一 ID、名称、协议、Base URL，每行填写一条 API Key。每项代表一个 URL 与其 Key 池；一个地址提供多种协议时，可分别添加池项。
3. 选择分组默认的 Zstd 请求压缩设置。每个上游可以跟随分组、单独开启并选择 1–22 级，或单独关闭。填写模型 ID 并创建，管理台生成分组的 MR Key。
4. 「编辑模型」中的共享上游选择指定模型使用的池项。未勾选时使用所有已启用、协议匹配的上游。`upstreamModel` 仍可配置实际发送给上游的模型名。
5. 在详情页「管理共享池」添加或移除上游、增补 Key、取消勾选旧 Key。已有 Key 以掩码显示，通过 ID 保留，保存时无需重新输入。已有上游 ID 固定，名称、地址、协议、鉴权和启用状态可编辑。
6. 添加模型时可选择池项获取模型目录，管理台使用该池项的首个 Key；连通性测试和协议探测使用模型绑定范围内首个匹配的 URL/Key。

## 配置示例

以下为结构示例，环境变量提供实际密钥：

```json
{
  "groups": [{
    "id": "combined",
    "type": "merged",
    "name": "共享模型组",
    "virtualApiKeys": [{"env": "MODGAZE_CLIENT_KEY"}],
    "zstdRequest": {"enabled": true, "level": 3},
    "upstreams": [
      {
        "id": "provider-a",
        "name": "上游 A",
        "protocol": "chat",
        "baseURL": "https://provider-a.example/v1",
        "apiKeys": [{"env": "PROVIDER_A_KEY_1"}, {"env": "PROVIDER_A_KEY_2"}]
      },
      {
        "id": "provider-b",
        "protocol": "chat",
        "baseURL": "https://provider-b.example/v1",
        "zstdRequest": {"enabled": false},
        "apiKeys": [{"env": "PROVIDER_B_KEY"}]
      }
    ],
    "models": [
      {"id": "common-model"},
      {"id": "special-model", "upstreamModel": "provider-model-name", "upstreamIds": ["provider-b"]}
    ]
  }]
}
```

示例中，`provider-a` 的两个 Key 都跟随分组使用 Zstd 3 级，`provider-b` 使用普通 JSON。上游切换后，路由器会按新池项重新编码正文。池项的 `enabled` 控制是否参与选路，`zstdRequest.enabled` 只控制发往该上游的请求压缩。仅对接受 Zstd 请求体的上游开启[请求压缩](../README.md#上游请求压缩)。

`protocol` 支持 `chat`、`responses`、`messages`、`embeddings`、`images`、`google`。`auth` 可省略并跟随协议，或指定 `bearer`、`x-api-key`、`x-goog-api-key`。`enabled` 默认为 `true`。每项至少保留一个有效 Key，每个模型至少保留一个启用的绑定上游；变更导致绑定失效时，整个保存事务被拒绝，原配置保持不变。

模型的 `upstreamIds` 省略、设为 `null` 或 `[]` 表示整个池；指定 ID 时只从所选项路由。`supportedProtocols` 仍决定模型对外开放的协议。MergedGroup 使用池与模型绑定代替分组 `routes`、分组 `upstreamApiKey` 和模型路由覆盖。

## 路由规则

DeepSeek 工具续轮先使用已记录的 URL/Key 并补全思考内容。该 Key 报错后，完整续轮请求会转交下一个候选 Key；成功后迁移对应思考缓存和工具归属。原始路由被配置删除或与已有幂等绑定冲突时返回 409，详见 [思考协议兼容](thinking-protocol.md)。

- 默认按配置中的上游及 Key 顺序选择第一个可用 URL/Key，成功后继续使用当前 Key。HTTP 4xx/5xx、连接失败或超时会推进到下一个候选；相同协议和绑定子集的模型共享当前位置。热重载保留仍存在的当前 Key，进程重启从配置首项开始。
- 响应头发出前，失败请求在原有总超时预算内自动尝试下一个候选；一次请求中每个 URL/Key 最多尝试一次，全部失败返回最后一次错误，后续请求从首项重新开始。已开始的响应流保持原连接，流中错误或断连推进后续请求的默认 Key，本次流不重放。客户端参数校验、认证和本地配额错误不触发上游切换。
- 携带 `Idempotency-Key` 的新请求默认使用当前 Key，后续重试遵循已绑定的 URL/Key。收到明确 HTTP 错误后，绑定随顺序切换推进；连接中断等执行结果不确定的错误保留原幂等归属，避免重放到另一账户。新绑定在资源授权、正文体积和额度校验通过后、首次发送前建立。本地拒绝请求不占用绑定容量。当前进程最多保留 10000 个活动绑定，每个 owner 最多 1000 个，固定有效期 24 小时；对应容量已满返回 `503`，已绑定上游被移除、停用或换 Key 后返回 `409`。幂等绑定不跨进程重启保存。

设限 Chat 流式请求仅对明确的 4xx 拒绝进行候选切换；5xx 或连接中断保留待结算登记，先核实消耗再恢复生成。
- Responses 检索、删除、取消和 `previous_response_id` 续写使用创建时的 URL/Key。池重排序与普通热重载不改变归属；移除、停用对应上游或删除该 Key 后，旧对象返回 `404`。
- 全部分组访问 Key 共用原有分组并发/RPM；MR Key 的过期、Token 和金额限额保持原有规则。池中的真实上游 Key 用于转发，本身不会自动成为本地访问 Key。
- 保存后热重载。Key 保存在原有 `0600` 配置文件中，环境变量引用保持原样；普通 API 响应、脱敏导出、备份下载和上游响应过滤均覆盖整个池。

## 管理 API

创建使用 `POST /api/groups`，传 `type`、`upstreams` 和 `models`，无需 `routes`。编辑池使用 `PATCH /api/groups/:id` 的 `upstreams` 数组：数组整体替换池，现有项按 `id` 合并。

- 省略项内 `apiKeys`：保留该项全部旧 Key。
- 提供 `apiKeys`：替换该项 Key 列表。字符串或 `{"env": "NAME"}` 添加密钥；`{"id": "已返回的密钥ID"}` 保留当前池项中的旧密钥。
- 从数组移除池项：删除该上游；先调整引用该项的模型绑定。
- 省略池项的 `zstdRequest` 会保留已有设置。发送 `"zstdRequest": {"enabled": true, "level": 1}` 可指定独立等级，发送 `"zstdRequest": null` 恢复跟随分组。

模型增改沿用 `POST /api/groups/:id/models` 和 `PATCH /api/groups/:id/models/:modelId`，通过 `upstreamIds` 修改绑定。已保存池的目录发现使用 `POST /api/groups/:id/discover`，传 `{"upstreamId": "provider-a"}`；协议可同时指定并须与该池项一致。

主动协议实测 `POST /api/groups/:id/probe-protocols` 可携带草稿 `upstreamIds`，只使用已保存池中的对应连接，不保存草稿模型。修改绑定会取消旧实测。池项的 `project` / `organization` 可设置 OpenAI 项目与组织上下文，保存、转发、目录发现和测试使用同一组请求头；传 `null` 清除该字段。
