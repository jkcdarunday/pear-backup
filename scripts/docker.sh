#!/bin/sh
# Run a command in a container with only this project mounted, as the current user.
# No network by default. Set NET=bridge for commands that need it, such as npm install.
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
refs=
[ -d "$root/references" ] && refs="-v $root/references:/app/references:ro"
# core=1: no core dumps. The host would save them, and 0 is ignored when it pipes them to a program
# shellcheck disable=SC2086
exec docker run --rm --init \
  --ulimit core=1 \
  --network "${NET:-none}" \
  -u "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e npm_config_update_notifier=false \
  -v "$root:/app" \
  $refs \
  -w /app \
  "${IMAGE:-node:22-bookworm-slim}" "$@"
