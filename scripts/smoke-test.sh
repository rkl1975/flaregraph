#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: smoke-test.sh [options] [WORKER_URL] [API_KEY]

Verifies a deployed FlareGraph Worker using a least-privilege fg_ read key:
  1. GET /health returns HTTP 200 and JSON {"status":"ok"}
  2. Unauthenticated GET /v1/status returns HTTP 401
  3. Authenticated GET /v1/status returns HTTP 200
  4. Authenticated POST /v1/graph/clear?dry_run=true returns HTTP 403 (read-only proof)
  5. GET /mcp returns HTTP 405 with Allow: POST
  6. Authenticated POST /mcp JSON-RPC tools/list returns HTTP 200 with non-empty tools list

Options:
  --url <url>          Worker base URL (or set WORKER_URL env var)
  --api-key <key>      Least-privilege fg_ read API key (or set API_KEY env var)
  --tenant-id <id>     Optional tenant_id query parameter for /v1/status (or set TENANT_ID env var)
  --max-dlq <n>        Fail check 3 if counts.dlq_pending exceeds <n> (or set MAX_DLQ env var)
  -h, --help           Show this help message

Optional Cloudflare Access environment variables:
  SMOKE_CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_ID
  SMOKE_CF_ACCESS_CLIENT_SECRET / CF_ACCESS_CLIENT_SECRET
EOF
}

WORKER_URL="${WORKER_URL:-}"
API_KEY="${API_KEY:-}"
TENANT_ID="${TENANT_ID:-}"
MAX_DLQ="${MAX_DLQ:-}"
CF_ACCESS_CLIENT_ID="${SMOKE_CF_ACCESS_CLIENT_ID:-${CF_ACCESS_CLIENT_ID:-}}"
CF_ACCESS_CLIENT_SECRET="${SMOKE_CF_ACCESS_CLIENT_SECRET:-${CF_ACCESS_CLIENT_SECRET:-}}"

pos_idx=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --url)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --url requires an argument." >&2
        exit 2
      fi
      WORKER_URL="$2"
      shift 2
      ;;
    --url=*)
      WORKER_URL="${1#*=}"
      shift
      ;;
    --api-key)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --api-key requires an argument." >&2
        exit 2
      fi
      API_KEY="$2"
      shift 2
      ;;
    --api-key=*)
      API_KEY="${1#*=}"
      shift
      ;;
    --tenant-id)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --tenant-id requires an argument." >&2
        exit 2
      fi
      TENANT_ID="$2"
      shift 2
      ;;
    --tenant-id=*)
      TENANT_ID="${1#*=}"
      shift
      ;;
    --max-dlq)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --max-dlq requires an argument." >&2
        exit 2
      fi
      MAX_DLQ="$2"
      shift 2
      ;;
    --max-dlq=*)
      MAX_DLQ="${1#*=}"
      shift
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        if [[ $pos_idx -eq 0 ]]; then
          WORKER_URL="$1"
        elif [[ $pos_idx -eq 1 ]]; then
          API_KEY="$1"
        else
          echo "ERROR: Unexpected positional argument: $1" >&2
          usage >&2
          exit 2
        fi
        pos_idx=$((pos_idx + 1))
        shift
      done
      ;;
    -*)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ $pos_idx -eq 0 ]]; then
        WORKER_URL="$1"
      elif [[ $pos_idx -eq 1 ]]; then
        API_KEY="$1"
      else
        echo "ERROR: Unexpected positional argument: $1" >&2
        usage >&2
        exit 2
      fi
      pos_idx=$((pos_idx + 1))
      shift
      ;;
  esac
done

WORKER_URL="${WORKER_URL%/}"

if [[ -z "$WORKER_URL" ]]; then
  echo "ERROR: WORKER_URL is required (via --url, positional \$1, or WORKER_URL env var)." >&2
  exit 2
fi

if [[ ! "$WORKER_URL" =~ ^https?:// ]]; then
  echo "ERROR: WORKER_URL must start with http:// or https:// (got: ${WORKER_URL})." >&2
  exit 2
fi

if [[ "$WORKER_URL" =~ ^http:// ]] \
  && [[ ! "$WORKER_URL" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$) ]] \
  && [[ "${ALLOW_INSECURE_HTTP:-0}" != "1" ]]; then
  echo "ERROR: Refusing to send credentials over plaintext http:// to non-localhost URL (set ALLOW_INSECURE_HTTP=1 to override)." >&2
  exit 2
fi

if [[ -z "$API_KEY" ]]; then
  echo "ERROR: API_KEY is required (via --api-key, positional \$2, or API_KEY env var)." >&2
  exit 2
fi

case "$API_KEY" in
  fg_*) ;;
  *)
    echo "ERROR: API_KEY must start with 'fg_' (refusing non-fg_ / BOOTSTRAP_ADMIN_TOKEN key)." >&2
    exit 2
    ;;
esac

if [[ -n "$MAX_DLQ" ]] && [[ ! "$MAX_DLQ" =~ ^[0-9]+$ ]]; then
  echo "ERROR: MAX_DLQ/--max-dlq must be a non-negative integer (got: ${MAX_DLQ})." >&2
  exit 2
fi

if [[ -n "$CF_ACCESS_CLIENT_ID" && -z "$CF_ACCESS_CLIENT_SECRET" ]] || [[ -z "$CF_ACCESS_CLIENT_ID" && -n "$CF_ACCESS_CLIENT_SECRET" ]]; then
  echo "ERROR: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must both be set together." >&2
  exit 2
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "ERROR: curl is required but was not found in PATH." >&2
  exit 127
fi

TMP_DIR="$(mktemp -d)"
chmod 700 "$TMP_DIR"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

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

url_encode() {
  local raw="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$raw"
  elif [[ "$raw" =~ ^[A-Za-z0-9._-]+$ ]]; then
    printf '%s' "$raw"
  else
    echo "ERROR: TENANT_ID contains characters requiring python3 for URL encoding." >&2
    exit 2
  fi
}

STATUS_PATH="/v1/status"
if [[ -n "$TENANT_ID" ]]; then
  ENCODED_TENANT_ID="$(url_encode "$TENANT_ID")"
  STATUS_PATH="/v1/status?tenant_id=${ENCODED_TENANT_ID}"
fi

check_health_json() {
  local body_file="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$body_file" <<'PY'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)

if not isinstance(data, dict) or data.get("status") != "ok":
    sys.exit(1)
PY
  else
    grep -Fq '"status":"ok"' < <(tr -d '[:space:]' < "$body_file")
  fi
}

check_mcp_tools_json() {
  local body_file="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$body_file" <<'PY'
import json
import sys

raw = open(sys.argv[1], "r", encoding="utf-8").read().replace("\r\n", "\n").strip()
candidates = []
if raw.startswith("event:") or "\ndata:" in raw or raw.startswith("data:"):
    for block in raw.split("\n\n"):
        data_lines = [line[5:].strip() for line in block.splitlines() if line.startswith("data:")]
        if data_lines:
            candidates.append("\n".join(data_lines).strip())
            candidates.extend([dl for dl in data_lines if dl])
else:
    candidates.append(raw)

for payload in candidates:
    if not payload:
        continue
    try:
        data = json.loads(payload)
    except json.JSONDecodeError:
        continue
    tools = data.get("result", {}).get("tools") if isinstance(data, dict) else None
    if isinstance(tools, list) and len(tools) > 0:
        sys.exit(0)

sys.exit(1)
PY
  else
    grep -Fq '"tools"' "$body_file"
  fi
}

failures=0
total_checks=6

echo "Running smoke tests against ${WORKER_URL}..."

# 1. GET /health -> 200 and {"status":"ok"} (no Access headers required on /health bypass)
health_body="${TMP_DIR}/health.body"
health_code=""
if health_code="$(curl -sS --max-time 15 -o "$health_body" -w "%{http_code}" -H "Accept: application/json" "${WORKER_URL}/health")"; then
  if [[ "$health_code" == "200" ]] && check_health_json "$health_body"; then
    echo "PASS [1/${total_checks}]: GET /health returned HTTP 200 with {\"status\":\"ok\"}"
  else
    echo "FAIL [1/${total_checks}]: GET /health expected HTTP 200 and JSON status=\"ok\", got HTTP ${health_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [1/${total_checks}]: GET /health request failed" >&2
  failures=$((failures + 1))
fi

# 2. Unauthenticated GET /v1/status -> 401
unauth_body="${TMP_DIR}/unauth_status.body"
unauth_code=""
if unauth_code="$(curl -sS --max-time 15 -o "$unauth_body" -w "%{http_code}" -H "Accept: application/json" -K "$ACCESS_CONFIG" "${WORKER_URL}${STATUS_PATH}")"; then
  if [[ "$unauth_code" == "401" ]]; then
    echo "PASS [2/${total_checks}]: Unauthenticated GET ${STATUS_PATH} returned HTTP 401"
  else
    echo "FAIL [2/${total_checks}]: Unauthenticated GET ${STATUS_PATH} expected HTTP 401, got HTTP ${unauth_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [2/${total_checks}]: Unauthenticated GET ${STATUS_PATH} request failed" >&2
  failures=$((failures + 1))
fi

extract_dlq_pending() {
  local body_file="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$body_file" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    sys.exit(0)

counts = data.get("counts") if isinstance(data, dict) else None
val = counts.get("dlq_pending") if isinstance(counts, dict) else None
if isinstance(val, int) and not isinstance(val, bool) and val >= 0:
    print(val)
PY
  fi
}

# 3. Authenticated GET /v1/status -> 200 (+ DLQ backlog visibility)
auth_body="${TMP_DIR}/auth_status.body"
auth_code=""
if auth_code="$(curl -sS --max-time 15 -o "$auth_body" -w "%{http_code}" -H "Accept: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" "${WORKER_URL}${STATUS_PATH}")"; then
  if [[ "$auth_code" == "200" ]]; then
    dlq_pending="$(extract_dlq_pending "$auth_body")"
    if [[ -n "$dlq_pending" ]] && [[ -n "$MAX_DLQ" ]] && [[ "$dlq_pending" -gt "$MAX_DLQ" ]]; then
      echo "FAIL [3/${total_checks}]: Authenticated GET ${STATUS_PATH} reported dlq_pending=${dlq_pending} (exceeds --max-dlq ${MAX_DLQ})" >&2
      failures=$((failures + 1))
    else
      echo "PASS [3/${total_checks}]: Authenticated GET ${STATUS_PATH} returned HTTP 200 (dlq_pending=${dlq_pending:-unknown})"
      if [[ -n "$dlq_pending" ]] && [[ "$dlq_pending" -gt 0 ]]; then
        echo "WARN [3/${total_checks}]: Authenticated GET ${STATUS_PATH} reported dlq_pending=${dlq_pending} (inspect /v1/admin/dlq)" >&2
      fi
    fi
  else
    echo "FAIL [3/${total_checks}]: Authenticated GET ${STATUS_PATH} expected HTTP 200, got HTTP ${auth_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [3/${total_checks}]: Authenticated GET ${STATUS_PATH} request failed" >&2
  failures=$((failures + 1))
fi

# 4. Read-only key proof: POST /v1/graph/clear?dry_run=true -> 403
clear_body="${TMP_DIR}/clear.body"
clear_code=""
if clear_code="$(curl -sS --max-time 15 -X POST -o "$clear_body" -w "%{http_code}" -H "Accept: application/json" -H "Content-Type: application/json" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" -d '{}' "${WORKER_URL}/v1/graph/clear?dry_run=true")"; then
  if [[ "$clear_code" == "403" ]]; then
    echo "PASS [4/${total_checks}]: Read-only proof POST /v1/graph/clear?dry_run=true returned HTTP 403"
  else
    echo "FAIL [4/${total_checks}]: Read-only proof POST /v1/graph/clear?dry_run=true expected HTTP 403, got HTTP ${clear_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [4/${total_checks}]: Read-only proof POST /v1/graph/clear?dry_run=true request failed" >&2
  failures=$((failures + 1))
fi

# 5. GET /mcp -> 405 Method Not Allowed with Allow: POST
mcp_get_headers="${TMP_DIR}/mcp_get.headers"
mcp_get_body="${TMP_DIR}/mcp_get.body"
mcp_get_code=""
if mcp_get_code="$(curl -sS --max-time 15 -D "$mcp_get_headers" -o "$mcp_get_body" -w "%{http_code}" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" "${WORKER_URL}/mcp")"; then
  if [[ "$mcp_get_code" == "405" ]] && grep -iEq '^allow:[[:space:]]*POST([[:space:]]|$)' "$mcp_get_headers"; then
    echo "PASS [5/${total_checks}]: GET /mcp returned HTTP 405 with Allow: POST"
  else
    echo "FAIL [5/${total_checks}]: GET /mcp expected HTTP 405 and Allow: POST, got HTTP ${mcp_get_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [5/${total_checks}]: GET /mcp request failed" >&2
  failures=$((failures + 1))
fi

# 6. Authenticated POST /mcp tools/list -> 200 and non-empty tools list
mcp_post_body="${TMP_DIR}/mcp_post.body"
mcp_post_code=""
mcp_payload='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
if mcp_post_code="$(curl -sS --max-time 15 -X POST -o "$mcp_post_body" -w "%{http_code}" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -K "$ACCESS_CONFIG" -K "$AUTH_CONFIG" -d "$mcp_payload" "${WORKER_URL}/mcp")"; then
  if [[ "$mcp_post_code" == "200" ]] && check_mcp_tools_json "$mcp_post_body"; then
    echo "PASS [6/${total_checks}]: Authenticated POST /mcp tools/list returned HTTP 200 with non-empty tools"
  else
    echo "FAIL [6/${total_checks}]: Authenticated POST /mcp tools/list expected HTTP 200 and non-empty tools, got HTTP ${mcp_post_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [6/${total_checks}]: Authenticated POST /mcp tools/list request failed" >&2
  failures=$((failures + 1))
fi

if [[ $failures -gt 0 ]]; then
  echo "Smoke test FAILED (${failures}/${total_checks} checks failed)." >&2
  exit 1
fi

echo "Smoke test passed (${total_checks}/${total_checks} checks)."
