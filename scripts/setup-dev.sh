#!/usr/bin/env bash
set -euo pipefail

# One-command dev & Cloud VM setup for FlareGraph.
# 1. Installs all project build/test libraries via scripts/bootstrap-worktree.sh
# 2. Optionally installs pinned, SHA-256-verified gitleaks into repo-local .tools/bin/
# 3. Runs scripts/doctor.sh to verify the environment

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO_ROOT"

GITLEAKS_VERSION="8.30.1"
INSTALL_TOOLS=0
GITLEAKS_TMP_DIR=""

cleanup() {
  if [[ -n "$GITLEAKS_TMP_DIR" ]]; then
    rm -rf "$GITLEAKS_TMP_DIR"
  fi
}
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: scripts/setup-dev.sh [options]

Options:
  --install-tools   Install pinned, SHA-256-verified gitleaks into .tools/bin/
  --yes             Non-interactive mode (auto-enables --install-tools on Linux/Cloud VMs)
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install-tools)
      INSTALL_TOOLS=1
      shift
      ;;
    --yes)
      if [[ "$(uname -s)" == "Linux" ]]; then
        INSTALL_TOOLS=1
      fi
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$1"
  fi
}

install_gitleaks() {
  if command -v gitleaks >/dev/null 2>&1 || [[ -x "${REPO_ROOT}/.tools/bin/gitleaks" ]]; then
    echo "gitleaks already available; skipping download."
    return 0
  fi

  local os arch asset expected_sha url archive actual_sha
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"

  case "${os}/${arch}" in
    linux/x86_64|linux/amd64)
      asset="gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"
      expected_sha="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
      ;;
    linux/aarch64|linux/arm64)
      asset="gitleaks_${GITLEAKS_VERSION}_linux_arm64.tar.gz"
      expected_sha="e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080"
      ;;
    darwin/arm64)
      asset="gitleaks_${GITLEAKS_VERSION}_darwin_arm64.tar.gz"
      expected_sha="b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5"
      ;;
    darwin/x86_64)
      asset="gitleaks_${GITLEAKS_VERSION}_darwin_x64.tar.gz"
      expected_sha="dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709"
      ;;
    *)
      echo "WARN: Unsupported platform ${os}/${arch} for automatic gitleaks install; skipping." >&2
      return 0
      ;;
  esac

  url="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${asset}"
  GITLEAKS_TMP_DIR="$(mktemp -d)"
  archive="${GITLEAKS_TMP_DIR}/${asset}"

  echo "Downloading pinned gitleaks v${GITLEAKS_VERSION} (${asset})..."
  curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 120 -o "$archive" "$url"

  actual_sha="$(sha256_file "$archive")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    echo "ERROR: SHA-256 mismatch for ${asset}!" >&2
    echo "  expected: ${expected_sha}" >&2
    echo "  actual:   ${actual_sha}" >&2
    exit 1
  fi

  mkdir -p "${REPO_ROOT}/.tools/bin"
  tar -xzf "$archive" -C "$GITLEAKS_TMP_DIR" gitleaks
  install -m 755 "${GITLEAKS_TMP_DIR}/gitleaks" "${REPO_ROOT}/.tools/bin/gitleaks"
  rm -rf "$GITLEAKS_TMP_DIR"
  GITLEAKS_TMP_DIR=""
  echo "Installed verified gitleaks v${GITLEAKS_VERSION} to .tools/bin/gitleaks"
}

echo "Step 1/3: Bootstrapping project build and test libraries (node_modules)..."
bash "${REPO_ROOT}/scripts/bootstrap-worktree.sh"

if [[ "$INSTALL_TOOLS" -eq 1 ]]; then
  echo "Step 2/3: Ensuring pinned local security tools (.tools/bin)..."
  install_gitleaks
else
  echo "Step 2/3: Skipping optional host tool downloads (pass --install-tools to install pinned gitleaks)."
fi

echo "Step 3/3: Running environment doctor..."
bash "${REPO_ROOT}/scripts/doctor.sh"
