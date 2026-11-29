#!/bin/bash
# 日记本上锁：正式部署（VM 上用 root 跑；要主人同意、Sol 审过才跑）。说明见同目录 README.md。
# 分三步，每一步都可以单独跑、跑完先核对再往下：
#   bash deploy.sh prepare   不影响正式服务：备份权限、装执行代理、建工具帐号（群聊 dsh-tools、主人私讯 dsh-tools-owner）
#                            与单元、做新 release（不切换）、套工作区的 ACL、用 dsh 帐号实测一次。
#   bash deploy.sh switch    切到新 release、重启 dsh（会断线约 10 秒）；起不来或没上锁就自动切回旧的。
#   bash deploy.sh check     重启后的检查（服务状态、上锁的日志、记忆体、krita-guard）。
# 第 1 轮审查：prepare／switch 中途失败会照「做过的步骤」倒着复原，不会停在只做一半的状态（复原的纪录在 $STATE/undo.log）。
# 回滚（部署完成以后想撤掉）：bash rollback.sh（同目录）。
# 下面的路径与指令都可以用环境变数换掉（只给测试用；正式环境不设）。
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
STEP=${1:-}
ROOT=${ROOT:-/opt/dsh/heartbeat-trust-db2df}
OLD=${OLD:-social64-trust-krita53-books-cef077-studio-1128c-memory-1129}
NEW=${NEW:-social64-trust-krita53-books-cef077-studio-1128c-memory-1129-lock1129b}
LOCK_DIR=${LOCK_DIR:-/opt/dsh/vendor/dsh-tools-lock-0.2.0}
STATE=${STATE:-/root/lock-deploy}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
SRV=${SRV:-/srv/dsh}
TMP_BASE=${TMP_BASE:-/var/lib/dsh-tools-tmp}
HOME_BASE=${HOME_BASE:-/var/lib}
RUN_DIR=${RUN_DIR:-/run/dsh-tools}
GUARD_LOG=${GUARD_LOG:-/var/log/krita-guard.log}
HOST_USER=${HOST_USER:-dsh}
HOST_HOME=${HOST_HOME:-/var/lib/dsh}
LAUNCHER=${LAUNCHER:-/opt/dsh/app/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run}
PY=${PY:-python3}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
USERADD=${USERADD:-useradd}
USERDEL=${USERDEL:-userdel}
GROUPDEL=${GROUPDEL:-groupdel}
RUNUSER=${RUNUSER:-runuser}
CHOWN=${CHOWN:-chown}
ID=${ID:-id}
JOURNALCTL=${JOURNALCTL:-journalctl}
PERMS=${PERMS:-$PY $HERE/perms.py}
BUILD=${BUILD:-$PY $HERE/build_lock_release.py}
FREEZE=${FREEZE:-$PY $ROOT/tools/freeze.py}
WAIT_SECS=${WAIT_SECS:-90}
NAME=dsh-tools
# 可见范围：名字、帐号、工作区（空白隔开）。群聊的工作区含心跳会话借用的 $SRV/heartbeat。
CLASSES=("group|dsh-tools|$SRV/discord $SRV/heartbeat" "owner|dsh-tools-owner|$SRV/owner")
# 两个工具帐号本来就打不开这些地方；执行代理再用 systemd 整个藏起来（两层）。别的可见范围的工作区与 /tmp 也藏起来。
PRIVATE="-$HOST_HOME -/etc/dsh-secrets -/run/dsh-secrets -/run/dsh-go-secrets -/etc/dsh -/var/lib/dsh-hb-books -/run/dsh-hb-books -/var/lib/krita -/run/krita-gate -$SRV/krita-io"

guard() { echo "krita-guard: $(tail -1 "$GUARD_LOG" 2>/dev/null | cut -c1-150)"; }
field() { echo "$1" | cut -d'|' -f"$2"; }

# —— 复原：每做一步就记一笔怎么撤；失败时倒着撤 ——
UNDO=()
DONE=0
undo_push() { UNDO+=("$1"); echo "$1" >> "$STATE/undo.log"; }
undo_all() {
  local code=$?
  [ "$DONE" = 1 ] && return
  trap - EXIT
  set +e
  echo "!!! $STEP 没有完成（结束码 $code），照做过的步骤倒着复原："
  local i
  for (( i=${#UNDO[@]}-1; i>=0; i-- )); do
    echo "  复原：${UNDO[$i]}"
    eval "${UNDO[$i]}" || echo "  （这一步复原失败，要人工看）"
  done
  echo "!!! 复原完毕；正式服务的状态："
  $SYSTEMCTL is-active dsh.service || true
  guard
  exit "${code:-1}"
}

# 写一个单元档；原本有就先备份，复原时放回去，原本没有就删掉。
put_unit() {
  local src=$1 dest=$2
  if [ -e "$dest" ]; then
    mkdir -p "$STATE/units-before"
    cp -a "$dest" "$STATE/units-before/$(basename "$dest")"
    undo_push "cp -a '$STATE/units-before/$(basename "$dest")' '$dest'"
  else
    undo_push "rm -f '$dest'"
  fi
  install -m 0644 "$src" "$dest"
}

smoke() {
  # 用 dsh 帐号实测执行代理（不经过 DSH）。印出来的有 READABLE 或 whoami 不对就算失败。
  local R="$PY -I -S $LOCK_DIR/run.py"
  local out
  echo "--- 实测：她在群聊、私讯的 bash 各是谁、读不读得到记忆与对方的工作区"
  out=$(cd "$SRV/discord" && $RUNUSER -u "$HOST_USER" -- $R --socket "$RUN_DIR/group.sock" --tmpfs /tmp --bind "$SRV/discord" "$SRV/discord" -- bash -c \
    "echo whoami=\$(id -un); ls $HOST_HOME/.dsh/social-runtime >/dev/null 2>&1 && echo MEMORY READABLE || echo memory: denied;
     cat $HOST_HOME/.env >/dev/null 2>&1 && echo ENV READABLE || echo .env: denied;
     ls $SRV/owner >/dev/null 2>&1 && echo OWNER READABLE || echo owner workspace: denied;
     echo probe > $SRV/discord/.lock-probe && cat $SRV/discord/.lock-probe && rm $SRV/discord/.lock-probe" 2>&1) || true
  echo "$out"
  echo "$out" | grep -q "whoami=dsh-tools$" || return 1
  echo "$out" | grep -q READABLE && return 1
  echo "$out" | grep -q "^probe$" || return 1
  out=$(cd "$SRV/owner" && $RUNUSER -u "$HOST_USER" -- $R --socket "$RUN_DIR/owner.sock" --tmpfs /tmp --bind "$SRV/owner" "$SRV/owner" -- bash -c \
    "echo whoami=\$(id -un); ls $HOST_HOME/.dsh/social-runtime >/dev/null 2>&1 && echo MEMORY READABLE || echo memory: denied;
     ls $SRV/discord >/dev/null 2>&1 && echo GROUP READABLE || echo group workspace: denied" 2>&1) || true
  echo "$out"
  echo "$out" | grep -q "whoami=dsh-tools-owner$" || return 1
  echo "$out" | grep -q READABLE && return 1
  return 0
}

prepare() {
  [ "$(readlink "$ROOT/current")" = "releases/$OLD" ] || { echo "current 不是 $OLD，停下"; exit 3; }
  mkdir -p "$STATE"; chmod 700 "$STATE"
  : > "$STATE/undo.log"
  trap undo_all EXIT
  guard
  # 1. 权限备份（还原用）；已经有就不覆盖。工作区与 /srv/dsh 本身。
  if [ ! -e "$STATE/perms-backup.json" ]; then
    $PERMS backup "$STATE/perms-backup.json" --single "$SRV" "$SRV/discord" "$SRV/owner"
  fi
  getent passwd "$HOST_USER" dsh-tools dsh-tools-owner > "$STATE/passwd-before.txt" || true
  getent group "$HOST_USER" dsh-tools dsh-tools-owner kritaio > "$STATE/group-before.txt" || true
  ls -la "$UNIT_DIR/dsh.service.d" > "$STATE/dropins-before.txt" 2>&1 || true
  # 2. 执行代理（root 拥有、所有人可读）。
  if [ ! -e "$LOCK_DIR" ]; then undo_push "rm -rf '$LOCK_DIR'"; fi
  install -d -m 0755 "$LOCK_DIR"
  install -m 0644 "$HERE/broker.py" "$HERE/run.py" "$LOCK_DIR/"
  (cd "$LOCK_DIR" && sha256sum broker.py run.py) | tee "$STATE/lock-sha256.txt"
  # 3. 帐号：系统帐号、不能登入、没有 sudo；家目录只有自己。每个可见范围一个。
  local cls user roots group_names=""
  for cls in "${CLASSES[@]}"; do
    user=$(field "$cls" 2)
    group_names="$group_names $user"
    if ! $ID "$user" >/dev/null 2>&1; then
      undo_push "$USERDEL '$user' 2>/dev/null; getent group '$user' >/dev/null && $GROUPDEL '$user'; rm -rf '$HOME_BASE/$user'"
      $USERADD --system --user-group --home-dir "$HOME_BASE/$user" --create-home --shell /usr/sbin/nologin "$user"
    fi
    chmod 750 "$HOME_BASE/$user"
    $ID "$user"
  done
  # 4. 心跳会话借用的工作区、每个可见范围自己的 /tmp（主机上的位置）。
  if [ ! -e "$SRV/heartbeat" ]; then
    undo_push "rmdir '$SRV/heartbeat' 2>/dev/null || true"
    install -d -m 0700 "$SRV/heartbeat"
    $CHOWN "$HOST_USER:$HOST_USER" "$SRV/heartbeat"
  fi
  if [ ! -e "$TMP_BASE" ]; then undo_push "rm -rf '$TMP_BASE'"; fi
  install -d -m 0755 "$TMP_BASE"
  for cls in "${CLASSES[@]}"; do
    user=$(field "$cls" 2)
    install -d -m 0770 "$TMP_BASE/$(field "$cls" 1)"
    $CHOWN "$user:$user" "$TMP_BASE/$(field "$cls" 1)"
  done
  # 5. 单元：所有工具帐号共用的 slice（上限照这台机器算）、每个可见范围的 socket 与服务、dsh.service 的 drop-in
  #    （drop-in 先放好，下次重启才生效）。
  local render; render=$(mktemp -d)
  echo "--- 资源上限（照这台机器算）："; $PY "$HERE/render_units.py" budget | tee "$STATE/budget.txt"
  local instance; instance=$(grep '^INSTANCE_MEMORY_MAX_MB=' "$STATE/budget.txt" | cut -d= -f2)
  $PY "$HERE/render_units.py" slice "$render" NAME=$NAME
  local other private tmp
  for cls in "${CLASSES[@]}"; do
    user=$(field "$cls" 2); roots=$(field "$cls" 3)
    private=$PRIVATE
    for other in "${CLASSES[@]}"; do
      [ "$other" = "$cls" ] && continue
      for tmp in $(field "$other" 3); do private="$private -$tmp"; done
      private="$private -$TMP_BASE/$(field "$other" 1)"
    done
    $PY "$HERE/render_units.py" class "$render" NAME=$NAME CLASS="$(field "$cls" 1)" SOCKET="$RUN_DIR/$(field "$cls" 1).sock" \
      HOST_GROUP="$HOST_USER" TOOLS_USER="$user" LOCK_DIR="$LOCK_DIR" LAUNCHER="$LAUNCHER" TOOLS_HOME="$HOME_BASE/$user" \
      ROOTS="$roots" TMP="$TMP_BASE/$(field "$cls" 1)" PRIVATE_PATHS="$private" INSTANCE_MEMORY_MAX_MB="$instance"
  done
  $PY "$HERE/render_units.py" dropin "$render/tools-lock.conf" GROUPS="${group_names# }" TMP_BASE="-$TMP_BASE"
  local f
  for f in "$render"/*.slice "$render"/*.socket "$render"/*.service; do put_unit "$f" "$UNIT_DIR/$(basename "$f")"; done
  mkdir -p "$UNIT_DIR/dsh.service.d"
  put_unit "$render/tools-lock.conf" "$UNIT_DIR/dsh.service.d/tools-lock.conf"
  rm -rf "$render"
  undo_push "$SYSTEMCTL daemon-reload"
  $SYSTEMCTL daemon-reload
  for cls in "${CLASSES[@]}"; do
    undo_push "$SYSTEMCTL disable --now '$NAME-$(field "$cls" 1).socket' 2>/dev/null || true"
    $SYSTEMCTL enable --now "$NAME-$(field "$cls" 1).socket"
  done
  # 6. 新 release（不切换）。
  if [ ! -e "$ROOT/releases/$NEW" ]; then
    undo_push "chmod -R u+w '$ROOT/releases/$NEW' 2>/dev/null; rm -rf '$ROOT/releases/$NEW'"
    $BUILD release "$NEW" "$HERE/../social"
  fi
  # 7. 工作区的 ACL（dsh 照旧能用；各工具帐号只多了自己工作区的读写权）。
  undo_push "$PERMS restore '$STATE/perms-backup.json' --host-user '$HOST_USER' --tools-user dsh-tools --tools-user dsh-tools-owner '$SRV/discord' '$SRV/owner' '$SRV/heartbeat'"
  local classes_args=()
  for cls in "${CLASSES[@]}"; do
    roots=$(field "$cls" 3)
    classes_args+=(--class "$(field "$cls" 2)=${roots// /:}:$TMP_BASE/$(field "$cls" 1)")
  done
  $PERMS apply --host-user "$HOST_USER" "${classes_args[@]}" --traverse "$SRV"
  # 8. 实测；不对就整个复原。
  smoke || { echo "实测不对"; exit 4; }
  guard
  DONE=1
  trap - EXIT
  echo "prepare 完成（复原纪录留在 $STATE/undo.log，要撤掉整个 prepare 用 rollback.sh）。核对上面之后才跑 switch。"
}

# 这一次启动（systemd 的启动识别 InvocationID）的日志。第 1 轮审查：以前照时间（--since）查，
# 同一秒内上一次启动印的「上锁就绪」也会被算进来；改成只看这一次启动自己印的。
started_log() {
  [ -n "$1" ] || return 1
  $JOURNALCTL "_SYSTEMD_INVOCATION_ID=$1" -o cat --no-pager 2>/dev/null
}
invocation() { $SYSTEMCTL show -p InvocationID --value dsh.service 2>/dev/null; }
# 第 3 轮审查：启动识别与「是不是在跑」要在同一次查询里一起读（分两次读，中间刚好重启，
# 就会拿上一次的启动识别配新的这次的 active）。印出「<InvocationID> <ActiveState>」。
dsh_state() {
  $SYSTEMCTL show -p InvocationID -p ActiveState dsh.service 2>/dev/null |
    awk -F= '$1=="InvocationID"{i=$2} $1=="ActiveState"{a=$2} END{print i" "a}'
}
# 现在跑着的正是这一次启动（启动识别是 $1、而且 active），同一次查询核对。
running_as() { [ -n "$1" ] && [ "$(dsh_state)" = "$1 active" ]; }

# 这次启动的日志里有没有「上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有」。
ready() {
  started_log "$1" | grep -a -q -F '[tools-lock] 上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有'
}

switch() {
  [ -e "$ROOT/releases/$NEW" ] || { echo "还没有 $NEW，先跑 prepare"; exit 3; }
  local cls
  for cls in "${CLASSES[@]}"; do
    $SYSTEMCTL is-active -q "$NAME-$(field "$cls" 1).socket" || { echo "$NAME-$(field "$cls" 1).socket 没在跑"; exit 3; }
  done
  [ "$(readlink "$ROOT/current")" = "releases/$OLD" ] || { echo "current 不是 $OLD，停下"; exit 3; }
  mkdir -p "$STATE"
  : > "$STATE/undo.log"
  trap undo_all EXIT
  guard
  date -u
  undo_push "$FREEZE select '$ROOT' '$OLD' && $SYSTEMCTL restart dsh.service && sleep 5 && $SYSTEMCTL is-active dsh.service"
  $FREEZE select "$ROOT" "$NEW"
  local before; before=$(invocation)
  $SYSTEMCTL restart dsh.service
  # 等它起来、而且这一次启动的日志里有「上锁就绪」（三道关键拦截都接上）；等不到、或印的是「上锁不完整」就复原
  # （切回旧 release、再重启）。#86 第 11 条：以前只看「已上锁」，拦截没接上也会印那一行。
  # 第 1 轮审查：只认这次重启的启动识别（跟重启前的不一样才算），不照时间查。
  # 第 2 轮审查：读到启动识别以后 dsh 可能马上又重启（新的那次还没就绪）：看到「上锁就绪」以后再读一次，
  # 还是同一个启动识别、而且还在跑，才算这一次就绪（不拿上一次的就绪替新的这次放行）。
  # 第 3 轮审查：启动识别与 active 每次都在同一次查询里一起核对（running_as）。
  local i ok=0 inv= state=
  for (( i=0; i<WAIT_SECS; i+=3 )); do
    state=$(dsh_state); inv=${state% *}
    if [ -n "$inv" ] && [ "$inv" != "$before" ]; then
      if [ "$state" = "$inv active" ] && ready "$inv" && running_as "$inv"; then
        ok=1; break
      fi
      if started_log "$inv" | grep -a -q '\[tools-lock\] 上锁不完整'; then
        break
      fi
    fi
    sleep 3
  done
  [ "$ok" = 1 ] || { echo "dsh 没有起来，或日志里没有「上锁就绪」（关键拦截没有全部接上）"; exit 5; }
  date -u
  readlink "$ROOT/current"; $SYSTEMCTL is-active dsh.service
  DONE=1
  trap - EXIT
}

check() {
  local cls
  $SYSTEMCTL is-active dsh.service
  for cls in "${CLASSES[@]}"; do $SYSTEMCTL is-active "$NAME-$(field "$cls" 1).socket"; done
  $SYSTEMCTL show -p NRestarts -p MemoryCurrent dsh.service
  $SYSTEMCTL show -p MemoryMax -p MemoryHigh -p CPUQuotaPerSecUSec -p TasksMax "$NAME.slice"
  local since; since=$($SYSTEMCTL show -p ActiveEnterTimestamp --value dsh.service)
  local inv; inv=$(invocation)
  echo "--- 上锁的日志（这一次启动 $inv）"
  started_log "$inv" | grep -a '\[tools-lock\]' | tail -5 || true
  echo "--- 警告与错误（前 10 行）"
  $JOURNALCTL -u dsh.service --since "$since" -p warning -o cat --no-pager | head -10 || true
  echo "--- dsh 的群组"
  local P; P=$($SYSTEMCTL show -p MainPID --value dsh.service); grep Groups "/proc/$P/status" || true
  echo "--- 执行代理最近的错误"
  $JOURNALCTL --since "$since" -o cat --no-pager -u "$NAME-*@*" -p warning | tail -5 || true
  guard
  # #86 第 11 条：三道关键拦截都接上（日志有「上锁就绪」）才算通过。
  ready "$inv" || { echo "这一次启动的日志里没有「上锁就绪」：关键拦截没有全部接上"; exit 6; }
  # 第 2 轮审查：最后再核对一次现在的启动识别（中途又重启过，看到的就绪是上一次的）。
  # 第 3 轮审查：启动识别与 active 在同一次查询里一起核对（running_as）。
  running_as "$inv" ||
    { echo "检查途中 dsh 又重启了（启动识别变了）：这次的就绪还没确认，等一下再跑 check"; exit 6; }
  echo "上锁就绪"
}

case "$STEP" in
  prepare) prepare ;;
  switch) switch ;;
  check) check ;;
  *) echo "用法：bash deploy.sh prepare|switch|check"; exit 2 ;;
esac
