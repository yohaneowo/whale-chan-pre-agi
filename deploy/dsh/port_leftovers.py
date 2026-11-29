"""#86 剩下的小问题：从现行 release（记忆 9b5271d＋上锁 a1a4083）做出新 release（VM 上用 root 跑）。

跟前几次一样，release 有仓库里没有的补丁（krita-tools、承诺、心跳……），所以不能用仓库重建：
1. 仓库里跟现行 release 一字不差的模组（sha256 核对审过的基准），整个换成这一版：
   studio、recall-rules、gif-tools、tools-lock、tools-lock-core、turn-guard、privacy-gate；
2. 只在 release 才有（或 release 改过）的档，只换这次需要的接点（每个接点都要刚好出现一次）：
   - dsh-social-runtime/krita-tools.mjs：预览只给画室自己看、画很久才贴一张进度（第 1 条）；照作品和版本记下画到的版本
     （第一次看到的时间、贴过没有、这一轮可以交的；studio.mjs 的 noteKrita*）、工具结果附「画室时间」（第 5 条）；
   - dsh-social-runtime/bridge.mjs：画室拿得到目前画到的版本（第 5 条）；转出 coalescedRequest、repeatsToolText、
     readInside 给桥接用；
   - dsh-social-runtime/discord-tools.mjs：问大小姐只能在现在这个频道问、只转交绑在这次发问上的回答（挂回覆，或紧接着
     发问、中间没人插话；第 7 条，第 2 轮审查：不跨频道、不开讨论串），额度发问前同步预留、同时只等一个；
     群聊列频道照当次 REST 的权限只列这里看得到的（第 8 条）；在这个频道发过讯息就告诉她这则就是回覆（第 4 条）；
   - dsh-plugin-discord/lib/gateway-scopes.mjs：送答核对同样的查询只问一次、限流等得及就等、期限 5 秒（第 3 条）；
   - dsh-plugin-discord/lib/index.js：最后那段跟工具送过的字重复才略过、记帐记下工具送出的字（第 4 条）；
     附件只开一次、照开好的档读（第 9 条）；
   - dsh-plugin-discord/lib/natural-participation.mjs：recordToolMessage 记下内容、toolTexts／droppedText（第 4 条）；
   - dsh-social-presets/cordis.patch.yml（人设）：问大小姐那句改成只能在现在这个频道问（第 7 条，第 2 轮审查）。
任何一个接点对不上就整个停下，一个档都不写。

用法：
  python3 port_leftovers.py stage <旧 release 目录> <新目录> <仓库根目录>
      只做一份复本（沙盒与重现脚本用，不写 MANIFEST）。
  python3 port_leftovers.py release <新 release 名字> <仓库根目录>
      照 freeze.py 的规矩从 current 做出真正的 release（MANIFEST、唯读），核对只差这几个档。不会切换过去。
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path("/opt/dsh/heartbeat-trust-db2df")
SOCIAL = "web/node_modules/dsh-social-runtime"
PLUGIN = "web/node_modules/dsh-plugin-discord/lib"
PRESETS = "web/node_modules/dsh-social-presets/cordis.patch.yml"

# 整个换掉的档：现行 release 的要跟审过的基准（a1a4083 的 deploy/social）一字不差。
REPLACED = {
    "studio.mjs": "1b3bff8173d45c62aab8dbdf02a25ee8cfac007345c212f25571e885fc049c5a",
    "recall-rules.mjs": "d11f08de2866e63b54eadc934fb08c7e421cbf08fb3ee96acf5d28b6532ed97a",
    "gif-tools.mjs": "db754e449d7b3afc1554ada2154d0b2cd3766ebbf087ef8a7d9603838cd25808",
    "tools-lock.mjs": "9d7078718b00ee815c79013fc8421f92e2a92959816174ce400013f12a3cda9b",
    "tools-lock-core.mjs": "326197dd1e9cac6da70203930ea1a7c119ed701cad1530787fa8cc9ba3c34720",
    "turn-guard.mjs": "41a26275465fb1b45b190298e91062e25199fe41fbd776b88b5a7975556acfca",
    "privacy-gate.mjs": "812c2e0e02bf55707a857e8943320c9a90f16fde843737e1169352f1174acbe1",
}

# ---- krita-tools.mjs ----
KRITA_PREVIEW_HIDDEN = """\t\t\t\t\t\t// #86 第 1 条：预览平常只给画室自己看（不贴进群）；画超过 PROGRESS_AFTER_MS 还没交，才贴一张进度。
\t\t\t\t\t\tif (preview && !progressPost(turn)) {
\t\t\t\t\t\t\tif (signal?.aborted) return refusal('這次已取消。');
\t\t\t\t\t\t\tif (result.planned) turn.planPreviews.set(result.job, result.revision);
\t\t\t\t\t\t\treturn {
\t\t\t\t\t\t\t\tok: true,
\t\t\t\t\t\t\t\tjob: result.job,
\t\t\t\t\t\t\t\trevision: result.revision,
\t\t\t\t\t\t\t\tmessage: `預覽只給你看（沒有貼到群裡）。作品 ${result.job}，版本 ${result.revision}。畫好了用 deliver 交付。${notes}${budget()}`,
\t\t\t\t\t\t\t\t...(images.length ? { preview_images: images } : {}),
\t\t\t\t\t\t\t};
\t\t\t\t\t\t}
"""
KRITA = [
    ("import { postMessage } from './discord-tools.mjs';\n",
     "import { postMessage } from './discord-tools.mjs';\n"
     "import { kritaVersion, noteKritaAction, noteKritaPosted, noteKritaVersion, progressPost } from './studio.mjs';\n"),
    ("\t\t\tredraws: new Set(),\n\t\t\tworks: new Set(),\n\t\t};",
     "\t\t\tredraws: new Set(),\n\t\t\tworks: new Set(),\n\t\t\t// #86 第 1 条：这则请求第一次用 Krita 的时间（画多久才贴进度）。\n\t\t\tstartedAt: Date.now(),\n\t\t};"),
    ("每批成功會存為可編輯版本。preview 發的是預覽，deliver 才交付 PNG。",
     "每批成功會存為可編輯版本。preview 只給你自己看（群裡看不到），deliver 才交付 PNG。"),
    ("\t\t\t\tconst { source, message, principal: owner } = binding;\n",
     "\t\t\t\tconst { source, message, principal: owner } = binding;\n"
     "\t\t\t\t// #86 第 5 条：画室画了一段时间以后，工具结果附上「画室时间」（别重开画布、补完就交）。\n"
     "\t\t\t\tconst budget = () => {\n"
     "\t\t\t\t\tlet note = '';\n"
     "\t\t\t\t\ttry {\n"
     "\t\t\t\t\t\tnote = runtime.studio?.budgetNote?.(source.messageId) ?? '';\n"
     "\t\t\t\t\t} catch {\n"
     "\t\t\t\t\t\tnote = '';\n"
     "\t\t\t\t\t}\n"
     "\t\t\t\t\treturn note ? '\\n' + note : '';\n"
     "\t\t\t\t};\n"),
    ("\t\t\t\t\t\treturn refusal(result.message || 'Krita 這次沒有做成。');\n",
     "\t\t\t\t\t\treturn refusal((result.message || 'Krita 這次沒有做成。') + budget());\n"),
    ("\t\t\t\t\t\tif (!validPng(data))\n\t\t\t\t\t\t\treturn refusal('輸出不是可交付的 PNG，或超過 8 MB。');\n",
     "\t\t\t\t\t\tif (!validPng(data))\n\t\t\t\t\t\t\treturn refusal('輸出不是可交付的 PNG，或超過 8 MB。');\n"
     "\t\t\t\t\t\t// #86 第 5 条：这则请求目前画到的版本（期限到还没交付时，画室把它当成目前最好的版本交出去）。\n"
     "\t\t\t\t\t\t// 第 2 轮审查：照作品和版本记（studio.mjs 的 noteKritaVersion）：第一次看到的时间、贴过没有；\n"
     "\t\t\t\t\t\t// A 贴过→看 B→再看 A 还记得，重看旧作品不会拿到新的时间。\n"
     "\t\t\t\t\t\tnoteKritaVersion(turn, { job: result.job, revision: result.revision, data });\n"),
    ("\t\t\t\t\tfor (const work of [result.data?.job, result.job, args.job])\n",
     "\t\t\t\t\t// #86 第 5 条：开过或动过画布（不是只看、只交）：记下这一轮画过这件作品，之前看的那版变旧稿\n"
     "\t\t\t\t\t// （第 2 轮审查：照作品记；这一轮没开过、没动过的旧作品不算这一轮可以交的）。\n"
     "\t\t\t\t\tnoteKritaAction(turn, args.action, result.data?.job ?? result.job ?? args.job);\n"
     "\t\t\t\t\tfor (const work of [result.data?.job, result.job, args.job])\n"),
    ("\t\t\t\t\t\tif (preview) turn.previewsSent = (turn.previewsSent ?? 0) + 1;\n",
     "\t\t\t\t\t\tif (preview) turn.previewsSent = (turn.previewsSent ?? 0) + 1;\n"
     "\t\t\t\t\t\t// #86 第 5 条：这一版已经贴进群了（中途的进度）：期限到时画室不再贴同一张（第 2 轮审查：照作品和版本记）。\n"
     "\t\t\t\t\t\tif (preview) noteKritaPosted(turn, result.job, result.revision);\n"),
    ("\t\t\t\t\t\tif (\n\t\t\t\t\t\t\tsignal?.aborted ||\n\t\t\t\t\t\t\t!runtime.discordRest ||\n",
     KRITA_PREVIEW_HIDDEN + "\t\t\t\t\t\tif (\n\t\t\t\t\t\t\tsignal?.aborted ||\n\t\t\t\t\t\t\t!runtime.discordRest ||\n"),
    ("已保留可續改的 .kra，無需讀檔或再傳。${notes}`,\n",
     "已保留可續改的 .kra，無需讀檔或再傳。${notes}${preview ? budget() : ''}`,\n"),
    ("\t\t\t\t\treturn { ok: true, message: JSON.stringify(result.data) };\n",
     "\t\t\t\t\treturn { ok: true, message: JSON.stringify(result.data) + budget() };\n"),
]
KRITA_TAIL = """
// 画室用（#86 第 5 条）：这则请求目前画到的版本（Krita 最后一次预览或交付的 PNG），
// 带着第一次看到的时间、贴过没有、是不是这一轮可以交的（第 2 轮审查：studio.mjs 的 kritaVersion）。
export function kritaLatest(runtime, messageId) {
\tconst turn = deliveries.get(runtime)?.get(String(messageId));
\treturn turn ? kritaVersion(turn) : undefined;
}
"""

# ---- bridge.mjs ----
BRIDGE = [
    ("import { kritaDeliveries, reconcileKritaReply } from './krita-tools.mjs';",
     "import { kritaDeliveries, kritaLatest, reconcileKritaReply } from './krita-tools.mjs';"),
    ("\t\tdeliveries: (messageId) => kritaDeliveries(runtime, messageId),\n\t});",
     "\t\tdeliveries: (messageId) => kritaDeliveries(runtime, messageId),\n"
     "\t\t// #86 第 5 条：期限到还没交付时，交目前画到的版本。\n"
     "\t\tlatest: (messageId) => kritaLatest(runtime, messageId),\n\t});"),
]
BRIDGE_TAIL = """
// #86 第 3、4、9 条：桥接（dsh-plugin-discord）用的——送答核对的查询合并与限流重试、
// 最后那段是不是跟工具送过的重复、附件只开一次。
export { coalescedRequest, repeatsToolText as socialRepeatsToolText } from './turn-guard.mjs';
export { readInside as socialReadInside } from './gif-tools.mjs';
"""

# ---- discord-tools.mjs ----
OJOU_OLD_START = "// 发问之后等她回：找发问之后她发的讯息，她可能分几则说，等到没有新的再合起来。\n"
OJOU_OLD_END = "\treturn replies.map((message) => message.content).filter(Boolean);\n}\n"
OJOU_NEW = """// 发问之后等她回：找发问之后她发的讯息，她可能分几则说，等到没有新的再合起来。
// #86 第 7 条：问大小姐是隐私关卡的例外（她的回答不经过关卡），所以只转交「明确绑在这次发问上」的话。
// 第 2 轮审查（主人 2026-11-29 的决定）：只能在现在这个频道问、在这个频道收回答，不跨频道传话、不开讨论串
// （来源＝去向，她说什么这里的人本来就看得到）。绑在这次发问上的是：
//   - 她挂回覆指着这次发问的；
//   - 发问之后紧接着、中间没人插话的那几则（没挂回覆的）。有别人说话（含自己）、或她回的是别则，之后没挂回覆的都不收。
// 读回来的讯息要是这个频道的（channel_id 对得上）才算；没给频道就什么都不收。
export function ojousamaReplies(messages, askId, { channelId } = {}) {
\tconst where = String(channelId ?? '');
\tif (!where) return [];
\tconst after = (messages ?? [])
\t\t.filter(
\t\t\t(message) =>
\t\t\t\t/^\\d+$/.test(String(message?.id ?? '')) &&
\t\t\t\tBigInt(message.id) > BigInt(askId) &&
\t\t\t\tString(message.channel_id ?? '') === where,
\t\t)
\t\t.sort(oldestFirst);
\tconst out = [];
\tlet open = true;
\tfor (const message of after) {
\t\tconst hers = message.author?.id === OJOUSAMA.id;
\t\tconst ref = message.message_reference?.message_id;
\t\tconst refIn = String(message.message_reference?.channel_id ?? where);
\t\tif (hers && ref === String(askId) && refIn === where) {
\t\t\tout.push(message);
\t\t\tcontinue;
\t\t}
\t\tif (!open) continue;
\t\tif (hers && !ref) {
\t\t\tout.push(message);
\t\t\tcontinue;
\t\t}
\t\t// 有人插话（别人或自己），或她回的是别则：之后没挂回覆的都不收。
\t\topen = false;
\t}
\treturn out;
}

// 额度（第 2 轮审查）：以前发问发出去以后才记额度，同时叫好几次都会过（一直叫她去问就洗版）。
// 现在发问前同步预留：每小时全部最多 OJOUSAMA.perHour 次、同一个人请的最多 OJOUSAMA_PER_PERSON 次，
// 而且同时只能有一个发问在等她回答。讯息没发出去（cancel）就把预留的还回去；等完了（finish）放开「在等」。
const OJOUSAMA_PER_PERSON = 2;
const ojousamaQuota = { asks: [], waiting: false };
export function reserveOjousama(asker, now = Date.now(), quota = ojousamaQuota) {
\twhile (quota.asks.length && now - quota.asks[0].at > 3_600_000) quota.asks.shift();
\tif (quota.waiting)
\t\treturn { refused: '上一個問題還在等她回答，等她回完再問。' };
\tif (quota.asks.length >= OJOUSAMA.perHour)
\t\treturn {
\t\t\trefused: `这一小时已经问过她 ${OJOUSAMA.perHour} 次了，晚点再去，先跟大家说你也不确定。`,
\t\t};
\tconst who = String(asker ?? '') || '?';
\tif (quota.asks.filter((row) => row.who === who).length >= OJOUSAMA_PER_PERSON)
\t\treturn {
\t\t\trefused: `这一小时已经替同一个人问过她 ${OJOUSAMA_PER_PERSON} 次了，先跟对方说你也不确定。`,
\t\t};
\tconst row = { at: now, who };
\tquota.asks.push(row);
\tquota.waiting = true;
\tlet done = false;
\tconst settle = (refund) => {
\t\tif (done) return;
\t\tdone = true;
\t\tquota.waiting = false;
\t\tif (!refund) return;
\t\tconst index = quota.asks.indexOf(row);
\t\tif (index >= 0) quota.asks.splice(index, 1);
\t};
\treturn { cancel: () => settle(true), finish: () => settle(false) };
}

async function waitForOjousama(rest, channelId, afterId) {
\tconst deadline = Date.now() + OJOUSAMA.waitMs;
\tlet seen = 0;
\tlet replies = [];
\twhile (Date.now() < deadline) {
\t\tawait sleep(3000);
\t\tconst messages = await rest.request(
\t\t\t'GET',
\t\t\t`/channels/${channelId}/messages?after=${afterId}&limit=20`,
\t\t);
\t\treplies = ojousamaReplies(messages, afterId, { channelId });
\t\tif (replies.length && replies.length === seen) break;
\t\tseen = replies.length;
\t}
\treturn replies.map((message) => message.content).filter(Boolean);
}
"""
OJOU_DESCRIPTION_OLD = "不填 channel_id 就发到「大小姐的小天地」，也可以填现在这个频道；会 @ 她，等她回答（一分钟内）后把她的话交回给你。在别的频道问的，就回原本的频道更正；在同一个频道问的，大家都看到她的回答了，有反应就好，不用转述。工具失败时，那是工具的错误讯息，不是大小姐说的话。只问图片的事，不要每张图都去问；一小时最多 5 次。"
OJOU_DESCRIPTION_NEW = "只能在现在这个频道问：会在这里 @ 她、等她在这里回答（一分钟内），再把她针对这次发问说的话交回给你；不能到别的频道或「大小姐的小天地」去问，channel_id 不用填。大家都看到她的回答了，有反应就好，不用转述。工具失败时，那是工具的错误讯息，不是大小姐说的话。只问图片的事，不要每张图都去问；一次只能问一个（上一个还在等就先别问），一小时最多 5 次、同一个人请你问的最多 2 次。"
DISCORD = [
    ("import { readInside, workspaceRoots } from './gif-tools.mjs';\n",
     "import { readInside, workspaceRoots } from './gif-tools.mjs';\nimport { listableChannels, staleVisibility } from './privacy-gate.mjs';\n"),
    # 第 2 轮审查：额度改成发问前同步预留（reserveOjousama），旧的计数拿掉。
    ("const ojousamaAsks = [];\n", ""),
    # 第 8 条：群聊只列这里的人看得到的频道（第 1 轮审查：照当次 REST 的权限算，连服务器一起问）。
    ("""		description:
			'列出这个 Discord 服务器的频道（id、名称、类型、分类、主题）。',
		parameters: object({}),
		run: async (rest, _args, { guildId }) =>
			(await rest.request('GET', `/guilds/${guildId}/channels`)).map(""",
     """		description:
			'列出这个 Discord 服务器的频道（id、名称、类型、分类、主题）。在群里只列这里的人都看得到的频道（公开的与现在这个）。',
		parameters: object({}),
		run: async (rest, _args, { guildId, listable }) =>
			(
				await listable(
					await rest.request('GET', `/guilds/${guildId}/channels`),
					() => rest.request('GET', `/guilds/${guildId}`),
				)
			).map("""),
    # 第 7 条（第 2 轮审查，主人 2026-11-29）：只能在现在这个频道问、在这里收回答；说明也照这样写。
    (OJOU_DESCRIPTION_OLD, OJOU_DESCRIPTION_NEW),
    ("""			{ image, question, channel_id },
			{ attachment, imageForOjousama },
		) => {""",
     """			{ image, question, channel_id },
			{ attachment, imageForOjousama, here, asker },
		) => {"""),
    ("""			const now = Date.now();
			while (ojousamaAsks.length && now - ojousamaAsks[0] > 3_600_000)
				ojousamaAsks.shift();
			if (ojousamaAsks.length >= OJOUSAMA.perHour)
				throw notAsked(
					'这一小时已经问过她 5 次了，晚点再去，先跟大家说你也不确定。',
				);
			const channelId = channel_id ?? OJOUSAMA.channel;
			let prepared, sent;
			try {
				prepared = await imageForOjousama(image);
				sent = await postMessage(
					rest,
					channelId,
""",
     """			// #86 第 7 条（第 2 轮审查，主人 2026-11-29 的决定）：只能在现在这个频道问、在这个频道收回答，
			// 不跨频道传话、不开讨论串。没有「现在这个频道」（心跳等）就不问。
			const channelId = String(channel_id ?? here ?? '');
			if (!here || channelId !== String(here))
				throw notAsked(
					'只能在現在這個頻道問她（在哪裡問就在哪裡等她回答，不能到別的頻道或「大小姐的小天地」問）。',
				);
			// 第 2 轮审查：额度在发问前同步预留（每小时全部、同一个人），同时只能有一个发问在等。
			const slot = reserveOjousama(asker);
			if (slot.refused) throw notAsked(slot.refused);
			let prepared, sent;
			try {
				prepared = await imageForOjousama(image);
				sent = await postMessage(
					rest,
					channelId,
"""),
    ("""			} catch (error) {
				throw notAsked(String(error?.message ?? error));
			}
			ojousamaAsks.push(now);
			const answer = await waitForOjousama(rest, channelId, sent.id);""",
     """			} catch (error) {
				// 讯息没发出去：预留的额度还回去。
				slot.cancel();
				throw notAsked(String(error?.message ?? error));
			}
			let answer;
			try {
				answer = await waitForOjousama(rest, channelId, sent.id);
			} finally {
				slot.finish();
			}"""),
    ("""						note: '讯息有发出去，但大小姐一分多钟内没有回答（可能在忙或额度用完了）。她什么都没说，不要替她编答案。',""",
     """						note: '讯息有发出去，但大小姐还没回（一分多钟内没有针对这次发问的回答，可能在忙或额度用完了）。她什么都没说，不要替她编答案。',"""),
    # wrapper：给 run 的东西多三样；在这个频道发过讯息就告诉她这则就是回覆（第 4 条）。
    ("""					// 读到的讯息过统一的隐私关卡（runtime.discordReadable）；runtime 没有这一关就什么都不给。
					screen: async (channelId, messages) =>""",
     """					// #86 第 7 条：现在这个频道（问大小姐只能在这里问、在这里收回答）与请她问的人（额度照人算）。
					here: source?.channelId,
					asker: source?.authorId,
					// #86 第 8 条：群聊（含心跳）只列这里的人都看得到的频道；主人私讯与本机私人会话列全部。
					// 第 1 轮审查：公开与否照当次 REST 拿到的服务器与权限覆写算，不用可见性快取放行；
					// 当次跟快取对不上（权限刚改、闸道事件还没到）就作废那个服务器的快取。
					listable: async (rows, fetchGuild) => {
						const full = source
							? !source.guildId
							: !runtime.isGroup?.(exec.agent);
						if (full) return Array.isArray(rows) ? rows : [];
						let guild;
						try {
							guild = await fetchGuild();
						} catch {
							guild = undefined;
						}
						if (String(guild?.id ?? '') !== String(guildId)) guild = undefined;
						try {
							if (
								guild &&
								staleVisibility(rows, {
									guild,
									isPublic: (id) => runtime.visibility?.isPublic?.(id) === true,
								})
							)
								runtime.visibility?.invalidate?.(guildId);
						} catch {
							/* 作废失败不影响这次列的结果（这次照当次 REST 算）。 */
						}
						return listableChannels(rows, {
							guild,
							guildId,
							current: source?.channelId,
						});
					},
					// 读到的讯息过统一的隐私关卡（runtime.discordReadable）；runtime 没有这一关就什么都不给。
					screen: async (channelId, messages) =>"""),
    ("""				const message = JSON.stringify(data).slice(0, 6000);
				log(true, message);""",
     """				// #86 第 4 条：发到现在这个频道的，就是她这一轮的回覆（桥接会略过跟这则重复的最后那段文字）。
				if (
					definition.name === 'discord_send_message' &&
					source?.channelId &&
					args.channel_id === source.channelId &&
					data?.id
				)
					data.note =
						'這則已經發到現在這個頻道了，就是你這輪的回覆：沒有新的話就不用再回文字（跟這則重複的不會再送一次）。';
				const message = JSON.stringify(data).slice(0, 6000);
				log(true, message);"""),
]

# ---- dsh-social-presets/cordis.patch.yml（她的人设）：问大小姐只能在现在这个频道（第 7 条，第 2 轮审查） ----
PERSONA_OLD = "她回答後：如果是在別的頻道問的（像大小姐的小天地），回原本的頻道更正，可以老實說是去問了大小姐；如果就在原本的頻道問，大家都看到她的回答了，不用轉述，自然地反應一句就好"
PERSONA_NEW = "只能在現在這個頻道問（不能到別的頻道或大小姐的小天地問），她會在這裡回答；大家都看到她的回答了，不用轉述，自然地反應一句就好"
PRESETS_PAIRS = [(PERSONA_OLD, PERSONA_NEW)]

# ---- gateway-scopes.mjs ----
GATEWAY = [
    ("import { bookRequest } from './authority-client.mjs';\n",
     "import { bookRequest } from './authority-client.mjs';\n"
     "import { coalescedRequest } from 'dsh-social-runtime/bridge';\n"),
    ("""			const [dest, source, actor]=await Promise.all([
				this.destination(target,signal),
				this.request('/channels/'+row.channel+'/messages/'+row.event,signal).catch(error=>{""",
     """			// #86 第 3 条：同一次核对里同样的 GET 只问一次（频道、身分组各少一次）；被限流而且等得及就等一下再问。
			// destination／principal 多收一个 request（桥接用它查；没给就照旧自己查）。
			const request=coalescedRequest((path,inner)=>this.request(path,inner),{signal,budgetMs:5_000});
			const [dest, source, actor]=await Promise.all([
				this.destination(target,signal,request),
				request('/channels/'+row.channel+'/messages/'+row.event).catch(error=>{"""),
    ("""				row.guild ? this.principal(target,row.actor,signal) : true,
			]);""",
     """				row.guild ? this.principal(target,row.actor,signal,request) : true,
			]);"""),
    # 期限：核对平常 0.75 秒，偶尔一个查询就 1 秒多；3 秒太紧（2026-11-28／29 有 3 次刚好 3 秒没过）。
    ("const signal=AbortSignal.timeout(4_000);", "const signal=AbortSignal.timeout(5_000);"),
    ("!await this.current(lease.row,AbortSignal.timeout(3_000)) ||", "!await this.current(lease.row,AbortSignal.timeout(5_000)) ||"),
    ("if (!lease || lease.row.event!==event || !await this.current(lease.row,AbortSignal.timeout(3_000))) return false;",
     "if (!lease || lease.row.event!==event || !await this.current(lease.row,AbortSignal.timeout(5_000))) return false;"),
]

# ---- index.js（桥接） ----
INDEX = [
    # 第 3 条：闸道核对用 GatewayScopes 给的共用 request（同样的 GET 只问一次）。
    ("""  destination:heartbeatTransport.destination,
  principal:(target,actor,signal)=>discordDestination(target,actor,path=>rest.request("GET",path,undefined,undefined,signal)),""",
     """  destination:(target,signal,request)=>request ? discordDestination(target,botUserId,request) : heartbeatTransport.destination(target,signal),
  principal:(target,actor,signal,request)=>discordDestination(target,actor,request ?? (path=>rest.request("GET",path,undefined,undefined,signal))),"""),
    ('import { createSocialStudio, stopSocialStudio, noteSocialStudioDeleted, socialCanDeliver, TURN_REVOKED_NOTICE } from "dsh-social-runtime/bridge";',
     'import { createSocialStudio, stopSocialStudio, noteSocialStudioDeleted, socialCanDeliver, TURN_REVOKED_NOTICE, socialReadInside, socialRepeatsToolText } from "dsh-social-runtime/bridge";'),
    # 第 4 条（第 1 轮审查）：记帐记下工具实际送出的字（Discord 回的 content）。
    ("registerDiscordRest(trackSocialSends(rest, (channelId, messageId) => participation.recordToolMessage(channelId, messageId)));",
     "registerDiscordRest(trackSocialSends(rest, (channelId, messageId, sentId, content) => participation.recordToolMessage(channelId, messageId, sentId, content)));"),
    ("""		for (const path of paths.slice(0, 10)) try {
			const resolved = await realpath(path);
			if (!roots.some((root) => isPathUnder(resolved, root))) {
				problems.push(`⚠️ 未发送 ${path}:不在允许目录内(会话工作目录${this.config.uploadRoots.length > 0 ? " + uploadRoots" : ""})。`);
				continue;
			}
			const info = await stat(resolved);
			if (!info.isFile()) {
				problems.push(`⚠️ 未发送 ${path}:不是普通文件。`);
				continue;
			}
			if (info.size > this.config.maxUploadBytes) {
				problems.push(`⚠️ 未发送 ${path}:${String(Math.ceil(info.size / 1e6))}MB 超过上限 ${String(Math.floor(this.config.maxUploadBytes / 1e6))}MB。`);
				continue;
			}
			files.push({
				filename: basename(resolved),
				data: new Uint8Array(await readFile(resolved))
			});
		} catch (error) {""",
     """		for (const path of paths.slice(0, 10)) try {
			// #86 第 9 条：只开一次，核对开到的那个档在允许的目录里、是一般档案、不超过上限，再照开好的档读
			// （以前 realpath、stat、readFile 各照路径开一次，中间档名被换成捷径就会读到别的档）。
			const got = socialReadInside(path, roots, this.config.maxUploadBytes,
				`不在允许目录内(会话工作目录${this.config.uploadRoots.length > 0 ? " + uploadRoots" : ""})：`);
			files.push({
				filename: basename(got.real),
				data: new Uint8Array(got.data)
			});
		} catch (error) {"""),
    ("const prepared = message.guild_id === void 0 ? { text: redactSecrets(text), files: [] } : await prepareGroupReply(target.text);\n",
     "const prepared = message.guild_id === void 0 ? { text: redactSecrets(text), files: [] } : await prepareGroupReply(target.text);\n"
     "// #86 第 4 条：工具（discord_send_message 等）已经在这个频道回过这则：最后那段跟工具送过的字一样才略过（不然会多一句重复的确认）。\n"
     "// 第 1 轮审查：有新内容（她真正的结论）、或带着图，照送——以前只要工具送过就略过，工具只贴了附件或去问大小姐时结论就被吞掉。\n"
     "if (message.guild_id !== void 0 && !prepared.files.length) { const toolSent = participation.toolTexts?.(message.channel_id, message.id); if (toolSent?.length && socialRepeatsToolText(prepared.text, toolSent)) { participation.droppedText?.(message.channel_id, message.id); continue; } }\n"),
]

# ---- natural-participation.mjs ----
PARTICIPATION = [
    ("""	recordToolMessage(channelId, messageId) {
		const call = this.calls.get(String(messageId));
		if (call && call.channelId === String(channelId)) call.tool++;
	}
""",
     """	// content 是 Discord 回的实际内容：桥接拿这一轮最后那段文字跟它比，真的重复才略过（#86 第 4 条）。
	recordToolMessage(channelId, messageId, _sentId, content) {
		const call = this.calls.get(String(messageId));
		if (!call || call.channelId !== String(channelId)) return;
		call.tool++;
		(call.toolTexts ??= []).push(typeof content === 'string' ? content : '');
	}
"""),
    ("""	// turn-guard 的事件（开始、结束）目前不需要做什么；保留接点给之后用。
	turnEvent() {}""",
     """	// #86 第 4 条：工具在这个频道替这则呼叫送过的字（没送过就是 undefined）。
	// 第 1 轮审查：以前只要工具送过就略过她最后那段文字，工具只贴了附件或去问大小姐时，真正的结论就被吞掉；
	// 现在桥接拿最后那段跟这些字比（turn-guard 的 repeatsToolText），真的重复才略过。
	toolTexts(channelId, messageId) {
		const call = this.calls.get(String(messageId));
		if (!call || call.channelId !== String(channelId) || !call.tool)
			return undefined;
		return [...(call.toolTexts ?? [])];
	}

	// 桥接略过了这一轮最后的文字（跟工具送过的重复）：只记一行，不写内文。
	droppedText(channelId, messageId) {
		const call = this.calls.get(String(messageId));
		if (!call || call.channelId !== String(channelId)) return;
		call.dropped = (call.dropped ?? 0) + 1;
		this.log(
			`直接呼叫 略过重复的回话 #${call.messageId}（跟工具在这个频道送过的一样）`,
		);
	}

	// turn-guard 的事件（开始、结束）目前不需要做什么；保留接点给之后用。
	turnEvent() {}"""),
]

CHANGED = sorted([
    *[f"{SOCIAL}/{name}" for name in REPLACED],
    f"{SOCIAL}/krita-tools.mjs",
    f"{SOCIAL}/bridge.mjs",
    f"{SOCIAL}/discord-tools.mjs",
    f"{PLUGIN}/gateway-scopes.mjs",
    f"{PLUGIN}/index.js",
    f"{PLUGIN}/natural-participation.mjs",
    PRESETS,
])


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


def patch_discord_tools(text):
    if text.count(OJOU_OLD_START) != 1:
        raise Mismatch("discord-tools.mjs：找不到 waitForOjousama")
    a = text.index(OJOU_OLD_START)
    b = text.find(OJOU_OLD_END, a)
    if b < 0 or b - a > 1500:
        raise Mismatch("discord-tools.mjs：waitForOjousama 的结尾对不上")
    text = text[:a] + OJOU_NEW + text[b + len(OJOU_OLD_END):]
    return apply_pairs(text, DISCORD, "discord-tools.mjs")


def patch_krita(text):
    if "export function kritaLatest" in text:
        raise Mismatch("krita-tools.mjs：已经有 kritaLatest")
    text = apply_pairs(text, KRITA, "krita-tools.mjs")
    return text.rstrip("\n") + "\n" + KRITA_TAIL


def patch_bridge(text):
    if "socialReadInside" in text or "coalescedRequest" in text:
        raise Mismatch("bridge.mjs：已经转出过")
    return apply_pairs(text, BRIDGE, "bridge.mjs").rstrip("\n") + "\n" + BRIDGE_TAIL


def plan(old, repo):
    """算好每个要写的档（相对 release 根目录 → 内容）。对不上就丢 Mismatch，什么都不写。"""
    old, repo = Path(old), Path(repo)
    social, plugin = old / SOCIAL, old / PLUGIN
    texts = {}
    for name, expected in REPLACED.items():
        if sha((social / name).read_bytes()) != expected:
            raise Mismatch(f"{name}：现行 release 的这个档跟审过的基准不一样")
        texts[f"{SOCIAL}/{name}"] = (repo / "deploy/social" / name).read_text(encoding="utf-8")
    read = lambda path: path.read_text(encoding="utf-8")
    texts[f"{SOCIAL}/krita-tools.mjs"] = patch_krita(read(social / "krita-tools.mjs"))
    texts[f"{SOCIAL}/bridge.mjs"] = patch_bridge(read(social / "bridge.mjs"))
    texts[f"{SOCIAL}/discord-tools.mjs"] = patch_discord_tools(read(social / "discord-tools.mjs"))
    texts[f"{PLUGIN}/gateway-scopes.mjs"] = apply_pairs(read(plugin / "gateway-scopes.mjs"), GATEWAY, "gateway-scopes.mjs")
    texts[f"{PLUGIN}/index.js"] = apply_pairs(read(plugin / "index.js"), INDEX, "index.js")
    texts[f"{PLUGIN}/natural-participation.mjs"] = apply_pairs(
        read(plugin / "natural-participation.mjs"), PARTICIPATION, "natural-participation.mjs")
    texts[PRESETS] = apply_pairs(read(old / PRESETS), PRESETS_PAIRS, "cordis.patch.yml")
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


def release(name, repo):
    sys.path.insert(0, str(ROOT / "tools"))
    import freeze
    if not freeze.re.fullmatch(r"[a-z0-9-]{3,72}", name):
        raise Mismatch("名字不合 freeze.py 的规矩（小写、数字、-，3～72 字）")
    current = os.readlink(ROOT / "current")
    old = ROOT / current
    new = ROOT / "releases" / name
    if new.exists():
        raise Mismatch("新 release 已经存在")
    old_manifest = json.loads((old / "MANIFEST.json").read_bytes())
    if freeze.file_manifest(old) != old_manifest:
        raise Mismatch("现行 release 跟它的 MANIFEST 对不上")
    tmp = Path(tempfile.mkdtemp(prefix=".stage-", dir=ROOT / "releases"))
    tmp.rmdir()
    try:
        stage(old, tmp, repo)
        (tmp / "MANIFEST.json").unlink()
        manifest = freeze.file_manifest(tmp)
        changed = sorted(k for k in set(manifest) | set(old_manifest) if manifest.get(k) != old_manifest.get(k))
        if changed != CHANGED:
            raise Mismatch(f"跟预期的差异不一样：{changed}")
        (tmp / "MANIFEST.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
        freeze.lock_tree(tmp)
        tmp.rename(new)
        freeze.fsync_dir(ROOT / "releases")
    except BaseException:
        if tmp.exists():
            for p in [*tmp.rglob("*"), tmp]:
                if not p.is_symlink() and p.is_dir():
                    os.chmod(p, 0o755)
            shutil.rmtree(tmp)
        raise
    if freeze.file_manifest(new) != json.loads((new / "MANIFEST.json").read_bytes()):
        raise Mismatch("新 release 写完以后跟 MANIFEST 对不上")
    if freeze.file_manifest(old) != old_manifest:
        raise Mismatch("现行 release 被动到了")
    print("新 release 做好了：", name, "（从", current, "）")
    for c in changed:
        print("  ", c, manifest[c]["sha256"][:16])
    print("MANIFEST sha256", freeze.digest(new / "MANIFEST.json"))


def main(argv):
    args = list(argv)
    try:
        if args[:1] == ["stage"] and len(args) == 4:
            for rel in stage(args[1], args[2], args[3]):
                print("改了", rel)
        elif args[:1] == ["release"] and len(args) == 3:
            release(args[1], args[2])
        else:
            print(__doc__)
            return 2
    except Mismatch as error:
        print("停下（没有写任何档）：", error)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
