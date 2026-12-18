#!/bin/sh
# Run the daily collector update once, never two at a time.
# Used by cron (`@daily /www/ossdex/deploy/run-update.sh`) and by hand:
#   setsid /www/ossdex/deploy/run-update.sh < /dev/null &
#   tail -f /www/ossdex/data/update.log
# If another run still holds the lock, this one exits at once (status 0).
# Override any path with an environment variable, e.g. OSSDEX_DIR=/srv/ossdex.

OSSDEX_DIR=${OSSDEX_DIR:-/www/ossdex}
DATA_DIR=${DATA_DIR:-$OSSDEX_DIR/data}
# The pinned path breaks on a uv upgrade, so prefer whatever uv is on PATH.
UV=${UV:-$(command -v uv || echo /root/.local/share/mise/installs/uv/0.13.6/uv-x86_64-unknown-linux-musl/uv)}

mkdir -p "$DATA_DIR"
exec 9>>"$DATA_DIR/update.lock"
/usr/bin/flock -n 9 || exit 0
{
  "$UV" --directory "$OSSDEX_DIR" run --package ossdex-collector \
    ossdex-collector update
} >> "$DATA_DIR/update.log" 2>&1
