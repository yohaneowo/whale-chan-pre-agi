// #86 第 3 轮审查（主人 2026-11-29 的决定）：发讯息的共同出口一律不准叫大小姐，只有专用的 discord_ask_ojousama 可以。
// 直接拿 release 副本里的档案来跑，Discord 与时钟都是假的，不连网路、不发任何真讯息。
// 修前（leftovers-779af54 副本＝现行 release）每一项都要失败，修后（port_ojou_gate.py stage 做出来的副本）都要通过。
//
//   node deploy/dsh/ojou-gate-repro.mjs --release <副本的 web/node_modules> [--only 关键字]
import console from 'node:console';
import { Buffer } from 'node:buffer';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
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
const url = (file, query = '') =>
	pathToFileURL(path.join(social, file)).href + query;

const BOT = '1000000000000000001';
const OWNER = '1000000000000000002';
const CHANNEL = '1000000000000000003';
const GUILD = '1000000000000000004';
const FRIEND = '1000000000000000006';
const FORUM = '1000000000000000007';
const SOURCE = '2000000000000000001';
const OJOUSAMA = '1565256739425751070';
const HER_ROLE = '5000000000000000001';
const HER_MSG = '3000000000000000009';
const MINE = '3000000000000000010';
const ASK = '4000000000000000000';
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
);

const tg = await import(url('turn-guard.mjs'));
// 桥接的接法（index.js）：修后 DiscordRest 一建好就包上关卡；修前没有关卡，原样。
const gate = tg.guardOjousamaRest ?? ((rest) => rest);

// 假 Discord：记下送了什么（发问的编号从内容抓出来，answers 里的「{code}」换成这次的编号）。
function fakeDiscord({ answers = [], failPosts = [], history = [] } = {}) {
	const posts = [];
	let code = '';
	return {
		posts,
		request: async (method, route, body, form) => {
			if (method === 'GET') {
				if (route === '/users/@me') return { id: BOT };
				if (route === `/channels/${CHANNEL}`)
					return { id: CHANNEL, guild_id: GUILD, type: 0 };
				if (route === `/channels/${FORUM}`)
					return { id: FORUM, guild_id: GUILD, type: 15 };
				if (route === `/guilds/${GUILD}/members/${OJOUSAMA}`)
					return { roles: [HER_ROLE] };
				if (route === `/channels/${CHANNEL}/messages/${HER_MSG}`)
					return {
						id: HER_MSG,
						channel_id: CHANNEL,
						author: { id: OJOUSAMA, bot: true },
					};
				if (route === `/channels/${CHANNEL}/messages/${MINE}`)
					return {
						id: MINE,
						channel_id: CHANNEL,
						author: { id: BOT, bot: true },
					};
				if (route.startsWith(`/channels/${CHANNEL}/messages?after=`))
					return answers.map((row) => ({
						...row,
						content: row.content.replace('{code}', code),
					}));
				if (route.startsWith(`/channels/${CHANNEL}/messages?limit=`))
					return history;
				return [];
			}
			const payload = form
				? JSON.parse(String(form.get('payload_json')))
				: (body ?? {});
			posts.push({ method, route, payload });
			code = /#Q[A-Z0-9]{5}/u.exec(String(payload.content ?? ''))?.[0] ?? code;
			if (failPosts.length) throw failPosts.shift();
			if (route === '/users/@me/channels') return { id: '6000000000000000001' };
			return {
				id: route.endsWith('/messages') ? ASK : '7000000000000000001',
				channel_id: /^\/channels\/(\d+)/u.exec(route)?.[1],
				content: payload.content ?? '',
				name: payload.name,
			};
		},
	};
}

// 送出去的有没有一则会叫到她（照她那边 AstrBot 的条件看）。
function triggers(post) {
	const texts = [
		post.payload?.content,
		post.payload?.name,
		post.payload?.message?.content,
	].filter((text) => typeof text === 'string');
	return (
		texts.some((text) =>
			new RegExp(`<@!?${OJOUSAMA}>|<@&${HER_ROLE}>`).test(text),
		) ||
		[post.payload?.content, post.payload?.message?.content].some(
			(text) => typeof text === 'string' && /^\s*\//u.test(text),
		) ||
		post.payload?.message_reference?.message_id === HER_MSG ||
		(post.route === '/users/@me/channels' &&
			post.payload?.recipient_id === OJOUSAMA)
	);
}

let fresh = 0;
async function setup(discord) {
	// 每次拿一份新的 discord-tools（额度是模组里的状态）；turn-guard 共用同一份（关卡的许可要对得上）。
	const { discordTools } = await import(
		url('discord-tools.mjs', `?gate=${++fresh}`)
	);
	const base = mkdtempSync(path.join(tmpdir(), 'ojou-gate-'));
	const source = {
		channelId: CHANNEL,
		guildId: GUILD,
		messageId: SOURCE,
		authorId: OWNER,
		authorName: '站長',
		owner: true,
	};
	const agent = {
		id: 'session-x',
		session: {
			id: 'session-x',
			header: { cwd: '/srv/dsh/discord' },
			snapshotEvents: () => [],
		},
	};
	const runtime = {
		root: path.join(base, 'home', 'social-runtime'),
		groupRoot: path.join(base, 'srv', 'discord'),
		sourceForTurn: () => source,
		turns: new Map([[agent.id, source]]),
		ingress: new Map([[SOURCE, source]]),
		ctx: { get: () => undefined },
		isGroup: () => true,
		visibility: {
			warm: async () => {},
			warmChannel: async () => {},
			isPublic: () => true,
		},
		// 隐私关卡另外测：这里全部放行，只看大小姐的话有没有被拿掉。
		discordReadable: async (_agent, _channel, messages) =>
			messages.map((message) => ({ message, from: '' })),
		discordRest: tg.trackSocialSends(gate(discord), () => {}),
	};
	mkdirSync(runtime.root, { recursive: true });
	mkdirSync(runtime.groupRoot, { recursive: true });
	const image = path.join(runtime.groupRoot, 'dog.png');
	writeFileSync(image, PNG);
	const tools = discordTools(runtime, async (text) => text);
	// 跟 index.mjs 注册工具时一样：执行一开始记下送讯来源。
	const call = (name, args) =>
		tg
			.socialSendOriginTool(
				tools.find((row) => row.name === name),
				() => ({ sessionId: agent.id, channelId: CHANNEL, messageId: SOURCE }),
			)
			.execute(args, { agent });
	return {
		call,
		image,
		runtime,
		agent,
		cleanup: () => rmSync(base, { recursive: true, force: true }),
	};
}

function fakeClock() {
	let now = Date.now();
	const realSetTimeout = globalThis.setTimeout;
	mock.method(Date, 'now', () => now);
	mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
		now += Number(ms) || 0;
		return realSetTimeout(fn, 0, ...args);
	});
}
const her = (n, content, ref) => ({
	id: String(BigInt(ASK) + BigInt(n)),
	channel_id: CHANNEL,
	author: { id: OJOUSAMA, bot: true },
	content,
	...(ref
		? { message_reference: { message_id: ref, channel_id: CHANNEL } }
		: {}),
});

const checks = [];
const check = (name, run) => checks.push({ name, run });

check(
	'第 3 轮审查：一般发讯息、开讨论串、改讯息、私讯都叫不到大小姐（@ 她、她的身分组、回覆她、「/」开头、私讯她都挡下，告诉她用专用工具）',
	async () => {
		const problems = [];
		const cases = [
			[
				'@ 她',
				'discord_send_message',
				{ channel_id: CHANNEL, content: `<@${OJOUSAMA}> 這是什麼` },
			],
			[
				'@! 她',
				'discord_send_message',
				{ channel_id: CHANNEL, content: `看這個 <@!${OJOUSAMA}>` },
			],
			[
				'「/」开头',
				'discord_send_message',
				{ channel_id: CHANNEL, content: '/ask 這是什麼' },
			],
			[
				'回覆她',
				'discord_send_message',
				{ channel_id: CHANNEL, content: '你說呢', reply_to: HER_MSG },
			],
			[
				'她的身分组',
				'discord_send_message',
				{ channel_id: CHANNEL, content: `<@&${HER_ROLE}> 看一下` },
			],
			[
				'附件说明',
				'discord_send_message',
				{
					channel_id: CHANNEL,
					content: `<@${OJOUSAMA}> 這張`,
					files: ['IMAGE'],
				},
			],
			[
				'讨论串里第一句',
				'discord_create_thread',
				{ channel_id: CHANNEL, name: '狗', content: `<@${OJOUSAMA}> 這是什麼` },
			],
			[
				'论坛帖',
				'discord_create_thread',
				{ channel_id: FORUM, name: '狗', content: '/ask 這是什麼' },
			],
			[
				'讨论串名称',
				'discord_create_thread',
				{ channel_id: CHANNEL, name: `問 <@${OJOUSAMA}>` },
			],
			[
				'从讯息开讨论串',
				'discord_create_thread',
				{ channel_id: CHANNEL, name: `<@${OJOUSAMA}>`, message_id: MINE },
			],
			[
				'改讯息',
				'discord_edit_message',
				{
					channel_id: CHANNEL,
					message_id: MINE,
					content: `<@${OJOUSAMA}> 改一下`,
				},
			],
			['私讯她', 'discord_dm', { user_id: OJOUSAMA, content: '嗨' }],
		];
		for (const [label, name, raw] of cases) {
			const discord = fakeDiscord();
			const env = await setup(discord);
			try {
				const args = raw.files ? { ...raw, files: [env.image] } : raw;
				const out = await env.call(name, args);
				if (discord.posts.some(triggers))
					problems.push(`${label}：送出了会叫到大小姐的讯息`);
				else if (out.ok) problems.push(`${label}：工具说成功了（应该挡下）`);
				if (!out.ok && !String(out.message).includes('discord_ask_ojousama'))
					problems.push(
						`${label}：被挡下但没告诉她要用专用工具：${String(out.message).slice(0, 80)}`,
					);
			} finally {
				env.cleanup();
			}
		}
		// 叫不到她的照送。
		const discord = fakeDiscord();
		const env = await setup(discord);
		try {
			const out = await env.call('discord_send_message', {
				channel_id: CHANNEL,
				content: '普通的一句話 a/b',
			});
			if (!out.ok) problems.push('普通的话也被挡下：' + out.message);
		} finally {
			env.cleanup();
		}
		return problems;
	},
);

check(
	'第 3 轮审查：桥接自己的回话也过同一道关卡（DiscordRest 一建好就包上），改写成叫不到她',
	async () => {
		const problems = [];
		const index = readFileSync(path.join(plugin, 'index.js'), 'utf8');
		if (!/rest = guardOjousamaRest\(new DiscordRest\(/u.test(index))
			problems.push(
				'index.js 建 DiscordRest 时没有包上关卡（桥接自己的回话不经过）',
			);
		const discord = fakeDiscord();
		const rest = gate(discord);
		await rest.request('POST', `/channels/${CHANNEL}/messages`, {
			content: '/笑死',
			allowed_mentions: { parse: [] },
		});
		await rest.request('POST', `/channels/${CHANNEL}/messages`, {
			content: `<@${OJOUSAMA}> 你看`,
			allowed_mentions: { parse: [] },
		});
		if (discord.posts.some(triggers))
			problems.push('桥接送出了会叫到大小姐的回话（「/」开头或 @ 她）');
		return problems;
	},
);

check(
	'第 3 轮审查：专用工具照样问得到；回答只收精确回覆或带着这次编号的（旧答案不算）',
	async () => {
		const problems = [];
		fakeClock();
		try {
			const run = async (answers) => {
				const discord = fakeDiscord({ answers });
				const env = await setup(discord);
				try {
					const out = await env.call('discord_ask_ojousama', {
						image: env.image,
						question: '這是什麼狗',
					});
					return { out, discord };
				} finally {
					env.cleanup();
				}
			};
			// 1. 上一次逾时以后才来的旧答案（没挂回覆、没有这次的编号）＋这次带编号的回答。
			{
				const { out, discord } = await run([
					her(1, 'PRIVATE-stale 那是狐狸'),
					her(2, '那是柴犬喔 {code}'),
				]);
				if (
					!discord.posts.some(
						(row) => row.route === `/channels/${CHANNEL}/messages`,
					)
				)
					problems.push('专用工具的发问没送出去（关卡挡到专用工具了）');
				if (out.message?.includes('PRIVATE'))
					problems.push('上一次的旧答案（没挂回覆、没编号）被算成这次的');
				if (!out.message?.includes('柴犬'))
					problems.push(
						'带着这次编号的回答没收到：' + String(out.message).slice(0, 120),
					);
				if (/#Q[A-Z0-9]{5}/u.test(out.message ?? ''))
					problems.push('交回去的话没拿掉编号');
			}
			// 2. 只有旧答案：不算回答。
			{
				const { out } = await run([her(1, 'PRIVATE-stale 那是狐狸')]);
				if (out.message?.includes('PRIVATE'))
					problems.push('只有旧答案时，旧答案被当成这次的回答');
			}
			// 3. 精确回覆（挂回覆指着这次发问）：收。
			{
				const { out } = await run([her(1, '是柴犬', ASK)]);
				if (!out.ok || !out.message.includes('柴犬'))
					problems.push('精确回覆没收到：' + String(out.message).slice(0, 120));
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

check(
	'第 3 轮审查：读讯息工具读不到大小姐的话（她的回答只能透过专用工具拿到）',
	async () => {
		const problems = [];
		const discord = fakeDiscord({
			history: [
				her(2, 'PRIVATE-her-answer 那是柴犬'),
				{
					id: '4000000000000000001',
					channel_id: CHANNEL,
					author: { id: FRIEND },
					content: '笑死',
				},
			],
		});
		const env = await setup(discord);
		try {
			const out = await env.call('discord_read_messages', {
				channel_id: CHANNEL,
			});
			if (String(out.message).includes('PRIVATE'))
				problems.push('discord_read_messages 读回了大小姐的话');
			if (!String(out.message).includes('笑死'))
				problems.push(
					'（前提）别人的话要读得到：' + String(out.message).slice(0, 120),
				);
		} finally {
			env.cleanup();
		}
		return problems;
	},
);

check('第 3 轮审查：翻聊天纪录（chat_search）也不收大小姐的话', async () => {
	const problems = [];
	const { chatTools } = await import(url('chat-tools.mjs'));
	const rows = [
		{
			id: '4000000000000000002',
			channel_id: CHANNEL,
			scope: 'group',
			author: 'Claude大小姐',
			author_id: OJOUSAMA,
			bot: true,
			content: 'PRIVATE-archived 那是柴犬',
			t: new Date().toISOString(),
		},
		{
			id: '4000000000000000003',
			channel_id: CHANNEL,
			scope: 'group',
			author: '阿明',
			author_id: FRIEND,
			content: '那是柴犬嗎',
			t: new Date().toISOString(),
		},
	];
	const runtime = {
		archive: { search: () => rows, around: () => rows },
		isGroup: () => true,
		channelLabel: async () => ({ channel: '魚缸' }),
	};
	const tools = chatTools(runtime);
	for (const [name, args] of [
		['chat_search', { query: '柴犬', author: 'Claude大小姐' }],
		['chat_open', { message_id: '4000000000000000002' }],
	]) {
		const out = await tools
			.find((row) => row.name === name)
			.execute(args, { agent: {} });
		if (String(out.message).includes('PRIVATE'))
			problems.push(`${name} 读回了大小姐的话`);
	}
	return problems;
});

check(
	'第 3 轮审查：发问没收到确认时用同一个 nonce 再送一次；还是没确认就保留额度（Discord 明确拒绝才还回去）',
	async () => {
		const problems = [];
		fakeClock();
		try {
			const answers = [her(1, '是柴犬 {code}')];
			// 1. 第一次断线（Discord 可能已经收到），第二次成功：同一个 nonce、要 Discord 去重。
			{
				const discord = fakeDiscord({
					answers,
					failPosts: [new TypeError('fetch failed')],
				});
				const env = await setup(discord);
				try {
					const out = await env.call('discord_ask_ojousama', {
						image: env.image,
						question: '這是什麼狗',
					});
					const asks = discord.posts.filter(
						(row) => row.route === `/channels/${CHANNEL}/messages`,
					);
					if (asks.length !== 2)
						problems.push(
							`断线以后应该用同一个 nonce 再送一次，实际送了 ${asks.length} 次`,
						);
					else if (
						!asks[0].payload.nonce ||
						asks[0].payload.nonce !== asks[1].payload.nonce ||
						asks[1].payload.enforce_nonce !== true
					)
						problems.push(
							'重送没有带同一个 nonce（enforce_nonce），Discord 已经收到的话会多一则',
						);
					if (!out.ok || !String(out.message).includes('柴犬'))
						problems.push(
							'重送成功以后没收到回答：' + String(out.message).slice(0, 120),
						);
				} finally {
					env.cleanup();
				}
			}
			// 2. 两次都是 5xx（没确认）：额度照算。同一个人再叫：第 3 次要被挡（每小时同一个人 2 次）。
			{
				const { discordTools } = await import(
					url('discord-tools.mjs', `?gate=${++fresh}`)
				);
				const discord = fakeDiscord({
					answers,
					failPosts: [0, 1, 2, 3].map(
						() =>
							new Error(
								`discord REST POST /channels/${CHANNEL}/messages failed: 502 bad gateway`,
							),
					),
				});
				const env = await setup(discord);
				try {
					const tools = discordTools(env.runtime, async (text) => text);
					const ask = () =>
						tg
							.socialSendOriginTool(
								tools.find((row) => row.name === 'discord_ask_ojousama'),
								() => ({
									sessionId: 'session-x',
									channelId: CHANNEL,
									messageId: SOURCE,
								}),
							)
							.execute(
								{ image: env.image, question: '這是什麼狗' },
								{ agent: env.agent },
							);
					await ask();
					await ask();
					const before = discord.posts.length;
					const third = await ask();
					if (discord.posts.length !== before || third.ok)
						problems.push(
							'没确认的发问把额度还回去了（同一个人一直叫就会一直重问）',
						);
				} finally {
					env.cleanup();
				}
			}
			// 3. Discord 明确拒绝（403）：讯息没建立，额度还回去；之后同一个人还问得到两次。
			{
				const { discordTools } = await import(
					url('discord-tools.mjs', `?gate=${++fresh}`)
				);
				const discord = fakeDiscord({
					answers,
					failPosts: [0, 1, 2].map(
						() =>
							new Error(
								`discord REST POST /channels/${CHANNEL}/messages failed: 403 {"code":50013}`,
							),
					),
				});
				const env = await setup(discord);
				try {
					const tools = discordTools(env.runtime, async (text) => text);
					const ask = () =>
						tg
							.socialSendOriginTool(
								tools.find((row) => row.name === 'discord_ask_ojousama'),
								() => ({
									sessionId: 'session-x',
									channelId: CHANNEL,
									messageId: SOURCE,
								}),
							)
							.execute(
								{ image: env.image, question: '這是什麼狗' },
								{ agent: env.agent },
							);
					for (let i = 0; i < 3; i++) await ask();
					const out = await ask();
					if (!out.ok)
						problems.push(
							'Discord 明确拒绝的几次也算进额度了：' +
								String(out.message).slice(0, 120),
						);
				} finally {
					env.cleanup();
				}
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

let failed = 0;
for (const { name, run } of checks) {
	if (values.only && !name.includes(values.only)) continue;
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
