#!/bin/bash
# #1 心跳在对话里开口：用真模型在本机（MSI）的 Docker 里跑沙盒，不碰 VM（VM 只拿过一次 /opt/dsh 的唯读副本）。
# 做法跟 heartbeat-sandbox.sh 一样：nobody 身分、临时目录、另一个连接埠、1G 记忆体上限、没有 Discord token、
# 碰不到正式的 socket 与资料（stateRoot、心跳 dataDir、桥接状态都换成沙盒目录），上锁那一段设定拿掉。
# 模型金钥只从环境变数 OPENCODE_GO_API_KEY 带进容器（例如 doppler run … -- bash 本脚本），不写进任何档案、不印出来。
#
# 先准备一次（把 VM 的 /opt/dsh/{app,node,vendor} 唯读打包回来的 tgz 解到 Docker volume）：
#   bash heartbeat-sandbox-docker.sh prepare <opt-dsh.tgz>
# 再跑（要测的 release 由 port_heartbeat_chat.py stage 做出来）：
#   doppler run -p <专案> -c dev --only-secrets OPENCODE_GO_API_KEY -- \
#     bash heartbeat-sandbox-docker.sh run <release 目录> <探针目录> [情境，预设 all] [每个情境几次，预设 3] [秒数，预设 1800] [日志档]
# 另外可以给 SBX_PROMPT=<提示变体档（.mjs，export default 一个 buildPrompt）> 换掉心跳的素材包写法（只给沙盒比较用）。
# optin 情境（只在勾了投递的会话开口）要心跳插件自己的计时器跑：给 SBX_HB_POLICY='<JSON>' 写进沙盒心跳的 settings/policy.json
# （只在容器里，跟正式机无关），例如每 1 分钟一拍、不抖动、不冷却、不说话的时段避开现在。
set -euo pipefail
VOLUME=${HBSBX_VOLUME:-whale-hbsbx-opt}
IMAGE=${HBSBX_IMAGE:-ubuntu:24.04}

if [ "${1:-}" = prepare ]; then
  TGZ=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
  docker volume create "$VOLUME" >/dev/null
  MSYS_NO_PATHCONV=1 docker run --rm -v "$VOLUME":/opt/dsh -v "$(dirname "$TGZ")":/in:ro "$IMAGE" \
    bash -c "rm -rf /opt/dsh/* && tar -C /opt/dsh -xzf /in/$(basename "$TGZ") && /opt/dsh/node/bin/node --version"
  exit 0
fi

[ "${1:-}" = run ] || { sed -n 2,13p "$0"; exit 2; }
REL=$(cd "$2" && pwd)
PROBE=$(cd "$3" && pwd)
SCENARIOS=${4:-all}
REPS=${5:-3}
SECS=${6:-1800}
LOG=${7:-heartbeat-sandbox.log}
: "${OPENCODE_GO_API_KEY:?读不到模型金钥（用 doppler run 带进环境变数）}"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/new"
cp -r "$REL"/. "$WORK/new/"
chmod -R u+w "$WORK/new"
cp "$PROBE/heartbeat-sandbox-probe.mjs" "$WORK/probe.mjs"
[ -n "${SBX_PROMPT:-}" ] && cp "$SBX_PROMPT" "$WORK/prompt.mjs"
# 跟 heartbeat-sandbox.sh 一样改设定（路径换成容器里的 /sbx）；对不上就停下。
python - "$WORK" <<'PY'
import json, sys
work = sys.argv[1]
sbx = '/sbx'
p = f'{work}/new/web/cordis.patch.yml'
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
open(p, 'w', encoding='utf-8', newline='\n').write(s)
h = json.load(open(f'{work}/new/host.json'))
h['webArgs'] = ['--no-open', '--host', '127.0.0.1', '--port', '3199']
json.dump(h, open(f'{work}/new/host.json', 'w'))
PY
tar -C "$WORK" -cf "$WORK/sbx.tar" new probe.mjs $( [ -f "$WORK/prompt.mjs" ] && echo prompt.mjs )
set +e
MSYS_NO_PATHCONV=1 docker run --rm -i --memory 1g --memory-swap 1g --cpus 2 --pids-limit 512 \
  -v "$VOLUME":/opt/dsh:ro -e OPENCODE_GO_API_KEY \
  -e SECS="$SECS" -e SCENARIOS="$SCENARIOS" -e REPS="$REPS" -e SBX_HB_POLICY="${SBX_HB_POLICY:-}" -e HAS_PROMPT="$( [ -f "$WORK/prompt.mjs" ] && echo 1 )" \
  "$IMAGE" bash -c '
set -e
mkdir -p /sbx && tar -C /sbx -xf - && rm -rf /sbx/new/node_modules && ln -s /opt/dsh/app/node_modules /sbx/new/node_modules
mkdir -p /sbx/state /sbx/home/.dsh/state /sbx/home/.dsh/social-runtime /sbx/srv/discord /sbx/srv/owner /sbx/drain /sbx/work /run/dsh-drain
echo "{\"credit\":0,\"creditMax\":6,\"normalTurns\":0,\"stats\":{\"continuations\":0,\"circuitBreaks\":0,\"anomalies\":0},\"turnsSinceOutput\":0,\"lastAnomalyAt\":0}" > /sbx/home/.dsh/state/dsh-huanqi.json
EPOCH=$(head -c16 /dev/urandom | od -An -tx1 | tr -d " \n")
echo "{\"closed\":false,\"epoch\":\"$EPOCH\"}" > /run/dsh-drain/control.json
chmod 755 /run/dsh-drain; chmod 644 /run/dsh-drain/control.json
if [ -n "$SBX_HB_POLICY" ]; then mkdir -p /sbx/state/heartbeat/settings && printf %s "$SBX_HB_POLICY" > /sbx/state/heartbeat/settings/policy.json; fi
chown -R 65534:65534 /sbx/state /sbx/home /sbx/srv /sbx/drain /sbx/work
chmod 700 /sbx/home; chmod -R a+rX /sbx/new /sbx/probe.mjs
cd /sbx/work
exec setpriv --reuid=65534 --regid=65534 --clear-groups -- env -i HOME=/sbx/home DSH_HOME=/sbx/home/.dsh PATH=/opt/dsh/node/bin:/usr/bin:/bin \
  OPENCODE_GO_API_KEY="$OPENCODE_GO_API_KEY" NODE_OPTIONS=--max-old-space-size=768 TZ=Asia/Taipei \
  DSH_HOST_MODULES=/opt/dsh/app/node_modules/@deepseek-ai DSH_DRAIN_CONTROL=/run/dsh-drain DSH_DRAIN_STATUS=/sbx/drain \
  INVOCATION_ID=$(head -c16 /dev/urandom | od -An -tx1 | tr -d " \n") \
  SBX_RELEASE=/sbx/new SBX_GROUP_CWD=/sbx/srv/discord SBX_HB_DATA=/sbx/state/heartbeat SBX_SCENARIOS="$SCENARIOS" SBX_REPS="$REPS" \
  SBX_PROMPT=${HAS_PROMPT:+/sbx/prompt.mjs} \
  timeout -s TERM "$SECS" /opt/dsh/node/bin/node /sbx/new/trusted-entry.mjs' < "$WORK/sbx.tar" > "$LOG" 2>&1
echo "exit=$?"
set -e
if grep -qF "$OPENCODE_GO_API_KEY" "$LOG"; then sed -i "s#$OPENCODE_GO_API_KEY#[已省略]#g" "$LOG"; echo "日志里出现金钥，已抹掉"; fi
grep -a -E '\[sbx\]' "$LOG" | cut -c1-1500 || true
