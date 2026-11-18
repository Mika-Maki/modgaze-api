#!/usr/bin/env bash
# tunnelup.sh — 一键启动 Modgaze + Cloudflare named tunnel（token 模式）
# 用法: ./tunnelup.sh start|stop|restart|restart-tunnel|status|url
# 可选环境变量:
#   MODGAZE_CONFIG   指定配置，默认 config/local.json
#   TUNNEL_TOKEN_FILE 默认 /etc/cloudflared/token
#   TUNNEL_HOST      公网域名，例如 api.example.com
#   TUNNEL_HOST_FILE 域名文件；默认优先 cf/tunnel.host.private（不提交）
#   TUNNEL_PROTOCOL 默认 auto；可选 http2/quic/auto
#   TUNNEL_EDGE_IP_VERSION 默认 4；可选 4/6/auto
#   TUNNEL_METRICS_ADDRESS 默认 127.0.0.1:20241（仅允许回环监听）
#   TUNNEL_START_TIMEOUT 默认 90 秒
#   TUNNEL_ANDROID_BYPASS 默认 off；auto 启用 Android 隧道 TCP 绕过 VPN
set -uo pipefail
umask 077

ROOT=$(cd "$(dirname "$0")" && pwd -P)
RUN="$ROOT/run"
TOKEN_FILE="${TUNNEL_TOKEN_FILE:-/etc/cloudflared/token}"
TUNNEL_PROTOCOL="${TUNNEL_PROTOCOL:-auto}"
TUNNEL_EDGE_IP_VERSION="${TUNNEL_EDGE_IP_VERSION:-4}"
TUNNEL_METRICS_ADDRESS="${TUNNEL_METRICS_ADDRESS:-127.0.0.1:20241}"
TUNNEL_START_TIMEOUT="${TUNNEL_START_TIMEOUT:-90}"
MODGAZE_LOG="$RUN/modgaze-tunnelup.log"
TUNNEL_LOG="$RUN/cloudflared-tunnelup.log"
MODGAZE_PID="$RUN/modgaze-tunnelup.pid"
TUNNEL_PID="$RUN/cloudflared-tunnelup.pid"
HOST_FILE="${TUNNEL_HOST_FILE:-$ROOT/cf/tunnel.host.private}"
if [ -z "${TUNNEL_HOST_FILE:-}" ] && [ ! -f "$HOST_FILE" ]; then
  HOST_FILE="$ROOT/cf/tunnel.host"
fi
secure() { node "$ROOT/scripts/secure-launch.mjs" "$@"; }
# url only reads host configuration; it does not need or touch runtime files.
case "${1:-}" in
  start|stop|restart|restart-tunnel|status)
    secure directory "$RUN" || exit 1
    exec 9<"$RUN" || exit 1
    flock -x -w 5 9 || { echo "another tunnel operation is active" >&2; exit 1; }
    if [[ $1 != stop ]]; then
      secure check "$MODGAZE_LOG" "$TUNNEL_LOG" "$MODGAZE_PID" "$TUNNEL_PID" || exit 1
    fi
    ;;
esac

host() {
  if [ -n "${TUNNEL_HOST:-}" ]; then printf '%s\n' "$TUNNEL_HOST"; return; fi
  [ -f "$HOST_FILE" ] && head -n1 "$HOST_FILE" || true
}
health() { curl --noproxy '*' -fsS -m 2 http://127.0.0.1:8787/healthz >/dev/null 2>&1; }
state() { node "$ROOT/scripts/boot-state.mjs" "$@"; }

validate_tunnel() {
  case "$TUNNEL_PROTOCOL" in http2|quic|auto) ;; *) echo 'invalid TUNNEL_PROTOCOL' >&2; return 1;; esac
  case "$TUNNEL_EDGE_IP_VERSION" in 4|6|auto) ;; *) echo 'invalid TUNNEL_EDGE_IP_VERSION' >&2; return 1;; esac
  if [[ ! $TUNNEL_METRICS_ADDRESS =~ ^127\.0\.0\.1:([1-9][0-9]{0,4})$ ]] ||
    (( 10#${BASH_REMATCH[1]:-0} < 1 || 10#${BASH_REMATCH[1]:-0} > 65535 )); then
    echo 'TUNNEL_METRICS_ADDRESS must be 127.0.0.1:<port>' >&2; return 1
  fi
  if [[ ! $TUNNEL_START_TIMEOUT =~ ^[1-9][0-9]{0,2}$ ]] || (( TUNNEL_START_TIMEOUT > 600 )); then
    echo 'TUNNEL_START_TIMEOUT must be 1..600 seconds' >&2; return 1
  fi
}

tunnel_ready() {
  local proof
  proof=$(state metrics cloudflared) || return 1
  curl --noproxy '*' -fsS -m 2 "http://${proof% *}/ready" 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{try{const r=JSON.parse(s);process.exit(r.status===200&&Number.isInteger(r.readyConnections)&&r.readyConnections>0?0:1)}catch{process.exit(1)}})' || return 1
  [[ $(state metrics cloudflared) == "$proof" ]]
}

wait_tunnel() {
  local deadline=$((SECONDS + TUNNEL_START_TIMEOUT))
  echo "tunnel: waiting for connection (timeout=${TUNNEL_START_TIMEOUT}s); log: $TUNNEL_LOG"
  while (( SECONDS < deadline )); do
    if tunnel_ready; then
      echo "tunnel: ready pid=$(state pid cloudflared)"; return 0
    fi
    sleep 0.25
  done
  echo "tunnel: 未在 $TUNNEL_START_TIMEOUT 秒内就绪；查看 $TUNNEL_LOG" >&2
  secure read "$TUNNEL_LOG" | tail -n 5 >&2 || true
  return 1
}

pick_config() {
  if [ -n "${MODGAZE_CONFIG:-}" ]; then printf '%s\n' "$MODGAZE_CONFIG"; return; fi
  if [ -f "$ROOT/config/local.json" ]; then printf '%s\n' "$ROOT/config/local.json"; return; fi
  printf '%s\n' "$ROOT/config/local.json"
}

start_modgaze() {
  local existing rc
  if existing=$(state pid modgaze); then
    if health; then echo "modgaze: already up pid=$existing"; return 0; fi
    echo "modgaze: existing instance not ready" >&2; return 1
  else rc=$?; [[ $rc == 3 ]] || return "$rc"; fi
  if health; then echo "modgaze: external API already up (not managed)"; return 0; fi
  local cfg; cfg=$(pick_config)
  [ -f "$cfg" ] || { echo "modgaze: config not found: $cfg" >&2; return 1; }
  secure launch-owned "$MODGAZE_LOG" "$MODGAZE_PID" once node "$ROOT/src/server.mjs" --config "$cfg" || return 1
  local i
  for i in $(seq 1 80); do
    if health; then echo "modgaze: up (config=$cfg)"; return 0; fi
    sleep 0.25
  done
  echo "modgaze: failed to start; see $MODGAZE_LOG" >&2
  secure read "$MODGAZE_LOG" | tail -n 5 >&2 || true
  return 1
}

start_tunnel() {
  validate_tunnel || return 1
  local rc
  if state pid cloudflared >/dev/null; then
    # Reconcile routing even when reusing a connector started with old settings.
    node "$ROOT/scripts/tunnel-network.mjs" ensure || return 1
    wait_tunnel; return $?
  else rc=$?; [[ $rc == 3 ]] || return "$rc"; fi
  [ -r "$TOKEN_FILE" ] || { echo "tunnel: missing token $TOKEN_FILE" >&2; return 1; }
  if ! grep -q 'argotunnel' /etc/hosts 2>/dev/null; then
    echo "warn: /etc/hosts 没有 argotunnel edge 覆盖，Clash fake-ip 可能让隧道注册失败" >&2
  fi
  node "$ROOT/scripts/tunnel-network.mjs" ensure || return 1
  secure launch-owned "$TUNNEL_LOG" "$TUNNEL_PID" loop cloudflared tunnel \
    --protocol "$TUNNEL_PROTOCOL" --edge-ip-version "$TUNNEL_EDGE_IP_VERSION" \
    --metrics "$TUNNEL_METRICS_ADDRESS" run --token-file "$TOKEN_FILE" || return 1
  wait_tunnel
}

stop_tunnel() {
  state stop cloudflared || return 1
  node "$ROOT/scripts/tunnel-network.mjs" remove
}
stop_all() {
  local result=0
  stop_tunnel || result=1
  state stop modgaze || result=1
  return "$result"
}

status() {
  local result=0
  if health; then echo "modgaze: up"; else echo "modgaze: down"; result=1; fi
  if state pid cloudflared >/dev/null; then
    if tunnel_ready; then echo "tunnel: ready pid=$(state pid cloudflared)";
    else echo "tunnel: process running, not ready pid=$(state pid cloudflared)"; result=1; fi
  else echo "tunnel: down"; result=1; fi
  node "$ROOT/scripts/tunnel-network.mjs" status || result=1
  local h; h=$(host)
  [ -n "$h" ] && echo "url: https://$h"
  secure read "$TUNNEL_LOG" | tail -n 3 | sed 's/^/  /' || true
  return "$result"
}

case "${1:-}" in
  start)
    start_modgaze || exit 1
    start_tunnel || exit 1
    status
    ;;
  stop)
    stop_all
    ;;
  restart)
    validate_tunnel || exit 1
    stop_all && start_modgaze && start_tunnel && status
    ;;
  restart-tunnel)
    validate_tunnel || exit 1
    stop_tunnel || exit 1
    start_tunnel || exit 1
    status
    ;;
  status)
    status
    ;;
  url)
    h=$(host)
    [ -n "$h" ] || { echo "TUNNEL_HOST 未设置，可写入 cf/tunnel.host.private" >&2; exit 1; }
    echo "https://$h"
    ;;
  *)
    echo "usage: $0 start|stop|restart|restart-tunnel|status|url" >&2
    exit 2
    ;;
esac
