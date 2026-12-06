#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: smoke-test.sh [options] [WORKER_URL] [API_KEY]

Verifies a deployed graphiti-cf Worker:
  1. GET /health returns HTTP 200 and JSON {"status":"ok"}
  2. Unauthenticated GET /v1/status returns HTTP 401
  3. Authenticated GET /v1/status returns HTTP 200

Options:
  --url <url>          Worker base URL (or set WORKER_URL env var)
  --api-key <key>      API key or bootstrap token (or set API_KEY env var)
  --tenant-id <id>     Optional tenant_id query parameter for /v1/status (or set TENANT_ID env var)
  -h, --help           Show this help message

Optional Cloudflare Access environment variables:
  CF_ACCESS_CLIENT_ID      Cloudflare Access service token client ID
  CF_ACCESS_CLIENT_SECRET  Cloudflare Access service token client secret
EOF
}

WORKER_URL="${WORKER_URL:-}"
API_KEY="${API_KEY:-}"
TENANT_ID="${TENANT_ID:-}"
CF_ACCESS_CLIENT_ID="${CF_ACCESS_CLIENT_ID:-}"
CF_ACCESS_CLIENT_SECRET="${CF_ACCESS_CLIENT_SECRET:-}"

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

if [[ -z "$API_KEY" ]]; then
  echo "ERROR: API_KEY is required (via --api-key, positional \$2, or API_KEY env var)." >&2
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
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

COMMON_HEADERS=(-H "Accept: application/json")
if [[ -n "$CF_ACCESS_CLIENT_ID" && -n "$CF_ACCESS_CLIENT_SECRET" ]]; then
  COMMON_HEADERS+=(
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}"
    -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}"
  )
fi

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
    tr -d '[:space:]' < "$body_file" | grep -Fq '"status":"ok"'
  fi
}

failures=0

echo "Running smoke tests against ${WORKER_URL}..."

# 1. GET /health -> 200 and {"status":"ok"}
health_body="${TMP_DIR}/health.body"
health_code=""
if health_code="$(curl -sS --max-time 15 -o "$health_body" -w "%{http_code}" "${COMMON_HEADERS[@]}" "${WORKER_URL}/health")"; then
  if [[ "$health_code" == "200" ]] && check_health_json "$health_body"; then
    echo "PASS [1/3]: GET /health returned HTTP 200 with {\"status\":\"ok\"}"
  else
    echo "FAIL [1/3]: GET /health expected HTTP 200 and JSON status=\"ok\", got HTTP ${health_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [1/3]: GET /health request failed" >&2
  failures=$((failures + 1))
fi

# 2. Unauthenticated GET /v1/status -> 401
unauth_body="${TMP_DIR}/unauth_status.body"
unauth_code=""
if unauth_code="$(curl -sS --max-time 15 -o "$unauth_body" -w "%{http_code}" "${COMMON_HEADERS[@]}" "${WORKER_URL}${STATUS_PATH}")"; then
  if [[ "$unauth_code" == "401" ]]; then
    echo "PASS [2/3]: Unauthenticated GET ${STATUS_PATH} returned HTTP 401"
  else
    echo "FAIL [2/3]: Unauthenticated GET ${STATUS_PATH} expected HTTP 401, got HTTP ${unauth_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [2/3]: Unauthenticated GET ${STATUS_PATH} request failed" >&2
  failures=$((failures + 1))
fi

# 3. Authenticated GET /v1/status -> 200
auth_body="${TMP_DIR}/auth_status.body"
auth_code=""
if auth_code="$(curl -sS --max-time 15 -o "$auth_body" -w "%{http_code}" "${COMMON_HEADERS[@]}" -H "Authorization: Bearer ${API_KEY}" "${WORKER_URL}${STATUS_PATH}")"; then
  if [[ "$auth_code" == "200" ]]; then
    echo "PASS [3/3]: Authenticated GET ${STATUS_PATH} returned HTTP 200"
  else
    echo "FAIL [3/3]: Authenticated GET ${STATUS_PATH} expected HTTP 200, got HTTP ${auth_code}" >&2
    failures=$((failures + 1))
  fi
else
  echo "FAIL [3/3]: Authenticated GET ${STATUS_PATH} request failed" >&2
  failures=$((failures + 1))
fi

if [[ $failures -gt 0 ]]; then
  echo "Smoke test FAILED (${failures}/3 checks failed)." >&2
  exit 1
fi

echo "Smoke test passed (3/3 checks)."
