#!/bin/sh
# Run the daily collector update once, never two at a time.
# Used by cron (`@daily /www/ossdex/deploy/run-update.sh`) and by hand:
#   setsid /www/ossdex/deploy/run-update.sh < /dev/null &
#   tail -f /www/ossdex/data/update.log
# If another run still holds the lock, this one exits at once (status 0).
# Override any path with an environment variable, e.g. OSSDEX_DIR=/srv/ossdex.

OSSDEX_DIR=${OSSDEX_DIR:-/www/ossdex}
DATA_DIR=${DATA_DIR:-$OSSDEX_DIR/data}
UV=${UV:-/root/.local/share/mise/installs/uv/0.13.6/uv-x86_64-unknown-linux-musl/uv}

mkdir -p "$DATA_DIR"
exec 9>>"$DATA_DIR/update.lock"
/usr/bin/flock -n 9 || exit 0
{
  "$UV" --directory "$OSSDEX_DIR" run --package ossdex-collector \
    ossdex-collector update
  status=$?
  if [ "$status" -eq 0 ]; then
    "$UV" --directory "$OSSDEX_DIR" run --package ossdex-collector \
      python -c "from ossdex_core.config import load_settings; from ossdex_core.store import warm_page_cache; warm_page_cache(load_settings().db_path)"
  fi
  exit "$status"
} >> "$DATA_DIR/update.log" 2>&1
