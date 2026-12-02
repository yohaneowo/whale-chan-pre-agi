// #1 心跳改回对话里开口：挑素材的规则、心跳一拍的流程（让位、不用工具、说的话记下来）、聊天回放、用量分类。
// 桥接（dsh-plugin-discord/lib/index.js）那几个接点要正式版副本，在 deploy/dsh/heartbeat-repro.mjs。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CALL_NAMES, FISH_CALL, HeartbeatChat } from './heartbeat-chat.mjs';
import {
	HeartbeatSessions,
	buildHeartbeatPrompt,
	heartbeatSpoken,
} from './heartbeat-sessions.mjs';
import { callKind } from './usage-log.mjs';

const { AbortController } = globalThis;
const CHANNEL = '1100000000000000001';
const GUILD = '1100000000000000002';
const BOT = '1100000000000000009';
const ALICE = '1100000000000000003';
const BOB = '1100000000000000004';
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-03T06:00:00Z');
// Discord 讯息编号里带着时间。
const snowflake = (at, n = 0) =>
	String(((BigInt(at) - 1420070400000n) << 22n) + BigInt(n));
const iso = (at) => new Date(at).toISOString();

function archiveOf(rows) {
	return {
		redact: (text) => text,
		load: ({ since } = {}) =>
			rows.filter((row) => !since || Date.parse(row.t) >= since),
		deletedMessageIds: (records) =>
			new Set(
				records
					.filter((record) =>
						rows.some((row) => row.kind === 'delete' && row.id === record.id),
					)
					.map((record) => record.id),
			),
	};
}

const row = (at, author, content, extra = {}) => ({
	t: iso(at),
	kind: 'message',
	id: snowflake(at, extra.n ?? 0),
	channel_id: CHANNEL,
	guild_id: GUILD,
	scope: 'group',
	author_id: author,
	author: author === BOT ? '小鯨魚' : author === ALICE ? '甲' : '乙',
	bot: author === BOT,
	content,
	...extra,
});

// REST 照帐本回（内容一样、作者一样）。
const restOf = (rows) => async (path) => {
	const id = path.split('/').at(-1);
	const found = rows.find(
		(entry) => entry.id === id && entry.kind === 'message',
	);
	if (!found) throw new Error('404');
	return {
		id,
		channel_id: CHANNEL,
		guild_id: GUILD,
		author: { id: found.author_id, bot: found.bot, username: found.author },
		content: found.content,
		timestamp: found.t,
		...(found.reply_to
			? { message_reference: { message_id: found.reply_to } }
			: {}),
		...(found.referenced
			? { referenced_message: { author: { id: found.referenced } } }
			: {}),
	};
};

const target = {
	sessionId: 'session-00000000-0000-4000-8000-000000000001',
	channelId: CHANNEL,
};
const destination = { guildId: GUILD, botId: BOT };
const signal = new AbortController().signal;

// ---- 挑群聊素材 ----

test('#1 群聊素材：在叫她的（@ 她）不拿——海鸟题那种（一般聊天已经回过）', async () => {
	const rows = [
		row(NOW - 1 * HOUR, ALICE, `<@${BOT}> 好可愛！你自己最喜歡哪種海鳥？`),
	];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
	});
	assert.deepEqual(
		await chat.select(target, destination, signal, () => false, { botId: BOT }),
		[],
	);
});

test('#1 群聊素材：叫她名字、叫她「魚」的也不拿（跟一般聊天认定「叫你」的规则一样）；只是提到鱼的照拿', async () => {
	const rows = [
		row(NOW - 50 * 60_000, ALICE, '鯨魚娘你覺得今天的晚霞好看嗎'),
		row(NOW - 40 * 60_000, BOB, '魚 你最喜歡哪種海鳥呢呢呢'),
		row(NOW - 30 * 60_000, ALICE, '今天晚餐想吃紅燒魚肉配白飯'),
	];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
	});
	const picked = await chat.select(target, destination, signal, () => false, {
		botId: BOT,
	});
	assert.deepEqual(
		picked.map((m) => m.text),
		['今天晚餐想吃紅燒魚肉配白飯'],
	);
});

test('#1 叫她的名字与「魚」跟 dsh-plugin-discord 的规则一字不差', async () => {
	const policy = await import('../dsh/discord-policy.mjs');
	assert.deepEqual(CALL_NAMES, policy.defaultNames);
	for (const text of [
		'魚',
		'魚 在嗎',
		'欸魚',
		'好啦 魚',
		'養魚',
		'這條魚',
		'魚缸',
		'吃魚肉',
	])
		assert.equal(FISH_CALL.test(text), policy.calledAsFish(text), text);
});

test('#1 群聊素材：回覆她很久以前（时限以外）说的话，照 Discord 回的被回覆者也认得是在叫她', async () => {
	const rows = [
		row(NOW - 20 * 60_000, ALICE, '你七個小時前說的那個我後來去試了', {
			reply_to: '1099999999999999999',
			referenced: BOT,
		}),
		// 是回覆，但 Discord 没附上被回覆的那则：查不到是不是回她的，不拿。
		row(NOW - 15 * 60_000, BOB, '那個後來我也有去試試看真的不錯', {
			reply_to: '1099999999999999998',
			n: 1,
		}),
		row(NOW - 10 * 60_000, BOB, '今天晚餐想吃紅燒肉配白飯好了', { n: 2 }),
	];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
	});
	const picked = await chat.select(target, destination, signal, () => false, {
		botId: BOT,
	});
	assert.deepEqual(
		picked.map((m) => m.text),
		['今天晚餐想吃紅燒肉配白飯好了'],
	);
});

test('#1 群聊素材：回覆她的讯息、她回覆过的讯息都不拿', async () => {
	const mine = row(NOW - 3 * HOUR, BOT, '我最喜歡企鵝。');
	const replyToHer = row(
		NOW - 2 * HOUR,
		ALICE,
		'企鵝不會飛也算海鳥嗎？我一直很好奇',
		{
			reply_to: mine.id,
		},
	);
	const rows = [mine, replyToHer];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
	});
	assert.deepEqual(
		await chat.select(target, destination, signal, () => false, { botId: BOT }),
		[],
	);
});

test('#1 群聊素材：她说话之前的不拿（她已经接过话了）；超过时限的不拿；只拿她之后群友之间说的', async () => {
	const rows = [
		row(NOW - 7 * HOUR, BOB, '這個超過六小時了，不應該被拿出來當素材'),
		row(NOW - 3 * HOUR, ALICE, '昨天去海邊看到好多海鷗在搶薯條'),
		row(NOW - 2 * HOUR, BOT, '海鷗真的很兇。'),
		row(NOW - 1 * HOUR, BOB, '週末要不要一起去水族館看水母'),
		row(NOW - 0.5 * HOUR, ALICE, '水族館的水母區晚上有燈光秀很漂亮', { n: 1 }),
	];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
	});
	const picked = await chat.select(target, destination, signal, () => false, {
		botId: BOT,
	});
	assert.deepEqual(
		picked.map((m) => m.text),
		['水族館的水母區晚上有燈光秀很漂亮', '週末要不要一起去水族館看水母'],
	);
	assert.ok(
		picked.every((m) => m.kind === 'chat' && Number.isFinite(m.at) && m.name),
	);
});

test('#1 群聊素材：时限是设定（调成 30 分钟就只剩 30 分钟内的）；用过的不再拿', async () => {
	const rows = [
		row(NOW - 1 * HOUR, BOB, '週末要不要一起去水族館看水母'),
		row(NOW - 0.2 * HOUR, ALICE, '水族館的水母區晚上有燈光秀很漂亮', { n: 1 }),
	];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
		maxAgeMs: 0.5 * HOUR,
	});
	const picked = await chat.select(target, destination, signal, () => false, {
		botId: BOT,
	});
	assert.equal(picked.length, 1);
	const none = await chat.select(
		target,
		destination,
		signal,
		(m) => m.id === picked[0].id,
		{
			botId: BOT,
		},
	);
	assert.deepEqual(none, []);
});

test('#1 群聊素材：私讯不拿（拥有者每句都是在跟她说话）；别的频道的不拿', async () => {
	const other = {
		...row(NOW - HOUR, BOB, '別的頻道裡講的事情，不能拿到這裡來'),
		channel_id: '1100000000000000099',
	};
	const rows = [other];
	const chat = new HeartbeatChat(archiveOf(rows), restOf(rows), {
		now: () => NOW,
	});
	assert.deepEqual(
		await chat.select(target, destination, signal, () => false, { botId: BOT }),
		[],
	);
	assert.deepEqual(
		await chat.select(
			{ ...target, ownerId: ALICE },
			destination,
			signal,
			() => false,
			{ botId: BOT },
		),
		[],
	);
});

test('#1 群聊素材：Discord 上已经删掉或改过的不拿', async () => {
	const edited = row(NOW - HOUR, BOB, '週末要不要一起去水族館看水母');
	const rows = [edited];
	const rest = async (path) => ({
		...(await restOf(rows)(path)),
		content: '改成別的內容了喔喔喔喔喔',
	});
	const chat = new HeartbeatChat(archiveOf(rows), rest, { now: () => NOW });
	assert.deepEqual(
		await chat.select(target, destination, signal, () => false, { botId: BOT }),
		[],
	);
});

// ---- 素材包与她的回答 ----

test('#1 素材包：现在时间、距离上次对话多久、每条素材一句、可以都不用、沉默说明', () => {
	const text = buildHeartbeatPrompt({
		now: NOW,
		timeZone: 'Asia/Taipei',
		lastMessageAt: NOW - 3 * HOUR - 20 * 60_000,
		lastSpokeAt: NOW - 61 * HOUR,
		materials: [
			{
				kind: 'chat',
				text: '週末要不要一起去水族館看水母',
				name: '乙',
				at: NOW - HOUR,
			},
			{ kind: 'public', text: '研究發現信天翁可以連續飛行好幾天' },
		],
	});
	assert.match(text, /現在是 2026\/12\/3/);
	assert.match(text, /14:00/);
	assert.match(text, /上一則訊息是 3 小時 20 分前/);
	assert.match(text, /你上次在這裡說話是 2 天前/);
	assert.match(
		text,
		/\[c1\] 群裡 1 小時前，乙 說：「週末要不要一起去水族館看水母」（不是對你說的）/,
	);
	assert.match(text, /\[t2\] 你看到的話題：研究發現信天翁/);
	assert.match(text, /不要再提，也不要換個說法重答/);
	assert.match(text, /只回「本輪沉默」/);
	assert.match(text, /不能用任何工具/);
});

test('#1 她的回答：「本輪沉默」（含括号标点）是不说；夹在别的话里的那一行拿掉', () => {
	assert.deepEqual(heartbeatSpoken('本輪沉默'), { silent: true });
	assert.deepEqual(heartbeatSpoken('（本轮沉默。）'), { silent: true });
	assert.deepEqual(heartbeatSpoken(''), { silent: true });
	assert.deepEqual(heartbeatSpoken('水母燈光秀聽起來好漂亮\n本輪沉默'), {
		text: '水母燈光秀聽起來好漂亮',
	});
	assert.deepEqual(heartbeatSpoken('本輪沉默不是我想說的'), {
		text: '本輪沉默不是我想說的',
	});
});

// ---- 心跳一拍 ----

function setup({ turn, materials, said } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'hb-'));
	const archiveRows = [
		row(NOW - 2 * HOUR, BOT, '海鷗真的很兇。'),
		row(NOW - HOUR, BOB, '週末要不要一起去水族館看水母'),
	];
	const runtime = {
		root,
		inFlight: 0,
		archive: archiveOf(archiveRows),
		ctx: {
			agents: { list: () => [] },
			get: () => undefined,
			sessions: { get: () => undefined },
		},
		heartbeatMaterials: async () =>
			materials ?? [
				{
					kind: 'chat',
					id: 'chat:' + archiveRows[1].id,
					sourceId: archiveRows[1].id,
					text: '週末要不要一起去水族館看水母',
					name: '乙',
					at: NOW - HOUR,
				},
			],
		validHeartbeatMaterial: async () => true,
	};
	const adapter = new HeartbeatSessions(
		runtime,
		(text) => text,
		async (text) => text,
	);
	const calls = { turns: [], said: [], reports: [] };
	adapter.transport = {
		isBound: () => true,
		targets: () => [target],
		destination: async () => destination,
		exists: async () => true,
		quiet: () => false,
		sessionIsDiscord: () => true,
		message: (text) => ({ id: 'heartbeat-prompt-1', text }),
		turn: async (where, prompt, turnSignal) => {
			calls.turns.push({
				where,
				prompt,
				inTurn: adapter.inTurn(where.sessionId),
			});
			return turn
				? turn(turnSignal)
				: {
						status: 'answered',
						text: '水母燈光秀聽起來好漂亮',
						reasonKind: 'completed',
					};
		},
		say: async (where, text) => {
			calls.said.push({ where, text });
			return said ?? { id: '1100000000000009999' };
		},
	};
	const options = {
		signal,
		gate: () => true,
		reserve: () => true,
		publicMaterial: async (_signal, used) => {
			const seed = {
				id: 'public:albatross',
				text: '研究發現信天翁可以連續飛行好幾天',
			};
			return used(seed) ? null : seed;
		},
		notepadMaterial: async () => null,
		report: async (...args) => calls.reports.push(args),
	};
	return {
		root,
		adapter,
		calls,
		options,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test('#1 一拍：素材放进这个频道的聊天会话跑一轮（2 条：同频道 + 公开），她说了就照送、记下来', async () => {
	const { adapter, calls, options, cleanup } = setup();
	try {
		assert.equal(await adapter.drainBeat(options), 'discord-sent');
		assert.equal(calls.turns.length, 1);
		const { where, prompt, inTurn } = calls.turns[0];
		assert.equal(where.channelId, CHANNEL);
		assert.ok(inTurn, '这一轮跑的时候认得出是心跳（挡工具、记用量）');
		assert.match(prompt.text, /\[c1\] 群裡 .*水族館/);
		assert.match(prompt.text, /\[t2\] 你看到的話題：研究發現信天翁/);
		assert.deepEqual(
			calls.said.map((row) => row.text),
			['水母燈光秀聽起來好漂亮'],
		);
		assert.equal(adapter.inTurn(target.sessionId), false);
		const said = adapter.said(target);
		assert.equal(said.length, 1);
		assert.equal(said[0].prompt, 'heartbeat-prompt-1');
		assert.equal(said[0].text, '水母燈光秀聽起來好漂亮');
		// 别的频道、别的会话看不到这句。
		assert.deepEqual(
			adapter.said({ ...target, channelId: '1100000000000000099' }),
			[],
		);
		assert.deepEqual(
			adapter.said({
				...target,
				sessionId: 'session-00000000-0000-4000-8000-000000000002',
			}),
			[],
		);
		// 素材都算给过（下一拍不再给）。
		assert.equal(await adapter.drainBeat(options), 'no-material');
	} finally {
		cleanup();
	}
});

test('#1 一拍：她回「本輪沉默」就不送；素材一样算给过', async () => {
	const { adapter, calls, options, cleanup } = setup({
		turn: () => ({
			status: 'answered',
			text: '本輪沉默',
			reasonKind: 'completed',
		}),
	});
	try {
		assert.equal(await adapter.drainBeat(options), 'silent');
		assert.equal(calls.said.length, 0);
		assert.equal(calls.reports[0][1].spoken, 'silent');
		assert.deepEqual(adapter.said(target), []);
	} finally {
		cleanup();
	}
});

test('#1 一拍：这一轮在跑的时候有人说话：让位（取消这一轮、不送）', async () => {
	let aborted = false;
	const { adapter, calls, options, cleanup } = setup({
		turn: (turnSignal) => {
			adapter.enterForeground()();
			aborted = turnSignal.aborted;
			return {
				status: 'deadline-cancelled',
				timedOut: true,
				text: '水母',
				reasonKind: 'cancelled',
			};
		},
	});
	try {
		assert.equal(await adapter.drainBeat(options), 'yielded');
		assert.ok(aborted, '交给桥接的取消讯号要马上触发');
		assert.equal(calls.said.length, 0);
	} finally {
		cleanup();
	}
});

test('#1 一拍：送出前有人说话（这一轮刚好答完）也不送', async () => {
	const { adapter, calls, options, cleanup } = setup({
		turn: () => {
			adapter.revision++;
			return {
				status: 'answered',
				text: '水母燈光秀聽起來好漂亮',
				reasonKind: 'completed',
			};
		},
	});
	try {
		assert.equal(await adapter.drainBeat(options), 'yielded');
		assert.equal(calls.said.length, 0);
	} finally {
		cleanup();
	}
});

test('#1 一拍：没有素材就不跑那一轮（省 token）；门槛没过不送', async () => {
	const empty = setup({ materials: [] });
	try {
		empty.options.publicMaterial = async () => null;
		assert.equal(await empty.adapter.drainBeat(empty.options), 'no-material');
		assert.equal(empty.calls.turns.length, 0);
	} finally {
		empty.cleanup();
	}
	const gated = setup();
	try {
		gated.options.reserve = () => false;
		assert.equal(await gated.adapter.drainBeat(gated.options), 'gated');
		assert.equal(gated.calls.said.length, 0);
	} finally {
		gated.cleanup();
	}
});

test('#1 一拍：Discord 没真的收到就不记进对话；记的是实际送出的字（贴图标记换掉后的）', async () => {
	const lost = setup({ said: undefined });
	lost.adapter.transport.say = async () => undefined;
	try {
		assert.equal(await lost.adapter.drainBeat(lost.options), 'failed');
		assert.deepEqual(lost.adapter.said(target), []);
		assert.equal(lost.calls.reports.length, 0);
	} finally {
		lost.cleanup();
	}
	const shown = setup({
		said: { id: '1100000000000009999', shown: '水母燈光秀聽起來好漂亮' },
		turn: () => ({
			status: 'answered',
			text: '水母燈光秀聽起來好漂亮 [sticker:開心]',
			reasonKind: 'completed',
		}),
	});
	try {
		assert.equal(await shown.adapter.drainBeat(shown.options), 'discord-sent');
		assert.deepEqual(
			shown.adapter.said(target).map((row) => [row.sent, row.text]),
			[['1100000000000009999', '水母燈光秀聽起來好漂亮']],
		);
	} finally {
		shown.cleanup();
	}
});

test('#1 一拍：她的话带连结或 @ 人就不送', async () => {
	const { adapter, calls, options, cleanup } = setup({
		turn: () => ({
			status: 'answered',
			text: '看這個 https://example.com',
			reasonKind: 'completed',
		}),
	});
	try {
		assert.equal(await adapter.drainBeat(options), 'silent');
		assert.equal(calls.said.length, 0);
	} finally {
		cleanup();
	}
});

test('#1 心跳那一轮：从心跳的提示进会话到这一轮结束都认得（等不到收尾也照样挡工具）', () => {
	const { adapter, cleanup } = setup();
	try {
		const session = { id: target.sessionId };
		adapter.observe(session, { type: 'turn/start', data: { turn: 3 } });
		assert.equal(adapter.inTurn(session.id), false);
		adapter.observe(session, {
			type: 'user/message',
			data: { message: { id: 'p', source: { kind: 'heartbeat' } } },
		});
		assert.ok(adapter.inTurn(session.id));
		assert.ok(adapter.owns({ sessionId: session.id, tools: [{}] }));
		adapter.observe(session, { type: 'turn/end', data: { turn: 3 } });
		assert.equal(adapter.inTurn(session.id), false);
		assert.equal(adapter.owns({ sessionId: session.id, tools: [{}] }), false);
	} finally {
		cleanup();
	}
});

test('#1 她在帐本里的回答（重启后回放用）：只拿这个频道、她挂了回覆的、没被删的', () => {
	const { adapter, cleanup } = setup();
	try {
		const asked = row(NOW - HOUR, ALICE, `<@${BOT}> 你最喜歡哪種海鳥？`);
		const answer = row(NOW - HOUR + 60_000, BOT, '企鵝！', {
			reply_to: asked.id,
			n: 1,
		});
		const deleted = row(NOW - HOUR + 120_000, BOT, '刪掉的回答', {
			reply_to: asked.id,
			n: 2,
		});
		const elsewhere = {
			...row(NOW - HOUR + 180_000, BOT, '別的頻道', {
				reply_to: asked.id,
				n: 3,
			}),
			channel_id: '1100000000000000099',
		};
		const rows = [
			asked,
			answer,
			deleted,
			{ ...deleted, kind: 'delete' },
			elsewhere,
		];
		adapter.runtime.archive = {
			load: ({ since } = {}) =>
				rows.filter((entry) => !since || Date.parse(entry.t) >= since),
		};
		assert.deepEqual(
			[...adapter.replies(target, [asked.id], BOT)],
			[[asked.id, '企鵝！']],
		);
	} finally {
		cleanup();
	}
});

test('#1 她当时的回答：一般回答不挂回覆（群聊、私讯）也找得到——送出时记下回了哪则；两个人插话交错也不会挂错；别的频道读不到', () => {
	const { adapter, cleanup } = setup();
	try {
		const askA = row(NOW - HOUR, ALICE, `<@${BOT}> 伺服器現在有開嗎？`);
		const askB = row(NOW - HOUR + 30_000, BOB, `<@${BOT}> 要不要先公告維護？`, {
			n: 1,
		});
		// 她回 A 的那句（不挂回覆）比 B 的问题晚送到 Discord。
		const toA = row(NOW - HOUR + 40_000, BOT, '沒開，在維護', { n: 2 });
		const rows = [askA, askB, toA];
		adapter.runtime.archive = {
			load: ({ since } = {}) =>
				rows.filter((entry) => !since || Date.parse(entry.t) >= since),
		};
		adapter.rememberReply(CHANNEL, askA.id, '沒開，在維護');
		adapter.rememberReply('1100000000000000099', askB.id, '別的頻道的回答');
		assert.deepEqual(
			[...adapter.replies(target, [askA.id, askB.id], BOT)],
			[[askA.id, '沒開，在維護']],
		);
	} finally {
		cleanup();
	}
});

test('#1 用量：压缩照宿主标的 purpose 认；心跳由 social runtime 另外认（不再记成压缩）', () => {
	assert.equal(
		callKind({ sessionId: 's', purpose: 'compaction', tools: [{}] }),
		'compaction',
	);
	assert.equal(callKind({ sessionId: 's', tools: [{}] }), 'chat');
	assert.equal(callKind({ sessionId: 's' }), 'compaction');
	const { adapter, cleanup } = setup();
	try {
		const web = { sessionId: 's' };
		adapter.requests.add(web);
		assert.ok(adapter.owns(web));
		assert.ok(existsSync(adapter.claims));
	} finally {
		cleanup();
	}
});
