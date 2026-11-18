#!/usr/bin/env bash
# check_relay.sh — 判定一个 OpenAI 兼容中转站是"真转发"还是"空壳/假额度"
# 用法: ./check_relay.sh <BASE_URL> <API_KEY> [MODEL]
# 例:   ./check_relay.sh https://api.example.com/v1 mr-xxxx gpt-5
set -uo pipefail

BASE="${1:?usage: check_relay.sh <BASE_URL> <API_KEY> [MODEL]}"
KEY="${2:?missing api key}"
MODEL="${3:-gpt-5}"
NONCE="canary-$(date +%s)-$RANDOM"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
ok(){ printf '  [PASS] %s\n' "$1"; PASS=$((PASS+1)); }
no(){ printf '  [FAIL] %s\n' "$1"; FAIL=$((FAIL+1)); }
hdr(){ printf '  ....   %s\n' "$1"; }

echo "== 1. 密钥 / 模型列表 =="
code=$(curl -sS -m 20 -o "$TMP/models.json" -D "$TMP/models.hdr" -w '%{http_code}' \
  -H "Authorization: Bearer $KEY" "$BASE/models")
hdr "HTTP $code"
if [ "$code" = "200" ]; then
  ok "密钥有效，/models 可读"
  tr ',' '\n' < "$TMP/models.json" | grep -o '"id":"[^"]*"' | head -40
else
  no "密钥无效或不可用: $(head -c 160 "$TMP/models.json")"
fi

echo "== 2. 上游指纹（响应头）=="
grep -iE '^(openai-|x-ratelimit|anthropic-ratelimit|cf-|server:|x-request-id|via|server-timing)' "$TMP/models.hdr" \
  | sed 's/^/  /' | head -20
grep -qiE '^openai-organization|^openai-processing-ms' "$TMP/models.hdr" && \
  hdr "出现 openai-* 头：疑似直连/透传官方 API"

echo "== 3. Responses API 真跑（检测是否为 mock 回包）=="
code=$(curl -sS -m 60 -o "$TMP/resp.json" -D "$TMP/resp.hdr" -w '%{http_code}' \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"input\":\"Repeat exactly this token and nothing else: $NONCE\",\"max_output_tokens\":64}" \
  "$BASE/responses")
hdr "HTTP $code ($(wc -c < "$TMP/resp.json") bytes)"
if [ "$code" = "200" ] && grep -q "$NONCE" "$TMP/resp.json"; then
  ok "模型真实回显 canary，非固定 mock"
  grep -o '"total_tokens":[0-9]*' "$TMP/resp.json" | head -2 | sed 's/^/  /'
elif [ "$code" = "200" ]; then
  no "200 但没回显 canary —— 可能是模板/降级模型"
  head -c 300 "$TMP/resp.json"
else
  no "调用失败: $(head -c 200 "$TMP/resp.json")"
fi

echo "== 4. Chat Completions 兼容性 =="
code=$(curl -sS -m 60 -o "$TMP/chat.json" -w '%{http_code}' \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"say $NONCE\"}],\"max_tokens\":32}" \
  "$BASE/chat/completions")
hdr "HTTP $code"
if [ "$code" = "200" ]; then ok "chat/completions 可用"; else no "chat/completions: $(head -c 160 "$TMP/chat.json")"; fi

echo "== 5. Anthropic 形态 /messages =="
code=$(curl -sS -m 60 -o "$TMP/msg.json" -w '%{http_code}' \
  -H "x-api-key: $KEY" -H 'anthropic-version: 2023-06-01' -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":32,\"messages\":[{\"role\":\"user\",\"content\":\"say $NONCE\"}]}" \
  "$BASE/messages")
hdr "HTTP $code"
if [ "$code" = "200" ]; then ok "/messages 可用（双协议网关）"; else no "/messages: $(head -c 160 "$TMP/msg.json")"; fi

echo
echo "== 结论 =="
printf '  PASS=%d FAIL=%d\n' "$PASS" "$FAIL"
if [ "$PASS" -ge 3 ]; then
  echo "  -> 能真跑的中转；但额度/账号随时被掐，别把隐私内容发进去。"
else
  echo "  -> 当前不可用。若宣称'限时销毁'，拿新 key 在销毁前 1 分钟内复测。"
fi
