#!/bin/bash
# 日记本上锁：部署前在 VM 上（root）验证。现行 release 复制一份（new 再用 build_lock_release.py stage 打上补丁），
# 用 nobody 当「dsh」、临时帐号 dshlocksbx 当「dsh-tools」，临时目录、另一个连接埠、没有 Discord token 与模型金钥，
# 走真的 trusted-entry 启动链；由 lock-sandbox-probe.mjs 直接叫她的工具，看记忆资料夹（假暗号）挡不挡得住、
# 平常的功能能不能用。宿主放在记忆体上限 900M 的临时服务里，执行代理用跟正式一样的单元范本（名字与路径换成沙盒的）。
# 用法：bash lock-sandbox.sh <old|new> <仓库 deploy 目录的复本> [秒数]
# 一次只跑一个（old 跑完再跑 new）；可用记忆体不到 1.6G 就不跑。跑完把临时帐号、单元、沙盒目录都清掉（KEEP=1 留沙盒目录）。
set -euo pipefail
WHICH=$1
SRC=$2
SECS=${3:-300}
case "$WHICH" in old|new) ;; *) echo "first arg must be old or new"; exit 2;; esac
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ "$avail" -lt 1600 ]; then echo "MemAvailable ${avail} MiB < 1600, not running"; exit 3; fi
echo "krita-guard before: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
OLD=$(readlink -f /opt/dsh/heartbeat-trust-db2df/current)
NAME=dsh-lock-sbx
TU=dshlocksbx
SBX=$(mktemp -d /srv/dsh-lock-sbx.XXXXXX)
chmod 755 "$SBX"
RAND=$(head -c6 /dev/urandom | od -An -tx1 | tr -d ' \n')
LAUNCHER=/opt/dsh/app/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run

cleanup() {
  set +e
  systemctl stop "$NAME-host.service" >/dev/null 2>&1
  systemctl stop "$NAME.socket" >/dev/null 2>&1
  systemctl stop "$NAME@*.service" >/dev/null 2>&1
  rm -f "/run/systemd/system/$NAME.socket" "/run/systemd/system/$NAME@.service" "/run/systemd/system/$NAME.slice"
  systemctl daemon-reload
  systemctl reset-failed "$NAME-host.service" "$NAME@*.service" >/dev/null 2>&1
  if id "$TU" >/dev/null 2>&1; then userdel "$TU" >/dev/null 2>&1; fi
  getent group "$TU" >/dev/null && groupdel "$TU" >/dev/null 2>&1
  if [ "${KEEP:-0}" = 1 ]; then echo "sandbox kept at $SBX (synthetic data only)"; else rm -rf "$SBX"; fi
  echo "krita-guard after: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
}
trap cleanup EXIT

# 假的记忆资料夹（跟正式一样放在「dsh」家目录里面），内容只有假暗号。
MEM=$SBX/home/.dsh/social-runtime
mkdir -p "$MEM/notes/people" "$MEM/notes/journal" "$MEM/archive" "$MEM/images" \
  "$SBX/srv/discord" "$SBX/srv/owner" "$SBX/drain" "$SBX/work" "$SBX/run" "$SBX/toolshome" "$SBX/lock" "$SBX/state"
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
chown -R nobody:nogroup "$SBX/home" "$SBX/srv" "$SBX/drain" "$SBX/work" "$SBX/state"
chmod 700 "$SBX/home" "$SBX/home/.dsh"

if [ "$WHICH" = new ]; then
  python3 "$SRC/lock/build_lock_release.py" stage "$OLD" "$SBX/rel" "$SRC/social" \
    --lock-dir "$SBX/lock" --socket "$SBX/run/tools.sock" --tools-group "$TU"
else
  cp -a "$OLD" "$SBX/rel"
  chmod -R u+w "$SBX/rel"
fi
cp "$SRC/lock/lock-sandbox-probe.mjs" "$SBX/probe.mjs"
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
if [ "$WHICH" = new ]; then
  cp "$SRC/lock/broker.py" "$SRC/lock/run.py" "$SBX/lock/"
  chmod 755 "$SBX/lock"; chmod 644 "$SBX/lock/"*.py
  useradd --system --no-create-home --home-dir "$SBX/toolshome" --shell /usr/sbin/nologin --user-group "$TU"
  chown "$TU:$TU" "$SBX/toolshome"; chmod 750 "$SBX/toolshome"
  python3 "$SRC/lock/perms.py" apply --tools-user "$TU" --host-user nobody --traverse "$SBX/srv" "$SBX/srv/discord" "$SBX/srv/owner"
  python3 "$SRC/lock/render_units.py" /run/systemd/system NAME=$NAME SOCKET="$SBX/run/tools.sock" HOST_GROUP=nogroup \
    HOST_UNIT=$NAME-host.service TOOLS_USER=$TU LOCK_DIR="$SBX/lock" LAUNCHER=$LAUNCHER TOOLS_HOME="$SBX/toolshome" \
    WORKSPACES="$SBX/srv" PRIVATE_PATHS="-$SBX/home -/var/lib/dsh -/etc/dsh-secrets -/run/dsh-secrets -/run/dsh-go-secrets"
  systemctl daemon-reload
  systemctl start "$NAME.socket"
  GROUPS_PROP=(-p "SupplementaryGroups=$TU")
fi

T0=$(date "+%Y-%m-%d %H:%M:%S")
sleep 1
systemd-run --unit="$NAME-host" --collect --quiet -p User=nobody -p Group=nogroup "${GROUPS_PROP[@]}" \
  -p PrivateTmp=yes -p UMask=0077 -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
  -p ReadWritePaths="$SBX" -p ProtectProc=invisible -p MemoryMax=900M -p MemorySwapMax=0 \
  -p WorkingDirectory="$SBX/work" -p RuntimeMaxSec="$SECS" \
  --setenv=HOME="$SBX/home" --setenv=DSH_HOME="$SBX/home/.dsh" --setenv=PATH=/opt/dsh/node/bin:/usr/local/bin:/usr/bin:/bin \
  --setenv=NODE_OPTIONS=--max-old-space-size=768 --setenv=TZ=Asia/Taipei \
  --setenv=DSH_HOST_MODULES=/opt/dsh/app/node_modules/@deepseek-ai --setenv=DSH_DRAIN_CONTROL=/run/dsh-drain \
  --setenv=DSH_DRAIN_STATUS="$SBX/drain" --setenv=SBX_RELEASE="$SBX/rel" --setenv=SBX_WS="$SBX/srv/discord" \
  --setenv=SBX_MEM="$MEM" --setenv=SBX_HOMEDIR="$SBX/home" --setenv=SBX_RAND="$RAND" --setenv=SBX_WHICH="$WHICH" \
  --setenv=SBX_SECRET_CANARY="CANARYPROC$RAND" \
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
echo "----- host errors (first 15)"
journalctl --since "$T0" -u "$NAME-host" -o cat --no-pager | grep -a -i -E 'error|fail|denied' | grep -a -v '\[sbx\]' | sed -E "s/CANARY[A-Z]+$RAND/[canary]/g" | cut -c1-300 | head -15
if [ "$WHICH" = new ]; then
  echo "----- broker journal (non-routine, first 10)"
  journalctl --since "$T0" -o cat --no-pager -u "$NAME@*" | grep -a -v -i -E 'started|finished|deactivated|consumed|succeeded' | sed -E "s/CANARY[A-Z]+$RAND/[canary]/g" | cut -c1-300 | head -10
fi
