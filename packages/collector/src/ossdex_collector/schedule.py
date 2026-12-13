"""The crontab line that runs `ossdex-collector update` every day.

Daily snapshots are what star growth is computed from, so the collector should run daily. Nothing
is installed for the user: `ossdex-collector schedule install` only prints the line.
"""

from __future__ import annotations

from pathlib import Path


def cron_line(*, uv: str, project: Path, hour: int, minute: int) -> str:
    """The crontab entry. Nothing is written for the user."""
    lock = project / "data" / "update.lock"
    log = project / "data" / "update.log"
    return (f"{minute} {hour} * * * /usr/bin/flock -n -E 0 {lock} "
            f"{uv} --directory {project} run --package ossdex-collector ossdex-collector update "
            f">> {log} 2>&1")
