#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=lib/http-probe-common.sh
source "${SCRIPT_DIR}/lib/http-probe-common.sh"

usage() {
  cat <<'EOF'
Usage: heartbeat.sh [options]

End-to-end synthetic heartbeat check for a deployed FlareGraph Worker:
  1. GET /health returns HTTP 200 and {"status":"ok"}
  2. Authenticated GET /v1/status returns HTTP 200 and dlq_pending <= MAX_DLQ (default: 0)
  3. Authenticated POST /mcp tools/list returns HTTP 200 with non-empty tools
  4. (With --write-probe) End-to-end ingest -> extract -> resolve -> search -> delete round-trip:
     - POST /v1/episodes with a unique synthetic heartbeat marker
     - Polls GET /v1/episodes/<uuid>/entities until extracted entities appear (proves Queue,
       AddEpisodeWorkflow, Extraction, Decisions, D1, and Vectorize all succeed)
     - POST /v1/search/nodes to verify hybrid search returns the marker
     - Always deletes the synthetic episode in trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

Options:
  --url <url>             Worker base URL (or set WORKER_URL env var)
  --api-key <key>         fg_ API key (or set API_KEY env var; write scope needed for --write-probe)
  --group-id <id>         Target group_id for --write-probe (default: flaregraph, or HEARTBEAT_GROUP_ID)
  --max-dlq <n>           Maximum allowed counts.dlq_pending (default: 0, or MAX_DLQ)
  --write-probe           Enable full ingest -> extract -> search -> delete round-trip check
  --timeout <sec>         Max seconds to wait for extraction during --write-probe (default: 45)
  --allow-insecure-http   Allow non-localhost http:// URLs (not recommended)
  -h, --help              Show this help message

Optional Cloudflare Access environment variables:
  SMOKE_CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_ID
  SMOKE_CF_ACCESS_CLIENT_SECRET / CF_ACCESS_CLIENT_SECRET
EOF
}

WORKER_URL="${WORKER_URL:-}"
API_KEY="${API_KEY:-}"
GROUP_ID="${HEARTBEAT_GROUP_ID:-flaregraph}"
MAX_DLQ="${MAX_DLQ:-0}"
WRITE_PROBE=0
TIMEOUT_SEC="${HEARTBEAT_TIMEOUT_SEC:-45}"
ALLOW_INSECURE_HTTP="${ALLOW_INSECURE_HTTP:-0}"
CF_ACCESS_CLIENT_ID="${SMOKE_CF_ACCESS_CLIENT_ID:-${CF_ACCESS_CLIENT_ID:-}}"
CF_ACCESS_CLIENT_SECRET="${SMOKE_CF_ACCESS_CLIENT_SECRET:-${CF_ACCESS_CLIENT_SECRET:-}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --url)
      [[ $# -ge 2 ]] || { echo "ERROR: --url requires an argument." >&2; exit 2; }
      WORKER_URL="$2"
      shift 2
      ;;
    --url=*)
      WORKER_URL="${1#*=}"
      shift
      ;;
    --api-key)
      [[ $# -ge 2 ]] || { echo "ERROR: --api-key requires an argument." >&2; exit 2; }
      API_KEY="$2"
      shift 2
      ;;
    --api-key=*)
      API_KEY="${1#*=}"
      shift
      ;;
    --group-id)
      [[ $# -ge 2 ]] || { echo "ERROR: --group-id requires an argument." >&2; exit 2; }
      GROUP_ID="$2"
      shift 2
      ;;
    --group-id=*)
      GROUP_ID="${1#*=}"
      shift
      ;;
    --max-dlq)
      [[ $# -ge 2 ]] || { echo "ERROR: --max-dlq requires an argument." >&2; exit 2; }
      MAX_DLQ="$2"
      shift 2
      ;;
    --max-dlq=*)
      MAX_DLQ="${1#*=}"
      shift
      ;;
    --write-probe)
      WRITE_PROBE=1
      shift
      ;;
    --timeout)
      [[ $# -ge 2 ]] || { echo "ERROR: --timeout requires an argument." >&2; exit 2; }
      TIMEOUT_SEC="$2"
      shift 2
      ;;
    --timeout=*)
      TIMEOUT_SEC="${1#*=}"
      shift
      ;;
    --allow-insecure-http)
      ALLOW_INSECURE_HTTP=1
      shift
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

WORKER_URL="${WORKER_URL%/}"

validate_worker_url "$WORKER_URL" "$ALLOW_INSECURE_HTTP" || exit $?
validate_fg_api_key "$API_KEY" || exit $?

if [[ ! "$MAX_DLQ" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "ERROR: --max-dlq must be a non-negative integer without leading zeros (got: ${MAX_DLQ})." >&2
  exit 2
fi

if [[ ! "$TIMEOUT_SEC" =~ ^(0|[1-9][0-9]*)$ ]] || (( 10#$TIMEOUT_SEC < 1 )); then
  echo "ERROR: --timeout must be a positive integer without leading zeros (got: ${TIMEOUT_SEC})." >&2
  exit 2
fi

validate_cf_access_pair "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" || exit $?

for cmd in curl python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: ${cmd} is required but was not found in PATH." >&2
    exit 127
  fi
done

TMP_DIR="$(mktemp -d)"
chmod 700 "$TMP_DIR"
ACCESS_CONFIG="${TMP_DIR}/access.curl"
AUTH_CONFIG="${TMP_DIR}/auth.curl"
PROBE_EPISODE_UUID=""

delete_probe_episode() {
  local dry_body="${TMP_DIR}/delete-dry.body"
  local confirm_cfg="${TMP_DIR}/confirm.curl"
  local del_body="${TMP_DIR}/delete.body"
  local dry_code=""
  local confirm_token=""
  local del_code=""

  dry_code="$(curl -sS --max-time 15 -X DELETE -o "$dry_body" -w "%{http_code}" \
    -H "Accept: application/json" \
    -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" \
    "${WORKER_URL}/v1/episodes/${PROBE_EPISODE_UUID}?dry_run=true")" || return 1

  if [[ "$dry_code" == "404" ]]; then
    return 0
  fi
  if [[ "$dry_code" != "200" ]]; then
    return 1
  fi

  confirm_token="$(python3 - "$dry_body" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, json.JSONDecodeError):
    sys.exit(1)

if not isinstance(data, dict):
    sys.exit(1)

token = data.get("confirm_token")
if not isinstance(token, str) or not token or "\r" in token or "\n" in token or '"' in token or "\\" in token:
    sys.exit(1)

print(token)
PY
)" || return 1

  if [[ -z "$confirm_token" ]]; then
    return 1
  fi

  (
    umask 077
    printf 'header = "X-Confirm-Token: %s"\n' "$confirm_token" > "$confirm_cfg"
  )

  del_code="$(curl -sS --max-time 15 -X DELETE -o "$del_body" -w "%{http_code}" \
    -H "Accept: application/json" \
    -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" -K "$confirm_cfg" \
    "${WORKER_URL}/v1/episodes/${PROBE_EPISODE_UUID}")" || return 1

  if [[ "$del_code" == "404" ]]; then
    return 0
  fi
  if [[ "$del_code" != "200" ]]; then
    return 1
  fi

  python3 - "$del_body" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, json.JSONDecodeError):
    sys.exit(1)

sys.exit(0 if isinstance(data, dict) and data.get("deleted") is True else 1)
PY
}

cleanup() {
  if [[ -n "$PROBE_EPISODE_UUID" ]]; then
    delete_probe_episode >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

init_probe_curl_configs "$ACCESS_CONFIG" "$AUTH_CONFIG" "$API_KEY" "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" || exit $?

total_checks=3
if [[ "$WRITE_PROBE" -eq 1 ]]; then
  total_checks=4
fi
failures=0

echo "Running FlareGraph heartbeat against ${WORKER_URL}..."

# 1. GET /health
health_body="${TMP_DIR}/health.body"
if health_code="$(curl -sS --max-time 15 -o "$health_body" -w "%{http_code}" -H "Accept: application/json" "${WORKER_URL}/health")" \
  && [[ "$health_code" == "200" ]] \
  && check_health_json "$health_body"; then
  echo "PASS [1/${total_checks}]: GET /health returned HTTP 200 ok"
else
  echo "FAIL [1/${total_checks}]: GET /health check failed" >&2
  failures=$((failures + 1))
fi

# 2. Authenticated GET /v1/status + DLQ gate
status_body="${TMP_DIR}/status.body"
if status_code="$(curl -sS --max-time 15 -o "$status_body" -w "%{http_code}" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" "${WORKER_URL}/v1/status")" \
  && [[ "$status_code" == "200" ]]; then
  if status_counts="$(extract_status_counts "$status_body")"; then
    dlq_pending=""
    if [[ "$status_counts" =~ (^|[[:space:]])dlq_pending=([^[:space:]]+)$ ]]; then
      dlq_pending="${BASH_REMATCH[2]}"
    fi
    if [[ "$dlq_pending" =~ ^(0|[1-9][0-9]*)$ ]]; then
      if (( 10#$dlq_pending <= 10#$MAX_DLQ )); then
        echo "PASS [2/${total_checks}]: GET /v1/status healthy (${status_counts})"
      else
        echo "FAIL [2/${total_checks}]: GET /v1/status DLQ threshold exceeded (${status_counts}, max=${MAX_DLQ})" >&2
        failures=$((failures + 1))
      fi
    elif [[ "$dlq_pending" == "unknown" ]]; then
      echo "FAIL [2/${total_checks}]: GET /v1/status reported dlq_pending=unknown (cannot verify DLQ threshold max=${MAX_DLQ}; ${status_counts})" >&2
      failures=$((failures + 1))
    else
      echo "FAIL [2/${total_checks}]: GET /v1/status reported invalid dlq_pending (${status_counts}, max=${MAX_DLQ})" >&2
      failures=$((failures + 1))
    fi
  else
    echo "FAIL [2/${total_checks}]: GET /v1/status returned invalid JSON" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [2/${total_checks}]: GET /v1/status failed (HTTP ${status_code:-err})" >&2
  failures=$((failures + 1))
fi

# 3. Authenticated POST /mcp tools/list
mcp_body="${TMP_DIR}/mcp.body"
mcp_payload='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
if mcp_code="$(curl -sS --max-time 15 -X POST -o "$mcp_body" -w "%{http_code}" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" -d "$mcp_payload" "${WORKER_URL}/mcp")" \
  && [[ "$mcp_code" == "200" ]] \
  && check_mcp_tools_json "$mcp_body"; then
  echo "PASS [3/${total_checks}]: POST /mcp tools/list returned HTTP 200 with tools"
else
  echo "FAIL [3/${total_checks}]: POST /mcp tools/list failed" >&2
  failures=$((failures + 1))
fi

# 4. Optional write -> extract -> search -> delete round-trip
if [[ "$WRITE_PROBE" -eq 1 ]]; then
  marker="HeartbeatProbe$(python3 -c 'import uuid; print(uuid.uuid4().hex[:10])')"
  ingest_body="${TMP_DIR}/ingest.body"
  ingest_payload="$(python3 -c '
import json, sys
print(json.dumps({
    "group_id": sys.argv[1],
    "name": f"synthetic-heartbeat-{sys.argv[2]}",
    "episode_body": f"Synthetic service {sys.argv[2]} verified FlareGraph extraction, decisions, and hybrid search.",
    "source": "text",
    "source_description": "automated heartbeat probe",
}))
' "$GROUP_ID" "$marker")"

  if ingest_code="$(curl -sS --max-time 20 -X POST -o "$ingest_body" -w "%{http_code}" -H "Content-Type: application/json" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" -d "$ingest_payload" "${WORKER_URL}/v1/episodes")" \
    && [[ "$ingest_code" == "202" || "$ingest_code" == "200" ]]; then
    PROBE_EPISODE_UUID="$(python3 - "$ingest_body" <<'PY'
import json
import re
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, json.JSONDecodeError):
    sys.exit(0)

if not isinstance(data, dict):
    sys.exit(0)

val = data.get("episode_uuid")
if isinstance(val, str) and val not in {".", ".."} and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", val):
    print(val)
PY
)"
    if [[ -z "$PROBE_EPISODE_UUID" ]]; then
      echo "FAIL [4/${total_checks}]: POST /v1/episodes did not return episode_uuid" >&2
      failures=$((failures + 1))
    else
      deadline=$((SECONDS + 10#$TIMEOUT_SEC))
      extracted=0
      entities_body="${TMP_DIR}/entities.body"
      while [[ $SECONDS -lt $deadline ]]; do
        if ent_code="$(curl -sS --max-time 15 -o "$entities_body" -w "%{http_code}" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" "${WORKER_URL}/v1/episodes/${PROBE_EPISODE_UUID}/entities")" \
          && [[ "$ent_code" == "200" ]]; then
          ent_count="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("count",0))' "$entities_body" 2>/dev/null || echo 0)"
          if [[ "$ent_count" =~ ^(0|[1-9][0-9]*)$ ]] && (( 10#$ent_count > 0 )); then
            extracted=1
            break
          fi
        fi
        sleep 2
      done

      if [[ "$extracted" -ne 1 ]]; then
        echo "FAIL [4/${total_checks}]: Timed out after ${TIMEOUT_SEC}s waiting for entities on episode ${PROBE_EPISODE_UUID}" >&2
        failures=$((failures + 1))
      else
        search_body="${TMP_DIR}/search.body"
        search_payload="$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1], "group_ids": [sys.argv[2]], "max_nodes": 5}))' "$marker" "$GROUP_ID")"
        if search_code="$(curl -sS --max-time 15 -X POST -o "$search_body" -w "%{http_code}" -H "Content-Type: application/json" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" -d "$search_payload" "${WORKER_URL}/v1/search/nodes")" \
          && [[ "$search_code" == "200" ]] \
          && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("count",0) > 0 else 1)' "$search_body"; then
          if delete_probe_episode; then
            PROBE_EPISODE_UUID=""
            echo "PASS [4/${total_checks}]: End-to-end write -> extract (${ent_count} entities) -> search -> delete succeeded"
          else
            echo "FAIL [4/${total_checks}]: Failed to delete synthetic probe episode ${PROBE_EPISODE_UUID}" >&2
            PROBE_EPISODE_UUID=""
            failures=$((failures + 1))
          fi
        else
          echo "FAIL [4/${total_checks}]: Hybrid search did not return extracted probe entity" >&2
          failures=$((failures + 1))
        fi
      fi
    fi
  else
    echo "FAIL [4/${total_checks}]: POST /v1/episodes failed (HTTP ${ingest_code:-err})" >&2
    failures=$((failures + 1))
  fi
fi

if [[ $failures -gt 0 ]]; then
  echo "Heartbeat FAILED (${failures}/${total_checks} checks failed)." >&2
  exit 1
fi

echo "Heartbeat passed (${total_checks}/${total_checks} checks)."
