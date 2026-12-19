#!/bin/bash
# /opt/family-kiosk/backup.sh on family-vps-01. Nightly from cron (03:17 UTC).
# Online SQLite backup (safe in WAL mode) -> zstd -> age (public recipient only;
# the private key lives on the home PC) -> R2 bucket family-kiosk-backups (private,
# objects expire after 30 days). Upload uses curl's SigV4, no extra tools.
#
# Config: /etc/family-kiosk/backup.env (0600): R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
# R2_ENDPOINT, R2_BUCKET, optional KUMA_PUSH_URL. Recipient: /etc/family-kiosk/age-recipient.txt
set -euo pipefail
. /etc/family-kiosk/backup.env
RECIPIENT=/etc/family-kiosk/age-recipient.txt
DATA=/opt/family-kiosk/data
STAMP=$(date -u +%Y%m%d-%H%M)
TMP="backup-$STAMP.db"
KEY="family-kiosk-$STAMP.db.zst.age"
OUT="/var/tmp/$KEY"

fail() {
  echo "[backup] FAILED: $*" >&2
  [ -n "${KUMA_PUSH_URL:-}" ] && curl -fsS -m 10 "$KUMA_PUSH_URL?status=down&msg=$(echo "$*" | tr ' ' '+')" >/dev/null || true
  rm -f "$DATA/$TMP" "$OUT"
  exit 1
}
trap 'fail "line $LINENO"' ERR

docker exec family-api node -e "
  require('better-sqlite3')('/data/family-kiosk.db', { readonly: true })
    .backup('/data/$TMP').then(() => process.exit(0), e => { console.error(e); process.exit(1) })"
sqlite3 "$DATA/$TMP" 'PRAGMA integrity_check' | grep -qx ok || fail "integrity_check"
zstd -q -19 --rm -c "$DATA/$TMP" | age -R "$RECIPIENT" -o "$OUT"
rm -f "$DATA/$TMP"

curl -fsS -m 300 --aws-sigv4 "aws:amz:auto:s3" --user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY" \
  -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" \
  -T "$OUT" "$R2_ENDPOINT/$R2_BUCKET/$KEY" -o /dev/null || fail "upload"

SIZE=$(stat -c %s "$OUT")
rm -f "$OUT"
echo "[backup] ok $KEY ${SIZE}B"
[ -n "${KUMA_PUSH_URL:-}" ] && curl -fsS -m 10 "$KUMA_PUSH_URL?status=up&msg=OK&ping=" >/dev/null || true
