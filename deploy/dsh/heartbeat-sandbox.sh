#!/bin/bash
# #1 心跳在对话里开口：用真模型在 VM 沙盒跑（VM 上用 root 跑；一次只跑一件事）。
# 跟 leftovers-sandbox.sh 一样：nobody 身分、临时目录、另一个连接埠、1G 上限的 scope、没有 Discord token、
# 碰不到正式的 socket 与资料（stateRoot、心跳 dataDir、桥接状态都换成沙盒目录），上锁那一段设定拿掉（沙盒没有工具帐号）。
# 不用 Krita。要测的 release 由参数给（port_heartbeat_chat.py stage 做出来的复本）。
# 模型金钥从 /run/dsh-go-secrets/runtime.env 读进环境变数，不写进任何档案；日志里若出现就抹掉。
#   bash heartbeat-sandbox.sh <要测的 release 目录> <探针目录（放 heartbeat-sandbox-probe.mjs）> [情境，预设 all] [每个情境几次，预设 3] [秒数]
set -euo pipefail
REL=$(readlink -f "$1")
PROBE=$(readlink -f "$2")
SCENARIOS=${3:-all}
REPS=${4:-3}
SECS=${5:-1800}
set -a; . /run/dsh-go-secrets/runtime.env; set +a
: "${OPENCODE_GO_API_KEY:?读不到模型金钥}"
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ "$avail" -lt 1600 ]; then echo "可用记忆体只有 ${avail} MiB，不跑"; exit 3; fi
SBX=$(mktemp -d /srv/dsh-heartbeat-sbx.XXXXXX)
chmod 755 "$SBX"
cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then echo "沙盒留在 $SBX"; else rm -rf "$SBX"; fi
}
trap cleanup EXIT
mkdir -p $SBX/state $SBX/home/.dsh/state $SBX/home/.dsh/social-runtime $SBX/srv/discord $SBX/srv/owner $SBX/drain $SBX/work
cp "$PROBE/heartbeat-sandbox-probe.mjs" $SBX/probe.mjs
chmod 644 $SBX/probe.mjs
cp -a "$REL" $SBX/new; chmod -R u+w $SBX/new
python3 - $SBX <<'PY'
import sys, json
sbx = sys.argv[1]
rel = f'{sbx}/new'
p = f'{rel}/web/cordis.patch.yml'
s = open(p, encoding='utf-8').read()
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
s += f'- insert:\n  - id: heartbeat-sandbox-probe\n    name: {sbx}/probe.mjs\n'
open(p, 'w', encoding='utf-8').write(s)
h = json.load(open(f'{rel}/host.json'))
h['webArgs'] = ['--no-open', '--host', '127.0.0.1', '--port', '3199']
json.dump(h, open(f'{rel}/host.json', 'w'))
json.dump({'credit': 0, 'creditMax': 6, 'normalTurns': 0,
           'stats': {'continuations': 0, 'circuitBreaks': 0, 'anomalies': 0},
           'turnsSinceOutput': 0, 'lastAnomalyAt': 0},
          open(f'{sbx}/home/.dsh/state/dsh-huanqi.json', 'w'))
PY
chown -R nobody:nogroup $SBX/state $SBX/home $SBX/srv $SBX/drain $SBX/work
chmod 700 $SBX/home
cd $SBX/work
set +e
export SBX SECS SCENARIOS REPS SBX_INVOCATION=$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')
systemd-run --scope --quiet --unit=heartbeat-sbx-$$ --description=heartbeat-sandbox -p MemoryMax=1G -p MemorySwapMax=0 -- \
  setpriv --reuid=65534 --regid=65534 --clear-groups -- /bin/bash -c '
  exec env -i HOME="$SBX/home" DSH_HOME="$SBX/home/.dsh" PATH=/opt/dsh/node/bin:/usr/bin:/bin \
    OPENCODE_GO_API_KEY="$OPENCODE_GO_API_KEY" \
    NODE_OPTIONS=--max-old-space-size=768 TZ=Asia/Taipei DSH_HOST_MODULES=/opt/dsh/app/node_modules/@deepseek-ai \
    DSH_DRAIN_CONTROL=/run/dsh-drain DSH_DRAIN_STATUS="$SBX/drain" INVOCATION_ID="$SBX_INVOCATION" \
    SBX_RELEASE="$SBX/new" SBX_GROUP_CWD="$SBX/srv/discord" SBX_SCENARIOS="$SCENARIOS" SBX_REPS="$REPS" \
    timeout -s TERM "$SECS" /opt/dsh/node/bin/node "$SBX/new/trusted-entry.mjs"' > $SBX/run.log 2>&1
echo "exit=$?"
set -e
if grep -qF "$OPENCODE_GO_API_KEY" $SBX/run.log; then sed -i "s#$OPENCODE_GO_API_KEY#[已省略]#g" $SBX/run.log; echo "日志里出现金钥，已抹掉"; fi
grep -a -E '\[sbx\]' $SBX/run.log | cut -c1-1500 || true
# 用量归类（心跳那一轮应该记成「心跳」）。
f=$(find $SBX/home/.dsh/social-runtime -name calls.jsonl 2>/dev/null | head -1)
[ -n "$f" ] && python3 -c "import json,sys,collections; print('用量', dict(collections.Counter(json.loads(l)['kind'] for l in open(sys.argv[1]) if l.strip())))" "$f" || true
