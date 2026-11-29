#!/bin/bash
# 日记本上锁：回滚（VM 上用 root 跑）。顺序：先让 dsh 不再用执行代理，再还原权限，最后拆单元。
#   bash rollback.sh          切回上锁前的 release、拿掉 dsh.service 的 drop-in、重启 dsh、停掉执行代理、还原工作目录权限。
#   bash rollback.sh --purge  另外删掉 dsh-tools 帐号、家目录与执行代理的档（确定不再用才做）。
# 还原权限：备份里有的档照原样；部署之后才出现的档（她的 bash 用 dsh-tools 写的）改回 dsh 的、只有拥有者能读写。
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=/opt/dsh/heartbeat-trust-db2df
OLD=${OLD:-social64-trust-krita53-books-cef077-studio-1128c-memory-1129}
STATE=/root/lock-deploy
LOCK_DIR=/opt/dsh/vendor/dsh-tools-lock-0.1.0
echo "krita-guard: $(tail -1 /var/log/krita-guard.log | cut -c1-150)"
date -u
# 1. release 切回去、拿掉 drop-in、重启 dsh。
python3 $ROOT/tools/freeze.py select $ROOT "$OLD"
rm -f /etc/systemd/system/dsh.service.d/tools-lock.conf
systemctl daemon-reload
systemctl restart dsh.service
readlink $ROOT/current; systemctl is-active dsh.service
# 2. 停掉执行代理。
systemctl disable --now dsh-tools.socket || true
systemctl stop 'dsh-tools@*.service' 2>/dev/null || true
rm -f /etc/systemd/system/dsh-tools.socket /etc/systemd/system/dsh-tools@.service /etc/systemd/system/dsh-tools.slice
systemctl daemon-reload
systemctl reset-failed 'dsh-tools@*.service' 2>/dev/null || true
# 3. 还原工作目录权限。
if [ -e "$STATE/perms-backup.json" ]; then
  python3 "$HERE/perms.py" restore "$STATE/perms-backup.json" --host-user dsh /srv/dsh/discord /srv/dsh/owner
else
  echo "找不到 $STATE/perms-backup.json，权限没有还原"
fi
# 4. （可选）删帐号与档案。
if [ "${1:-}" = --purge ]; then
  userdel dsh-tools 2>/dev/null || true
  getent group dsh-tools >/dev/null && groupdel dsh-tools || true
  rm -rf /var/lib/dsh-tools "$LOCK_DIR"
  echo "dsh-tools 帐号与执行代理已删除"
fi
date -u
echo "krita-guard: $(tail -1 /var/log/krita-guard.log | cut -c1-150)"
