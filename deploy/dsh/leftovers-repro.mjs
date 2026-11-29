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

// ---- 第 4 条：工具已经回过，不再多一句 ----
check(
	'第 4 条：在这个频道用 discord_send_message 回过了，桥接略过最后那段文字',
	async () => {
		const problems = [];
		const source = readFileSync(path.join(plugin, 'index.js'), 'utf8');
		const loop = source.indexOf(
			'participation.turnNotice(message.channel_id, chunk, naturalTicket)) continue;',
		);
		const send = source.indexOf('if (prepared.text.trim()) {', loop);
		const between = loop >= 0 && send > loop ? source.slice(loop, send) : '';
		if (
			!/participation\.answeredByTool\??\.?\(message\.channel_id, message\.id\)[\s\S]*continue;/.test(
				between,
			)
		)
			problems.push('桥接送文字之前没有看「工具是不是已经在这个频道回过」');
		const { NaturalParticipation } = await load(
			plugin,
			'natural-participation.mjs',
		);
		if (typeof NaturalParticipation.prototype.answeredByTool !== 'function')
			problems.push('natural-participation 没有 answeredByTool');
		// 工具结果要告诉她：这则就是她这轮的回覆。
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
			else if (!/不用再另外回文字/.test(out.message))
				problems.push('工具结果没告诉她「这则就是你这轮的回覆，不用再回文字」');
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
		return problems;
	},
);

// ---- 第 7 条：问大小姐只收这次发问的回覆 ----
check(
	'第 7 条：不公开的频道问大小姐：只收紧接着发问的回覆，有人插话以后的不收；也不能到别的频道问',
	async () => {
		const problems = [];
		const { discordTools } = await load(social, 'discord-tools.mjs');
		const base = mkdtempSync(path.join(tmpdir(), 'leftovers-ojou-'));
		try {
			const rest = fakeRest();
			let ask;
			rest.request = async (method, route, body, form) => {
				if (method === 'GET' && route === '/users/@me') return { id: BOT };
				if (method === 'POST') {
					ask = '4000000000000000000';
					return {
						id: ask,
						content: JSON.parse(String(form?.get?.('payload_json') ?? '{}'))
							.content,
					};
				}
				if (
					method === 'GET' &&
					route.startsWith(`/channels/${CHANNEL}/messages?after=`)
				)
					return [
						{
							id: '4000000000000000003',
							author: { id: OJOUSAMA },
							content: 'PRIVATE-later-unrelated',
						},
						{
							id: '4000000000000000002',
							author: { id: FRIEND },
							content: 'PRIVATE-human',
						},
						{
							id: '4000000000000000001',
							author: { id: OJOUSAMA },
							content: '那是一隻柴犬',
						},
					];
				return [];
			};
			const { runtime, agent } = fakeRuntime({
				root: path.join(base, 'home', 'social-runtime'),
				groupRoot: path.join(base, 'srv', 'discord'),
				discordRest: rest,
				visibility: { warmChannel: async () => {}, isPublic: () => false },
			});
			mkdirSync(runtime.root, { recursive: true });
			mkdirSync(runtime.groupRoot, { recursive: true });
			const image = path.join(runtime.groupRoot, 'dog.png');
			writeFileSync(image, PNG);
			const tool = discordTools(runtime, async (text) => text).find(
				(row) => row.name === 'discord_ask_ojousama',
			);
			const out = await tool.execute(
				{ image, question: '這是什麼狗', channel_id: CHANNEL },
				{ agent },
			);
			if (!out.ok) problems.push('（前提）问大小姐失败：' + out.message);
			else {
				if (!out.message.includes('柴犬'))
					problems.push('（前提）没收到她的回答');
				if (out.message.includes('PRIVATE'))
					problems.push(
						'不公开的频道里，收进了跟这次发问无关的讯息（有人插话以后她说的）',
					);
			}
			const elsewhere = await tool.execute(
				{ image, question: '這是什麼狗', channel_id: OTHER },
				{ agent },
			);
			if (elsewhere.ok)
				problems.push('可以到别的频道（不是这里也不是她的小天地）问她');
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
		return problems;
	},
);

// ---- 第 8 条：群聊列频道 ----
check(
	'第 8 条：群聊里 discord_list_channels 只列这里的人看得到的频道',
	async () => {
		const problems = [];
		const { discordTools } = await load(social, 'discord-tools.mjs');
		const base = mkdtempSync(path.join(tmpdir(), 'leftovers-list-'));
		try {
			const rest = fakeRest();
			rest.request = async (method, route) =>
				route === `/guilds/${GUILD}/channels`
					? [
							{ id: '10', name: 'Text', type: 4, parent_id: null },
							{ id: CHANNEL, name: 'here', type: 0, parent_id: '10' },
							{ id: '12', name: 'general', type: 0, parent_id: '10' },
							{
								id: '13',
								name: 'staff-only',
								type: 0,
								parent_id: '20',
								topic: 'PRIVATE-topic',
							},
							{ id: '20', name: 'PRIVATE-category', type: 4, parent_id: null },
						]
					: [];
			const { runtime, agent } = fakeRuntime({
				root: path.join(base, 'home', 'social-runtime'),
				groupRoot: path.join(base, 'srv', 'discord'),
				discordRest: rest,
				visibility: { warm: async () => {}, isPublic: (id) => id === '12' },
			});
			mkdirSync(runtime.root, { recursive: true });
			const tool = discordTools(runtime, async (text) => text).find(
				(row) => row.name === 'discord_list_channels',
			);
			const out = await tool.execute({}, { agent });
			if (!out.ok) problems.push('（前提）列频道失败：' + out.message);
			else {
				if (/staff-only|PRIVATE/.test(out.message))
					problems.push('群聊里列出了不公开频道的名字或主题');
				if (!out.message.includes('general') || !out.message.includes('here'))
					problems.push('（前提）公开的频道与这个频道要列出来');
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
