#!/usr/bin/env bash
set -euo pipefail

# Opt-in live contract probe for Gemini Decisions API (/v1beta/decisions).
# Verifies both noul (binary) and choice questions against the live endpoint
# using the exact wire schema sent by src/ai/decisions.ts.
# Never runs in offline CI; requires GEMINI_API_KEY in the environment.

GEMINI_API_KEY="${GEMINI_API_KEY:-}"
GEMINI_DECISION_MODEL="${GEMINI_DECISION_MODEL:-gemini-decision-2}"
API_URL="https://generativelanguage.googleapis.com/v1beta/decisions"

if [[ -z "$GEMINI_API_KEY" ]]; then
  echo "ERROR: GEMINI_API_KEY must be set in the environment." >&2
  exit 2
fi

if [[ "$GEMINI_API_KEY" == *$'\r'* || "$GEMINI_API_KEY" == *$'\n'* ]]; then
  echo "ERROR: GEMINI_API_KEY must not contain CR or LF characters." >&2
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
cleanup() {
  rm -rf "$TMP_DIR"
}
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

AUTH_CONFIG="${TMP_DIR}/gemini.curl"
(
  umask 077
  : > "$AUTH_CONFIG"
)
chmod 600 "$AUTH_CONFIG"

escaped_key="${GEMINI_API_KEY//\\/\\\\}"
escaped_key="${escaped_key//\"/\\\"}"
printf 'header = "x-goog-api-key: %s"\n' "$escaped_key" > "$AUTH_CONFIG"
printf 'header = "Content-Type: application/json"\n' >> "$AUTH_CONFIG"

noul_body="${TMP_DIR}/noul.json"
noul_payload="$(python3 -c '
import json, sys
print(json.dumps({
    "model": sys.argv[1],
    "input": "Entity A: FlareGraph (Cloudflare Workers MCP server). Entity B: FlareGraph.",
    "questions": {
        "q": {
            "type": "noul",
            "instructions": "Determine whether Entity A and Entity B refer to the same software project.",
            "criteria": {
                "true_description": "They refer to the same project.",
                "false_description": "They refer to different projects.",
            },
        }
    },
}))
' "$GEMINI_DECISION_MODEL")"

noul_code="$(curl -sS --max-time 20 -X POST -o "$noul_body" -w "%{http_code}" -K "$AUTH_CONFIG" -d "$noul_payload" "$API_URL")"
if [[ "$noul_code" != "200" ]]; then
  echo "FAIL [1/2]: Gemini Decisions noul probe returned HTTP ${noul_code}" >&2
  exit 1
fi
python3 - "$noul_body" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
ans = data.get("answers", {}).get("q", {})
noul = ans.get("noul")
if isinstance(noul, bool) or not isinstance(noul, (int, float)) or not (0.0 <= float(noul) <= 1.0):
    print(f"FAIL [1/2]: Invalid noul answer payload: {ans}", file=sys.stderr)
    sys.exit(1)
print(f"PASS [1/2]: Gemini Decisions noul probe returned HTTP 200 (noul={noul:.3f})")
PY

choice_body="${TMP_DIR}/choice.json"
choice_payload="$(python3 -c '
import json, sys
print(json.dumps({
    "model": sys.argv[1],
    "input": "Old fact: Service uses Workers Free plan. New fact: Service migrated to Workers Paid plan.",
    "questions": {
        "q": {
            "type": "choice",
            "instructions": "Classify the relationship between the old fact and new fact.",
            "criteria": {
                "contradicts": "The new fact supersedes or contradicts the old fact.",
                "compatible": "Both facts can remain true simultaneously.",
            },
        }
    },
}))
' "$GEMINI_DECISION_MODEL")"

choice_code="$(curl -sS --max-time 20 -X POST -o "$choice_body" -w "%{http_code}" -K "$AUTH_CONFIG" -d "$choice_payload" "$API_URL")"
if [[ "$choice_code" != "200" ]]; then
  echo "FAIL [2/2]: Gemini Decisions choice probe returned HTTP ${choice_code}" >&2
  exit 1
fi
python3 - "$choice_body" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
ans = data.get("answers", {}).get("q", {})
choice = ans.get("choice")
probs = ans.get("probabilities")
if choice not in {"contradicts", "compatible"} or not isinstance(probs, dict):
    print(f"FAIL [2/2]: Invalid choice answer payload: {ans}", file=sys.stderr)
    sys.exit(1)
print(f"PASS [2/2]: Gemini Decisions choice probe returned HTTP 200 (choice={choice})")
PY

echo "Gemini Decisions live contract probe passed (2/2 checks)."
