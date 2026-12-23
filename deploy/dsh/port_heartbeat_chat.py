"""#1 心跳改回对话里开口：从审过的基准 release（…-lock1129b-l74a，提交 74a8fde）做出新 release（VM 上用 root 跑）。

跟 port_leftovers.py 一样，release 有仓库里没有的补丁，所以不能用仓库重建：
1. 仓库里收了基准的档（sha256 跟现行 release 一字不差，见提交 47e7d44），整个换成这一版：
   dsh-social-runtime 的 heartbeat-sessions.mjs、heartbeat-chat.mjs、usage-log.mjs；
   dsh-plugin-discord/lib/history-view.mjs；
2. 只在 release 才有（或 release 改过）的档，只换这次需要的接点（每个接点都要刚好出现一次）：
   - dsh-social-runtime/index.mjs：心跳一拍拿 2～3 条同频道素材（heartbeatMaterials，每条过隐私关卡）、
     心跳那一轮挡掉所有工具、用量记成「心跳」、群聊素材的时限做成设定（heartbeatChatMaxAgeMinutes，预设 360）；
   - dsh-plugin-discord/lib/index.js：桥接在频道会话里跑心跳那一轮（排在这个频道的对话后面、有人说话就取消）、
     心跳送出的话记进频道纪录（插话判断看得到）、回放拿得到心跳说过的话与她在帐本里的回答；
   - @kanadego/dsh-heartbeat/dist/chunk-ABFO4QII.js（2026-12-19）：把插件自己的 checkDeliverySession
     交给 social runtime，只在主人勾了「投递」的会话开口（照原作者的预设）。
任何一个接点对不上就整个停下，一个档都不写。

用法：
  python3 port_heartbeat_chat.py stage <旧 release 目录> <新目录> <仓库根目录>
      只做一份复本（沙盒与重现脚本用，不写 MANIFEST）。
  python3 port_heartbeat_chat.py release <新 release 名字> <仓库根目录> [基准 release 名字]
      照 freeze.py 的规矩做出真正的 release（MANIFEST、唯读）。不会切换过去。
      一律从审过的基准（BASE_RELEASE，没移植过的 …-lock1129b-l74a）整个重做，换掉的档以仓库这一版为准；
      第三个参数可以省略，给了也要是同一版。三道核对，任何一道不过就整个停下、不留新 release：
      1. 基准的 MANIFEST.json 的 sha256 要等于 BASE_MANIFEST_SHA256（审查时那一份）；
      2. 新 release 跟基准比，只差 CHANGED 这几个档；
      3. 新 release 跟 current（现在上线的那一版）比，CHANGED 以外的档都要一字不差——
         current 若另外打过补丁，停下并列出是哪些档（审查第 1 轮：只跟旧基准比会把那些补丁悄悄丢掉）。
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path("/opt/dsh/heartbeat-trust-db2df")
# 审过的基准：没移植过的那一版，MANIFEST.json 的 sha256 固定（2026-12-04 在 VM 上唯读核对）。
BASE_RELEASE = "social64-trust-krita53-books-cef077-studio1128c-mem1129-lock1129b-l74a"
BASE_MANIFEST_SHA256 = "8d62c4fcfef03e428b1337fd38bdda60e36345b7b16f65709b180036487f783d"
SOCIAL = "web/node_modules/dsh-social-runtime"
PLUGIN = "web/node_modules/dsh-plugin-discord/lib"

# 整个换掉的档：现行 release 的要跟收进仓库的基准（提交 47e7d44）一字不差。
REPLACED = {
    f"{SOCIAL}/heartbeat-sessions.mjs": ("deploy/social/heartbeat-sessions.mjs",
                                         "47fd328013a01c2c2843768f7dbcc17076034ebea4dde6434fe85e95abdea21e"),
    f"{SOCIAL}/heartbeat-chat.mjs": ("deploy/social/heartbeat-chat.mjs",
                                     "3e0c34f79305fa5708f222ea04a141afb0f7b6fcc499920bbae97080b3edb42e"),
    f"{SOCIAL}/usage-log.mjs": ("deploy/social/usage-log.mjs",
                                "f23e7a99b8f873c856c39f7e796d47f1d6d46033168c2d9d55ac950fbbbd06c4"),
    f"{PLUGIN}/history-view.mjs": ("deploy/dsh/history-view.mjs",
                                   "3ebf920214b3c252ca4f076542edbb4956601dc0b44a1841364c007e0697e2c9"),
}

# ---- dsh-social-runtime/index.mjs ----
SOCIAL_INDEX = [
    ("\tasync validHeartbeatMaterial(material, target, destination, signal) {\n",
     "\t// #1：心跳一拍给 2～3 条素材（照原作者）：这个频道答应过还没做完的事（最多 1 条）、群友之间最近说的（最多 2 条）。\n"
     "\t// 只拿同一个频道的；每条都过统一的隐私关卡（heartbeatAllowed）。公开素材（新闻、兴趣）由心跳插件另外给。\n"
     "\tasync heartbeatMaterials(target, destination, signal, used, { botId } = {}) {\n"
     "\t\tconst result = [];\n"
     "\t\tconst commitment = await this.commitments.heartbeatMaterial(target, destination, this.archive,\n"
     "\t\t\t(path) => this.discordRest.request('GET', path, undefined, undefined, signal), used);\n"
     "\t\tif (commitment && this.heartbeatAllowed(commitment, target, destination)) result.push(commitment);\n"
     "\t\tconst taken = (m) => used(m) || result.some((row) => row.id === m.id);\n"
     "\t\tconst chat = (await this.heartbeatChat?.select(target, destination, signal, taken, { botId, limit: 2 })) ?? [];\n"
     "\t\tfor (const material of chat) if (this.heartbeatAllowed(material, target, destination)) result.push(material);\n"
     "\t\treturn result;\n"
     "\t}\n\n"
     "\tasync validHeartbeatMaterial(material, target, destination, signal) {\n"),
    ("\ttoolGuard(exec) {\n",
     "\ttoolGuard(exec) {\n"
     "\t\t// #1：心跳那一轮（她自己想说话，在频道的聊天会话里跑）不能用任何工具：不跑指令、不上网、不送讯息。\n"
     "\t\tif (this.heartbeatSessions?.inTurn(exec.agent?.session?.id ?? exec.agent?.id))\n"
     "\t\t\treturn '這一輪是你自己想說話，不能用工具；想說就直接說一兩句，不想說就只回「本輪沉默」。';\n"),
    ("\t\tconst kind = callKind(options);\n",
     "\t\t// #1：心跳（频道会话里那一轮、网页会话单独问的那次）记成「心跳」，不再混进「压缩」。\n"
     "\t\t// 心跳那一轮里宿主自己做的压缩（purpose: 'compaction'）还是记成压缩（Codex 第 1 轮）。\n"
     "\t\tconst kind = options?.purpose !== 'compaction' && this.heartbeatSessions?.owns(options) ? 'heartbeat' : callKind(options);\n"),
    ("\t\tconst adapter = new HeartbeatSessions(runtime, redactSecrets, toGroupText);\n",
     "\t\t// #1：群聊素材的时限（分钟，预设 6 小时，跟聊天回放一致）。\n"
     "\t\tconst minutes = Number(config.heartbeatChatMaxAgeMinutes);\n"
     "\t\truntime.heartbeatChatMaxAgeMs = (Number.isFinite(minutes) && minutes > 0 ? minutes : 360) * 60_000;\n"
     "\t\tconst adapter = new HeartbeatSessions(runtime, redactSecrets, toGroupText, {\n"
     "\t\t\tmaxAgeMs: runtime.heartbeatChatMaxAgeMs,\n"
     "\t\t\ttimeZone: process.env.BOT_TIMEZONE || 'Asia/Taipei',\n"
     "\t\t});\n"),
    ("\t\truntime.heartbeatChat = new HeartbeatChat(runtime.archive,\n"
     "\t\t\t(path, signal) => runtime.discordRest.request('GET', path, undefined, undefined, signal));\n",
     "\t\truntime.heartbeatChat = new HeartbeatChat(runtime.archive,\n"
     "\t\t\t(path, signal) => runtime.discordRest.request('GET', path, undefined, undefined, signal),\n"
     "\t\t\t{ maxAgeMs: runtime.heartbeatChatMaxAgeMs });\n"),
]

# ---- dsh-plugin-discord/lib/index.js ----
HEARTBEAT_TURN = """\t// #1 心跳：在这个频道的聊天会话里跑一轮（照原作者：素材放进她平常聊天的对话，由她决定说不说）。
\t// 排在这个频道的对话后面（channelChains），同一时间这个频道只跑一轮；有人说话（signal）就取消心跳自己的那一轮
\t// （awaitSocialTurn 只取消自己的，别人的回合不碰），群友不用等。只回传她这一轮的文字，送不送由心跳决定。
\t// still：心跳交来的「主人还勾着这个会话吗」。等完频道队伍、载入会话之后，把提示交给宿主之前各问一次；
\t// 关掉了就不叫模型（审查第 4 轮 H1）。没交、出错、不是 true 一律当成关掉。
\tasync heartbeatTurn(channelId, sessionId, prompt, signal, deadlineMs, still) {
\t\tconst delivering = () => {
\t\t\ttry {
\t\t\t\treturn typeof still === "function" && still() === true;
\t\t\t} catch {
\t\t\t\treturn false;
\t\t\t}
\t\t};
\t\tconst run = (this.channelChains.get(channelId) ?? Promise.resolve()).then(async () => {
\t\t\tif (signal?.aborted) return { status: "yielded" };
\t\t\tif (!delivering()) return { status: "revoked" };
\t\t\tif (this.store.get(channelId) !== sessionId) return { status: "busy" };
\t\t\t// 有人说话就不等会话载入（Codex 第 1 轮）。
\t\t\tconst agent = await socialBounded(this.acquire(sessionId), signal);
\t\t\tif (signal?.aborted) return { status: "yielded" };
\t\t\tif (agent?.id !== sessionId || agent.status !== "idle") return { status: "busy" };
\t\t\tif (!delivering()) return { status: "revoked" };
\t\t\thistoryView.heartbeat.begin(agent.id, prompt.id, channelId);
\t\t\ttry {
\t\t\t\tsocialFollowup(agent, prompt);
\t\t\t\tlet wait = await awaitSocialTurn(agent, prompt, { signal, deadlineMs });
\t\t\t\t// 中止的那一刻这则刚被宿主领走、还没记进会话（取消不到）：会话还在忙就等它进来再取消（Codex 第 1、2 轮）。
\t\t\t\tfor (let i = 0; signal?.aborted && wait.status === "deadline-not-entered" && agent.status !== "idle" && i < 100; i++) {
\t\t\t\t\tawait new Promise((resolve) => setTimeout(resolve, 100));
\t\t\t\t\twait = await awaitSocialTurn(agent, prompt, { signal, deadlineMs, poll: 0 });
\t\t\t\t}
\t\t\t\t// 让位：不用她这一轮的文字，也不在队伍里等落盘，群友的讯息马上轮到。
\t\t\t\tif (signal?.aborted) return { status: "yielded" };
\t\t\t\tconst flushable = this.ctx.get("sessions");
\t\t\t\t// 落盘也一样：有人说话就不等（Codex 第 2 轮）。
\t\t\t\tif (flushable !== void 0) await socialBounded(flushable.flush(agent.session),
\t\t\t\t\tsignal ? AbortSignal.any([signal, AbortSignal.timeout(5e3)]) : AbortSignal.timeout(5e3));
\t\t\t\tif (signal?.aborted) return { status: "yielded" };
\t\t\t\tconst events = agent.session.snapshotEvents?.() ?? agent.session.events ?? [];
\t\t\t\tconst promptSeq = socialPromptSeq(events, prompt);
\t\t\t\tif (promptSeq === void 0) return { status: wait.status, timedOut: wait.timedOut };
\t\t\t\tconst reply = extractSocialReply(events, promptSeq);
\t\t\t\treturn { status: wait.status, timedOut: wait.timedOut, text: reply.text, reasonKind: reply.reasonKind };
\t\t\t} finally {
\t\t\t\thistoryView.heartbeat.end(agent.id, prompt.id);
\t\t\t}
\t\t});
\t\tthis.channelChains.set(channelId, run.then(() => void 0, () => void 0));
\t\treturn await run;
\t}
\tasync commandNew(channelId, label) {
"""

TRANSPORT = """  send: (channelId, text, signal) => rest.createMessage(channelId, text, undefined, signal),
  // #1 心跳在频道会话里跑一轮：提示讯息照原作者的格式（heartbeat 来源）；送出照一般回答（群聊会换贴图、遮机密），
  // 送出后记进这个频道的纪录（插话判断看得到她刚说了什么）。
  message: (text) => bridge.userMessage([{ type: "text", text }],
    { kind: "heartbeat", plugin: "heartbeat", form: "snapshot", sections: [{ name: "heartbeat", text: "expression" }] }),
  turn: (target, prompt, signal, deadlineMs, still) => (target.ownerId ? ownerBridge : bridge)
    .heartbeatTurn(target.channelId, target.sessionId, prompt, signal, deadlineMs, still),
  // #1：她标了「回覆」而且接的是群聊素材时，replyTo 是那则讯息：用 Discord 的回覆掛在那则下面（严格参照，
  // 那则已经被删就整句不送、当成撤回；不通知对方：allowed_mentions 不解析任何提及、replied_user 关掉）。
  // still：主人还勾着这个会话吗。准备完附件之后、每一个 POST 之前各问一次，关掉了就不送（审查第 4 轮 H1）；
  // 没交、出错、不是 true 一律当成关掉。
  say: async (target, text, signal, { replyTo, still } = {}) => {
    const delivering = () => {
      try {
        return typeof still === "function" && still() === true;
      } catch {
        return false;
      }
    };
    if (target.ownerId) {
      if (signal?.aborted || !delivering()) return undefined;
      const shown = redactSecrets(text);
      const sent = await rest.createMessage(target.channelId, shown, undefined, signal);
      participation.recordReply(target.channelId, shown, sent.id);
      return sent && { ...sent, shown };
    }
    const reference = /^\d{16,22}$/u.test(String(replyTo ?? "")) ? String(replyTo) : undefined;
    const prepared = await prepareGroupReply(text);
    // 准备贴图的时候有人说话或主人关掉：不送（Codex 第 1 轮、审查第 4 轮 H1）。
    if (signal?.aborted || !delivering()) return undefined;
    let sent;
    if (prepared.text.trim()) sent = await rest.request("POST", `/channels/${target.channelId}/messages`, {
      content: prepared.text,
      allowed_mentions: { parse: [], replied_user: false },
      ...(reference ? { message_reference: { message_id: reference, channel_id: target.channelId, fail_if_not_exists: true } } : {}),
    }, undefined, signal);
    // 送完文字、送附件之前再问一次（审查第 4 轮 H1）。
    if (prepared.files.length && !signal?.aborted && delivering()) try {
      // 带图的也接上中止讯号（有讯号就只试一次、不因 429 重试）（Codex 第 2 轮）。只有贴图没有字时，回覆掛在贴图那则上。
      const withFiles = await rest.createMessageWithFiles.call(
        { request: (method, path, body, form) => rest.request(method, path, body, form, signal) },
        target.channelId, "", prepared.files, sent ? undefined : reference);
      sent ??= withFiles;
    } catch (error) {
      if (!sent) throw error;
    }
    // 频道纪录记下她掛在哪一则下面（插话判断看到的是「你（回覆 #編號 某人）：…」）；不改她在跟谁聊（不传对象）。
    if (sent) participation.recordReply(target.channelId, prepared.text || text, sent.id, undefined, reference);
    // 回传实际送出的字（换掉贴图标记后的；只有贴图就是空的），回放只放这个（Codex 第 1、2 轮）。
    return sent && { ...sent, shown: prepared.text.trim(), ...(reference ? { replyTo: reference } : {}) };
  },
};"""

PROVIDER = """    memories: (target,signal) => scopeAuthority.historyMemories(target,signal,ctx.get('socialHeartbeatSessions')?.runtime),
    // #1：回放拿得到心跳在这个频道说过的话，与她在原文帐本里的回答（重启后 sent 记录是空的）。只拿这个频道、这个会话的。
    said: (target) => ctx.get('socialHeartbeatSessions')?.said(target) ?? [],
    // 她每次送出的回答记到磁碟：回了哪则、回了什么（重启后回放用；只给同一个频道读）。
    remember: (channel,event,text) => ctx.get('socialHeartbeatSessions')?.rememberReply(channel,event,text),
    replies: (target,ids) => ctx.get('socialHeartbeatSessions')?.replies(target,ids,botUserId) ?? new Map(),
"""

PLUGIN_INDEX = [
    ("\tasync commandNew(channelId, label) {\n", HEARTBEAT_TURN),
    ("  send: (channelId, text, signal) => rest.createMessage(channelId, text, undefined, signal),\n};", TRANSPORT),
    ("    memories: (target,signal) => scopeAuthority.historyMemories(target,signal,ctx.get('socialHeartbeatSessions')?.runtime),\n",
     PROVIDER),
]

# ---- @kanadego/dsh-heartbeat/dist/chunk-ABFO4QII.js（心跳插件的 orchestrator）----
# 2026-12-19 主人决定回到原作者的预设：只在主人勾了「投递」的会话开口。release 里的 scoped 路线（11/25 加的）
# 整个绕过 bindings，所以每个 Discord 会话都会被轮到；这里把插件自己的 checkDeliverySession（同一个档里、
# 读它的 bindings.json）交给 social runtime，没纪录、新出现的、deliver 不是 true 的会话都不算。
HEARTBEAT = "web/node_modules/@kanadego/dsh-heartbeat/dist"
# 档头 import 的 loadBindings（用来认出这个档；新加的 import 接在它后面）。
HEARTBEAT_IMPORT = "import {\n  loadBindings\n} from \"./chunk-77UYDI2A.js\";\n"
SOCIAL_DELIVERY_IMPORTS = ("import socialDeliveryFs from \"fs\";\n"
                           "import { bindingsFilePath as socialBindingsFile } from \"./chunk-77UYDI2A.js\";\n")
# 交给 social runtime 的名单（审查第 2 轮 M4）：插件的 loadBindings 把读不懂、顶层没有 bindings 阵列都化成
# 空阵列，social runtime 就分不出「合法的空名单」与「名单坏了」（坏了记成 no-target）。这里自己读一次：
# 没有档＝合法的空名单（跟插件一样）；读不到、不是 JSON 就丢错；顶层不是物件或没有 bindings 阵列回传 null。
# social runtime 收到丢错或不是阵列，一律记成 bindings-invalid、哪里都不投。每次重验只叫一次（审查第 2 轮 M5）。
SOCIAL_DELIVERY_BINDINGS = (
    "function socialDeliveryBindings(guard, settingsDir) {\n"
    "  let text;\n"
    "  try {\n"
    "    text = socialDeliveryFs.readFileSync(guard.assert(socialBindingsFile(settingsDir)), \"utf8\");\n"
    "  } catch (error) {\n"
    "    if (error?.code === \"ENOENT\") return [];\n"
    "    throw error;\n"
    "  }\n"
    "  const raw = JSON.parse(text);\n"
    "  return raw && typeof raw === \"object\" && !Array.isArray(raw) && Array.isArray(raw.bindings) ? raw.bindings : null;\n"
    "}\n")
HEARTBEAT_CHUNK = [
    ("        gate: () => canSend(deps.guard, deps.policy, paths).ok,\n"
     "        reserve: () => confirmSend(deps.guard, deps.policy, paths, \"topic\", \"scoped-heartbeat\").ok\n"
     "      });\n",
     "        gate: () => canSend(deps.guard, deps.policy, paths).ok,\n"
     "        reserve: () => confirmSend(deps.guard, deps.policy, paths, \"topic\", \"scoped-heartbeat\").ok,\n"
     "        // 只在主人勾了「投递」的会话开口（照原作者的预设：bindings.json 里有这个会话、deliver 是 true；每次都重读）。\n"
     "        deliverable: (sessionId) => checkDeliverySession({ sessionId, guard: deps.guard, settingsDir: paths.settingsDir }).allowed === true,\n"
     "        // 名单整份交给 social runtime 先验过（审查第 4 轮 M1：重复或半坏的列就整份不投）。\n"
     "        deliveryBindings: () => socialDeliveryBindings(deps.guard, paths.settingsDir)\n"
     "      });\n"),
    # 模组层的小函式：beat() 里后面另有一个 const { loadBindings }（同一个区块、还没执行到），
    # 在那里直接写会碰到「初始化前不能用」而整个判成没勾；所以放在模组层。
    ("function checkDeliverySession(input) {\n",
     SOCIAL_DELIVERY_BINDINGS + "function checkDeliverySession(input) {\n"),
    # socialDeliveryBindings 自己读档（不用插件的 loadBindings：它把读不懂、格式不对都化成空名单）。
    (HEARTBEAT_IMPORT, HEARTBEAT_IMPORT + SOCIAL_DELIVERY_IMPORTS),
]

CHANGED = sorted([*REPLACED, f"{SOCIAL}/index.mjs", f"{PLUGIN}/index.js", f"{HEARTBEAT}/chunk-ABFO4QII.js"])


class Mismatch(Exception):
    pass


def sha(data):
    return hashlib.sha256(data.encode("utf-8") if isinstance(data, str) else data).hexdigest()


def apply_pairs(text, pairs, name):
    for old, new in pairs:
        if text.count(old) != 1:
            raise Mismatch(f"{name}：接点找不到（或不只一个）：{old[:60]!r}")
        text = text.replace(old, new)
    return text


def plan(old, repo):
    """算好每个要写的档（相对 release 根目录 → 内容）。对不上就丢 Mismatch，什么都不写。"""
    old, repo = Path(old), Path(repo)
    texts = {}
    for rel, (source, expected) in REPLACED.items():
        if sha((old / rel).read_bytes()) != expected:
            raise Mismatch(f"{rel}：现行 release 的这个档跟收进仓库的基准不一样")
        texts[rel] = (repo / source).read_text(encoding="utf-8")
    read = lambda rel: (old / rel).read_text(encoding="utf-8")
    social = read(f"{SOCIAL}/index.mjs")
    if "heartbeatMaterials(" in social:
        raise Mismatch("dsh-social-runtime/index.mjs：已经移植过")
    texts[f"{SOCIAL}/index.mjs"] = apply_pairs(social, SOCIAL_INDEX, "dsh-social-runtime/index.mjs")
    plugin = read(f"{PLUGIN}/index.js")
    if "heartbeatTurn(" in plugin:
        raise Mismatch("dsh-plugin-discord/lib/index.js：已经移植过")
    texts[f"{PLUGIN}/index.js"] = apply_pairs(plugin, PLUGIN_INDEX, "dsh-plugin-discord/lib/index.js")
    chunk = read(f"{HEARTBEAT}/chunk-ABFO4QII.js")
    if "deliverable: (sessionId) =>" in chunk:
        raise Mismatch("dsh-heartbeat/dist/chunk-ABFO4QII.js：已经移植过")
    if chunk.count("function checkDeliverySession(") != 1:
        raise Mismatch("dsh-heartbeat/dist/chunk-ABFO4QII.js：找不到插件自己的 checkDeliverySession")
    if chunk.count(HEARTBEAT_IMPORT) != 1 or "function socialDeliveryBindings(" in chunk:
        raise Mismatch("dsh-heartbeat/dist/chunk-ABFO4QII.js：档头找不到 loadBindings 的 import（或已经有 socialDeliveryBindings）")
    texts[f"{HEARTBEAT}/chunk-ABFO4QII.js"] = apply_pairs(chunk, HEARTBEAT_CHUNK,
                                                         "dsh-heartbeat/dist/chunk-ABFO4QII.js")
    return texts


def write_texts(new, texts):
    for rel, text in texts.items():
        target = Path(new) / rel
        os.chmod(target.parent, 0o755)
        if target.exists():
            os.chmod(target, 0o644)
            target.unlink()
        target.write_text(text, encoding="utf-8", newline="\n")


def stage(old, new, repo):
    """在 new（不存在的目录）做一份打好补丁的复本。先全部算好再写，对不上就什么都不写。"""
    old, new = Path(old), Path(new)
    if new.exists():
        raise Mismatch(f"{new} 已经存在")
    texts = plan(old, repo)
    shutil.copytree(old, new, symlinks=True)
    os.chmod(new, 0o755)
    write_texts(new, texts)
    return sorted(texts)


def current_link():
    """current 指向哪个 release（相对 ROOT，例如 releases/…-hb1203）。"""
    return os.readlink(ROOT / "current")


def drift(manifest, current_manifest):
    """CHANGED 以外、新 release 跟 current 不一样的档（多的、少的、内容不同的都算）。"""
    return sorted(k for k in set(manifest) | set(current_manifest)
                  if k not in CHANGED and manifest.get(k) != current_manifest.get(k))


def checked_manifest(freeze, directory, label):
    """读 release 的 MANIFEST.json，并核对目录里的档跟它一致。回传 (原始位元组, 内容)。"""
    data = (directory / "MANIFEST.json").read_bytes()
    manifest = json.loads(data)
    if freeze.file_manifest(directory) != manifest:
        raise Mismatch(f"{label}跟它的 MANIFEST 对不上")
    return data, manifest


def release(name, repo, base=None):
    sys.path.insert(0, str(ROOT / "tools"))
    import freeze
    if not freeze.re.fullmatch(r"[a-z0-9-]{3,72}", name):
        raise Mismatch("名字不合 freeze.py 的规矩（小写、数字、-，3～72 字）")
    if base is not None and base != BASE_RELEASE:
        raise Mismatch(f"基准只能是审过的 {BASE_RELEASE}（换基准要先审过、再改 BASE_RELEASE 与 BASE_MANIFEST_SHA256）")
    old = ROOT / "releases" / BASE_RELEASE
    current_rel = current_link()
    current = ROOT / current_rel
    new = ROOT / "releases" / name
    if new.exists():
        raise Mismatch("新 release 已经存在")
    old_data, old_manifest = checked_manifest(freeze, old, "基准 release ")
    if sha(old_data) != BASE_MANIFEST_SHA256:
        raise Mismatch(f"基准 release 的 MANIFEST sha256 是 {sha(old_data)}，不是审过的 {BASE_MANIFEST_SHA256}")
    _current_data, current_manifest = checked_manifest(freeze, current, "现行 release（current）")
    tmp = Path(tempfile.mkdtemp(prefix=".stage-", dir=ROOT / "releases"))
    tmp.rmdir()
    renamed = False
    try:
        stage(old, tmp, repo)
        (tmp / "MANIFEST.json").unlink()
        manifest = freeze.file_manifest(tmp)
        changed = sorted(k for k in set(manifest) | set(old_manifest) if manifest.get(k) != old_manifest.get(k))
        if changed != CHANGED:
            raise Mismatch(f"跟基准比，差异不是预期的那几个档：{changed}")
        lost = drift(manifest, current_manifest)
        if lost:
            shown = "、".join(lost[:20]) + (f" 等 {len(lost)} 个" if len(lost) > 20 else "")
            raise Mismatch(f"current（{current_rel}）有这次改动清单以外的档跟新 release 不一样，"
                           f"照做会把它们换回基准的版本：{shown}")
        (tmp / "MANIFEST.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
        freeze.lock_tree(tmp)
        # 可失败的核对都在改名之前做（审查第 2 轮）：做的这段时间 current 被切换、基准或 current 被动到，
        # 就停下、不留下正式名称的 release。改名到之后 freeze.py select 那段空档不在这里管（见 heartbeat-in-chat.md）。
        # 落盘的 MANIFEST 读回来核对（审查第 3 轮 Low：以前只跟记忆体里的比）。
        try:
            written = json.loads((tmp / "MANIFEST.json").read_bytes())
        except ValueError:
            written = None
        if written != manifest:
            raise Mismatch("新 release 写进磁碟的 MANIFEST 跟预期的不一样")
        if freeze.file_manifest(tmp) != manifest:
            raise Mismatch("新 release 写完以后跟 MANIFEST 对不上")
        if freeze.file_manifest(old) != old_manifest:
            raise Mismatch("基准 release 被动到了")
        if freeze.file_manifest(current) != current_manifest:
            raise Mismatch("现行 release（current）被动到了")
        # current 指向哪里放在所有扫描之后、改名之前读，而且只读一次（审查第 3 轮 High：
        # 以前在扫 current 之前读，扫的期间被切换就漏掉，照样做出正式名称的 release）。
        now_rel = current_link()
        if now_rel != current_rel:
            raise Mismatch(f"做的这段时间 current 从 {current_rel} 换成了 {now_rel}，请确认后重做")
        tmp.rename(new)
        renamed = True
        freeze.fsync_dir(ROOT / "releases")
    except BaseException:
        # 停下就把暂存目录与（万一已经改名的）正式目录都清掉，不留下半成品。
        for leftover in [tmp, *([new] if renamed else [])]:
            if leftover.exists():
                for p in [*leftover.rglob("*"), leftover]:
                    if not p.is_symlink() and p.is_dir():
                        os.chmod(p, 0o755)
                shutil.rmtree(leftover)
        raise
    print("新 release 做好了：", name, "（从基准", BASE_RELEASE, "）")
    print("跟 current（", current_rel, "）比：CHANGED 以外的档都一样")
    for c in changed:
        mark = "跟 current 一样" if manifest.get(c) == current_manifest.get(c) else "跟 current 不同"
        print("  ", c, manifest[c]["sha256"][:16], mark)
    print("MANIFEST sha256", freeze.digest(new / "MANIFEST.json"))


def main(argv):
    args = list(argv)
    try:
        if args[:1] == ["stage"] and len(args) == 4:
            for rel in stage(args[1], args[2], args[3]):
                print("改了", rel)
        elif args[:1] == ["release"] and len(args) in (3, 4):
            release(args[1], args[2], *args[3:])
        else:
            print(__doc__)
            return 2
    except Mismatch as error:
        print("停下（没有写任何档）：", error)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
