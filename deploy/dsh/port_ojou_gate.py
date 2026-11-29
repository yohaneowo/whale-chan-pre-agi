"""#86 第 3 轮审查：从现行 release（…-lock1129b-l779，即 779af54 的 port_leftovers.py）做出新 release（VM 上用 root 跑）。

主人 2026-11-29 的决定：所有发讯息的共同出口加一道关卡，除了专用的「问大小姐」工具以外，一律不准叫大小姐。
跟前几次一样，release 有仓库里没有的补丁，所以不能用仓库重建：
1. 仓库里跟现行 release 一字不差的模组（sha256 核对 779af54 的版本），整个换成这一版：
   - turn-guard.mjs（第 6 轮：私讯收件人与频道 ID 要是合法的 Snowflake、查回来的频道 ID 要对得上，否则不送；
     重复判断只统一空白与全形半形英数字；不再记开讨论串的回应）：送讯关卡 guardOjousamaRest（@ 她、她的身分组、回覆她、「/」开头、私讯她都挡；工具送的整则
     不送并告诉她用专用工具，桥接自己的回话改写成叫不到她的样子）、withOjousamaAsk（专用工具的一次许可）、
     withoutOjousama（读回来的不收她的话）；trackSocialSends 一律先过关卡；repeatsToolText 保留句中标点与提及。
   - studio.mjs：每件作品各记最后看到的那版，重看旧稿不会挤掉同一轮可以交的新稿。
2. 只在 release 才有的档，只换这次需要的接点（每个接点都要刚好出现一次）：
   - dsh-plugin-discord/lib/index.js：DiscordRest 一建好就包上关卡（桥接、工具、画室、心跳都从这里送）。
   - dsh-social-runtime/discord-tools.mjs：问大小姐只收精确回覆或带着这次编号的回答；发问带 nonce，
     没确认时同一个 nonce 再送一次、还是没确认就保留额度；发问只在关卡许可里送；读讯息不收她的话；
     发讯息的说明写明不能用来叫她。
     第 4 轮审查（Sol 复验）：编号精确比对（前后再接英文字母或数字的是别的编号）；一般频道开讨论串先验第一句
     （关卡的 ojousamaPreflight），过了才开，不留下空的讨论串。大小姐那边打开引用回覆（reply_with_quote）以后，
     她的回答会挂回覆指着这次发问（精确回覆），编号是备援。
     第 5 轮（Sol 复验）：编号只拿掉这次的那一个（别的编号不动、括号两边都在才拿掉、全形也认）；转寄不算引用；
     同一批有精确回覆就只收精确回覆。
     第 6 轮（主人的决定）：不自动删讨论串（第一句先验、验过才开）；编号只拿掉我们加的那个编号本身
     （「編號」两个字等其他文字不动）；等她回答时不收系统讯息（钉选通知、成员加入），连续两轮是同一组讯息才算说完。
   - dsh-social-runtime/chat-tools.mjs：翻聊天纪录不收她的话。
任何一个接点对不上就整个停下，一个档都不写。

用法：
  python3 port_ojou_gate.py stage <旧 release 目录> <新目录> <仓库根目录>
      只做一份复本（沙盒与重现脚本用，不写 MANIFEST）。
  python3 port_ojou_gate.py release <新 release 名字> <仓库根目录>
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

# 整个换掉的档：现行 release 的要跟 779af54 的 deploy/social 一字不差。
REPLACED = {
    "turn-guard.mjs": "503ea893b7f28d0f023925f5eeae6dfb8f01c986bc1d07803e223e4f201163f5",
    "studio.mjs": "946a96e89376ba3fd97880c0cd92c4a3d53a30e7b3558a39144e12b53f3fd1fe",
}

# ---- discord-tools.mjs ----
# 区段：从 start 到 end（含）整段换掉；start 刚好出现一次，end 在 start 后面 limit 字以内。
# 第 5 轮（Sol 复验）：编号只拿掉这次的那一个、转寄不算引用、有精确回覆就不并进只带编号的话。
OJOU_MATCH = r"""// 第 4 轮审查：以前拿掉空白以后用「包含」比，「#QABCDE7」（别的编号）也算这次的。现在要精确对上：
// 编号前后不能再接英文字母或数字；字与字之间可以有空白，全形半形、大小写一样。
const codePattern = (code) =>
	new RegExp(
		`(?<![A-Z0-9])#\\s*Q\\s*${code.slice(2).split('').join('\\s*')}(?![A-Z0-9])`,
		'u',
	);
const carriesCode = (content, code) =>
	/^#Q[A-Z0-9]{5}$/u.test(String(code ?? '')) &&
	codePattern(code).test(
		String(content ?? '')
			.normalize('NFKC')
			.toUpperCase(),
	);
// 第 5 轮（Sol 复验）：交回去的话只拿掉这次的那一个编号（前后接英文字母或数字的是别的编号，不动；全形也认）。
// 第 6 轮（主人的决定）：只拿掉我们发问时加的那个编号本身（「#Q」＋5 个字，一个字都不能差，每个字可以是全形），
// 前面的「編號」两个字、冒号、括号与其他文字都不动（以前会连「編號：」、包着编号的括号一起拿掉）；
// 括号里只有编号的（「（#QABCDE）」），连括号一起拿掉；原本就有的空括号不动。
const WIDE_OFFSET = 0xfee0;
const wideOf = (char) => String.fromCodePoint(char.codePointAt(0) + WIDE_OFFSET);
const ALNUM = 'A-Za-z0-9Ａ-Ｚａ-ｚ０-９';
const PAIRS = [
	['\\(', '\\)'],
	['（', '）'],
	['\\[', '\\]'],
	['【', '】'],
	['「', '」'],
];
const codeSource = (code) =>
	`(?<![${ALNUM}])` +
	code
		.split('')
		.map((char) => `[${char}${wideOf(char)}]`)
		.join('') +
	`(?![${ALNUM}])`;
export function withoutCode(content, code) {
	const text = String(content ?? '');
	if (!/^#Q[A-Z0-9]{5}$/u.test(String(code ?? ''))) return text;
	const exact = codeSource(code);
	const wrapped = PAIRS.map(
		([open, close]) => `${open}\\s*${exact}\\s*${close}`,
	).join('|');
	return text
		.replace(new RegExp(`\\s*(?:${wrapped})`, 'gu'), '')
		.replace(new RegExp(`\\s*${exact}`, 'gu'), '')
		.trim();
}
// 第 5 轮（Sol 复验）：只有「回覆」（message_reference 没给 type 或 type 0）才算引用；转寄（type 1）不算，
// 当成没引用（转寄本身的内容是空的）。同一批里有精确回覆这次发问的，就只收精确回覆，不再并进只带编号的话
// （精确回覆为主，编号是备援）。
// 第 6 轮：只看一般讯息（type 0）与回覆（type 19）。钉选通知（type 6，还会挂着指向被钉的那则）、成员加入等
// 系统讯息不是她的回答，不收，也不会让等待提早结束。
const SPOKEN = new Set([0, 19]);
const repliesTo = (message) => {
	const ref = message.message_reference;
	return ref?.message_id && (ref.type ?? 0) === 0 ? ref : undefined;
};
export function ojousamaReplies(messages, askId, { channelId, code } = {}) {
	const where = String(channelId ?? '');
	if (!where) return [];
	const hers = (messages ?? [])
		.filter(
			(message) =>
				/^\d+$/.test(String(message?.id ?? '')) &&
				BigInt(message.id) > BigInt(askId) &&
				String(message.channel_id ?? '') === where &&
				SPOKEN.has(message.type ?? 0) &&
				message.author?.id === OJOUSAMA.id,
		)
		.sort(oldestFirst);
	const precise = hers.filter((message) => {
		const ref = repliesTo(message);
		return (
			ref &&
			String(ref.message_id) === String(askId) &&
			String(ref.channel_id ?? where) === where
		);
	});
	if (precise.length) return precise;
	return hers.filter(
		(message) => !repliesTo(message) && carriesCode(message.content, code),
	);
}
"""
OJOU_WAIT_START = "// 发问之后等她回：找发问之后她发的讯息，她可能分几则说，等到没有新的再合起来。\n// #86 第 7 条"
OJOU_WAIT_END = "\treturn replies.map((message) => message.content).filter(Boolean);\n}\n"
OJOU_WAIT_NEW = """// 发问之后等她回：找发问之后她发的讯息，她可能分几则说，等到没有新的再合起来。
// #86 第 7 条：问大小姐是隐私关卡的例外（她的回答不经过关卡），所以只转交「明确绑在这次发问上」的话。
// 第 2 轮审查（主人 2026-11-29 的决定）：只能在现在这个频道问、在这个频道收回答，不跨频道传话、不开讨论串
// （来源＝去向，她说什么这里的人本来就看得到）。
// 第 3 轮审查：以前「发问之后紧接着、中间没人插话」的话也收，上一次发问逾时以后她才回的旧答案（没挂回覆）
// 就被算成这次的。她回答不挂回覆（她那边 AstrBot 的 reply_with_quote 关着；2026-11-29 唯读查过两个频道 9 则都没有），
// 所以每次发问带一个这次专用的编号（ojousamaCode），请她回答时带上。绑在这次发问上的只有：
//   - 她挂回覆指着这次发问的（精确回覆）；
//   - 她说的、带着这次编号的（可信的请求识别：编号只出现在这次发问里，旧答案带的是旧编号或没有编号）。
// 读回来的讯息要是这个频道的（channel_id 对得上）、作者是她才算；没给频道就什么都不收。交回去的话拿掉编号。
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function ojousamaCode(pick = (n) => randomInt(n)) {
\treturn (
\t\t'#Q' +
\t\tArray.from({ length: 5 }, () => CODE_CHARS[pick(CODE_CHARS.length)]).join('')
\t);
}
""" + OJOU_MATCH + """
// 第 3 轮审查：发问带 nonce（enforce_nonce），Discord 已经收到的同一则不会再多一则。
export const ojousamaNonce = () =>
\t'ojou' + Date.now().toString(36) + randomInt(36 ** 4).toString(36);
// Discord 明确拒绝了（4xx，含被限流到放弃）：讯息一定没建立。其他（逾时、断线、5xx）：不确定有没有送到。
export const ojousamaRejected = (error) =>
\t/\\bfailed: 4\\d\\d\\b/u.test(String(error?.message ?? error));

// 额度（第 2 轮审查）：以前发问发出去以后才记额度，同时叫好几次都会过（一直叫她去问就洗版）。
// 现在发问前同步预留：每小时全部最多 OJOUSAMA.perHour 次、同一个人请的最多 OJOUSAMA_PER_PERSON 次，
// 而且同时只能有一个发问在等她回答。讯息确定没发出去（cancel）才把预留的还回去；等完了（finish）放开「在等」。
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

// 第 6 轮：以前只比「这一轮收到几则」，先收到一则只带编号的、下一轮换成一则精确回覆（换组），则数一样就当成
// 说完了提早结束。现在要连续两轮收到的是同一组讯息（同样的 id）才算说完。
async function waitForOjousama(rest, channelId, afterId, code) {
\tconst deadline = Date.now() + OJOUSAMA.waitMs;
\tlet seen = '';
\tlet replies = [];
\twhile (Date.now() < deadline) {
\t\tawait sleep(3000);
\t\tconst messages = await rest.request(
\t\t\t'GET',
\t\t\t`/channels/${channelId}/messages?after=${afterId}&limit=20`,
\t\t);
\t\treplies = ojousamaReplies(messages, afterId, { channelId, code });
\t\tconst ids = replies.map((message) => message.id).join(',');
\t\tif (ids && ids === seen) break;
\t\tseen = ids;
\t}
\treturn replies
\t\t.map((message) => withoutCode(message.content, code))
\t\t.filter(Boolean);
}
"""

OJOU_SEND_START = "\t\t\t// 第 2 轮审查：额度在发问前同步预留（每小时全部、同一个人），同时只能有一个发问在等。\n"
OJOU_SEND_END = "\t\t\t\tslot.finish();\n\t\t\t}\n"
OJOU_SEND_NEW = """\t\t\t// 第 2 轮审查：额度在发问前同步预留（每小时全部、同一个人），同时只能有一个发问在等。
\t\t\tconst slot = reserveOjousama(asker);
\t\t\tif (slot.refused) throw notAsked(slot.refused);
\t\t\tlet prepared, files;
\t\t\ttry {
\t\t\t\tprepared = await imageForOjousama(image);
\t\t\t\tfiles = [attachment(prepared.path)];
\t\t\t} catch (error) {
\t\t\t\t// 图还没准备好，讯息根本没送：预留的额度还回去。
\t\t\t\tslot.cancel();
\t\t\t\tthrow notAsked(String(error?.message ?? error));
\t\t\t}
\t\t\t// 第 3 轮审查：这次发问专用的编号（她带着编号回的才算这次的回答）与去重用的 nonce。
\t\t\tconst code = ojousamaCode();
\t\t\tconst content = `<@${OJOUSAMA.id}> ${question.trim()}${prepared.animated ? '（動圖，拆成 6 格，左到右、上到下是時間順序）' : ''}（回答時請帶上編號 ${code}）`;
\t\t\tconst payload = {
\t\t\t\tcontent,
\t\t\t\tallowed_mentions: { users: [OJOUSAMA.id] },
\t\t\t\tnonce: ojousamaNonce(),
\t\t\t\tenforce_nonce: true,
\t\t\t};
\t\t\t// 送讯关卡（turn-guard 的 guardOjousamaRest）只放行这一则：这个频道、一字不差。
\t\t\tconst send = () =>
\t\t\t\twithOjousamaAsk({ channelId, content }, () =>
\t\t\t\t\tpostMessage(rest, channelId, payload, files),
\t\t\t\t);
\t\t\tlet sent;
\t\t\ttry {
\t\t\t\tsent = await send();
\t\t\t} catch (error) {
\t\t\t\tif (ojousamaRejected(error)) {
\t\t\t\t\t// Discord 明确拒绝：讯息没建立，预留的额度还回去。
\t\t\t\t\tslot.cancel();
\t\t\t\t\tthrow notAsked(String(error?.message ?? error));
\t\t\t\t}
\t\t\t\t// 第 3 轮审查：没收到 Discord 的确认（逾时、断线、5xx），Discord 可能已经收到了。用同一个 nonce 再送一次
\t\t\t\t// （已经收到的话 Discord 回原本那则，不会多一则）；还是没确认就保留额度（不还回去），免得一直重问洗版。
\t\t\t\ttry {
\t\t\t\t\tsent = await send();
\t\t\t\t} catch (again) {
\t\t\t\t\tslot.finish();
\t\t\t\t\tthrow new Error(
\t\t\t\t\t\t`不確定有沒有問到大小姐：Discord 沒有確認這則發問（${String(again?.message ?? again).slice(0, 200)}）。這次的額度照算，不要馬上再問；她如果有回，大家在頻道裡都看得到，不要替她編答案。`,
\t\t\t\t\t);
\t\t\t\t}
\t\t\t}
\t\t\tlet answer;
\t\t\ttry {
\t\t\t\tanswer = await waitForOjousama(rest, channelId, sent.id, code);
\t\t\t} finally {
\t\t\t\tslot.finish();
\t\t\t}
"""
DISCORD_REGIONS = [
    (OJOU_WAIT_START, OJOU_WAIT_END, OJOU_WAIT_NEW, 6000),
    (OJOU_SEND_START, OJOU_SEND_END, OJOU_SEND_NEW, 2500),
]
THREAD_OLD = """			const thread = await rest.request(
				'POST',
				`/channels/${channel_id}/threads`,
				{
					name,
					type: 11,
				},
			);
			if (body)
				await postMessage(rest, thread.id, {
					content: body,
					allowed_mentions: { parse: ['users'] },
				});"""
THREAD_NEW = """			// 第 4 轮审查：第一句先过「不准叫大小姐」的关卡（只检查、不送），过了才开讨论串，免得第一句被挡时
			// 留下一个空的讨论串。讨论串名称在开讨论串那一下检查（被挡就什么都没建）。
			const first = body
				? { content: body, allowed_mentions: { parse: ['users'] } }
				: undefined;
			if (first && typeof rest.ojousamaPreflight === 'function')
				await rest.ojousamaPreflight(
					'POST',
					`/channels/${channel_id}/messages`,
					first,
				);
			const thread = await rest.request(
				'POST',
				`/channels/${channel_id}/threads`,
				{
					name,
					type: 11,
				},
			);
			// 第 6 轮（主人的决定）：不自动删讨论串（宁可留下一个空的讨论串，也不冒险删掉别人的话）。
			// 第一句没送出去就照实说讨论串已经开了。
			if (first)
				try {
					await postMessage(rest, thread.id, first);
				} catch (error) {
					throw new Error(
						`${String(error?.message ?? error)}（討論串 ${thread.id} 已經開了，第一句沒送出去）`,
					);
				}"""
DISCORD = [
    ("import { listableChannels, staleVisibility } from './privacy-gate.mjs';\n",
     "import { listableChannels, staleVisibility } from './privacy-gate.mjs';\n"
     "// 第 3 轮审查：送讯关卡（一律不准叫大小姐，专用工具除外）与读回来的不收她的话。\n"
     "import { randomInt } from 'node:crypto';\n"
     "import { OJOUSAMA_ID, withOjousamaAsk, withoutOjousama } from './turn-guard.mjs';\n"),
    ("\tid: '1565256739425751070',\n", "\tid: OJOUSAMA_ID,\n"),
    # 读讯息：大小姐说的话不给（她的回答只能透过 discord_ask_ojousama 拿到）。
    ("""			const messages = await rest.request(
				'GET',
				`/channels/${channel_id}/messages?limit=${limit}`,
			);
			const readable = await screen(channel_id, messages);""",
     """			// 第 3 轮审查：大小姐说的话不给（她的回答只能透过 discord_ask_ojousama 拿到）。
			const messages = withoutOjousama(
				await rest.request(
					'GET',
					`/channels/${channel_id}/messages?limit=${limit}`,
				),
			);
			const readable = await screen(channel_id, messages);"""),
    ("""							? runtime.discordReadable(exec.agent, channelId, messages)""",
     """							? runtime.discordReadable(
									exec.agent,
									channelId,
									withoutOjousama(messages),
								)"""),
    ("普通聊天直接回话。'",
     "普通聊天直接回话。不能用来叫 Claude大小姐（@ 她、回覆她的讯息、用「/」开头都会被挡下），要问她用 discord_ask_ojousama。'"),
    (THREAD_OLD, THREAD_NEW),
]

# ---- chat-tools.mjs：翻聊天纪录不收她的话 ----
CHAT = [
    ("import { NO_CLUE_TOOL, TOOL_BUDGET, TOOL_SPENT } from './recall-rules.mjs';\n",
     "import { NO_CLUE_TOOL, TOOL_BUDGET, TOOL_SPENT } from './recall-rules.mjs';\n"
     "import { withoutOjousama } from './turn-guard.mjs';\n"),
    ("\tconst render = async (rows) => {\n\t\tconst places = new Map();\n",
     "\tconst render = async (rows) => {\n"
     "\t\t// 第 3 轮审查：大小姐说的话不给（她的回答只能透过 discord_ask_ojousama 拿到）。\n"
     "\t\trows = withoutOjousama(rows);\n"
     "\t\tconst places = new Map();\n"),
]

# ---- index.js（桥接）：DiscordRest 一建好就包上关卡 ----
INDEX = [
    ('stopSocialTurns, socialTyping, socialReply, socialNoteGone, TURN_DEADLINE_NOTICE } from "dsh-social-runtime/bridge";',
     'stopSocialTurns, socialTyping, socialReply, socialNoteGone, TURN_DEADLINE_NOTICE, guardOjousamaRest } from "dsh-social-runtime/bridge";'),
    ("""			rest = new DiscordRest({
				token,
				...config.restBaseUrl === "" ? {} : { baseUrl: config.restBaseUrl }
			});""",
     """			// 第 3 轮审查（主人 2026-11-29）：所有送讯的共同出口一律不准叫大小姐（专用的 discord_ask_ojousama 除外）。
			rest = guardOjousamaRest(new DiscordRest({
				token,
				...config.restBaseUrl === "" ? {} : { baseUrl: config.restBaseUrl }
			}));"""),
]

CHANGED = sorted([
    *[f"{SOCIAL}/{name}" for name in REPLACED],
    f"{SOCIAL}/discord-tools.mjs",
    f"{SOCIAL}/chat-tools.mjs",
    f"{PLUGIN}/index.js",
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


def apply_regions(text, regions, name):
    for start, end, new, limit in regions:
        if text.count(start) != 1:
            raise Mismatch(f"{name}：区段开头找不到（或不只一个）：{start[:60]!r}")
        a = text.index(start)
        b = text.find(end, a)
        if b < 0 or b - a > limit:
            raise Mismatch(f"{name}：区段结尾对不上：{end[:60]!r}")
        text = text[:a] + new + text[b + len(end):]
    return text


def patch_discord_tools(text):
    if "guardOjousamaRest" in text or "ojousamaCode" in text:
        raise Mismatch("discord-tools.mjs：已经改过")
    return apply_pairs(apply_regions(text, DISCORD_REGIONS, "discord-tools.mjs"), DISCORD, "discord-tools.mjs")


def plan(old, repo):
    """算好每个要写的档（相对 release 根目录 → 内容）。对不上就丢 Mismatch，什么都不写。"""
    old, repo = Path(old), Path(repo)
    social, plugin = old / SOCIAL, old / PLUGIN
    texts = {}
    for name, expected in REPLACED.items():
        if sha((social / name).read_bytes()) != expected:
            raise Mismatch(f"{name}：现行 release 的这个档跟 779af54 的不一样")
        texts[f"{SOCIAL}/{name}"] = (repo / "deploy/social" / name).read_text(encoding="utf-8")
    read = lambda path: path.read_text(encoding="utf-8")
    texts[f"{SOCIAL}/discord-tools.mjs"] = patch_discord_tools(read(social / "discord-tools.mjs"))
    texts[f"{SOCIAL}/chat-tools.mjs"] = apply_pairs(read(social / "chat-tools.mjs"), CHAT, "chat-tools.mjs")
    texts[f"{PLUGIN}/index.js"] = apply_pairs(read(plugin / "index.js"), INDEX, "index.js")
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
