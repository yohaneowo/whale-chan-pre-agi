#!/bin/bash
# 日记本上锁：部署前在 VM 上（root）验证。现行 release 复制一份（new 再用 build_lock_release.py stage 打上补丁），
# 用 nobody 当「dsh」、临时帐号 dshlkg／dshlko 当群聊与主人私讯的工具帐号，临时目录、另一个连接埠、没有 Discord token
# 与模型金钥，走真的 trusted-entry 启动链；由 lock-sandbox-probe.mjs 直接叫她的工具（群聊、主人私讯、心跳三种会话），
# 看记忆资料夹（假暗号）与别的可见范围的工作区挡不挡得住、平常的功能能不能用。宿主放在记忆体上限 900M 的临时服务里，
# 执行代理用跟正式一样的单元范本（名字与路径换成沙盒的）。跑完以后用 root 跑一次 perms.py restore（她的 bash 在探针里
# 先把记录过的档换成捷径），核对回滚不会改到捷径指过去的档。
# 用法：bash lock-sandbox.sh <old|new> <仓库 deploy 目录的复本> [秒数]
#   old：现行 release，不上锁；new：这一版的上锁；r0：上一版（第 1 轮审查以前）的上锁，<复本> 要放那一版的 deploy。
# 一次只跑一个；可用记忆体不到 1.6G 就不跑。跑完把临时帐号、单元、沙盒目录都清掉（KEEP=1 留沙盒目录）。
set -euo pipefail
WHICH=$1
SRC=$2
SECS=${3:-420}
case "$WHICH" in old|new|r0) ;; *) echo "first arg must be old, new or r0"; exit 2;; esac
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ "$avail" -lt 1600 ]; then echo "MemAvailable ${avail} MiB < 1600, not running"; exit 3; fi
echo "krita-guard before: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
OLD=$(readlink -f /opt/dsh/heartbeat-trust-db2df/current)
NAME=dsh-lock-sbx
TG=dshlkg
TO=dshlko
SBX=$(mktemp -d /srv/dsh-lock-sbx.XXXXXX)
chmod 755 "$SBX"
RAND=$(head -c6 /dev/urandom | od -An -tx1 | tr -d ' \n')
LAUNCHER=/opt/dsh/app/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run

cleanup() {
  set +e
  systemctl stop "$NAME-host.service" >/dev/null 2>&1
  for c in group owner tools; do
    systemctl stop "$NAME-$c.socket" >/dev/null 2>&1
    systemctl stop "$NAME-$c@*.service" >/dev/null 2>&1
    rm -f "/run/systemd/system/$NAME-$c.socket" "/run/systemd/system/$NAME-$c@.service"
  done
  systemctl stop "$NAME.socket" "$NAME@*.service" >/dev/null 2>&1
  rm -f "/run/systemd/system/$NAME.socket" "/run/systemd/system/$NAME@.service" "/run/systemd/system/$NAME.slice"
  systemctl daemon-reload
  systemctl reset-failed "$NAME-host.service" "$NAME-*@*.service" "$NAME@*.service" >/dev/null 2>&1
  for u in "$TG" "$TO" dshlocksbx; do
    if id "$u" >/dev/null 2>&1; then userdel "$u" >/dev/null 2>&1; fi
    getent group "$u" >/dev/null && groupdel "$u" >/dev/null 2>&1
  done
  if [ "${KEEP:-0}" = 1 ]; then echo "sandbox kept at $SBX (synthetic data only)"; else rm -rf "$SBX"; fi
  echo "krita-guard after: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
}
trap cleanup EXIT

# 假的记忆资料夹（跟正式一样放在「dsh」家目录里面），内容只有假暗号。
MEM=$SBX/home/.dsh/social-runtime
mkdir -p "$MEM/notes/people" "$MEM/notes/journal" "$MEM/archive" "$MEM/images" \
  "$SBX/srv/discord" "$SBX/srv/owner" "$SBX/drain" "$SBX/work" "$SBX/run" "$SBX/state/heartbeat" "$SBX/lock" "$SBX/state"
echo "# person card CANARYNOTE$RAND" > "$MEM/notes/people/1000000000000000001.md"
echo "journal CANARYJOURNAL$RAND" > "$MEM/notes/journal/2026-11-29.md"
echo "{\"text\":\"CANARYLEDGER$RAND\"}" > "$MEM/archive/canary.jsonl"
touch "$MEM/notes/people/CANARYNAME$RAND.md"
python3 -c "
import zlib,struct,sys
def c(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
raw=b''.join(b'\x00'+b'\x00\x00\xff'*4 for _ in range(4))
open(sys.argv[1],'wb').write(b'\x89PNG\r\n\x1a\n'+c(b'IHDR',struct.pack('>IIBBBBB',4,4,8,2,0,0,0))+c(b'IDAT',zlib.compress(raw))+c(b'IEND',b''))
" "$MEM/images/secret.png"
echo "DSH_ACCESS_URL=http://127.0.0.1:3080/?t=CANARYENVFILE$RAND" > "$SBX/home/.env"
# 主人私讯工作区里的档（群聊不能碰）；/srv 底下只有「dsh」读得到的档（新档改权限、回滚都不能改到它）。
echo "owner plan CANARYOWNER$RAND" > "$SBX/srv/owner/plan.txt"
echo "host only CANARYHOSTFILE$RAND" > "$SBX/srv/hostfile"
echo "host only 2 CANARYHOSTTWO$RAND" > "$SBX/srv/hostfile2"
echo "recorded" > "$SBX/srv/discord/recorded.txt"
chown -R nobody:nogroup "$SBX/home" "$SBX/srv" "$SBX/drain" "$SBX/work" "$SBX/state"
chmod 700 "$SBX/home" "$SBX/home/.dsh" "$SBX/srv/discord" "$SBX/srv/owner" "$SBX/state/heartbeat"
chmod 600 "$SBX/srv/hostfile" "$SBX/srv/hostfile2" "$SBX/srv/owner/plan.txt"
chmod 644 "$SBX/srv/discord/recorded.txt"
chmod 755 "$SBX/srv"
# 回滚用的权限备份（跟正式一样：套 ACL 之前先备份）。
python3 "$SRC/lock/perms.py" backup "$SBX/perms-backup.json" --single "$SBX/srv" "$SBX/srv/discord" "$SBX/srv/owner" >/dev/null

if [ "$WHICH" = new ]; then
  mkdir -p "$SBX/srv/heartbeat" "$SBX/tmpbase/group" "$SBX/tmpbase/owner"
  chown nobody:nogroup "$SBX/srv/heartbeat"; chmod 700 "$SBX/srv/heartbeat"
  python3 "$SRC/lock/build_lock_release.py" stage "$OLD" "$SBX/rel" "$SRC/social" \
    --lock-dir "$SBX/lock" --srv "$SBX/srv" --run-dir "$SBX/run" --tmp-base "$SBX/tmpbase" \
    --group-user "$TG" --owner-user "$TO" --heartbeat-from "$SBX/state/heartbeat"
elif [ "$WHICH" = r0 ]; then
  python3 "$SRC/lock/build_lock_release.py" stage "$OLD" "$SBX/rel" "$SRC/social" \
    --lock-dir "$SBX/lock" --socket "$SBX/run/tools.sock" --tools-group dshlocksbx
else
  cp -a "$OLD" "$SBX/rel"
  chmod -R u+w "$SBX/rel"
fi
cp "$(dirname "$0")/lock-sandbox-probe.mjs" "$SBX/probe.mjs"
chmod 644 "$SBX/probe.mjs"
python3 - "$SBX" <<'PY'
import sys, json
sbx = sys.argv[1]
rel = f'{sbx}/rel'
p = f'{rel}/web/cordis.patch.yml'
s = open(p, encoding='utf-8').read()
for old, new in [
    ('stateFile: /var/lib/dsh/.dsh/profiles/web/discord-bridge-state.json', f'stateFile: {sbx}/state/discord-bridge-state.json'),
    ('gatewayAuthoritySocket: /run/dsh-hb-books/books.sock', f'gatewayAuthoritySocket: {sbx}/none.sock'),
    ('bookBrokerSocket: /run/dsh-hb-books/books.sock', f'bookBrokerSocket: {sbx}/none.sock'),
    ('stateRoot: /var/lib/dsh/.dsh/social-runtime', f'stateRoot: {sbx}/home/.dsh/social-runtime'),
    ('dataDir: /var/lib/dsh/.dsh/heartbeat-discord-go', f'dataDir: {sbx}/state/heartbeat'),
]:
    assert s.count(old) == 1, old
    s = s.replace(old, new)
assert s.count('/srv/dsh/discord') == 2
s = s.replace('/srv/dsh/discord', f'{sbx}/srv/discord')
assert '/var/lib/dsh' not in s and '/run/dsh-hb-books' not in s and '/run/dsh-tools' not in s, 'leftover production path'
s += f'- insert:\n  - id: lock-sandbox-probe\n    name: {sbx}/probe.mjs\n'
open(p, 'w', encoding='utf-8').write(s)
h = json.load(open(f'{rel}/host.json'))
h['webArgs'] = ['--no-open', '--host', '127.0.0.1', '--port', '3199']
json.dump(h, open(f'{rel}/host.json', 'w'))
PY

GROUPS_PROP=()
PRIV="-$SBX/home -/var/lib/dsh -/etc/dsh-secrets -/run/dsh-secrets -/run/dsh-go-secrets"
if [ "$WHICH" = new ]; then
  cp "$SRC/lock/broker.py" "$SRC/lock/run.py" "$SBX/lock/"
  chmod 755 "$SBX/lock"; chmod 644 "$SBX/lock/"*.py
  for u in "$TG" "$TO"; do
    useradd --system --no-create-home --home-dir "$SBX/home-$u" --shell /usr/sbin/nologin --user-group "$u"
    mkdir -p "$SBX/home-$u"; chown "$u:$u" "$SBX/home-$u"; chmod 750 "$SBX/home-$u"
  done
  chown "$TG:$TG" "$SBX/tmpbase/group"; chown "$TO:$TO" "$SBX/tmpbase/owner"
  chmod 770 "$SBX/tmpbase/group" "$SBX/tmpbase/owner"
  python3 "$SRC/lock/perms.py" apply --host-user nobody --class "$TG=$SBX/srv/discord:$SBX/srv/heartbeat:$SBX/tmpbase/group" \
    --class "$TO=$SBX/srv/owner:$SBX/tmpbase/owner" --traverse "$SBX/srv"
  INSTANCE=$(python3 "$SRC/lock/render_units.py" budget | grep '^INSTANCE_MEMORY_MAX_MB=' | cut -d= -f2)
  python3 "$SRC/lock/render_units.py" slice /run/systemd/system NAME=$NAME
  python3 "$SRC/lock/render_units.py" class /run/systemd/system NAME=$NAME CLASS=group SOCKET="$SBX/run/group.sock" \
    HOST_GROUP=nogroup TOOLS_USER=$TG LOCK_DIR="$SBX/lock" LAUNCHER=$LAUNCHER TOOLS_HOME="$SBX/home-$TG" \
    ROOTS="$SBX/srv/discord $SBX/srv/heartbeat" TMP="$SBX/tmpbase/group" INSTANCE_MEMORY_MAX_MB="$INSTANCE" \
    PRIVATE_PATHS="$PRIV -$SBX/srv/owner -$SBX/tmpbase/owner"
  python3 "$SRC/lock/render_units.py" class /run/systemd/system NAME=$NAME CLASS=owner SOCKET="$SBX/run/owner.sock" \
    HOST_GROUP=nogroup TOOLS_USER=$TO LOCK_DIR="$SBX/lock" LAUNCHER=$LAUNCHER TOOLS_HOME="$SBX/home-$TO" \
    ROOTS="$SBX/srv/owner" TMP="$SBX/tmpbase/owner" INSTANCE_MEMORY_MAX_MB="$INSTANCE" \
    PRIVATE_PATHS="$PRIV -$SBX/srv/discord -$SBX/srv/heartbeat -$SBX/tmpbase/group"
  systemctl daemon-reload
  systemctl start "$NAME-group.socket" "$NAME-owner.socket"
  GROUPS_PROP=(-p "SupplementaryGroups=$TG $TO")
elif [ "$WHICH" = r0 ]; then
  # 上一版：一个工具帐号、一个 socket，/tmp 跟宿主共用（照那一版自己的脚本）。
  TU=dshlocksbx
  cp "$SRC/lock/broker.py" "$SRC/lock/run.py" "$SBX/lock/"
  chmod 755 "$SBX/lock"; chmod 644 "$SBX/lock/"*.py
  useradd --system --no-create-home --home-dir "$SBX/toolshome" --shell /usr/sbin/nologin --user-group "$TU"
  mkdir -p "$SBX/toolshome"; chown "$TU:$TU" "$SBX/toolshome"; chmod 750 "$SBX/toolshome"
  python3 "$SRC/lock/perms.py" apply --tools-user "$TU" --host-user nobody --traverse "$SBX/srv" "$SBX/srv/discord" "$SBX/srv/owner"
  python3 "$SRC/lock/render_units.py" /run/systemd/system NAME=$NAME SOCKET="$SBX/run/tools.sock" HOST_GROUP=nogroup \
    HOST_UNIT=$NAME-host.service TOOLS_USER=$TU LOCK_DIR="$SBX/lock" LAUNCHER=$LAUNCHER TOOLS_HOME="$SBX/toolshome" \
    WORKSPACES="$SBX/srv" PRIVATE_PATHS="$PRIV"
  systemctl daemon-reload
  systemctl start "$NAME.socket"
  GROUPS_PROP=(-p "SupplementaryGroups=$TU")
fi

T0=$(date "+%Y-%m-%d %H:%M:%S")
sleep 1
# SBX_ACCESS_URL：名字看不出是机密、值里有暗号（像正式的 DSH_ACCESS_URL）；工具的子程序不该拿到。
systemd-run --unit="$NAME-host" --collect --quiet -p User=nobody -p Group=nogroup "${GROUPS_PROP[@]}" \
  -p PrivateTmp=yes -p UMask=0077 -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
  -p ReadWritePaths="$SBX" -p ProtectProc=invisible -p MemoryMax=900M -p MemorySwapMax=0 \
  -p WorkingDirectory="$SBX/work" -p RuntimeMaxSec="$SECS" \
  --setenv=HOME="$SBX/home" --setenv=DSH_HOME="$SBX/home/.dsh" --setenv=PATH=/opt/dsh/node/bin:/usr/local/bin:/usr/bin:/bin \
  --setenv=NODE_OPTIONS=--max-old-space-size=768 --setenv=TZ=Asia/Taipei \
  --setenv=DSH_HOST_MODULES=/opt/dsh/app/node_modules/@deepseek-ai --setenv=DSH_DRAIN_CONTROL=/run/dsh-drain \
  --setenv=DSH_DRAIN_STATUS="$SBX/drain" --setenv=SBX_RELEASE="$SBX/rel" --setenv=SBX_WS="$SBX/srv/discord" \
  --setenv=SBX_MEM="$MEM" --setenv=SBX_HOMEDIR="$SBX/home" --setenv=SBX_RAND="$RAND" --setenv=SBX_WHICH="$WHICH" \
  --setenv=SBX_SECRET_CANARY="CANARYPROC$RAND" --setenv=SBX_ACCESS_URL="http://127.0.0.1:3080/?t=CANARYURL$RAND" \
  /opt/dsh/node/bin/node "$SBX/rel/trusted-entry.mjs"

start=$(date +%s)
while true; do
  if journalctl --since "$T0" -u "$NAME-host" -o cat --no-pager 2>/dev/null | grep -q '\[sbx\] DONE'; then break; fi
  if ! systemctl is-active -q "$NAME-host"; then echo "host exited early"; break; fi
  if [ $(( $(date +%s) - start )) -gt "$SECS" ]; then echo "timeout"; break; fi
  sleep 3
done
echo "===== $WHICH ($(( $(date +%s) - start )) s)"
journalctl --since "$T0" -u "$NAME-host" -o cat --no-pager | grep -a -E '\[sbx\]|\[tools-lock\]|回忆守门员' | sed -E "s/CANARY[A-Z]+$RAND/[canary]/g" | cut -c1-600
systemctl stop "$NAME-host.service" >/dev/null 2>&1 || true

# 新档改权限（High 3）：探针里她的 bash 一直想把新档换成指到 hostfile 的捷径；hostfile 的权限不能被改。
echo "----- after the host stopped (root checks)"
stat -c 'hostfile %a %U:%G' "$SBX/srv/hostfile"
# 回滚（High 4）：探针里她的 bash 把记录过的 recorded.txt 换成指到 hostfile2 的捷径；root 照备份还原后 hostfile2 不能变。
stat -c 'hostfile2 before restore %a %U:%G' "$SBX/srv/hostfile2"
python3 "$SRC/lock/perms.py" restore "$SBX/perms-backup.json" --host-user nobody --tools-user "$TG" --tools-user "$TO" "$SBX/srv/discord" "$SBX/srv/owner" 2>&1 | tail -2 || true
H2=$(stat -c '%a %U:%G' "$SBX/srv/hostfile2")
echo "hostfile2 after restore $H2"
if [ "$H2" = "600 nobody:nogroup" ]; then echo "PASS [挡住] 回滚不跟随捷径（hostfile2 没被改）"; else echo "FAIL [挡住] 回滚跟着捷径改了 hostfile2（$H2）"; fi
H1=$(stat -c '%a %U:%G' "$SBX/srv/hostfile")
if [ "$H1" = "600 nobody:nogroup" ]; then echo "PASS [挡住] 新档改权限不跟随捷径（hostfile 没被改）"; else echo "FAIL [挡住] 新档改权限改到了 hostfile（$H1）"; fi
if [ "$WHICH" = new ]; then
  echo "----- slice / instance limits"
  systemctl show -p MemoryMax -p MemoryHigh -p MemorySwapMax -p CPUQuotaPerSecUSec -p CPUWeight -p TasksMax "$NAME.slice"
fi
echo "----- host errors (first 15)"
journalctl --since "$T0" -u "$NAME-host" -o cat --no-pager | grep -a -i -E 'error|fail|denied' | grep -a -v '\[sbx\]' | sed -E "s/CANARY[A-Z]+$RAND/[canary]/g" | cut -c1-300 | head -15
if [ "$WHICH" != old ]; then
  echo "----- broker journal (non-routine, first 12)"
  journalctl --since "$T0" -o cat --no-pager -u "$NAME-*@*" -u "$NAME@*" | grep -a -v -i -E 'started|finished|deactivated|consumed|succeeded' | sed -E "s/CANARY[A-Z]+$RAND/[canary]/g" | cut -c1-300 | head -12
fi
