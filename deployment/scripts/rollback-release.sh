#!/usr/bin/env bash
# Atomic per-app rollback script for Echoes Web.
# Usage: ./deployment/scripts/rollback-release.sh <portal|calendar|tasks|notes> [release-id] [--execute]

set -euo pipefail

APP="${1:-}"
REQ_RELEASE="${2:-}"
TARGET_BASE="${ECHOES_DEPLOY_BASE:-/srv/www/echoes}"
MODE="dry-run"

for arg in "$@"; do
  if [[ "$arg" == "--execute" ]]; then
    MODE="execute"
  fi
done

if [[ -z "$APP" || ! "$APP" =~ ^(portal|calendar|tasks|notes)$ ]]; then
  echo "Usage: $0 <portal|calendar|tasks|notes> [release-id] [--execute]" >&2
  exit 1
fi

RELEASES_DIR="$TARGET_BASE/$APP/releases"
CUR_LINK="$TARGET_BASE/$APP/current"

if [[ ! -d "$RELEASES_DIR" ]]; then
  echo "ERROR: Releases directory not found: $RELEASES_DIR" >&2
  exit 1
fi

CURRENT_TARGET=""
if [[ -L "$CUR_LINK" ]]; then
  CURRENT_TARGET="$(basename "$(readlink -f "$CUR_LINK")")"
fi

if [[ -n "$REQ_RELEASE" && "$REQ_RELEASE" != "--execute" ]]; then
  TARGET_RELEASE="$REQ_RELEASE"
else
  # Pick most recent release other than current
  TARGET_RELEASE="$(ls -1 "$RELEASES_DIR" | grep -v "^${CURRENT_TARGET}$" | sort | tail -n 1 || true)"
fi

if [[ -n "$TARGET_RELEASE" && ! "$TARGET_RELEASE" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "ERROR: Invalid release id." >&2
  exit 1
fi

if [[ -z "$TARGET_RELEASE" || ! -d "$RELEASES_DIR/$TARGET_RELEASE" ]]; then
  echo "ERROR: No valid previous release found to roll back to in $RELEASES_DIR" >&2
  exit 1
fi

REL_PATH="$RELEASES_DIR/$TARGET_RELEASE"
echo "Rollback $APP: current=${CURRENT_TARGET:-none} -> target=$TARGET_RELEASE (mode=$MODE)"

if [[ "$MODE" == "dry-run" ]]; then
  echo "[DRY-RUN] Would atomically switch $CUR_LINK -> $REL_PATH"
else
  ln -sfn "$REL_PATH" "${CUR_LINK}.next"
  mv -Tf "${CUR_LINK}.next" "$CUR_LINK"
  echo "[ROLLED BACK] $APP -> $REL_PATH"
fi
