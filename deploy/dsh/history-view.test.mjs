// #1 心跳在频道会话里跑一轮：聊天回放（history-view）给她看什么。
// 心跳那一轮：这个频道 6 小时内的对话（附她当时的回答）＋心跳的提示；之后的聊天看得到心跳说过的那句；
// 心跳的提示不进之后的回放、不进压缩摘要；别的频道看不到。
import assert from 'node:assert/strict';
import test from 'node:test';

import { historyView } from './history-view.mjs';

const CHANNEL = '1200000000000000001';
const OTHER = '1200000000000000099';
const GUILD = '1200000000000000002';
const BOT = '1200000000000000009';
const SESSION = 'session-00000000-0000-4000-8000-0000000000a1';
const HOUR = 3_600_000;
const snowflake = (at, n = 0) =>
	String(((BigInt(at) - 1420070400000n) << 22n) + BigInt(n));

// 一个假的会话事件档：seq 从 1 开始。
function sessionOf(events) {
	const rows = events.map((event, index) => ({ ...event, seq: index + 1 }));
	return {
		id: SESSION,
		header: {},
		snapshotEvents: () => rows,
		eventAt: (seq) => rows[seq - 1],
		deriveEventMessage: (event) => event.data?.message ?? event.data,
	};
}

const userEvent = (id, text, source) => ({
	type: 'user/message',
	data: {
		message: { id, role: 'user', source, content: [{ type: 'text', text }] },
	},
});
const discordUser = (messageId, text) =>
	userEvent('u-' + messageId, text, {
		kind: 'user',
		discordChannelId: CHANNEL,
		discordMessageId: messageId,
	});
const assistant = (turn, text) => ({
	type: 'assistant/message',
	data: {
		turn,
		message: {
			id: 'a-' + turn + '-' + text,
			role: 'assistant',
			source: { kind: 'model', provider: 'p', model: 'm' },
			content: [{ type: 'text', text }],
		},
	},
});
const heartbeatSource = {
	kind: 'heartbeat',
	plugin: 'heartbeat',
	form: 'snapshot',
	sections: [{ name: 'heartbeat', text: 'expression' }],
};

const now = Date.now();
const asked = snowflake(now - 2 * HOUR); // 「你最喜歡哪種海鳥？」
const old = snowflake(now - 30 * HOUR); // 超过 6 小时
const later = snowflake(now - 10 * 60_000); // 心跳之后有人接话
const texts = new Map([
	[asked, '<@' + BOT + '> 你最喜歡哪種海鳥？'],
	[old, '一天多以前的舊訊息'],
	[later, '<@' + BOT + '> 你剛剛說信天翁？'],
]);
let said = [];
let archived = new Map();
const remembered = [];
historyView.install({
	owns: (id) => id === SESSION,
	ancestor: async () => null,
	route: async () => ({
		sessionId: SESSION,
		channelId: CHANNEL,
		guildId: GUILD,
		botId: BOT,
	}),
	eligible: async (_target, ids) => new Set(ids),
	batch: async (_target, ids) => new Map(ids.map((id) => [id, { id }])),
	source: async (_target, id) =>
		texts.has(id)
			? {
					id,
					text: texts.get(id),
					actor: '1200000000000000003',
					attachments: [],
					images: [],
					name: '甲',
				}
			: null,
	guide: async () => '',
	live: (_target, id) => id === later,
	memories: async () => [],
	said: () => said,
	replies: async (_target, ids) =>
		new Map(
			ids.filter((id) => archived.has(id)).map((id) => [id, archived.get(id)]),
		),
	remember: (channel, event, text) => remembered.push([channel, event, text]),
});

test('#1 桥接送出的每个回答都交给闸道记到磁碟（重启后回放接得上，不用猜）', () => {
	const elsewhere = snowflake(now - 3 * HOUR, 7); // 别的测试没用到的讯息
	historyView.sent(CHANNEL, elsewhere, '  信天翁吧  ');
	historyView.sent(CHANNEL, 'not-an-id', '不记');
	assert.deepEqual(remembered, [[CHANNEL, elsewhere, '信天翁吧']]);
});

const textOf = (message) => message.content.map((block) => block.text).join('');

function baseEvents() {
	return [
		{ type: 'turn/start', data: { turn: 1 } },
		discordUser(old, '舊'),
		assistant(1, '（會話裡的原始輸出）'),
		{ type: 'turn/end', data: { turn: 1 } },
		{ type: 'turn/start', data: { turn: 2 } },
		discordUser(asked, '問'),
		assistant(2, '（會話裡的原始輸出：企鵝）'),
		{ type: 'turn/end', data: { turn: 2 } },
		{ type: 'turn/start', data: { turn: 3 } },
		userEvent('hb-1', '（心跳：沒有人叫你……）', heartbeatSource),
	];
}

async function project(session, turn, live, kind = 'chat') {
	const options = { sessionId: SESSION, messages: [] };
	historyView.mark(options, {
		session,
		kind,
		turn,
		live,
		system: {
			id: 'sys',
			role: 'system',
			content: [{ type: 'text', text: '人設' }],
		},
	});
	return historyView.apply(options);
}

test('#1 心跳那一轮：看得到 6 小时内的对话与她当时的回答（重启后从帐本补）、看得到心跳的提示；更早的不放', async () => {
	said = [];
	archived = new Map([[asked, '企鵝！雖然不會飛有點作弊。']]);
	const events = baseEvents();
	const session = sessionOf(events);
	const prompt = events.at(-1).data.message;
	historyView.heartbeat.begin(SESSION, 'hb-1', CHANNEL);
	try {
		const result = await project(session, 3, [prompt]);
		assert.ok(result, '心跳那一轮要投影得出来（不然模型呼叫会被拒）');
		assert.equal(result.compact, false);
		const shown = result.messages.map((m) => m.role + ':' + textOf(m));
		assert.equal(shown[0], 'system:人設');
		assert.ok(
			shown.some((line) =>
				/^user:［.*之前的訊息］甲：<@\d+> 你最喜歡哪種海鳥？$/.test(line),
			),
		);
		assert.ok(
			shown.includes('assistant:企鵝！雖然不會飛有點作弊。'),
			'她当时的回答要接在问题后面',
		);
		assert.ok(
			!shown.some((line) => line.includes('一天多以前')),
			'超过 6 小时的不放',
		);
		assert.ok(
			!shown.some((line) => line.includes('會話裡的原始輸出')),
			'不从会话里抓她的原始输出',
		);
		assert.equal(shown.at(-1), 'user:（心跳：沒有人叫你……）');
	} finally {
		historyView.heartbeat.end(SESSION, 'hb-1');
	}
});

test('#1 没登记的心跳提示（或别的频道登记的）不认：投影不出来，模型呼叫被拒', async () => {
	said = [];
	const events = baseEvents();
	const session = sessionOf(events);
	const prompt = events.at(-1).data.message;
	assert.equal(await project(session, 3, [prompt]), null);
	historyView.heartbeat.begin(SESSION, 'hb-1', OTHER);
	try {
		assert.equal(await project(session, 3, [prompt]), null);
	} finally {
		historyView.heartbeat.end(SESSION, 'hb-1');
	}
});

test('#1 心跳说出去的那句留在对话里：之后的聊天看得到（照它在会话里的位置）；心跳的提示本身不放', async () => {
	archived = new Map([[asked, '企鵝！']]);
	said = [
		{
			prompt: 'hb-1',
			text: '我偏愛信天翁那種貼著海面滑翔的感覺。',
			at: now - 20 * 60_000,
		},
	];
	const events = [
		...baseEvents(),
		assistant(3, '我偏愛信天翁那種貼著海面滑翔的感覺。'),
		{ type: 'turn/end', data: { turn: 3 } },
		{ type: 'turn/start', data: { turn: 4 } },
		discordUser(later, '接'),
	];
	const session = sessionOf(events);
	const live = [events.at(-1).data.message];
	const result = await project(session, 4, live);
	const shown = result.messages.map((m) => m.role + ':' + textOf(m));
	const answer = shown.indexOf('assistant:企鵝！');
	const heartbeat = shown.indexOf(
		'assistant:我偏愛信天翁那種貼著海面滑翔的感覺。',
	);
	const now2 = shown.findIndex((line) => line.includes('這次的新訊息'));
	assert.ok(
		answer > 0 && heartbeat > answer && now2 > heartbeat,
		JSON.stringify(shown),
	);
	assert.ok(
		!shown.some((line) => line.includes('心跳：沒有人叫你')),
		'心跳的提示不进之后的回放',
	);
});

test('#1 没真的送出去的心跳输出（沉默、被取消、送失败）不放进之后的对话', async () => {
	archived = new Map();
	said = [];
	const events = [
		...baseEvents(),
		assistant(3, '本輪沉默'),
		{ type: 'turn/end', data: { turn: 3 } },
		{ type: 'turn/start', data: { turn: 4 } },
		discordUser(later, '接'),
	];
	const result = await project(sessionOf(events), 4, [
		events.at(-1).data.message,
	]);
	const shown = result.messages.map((m) => textOf(m));
	assert.ok(!shown.some((line) => line.includes('本輪沉默')));
});

test('#1 压缩摘要：只收群友的原讯息，心跳的提示与她的心跳输出都不进去', async () => {
	said = [{ prompt: 'hb-1', text: '我偏愛信天翁。', at: now - 20 * 60_000 }];
	const events = [
		...baseEvents(),
		assistant(3, '我偏愛信天翁。'),
		{ type: 'turn/end', data: { turn: 3 } },
	];
	const session = sessionOf(events);
	const options = {
		sessionId: SESSION,
		messages: [
			{ id: 'ask', role: 'user', content: [{ type: 'text', text: '請摘要' }] },
		],
	};
	historyView.mark(options, {
		session,
		kind: 'compaction',
		sequences: events.map((_e, index) => index + 1),
	});
	const result = await historyView.apply(options);
	const shown = result.messages.map((m) => textOf(m));
	assert.equal(result.compact, true);
	assert.ok(
		!shown.some((line) => line.includes('心跳') || line.includes('信天翁')),
		JSON.stringify(shown),
	);
	assert.equal(shown.at(-1), '請摘要');
});

test('#1 心跳那句掛了回覆：之后的回放在那句前面注明掛在谁哪一则下面；那则看不到（超过时限）就不提', async () => {
	archived = new Map();
	const events = [
		...baseEvents(),
		assistant(3, '信天翁那種滑翔我也好喜歡。'),
		{ type: 'turn/end', data: { turn: 3 } },
		{ type: 'turn/start', data: { turn: 4 } },
		discordUser(later, '接'),
	];
	const live = [events.at(-1).data.message];
	said = [
		{
			prompt: 'hb-1',
			text: '信天翁那種滑翔我也好喜歡。',
			at: now - 20 * 60_000,
			replyTo: asked,
		},
	];
	let shown = (await project(sessionOf(events), 4, live)).messages.map(
		(m) => m.role + ':' + textOf(m),
	);
	const line = shown.indexOf('assistant:信天翁那種滑翔我也好喜歡。');
	assert.ok(line > 0, JSON.stringify(shown));
	assert.match(
		shown[line - 1],
		/^user:（你下面這句是用 Discord 回覆掛在 甲 \d\d\/\d\d\s\d\d:\d\d 那則訊息下面。）$/,
	);
	// 那句只出现一次（不会又接在被回覆的那则后面）。
	assert.equal(
		shown.filter((entry) => entry.includes('信天翁那種滑翔')).length,
		1,
	);
	said = [{ ...said[0], replyTo: old }];
	shown = (await project(sessionOf(events), 4, live)).messages.map(
		(m) => m.role + ':' + textOf(m),
	);
	assert.ok(!shown.some((entry) => entry.includes('回覆掛在')));
	assert.ok(shown.includes('assistant:信天翁那種滑翔我也好喜歡。'));
});
