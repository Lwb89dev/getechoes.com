#!/usr/bin/env bash
# Atomic static release deployment script for Echoes Web.
# Supports --dry-run (safe default if --execute is omitted) and per-app independent deploys.
#
# Layout on target host:
#   /srv/www/echoes/<app>/releases/<release-id>/
#   /srv/www/echoes/<app>/current -> releases/<release-id>

set -euo pipefail

APP="${1:-all}"
TARGET_BASE="${ECHOES_DEPLOY_BASE:-/srv/www/echoes}"
RELEASE_ID="${ECHOES_RELEASE_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
MODE="dry-run"

for arg in "$@"; do
  if [[ "$arg" == "--execute" ]]; then
    MODE="execute"
  fi
done

if [[ ! "$APP" =~ ^(all|portal|calendar|tasks|notes)$ ]]; then
  echo "Usage: $0 [all|portal|calendar|tasks|notes] [--execute]" >&2
  exit 1
fi
if [[ ! "$RELEASE_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "ERROR: Invalid ECHOES_RELEASE_ID." >&2
  exit 1
fi

if [[ "$APP" == "all" ]]; then
  APPS=(portal calendar tasks notes)
else
  APPS=("$APP")
fi

echo "Echoes Web Atomic Deployment"
echo "  Mode:       $MODE"
echo "  Release ID: $RELEASE_ID"
echo "  Target:     $TARGET_BASE"
echo "  Apps:       ${APPS[*]}"

if [[ ! -f "dist/SHA256SUMS.txt" ]]; then
  echo "ERROR: dist/SHA256SUMS.txt missing. Run ./scripts/build-all first." >&2
  exit 1
fi

echo "Verifying release artifact SHA-256 checksums..."
(cd dist && sha256sum -c SHA256SUMS.txt --quiet)
echo "Checksums verified."

for a in "${APPS[@]}"; do
  SRC="dist/$a"
  REL_DIR="$TARGET_BASE/$a/releases/$RELEASE_ID"
  CUR_LINK="$TARGET_BASE/$a/current"

  if [[ ! -d "$SRC" ]]; then
    echo "ERROR: Built artifact directory $SRC not found." >&2
    exit 1
  fi

  if [[ "$MODE" == "dry-run" ]]; then
    echo "[DRY-RUN] Would create $REL_DIR"
    echo "[DRY-RUN] Would copy $SRC/. -> $REL_DIR/"
    echo "[DRY-RUN] Would atomically switch symlink $CUR_LINK -> $REL_DIR"
  else
    mkdir -p "$REL_DIR"
    cp -a "$SRC/." "$REL_DIR/"
    ln -sfn "$REL_DIR" "${CUR_LINK}.next"
    mv -Tf "${CUR_LINK}.next" "$CUR_LINK"
    echo "[DEPLOYED] $a -> $REL_DIR"
  fi
done

if [[ "$MODE" == "dry-run" ]]; then
  echo "Dry-run complete. Re-run with --execute only after explicit approval."
fi
