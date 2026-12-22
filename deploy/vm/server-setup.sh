#!/usr/bin/env bash
# Owner, sudo, once:  sudo bash ~/sak-mail-incoming/server-setup.sh
#
# Prepares the Sir Apollo VM to host SAK Mail (email.sirapollokaggwaschools.co.ug):
#   1. creates /srv/projects/sak-mail and /srv/projects/backups/sak-mail, owned by srapollo;
#   2. installs four systemd units, run as srapollo (not root):
#        sak-mail-deploy.timer  every 2 min: deploy when GitHub main has a new commit
#        sak-mail-backup.timer  daily 03:00: database backup (newest 14 kept)
#      Both do nothing until /srv/projects/sak-mail/.deploy/enabled exists, which is
#      created after the first deploy has been checked.
# Not touched: SAK Staffing, the SAK website, City Parents, nginx, the Cloudflare tunnels, the firewall.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run it with sudo." >&2; exit 1; }
mountpoint -q /srv/projects || { echo "/srv/projects is not mounted; nothing changed." >&2; exit 1; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for u in sak-mail-deploy.service sak-mail-deploy.timer sak-mail-backup.service sak-mail-backup.timer; do
  [ -f "$here/systemd/$u" ] || { echo "Missing $here/systemd/$u; nothing changed." >&2; exit 1; }
done

install -d -o srapollo -g srapollo -m 750 /srv/projects/sak-mail
install -d -m 755 /srv/projects/backups 2>/dev/null || true
install -d -o srapollo -g srapollo -m 700 /srv/projects/backups/sak-mail

for u in sak-mail-deploy.service sak-mail-deploy.timer sak-mail-backup.service sak-mail-backup.timer; do
  install -m 644 "$here/systemd/$u" "/etc/systemd/system/$u"
done
systemctl daemon-reload
systemctl enable --now sak-mail-deploy.timer sak-mail-backup.timer

ls -ld /srv/projects/sak-mail /srv/projects/backups/sak-mail
systemctl list-timers --no-pager 'sak-mail-*'
echo "Unchanged: staffing timer $(systemctl is-active project-deploy@sak-staffing.timer), nginx $(systemctl is-active nginx), tunnels $(systemctl is-active cloudflared cloudflared-sak-website cloudflared-cityparents | tr '\n' ' ')"
echo "Done: SAK Mail folders and timers ready."
