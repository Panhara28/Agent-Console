#!/usr/bin/env bash
# Runs ON THE SERVER at /opt/app/deploy.sh. Called by GitHub Actions over SSH
# through a forced command in authorized_keys (see deploy/authorized_keys.example),
# so the deploy key can do nothing except run this script with a version tag.
#
# Usage: deploy.sh v1.2.3   (or via SSH_ORIGINAL_COMMAND="v1.2.3")
set -euo pipefail

APP_DIR="/opt/app"
STATE_FILE="$APP_DIR/.deployed_version"
HEALTH_TIMEOUT=120   # seconds

VERSION="${1:-${SSH_ORIGINAL_COMMAND:-}}"
if [[ ! "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: invalid or missing version '$VERSION' (expected vX.Y.Z)" >&2
  exit 1
fi

cd "$APP_DIR"
exec 9>"$APP_DIR/.deploy.lock"
flock -n 9 || { echo "ERROR: another deploy is running" >&2; exit 1; }

PREVIOUS="$(cat "$STATE_FILE" 2>/dev/null || echo "")"
echo "Deploying $VERSION (previous: ${PREVIOUS:-none})"

deploy_version() {
  IMAGE_TAG="$1" docker compose pull --quiet
  IMAGE_TAG="$1" docker compose up -d --remove-orphans --wait --wait-timeout "$HEALTH_TIMEOUT" api worker
}

# Database migrations run once, before the new api starts. They are NOT rolled back
# automatically, so every migration must be backward compatible (expand, then contract)
# so that the previous version keeps working if a rollback happens.
echo "Running database migrations for $VERSION"
IMAGE_TAG="$VERSION" docker compose --profile tools run --rm migrate

if deploy_version "$VERSION"; then
  echo "$VERSION" > "$STATE_FILE"
  docker image prune -f --filter "until=168h" >/dev/null || true
  echo "OK: $VERSION is healthy"
else
  echo "ERROR: $VERSION failed health checks" >&2
  docker compose ps >&2 || true
  if [[ -n "$PREVIOUS" ]]; then
    echo "Rolling back to $PREVIOUS" >&2
    deploy_version "$PREVIOUS" && echo "Rollback to $PREVIOUS succeeded" >&2
  fi
  exit 1
fi
