# Cloudflare Tunnel：API 与可选 WebUI

[← 返回 README](../README.md)

默认只发布 **API 8787**。若需发布 WebUI，按下方“可选 WebUI 域名”配置显式公网来源；不需要关闭 Host、Origin 或登录校验。

## 1. 一键启动（named tunnel）

前提：

- 域名已接入 Cloudflare（NS 已指向 Cloudflare）
- 已创建 tunnel，token 在 `/etc/cloudflared/token`（0600）
- Dashboard 里已有 Public Hostname：`api.<域名>` → **http://127.0.0.1:8787**
- 该主机名有 CNAME 指向 `<tunnel-id>.cfargotunnel.com`（Proxied / 橙色云）

```bash
cd modgaze-api
./tunnelup.sh start     # 启动 Modgaze + cloudflared named tunnel
./tunnelup.sh status
./tunnelup.sh restart-tunnel # 只重启 cloudflared，保留 API / WebUI 进程
./tunnelup.sh url       # 优先 TUNNEL_HOST，其次本地域名文件
./tunnelup.sh stop
```

脚本默认使用 `config/local.json`；可用 `MODGAZE_CONFIG` 覆盖。仓库中的 `cf/tunnel.host` 只保留 `api.example.com` 示例。真实域名写入 `cf/tunnel.host.private`（一行，权限 0600，Git 忽略），或通过 `TUNNEL_HOST` 设置；`TUNNEL_HOST_FILE` 可指定其它本地文件。脚本优先使用私有文件，缺少私有文件时才读取示例。不要把真实域名、hosts 映射、Tunnel token、证书或本地日志提交到仓库。

```bash
cp cf/tunnel.host cf/tunnel.host.private
chmod 600 cf/tunnel.host.private
# 编辑 cf/tunnel.host.private，将示例换成自己的域名
```

### 运行实例和升级

Linux 环境需有 Bash、Node、curl、flock 及可读的 /proc。项目内的启停操作串行化。run/*-tunnelup.pid 是私有 JSON 记录，不再是可以直接传给 kill 的数字。它绑定部署目录、PID、进程组、启动时钟和内核 boot ID。存活的旧式数字 PID 不会被自动接管或停止：升级前先用旧版本正常停机；若已升级，先人工核对旧实例归属并正常退出，再执行 start。不要直接依据陈旧文件发送信号。

就绪检查读取运行实例自己的 metrics 地址，并在请求前后核对监听 socket inode 是否属于该监督进程的子进程；只有返回就绪且归属未变才算成功。不要把另一个实例的 /ready 当作本隧道的状态。stop 不依赖启动参数，也不等待无关进程释放端口；隧道停机或路由清理报错时，仍会尝试停止本启动器管理的 API，最后返回非零。非本启动器管理的已有 API 不会被停止。

## 2. Dashboard 两项必须正确

**Public Hostname 的 Service 必须是 HTTP：**

```text
http://127.0.0.1:8787
```

写成 `https://localhost:8787` 会 502 —— 8787 是明文 HTTP，TLS 在 Cloudflare 边缘终止。

**DNS 记录：**

| 类型 | 名称 | 目标 | 代理 |
| --- | --- | --- | --- |
| CNAME | `api` | `<tunnel-id>.cfargotunnel.com` | Proxied（橙色云） |

`<tunnel-id>` 就是 tunnel UUID（token 里的 `t` 字段，或 Dashboard 的 Tunnel 详情页）。没有这条记录，`api.<域名>` 会 NXDOMAIN，浏览器可能报 TLS 类错误。

## 3. 无域名 quick tunnel（可选）

```bash
cf/quick.sh start
cf/quick.sh url
cf/quick.sh stop
```

地址形如 `https://<随机名>.trycloudflare.com`，每次重连都变；只适合临时测试。

## 4. Clash / Android VPN 与隧道传输

脚本默认使用 `auto` 和 IPv4，由 cloudflared 选择传输协议。QUIC 使用 UDP 7844，HTTP/2 使用 TCP 7844；移动网络或 VPN 可能只允许其中一种。不要根据一次连接成功就固定协议：强制 HTTP/2 时，即使 QUIC 可用，也可能一直等待 TCP 连接超时。需要指定协议时可设置 `TUNNEL_PROTOCOL=http2` 或 `quic`，开机脚本也保留显式设置。

默认沿用 Android / Clash 当前路由（`TUNNEL_ANDROID_BYPASS=off`），启动时会移除脚本此前安装的绕过规则，包括复用已有 cloudflared 进程的情况。物理网络有默认路由不代表允许直连 TCP 7844；如果绕过 VPN 后该端口不可达，cloudflared 会持续连接超时，启动命令会等到就绪超时。

仅在已确认物理网络可以直连 TCP 7844、需要绕过 VPN 时，显式启用：

```bash
TUNNEL_ANDROID_BYPASS=auto ./tunnelup.sh restart-tunnel
```

启用后，脚本在 root Android 环境确认物理默认网络，再安装两条范围很窄的策略路由：仅 UID 0、本机发起、发往 `198.41.192.0/24` / `198.41.200.0/24` 的 **TCP 7844** 跳转到 Android 的默认网络规则 `31000`。其他端口、UID、IPv6 与 UDP 不匹配。规则随默认网络选择物理路由，不固定移动网络表号或 IP；停止隧道时只移除脚本自己的规则。非 root、非 Android 或缺少物理默认路由时跳过安装。

此环境变量需要在后续启动时继续提供；脚本不会改写 Clash 的订阅、节点或全局分流配置。Android 若清除了自定义规则，可通过 `start` 重新安装；恢复默认路由可运行 `TUNNEL_ANDROID_BYPASS=off ./tunnelup.sh restart-tunnel`。

可配置项：

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `TUNNEL_PROTOCOL` | `auto` | cloudflared 自动选择；也可指定 `http2` / `quic` |
| `TUNNEL_EDGE_IP_VERSION` | `4` | `4` / `6` / `auto` |
| `TUNNEL_METRICS_ADDRESS` | `127.0.0.1:20241` | 仅允许回环 IPv4 与有效端口 |
| `TUNNEL_START_TIMEOUT` | `90` | 启动就绪等待秒数，1–600 |
| `TUNNEL_ANDROID_BYPASS` | `off` | 沿用 Android / Clash 当前路由；`auto` 显式启用上述绕过规则 |

`start` 和 `status` 使用本机 `/ready` 的 HTTP 状态与 `readyConnections` 判断就绪；进程存在或历史日志中出现注册成功都不能证明当前连接正常。cloudflared 在后台运行，启动命令会打印等待时限与日志路径，并同步等待就绪；超时时显示最近 5 行日志。某些环境启动预检查与 DNS 查询超过 30 秒，因此默认等待 90 秒。启动等待与每次公网 HTTP 请求的延迟是两件事。

DNS fake-ip 是另一层问题。若 `*.v2.argotunnel.com` 被解析成 `198.18.x.x`，需要过滤或真实地址覆盖；即使 DNS 已正确，也仍需检查上述传输链路。两种处理方式：

1. 推荐：在 Clash 的 `fake-ip-filter` 里加 `+.argotunnel.com`，重启 Clash；
2. 或把真实 edge IP 写进 `/etc/hosts`：

```bash
curl -H 'accept: application/dns-json' \
  'https://cloudflare-dns.com/dns-query?name=region1.v2.argotunnel.com&type=A'
# 取 Answer[].data，写两行，例如：
# 198.41.192.7 region1.v2.argotunnel.com
# 198.41.200.13 region2.v2.argotunnel.com
```

## 5. 验证

本机 `/healthz` 只能检查应用处理时间。要定位公网固定延迟，应在实际访问慢的客户端，对同一公网域名记录 DNS、TCP、TLS 和首字节的累计耗时：

```bash
curl --connect-timeout 10 --max-time 40 -sS -o /dev/null \
  -w 'http=%{http_code} dns=%{time_namelookup} tcp=%{time_connect} tls=%{time_appconnect} first_byte=%{time_starttransfer} total=%{time_total}\n' \
  https://api.example.com/healthz
printf 'curl_exit=%s\n' "$?"
```

将域名替换为实际域名。TLS 完成前的长等待属于客户端接入侧；TLS 后的长等待还需区分 Cloudflare 转发和隧道传输。不要把网页抓取工具的总执行时间当成网站 TTFB。

```bash
curl -fsS https://api.<域名>/healthz
curl -fsS https://api.<域名>/v1/models -H "Authorization: Bearer mr-..."
curl -N -sS https://api.<域名>/v1/responses \
  -H "Authorization: Bearer mr-..." -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","input":"你好","stream":true,"max_output_tokens":64}'
```

## 6. 请求审计按访客 IP 分类

在 WebUI → 系统与维护 → 审计日志中开启请求审计和 Request IP，IP 来源选择 `Cloudflare / CF-Connecting-IP`，可信代理保持本机回源地址 `127.0.0.1`、`::1`。请求将按 Tunnel 传来的访客 IP 分类，不会全部归到 cloudflared 的回环地址。仅可信 socket 对端的头生效；其他来源或无效头回退到 socket IP。字段开关、Token、Prompt、Key 指纹、查询接口和保留规则见 [请求审计文档](request-audit.md)。

## 7. 可选 WebUI 域名

例如发布 `https://web.example.com`，在 `config/local.json` 顶层加入：

```json
"adminPublicOrigin": "https://web.example.com"
```

Cloudflare Public Hostname 的 Service 设置为 `http://127.0.0.1:8788`，保留原始公网 Host。保存后重启 Modgaze（此项不热加载）。`adminPublicOrigin` 必须是精确 HTTPS origin，可包含公网非默认端口，但不能包含账号密码、路径、查询或片段；不支持通配符。

HTTP 回源只接受回环地址上的本地代理；不信任任意 `X-Forwarded-*` 头。浏览器 Origin 必须与公网来源一致，Cookie 使用 Secure/HttpOnly/SameSite=Strict，登录及 CSRF 校验不变。公网不能执行首次密码设置；先在服务器本地运行 `npm run admin:password`。

`adminAllowedHosts`（注意不是 `adminAllowHosts`）仅用于 HTTP 直连监听端口的主机名白名单；HTTPS 直连对应 `adminHttps.allowedHosts`。这些列表不会自动把公网 443 映射为内部 8788，也不替代 `adminPublicOrigin`。

验证：

```bash
curl -fsS https://web.example.com/api/auth/status
curl -fsS -H 'Origin: https://web.example.com' https://web.example.com/api/auth/status
```

未登录访问 `/api/state` 应仍返回 401；错误 Host、跨站 Origin 应返回 403。

## 8. 注意事项

- Cloudflare 免费版请求体上限 100 MB；Modgaze `maxBodyBytes` 64 MiB，够用。
- 源站 100 秒不响应会 524；长思考请求必须 `stream: true`，SSE 正常透传。
- 管理台默认不接受边缘终止后的公网 Host；只有配置上面的 `adminPublicOrigin` 后才支持指定的公网 HTTPS 来源。
- API 仍然需要 `mr-...` 虚拟 key；建议在 Cloudflare 侧再开 Rate limiting。
- token 等同连接凭证，只放 `/etc/cloudflared/token`（0600），不要提交。
