#!/bin/bash
# #86 剩下的小问题：用真模型在 VM 沙盒量修前／修后（VM 上用 root 跑；一次只跑一件事，盯着 krita-guard）。
# 跟 deploy/dsh/studio-sandbox.sh 一样：nobody 身分、临时目录、另一个连接埠、1G 上限的 scope、没有 Discord token、
# 假 Discord（图存进沙盒目录）、临时 Krita 闸道；不同的是要测的 release 由参数给（修前＝现行 release，
# 修后＝build_leftovers_release.py stage 做出来的复本），而且把上锁那一段设定拿掉（沙盒没有工具帐号；
# 这里量的是聊天与画室，不量上锁）。模型金钥从 /run/dsh-go-secrets/runtime.env 读进环境变数，不写进任何档案。
#   bash leftovers-sandbox.sh <要测的 release 目录> <探针目录（放 studio-sandbox-probe.mjs 等）> [情境，预设 chatdraw] [秒数]
set -euo pipefail
REL=$(readlink -f "$1")
PROBE=$(readlink -f "$2")
SCENARIOS=${3:-chatdraw}
SECS=${4:-1500}
set -a; . /run/dsh-go-secrets/runtime.env; set +a
: "${OPENCODE_GO_API_KEY:?读不到模型金钥}"
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ "$avail" -lt 1600 ]; then echo "可用记忆体只有 ${avail} MiB，不跑"; exit 3; fi
echo "krita-guard before: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
SBX=$(mktemp -d /srv/dsh-leftovers-sbx.XXXXXX)
chmod 755 "$SBX"
WORKS=/var/lib/krita/works-files
GATE_PID=
cleanup() {
  set +e
  [ -n "$GATE_PID" ] && kill "$GATE_PID" 2>/dev/null
  if [ -e "$SBX/kgate/works-before.txt" ]; then
    local made d
    made=$(find "$SBX/home/.dsh/sessions" -name 'session.v4.jsonl.zstd' -exec zstd -dcq {} \; 2>/dev/null | grep -o 'work-[0-9a-f]\{24\}' | sort -u)
    for d in $(ls $WORKS); do
      grep -qx "$d" "$SBX/kgate/works-before.txt" && continue
      echo "$made" | grep -qx "$d" && rm -rf "${WORKS:?}/$d" && echo "删掉沙盒作品目录 $d"
    done
  fi
  if [ "${KEEP:-0}" = 1 ]; then echo "沙盒留在 $SBX"; else rm -rf "$SBX"; fi
  echo "krita-guard after: $(tail -1 /var/log/krita-guard.log | cut -c1-140)"
}
trap cleanup EXIT
mkdir -p $SBX/state $SBX/home/.dsh/state $SBX/home/.dsh/social-runtime $SBX/srv/discord $SBX/srv/owner $SBX/drain $SBX/work $SBX/out
cp "$PROBE/studio-sandbox-probe.mjs" $SBX/probe.mjs
cp "$PROBE/draw-intent-cases.mjs" $SBX/cases.mjs
chmod 644 $SBX/probe.mjs $SBX/cases.mjs
cp -a "$REL" $SBX/new; chmod -R u+w $SBX/new
python3 - $SBX <<'PY'
import sys, json
sbx = sys.argv[1]
rel = f'{sbx}/new'
p = f'{rel}/web/cordis.patch.yml'
s = open(p, encoding='utf-8').read()
# 上锁那一段（sandbox 的 runnerCommand、停用 fs-sandbox、tools-lock）拿掉：沙盒没有工具帐号与执行代理。
start = s.index('- id: sandbox\n  config:\n    runnerCommand:')
assert s.count('- id: sandbox\n') == 1 and s.rstrip().endswith('"workspace": "/srv/dsh/heartbeat"}]'), 'lock block'
s = s[:start]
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
chown -R nobody:nogroup $SBX/state $SBX/home $SBX/srv $SBX/drain $SBX/work $SBX/out
chmod 700 $SBX/home
KRITAIO=$(getent group kritaio | cut -d: -f3)
mkdir -p $SBX/kgate/out $SBX/kgate/registry $SBX/kgate/staging
cp "$PROBE/studio-sandbox-gate.py" $SBX/kgate.py; chmod 644 $SBX/kgate.py
chown -R krita:kritaio $SBX/kgate; chmod 2770 $SBX/kgate; chmod 700 $SBX/kgate/out $SBX/kgate/registry $SBX/kgate/staging
KT=$SBX/new/web/node_modules/dsh-social-runtime/krita-tools.mjs
[ "$(grep -c "^const SOCKET = '/run/krita-gate/gate.sock';" $KT)" = 1 ] || { echo "krita-tools 的 SOCKET 对不上"; exit 4; }
sed -i "s#^const SOCKET = '/run/krita-gate/gate.sock';#const SOCKET = '$SBX/kgate/gate.sock';#" $KT
ls $WORKS > $SBX/kgate/works-before.txt
runuser -u krita -g kritaio -- env -i PATH=/usr/bin:/bin \
  PYTHONPATH=/opt/krita-gate:/opt/krita-gate/works-v1.2/plugin:/opt/krita6-mcp/current/src:/opt/krita-gate/pillow-13.0.0 \
  KRITA6_MCP_STATE_DIR=/var/lib/krita/.local/state/krita6-mcp KRITA6_MCP_SRC=/opt/krita6-mcp/current/src \
  KRITA6_MCP_PLUGIN=/opt/krita6-mcp/current/plugin KRITA_GATE_IN=/srv/krita-io/in \
  KRITA_GATE_OUT=$WORKS KRITA_WORK_REGISTRY=$SBX/kgate/registry KRITA_GATE_STAGING=$SBX/kgate/staging \
  KRITA_GATE_STUCK=$SBX/kgate/stuck.json KRITA_GATE_SOCKET=$SBX/kgate/gate.sock SBX_PEER_UID=65534 \
  python3 -s $SBX/kgate.py > $SBX/kgate.log 2>&1 &
GATE_PID=$!
for i in $(seq 1 50); do [ -S $SBX/kgate/gate.sock ] && break; sleep 0.2; done
[ -S $SBX/kgate/gate.sock ] || { echo "临时 Krita 闸道没起来："; tail -5 $SBX/kgate.log; exit 5; }
cd $SBX/work
set +e
export SBX SECS SCENARIOS SBX_CHAT_ROUNDS=${SBX_CHAT_ROUNDS:-2} SBX_INVOCATION=$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')
systemd-run --scope --quiet --unit=leftovers-sbx-$$ --description=leftovers-sandbox -p MemoryMax=1G -p MemorySwapMax=0 -- \
  setpriv --reuid=65534 --regid=65534 --groups=$KRITAIO -- /bin/bash -c '
  exec env -i HOME="$SBX/home" DSH_HOME="$SBX/home/.dsh" PATH=/opt/dsh/node/bin:/usr/bin:/bin \
    OPENCODE_GO_API_KEY="$OPENCODE_GO_API_KEY" \
    NODE_OPTIONS=--max-old-space-size=768 TZ=Asia/Taipei DSH_HOST_MODULES=/opt/dsh/app/node_modules/@deepseek-ai \
    DSH_DRAIN_CONTROL=/run/dsh-drain DSH_DRAIN_STATUS="$SBX/drain" INVOCATION_ID="$SBX_INVOCATION" \
    SBX_RELEASE="$SBX/new" SBX_GROUP_CWD="$SBX/srv/discord" SBX_OUT="$SBX/out" SBX_SCENARIOS="$SCENARIOS" \
    SBX_DIR="$SBX" SBX_GATE_RUNS=1 SBX_EFFORT=off SBX_CHAT_ROUNDS="$SBX_CHAT_ROUNDS" DISCORD_DRAW_DEADLINE_MS=600000 \
    timeout -s TERM "$SECS" /opt/dsh/node/bin/node "$SBX/new/trusted-entry.mjs"' > $SBX/run.log 2>&1
echo "exit=$?"
set -e
if grep -qF "$OPENCODE_GO_API_KEY" $SBX/run.log; then sed -i "s#$OPENCODE_GO_API_KEY#[已省略]#g" $SBX/run.log; echo "日志里出现金钥，已抹掉"; fi
grep -a -E '\[sbx\]' $SBX/run.log | cut -c1-1500 || true
grep -a -E '畫室 (判断|收到|结果)' $SBX/run.log | cut -c1-300 || true
