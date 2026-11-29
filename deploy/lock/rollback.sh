#!/bin/bash
# 日记本上锁：回滚（VM 上用 root 跑）。顺序：先让 dsh 不再用执行代理，再还原权限，最后拆单元。
#   bash rollback.sh          切回上锁前的 release、拿掉 dsh.service 的 drop-in、重启 dsh、停掉执行代理、还原工作区权限。
#   bash rollback.sh --purge  另外删掉两个工具帐号、家目录、各自的 /tmp 与执行代理的档（确定不再用才做）。
# 还原权限：备份里记录过的路径照原样（不跟随捷径：中间被换成捷径的那一笔不碰）；部署之后才出现的档
# （她的 bash 用工具帐号写的）改回 dsh 的、只有拥有者能读写。
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${ROOT:-/opt/dsh/heartbeat-trust-db2df}
OLD=${OLD:-social64-trust-krita53-books-cef077-studio-1128c-memory-1129}
STATE=${STATE:-/root/lock-deploy}
LOCK_DIR=${LOCK_DIR:-/opt/dsh/vendor/dsh-tools-lock-0.2.0}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
SRV=${SRV:-/srv/dsh}
TMP_BASE=${TMP_BASE:-/var/lib/dsh-tools-tmp}
HOME_BASE=${HOME_BASE:-/var/lib}
PY=${PY:-python3}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
FREEZE=${FREEZE:-$PY $ROOT/tools/freeze.py}
NAME=dsh-tools
CLASSES=(group owner)
USERS=(dsh-tools dsh-tools-owner)
echo "krita-guard: $(tail -1 /var/log/krita-guard.log 2>/dev/null | cut -c1-150)"
date -u
# 1. release 切回去、拿掉 drop-in、重启 dsh。
$FREEZE select "$ROOT" "$OLD"
rm -f "$UNIT_DIR/dsh.service.d/tools-lock.conf"
$SYSTEMCTL daemon-reload
$SYSTEMCTL restart dsh.service
readlink "$ROOT/current"; $SYSTEMCTL is-active dsh.service
# 2. 停掉执行代理。
for c in "${CLASSES[@]}"; do
  $SYSTEMCTL disable --now "$NAME-$c.socket" || true
  $SYSTEMCTL stop "$NAME-$c@*.service" 2>/dev/null || true
  rm -f "$UNIT_DIR/$NAME-$c.socket" "$UNIT_DIR/$NAME-$c@.service"
done
rm -f "$UNIT_DIR/$NAME.slice"
$SYSTEMCTL daemon-reload
$SYSTEMCTL reset-failed "$NAME-*@*.service" 2>/dev/null || true
# 3. 还原工作区权限。
if [ -e "$STATE/perms-backup.json" ]; then
  extra=("$SRV/discord" "$SRV/owner")
  [ -d "$SRV/heartbeat" ] && extra+=("$SRV/heartbeat")
  $PY "$HERE/perms.py" restore "$STATE/perms-backup.json" --host-user dsh --tools-user dsh-tools --tools-user dsh-tools-owner "${extra[@]}"
else
  echo "找不到 $STATE/perms-backup.json，权限没有还原"
fi
# 4. （可选）删帐号与档案。
if [ "${1:-}" = --purge ]; then
  for u in "${USERS[@]}"; do
    userdel "$u" 2>/dev/null || true
    getent group "$u" >/dev/null && groupdel "$u" || true
    rm -rf "${HOME_BASE:?}/$u"
  done
  rm -rf "$TMP_BASE" "$LOCK_DIR"
  echo "工具帐号、各自的 /tmp 与执行代理已删除"
fi
date -u
echo "krita-guard: $(tail -1 /var/log/krita-guard.log 2>/dev/null | cut -c1-150)"
