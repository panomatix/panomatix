#!/bin/sh
# Copy the backups of the server to this computer, so that they survive the loss of the server:
# the full snapshots (backups/snapshots/) and the change backups (backups/*.json.gz).
#
#   npm run pull-backups
#
# Uses DEPLOY_HOST, DEPLOY_KEY and DEPLOY_DIR from website/.env.deploy (see scripts/deploy.sh), and
#   BACKUP_LOCAL_DIR=~/panomatix-backups   # where the copies go (default), outside the repository
# Only new files are transferred. Files the server has pruned are kept here: delete old ones yourself.
# To run it every day, e.g. with cron:  0 9 * * *  cd /path/to/panomatix/website && npm run -s pull-backups
set -eu

cd "$(dirname "$0")/.."
[ -f .env.deploy ] || { echo "Missing website/.env.deploy (see the header of scripts/deploy.sh)." >&2; exit 1; }
. ./.env.deploy
: "${DEPLOY_HOST:?DEPLOY_HOST missing in .env.deploy}"
: "${DEPLOY_KEY:?DEPLOY_KEY missing in .env.deploy}"
: "${DEPLOY_DIR:?DEPLOY_DIR missing in .env.deploy}"
DEPLOY_KEY=$(eval echo "$DEPLOY_KEY")
dest=$(eval echo "${BACKUP_LOCAL_DIR:-~/panomatix-backups}")

mkdir -p "$dest"
chmod 700 "$dest"
rsync -a --info=stats1 \
  -e "ssh -i $DEPLOY_KEY -o BatchMode=yes -o IdentitiesOnly=yes" \
  --include='panomatix-changes-*.json.gz' --include='snapshots/' --include='snapshots/panomatix-snapshot-*.sqlite3.gz' --exclude='*' \
  "$DEPLOY_HOST:$DEPLOY_DIR/website/backups/" "$dest/"

latest=$(ls -1 "$dest/snapshots" 2>/dev/null | grep '^panomatix-snapshot-' | tail -n 1 || true)
echo "Backups copied to $dest"
if [ -n "$latest" ]; then
  echo "Latest full snapshot: $latest ($(du -h "$dest/snapshots/$latest" | cut -f1))"
else
  echo "No full snapshot on the server yet (one is written every day; or use Back up now on the Backups page)."
fi
