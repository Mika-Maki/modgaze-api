#!/usr/bin/env bash
# One boot attempt sequence; exits after startup, no permanent polling daemon.
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$ROOT"
export TUNNEL_PROTOCOL="${TUNNEL_PROTOCOL:-auto}" TUNNEL_EDGE_IP_VERSION=4
export TUNNEL_METRICS_ADDRESS="${TUNNEL_METRICS_ADDRESS:-127.0.0.1:20241}" TUNNEL_START_TIMEOUT="${TUNNEL_START_TIMEOUT:-90}"
export TUNNEL_ANDROID_BYPASS="${TUNNEL_ANDROID_BYPASS:-off}"
# tunnelup checks stale identities under its operation lock.
for attempt in 1 2 3 4 5 6; do
  printf '%s Modgaze startup attempt %s/6\n' "$(date -Is)" "$attempt"
  # tunnelup reconciles routing on each attempt, including an existing connector.
  if bash "$ROOT/tunnelup.sh" start; then
    printf '%s Modgaze and tunnel are ready\n' "$(date -Is)"
    exit 0
  fi
  if (( attempt < 6 )); then sleep 10; fi
done
echo 'Boot readiness deadline exceeded; inspect run/cloudflared-tunnelup.log. The tunnel supervisor continues reconnecting.' >&2
exit 1
