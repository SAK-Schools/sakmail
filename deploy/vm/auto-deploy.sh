#!/usr/bin/env bash
# Run by sak-mail-deploy.timer every 2 minutes: deploy when GitHub main has a new commit.
# A commit that failed to deploy is not retried (deploy.sh already rolled back);
# the next push is tried as normal.
set -uo pipefail

main() {
  local dir branch failed new
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  branch="${DEPLOY_BRANCH:-main}"
  failed="$dir/.deploy/failed"
  cd "$dir" || exit 1
  mkdir -p .deploy

  git fetch -q origin "$branch" || exit 0            # network hiccup: try next time
  new="$(git rev-parse "origin/$branch")"
  [ "$new" = "$(git rev-parse HEAD)" ] && exit 0     # already up to date
  if [ -f "$failed" ] && [ "$(cat "$failed")" = "$new" ]; then exit 0; fi

  if "$dir/deploy/vm/deploy.sh"; then
    rm -f "$failed"
  else
    echo "$new" > "$failed"
    echo "Deploy of $new failed; previous version kept. Will try again on the next push." >&2
    exit 1
  fi
}

main "$@"
