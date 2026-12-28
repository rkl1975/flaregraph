#!/usr/bin/env bash
set -euo pipefail

# Bootstrap per-worktree node_modules fast and safely.
# On macOS APFS, copy-on-write clones node_modules from the primary checkout
# when package-lock.json SHA-256 matches; otherwise falls back to
# npm ci --ignore-scripts --prefer-offline. Either way, only the audited native
# packages are rebuilt, mirroring CI (.github/workflows/ci.yml) so dependency
# lifecycle scripts never run on developer machines.

AUDITED_NATIVE_PACKAGES=(esbuild workerd)

rebuild_audited_native_packages() {
  echo "Rebuilding audited native packages: ${AUDITED_NATIVE_PACKAGES[*]}"
  npm rebuild "${AUDITED_NATIVE_PACKAGES[@]}"
}

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [[ ! -f package-lock.json ]]; then
  echo "ERROR: package-lock.json not found in ${REPO_ROOT}" >&2
  exit 1
fi

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$1"
  fi
}

COMMON_GIT_DIR="$(git rev-parse --git-common-dir)"
if [[ "$COMMON_GIT_DIR" != /* ]]; then
  COMMON_GIT_DIR="${REPO_ROOT}/${COMMON_GIT_DIR}"
fi
PRIMARY_ROOT="$(cd "${COMMON_GIT_DIR}/.." && pwd)"

if [[ -d "${REPO_ROOT}/node_modules" ]]; then
  echo "node_modules already exists in ${REPO_ROOT}; skipping bootstrap."
  exit 0
fi

if [[ "$PRIMARY_ROOT" != "$REPO_ROOT" ]] \
  && [[ -d "${PRIMARY_ROOT}/node_modules" ]] \
  && [[ -f "${PRIMARY_ROOT}/package-lock.json" ]] \
  && [[ "$(uname -s)" == "Darwin" ]]; then
  LOCAL_HASH="$(sha256_file "${REPO_ROOT}/package-lock.json")"
  PRIMARY_HASH="$(sha256_file "${PRIMARY_ROOT}/package-lock.json")"
  if [[ "$LOCAL_HASH" == "$PRIMARY_HASH" ]]; then
    echo "package-lock.json matches primary checkout; CoW-cloning node_modules..."
    if cp -cR "${PRIMARY_ROOT}/node_modules" "${REPO_ROOT}/node_modules" 2>/dev/null \
      && rebuild_audited_native_packages; then
      echo "Bootstrapped node_modules via APFS copy-on-write clone."
      exit 0
    fi
    rm -rf "${REPO_ROOT}/node_modules"
    echo "APFS clone or native rebuild failed; falling back to npm ci --ignore-scripts --prefer-offline..."
  fi
fi

echo "Installing dependencies via npm ci --ignore-scripts --prefer-offline..."
npm ci --ignore-scripts --prefer-offline
rebuild_audited_native_packages
