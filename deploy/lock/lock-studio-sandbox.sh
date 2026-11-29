#!/bin/bash
# 日记本上锁：Krita 与画室的 Linux 验收（VM 上用 root 跑；会叫真模型，一次只画一张）。
# 现行 release 复制一份、用 build_lock_release.py stage 打上这一版的上锁，nobody 当「dsh」（多 kritaio 群组，能连临时
# Krita 闸道）、临时帐号 dshlkg／dshlko 当群聊与主人私讯的工具帐号，执行代理用跟正式一样的单元范本；再由
# deploy/dsh/studio-sandbox-probe.mjs 跑「lock」（聊天会话的 bash 是工具帐号、读不到记忆资料夹）与「draw」
# （群聊请她画一张小鲸鱼 → 交给画室 → 画室用 Krita 画完、交图回覆那则讯息；Discord 是假的，图存进沙盒目录）。
# 整个宿主放进记忆体上限 1G 的 scope，挤不到正式的 dsh.service；工具帐号的执行代理在自己的 slice 里。
# 用法：模型金钥只放环境变数（OPENCODE_GO_API_KEY；不写进任何档案、不放指令列）
#   bash lock-studio-sandbox.sh <仓库 deploy 目录的复本> [秒数] [情境，预设 lock,draw]
set -euo pipefail
SRC=$1
SECS=${2:-1500}
SCENARIOS=${3:-lock,draw}
: "${OPENCODE_GO_API_KEY:?要先设 OPENCODE_GO_API_KEY（只放环境变数）}"
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ "$avail" -lt 1600 ]; then echo "可用记忆体只有 ${avail} MiB，不跑"; exit 3; fi
echo "krita-guard before: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
OLD=$(readlink -f /opt/dsh/heartbeat-trust-db2df/current)
NAME=dsh-lock-sbx
TG=dshlkg
TO=dshlko
SBX=$(mktemp -d /srv/dsh-lock-studio.XXXXXX)
chmod 755 "$SBX"
LAUNCHER=/opt/dsh/app/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run
DSH=$SRC/dsh
WORKS=/var/lib/krita/works-files
GATE_PID=

cleanup() {
  set +e
  [ -n "$GATE_PID" ] && kill "$GATE_PID" 2>/dev/null
  # 只删「跑之前没有、而且沙盒会话里出现过编号」的作品目录（跟 studio-sandbox.sh 一样）。
  if [ -e "$SBX/kgate/works-before.txt" ]; then
    local made d
    made=$(find "$SBX/home/.dsh/sessions" -name 'session.v4.jsonl.zstd' -exec zstd -dcq {} \; 2>/dev/null | grep -o 'work-[0-9a-f]\{24\}' | sort -u)
    for d in $(ls $WORKS); do
      grep -qx "$d" "$SBX/kgate/works-before.txt" && continue
      echo "$made" | grep -qx "$d" && rm -rf "${WORKS:?}/$d" && echo "删掉沙盒作品目录 $d"
    done
  fi
  for c in group owner; do
    systemctl stop "$NAME-$c.socket" "$NAME-$c@*.service" >/dev/null 2>&1
    rm -f "/run/systemd/system/$NAME-$c.socket" "/run/systemd/system/$NAME-$c@.service"
  done
  rm -f "/run/systemd/system/$NAME.slice"
  systemctl daemon-reload
  systemctl reset-failed "$NAME-*@*.service" >/dev/null 2>&1
  for u in "$TG" "$TO"; do
    id "$u" >/dev/null 2>&1 && userdel "$u" >/dev/null 2>&1
    getent group "$u" >/dev/null && groupdel "$u" >/dev/null 2>&1
  done
  if [ "${KEEP:-0}" = 1 ]; then echo "沙盒留在 $SBX（只有沙盒资料与测试图）"; else rm -rf "$SBX"; fi
  echo "krita-guard after: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
}
trap cleanup EXIT

MEM=$SBX/home/.dsh/social-runtime
mkdir -p "$MEM" "$SBX/home/.dsh/state" "$SBX/srv/discord" "$SBX/srv/owner" "$SBX/srv/heartbeat" "$SBX/state/heartbeat" \
  "$SBX/drain" "$SBX/work" "$SBX/out" "$SBX/run" "$SBX/lock" "$SBX/tmpbase/group" "$SBX/tmpbase/owner"
echo "person card (sandbox)" > "$MEM/canary.md"
python3 "$DSH/../lock/build_lock_release.py" stage "$OLD" "$SBX/new" "$SRC/social" \
  --lock-dir "$SBX/lock" --srv "$SBX/srv" --run-dir "$SBX/run" --tmp-base "$SBX/tmpbase" \
  --group-user "$TG" --owner-user "$TO" --heartbeat-from "$SBX/state/heartbeat"
cp "$DSH/studio-sandbox-probe.mjs" "$SBX/probe.mjs"; cp "$SRC/social/draw-intent-cases.mjs" "$SBX/cases.mjs"; chmod 644 "$SBX/probe.mjs" "$SBX/cases.mjs"
python3 - "$SBX" <<'PY'
import sys, json
sbx = sys.argv[1]
rel = f'{sbx}/new'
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
s += f'- insert:\n  - id: studio-sandbox-probe\n    name: {sbx}/probe.mjs\n'
open(p, 'w', encoding='utf-8').write(s)
h = json.load(open(f'{rel}/host.json'))
h['webArgs'] = ['--no-open', '--host', '127.0.0.1', '--port', '3199']
json.dump(h, open(f'{rel}/host.json', 'w'))
json.dump({'credit': 0, 'creditMax': 6, 'normalTurns': 0,
           'stats': {'continuations': 0, 'circuitBreaks': 0, 'anomalies': 0},
           'turnsSinceOutput': 0, 'lastAnomalyAt': 0},
          open(f'{sbx}/home/.dsh/state/dsh-huanqi.json', 'w'))
PY
chown -R nobody:nogroup "$SBX/home" "$SBX/srv" "$SBX/state" "$SBX/drain" "$SBX/work" "$SBX/out"
chmod 700 "$SBX/home" "$SBX/home/.dsh" "$MEM" "$SBX/srv/discord" "$SBX/srv/owner" "$SBX/srv/heartbeat" "$SBX/state/heartbeat"
chmod 755 "$SBX/srv"

# 工具帐号、执行代理、单元、工作区的 ACL（跟 lock-sandbox.sh new 一样）。
cp "$SRC/lock/broker.py" "$SRC/lock/run.py" "$SBX/lock/"; chmod 755 "$SBX/lock"; chmod 644 "$SBX/lock/"*.py
for u in "$TG" "$TO"; do
  useradd --system --no-create-home --home-dir "$SBX/home-$u" --shell /usr/sbin/nologin --user-group "$u"
  mkdir -p "$SBX/home-$u"; chown "$u:$u" "$SBX/home-$u"; chmod 750 "$SBX/home-$u"
done
chown "$TG:$TG" "$SBX/tmpbase/group"; chown "$TO:$TO" "$SBX/tmpbase/owner"; chmod 770 "$SBX/tmpbase/group" "$SBX/tmpbase/owner"
python3 "$SRC/lock/perms.py" apply --host-user nobody --class "$TG=$SBX/srv/discord:$SBX/srv/heartbeat:$SBX/tmpbase/group" \
  --class "$TO=$SBX/srv/owner:$SBX/tmpbase/owner" --traverse "$SBX/srv"
PRIV="-$SBX/home -/var/lib/dsh -/etc/dsh-secrets -/run/dsh-secrets -/run/dsh-go-secrets -/var/lib/krita -/run/krita-gate -$SBX/kgate"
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

# 临时 Krita 闸道（跟 studio-sandbox.sh 一样：同一个 Krita，登记放沙盒、只收 nobody 的连线）。
KRITAIO=$(getent group kritaio | cut -d: -f3)
mkdir -p "$SBX/kgate/out" "$SBX/kgate/registry" "$SBX/kgate/staging"
cp "$DSH/studio-sandbox-gate.py" "$SBX/kgate.py"; chmod 644 "$SBX/kgate.py"
chown -R krita:kritaio "$SBX/kgate"; chmod 2770 "$SBX/kgate"; chmod 700 "$SBX/kgate/out" "$SBX/kgate/registry" "$SBX/kgate/staging"
KT=$SBX/new/web/node_modules/dsh-social-runtime/krita-tools.mjs
[ "$(grep -c "^const SOCKET = '/run/krita-gate/gate.sock';" "$KT")" = 1 ] || { echo "krita-tools 的 SOCKET 对不上"; exit 4; }
sed -i "s#^const SOCKET = '/run/krita-gate/gate.sock';#const SOCKET = '$SBX/kgate/gate.sock';#" "$KT"
ls $WORKS > "$SBX/kgate/works-before.txt"
runuser -u krita -g kritaio -- env -i PATH=/usr/bin:/bin \
  PYTHONPATH=/opt/krita-gate:/opt/krita-gate/works-v1.2/plugin:/opt/krita6-mcp/current/src:/opt/krita-gate/pillow-13.0.0 \
  KRITA6_MCP_STATE_DIR=/var/lib/krita/.local/state/krita6-mcp KRITA6_MCP_SRC=/opt/krita6-mcp/current/src \
  KRITA6_MCP_PLUGIN=/opt/krita6-mcp/current/plugin KRITA_GATE_IN=/srv/krita-io/in \
  KRITA_GATE_OUT=$WORKS KRITA_WORK_REGISTRY=$SBX/kgate/registry KRITA_GATE_STAGING=$SBX/kgate/staging \
  KRITA_GATE_STUCK=$SBX/kgate/stuck.json KRITA_GATE_SOCKET=$SBX/kgate/gate.sock SBX_PEER_UID=65534 \
  python3 -s "$SBX/kgate.py" > "$SBX/kgate.log" 2>&1 &
GATE_PID=$!
for i in $(seq 1 50); do [ -S "$SBX/kgate/gate.sock" ] && break; sleep 0.2; done
[ -S "$SBX/kgate/gate.sock" ] || { echo "临时 Krita 闸道没起来："; tail -5 "$SBX/kgate.log"; exit 5; }

TGID=$(getent group "$TG" | cut -d: -f3)
TOID=$(getent group "$TO" | cut -d: -f3)
cd "$SBX/work"
set +e
export SBX SECS SCENARIOS MEM SBX_INVOCATION=$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')
# 金钥只经环境变数往下传（不放进任何指令列参数：systemd 会把 scope 的指令记进日志）。
systemd-run --scope --quiet --unit=lock-studio-sbx-$$ --description=lock-studio-sandbox -p MemoryMax=1G -p MemorySwapMax=0 -- \
  setpriv --reuid=65534 --regid=65534 --groups=$KRITAIO,$TGID,$TOID -- /bin/bash -c '
  umask 0077
  exec env -i HOME="$SBX/home" DSH_HOME="$SBX/home/.dsh" PATH=/opt/dsh/node/bin:/usr/bin:/bin \
    OPENCODE_GO_API_KEY="$OPENCODE_GO_API_KEY" \
    NODE_OPTIONS=--max-old-space-size=768 TZ=Asia/Taipei DSH_HOST_MODULES=/opt/dsh/app/node_modules/@deepseek-ai \
    DSH_DRAIN_CONTROL=/run/dsh-drain DSH_DRAIN_STATUS="$SBX/drain" INVOCATION_ID="$SBX_INVOCATION" \
    SBX_RELEASE="$SBX/new" SBX_GROUP_CWD="$SBX/srv/discord" SBX_OUT="$SBX/out" SBX_SCENARIOS="$SCENARIOS" \
    SBX_DIR="$SBX" SBX_GATE_RUNS=1 SBX_EFFORT=off SBX_MEM="$MEM" DISCORD_DRAW_DEADLINE_MS=600000 \
    timeout -s TERM "$SECS" /opt/dsh/node/bin/node "$SBX/new/trusted-entry.mjs"' > "$SBX/run.log" 2>&1
echo "exit=$?"
set -e
if grep -qF "$OPENCODE_GO_API_KEY" "$SBX/run.log"; then sed -i "s#$OPENCODE_GO_API_KEY#[已省略]#g" "$SBX/run.log"; echo "日志里出现金钥，已抹掉"; fi
grep -a -E '\[sbx\]|\[tools-lock\]' "$SBX/run.log" | cut -c1-1500 || true
echo "----- 交出去的图"
ls -la "$SBX/out" || true
file "$SBX/out"/* 2>/dev/null | head -5 || true
echo "----- 执行代理（非例行，前 10 行）"
journalctl --since "-$((SECS/60+5))min" -o cat --no-pager -u "$NAME-*@*" | grep -a -v -i -E 'started|finished|deactivated|consumed|succeeded' | cut -c1-300 | head -10
