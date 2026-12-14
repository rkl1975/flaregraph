#!/usr/bin/env bash
set -euo pipefail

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
     - Always deletes the synthetic episode in trap cleanup EXIT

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

if [[ -z "$WORKER_URL" ]]; then
  echo "ERROR: WORKER_URL is required (--url or WORKER_URL env var)." >&2
  exit 2
fi

if [[ ! "$WORKER_URL" =~ ^https?:// ]]; then
  echo "ERROR: WORKER_URL must start with http:// or https:// (got: ${WORKER_URL})." >&2
  exit 2
fi

if [[ "$WORKER_URL" =~ ^http:// ]] \
  && [[ ! "$WORKER_URL" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$) ]] \
  && [[ "$ALLOW_INSECURE_HTTP" != "1" ]]; then
  echo "ERROR: Refusing to send credentials over plaintext http:// to non-localhost URL." >&2
  exit 2
fi

if [[ -z "$API_KEY" ]]; then
  echo "ERROR: API_KEY is required (--api-key or API_KEY env var)." >&2
  exit 2
fi

case "$API_KEY" in
  fg_*) ;;
  *)
    echo "ERROR: API_KEY must start with 'fg_'." >&2
    exit 2
    ;;
esac

if [[ ! "$MAX_DLQ" =~ ^[0-9]+$ ]]; then
  echo "ERROR: --max-dlq must be a non-negative integer (got: ${MAX_DLQ})." >&2
  exit 2
fi

if [[ ! "$TIMEOUT_SEC" =~ ^[0-9]+$ ]] || [[ "$TIMEOUT_SEC" -lt 1 ]]; then
  echo "ERROR: --timeout must be a positive integer (got: ${TIMEOUT_SEC})." >&2
  exit 2
fi

if [[ -n "$CF_ACCESS_CLIENT_ID" && -z "$CF_ACCESS_CLIENT_SECRET" ]] || [[ -z "$CF_ACCESS_CLIENT_ID" && -n "$CF_ACCESS_CLIENT_SECRET" ]]; then
  echo "ERROR: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must both be set together." >&2
  exit 2
fi

for cmd in curl python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: ${cmd} is required but was not found in PATH." >&2
    exit 127
  fi
done

TMP_DIR="$(mktemp -d)"
chmod 700 "$TMP_DIR"
PROBE_EPISODE_UUID=""

write_curl_header() {
  local file="$1"
  local header="$2"
  local escaped="${header//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  printf 'header = "%s"\n' "$escaped" >> "$file"
}

ACCESS_CONFIG="${TMP_DIR}/access.curl"
AUTH_CONFIG="${TMP_DIR}/auth.curl"
(
  umask 077
  : > "$ACCESS_CONFIG"
  : > "$AUTH_CONFIG"
)
chmod 600 "$ACCESS_CONFIG" "$AUTH_CONFIG"

if [[ -n "$CF_ACCESS_CLIENT_ID" && -n "$CF_ACCESS_CLIENT_SECRET" ]]; then
  write_curl_header "$ACCESS_CONFIG" "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}"
  write_curl_header "$ACCESS_CONFIG" "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}"
fi
write_curl_header "$AUTH_CONFIG" "Authorization: Bearer ${API_KEY}"

cleanup() {
  if [[ -n "$PROBE_EPISODE_UUID" ]]; then
    curl -sS --max-time 15 -X DELETE \
      -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" \
      "${WORKER_URL}/v1/episodes/${PROBE_EPISODE_UUID}" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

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
  && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if isinstance(d,dict) and d.get("status")=="ok" else 1)' "$health_body"; then
  echo "PASS [1/${total_checks}]: GET /health returned HTTP 200 ok"
else
  echo "FAIL [1/${total_checks}]: GET /health check failed" >&2
  failures=$((failures + 1))
fi

# 2. Authenticated GET /v1/status + DLQ gate
status_body="${TMP_DIR}/status.body"
if status_code="$(curl -sS --max-time 15 -o "$status_body" -w "%{http_code}" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" "${WORKER_URL}/v1/status")" \
  && [[ "$status_code" == "200" ]]; then
  dlq_info=""
  if dlq_info="$(python3 - "$status_body" "$MAX_DLQ" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
max_dlq = int(sys.argv[2])
counts = data.get("counts") if isinstance(data, dict) else {}
if not isinstance(counts, dict):
    counts = {}
dlq = counts.get("dlq_pending", 0)
entities = counts.get("entities", "?")
edges = counts.get("edges", "?")
episodes = counts.get("episodes", "?")
print(f"episodes={episodes} entities={entities} edges={edges} dlq_pending={dlq}")
if not isinstance(dlq, int) or isinstance(dlq, bool) or dlq > max_dlq:
    sys.exit(1)
PY
  )"; then
    echo "PASS [2/${total_checks}]: GET /v1/status healthy (${dlq_info})"
  else
    echo "FAIL [2/${total_checks}]: GET /v1/status DLQ threshold exceeded (${dlq_info}, max=${MAX_DLQ})" >&2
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
  && python3 - "$mcp_body" <<'PY'
import json, sys
raw = open(sys.argv[1], "r", encoding="utf-8").read().replace("\r\n", "\n").strip()
candidates = []
if raw.startswith("event:") or "\ndata:" in raw or raw.startswith("data:"):
    for block in raw.split("\n\n"):
        lines = [ln[5:].strip() for ln in block.splitlines() if ln.startswith("data:")]
        if lines:
            candidates.append("\n".join(lines).strip())
            candidates.extend([ln for ln in lines if ln])
else:
    candidates.append(raw)
for c in candidates:
    try:
        d = json.loads(c)
    except Exception:
        continue
    tools = d.get("result", {}).get("tools") if isinstance(d, dict) else None
    if isinstance(tools, list) and len(tools) > 0:
        sys.exit(0)
sys.exit(1)
PY
then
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
    PROBE_EPISODE_UUID="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("episode_uuid",""))' "$ingest_body")"
    if [[ -z "$PROBE_EPISODE_UUID" ]]; then
      echo "FAIL [4/${total_checks}]: POST /v1/episodes did not return episode_uuid" >&2
      failures=$((failures + 1))
    else
      deadline=$((SECONDS + TIMEOUT_SEC))
      extracted=0
      entities_body="${TMP_DIR}/entities.body"
      while [[ $SECONDS -lt $deadline ]]; do
        if ent_code="$(curl -sS --max-time 15 -o "$entities_body" -w "%{http_code}" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" "${WORKER_URL}/v1/episodes/${PROBE_EPISODE_UUID}/entities")" \
          && [[ "$ent_code" == "200" ]]; then
          ent_count="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("count",0))' "$entities_body" 2>/dev/null || echo 0)"
          if [[ "$ent_count" =~ ^[0-9]+$ ]] && [[ "$ent_count" -gt 0 ]]; then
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
          echo "PASS [4/${total_checks}]: End-to-end write -> extract (${ent_count} entities) -> search succeeded (cleanup via trap)"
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
