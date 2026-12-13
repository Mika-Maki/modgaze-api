# Modgaze 本地后端与 WebUI 控制台

更新记录与升级说明见 [Changelog](CHANGELOG.md)。

[![CI](https://github.com/Mika-Maki/modgaze-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Mika-Maki/modgaze-api/actions/workflows/ci.yml)

零第三方依赖，Node.js 22.15+（22 LTS）或 24+。默认路由监听 <http://127.0.0.1:8787>，管理台监听 <http://127.0.0.1:8788>。路由按 API key 隔离模型和目标地址；客户端只需要改成本地 base URL，继续发送原来的 key、模型 ID 和原生请求，不需要、也不接受目标 baseURL 参数。

管理台提供完整的本地控制面：上游分组增删改、上游 Key 更新、协议路由、模型目录、虚拟 Key 生成/轮换/撤销、直通 Key、连通性测试、运行参数、配置备份恢复、导入导出、调用日志与实时流量。管理台本身需要管理员密码登录；密码使用 **scrypt + 随机盐** 做哈希后保存，不存储明文，可在服务器本地重置。通过反向代理访问时，首次设置密码、修改密码和备份下载仍只允许服务器本机执行；常规管理在登录后可用。

## Quickstart

要求 Node.js 22.15+（22 LTS）或 24+，零第三方依赖，不需要 `npm install`。默认路由监听 `http://127.0.0.1:8787`，管理台监听 `http://127.0.0.1:8788`，默认都只绑定回环地址。下文 `/path/to/modgaze-api` 为项目目录示例，请替换为实际克隆路径。

```bash
cd /path/to/modgaze-api
npm run import          # 首次生成最小 config/local.json，并一次性打印本地 key
npm run check           # 校验配置
npm run service:start   # 后台启动；前台调试用 npm start
curl -fsS http://127.0.0.1:8787/healthz
```

1. 打开管理台 <http://127.0.0.1:8788>，首次进入设置管理员密码（至少 10 位），之后每次用该密码登录。
2. 在「上游分组」新建分组：填写上游 baseURL、上游 Key、协议和模型。已有 router-preparetion.md 时也可以一次性导入完整配置：`npm run import:preparation -- --source PATH`（不指定 `--source` 会在项目根目录、再上一级目录查找；默认拒绝覆盖，重建加 `--force`，写盘前自动备份到 run/backups）。
3. 客户端 base_url 用 `http://127.0.0.1:8787/v1`（Anthropic SDK 用 `http://127.0.0.1:8787`），key 填第 2 步分组里的凭证；推荐在「本地密钥」生成虚拟 Key（`mr-...`，要求该分组已配置上游 Key）。

验证模型发现（把 `<虚拟 Key>` 换成实际 key）：

```bash
curl -fsS http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer <虚拟 Key>"
```

`npm run import` 生成的是占位配置：单个分组指向不可达的 example.invalid，附带一次性打印的本地 key，只用于验证启动、鉴权和 /v1/models；换成真实上游前不会成功转发生成请求。config/local.json 内含真实 key，不要上传或提交。停止服务用 `npm run service:stop`，日志在 run/modgaze.log。需要后端 HTTPS（8786 / 8789）时见 [docs/https.md](docs/https.md)。

## 启动与管理

首次生成配置、启动与首次登录见上面的 Quickstart。日常操作：

打开管理台：<http://127.0.0.1:8788>。第一次打开时会要求创建管理员密码（至少 10 位）；之后每次打开使用该密码登录。密码哈希保存在 `config/admin-auth.private.json`（0600），不会出现在日志、配置导出或 API 响应里。

重置管理员密码（在服务器终端执行，支持任意时候本地重置）：

```bash
cd /path/to/modgaze-api
npm run admin:password                 # 交互式设置新密码
npm run admin:password -- --status     # 查看是否已设置（不显示哈希）
npm run admin:password -- --generate   # 生成随机密码，明文只打印一次
npm run admin:password -- --remove --yes  # 删除密码文件，下次打开重新初始化
```

重置后旧 WebUI 会话会在下一次请求时失效，重新登录即可。管理员密码与会话都不影响路由客户端使用的虚拟 Key。

重启或停止：

```bash
npm run service:restart
npm run service:stop
```

前台运行使用 npm start；Linux 后台管理使用 service:*，日志 run/modgaze.log，PID 身份文件 run/service.json。两者互斥：后台服务占用 8787/8788 时再跑 npm start 会以 `EADDRINUSE` 退出，先 npm run service:stop 再前台启动。管理台与路由在同一进程内启动；如需关闭管理台，可在启动时加 `--no-admin`。调用、补账和管理日志保存在 `run/logs/logs.sqlite`。即使关闭管理台，路由也会继续记录调用。后台进程独立于当前会话。

通过管理台保存配置会热重载路由（正在进行的请求不受影响）。手动改 `config/local.json` 后，可在管理台点「重载配置」或执行 `npm run service:restart`。监听地址/端口和管理台端口变更需要重启进程后生效。npm run import 在配置已存在时不会覆盖；从源文档重建（npm run import:preparation）默认拒绝覆盖，使用 `npm run import:preparation -- --force` 时，先将旧文件原样备份到项目 `run/backups/backup-<时间>-preparation-<UUID>.json`，再原子替换。备份失败时保留旧配置；自定义 `--output` 也使用项目备份目录。

## WebUI 管理台（8788）

管理台只绑定回环地址，不对外开放。打开 <http://127.0.0.1:8788> 后：

- **控制中枢**提供上游分组、本地密钥、调用日志、系统设置和配置备份入口。
- **上游分组**：新建、编辑、克隆、启用/禁用、删除分组；更新分组级上游 API Key；管理 chat / responses / messages / embeddings / images / google 分组路由与模型级路由覆盖。
- **模型**：添加/编辑/删除模型；设置上游模型名、上下文窗口、最大输出、输入模态、reasoningEfforts、defaults；支持逐行批量导入。上下文和输出上限可以留空，界面显示为「∞」，路由器不会主动截断请求。 手动添加模型时也可读取上游目录，选择模型并带入元数据；协议可手选或从上游探测。详见[模型协议和发现](docs/model-protocols.md)。
- **本地密钥**：生成、查看、复制、重命名、轮换、删除虚拟 Key；管理兼容旧客户端的直通 Key；导出全部虚拟 Key（含明文，下载前有确认）。
- **连通性测试**：从服务端直接请求上游（模型列表或最多 16 tokens 的真实生成），或用虚拟 Key 请求本机路由，验证鉴权与模型发现。测试结果中的上游 Key 会被脱敏。
- **系统与维护**：修改监听地址、路由端口、管理台端口、请求体上限、超时和请求 IP 来源；热重载配置；重启 service 托管进程；查看运行时与文件路径。
- **备份与恢复**：每次写配置前自动备份，保留最近 40 份；可手动打标签、恢复、删除。下载仅限本机控制台，且内容已脱敏（凭证为占位符）。
- **配置导入导出**：脱敏配置可直接下载；完整配置必须重新输入管理员密码后才会由服务端返回。粘贴/选择 JSON 先校验再导入，校验失败不会写盘。
- **日志**（管理台 `#/logs`） 可按 RequestID、协议、时间、模型、分组、Key 指纹、状态和计费结果查找记录，支持导出 CSV 和 JSONL。

### 调用与计费日志

在管理台打开「日志」，输入客户端、平台或上游提供的请求 ID，勾选「精确匹配」后查询。点击记录查看各次上游尝试、HTTP 状态和耗时，以及请求模型、实际转发模型、上游报告模型。详情中的「关联记录」可查找同一 Response 的后续读取或同一 RequestID 的补账。导出遵循当前已执行的筛选条件，包含所有分页。导出文件可能包含 IP 和上游地址，请按核查范围保存和分享。

- 每次请求生成独立的本地 RequestID，通过响应头 `X-Amerge-Request-ID` 返回。客户端的 `X-Request-ID`、`Request-ID`、可选的 `X-AIHub-Request-ID` 与上游返回的请求 ID 分开记录。外部传入的 ID 只用于关联。调用 Key 和上游 Key 只保留 SHA-256 指纹的前 16 位。共享 Key 下的调用者身份待 AIHub Supplier 接入后区分。
- 用量来自上游报告。入账 Token、单价、倍率、币种和本次金额来自本地账本。重复读取只记录差额，缓存修正可为负值。金额字段 `billing.chargeNanos` 的单位为对应币种的十亿分之一。缺失用量和未配置价格分别标记。调用记录保留当时的结算状态，后续 Chat 补账带原 RequestID 单独记录。
- 日志库按每条记录的写入时间滚动保留。最近 7 天保存未压缩的 JSON，满 7 天用 Zstd 8 级压缩每条日志正文，保留查询索引，满 90 天清理。启动时补做停机期间到期的归档和清理。日志清理独立于 Token 账本、配置备份及用户已导出的文件。
- 首次启动从旧 `run/request-audit/`、`run/admin-security/` 的 JSONL 轮转文件导入 90 天内可识别的元数据，保留原始时间和原文件。旧文件可能包含提示词，需单独保管。新版只记录选定元数据，排除对话正文、提示词、原始凭据、Cookie 和查询字符串。旧 `accessLog` 和审计字段开关已停用，原 IP 偏好继续生效。可在「系统设置 → 请求 IP」修改 `logging.requestIp`、`logging.ipSource` 和 `logging.trustedProxies`，仅影响后续调用记录。
- 管理接口 `GET /api/logs` 和 `GET /api/logs/export` 使用管理员会话。类型 `kind` 支持 `request`、`reconciliation`、`admin`、`security` 和 `all`。通过 `q` 搜索，`exact=1` 区分大小写并匹配完整字段。可按 `from`、`to`（Unix 毫秒）、`status`、`protocol`、`billing` 筛选。列表默认 30 条，上限 100 条，后续页使用 `cursor=<next.time>.<next.seq>`，并将 `to` 固定为首页的 `asOf`。导出支持 `format=csv` 和 `format=jsonl`。

### MergedGroup 共享上游池

新建分组时选择 **MergedGroup**，在同一分组中维护多个上游的协议、Base URL 和 API Key 池；每个上游可配置多条 Key。添加或编辑模型时可以绑定指定上游，也可以使用整个共享池。客户端继续使用分组的 MR Key 和本地 Base URL。分组编辑、克隆、启停、模型管理、Key 管理、限流和用量统计沿用普通分组流程。

请求按模型绑定和协议筛选上游，默认顺序使用 URL/Key；成功后保持当前 Key，报错时尝试下一个候选。Key 始终与其配置的 URL 配对，Responses 资源访问固定到创建该 Response 的 URL 和 Key。配置结构、池维护和路由规则见 [MergedGroup 使用说明](docs/merged-groups.md)。

### 模型计价与 Key 金额上限

在「上游分组 → 模型 → 编辑」中，可分别填写每百万输入、缓存输入、输出 Token 的价格，选择 USD 或 CNY，并设置倍率。缓存输入单价留空时按普通输入价计算，倍率留空为 1。未配置价格的模型仍可使用，但不产生金额记录。控制中枢分别展示今日和累计的两种币种，不换汇、不追溯重算旧请求。

例如普通输入 2 USD、缓存输入 0.5 USD、输出 4 USD，倍率 1.25。一次请求有 1000 个输入 Token（含 200 个缓存命中）和 100 个输出 Token，本地结算为 **0.002625 USD**。

在 MR 虚拟 Key 的创建或编辑窗口设置 USD、CNY 各自的累计金额上限；0 或留空表示不限。某币种的已结算费用达到上限时，后续该币种的计价请求返回 `429 billing_quota_exceeded`。已放行请求仍可完成；只结算上游实际报告且可计价的用量，因此这不是供应商账单的硬上限。

Responses 用量按响应生命周期结算：后台任务保留创建时的价格快照，后续获取最终用量时入账；重复 GET、并发轮询和服务重启均不会重复累计。设置 Token 或金额限额的 Key 有待结算后台任务时，新生成请求返回 `429 response_settlement_pending`；读取、取消和完成结算继续可用。JSON、SSE 和压缩响应通过增量提取读取上游用量，大响应不再受原审计缓冲的 1 MiB 门槛影响。恢复方式和升级规则见 [Responses 用量结算](docs/response-accounting.md)。

设限 Key 的 Chat Completions 流式请求强制启用 `stream_options.include_usage`，发送前登记待结算状态，同一预算下的新增生成在结算前返回 `429 chat_settlement_pending`。缺少终态用量、断流和进程重启后保留待结算记录，管理员可按上游实际计数使用[本地对账命令](scripts/reconcile-chat-usage.mjs)恢复。

### 视觉系统与动效

- 视觉层独立在 `public/assets/abyss.css`，不改动基础组件样式文件；深空暗红/黑色径向背景、暗色玻璃、暖金与血红是默认基色。Modgaze 固定为深渊深色模式，不提供浅色主题切换；页面声明 `color-scheme: dark`，并忽略浏览器的 `prefers-color-scheme`。
- 巨眼由 `public/assets/js/eye.js` 生成纯 SVG 几何，用 `Math.atan2` 把鼠标方向映射为瞳孔位移，CSS `cubic-bezier` 负责平滑；点击时先同步收缩到 `scale(.53)`，再由 Web Animations 弹回。
- `public/assets/js/orbit.js` 根据眼睛和卡片的实时尺寸计算四角环绕位置，并以 SVG 贝塞尔曲线绘制粗细、透明度与颜色渐变的血管；卡片悬停/键盘聚焦会点亮对应血管并显示流动脉冲。
- `public/assets/js/views/hub.js` 只负责中枢数据与卡片结构；页面进入、卡片离场、控制台子页入场、弹窗与按钮都有独立的微交互。

### 登录与会话

- 管理员密码只保存 scrypt（N=32768, r=8, p=1）+ 24 字节随机盐 + 64 字节哈希；密码文件权限 0600，失败关闭。
- 登录成功后使用 HttpOnly、SameSite=Strict 会话 Cookie；非 GET 管理请求必须带每个会话独立的 CSRF Token。
- 12 小时绝对过期、2 小时空闲过期；管理员密码变更或本地重置会立即让旧会话失效；服务重启后需重新登录。
- 连续登录失败会触发递进限流；Host 和 Origin 都会校验，防止 DNS rebinding 与跨站请求。
- 管理台只监听 `127.0.0.1`；如需远程访问，请自行使用 SSH 隧道或可信反向代理，不要把 8788 直接暴露到公网。

## 按组并发 / RPM 与管理保护

上游分组的新建、编辑及详情页均可设置共享并发/RPM，`0` 表示无上限（默认）；同组全部 Key 共用配额，不同组独立。管理端另有全局、每来源和登录限额，支持 0 无限；保存热生效，429 返回 Retry-After，轮询自动退避。

## API

| 接口 | 行为 |
| --- | --- |
| POST /v1/chat/completions | OpenAI Chat Completions，JSON / SSE |
| POST /v1/completions | 旧版文本 Completions，使用 chat 路由，上游必须支持该端点 |
| POST /v1/responses | OpenAI Responses，JSON / SSE |
| POST /v1/responses/compact | Responses compact 原生请求转发 |
| GET / DELETE /v1/responses/:id | 检索 / 删除上游 Response |
| GET /v1/responses/:id/input_items | 上游输入项列表 |
| POST /v1/responses/:id/cancel | 取消上游后台 Response |
| POST /v1/messages | Anthropic Messages，JSON / SSE |
| POST /v1/messages/count_tokens | Anthropic token 计数转发 |
| POST /v1/embeddings | OpenAI 向量嵌入 |
| POST /v1/images/generations | OpenAI 图片生成（JSON，不含 multipart 图片编辑） |
| POST /v1beta/models/:model:generateContent | Google 原生 Gemini 内容生成，模型在路径中 |
| POST /v1beta/models/:model:streamGenerateContent?alt=sse | Gemini 原生流式生成 |
| GET /v1/models | 当前 key 的模型与容量元数据 |
| GET /v1/models/:id | 当前 key 的单模型元数据，ID 含斜线时 URL 编码 |
| GET /healthz | 本地存活检查，不调用上游 |

支持 `Authorization: Bearer KEY`、`x-api-key: KEY` 或 `x-goog-api-key: KEY`。请使用请求头，不要把密钥放在查询字符串中。Anthropic 请求默认补 anthropic-version: 2023-06-01，显式版本和 anthropic-beta 原样转发。OpenAI-Beta、OpenAI-Organization、OpenAI-Project、Idempotency-Key、SDK x-stainless-* 等白名单头可以转发，不转发 Cookie、代理凭证或客户端路由头。

## 客户端连接

OpenAI 客户端 base_url = <http://127.0.0.1:8787/v1>；Anthropic 客户端 base_url = <http://127.0.0.1:8787>（SDK 自行追加 /v1/messages）。**推荐 key 填管理台生成的虚拟 Key（mr-...）**，客户端不需要知道真实上游 key；直通 Key 只用于兼容旧客户端。相同模型名可因 key 不同而自动到不同服务，无需添加 provider 前缀。没有默认超级 key，也不允许未知 key 兜底。

以下 API_KEY 使用 shell 环境变量，不能用一个供应商的 key 调另一个分组：

~~~bash
cd /path/to/modgaze-api
read -rsp 'API key: ' API_KEY; echo
export API_KEY
curl --fail-with-body -sS http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer $API_KEY"

# 使用已配置 Responses 路由的分组 Key。
curl --fail-with-body -N http://127.0.0.1:8787/v1/responses \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"your-responses-model","input":"你好","reasoning":{"effort":"high"},"stream":true}'

# 使用已配置 Chat Completions 路由的分组 Key。
curl --fail-with-body -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"your-chat-model","messages":[{"role":"user","content":"你好"}],"reasoning_effort":"high","stream":true}'

# 使用已配置 Messages 路由的分组 Key。
curl --fail-with-body -N http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: $API_KEY" -H 'anthropic-version: 2023-06-01' \
  -H 'Content-Type: application/json' \
  -d '{"model":"your-reasoning-model","max_tokens":4096,"messages":[{"role":"user","content":"你好"}],"thinking":{"type":"enabled"},"stream":true}'
unset API_KEY
~~~

上面的生成示例会调用真实上游并可能计费；自动化测试只调用本机 mock。

## 虚拟 API Key 与脱敏

推荐使用虚拟 key 给本地客户端，不把真实服务商 key 发给客户端：

```json
{
  "groups": [{
    "id": "provider-a",
    "virtualApiKeys": ["mr-local-client-key"],
    "upstreamApiKey": "真实服务商 key",
    "routes": {"responses": {"baseURL": "https://provider.example/v1", "auth": "bearer"}},
    "models": [{"id": "provider-model"}]
  }]
}
```

收到 `mr-local-client-key` 后，路由器只把 `upstreamApiKey` 放入上游 Authorization 或 `x-api-key`；虚拟 key 不会回退直传。虚拟 key 缺少有效上游凭证时启动失败。现有 `apiKeys` 仍兼容真实 key，但新客户端应使用 `virtualApiKeys`。

在 WebUI「本地密钥」里可以直接生成、复制、重命名、轮换和撤销虚拟 Key，保存后立即热重载，不需要重启。也可以继续用命令行批量补齐当前导入配置：

```bash
cd /path/to/modgaze-api
npm run virtual-keys
chmod 600 config/local.json config/virtual-keys.private.json
npm run check
npm run service:restart
```

虚拟 key 写入 `config/virtual-keys.private.json`，文件权限为 0600；命令输出不会打印任何 key。真实 key、虚拟 key 和上游响应中出现的 key 会替换为 `[REDACTED]`；SSE 跨 chunk、gzip/deflate/br 响应也会脱敏，解压后的响应不再保留压缩编码头。

## 原生参数、上下文与图片

- 默认不注入系统提示词，也不裁剪 messages / input / system / instructions。管理员可为单个模型设置系统提示词并开启非标准回复兼容，见[配置及示例](docs/model-replies.md)。完整会话、工具调用与结果、结构化输出、缓存控制、未知扩展字段按原生 JSON 透传。
- Chat 的 reasoning_effort、Responses 的 reasoning、Anthropic 的 thinking / output_config 原样转发，显式 null / false / 0 保留。不强制全局 high，不把某个模型的 max 当所有模型通用能力。
- 图片支持各自协议的原生表示：Chat image_url（远端 URL / data URL）、Responses input_image、Anthropic image.source（base64 / URL）。路由器不下载图片、不转码、不剥离图片块；是否支持该输入由上游模型决定。
- 请求 JSON 在校验后规范化转发，避免重复 model / token / 对象引用字段被上游按不同规则解释；保留原生字段语义，配置 upstreamModel 或 defaults 时再应用对应覆盖/默认值。响应会过滤上游私有元数据：客户端不会收到 `codex.rate_limits` 或 `codex.response.metadata` 事件，其中的套餐、内部模型名和轮次状态也不会随事件返回。成功的 Responses 响应按协议位置选择性保留工具参数、加密参数标记、消息/推理/压缩的 `encrypted_content` 及其对应流式载荷，支持子代理通信和加密状态续接；中转不解密这些协议载荷。普通文本、metadata、错误响应、审计和管理台预览中的 Fernet 密文仍会脱敏，已配置凭证的过滤仍适用于整条响应。开启回复兼容时，模型指定的密钥仅用于还原非标准的加密公开答复，见[回复兼容](docs/model-replies.md)。公开的文本增量、usage 和结束帧保留。响应仍受解压后体积和超时限制，HTTP 4xx/5xx 中的当前 upstreamModel 会还原为本地模型名。HTTP 200 的 SSE 内部错误事件暂不做模型名还原。
- /v1/models 给出 context_window、max_output_tokens、input_modalities、reasoning_efforts、metadata_source、supported_endpoints。上下文容量是配置/本地适配器声明，**不是远端实测**；不会把容量误填成生成 max_tokens，不做估算 token 截断。
- 模型编辑器提供 **OpenAI Standard**（off、low、medium、high、xhigh、max）和 **OpenAI Light**（无 xhigh）。选择并保存预设后，Responses 的 `reasoning.effort: "off"` 和 Chat Completions 的 `reasoning_effort: "off"` 都会在各自原字段改为 `"none"`；未指定不注入，其他显式值原样转发。预设不代表上游保证支持 `none`、`max` 或其他等级。旧版文本 `/v1/completions` 不提供原生思考字段，预设不对它转写。未启用预设的自定义 `reasoningEfforts` 仍仅作为目录声明。
- Responses 生命周期和 previous_response_id 通过调用 Key、分组、创建时模型路由及上游凭据指纹校验所有权；不同 Key 不互读，未知对象返回 404。服务将真实上游响应 ID 的归属记录保存在私有的 run/response-scope/ 目录（最多 10000 条，有效期 1 小时）。同一调用方可在服务重启后继续引用尚未过期的 ID。旧版本的内存记录无法补录；过期、淘汰或由兼容层临时生成的 ID 不可复用。未实现归属映射的 conversation / item_reference 引用拒绝，不再直接透传。文件 ID、向量库 ID、已有容器、保存的 Prompt ID 和 Chat 音频 ID 等未记账上游资源引用也在转发前拒绝（403 / resource_reference_error）；内联文件/图片/音频、普通文本、工具 schema 与参数不受影响。Code Interpreter 仅允许无资源引用的显式 auto 容器。

## 服务端配置

### 上游请求压缩

Zstandard 请求压缩默认关闭。请先确认上游接受 `Content-Encoding: zstd`，并使用提供 `zlib.zstdCompress` 的 Node.js。打开管理台的「上游分组 → 概览 → 上游请求压缩」设置分组默认值。等级可选 **1–22**，开启时默认为 **3**。较低等级通常耗用更少的 CPU，较高等级可能进一步缩小请求体，也会增加压缩时间和内存开销。

普通分组在「路由」中按协议设置，模型独立路由在「编辑模型 → 高级配置」中设置。[共享上游池](docs/merged-groups.md)在「管理共享池」中逐项设置。每个上游都可以选择「跟随分组」「开启」或「关闭」，相同域名下的上游也可使用不同等级。保存后立即生效。

例如，以下分组的 Responses 路由跟随分组使用 3 级，Chat 路由单独使用 1 级，Messages 路由发送普通 JSON。

```json
{
  "id": "example",
  "apiKeys": [{"env": "LOCAL_ROUTER_KEY"}],
  "upstreamApiKey": {"env": "PROVIDER_KEY"},
  "zstdRequest": {"enabled": true, "level": 3},
  "routes": {
    "responses": {"baseURL": "https://models.example.com/v1"},
    "chat": {"baseURL": "https://models.example.com/v1", "zstdRequest": {"enabled": true, "level": 1}},
    "messages": {"baseURL": "https://models.example.com/v1", "zstdRequest": {"enabled": false}}
  },
  "models": [{"id": "example-model"}]
}
```

配置文件中，在分组、协议路由、模型独立路由或池项上设置 `zstdRequest`。路由或池项省略此字段时继承分组。模型独立路由会替换原协议路由，直接继承分组默认值。通过管理 API 更新时，省略字段保留原设置，传 `"zstdRequest": null` 清除该层设置。修改开关会保留已选等级。

客户端仍向路由器提交普通 JSON。路由器应用模型参数后压缩最终正文。共享池换到另一上游时按新上游的设置重新编码。管理台的直连生成测试、协议实测遵循相同设置。无正文的请求省略压缩头。

### 上游备用入口

在 `config/local.json` 顶层配置 `upstreamFallbacks`，为同一服务指定备用入口。主备映射独立于压缩开关。两端填写完整的 HTTPS 源，省略路径和末尾斜杠，且只允许单向切换。**备用入口会收到同一份请求正文和凭据**，请仅配置可信、可共享凭据的入口。

```json
{
  "upstreamFallbacks": {
    "https://primary.example.com": "https://backup.example.com"
  }
}
```

每次请求从主站开始。在总超时预算内，连接失败、收到响应头前的网络错误或上游超时，以及 HTTP 500、502、503、504、520–526、530 会触发一次备用请求。路由沿用原路径、查询参数、凭据和编码后的正文。用户取消、HTTP 4xx 和已开始返回的响应均不触发主备切换。若主站已处理请求却在响应前断连，重发可能产生重复用量。共享池的候选切换规则独立运行。管理台模型目录查询和模型测试也使用主备映射。

旧配置中的 `zstdRequestOrigins` 仍可为没有显式设置的上游按 HTTPS 源启用 3 级压缩。`zstdRequestFallbacks` 仍要求主备都列在旧列表中。迁移时可将映射改名为 `upstreamFallbacks`，两种映射只能保留一种。

### 分组与路由

config/local.json 的 groups 按真实 key 合并。每组 apiKeys 决定哪些凭证能访问它，routes 决定协议目标；models 限定模型集合。model.routes 可覆盖组路由以支持相同 key 下不同模型的目标。baseURL 只能在服务端配置，不出现在模型发现响应。

~~~json
{
  "host": "127.0.0.1",
  "port": 8787,
  "adminPort": 8788,
  "groups": [{
    "id": "example",
    "name": "Provider A",
    "note": "团队共享通道，按月对账",
    "enabled": true,
    "apiKeys": [{"env": "LOCAL_ROUTER_KEY"}],
    "upstreamApiKey": {"env": "PROVIDER_KEY"},
    "routes": {"responses": {"baseURL": "https://api.openai.com/v1", "auth": "bearer"}},
    "models": [{
      "id": "client-visible-model",
      "upstreamModel": "provider-model",
      "contextWindow": 128000,
      "maxOutputTokens": 16384,
      "input": ["text", "image"],
      "reasoningEfforts": {"low": "low", "high": "high"},
      "defaults": {"responses": {"reasoning": {"effort": "high"}}}
    }]
  }]
}
~~~

apiKeys 支持多个本地别名 key；不配置 upstreamApiKey 时直接转发收到的原 key。凭证优先级 route.upstreamApiKey > group.upstreamApiKey > 请求 key；生产导入配置默认直传。环境引用在加载配置时解析。别名只改请求 model，响应中的 model 仍保留上游原值。defaults 仅递归填缺省字段，绝不覆盖显式设置。

`adminPort` 默认 8788，也可用 `--admin-port N` 或 `MODGAZE_ADMIN_PORT` 覆盖（旧的 `MODELROUTER_ADMIN_PORT` 仍兼容）；`--no-admin` 只启动路由不启动管理台。`name`、`note`、`enabled`（默认 true）是管理台使用的展示/控制字段；`enabled: false` 的分组仍保留在文件中用于脱敏和恢复，但不会接受客户端鉴权。`virtualKeyMeta` / `apiKeyMeta` 是管理台保存的标签与创建时间元数据（按 Key 的 SHA-256 前缀索引，不含 Key 本身），可安全保留。

baseURL 使用 API 前缀而不是完整端点：/v1 不再重复追加；根域名追加 /v1；/anthropic 追加 /v1 后成为 /anthropic/v1/messages。已包含版本的自定义前缀也保留。不要填 /chat/completions 或 /messages 完整路径。

默认最大请求体 64 MiB（包含 base64 图片）；maxBodyBytes 可调整。upstreamTimeoutMs 默认 120000，为上游 socket 空闲超时；requestTimeoutMs 默认 600000，为从接收请求头后开始计算的请求体接收与上游响应共享总期限。长思考/大输出可调高。配置必须 0600，私密 config 目录 0700；示例文件使用前需 chmod 600。支持 --config PATH、`MODGAZE_CONFIG`，或兼容的 `MODELROUTER_CONFIG`。

## 边界与故障行为

**这是原生协议路由，不进行格式互译。** `supportedProtocols` 缺省时继承实际配置的路由；显式数组只允许其中同时有路由的协议，`[]` 不允许任何协议。只有模型声明并不会创建上游路由。

未知 key=401，未授权模型=404，非法 JSON/路由参数=400，请求体接收超时=408，请求体超限=413，客户端提交压缩请求体=415，连接失败=502，未开始响应前的超时=504。流已经开始后发生异常会断开，不伪造成功结束帧。上游错误状态、错误正文、Retry-After、限流头原样返回；因此上游正文自己包含的域名等信息并不被路由器审查/清洗。

普通分组默认单次转发。配置了[备用入口](#上游备用入口)的上游可在同一服务内切换一次。MergedGroup 还可在候选池内顺序切换，流已开始后不重放。Responses 资源归属及执行结果不确定的幂等重试保持原路由。上游重定向不被跟随。路由绑定 loopback；管理台只绑定 loopback 且需要登录，不开放任意 URL 转发，不自动读取/跟随客户端传入的 base_url。默认无 CORS，仅面向本地后端/SDK。非流式请求正文在内存中受限缓冲，流式响应不整段缓存。文件上传、Realtime/WebSocket、跨协议转换和本地持久对话库不在当前接口范围内。

## 文件

- src/router.mjs：配置校验、key 分组、模型发现、原生协议代理、热重载与指标回调。
- `src/request-compression.mjs` 负责 Zstd 请求压缩、配置校验与上游备用入口选择。
- src/server.mjs：私密配置加载、环境 key 引用、路由 + 管理台启动/退出。
- src/config.mjs：配置读取、原子写入、备份、权限与秘密引用校验。
- src/admin.mjs：管理台装配层：选项、运行时状态、会话/鉴权、请求校验与分发。
- src/admin-http.mjs：Cookie、JSON/文本响应与受限 JSON 请求体读取。
- src/admin-sessions.mjs：内存会话、CSRF、绝对/空闲过期与清理。
- src/admin-static.mjs：管理台静态资源、CSP 与符号链接校验。
- src/admin-keys.mjs：密钥生成、访问 Key 辅助、协议与模型入参归一。
- src/admin-probe.mjs：分组上游测试与本地路由连通性测试。
- src/admin-routes-groups.mjs：分组、模型、协议路由与访问密钥管理接口。
- src/admin-routes-system.mjs：运行参数、配置导入导出、备份与服务控制。
- src/admin-auth.mjs：scrypt 加盐密码哈希、密码文件读写。
- src/admin-store.mjs：配置变更事务、分组/密钥/模型/路由校验与展示脱敏。
- src/metrics.mjs：进程内实时请求指标。
- src/secrets.mjs：流式敏感值脱敏。
- scripts/admin-password.mjs：本地管理员密码设置/重置/状态。
- scripts/init-config.mjs：生成最小 config/local.json（npm run import），不需要准备文档。
- scripts/import-preparation.mjs：从 router-preparetion.md 生成完整本地配置（npm run import:preparation）。
- scripts/service.mjs：Linux 后台服务启停，不依赖 systemd。
- scripts/virtual-keys.mjs：为现有配置批量生成虚拟 Key。
- public/index.html、public/styles.css、public/assets/app.js、public/assets/js/*：无外部依赖的 WebUI。
- test/router.test.mjs、test/virtual-keys.test.mjs、test/regressions.test.mjs：路由与脱敏回归。
- `test/request-compression.test.mjs` 验证请求编码、分组与上游设置、热重载和主备切换。
- test/admin-auth.test.mjs、test/admin.test.mjs：密码哈希、登录/CSRF、管理 CRUD、备份、上游测试回归。
- .github/workflows/ci.yml：GitHub Actions 流水线，在 Node 22/24/26 上执行 npm test。
- docs/https.md：HTTPS/TLS 配置教程（证书生成、监听配置、客户端信任、管理台 TLS）。
- config/example.json：无真实密钥的独立配置示例。

验证使用 npm test；它不验证真实供应商当前可用性、实际上下文窗口或账单。远端鉴权、余额、模型权限仍由对应供应商判断。

## License

MIT，见 [LICENSE](LICENSE)。

Copyright (c) 2026 Mika-Maki
