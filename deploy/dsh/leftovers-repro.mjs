// #86 剩下的小问题：只在正式版副本才有的程式（krita-tools、discord-tools、桥接、闸道）那几条的重现。
// 直接拿 release 副本里的档案来跑，Discord、Krita、时钟都是假的，不连网路、不发任何真讯息。
// 修前（现行 release）每一项都要失败，修后（port_leftovers.py stage 做出来的副本）都要通过。
// krita 那几项要 VM 上的 sharp（/opt/dsh/app），附件搶檔那项要 Linux；其他系统上跳过那几项。
//
//   node deploy/dsh/leftovers-repro.mjs --release <副本的 web/node_modules> [--only 关键字]
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs, {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: { release: { type: 'string' }, only: { type: 'string' } },
});
if (!values.release) {
	console.error('需要 --release <副本的 web/node_modules>。');
	process.exit(2);
}
const root = path.resolve(values.release);
const plugin = path.join(root, 'dsh-plugin-discord/lib');
const social = path.join(root, 'dsh-social-runtime');
const load = (dir, file) => import(pathToFileURL(path.join(dir, file)).href);
const LINUX = process.platform === 'linux';
const HAS_SHARP = fs.existsSync('/opt/dsh/app/node_modules/sharp');

const BOT = '1000000000000000001';
const OWNER = '1000000000000000002';
const CHANNEL = '1000000000000000003';
const GUILD = '1000000000000000004';
const OTHER = '1000000000000000005';
const FRIEND = '1000000000000000006';
const OJOUSAMA = '1565256739425751070';
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
);
const work = (n) => 'work-' + String(n).padStart(24, '0');

// 假 runtime：krita-tools 与 discord-tools 只用到这些。
function fakeRuntime(extra = {}) {
	const source = {
		channelId: CHANNEL,
		guildId: GUILD,
		messageId: '2000000000000000001',
		authorId: OWNER,
		authorName: '站長',
		owner: true,
		text: '幫我畫一隻貓',
	};
	const agent = {
		id: 'session-studio-x',
		session: {
			id: 'session-studio-x',
			header: { cwd: extra.cwd ?? '/srv/dsh/discord' },
			snapshotEvents: () => [
				{ type: 'turn/start' },
				{
					type: 'user/message',
					data: {
						message: {
							source: {
								kind: 'user',
								discordMessageId: source.messageId,
								discordChannelId: CHANNEL,
							},
						},
					},
				},
			],
		},
	};
	const runtime = {
		sourceForTurn: () => source,
		turns: new Map([[agent.id, source]]),
		studios: new Map([[agent.id, 'session-chat']]),
		ingress: new Map([[source.messageId, source]]),
		ctx: { get: () => undefined },
		isGroup: () => true,
		...extra,
	};
	return { runtime, agent, source };
}

function fakeRest() {
	const posted = [];
	return {
		posted,
		request: async (method, route, body, form) => {
			if (method === 'POST') {
				const payload = form
					? JSON.parse(String(form.get('payload_json')))
					: (body ?? {});
				const row = {
					id: String(3000000000000000000n + BigInt(posted.length)),
					content: payload.content ?? '',
					replyTo: payload.message_reference?.message_id,
					files: form ? 1 : 0,
				};
				posted.push(row);
				return row;
			}
			return [];
		},
	};
}

const checks = [];
const check = (name, run, skip) => checks.push({ name, run, skip });

// ---- 第 1 条：预览不洗版 ----
check(
	'第 1 条：一张图的预览不贴进群，只有画很久才贴一张进度；最后只贴成品',
	async () => {
		const problems = [];
		const { kritaTools } = await load(social, 'krita-tools.mjs');
		let now = Date.now();
		mock.method(Date, 'now', () => now);
		try {
			const rest = fakeRest();
			const { runtime, agent, source } = fakeRuntime({ discordRest: rest });
			let job = 1;
			const krita = kritaTools(runtime, {
				call: async (_socket, data) =>
					data.cancel
						? {}
						: {
								ok: true,
								png: PNG.toString('base64'),
								job: work(job),
								revision: 'rev-' + now,
							},
			}).find((tool) => tool.name === 'krita_batch');
			const run = (action) =>
				krita.execute({ action, job: work(job) }, { agent });
			for (let i = 0; i < 3; i++) {
				now += 20_000;
				await run('preview');
			}
			const early = rest.posted.filter(
				(row) => row.replyTo === source.messageId,
			);
			if (early.length)
				problems.push(
					`画了 60 秒、看了 3 次预览：群里贴了 ${early.length} 张预览`,
				);
			now += 200_000;
			await run('preview');
			await run('preview');
			const progress = rest.posted.length;
			if (progress !== 1)
				problems.push(
					`画了 4 分多钟：中途应该只贴 1 张进度，实际 ${progress} 张`,
				);
			// 第 1 轮审查：贴过的那一版要记下来（期限到时画室不再贴同一张）。
			const { kritaLatest } = await load(social, 'krita-tools.mjs');
			if (kritaLatest?.(runtime, source.messageId)?.posted !== true)
				problems.push(
					'中途贴过进度的那一版没有记成「贴过了」（期限到会再贴一次）',
				);
			await run('deliver');
			if (rest.posted.length !== progress + 1)
				problems.push('最后的成品没有贴出去');
			const total = rest.posted.length;
			console.log(
				`    这张图在群里一共贴了 ${total} 张（预览 ${total - 1}，成品 1）`,
			);
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
	!HAS_SHARP && '要 VM 上的 sharp',
);

// ---- 第 5 条：目前画到的版本、画室时间 ----
check(
	'第 5 条：Krita 记下目前画到的版本；画室画久了，工具结果附「画室时间」',
	async () => {
		const problems = [];
		const krita = await load(social, 'krita-tools.mjs');
		const rest = fakeRest();
		const { runtime, agent, source } = fakeRuntime({
			discordRest: rest,
			studio: { budgetNote: () => '〔畫室時間〕這張已經畫了 200 秒' },
		});
		const tool = krita
			.kritaTools(runtime, {
				call: async (_socket, data) =>
					data.cancel
						? {}
						: data.args?.action === 'paint'
							? { ok: true, data: { job: work(2) } }
							: {
									ok: true,
									png: PNG.toString('base64'),
									job: work(2),
									revision: 'rev-2',
								},
			})
			.find((row) => row.name === 'krita_batch');
		const painted = await tool.execute(
			{ action: 'paint', job: work(2), commands: [] },
			{ agent },
		);
		if (!String(painted.message ?? '').includes('畫室時間'))
			problems.push('画室画了 200 秒，paint 的结果没有附「画室时间」');
		if (HAS_SHARP) {
			await tool.execute({ action: 'preview', job: work(2) }, { agent });
			const best = krita.kritaLatest?.(runtime, source.messageId);
			if (!best?.data?.equals?.(PNG) || best.job !== work(2))
				problems.push('没有记下目前画到的版本（期限到时拿不出来交）');
		}
		return problems;
	},
);

check(
	'第 5 条（第 1 轮审查）：记下的版本带时间；之后又画过（paint 等），那一版标成旧稿',
	async () => {
		const problems = [];
		const krita = await load(social, 'krita-tools.mjs');
		const rest = fakeRest();
		const { runtime, agent, source } = fakeRuntime({ discordRest: rest });
		const tool = krita
			.kritaTools(runtime, {
				call: async (_socket, data) =>
					data.cancel
						? {}
						: data.args?.action === 'paint'
							? { ok: true, data: { job: work(3) } }
							: {
									ok: true,
									png: PNG.toString('base64'),
									job: work(3),
									revision: 'rev-3',
								},
			})
			.find((row) => row.name === 'krita_batch');
		const before = Date.now();
		// 第 2 轮审查：这一轮开过或动过的作品才算这一轮画的（重看以前的作品不算），所以先画一笔再交。
		await tool.execute(
			{ action: 'paint', job: work(3), commands: [] },
			{ agent },
		);
		await tool.execute({ action: 'deliver', job: work(3) }, { agent });
		const best = krita.kritaLatest?.(runtime, source.messageId);
		if (!best?.data?.equals?.(PNG)) problems.push('（前提）没有记下版本');
		else {
			if (!(best.at >= before))
				problems.push('记下的版本没有时间（分不出是不是这次画的）');
			if (best.stale) problems.push('刚画好的版本不该是旧稿');
		}
		await tool.execute(
			{ action: 'paint', job: work(3), commands: [] },
			{ agent },
		);
		if (krita.kritaLatest?.(runtime, source.messageId)?.stale !== true)
			problems.push('预览以后又画过，记下的那版没有标成旧稿（期限到会交旧稿）');
		return problems;
	},
);

check(
	'第 5 条（第 2 轮审查）：A 贴过→看 B→再看 A 还记得 A 贴过；重看这一轮没动过的旧作品不算这一轮可以交的',
	async () => {
		const problems = [];
		const krita = await load(social, 'krita-tools.mjs');
		let now = Date.now();
		mock.method(Date, 'now', () => now);
		try {
			const tools = (runtime) =>
				krita
					.kritaTools(runtime, {
						call: async (_socket, data) => {
							if (data.cancel) return {};
							const { action, job } = data.args ?? {};
							if (action === 'start')
								return { ok: true, data: { job: data.args.name } };
							if (action === 'paint') return { ok: true, data: { job } };
							return {
								ok: true,
								png: PNG.toString('base64'),
								job,
								revision: 'rev-' + job.slice(-1),
							};
						},
					})
					.find((row) => row.name === 'krita_batch');
			const A = work(7);
			const B = work(8);
			const rest = fakeRest();
			const { runtime, agent, source } = fakeRuntime({ discordRest: rest });
			const tool = tools(runtime);
			const run = (args) => tool.execute(args, { agent });
			await run({ action: 'start', name: A });
			await run({ action: 'paint', job: A, commands: [] });
			now += 250_000; // 画超过 4 分钟：这次预览贴一张进度
			await run({ action: 'preview', job: A });
			if (rest.posted.length !== 1)
				problems.push(
					`（前提）A 的进度应该贴 1 张，实际 ${rest.posted.length}`,
				);
			await run({ action: 'start', name: B });
			await run({ action: 'paint', job: B, commands: [] });
			await run({ action: 'preview', job: B });
			if (krita.kritaLatest(runtime, source.messageId)?.posted === true)
				problems.push('B 还没贴过，却记成贴过');
			now += 10_000;
			await run({ action: 'preview', job: A });
			// 第 3 轮审查：回头看 A（贴过）不会挤掉还没贴过、这一轮可以交的 B（A 记得贴过由 studio.test.mjs 验）。
			const back = krita.kritaLatest(runtime, source.messageId);
			if (back?.job === A && back.posted !== true)
				problems.push('A 贴过→看 B→再看 A：忘了 A 贴过（期限到会再贴一次）');
			else if (back?.job !== B)
				problems.push(
					'A 贴过→看 B→再看 A：还没贴过的 B 被挤掉了（期限到交不出 B）',
				);
			else if (back.posted === true || back.stale === true)
				problems.push('B 还没贴过、也没再动过，却记成贴过或旧稿');
			// 另一则请求：只重看以前的作品（这一轮没开过、没动过）。
			const other = fakeRuntime({ discordRest: fakeRest() });
			const viewOnly = tools(other.runtime);
			await viewOnly.execute(
				{ action: 'preview', job: work(9) },
				{ agent: other.agent },
			);
			const old = krita.kritaLatest(other.runtime, other.source.messageId);
			if (!old?.data) problems.push('（前提）重看旧作品要记下那张');
			else if (old.stale !== true)
				problems.push(
					'重看这一轮没动过的旧作品，被当成这一轮画的（期限到会把旧作品交出去）',
				);
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
	!HAS_SHARP && '要 VM 上的 sharp',
);

// ---- 第 3 条：送答前核对 ----
const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const HISTORY = 1n << 16n;
async function gatewayCheck({ slow, limited }) {
	const { GatewayScopes } = await load(plugin, 'gateway-scopes.mjs');
	const { discordDestination } = await load(plugin, 'discord-access.mjs');
	const SESSION = 'session-00000000-0000-0000-0000-000000000000';
	const asked = [];
	let limitedOnce = limited;
	const objects = {
		[`/channels/${CHANNEL}`]: {
			id: CHANNEL,
			type: 0,
			guild_id: GUILD,
			permission_overwrites: [],
		},
		[`/guilds/${GUILD}/roles`]: [
			{ id: GUILD, permissions: String(VIEW | SEND | HISTORY) },
		],
		[`/guilds/${GUILD}/members/${BOT}`]: { roles: [], user: { id: BOT } },
		[`/guilds/${GUILD}/members/${FRIEND}`]: { roles: [], user: { id: FRIEND } },
		[`/channels/${CHANNEL}/messages/2000000000000000009`]: {
			id: '2000000000000000009',
			channel_id: CHANNEL,
			guild_id: GUILD,
			author: { id: FRIEND },
			content: '晚餐吃什麼',
		},
	};
	const get = (route, signal) =>
		new Promise((resolve, reject) => {
			asked.push(route);
			if (limitedOnce && route.includes('/members/')) {
				limitedOnce = false;
				reject(
					new Error(
						`discord REST GET ${route} failed: 429 {"message": "You are being rate limited.", "retry_after": 0.3, "global": false}`,
					),
				);
				return;
			}
			const ms = slow && route.endsWith('/roles') ? 3_200 : 30;
			const timer = globalThis.setTimeout(() => resolve(objects[route]), ms);
			signal?.addEventListener(
				'abort',
				() => {
					globalThis.clearTimeout(timer);
					reject(new Error('aborted'));
				},
				{ once: true },
			);
		});
	// 跟 index.js 一样的接法（修后：用 GatewayScopes 给的共用 request；修前不会给）。
	const scopes = new GatewayScopes({
		socket: null,
		bindings: {
			get: (channel) => (channel === CHANNEL ? SESSION : undefined),
			entries: () => [[CHANNEL, SESSION]],
		},
		continuity: new Map(),
		bot: () => BOT,
		request: (route, signal) => get(route, signal),
		destination: (target, signal, request) =>
			discordDestination(
				target,
				BOT,
				request ?? ((route) => get(route, signal)),
			),
		principal: (target, actor, signal, request) =>
			discordDestination(
				target,
				actor,
				request ?? ((route) => get(route, signal)),
			),
	});
	const agent = { id: SESSION };
	const row = {
		actor: FRIEND,
		channel: CHANNEL,
		guild: GUILD,
		bot: BOT,
		owner: null,
		event: '2000000000000000009',
		hash: createHash('sha256').update('晚餐吃什麼').digest('hex'),
		session: SESSION,
	};
	scopes.active.set(agent, { row, scope: 'x', expires: Date.now() + 600_000 });
	const started = Date.now();
	const ok = await scopes.historyCanDeliver(agent, row.event);
	return { ok, asked: asked.length, ms: Date.now() - started };
}
check('第 3 条：送答核对同样的 Discord 查询只问一次', async () => {
	const { ok, asked, ms } = await gatewayCheck({});
	console.log(
		`    一次核对问了 Discord ${asked} 次，${ms} ms，结果 ${ok ? '过' : '没过'}`,
	);
	return [
		...(ok ? [] : ['正常的核对没过（检查本身无效）']),
		...(asked > 5 ? [`一次核对问了 ${asked} 次（频道、身分组重复问）`] : []),
	];
});
check('第 3 条：有一个查询慢到 3.2 秒：核对还是要过', async () => {
	const { ok, ms } = await gatewayCheck({ slow: true });
	console.log(`    慢的那次：${ms} ms，结果 ${ok ? '过' : '没过'}`);
	return ok ? [] : ['一个查询慢到 3.2 秒，整次核对就没过（要等 1.5 秒重来）'];
});
check(
	'第 3 条：成员查询被限流（429、0.3 秒后再试）：核对还是要过',
	async () => {
		const { ok, ms } = await gatewayCheck({ limited: true });
		console.log(`    被限流那次：${ms} ms，结果 ${ok ? '过' : '没过'}`);
		return ok ? [] : ['被限流一次（0.3 秒后就能再问），整次核对就没过'];
	},
);

// ---- 第 4 条：工具已经回过，不再多一句（第 1 轮审查：只略过真的重复，结论照送） ----
check(
	'第 4 条：工具在这个频道回过：最后那段跟工具送过的字一样才略过，有新内容（结论）照送',
	async () => {
		const problems = [];
		const source = readFileSync(path.join(plugin, 'index.js'), 'utf8');
		const loop = source.indexOf(
			'participation.turnNotice(message.channel_id, chunk, naturalTicket)) continue;',
		);
		const send = source.indexOf('if (prepared.text.trim()) {', loop);
		const between = loop >= 0 && send > loop ? source.slice(loop, send) : '';
		if (/participation\.answeredByTool/.test(between))
			problems.push('桥接只要工具送过就略过最后那段文字（结论会被吞掉）');
		if (
			!/participation\.toolTexts\?\.\(message\.channel_id, message\.id\)/.test(
				between,
			) ||
			!/socialRepeatsToolText\(prepared\.text, /.test(between)
		)
			problems.push('桥接没有拿最后那段跟工具送过的字比');
		if (
			!source.includes(
				'participation.recordToolMessage(channelId, messageId, sentId, content)',
			)
		)
			problems.push('记帐没有记下工具送出的字');
		const { NaturalParticipation } = await load(
			plugin,
			'natural-participation.mjs',
		);
		if (typeof NaturalParticipation.prototype.toolTexts !== 'function')
			problems.push('natural-participation 没有 toolTexts');
		const bridge = await load(social, 'bridge.mjs');
		const repeats = bridge.socialRepeatsToolText;
		if (typeof repeats !== 'function')
			problems.push('bridge 没有转出 socialRepeatsToolText');
		else {
			if (repeats('所以結論是：這個月超支 200 元', ['算好了，檔案在這 拿去']))
				problems.push('有新内容的结论被当成重复');
			// 第 3 轮审查：句子中间的标点算数。主人的决定（2026-11-29）：只差空白与全形半形才算一模一样
			// （句尾标点也算数）。第 6 轮：只统一全形英数字与连续空白（全形标点、中文旁的空白都算数）。
			if (!repeats('算好了，檔案在這  拿去 ２', ['算好了，檔案在這 拿去 2']))
				problems.push('一模一样的那句没被当成重复');
		}
		// 工具结果要告诉她：这则就是她这轮的回覆（没有新的话就不用再回）。
		const { discordTools } = await load(social, 'discord-tools.mjs');
		const base = mkdtempSync(path.join(tmpdir(), 'leftovers-send-'));
		try {
			const { runtime, agent } = fakeRuntime({
				root: path.join(base, 'home', 'social-runtime'),
				groupRoot: path.join(base, 'srv', 'discord'),
				discordRest: fakeRest(),
			});
			mkdirSync(runtime.root, { recursive: true });
			mkdirSync(runtime.groupRoot, { recursive: true });
			const tool = discordTools(runtime, async (text) => text).find(
				(row) => row.name === 'discord_send_message',
			);
			const out = await tool.execute(
				{
					channel_id: CHANNEL,
					content: '算好了',
					reply_to: '2000000000000000001',
				},
				{ agent },
			);
			if (!out.ok) problems.push('（前提）送讯失败：' + out.message);
			else {
				if (!/沒有新的話就不用再回文字/.test(out.message))
					problems.push(
						'工具结果没告诉她「这则就是你这轮的回覆，没有新的话不用再回」',
					);
				if (/再回的文字不會送出/.test(out.message))
					problems.push(
						'工具结果还说「再回的文字不会送出」（有新内容其实会送）',
					);
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
		return problems;
	},
);

// ---- 第 7 条：问大小姐（第 2 轮审查，主人 2026-11-29：只能在现在这个频道问、在这里收回答，不跨频道、不开讨论串） ----
const SPACE = '1565277372129747048'; // 「大小姐的小天地」
const ASK = '4000000000000000000';
// 假 Discord：发问、读讯息；answers 是每个频道「她之后说的话」。postFails：发问发不出去（Discord 明确拒绝）。
// 第 3 轮审查：她带着这次发问的编号回答才算，answers 里的「{code}」换成这次发问的编号（修前没有编号，换成空的）。
function ojouRest({ answers = {}, postFails = false } = {}) {
	const asked = [];
	let code = '';
	return {
		asked,
		request: async (method, route, _body, form) => {
			asked.push(`${method} ${route}`);
			if (method === 'GET' && route === '/users/@me') return { id: BOT };
			if (method === 'DELETE') return {};
			if (method === 'POST') {
				if (postFails)
					throw new Error(`discord REST POST ${route} failed: 403 boom`);
				const channel = /^\/channels\/(\d+)\/messages$/.exec(route)?.[1];
				const content = JSON.parse(
					String(form?.get?.('payload_json') ?? '{}'),
				).content;
				code = /#Q[A-Z0-9]{5}/u.exec(String(content ?? ''))?.[0] ?? '';
				return { id: ASK, channel_id: channel, content };
			}
			const read = /^\/channels\/(\d+)\/messages\?after=/.exec(route)?.[1];
			if (method === 'GET' && read)
				return (answers[read] ?? []).map((row) => ({
					...row,
					content: String(row.content).replace('{code}', code),
				}));
			return [];
		},
	};
}
const her = (n, channel, content, ref) => ({
	id: String(BigInt(ASK) + BigInt(n)),
	channel_id: channel,
	author: { id: OJOUSAMA },
	content,
	...(ref
		? { message_reference: { message_id: ref, channel_id: channel } }
		: {}),
});
const someone = (n, channel, content) => ({
	id: String(BigInt(ASK) + BigInt(n)),
	channel_id: channel,
	author: { id: FRIEND },
	content,
});
// 问大小姐的环境：每次拿一份新的 discord-tools（额度是模组里的状态，各情境不互相影响；同一个情境共用）。
let ojouModule = 0;
async function ojouSetup() {
	const { discordTools } = await import(
		pathToFileURL(path.join(social, 'discord-tools.mjs')).href +
			`?ojou=${++ojouModule}`
	);
	const base = mkdtempSync(path.join(tmpdir(), 'leftovers-ojou-'));
	const ask = async (
		rest,
		args = {},
		{ asker = OWNER, channel = CHANNEL } = {},
	) => {
		const { runtime, agent, source } = fakeRuntime({
			root: path.join(base, 'home', 'social-runtime'),
			groupRoot: path.join(base, 'srv', 'discord'),
			discordRest: rest,
			visibility: {
				warm: async () => {},
				warmChannel: async () => {},
				isPublic: () => true,
			},
		});
		runtime.sourceForTurn = () =>
			channel ? { ...source, channelId: channel, authorId: asker } : undefined;
		mkdirSync(runtime.root, { recursive: true });
		mkdirSync(runtime.groupRoot, { recursive: true });
		const image = path.join(runtime.groupRoot, 'dog.png');
		writeFileSync(image, PNG);
		const tool = discordTools(runtime, async (text) => text).find(
			(row) => row.name === 'discord_ask_ojousama',
		);
		return tool.execute({ image, question: '這是什麼狗', ...args }, { agent });
	};
	return { ask, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
// 等她回答要好几轮 3 秒：时钟换成假的（每次 sleep 就往前拨），不用真的等。
function fakeClock() {
	let now = Date.now();
	const realSetTimeout = globalThis.setTimeout;
	mock.method(Date, 'now', () => now);
	mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
		now += Number(ms) || 0;
		return realSetTimeout(fn, 0, ...args);
	});
}
const posts = (rest) =>
	rest.asked.filter((row) => /^POST .*\/messages$/.test(row));
check(
	'第 7 条（第 2 轮审查）：问大小姐只能在现在这个频道问、在这里收回答（不跨频道、不开讨论串）；回答要绑这次发问',
	async () => {
		const problems = [];
		fakeClock();
		const { ask, cleanup } = await ojouSetup();
		try {
			// 1. 不填 channel_id：在现在这个频道问，不去她的小天地、不开讨论串。
			{
				const rest = ojouRest({
					answers: { [CHANNEL]: [her(1, CHANNEL, '那是一隻柴犬 {code}')] },
				});
				const out = await ask(rest, {}, { asker: '1000000000000000021' });
				if (!out.ok || !out.message.includes('柴犬'))
					problems.push(
						'在这个频道问，她的回答没收到：' + String(out.message ?? ''),
					);
				if (!rest.asked.includes(`POST /channels/${CHANNEL}/messages`))
					problems.push('没填 channel_id：发问没有发在现在这个频道');
				if (rest.asked.some((row) => row.includes(SPACE)))
					problems.push(
						'没填 channel_id：跑去「大小姐的小天地」问了（跨频道）',
					);
				if (rest.asked.some((row) => row.includes('/threads')))
					problems.push('开了讨论串（主人说不开）');
			}
			// 2. 填她的小天地或别的频道：不能问，什么都不发。
			for (const [label, where] of [
				['大小姐的小天地', SPACE],
				['别的频道', OTHER],
			]) {
				const rest = ojouRest({
					answers: { [where]: [her(1, where, 'PRIVATE-x')] },
				});
				const out = await ask(
					rest,
					{ channel_id: where },
					{ asker: '1000000000000000022' },
				);
				if (out.ok) problems.push(`可以到${label}问她（跨频道传话）`);
				if (posts(rest).length)
					problems.push(`到${label}问被拒，却还是发了讯息`);
			}
			// 3. 没有「现在这个频道」（心跳等）：不能问。
			{
				const rest = ojouRest();
				const out = await ask(
					rest,
					{ channel_id: SPACE },
					{ channel: undefined, asker: '1000000000000000023' },
				);
				if (out.ok || posts(rest).length)
					problems.push('没有现在这个频道（心跳）也问了');
			}
			// 4. 发问之后有人插话，她接着说的（没挂回覆）不算这次的回答。
			{
				const rest = ojouRest({
					answers: {
						[CHANNEL]: [
							someone(1, CHANNEL, '欸你們看這個'),
							her(2, CHANNEL, 'PRIVATE-after-interjection'),
						],
					},
				});
				const out = await ask(
					rest,
					{ channel_id: CHANNEL },
					{ asker: '1000000000000000024' },
				);
				if (out.message?.includes('PRIVATE'))
					problems.push('中间有人插话，她之后没挂回覆的话还是被当成回答');
				if (out.ok && !/大小姐還沒回|大小姐还没回/.test(out.message))
					problems.push('绑不上时没有告诉她「大小姐还没回」');
			}
			// 5. 有人插话，但她挂回覆指着这次发问：收那一则。
			{
				const rest = ojouRest({
					answers: {
						[CHANNEL]: [
							someone(1, CHANNEL, '欸你們看這個'),
							her(2, CHANNEL, '是柴犬喔', ASK),
						],
					},
				});
				const out = await ask(
					rest,
					{ channel_id: CHANNEL },
					{ asker: '1000000000000000025' },
				);
				if (!out.ok || !out.message.includes('柴犬'))
					problems.push(
						'她挂回覆回答了，却没收到：' + String(out.message ?? ''),
					);
			}
		} finally {
			mock.restoreAll();
			cleanup();
		}
		// 6. 读回来的讯息说是别的频道的（来源对不上）：不收（新的一份模组，额度另算）。
		fakeClock();
		const fresh = await ojouSetup();
		try {
			const rest = ojouRest({
				answers: { [CHANNEL]: [her(1, SPACE, 'PRIVATE-wrong-source')] },
			});
			const out = await fresh.ask(rest);
			if (out.message?.includes('PRIVATE'))
				problems.push('读回来的讯息来源不是这个频道，还是收了');
		} finally {
			mock.restoreAll();
			fresh.cleanup();
		}
		return problems;
	},
);

check(
	'第 7 条（第 2 轮审查）：额度发问前同步预留（每小时全部、同一个人），同时只能有一个发问在等',
	async () => {
		const problems = [];
		fakeClock();
		const answered = () =>
			ojouRest({
				answers: { [CHANNEL]: [her(1, CHANNEL, '那是一隻柴犬 {code}')] },
			});
		try {
			// 1. 同时叫两次：第二次马上拒绝（上一个还在等），只发一则。
			{
				const { ask, cleanup } = await ojouSetup();
				const rest = answered();
				const [first, second] = await Promise.all([
					ask(rest, {}, { asker: FRIEND }),
					ask(rest, {}, { asker: OWNER }),
				]);
				if (!first.ok) problems.push('（前提）第一次没问到：' + first.message);
				if (second.ok) problems.push('同时叫两次，两次都问了（会洗版）');
				else if (!/還在等|还在等/.test(second.message))
					problems.push('第二次被拒，但没说是上一个还在等：' + second.message);
				if (posts(rest).length !== 1)
					problems.push(`同时叫两次：发了 ${posts(rest).length} 则发问`);
				cleanup();
			}
			// 2. 同一个人一小时内一直叫：第 3 次就不问；换个人还可以。
			{
				const { ask, cleanup } = await ojouSetup();
				const rest = answered();
				const got = [];
				for (let i = 0; i < 3; i++)
					got.push(await ask(rest, {}, { asker: FRIEND }));
				if (!got[0].ok || !got[1].ok) problems.push('（前提）前两次要问得到');
				if (got[2].ok)
					problems.push('同一个人一小时内叫第 3 次还是去问了（一直叫会洗版）');
				const otherPerson = await ask(rest, {}, { asker: OWNER });
				if (!otherPerson.ok)
					problems.push('换个人请她问，也被挡下：' + otherPerson.message);
				cleanup();
			}
			// 3. 发问发不出去：预留的额度还回去，之后照样能问。
			{
				const { ask, cleanup } = await ojouSetup();
				const failing = ojouRest({ postFails: true });
				for (let i = 0; i < 3; i++) await ask(failing, {}, { asker: FRIEND });
				const out = await ask(answered(), {}, { asker: FRIEND });
				if (!out.ok)
					problems.push('发不出去的几次也算进额度了：' + out.message);
				cleanup();
			}
			// 4. 每小时全部最多 5 次（不同的人）。
			{
				const { ask, cleanup } = await ojouSetup();
				const rest = answered();
				const out = [];
				for (let i = 0; i < 6; i++)
					out.push(
						await ask(
							rest,
							{},
							{ asker: String(1000000000000000031n + BigInt(i)) },
						),
					);
				if (out.slice(0, 5).some((row) => !row.ok))
					problems.push('（前提）前 5 次要问得到');
				if (out[5].ok) problems.push('一小时问了第 6 次');
				cleanup();
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

// ---- 第 8 条：群聊列频道（第 1 轮审查：用当次 REST 的权限，不用旧快取放行；分类自己验证） ----
check(
	'第 8 条：群聊里 discord_list_channels 只列这里的人看得到的频道（照当次 REST 的权限，不照旧快取）',
	async () => {
		const problems = [];
		const { discordTools } = await load(social, 'discord-tools.mjs');
		const base = mkdtempSync(path.join(tmpdir(), 'leftovers-list-'));
		const deny = [{ id: GUILD, type: 0, allow: '0', deny: String(VIEW) }];
		const open = [
			{ id: GUILD, type: 0, allow: String(VIEW | HISTORY), deny: '0' },
		];
		try {
			const rest = fakeRest();
			rest.request = async (_method, route) =>
				route === `/guilds/${GUILD}`
					? {
							id: GUILD,
							roles: [{ id: GUILD, permissions: String(VIEW | HISTORY) }],
						}
					: route === `/guilds/${GUILD}/channels`
						? [
								{
									id: '10',
									name: 'Text',
									type: 4,
									parent_id: null,
									permission_overwrites: [],
								},
								{
									id: CHANNEL,
									name: 'here',
									type: 0,
									parent_id: '10',
									permission_overwrites: deny,
								},
								{
									id: '12',
									name: 'general',
									type: 0,
									parent_id: '10',
									permission_overwrites: [],
								},
								{
									id: '13',
									name: 'PRIVATE-just-hidden',
									type: 0,
									parent_id: '10',
									topic: 'PRIVATE-new-topic',
									permission_overwrites: deny,
								},
								{
									id: '20',
									name: 'PRIVATE-category',
									type: 4,
									parent_id: null,
									permission_overwrites: deny,
								},
								{
									id: '21',
									name: 'open-child',
									type: 0,
									parent_id: '20',
									permission_overwrites: open,
								},
							]
						: [];
			let invalidated = 0;
			const { runtime, agent } = fakeRuntime({
				root: path.join(base, 'home', 'social-runtime'),
				groupRoot: path.join(base, 'srv', 'discord'),
				discordRest: rest,
				// 旧快取：13 刚改成不公开、闸道事件还没到，快取还说公开；分类 20 也说公开。
				visibility: {
					warm: async () => {},
					isPublic: (id) => ['12', '13', '20', '21'].includes(id),
					invalidate: () => invalidated++,
				},
			});
			mkdirSync(runtime.root, { recursive: true });
			const tool = discordTools(runtime, async (text) => text).find(
				(row) => row.name === 'discord_list_channels',
			);
			const out = await tool.execute({}, { agent });
			if (!out.ok) problems.push('（前提）列频道失败：' + out.message);
			else {
				if (/PRIVATE/.test(out.message))
					problems.push(
						'群聊里列出了不公开频道（或分类）的名字或主题（照旧快取放行）',
					);
				if (
					!['general', 'here', 'open-child'].every((name) =>
						out.message.includes(name),
					)
				)
					problems.push('（前提）公开的频道与这个频道要列出来');
				if (!invalidated)
					problems.push('当次 REST 跟快取对不上，没有作废那个服务器的快取');
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
		return problems;
	},
);

check(
	'第 8 条（第 2 轮审查）：列出来的频道上层分类不公开，parent_id 要遮掉；只有分类跟快取对不上也要作废快取',
	async () => {
		const problems = [];
		const { discordTools } = await load(social, 'discord-tools.mjs');
		const base = mkdtempSync(path.join(tmpdir(), 'leftovers-list2-'));
		const deny = [{ id: GUILD, type: 0, allow: '0', deny: String(VIEW) }];
		const open = [
			{ id: GUILD, type: 0, allow: String(VIEW | HISTORY), deny: '0' },
		];
		const HIDDEN_CATEGORY = '7700000000000000020';
		try {
			const rest = fakeRest();
			rest.request = async (_method, route) =>
				route === `/guilds/${GUILD}`
					? {
							id: GUILD,
							roles: [{ id: GUILD, permissions: String(VIEW | HISTORY) }],
						}
					: route === `/guilds/${GUILD}/channels`
						? [
								{
									id: HIDDEN_CATEGORY,
									name: 'PRIVATE-category',
									type: 4,
									parent_id: null,
									permission_overwrites: deny,
								},
								{
									id: '21',
									name: 'open-child',
									type: 0,
									parent_id: HIDDEN_CATEGORY,
									permission_overwrites: open,
								},
							]
						: [];
			let invalidated = 0;
			const { runtime, agent } = fakeRuntime({
				root: path.join(base, 'home', 'social-runtime'),
				groupRoot: path.join(base, 'srv', 'discord'),
				discordRest: rest,
				// 快取：频道 21 对得上（公开）；只有分类（当次不公开）快取还说公开。
				visibility: {
					warm: async () => {},
					isPublic: (id) => ['21', HIDDEN_CATEGORY].includes(id),
					invalidate: () => invalidated++,
				},
			});
			mkdirSync(runtime.root, { recursive: true });
			const tool = discordTools(runtime, async (text) => text).find(
				(row) => row.name === 'discord_list_channels',
			);
			const out = await tool.execute({}, { agent });
			if (!out.ok) problems.push('（前提）列频道失败：' + out.message);
			else {
				if (!out.message.includes('open-child'))
					problems.push('（前提）公开的频道要列出来');
				if (out.message.includes(HIDDEN_CATEGORY))
					problems.push('列出来的频道带着不公开分类的 id（parent_id）');
				if (!invalidated)
					problems.push('只有分类跟快取对不上，没有作废那个服务器的快取');
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
		return problems;
	},
);

// ---- 第 9 条：桥接附件只开一次 ----
check(
	'第 9 条：桥接附件（回话里的档案标记）：检查完到读之间档名被换成捷径，送出去的还是检查过的那个档',
	async () => {
		const problems = [];
		const source = readFileSync(path.join(plugin, 'index.js'), 'utf8');
		const start = source.indexOf('async collectUploads(agentCwd, paths) {');
		if (start < 0) return ['找不到 collectUploads'];
		let depth = 0;
		let end = start;
		for (let i = source.indexOf('{', start); i < source.length; i++) {
			if (source[i] === '{') depth++;
			else if (source[i] === '}' && --depth === 0) {
				end = i + 1;
				break;
			}
		}
		const method = source.slice(start, end);
		const base = mkdtempSync(path.join(tmpdir(), 'leftovers-upload-'));
		try {
			const cwd = path.join(base, 'srv');
			mkdirSync(cwd);
			const file = path.join(cwd, 'drawing.png');
			writeFileSync(file, 'PNG-the-drawing');
			const secret = path.join(base, 'person-card.md');
			writeFileSync(secret, 'PRIVATE-person-card');
			let swapped = false;
			const swap = () => {
				if (swapped) return;
				unlinkSync(file);
				symlinkSync(secret, file);
				swapped = true;
			};
			// 修前：realpath 核对完就换；修后：readInside 核对工作区（realpathSync 工作区）时就换。
			const realpathOriginal = fs.realpathSync;
			mock.method(fs, 'realpathSync', (value, ...rest) => {
				const real = realpathOriginal(value, ...rest);
				if (
					String(value) === cwd ||
					String(value) === fs.realpathSync.native?.(cwd)
				)
					swap();
				return real;
			});
			syncBuiltinESMExports();
			const { socialReadInside } = await load(social, 'bridge.mjs').catch(
				() => ({}),
			);
			const scope = {
				realpath: async (value) => {
					const real = await fsp.realpath(value);
					if (String(value) === file) swap();
					return real;
				},
				stat: fsp.stat,
				readFile: fsp.readFile,
				basename: path.basename,
				isPathUnder: (child, parent) => child.startsWith(parent + path.sep),
				socialReadInside,
			};
			const Klass = new Function(
				...Object.keys(scope),
				`return class { ${method} }`,
			)(...Object.values(scope));
			const bridge = Object.assign(new Klass(), {
				config: { uploadRoots: [], maxUploadBytes: 8_000_000 },
			});
			const out = await bridge.collectUploads(cwd, [file]);
			mock.restoreAll();
			syncBuiltinESMExports();
			if (!swapped) problems.push('（前提）测试没有真的换掉档名');
			const sent = out.files.map((row) => Buffer.from(row.data).toString());
			if (sent.some((text) => text.includes('PRIVATE')))
				problems.push('送出去的是换进来的档（工作区外面的人物卡）');
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
			rmSync(base, { recursive: true, force: true });
		}
		return problems;
	},
	!LINUX && '要 Linux（捷径与 /proc/self/fd）',
);

let failed = 0;
for (const { name, run, skip } of checks) {
	if (values.only && !name.includes(values.only)) continue;
	if (skip) {
		console.log(`\n﹣ ${name}（跳过：${skip}）`);
		continue;
	}
	let problems;
	try {
		problems = await run();
	} catch (error) {
		problems = [`检查本身出错：${String(error?.stack ?? error).slice(0, 300)}`];
	}
	failed += problems.length ? 1 : 0;
	console.log(`\n${problems.length ? '✖' : '✔'} ${name}`);
	for (const problem of problems) console.log(`    问题：${problem}`);
}
console.log(failed ? `\n结果：${failed} 项失败` : '\n结果：全部通过');
process.exit(failed ? 1 : 0);
