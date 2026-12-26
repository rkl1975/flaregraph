# shellcheck shell=bash
# Shared HTTP/MCP probe helpers for scripts/smoke-test.sh and scripts/heartbeat.sh.
# Intended to be sourced; functions return non-zero instead of exiting the caller.

validate_worker_url() {
  local url="${1:-}"
  local allow_insecure="${2:-${ALLOW_INSECURE_HTTP:-0}}"

  if [[ -z "$url" ]]; then
    echo "ERROR: WORKER_URL is required (via --url or WORKER_URL env var)." >&2
    return 2
  fi

  if [[ ! "$url" =~ ^https?:// ]]; then
    echo "ERROR: WORKER_URL must start with http:// or https:// (got: ${url})." >&2
    return 2
  fi

  if [[ "$url" =~ ^http:// ]] \
    && [[ ! "$url" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$) ]] \
    && [[ "$allow_insecure" != "1" ]]; then
    echo "ERROR: Refusing to send credentials over plaintext http:// to non-localhost URL (set ALLOW_INSECURE_HTTP=1 to override)." >&2
    return 2
  fi
}

validate_fg_api_key() {
  local api_key="${1:-}"

  if [[ -z "$api_key" ]]; then
    echo "ERROR: API_KEY is required (via --api-key or API_KEY env var)." >&2
    return 2
  fi

  case "$api_key" in
    fg_*) ;;
    *)
      echo "ERROR: API_KEY must start with 'fg_' (refusing non-fg_ / BOOTSTRAP_ADMIN_TOKEN key)." >&2
      return 2
      ;;
  esac
}

validate_cf_access_pair() {
  local client_id="${1:-}"
  local client_secret="${2:-}"

  if [[ -n "$client_id" && -z "$client_secret" ]] || [[ -z "$client_id" && -n "$client_secret" ]]; then
    echo "ERROR: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must both be set together." >&2
    return 2
  fi
}

write_curl_header() {
  local file="$1"
  local header="$2"

  if [[ "$header" == *$'\r'* || "$header" == *$'\n'* ]]; then
    echo "ERROR: Refusing to write curl header containing CR or LF characters." >&2
    return 2
  fi

  local escaped="${header//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  printf 'header = "%s"\n' "$escaped" >> "$file"
}

init_probe_curl_configs() {
  local access_config="$1"
  local auth_config="$2"
  local api_key="$3"
  local cf_access_client_id="${4:-}"
  local cf_access_client_secret="${5:-}"

  validate_cf_access_pair "$cf_access_client_id" "$cf_access_client_secret" || return $?
  validate_fg_api_key "$api_key" || return $?

  if [[ "$api_key" == *$'\r'* || "$api_key" == *$'\n'* \
    || "$cf_access_client_id" == *$'\r'* || "$cf_access_client_id" == *$'\n'* \
    || "$cf_access_client_secret" == *$'\r'* || "$cf_access_client_secret" == *$'\n'* ]]; then
    echo "ERROR: Refusing to write curl header containing CR or LF characters." >&2
    return 2
  fi

  (
    umask 077
    : > "$access_config"
    : > "$auth_config"
  )
  chmod 600 "$access_config" "$auth_config"

  if [[ -n "$cf_access_client_id" && -n "$cf_access_client_secret" ]]; then
    write_curl_header "$access_config" "CF-Access-Client-Id: ${cf_access_client_id}" || return $?
    write_curl_header "$access_config" "CF-Access-Client-Secret: ${cf_access_client_secret}" || return $?
  fi
  write_curl_header "$auth_config" "Authorization: Bearer ${api_key}" || return $?
}

# Print a top-level field from a JSON object file as text; exit 1 on missing, invalid, or wrong type.
# Rejects CR/LF in strings because shell command substitution strips trailing newlines.
# Optional expected_type: "any" (default), "str", "bool" (prints true/false), or "int" (excludes bool).
json_field() {
  local body_file="$1"
  local field="$2"
  local expected_type="${3:-any}"

  if ! command -v python3 >/dev/null 2>&1; then
    return 127
  fi

  python3 - "$body_file" "$field" "$expected_type" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, json.JSONDecodeError):
    sys.exit(1)

if not isinstance(data, dict) or sys.argv[2] not in data:
    sys.exit(1)

val = data[sys.argv[2]]
expected = sys.argv[3]
if expected == "str":
    if not isinstance(val, str) or "\r" in val or "\n" in val:
        sys.exit(1)
    print(val)
elif expected == "bool":
    if not isinstance(val, bool):
        sys.exit(1)
    print("true" if val else "false")
elif expected == "int":
    if not isinstance(val, int) or isinstance(val, bool):
        sys.exit(1)
    print(val)
elif expected == "any":
    if isinstance(val, bool):
        print("true" if val else "false")
    elif isinstance(val, str):
        if "\r" in val or "\n" in val:
            sys.exit(1)
        print(val)
    elif isinstance(val, (int, float)):
        print(val)
    else:
        sys.exit(1)
else:
    sys.exit(1)
PY
}

check_health_json() {
  local body_file="$1"

  if command -v python3 >/dev/null 2>&1; then
    local status=""
    status="$(json_field "$body_file" "status" "str")" || return 1
    [[ "$status" == "ok" ]]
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

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        raw = fh.read().replace("\r\n", "\n").strip()
except OSError:
    sys.exit(1)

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
    grep -Eq '"tools":\[[^]]' < <(tr -d '[:space:]' < "$body_file")
  fi
}

extract_status_counts() {
  local body_file="$1"

  if command -v python3 >/dev/null 2>&1; then
    python3 - "$body_file" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, json.JSONDecodeError):
    sys.exit(1)

if not isinstance(data, dict):
    sys.exit(1)

if "counts" in data:
    counts = data["counts"]
    if not isinstance(counts, dict):
        sys.exit(1)
else:
    counts = {}

episodes = counts.get("episodes", "?")
entities = counts.get("entities", "?")
edges = counts.get("edges", "?")
if "dlq_pending" not in counts:
    dlq = "unknown"
else:
    raw_dlq = counts.get("dlq_pending")
    if isinstance(raw_dlq, int) and not isinstance(raw_dlq, bool) and raw_dlq >= 0:
        dlq = str(raw_dlq)
    else:
        dlq = "invalid"

print(f"episodes={episodes} entities={entities} edges={edges} dlq_pending={dlq}")
PY
  else
    printf 'episodes=? entities=? edges=? dlq_pending=unknown\n'
  fi
}

parse_dlq_pending() {
  local status_counts="${1:-}"
  if [[ "$status_counts" =~ (^|[[:space:]])dlq_pending=([^[:space:]]+)$ ]]; then
    printf '%s\n' "${BASH_REMATCH[2]}"
  fi
}
