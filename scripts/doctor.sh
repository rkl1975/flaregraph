#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO_ROOT"

failures=0
warnings=0

ok() {
  echo "  [OK]   $1"
}

warn() {
  echo "  [WARN] $1"
  warnings=$((warnings + 1))
}

fail() {
  echo "  [FAIL] $1" >&2
  failures=$((failures + 1))
}

echo "FlareGraph dev environment doctor (${REPO_ROOT}):"

# 1. Node.js >= 24.19.0
if command -v node >/dev/null 2>&1; then
  node_ver="$(node -v)"
  node_raw="${node_ver#v}"
  node_major="${node_raw%%.*}"
  node_rest="${node_raw#*.}"
  node_minor="${node_rest%%.*}"
  if [[ "$node_major" -gt 24 ]] || { [[ "$node_major" -eq 24 ]] && [[ "$node_minor" -ge 19 ]]; }; then
    ok "node ${node_ver} (>= 24.19.0 required)"
  else
    fail "node ${node_ver} is too old (>= 24.19.0 required for OpenSSL 3.5+ hybrid PQC TLSGroup introspection)"
  fi
else
  fail "node not found (>= 24.19.0 required)"
fi

# 2. npm
if command -v npm >/dev/null 2>&1; then
  ok "npm $(npm -v)"
else
  fail "npm not found"
fi

# 3. Python >= 3.11 (for scripts/lint-invariants.py and repo tooling)
if command -v python3 >/dev/null 2>&1; then
  py_ver="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")')"
  if python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'; then
    ok "python3 ${py_ver} (>= 3.11 required)"
  else
    fail "python3 ${py_ver} is too old (>= 3.11 required for repo tooling)"
  fi
else
  fail "python3 not found (>= 3.11 required)"
fi

# 4. Core POSIX tools
for tool in git bash curl; do
  if command -v "$tool" >/dev/null 2>&1; then
    ok "${tool} available"
  else
    fail "${tool} not found in PATH"
  fi
done
if command -v curl >/dev/null 2>&1; then
  curl_ver="$(curl --version | head -n 1 || true)"
  if echo "$curl_ver" | grep -Eqi 'LibreSSL|SecureTransport'; then
    warn "curl uses ${curl_ver} (may not negotiate X25519MLKEM768; use node scripts/probe-tls-pqc.mjs)"
  fi
fi

# 5. Project build & test libraries (node_modules/.bin)
if [[ -d "${REPO_ROOT}/node_modules" ]]; then
  missing_bins=()
  for bin in tsc biome vitest wrangler; do
    if [[ ! -x "${REPO_ROOT}/node_modules/.bin/${bin}" ]]; then
      missing_bins+=("$bin")
    fi
  done
  if [[ ${#missing_bins[@]} -eq 0 ]]; then
    ok "node_modules/.bin has tsc, biome, vitest, wrangler"
  else
    fail "node_modules/.bin missing: ${missing_bins[*]} (run: npm run setup)"
  fi
else
  fail "node_modules/ missing (run: npm run setup)"
fi

# 6. Verify workerd / wrangler native binary can execute (catches missing Linux shared libs)
if [[ -x "${REPO_ROOT}/node_modules/.bin/wrangler" ]]; then
  if "${REPO_ROOT}/node_modules/.bin/wrangler" --version >/dev/null 2>&1; then
    ok "wrangler executable healthy"
  else
    fail "wrangler failed to run (on minimal Linux VMs, check libc++1 / libstdc++6 / ca-certificates)"
  fi
fi

# 7. Optional security & shell lint tools
if command -v gitleaks >/dev/null 2>&1; then
  ok "gitleaks $(gitleaks version 2>/dev/null || echo 'installed') (PATH)"
elif [[ -x "${REPO_ROOT}/.tools/bin/gitleaks" ]]; then
  ok "gitleaks $("${REPO_ROOT}/.tools/bin/gitleaks" version 2>/dev/null || echo 'installed') (.tools/bin)"
else
  warn "gitleaks not found (run: bash scripts/setup-dev.sh --install-tools)"
fi

if command -v shellcheck >/dev/null 2>&1; then
  ok "shellcheck available"
else
  warn "shellcheck not found (optional; install via brew/apt for deeper shell linting)"
fi

echo ""
if [[ $failures -gt 0 ]]; then
  echo "Doctor FAILED (${failures} error(s), ${warnings} warning(s))." >&2
  exit 1
fi

echo "Doctor passed (0 errors, ${warnings} warning(s))."
