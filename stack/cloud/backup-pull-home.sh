#!/bin/bash
# /usr/local/bin/family-backup-pull.sh on swarm-mgr-01. Weekly root cron (Sun 04:23 UTC,
# /etc/cron.d/family-backup-pull). Copies the newest encrypted family-kiosk backup from
# R2 (family-kiosk-backups) to Storage101 NFS, keeps 8. No age key here: the copies stay
# encrypted; decrypt on THEBEAST (~/.looknet-secrets/family-backup-age-key.txt).
# Config: /etc/family-kiosk-pull.env (0600 root): R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
# R2_ENDPOINT, R2_BUCKET.
set -euo pipefail
. /etc/family-kiosk-pull.env
DEST=/opt/swarm-config/_backups/family-kiosk
mkdir -p "$DEST"
S3=(--aws-sigv4 "aws:amz:auto:s3" --user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY")
KEY=$(curl -fsS -m 60 "${S3[@]}" "$R2_ENDPOINT/$R2_BUCKET?list-type=2" \
  | grep -o '<Key>[^<]*</Key>' | sed 's/<[^>]*>//g' | sort | tail -1)
[ -n "$KEY" ] || { echo "[pull] no objects in $R2_BUCKET" >&2; exit 1; }
[ -f "$DEST/$KEY" ] && { echo "[pull] $KEY already here"; exit 0; }
curl -fsS -m 600 "${S3[@]}" "$R2_ENDPOINT/$R2_BUCKET/$KEY" -o "$DEST/$KEY.part"
mv "$DEST/$KEY.part" "$DEST/$KEY"
ls -1t "$DEST"/family-kiosk-*.age | tail -n +9 | xargs -r rm -f
echo "[pull] ok $KEY $(stat -c %s "$DEST/$KEY")B"
