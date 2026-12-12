#!/usr/bin/env bash
# Nightly Postgres backup. Keeps the last 7 days in /opt/shopverse/backups.
# Installed as a cron job by deploy/server-setup.sh.
set -euo pipefail

BACKUP_DIR=/opt/shopverse/backups
KEEP_DAYS=7
mkdir -p "$BACKUP_DIR"

# shellcheck disable=SC1091
set -a; . /opt/shopverse/app/.env; set +a

STAMP=$(date +%Y-%m-%d_%H%M)
FILE="$BACKUP_DIR/shopverse_${STAMP}.sql.gz"

docker exec shopverse-postgres pg_dump -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-shopverse}" --no-owner \
  | gzip > "$FILE"

find "$BACKUP_DIR" -name 'shopverse_*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
