#!/bin/bash
# 日记本上锁：正式部署（VM 上用 root 跑；要主人同意、Sol 审过才跑）。说明见同目录 README.md。
# 分三步，每一步都可以单独跑、跑完先核对再往下：
#   bash deploy.sh prepare   不影响正式服务：备份权限、装执行代理、建 dsh-tools 帐号与单元、做新 release（不切换）、
#                            套工作目录的 ACL、用 dsh 帐号实测一次（她的 bash 变成 dsh-tools、读不到记忆）。
#   bash deploy.sh switch    切到新 release、dsh.service 加 dsh-tools 群组、重启 dsh（会断线约 10 秒）。
#   bash deploy.sh check     重启后的检查（服务状态、上锁的日志、记忆体、krita-guard）。
# 回滚：bash rollback.sh（同目录）。
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
STEP=${1:-}
ROOT=/opt/dsh/heartbeat-trust-db2df
OLD=${OLD:-social64-trust-krita53-books-cef077-studio-1128c-memory-1129}
NEW=${NEW:-social64-trust-krita53-books-cef077-studio-1128c-memory-1129-lock1129}
LOCK_DIR=/opt/dsh/vendor/dsh-tools-lock-0.1.0
STATE=/root/lock-deploy
SOCKET=/run/dsh-tools/tools.sock
TOOLS=dsh-tools
TOOLS_HOME=/var/lib/dsh-tools
LAUNCHER=/opt/dsh/app/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run
# dsh-tools 本来就打不开这些地方；执行代理再用 systemd 整个藏起来（两层）。
PRIVATE="-/var/lib/dsh -/etc/dsh-secrets -/run/dsh-secrets -/run/dsh-go-secrets -/etc/dsh -/var/lib/dsh-hb-books -/run/dsh-hb-books -/var/lib/krita -/run/krita-gate -/srv/dsh/krita-io"
WORKSPACES="/srv/dsh/discord /srv/dsh/owner"

guard() { echo "krita-guard: $(tail -1 /var/log/krita-guard.log | cut -c1-150)"; }

prepare() {
  [ "$(readlink $ROOT/current)" = "releases/$OLD" ] || { echo "current 不是 $OLD，停下"; exit 3; }
  mkdir -p "$STATE"; chmod 700 "$STATE"
  guard
  # 1. 权限备份（还原用）；已经有就不覆盖。
  if [ ! -e "$STATE/perms-backup.json" ]; then
    python3 "$HERE/perms.py" backup "$STATE/perms-backup.json" --single /srv/dsh $WORKSPACES
  fi
  getent passwd dsh "$TOOLS" > "$STATE/passwd-before.txt" || true
  getent group dsh "$TOOLS" kritaio > "$STATE/group-before.txt" || true
  ls -la /etc/systemd/system/dsh.service.d > "$STATE/dropins-before.txt"
  # 2. 执行代理（root 拥有、所有人可读）。
  install -d -m 0755 "$LOCK_DIR"
  install -m 0644 "$HERE/broker.py" "$HERE/run.py" "$LOCK_DIR/"
  (cd "$LOCK_DIR" && sha256sum broker.py run.py) | tee "$STATE/lock-sha256.txt"
  # 3. 帐号：系统帐号、不能登入、没有 sudo；家目录只有自己。
  if ! id "$TOOLS" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$TOOLS_HOME" --create-home --shell /usr/sbin/nologin "$TOOLS"
  fi
  chmod 750 "$TOOLS_HOME"
  id "$TOOLS"
  # 4. 单元：socket、每个连线的服务、资源上限；dsh.service 的 drop-in 先放好（下次重启才生效）。
  python3 "$HERE/render_units.py" /etc/systemd/system NAME=$TOOLS SOCKET=$SOCKET HOST_GROUP=dsh HOST_UNIT=dsh.service \
    TOOLS_USER=$TOOLS LOCK_DIR=$LOCK_DIR LAUNCHER=$LAUNCHER TOOLS_HOME=$TOOLS_HOME WORKSPACES=/srv/dsh PRIVATE_PATHS="$PRIVATE"
  install -m 0644 "$HERE/units/dsh-tools-lock.conf" /etc/systemd/system/dsh.service.d/tools-lock.conf
  systemctl daemon-reload
  systemctl enable --now dsh-tools.socket
  # 5. 新 release（不切换）。
  if [ ! -e "$ROOT/releases/$NEW" ]; then
    python3 "$HERE/build_lock_release.py" release "$NEW" "$HERE/../social"
  fi
  # 6. 工作目录的 ACL（dsh 照旧能用；dsh-tools 多了读写权）。
  python3 "$HERE/perms.py" apply --tools-user $TOOLS --host-user dsh --traverse /srv/dsh $WORKSPACES
  # 7. 用 dsh 帐号实测一次执行代理（不经过 DSH）。
  local R="python3 -I -S $LOCK_DIR/run.py --socket $SOCKET"
  echo "--- 实测：她的 bash 现在是谁、读不读得到记忆"
  # 转接器把「现在的目录」交过去，dsh-tools 要进得去：先 cd 到工作目录。
  cd /srv/dsh/discord
  runuser -u dsh -- $R --tmpfs /tmp --bind /srv/dsh/discord /srv/dsh/discord -- bash -c \
    'echo "whoami=$(id -un)"; ls /var/lib/dsh/.dsh/social-runtime >/dev/null 2>&1 && echo "MEMORY READABLE" || echo "memory: denied";
     cat /var/lib/dsh/.env >/dev/null 2>&1 && echo "ENV READABLE" || echo ".env: denied";
     echo probe > /srv/dsh/discord/.lock-probe && cat /srv/dsh/discord/.lock-probe && rm /srv/dsh/discord/.lock-probe; ls /srv/dsh/discord | wc -l'
  guard
  echo "prepare 完成。核对上面没有 READABLE、whoami=dsh-tools 之后才跑 switch。"
}

switch() {
  [ -e "$ROOT/releases/$NEW" ] || { echo "还没有 $NEW，先跑 prepare"; exit 3; }
  systemctl is-active -q dsh-tools.socket || { echo "dsh-tools.socket 没在跑"; exit 3; }
  guard
  date -u
  python3 $ROOT/tools/freeze.py select $ROOT "$NEW"
  systemctl restart dsh.service
  date -u
  readlink $ROOT/current; systemctl is-active dsh.service
}

check() {
  systemctl is-active dsh.service dsh-tools.socket
  systemctl show -p NRestarts -p MemoryCurrent dsh.service
  local since; since=$(systemctl show -p ActiveEnterTimestamp --value dsh.service)
  echo "--- 上锁的日志"
  journalctl -u dsh.service --since "$since" -o cat --no-pager | grep -a '\[tools-lock\]' | tail -5
  echo "--- 警告与错误（前 10 行）"
  journalctl -u dsh.service --since "$since" -p warning -o cat --no-pager | head -10
  echo "--- dsh 的群组"
  P=$(systemctl show -p MainPID --value dsh.service); grep Groups /proc/$P/status
  echo "--- 执行代理最近的错误"
  journalctl --since "$since" -o cat --no-pager -u 'dsh-tools@*' -p warning | tail -5
  guard
}

case "$STEP" in
  prepare) prepare ;;
  switch) switch ;;
  check) check ;;
  *) echo "用法：bash deploy.sh prepare|switch|check"; exit 2 ;;
esac
