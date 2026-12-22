#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Update SAK Mail on the server to the latest commit on GitHub main.
#
# Run by the sak-mail-deploy timer (via auto-deploy.sh), or by hand:
#   /srv/projects/sak-mail/deploy/vm/deploy.sh            # deploy if there is something new
#   /srv/projects/sak-mail/deploy/vm/deploy.sh --force    # rebuild even if up to date
#
# Steps: back up the database → fetch the new code → build the new images while
# the old containers keep serving → swap containers (migrations run on app start)
# → wait for the health check → if it fails, put the previous image back.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# Everything lives in main(): bash reads scripts as it runs them, and this file
# is itself replaced by `git reset` below, so it must be fully parsed first.
main() {
  local app_dir branch force prev new s
  app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  branch="${DEPLOY_BRANCH:-main}"
  force="${1:-}"
  cd "$app_dir"
  mkdir -p .deploy

  exec 9>"$app_dir/.deploy/lock"
  if ! flock -n 9; then
    echo "Another deploy is already running." >&2
    exit 1
  fi

  [ -f .env.vm ] || { echo "Missing $app_dir/.env.vm (see deploy/vm/README.md)" >&2; exit 1; }

  prev="$(git rev-parse HEAD)"
  git fetch --quiet origin "$branch"
  new="$(git rev-parse "origin/$branch")"

  if [ "$prev" = "$new" ] && [ "$force" != "--force" ]; then
    echo "Already running $(git log -1 --format='%h %s' "$new")"
    exit 0
  fi

  log "Deploying $(git log -1 --format='%h %s' "$new")"

  if running db; then
    log "Backing up database before deploy..."
    "$app_dir/deploy/vm/backup.sh" pre-deploy
  fi

  # Keep the image that is serving now, so a failed release rolls back in seconds.
  for s in app; do
    docker image inspect "sak-mail-$s:latest" >/dev/null 2>&1 &&
      docker tag "sak-mail-$s:latest" "sak-mail-$s:previous"
  done

  git reset --quiet --hard "$new"

  # The server has 1 CPU and shares its memory with other projects.
  log "Building new version (the current one keeps serving meanwhile)..."
  if ! compose build app; then
    log "Build FAILED: restoring previous code; the running site is unchanged."
    git reset --quiet --hard "$prev"
    restore_previous_tags
    exit 1
  fi

  log "Starting new version..."
  if compose up -d --remove-orphans && wait_healthy app; then
    log "Deploy succeeded: $(git log -1 --format='%h %s')"
    docker image prune -f >/dev/null
    docker builder prune -f --filter until=24h >/dev/null 2>&1 || true
    exit 0
  fi

  log "New version did not become healthy. Recent logs:"
  compose logs --tail=60 app || true
  log "Rolling back to $(git log -1 --format='%h' "$prev")..."
  git reset --quiet --hard "$prev"
  if restore_previous_tags && compose up -d --no-build --remove-orphans && wait_healthy app; then
    log "Rolled back; the previous version is running again."
  else
    log "WARNING: the previous version is not healthy either; check 'docker compose logs'."
  fi
  log "If the failed version ran a database migration, the pre-deploy backup is in"
  log "${BACKUP_DIR:-/srv/projects/backups/sak-mail}."
  exit 1
}

compose() { docker compose -p sak-mail -f deploy/vm/compose.yml --env-file .env.vm "$@"; }

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }

running() { [ -n "$(compose ps -q --status running "$1" 2>/dev/null)" ]; }

restore_previous_tags() {
  local s
  for s in app; do
    docker image inspect "sak-mail-$s:previous" >/dev/null 2>&1 &&
      docker tag "sak-mail-$s:previous" "sak-mail-$s:latest"
  done
  return 0
}

# Wait up to ~5 minutes for a container's health check (the app migrates first).
# Gives up at once if the container crashes, so a broken release rolls back fast.
wait_healthy() {
  local svc="$1" id status restarts i
  for i in $(seq 1 60); do
    id="$(compose ps -aq "$svc")"
    status="$(docker inspect --format '{{.State.Health.Status}}' "$id" 2>/dev/null || echo starting)"
    restarts="$(docker inspect --format '{{.RestartCount}}' "$id" 2>/dev/null || echo 0)"
    [ "$status" = "healthy" ] && return 0
    if [ "${restarts:-0}" -gt 0 ]; then
      log "$svc container crashed on start."
      return 1
    fi
    sleep 5
  done
  log "$svc did not become healthy in time."
  return 1
}

main "$@"
