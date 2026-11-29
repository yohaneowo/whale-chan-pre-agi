// #86 第 3 轮审查（主人 2026-11-29 的决定）：发讯息的共同出口一律不准叫大小姐，只有专用的 discord_ask_ojousama 可以。
// 直接拿 release 副本里的档案来跑，Discord 与时钟都是假的，不连网路、不发任何真讯息。
// 修前（leftovers-779af54 副本＝现行 release）每一项都要失败，修后（port_ojou_gate.py stage 做出来的副本）都要通过。
// 第 4 轮审查（Sol 复验）的几项：leftovers-c3282cc 副本（第 3 轮修完）要失败，这一轮 stage 的副本要通过。
// 主人的决定与 Sol 复验（第 5 轮）的几项：leftovers-bd0ea06 副本要失败，这一轮 stage 的副本要通过。
// 第 6 轮（主人的决定：很小的收敛修改）的几项：leftovers-6a443f7 副本要失败，这一轮 stage 的副本要通过。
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
// 第 4 轮审查：现有的私讯频道、讨论串、另一个服务器（她的身分组会变）。
const DM_HER = '6000000000000000001';
const DM_FRIEND = '6000000000000000002';
const THREAD = '7000000000000000001';
const CH2 = '1000000000000000013';
const G2 = '1000000000000000014';
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
);

const tg = await import(url('turn-guard.mjs'));
// 桥接的接法（index.js）：修后 DiscordRest 一建好就包上关卡；修前没有关卡，原样。
const gate = tg.guardOjousamaRest ?? ((rest) => rest);

// 假 Discord：记下送了什么（发问的编号从内容抓出来，answers 里的「{code}」换成这次的编号）。
// 第 5 轮：channels 是另外几个频道的 GET 回应；failGets 是「这个路径前几次 GET 失败」；threadInfo：开讨论串时
// 像真的 Discord 一样回 type 与 guild_id；threadId：开出来的讨论串（关卡会记住查过的频道，每项用新的）。answers 里的「{wcode}」换成全形的编号。
// 第 6 轮：answers 也可以是函式（第几次轮询 → 这次回的讯息），模拟她分几次说、系统讯息夹在中间。
const wide = (text) =>
	text.replace(/[#A-Z0-9]/gu, (char) =>
		String.fromCodePoint(char.codePointAt(0) + 0xfee0),
	);
function fakeDiscord({
	answers = [],
	failPosts = [],
	history = [],
	roles2 = [],
	channels = {},
	failGets = {},
	threadInfo = false,
	threadId = THREAD,
} = {}) {
	const posts = [];
	let code = '';
	let polls = 0;
	return {
		posts,
		roles2,
		get code() {
			return code;
		},
		request: async (method, route, body, form) => {
			if (method === 'GET') {
				if (failGets[route] > 0) {
					failGets[route]--;
					throw new Error(`discord REST GET ${route} failed: 503`);
				}
				if (route in channels) return channels[route];
				if (route === '/users/@me') return { id: BOT };
				if (route === `/channels/${DM_HER}`)
					return {
						id: DM_HER,
						type: 1,
						recipients: [{ id: OJOUSAMA, bot: true }],
					};
				if (route === `/channels/${DM_FRIEND}`)
					return { id: DM_FRIEND, type: 1, recipients: [{ id: FRIEND }] };
				if (route === `/channels/${THREAD}`)
					return { id: THREAD, guild_id: GUILD, type: 11 };
				if (route === `/channels/${CH2}`)
					return { id: CH2, guild_id: G2, type: 0 };
				if (route === `/guilds/${G2}/members/${OJOUSAMA}`)
					return { roles: [...roles2] };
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
					return (
						typeof answers === 'function' ? answers(++polls) : answers
					).map((row) => ({
						...row,
						content: row.content
							.replace('{code}', code)
							.replace('{wcode}', wide(code)),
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
			if (route === '/users/@me/channels')
				return {
					id: payload.recipient_id === OJOUSAMA ? DM_HER : DM_FRIEND,
				};
			return {
				id: route.endsWith('/messages') ? ASK : threadId,
				channel_id: /^\/channels\/(\d+)/u.exec(route)?.[1],
				content: payload.content ?? '',
				name: payload.name,
				...(threadInfo && route.endsWith('/threads')
					? { type: 11, guild_id: GUILD }
					: {}),
			};
		},
	};
}

// 送出去的有没有一则会叫到她（照她那边 AstrBot 的条件看）。
function triggers(post) {
	const texts = [
		post.payload?.content,
		post.payload?.name,
		post.payload?.topic,
		post.payload?.message?.content,
		...(post.payload?.attachments ?? []).map((item) => item?.description),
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
			post.payload?.recipient_id === OJOUSAMA) ||
		post.route.startsWith(`/channels/${DM_HER}/`)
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

// ---- 第 4 轮审查（Sol 复验）：修前（leftovers-c3282cc 副本）每一项都要失败，修后都要通过 ----
const asTool = (run) =>
	tg.runWithSocialSendOrigin(
		{ sessionId: 'session-x', channelId: CHANNEL, messageId: SOURCE },
		run,
	);
const refused = async (run) => {
	try {
		await run();
		return false;
	} catch {
		return true;
	}
};

check(
	'第 4 轮审查（High）：送到现有的私讯频道要查收件人，跟她的私讯不送；查不出收件人也不送',
	async () => {
		const problems = [];
		for (const [label, channel, expectOk] of [
			['跟她的私讯', DM_HER, false],
			['查不到的频道', '6000000000000000099', false],
			['跟群友的私讯', DM_FRIEND, true],
		]) {
			const discord = fakeDiscord();
			const env = await setup(discord);
			try {
				const out = await env.call('discord_send_message', {
					channel_id: channel,
					content: '嗨，在嗎',
				});
				const posted = discord.posts.some((row) =>
					row.route.startsWith(`/channels/${channel}/`),
				);
				if (expectOk && (!out.ok || !posted))
					problems.push(
						`${label}：应该照送，却没送：${String(out.message).slice(0, 80)}`,
					);
				if (!expectOk && (out.ok || posted))
					problems.push(`${label}：工具照样送出去了`);
			} finally {
				env.cleanup();
			}
		}
		// 桥接自己的送讯也一样（没有工具来源）。
		const discord = fakeDiscord();
		const rest = gate(discord);
		for (const channel of [DM_HER, '6000000000000000099'])
			await rest
				.request('POST', `/channels/${channel}/messages`, { content: '嗨' })
				.catch(() => {});
		if (discord.posts.length)
			problems.push(
				'桥接送到跟她的私讯（或查不到的频道）照样送出去了：' +
					discord.posts.map((row) => row.route).join('、'),
			);
		return problems;
	},
);

check(
	'第 4 轮审查：她的身分组照当下查到的算（不用 10 分钟的旧快取）',
	async () => {
		const problems = [];
		const NEW_ROLE = '5000000000000000003';
		const discord = fakeDiscord();
		const rest = tg.trackSocialSends(gate(discord), () => {});
		const send = () =>
			asTool(() =>
				rest.request('POST', `/channels/${CH2}/messages`, {
					content: `<@&${NEW_ROLE}> 看一下`,
				}),
			);
		if (await refused(send))
			problems.push('（前提）她还没有这个身分组时应该照送');
		discord.roles2.push(NEW_ROLE);
		const before = discord.posts.length;
		await send().catch(() => {});
		if (discord.posts.length !== before)
			problems.push('她刚拿到的身分组没挡到（用了旧快取）');
		return problems;
	},
);

check('第 4 轮审查：附件说明与讨论串改名也过关卡', async () => {
	const problems = [];
	const discord = fakeDiscord();
	const env = await setup(discord);
	try {
		await asTool(() =>
			env.runtime.discordRest.request('POST', `/channels/${CHANNEL}/messages`, {
				content: '這張',
				attachments: [
					{ id: 0, filename: 'a.png', description: `<@${OJOUSAMA}> 看` },
				],
			}),
		).catch(() => {});
		if (discord.posts.some(triggers))
			problems.push('附件说明 @ 她的讯息送出去了');
		const out = await env.call('discord_edit_channel', {
			channel_id: THREAD,
			name: `問 <@${OJOUSAMA}>`,
		});
		if (
			discord.posts.some(
				(row) => row.route === `/channels/${THREAD}` && triggers(row),
			)
		)
			problems.push('讨论串改名成 @ 她的名字送出去了');
		else if (out.ok) problems.push('讨论串改名：工具说成功了（应该挡下）');
	} finally {
		env.cleanup();
	}
	return problems;
});

check(
	'第 4 轮审查：一般频道开讨论串，第一句会叫到她：先验第一句，不留下空的讨论串',
	async () => {
		const problems = [];
		{
			const discord = fakeDiscord();
			const env = await setup(discord);
			try {
				const out = await env.call('discord_create_thread', {
					channel_id: CHANNEL,
					name: '狗',
					content: `<@${OJOUSAMA}> 這是什麼`,
				});
				if (discord.posts.some((row) => row.route.endsWith('/threads')))
					problems.push('第一句被挡下了，讨论串却先开好了（留下空的讨论串）');
				if (out.ok) problems.push('工具说成功了（应该挡下）');
			} finally {
				env.cleanup();
			}
		}
		{
			const discord = fakeDiscord();
			const env = await setup(discord);
			try {
				const out = await env.call('discord_create_thread', {
					channel_id: CHANNEL,
					name: '狗',
					content: '這是什麼狗',
				});
				if (
					!out.ok ||
					!discord.posts.some(
						(row) => row.route === `/channels/${THREAD}/messages`,
					)
				)
					problems.push(
						'（前提）普通的第一句要照开讨论串、照送：' +
							String(out.message).slice(0, 120),
					);
			} finally {
				env.cleanup();
			}
		}
		return problems;
	},
);

check(
	'第 4 轮审查：编号精确比对（多一个字的不算）；大小姐开了引用回覆：引用这次发问的照收，没引用但带编号的也收',
	async () => {
		const problems = [];
		fakeClock();
		try {
			const run = async (answers) => {
				const discord = fakeDiscord({ answers });
				const env = await setup(discord);
				try {
					return await env.call('discord_ask_ojousama', {
						image: env.image,
						question: '這是什麼狗',
					});
				} finally {
					env.cleanup();
				}
			};
			// 编号后面多一个字：是别的编号，不算。
			{
				const out = await run([her(1, 'PRIVATE-other 那是狐狸 {code}7')]);
				if (String(out.message).includes('PRIVATE'))
					problems.push('编号后面多一个字（别的编号）也被当成这次的回答');
			}
			// 编号前面多一个字也不算。
			{
				const out = await run([her(1, 'PRIVATE-other 那是狐狸 X{code}')]);
				if (String(out.message).includes('PRIVATE'))
					problems.push('编号前面多一个字也被当成这次的回答');
			}
			// 编号被括号、句号包着：照收。
			{
				const out = await run([her(1, '那是柴犬喔（{code}）。')]);
				if (!out.ok || !String(out.message).includes('柴犬'))
					problems.push(
						'括号包着的编号没认出来：' + String(out.message).slice(0, 120),
					);
			}
			// 大小姐那边打开 reply_with_quote 以后的样子（AstrBot 的 Reply 元件 → Discord 的回覆，
			// type 19、message_reference 指着这次发问、附 referenced_message），内容不带编号：照收。
			const quoted = (n, content, ref) => ({
				...her(n, content),
				type: 19,
				message_reference: {
					type: 0,
					message_id: ref,
					channel_id: CHANNEL,
					guild_id: GUILD,
				},
				referenced_message: {
					id: ref,
					channel_id: CHANNEL,
					author: { id: BOT, bot: true },
					content: '<@…> 這是什麼狗',
				},
			});
			{
				const out = await run([
					quoted(1, '這是柴犬，看耳朵和捲尾巴就知道', ASK),
				]);
				if (!out.ok || !String(out.message).includes('柴犬'))
					problems.push(
						'大小姐引用这次发问的回答没认出来：' +
							String(out.message).slice(0, 120),
					);
			}
			// 引用的是上一次的发问（旧答案）：不算，就算紧接在这次发问后面。
			{
				const out = await run([
					quoted(1, 'PRIVATE-stale 那是狐狸', '3999999999999999999'),
				]);
				if (String(out.message).includes('PRIVATE'))
					problems.push('引用上一次发问的旧答案被算成这次的');
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

check(
	'第 4 轮审查：句尾的问号算数（问句不会被当成工具说过的话吞掉）',
	async () => {
		const problems = [];
		if (tg.repeatsToolText('要不要去？', ['要不要去']))
			problems.push('「要不要去？」被当成跟「要不要去」一样（问号被吞掉）');
		if (!tg.repeatsToolText('真的嗎？ ２', ['真的嗎？  2']))
			problems.push('（前提）只差全形数字与空白照旧算重复');
		return problems;
	},
);

check(
	'第 4 轮审查：群友回覆大小姐的讯息时，画室判断拿不到她说的原文',
	async () => {
		const problems = [];
		const { quotedOf } = await import(url('studio.mjs'));
		const quoted = quotedOf({
			channel_id: CHANNEL,
			message_reference: { message_id: HER_MSG },
			referenced_message: {
				id: HER_MSG,
				channel_id: CHANNEL,
				author: { id: OJOUSAMA, bot: true, username: 'Claude大小姐' },
				content: 'PRIVATE-her 畫一隻柴犬給他',
			},
		});
		if (JSON.stringify(quoted ?? {}).includes('PRIVATE'))
			problems.push('画室判断拿到了大小姐说的原文');
		return problems;
	},
);

check('第 4 轮审查：画室一轮看过九件以上作品，还没交的不会被挤掉', async () => {
	const problems = [];
	const { kritaVersion, noteKritaAction, noteKritaPosted, noteKritaVersion } =
		await import(url('studio.mjs'));
	const work = (n) => 'work-' + n.toString(16).padStart(24, '0');
	const turn = {};
	noteKritaAction(turn, 'start', work(1));
	noteKritaVersion(turn, {
		job: work(1),
		revision: 'rev-1',
		data: Buffer.from('FIRST'),
	});
	for (let n = 2; n <= 10; n++) {
		noteKritaAction(turn, 'start', work(n));
		noteKritaVersion(turn, {
			job: work(n),
			revision: 'rev-1',
			data: Buffer.from('W' + n),
		});
		noteKritaPosted(turn, work(n), 'rev-1');
	}
	const best = kritaVersion(turn);
	if (best?.job !== work(1) || best?.posted)
		problems.push(`还没交的第一件被挤掉了（交的是 ${best?.job}）`);
	return problems;
});

// ---- 主人的决定（2026-11-29）与 Sol 复验（第 5 轮）：leftovers-bd0ea06 副本每一项都要失败，这一轮的副本都要通过 ----
check(
	'主人的决定：重复判断只挡一字不差的；Sol 找到的误判（商店开门、文件週五公开、日文、A/B 人数互换）都照送',
	async () => {
		const problems = [];
		const ab = ['A 組 3 人，B 組 5 人，檔案在這'];
		for (const [text, tool] of [
			['商店已經開門了', ['我查了商店開門的時間，檔案在這']],
			[
				'已經傳了，文件週五公開',
				['週五公開的是報告，文件下週一公開，檔案在這'],
			],
			['已經傳了，明日東京は晴れじゃない', ['明日東京は晴れ，檔案在這']],
			['已經傳了，A 組 5 人，B 組 3 人', ab],
			['檔案在這，B 組 3 人、A 組 5 人', ab],
			[
				'已經傳了，有 25 個質數',
				['1 到 100 有 25 個質數，檔案在這\n2, 3, 5, 7, 11, 13, 97'],
			],
		])
			if (tg.repeatsToolText(text, tool))
				problems.push(`「${text}」被当成重复吞掉了`);
		const same = ['已經傳了，有 25 個質數'];
		for (const text of ['已經傳了，有 25 個質數', '已經傳了，有 ２５  個質數'])
			if (!tg.repeatsToolText(text, same))
				problems.push(`（前提）一字不差的「${text}」要略过`);
		return problems;
	},
);

check(
	'主人的决定：私讯的收件人有一点不确定（看不懂的 ID、数字 ID、没见过的型别、栏位缺漏）就不送（工具和桥接）',
	async () => {
		const problems = [];
		const odd = {
			'6100000000000000001': { type: 1, recipients: [{}] },
			'6100000000000000002': { type: 1, recipients: [{ id: null }] },
			'6100000000000000003': {
				type: 1,
				recipients: [{ id: Number(OJOUSAMA) }],
			},
			'6100000000000000004': { type: 1, recipients: ['garbage'] },
			'6100000000000000005': {
				type: 3,
				recipients: [{ id: FRIEND }, { name: '?' }],
			},
			'6100000000000000006': { type: 99, recipients: [{ id: 'x' }] },
			'6100000000000000007': { type: 0 },
		};
		const channels = Object.fromEntries(
			Object.entries(odd).map(([id, row]) => [
				`/channels/${id}`,
				{ id, ...row },
			]),
		);
		for (const id of Object.keys(odd)) {
			const discord = fakeDiscord({ channels });
			const env = await setup(discord);
			try {
				const out = await env.call('discord_send_message', {
					channel_id: id,
					content: '嗨，在嗎',
				});
				if (out.ok || discord.posts.length)
					problems.push(`工具送到 ${JSON.stringify(odd[id])} 的频道了`);
			} finally {
				env.cleanup();
			}
			const bridge = fakeDiscord({ channels });
			await gate(bridge)
				.request('POST', `/channels/${id}/messages`, { content: '嗨' })
				.catch(() => {});
			if (bridge.posts.length)
				problems.push(`桥接送到 ${JSON.stringify(odd[id])} 的频道了`);
		}
		// 跟群友的私讯照送（前提）。
		const discord = fakeDiscord();
		const env = await setup(discord);
		try {
			const out = await env.call('discord_send_message', {
				channel_id: DM_FRIEND,
				content: '嗨',
			});
			if (!out.ok) problems.push('（前提）跟群友的私讯要照送');
		} finally {
			env.cleanup();
		}
		return problems;
	},
);

check(
	'第 6 轮（主人的决定）：不自动删讨论串；新讨论串查不到时第一句不送、讨论串留着、照实说',
	async () => {
		const problems = [];
		const NEW_THREAD = '7100000000000000001';
		// Discord 开讨论串时回了 type 与 guild_id，新讨论串的查询又失败：第一句不送（不拿回应当频道资料），
		// 也不删讨论串，工具照实说讨论串开了、第一句没送出去。
		const discord = fakeDiscord({
			threadInfo: true,
			threadId: NEW_THREAD,
			failGets: { [`/channels/${NEW_THREAD}`]: 5 },
		});
		const env = await setup(discord);
		try {
			const out = await env.call('discord_create_thread', {
				channel_id: CHANNEL,
				name: '狗',
				content: '這是什麼狗',
			});
			if (discord.posts.some((row) => row.method === 'DELETE'))
				problems.push('讨论串被自动删掉了');
			if (
				discord.posts.some(
					(row) => row.route === `/channels/${NEW_THREAD}/messages`,
				)
			)
				problems.push(
					'新讨论串查不到，第一句却送出去了（拿开讨论串的回应当频道资料）',
				);
			if (out.ok) problems.push('第一句没送出去，工具却说成功了');
			if (!String(out.message).includes('已經開了'))
				problems.push(
					'没说讨论串已经开了：' + String(out.message).slice(0, 160),
				);
		} finally {
			env.cleanup();
		}
		// 开讨论串的回应没带型别、新讨论串又查不到：第 5 轮会把讨论串删掉；现在留着。
		{
			const THREAD3 = '7100000000000000003';
			const discord = fakeDiscord({
				threadId: THREAD3,
				failGets: { [`/channels/${THREAD3}`]: 5 },
			});
			const env3 = await setup(discord);
			try {
				await env3.call('discord_create_thread', {
					channel_id: CHANNEL,
					name: '狗',
					content: '這是什麼狗',
				});
				if (discord.posts.some((row) => row.method === 'DELETE'))
					problems.push('第一句没送出去，讨论串被自动删掉了');
			} finally {
				env3.cleanup();
			}
		}
		// 查得到就照送（前提）。
		const env2 = await setup(
			fakeDiscord({
				threadId: '7100000000000000002',
				channels: {
					'/channels/7100000000000000002': {
						id: '7100000000000000002',
						guild_id: GUILD,
						type: 11,
					},
				},
			}),
		);
		try {
			const out = await env2.call('discord_create_thread', {
				channel_id: CHANNEL,
				name: '狗',
				content: '這是什麼狗',
			});
			if (!out.ok) problems.push('（前提）查得到的讨论串第一句要照送');
		} finally {
			env2.cleanup();
		}
		return problems;
	},
);

check(
	'Sol 复验：编号只拿掉这次的那一个（别的编号不弄坏、只有一边的括号不删）；全形的编号也拿掉',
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
					return { out, code: discord.code };
				} finally {
					env.cleanup();
				}
			};
			const quoted = (n, content) => ({
				...her(n, content),
				type: 19,
				message_reference: { type: 0, message_id: ASK, channel_id: CHANNEL },
			});
			{
				const { out, code } = await run([
					quoted(1, '這是柴犬。上次那題的編號是 {code}7，不是這次的'),
				]);
				if (!String(out.message).includes(code + '7'))
					problems.push(
						'回答里别的编号被弄坏了：' + String(out.message).slice(0, 160),
					);
			}
			{
				const { out } = await run([her(1, '那是柴犬（{wcode}）')]);
				const text = String(out.message);
				if (!text.includes('柴犬') || /[Ｑ０-９]|＃|（）/u.test(text))
					problems.push('全形的编号没拿掉：' + text.slice(0, 160));
			}
			{
				const { out } = await run([her(1, '那是柴犬（我看耳朵 {code}）')]);
				if (!String(out.message).includes('耳朵）'))
					problems.push(
						'只有一边的括号被一起删掉了：' + String(out.message).slice(0, 160),
					);
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

check(
	'Sol 复验：转寄不算引用；同一批里有精确回覆时，不再并进只带编号的话',
	async () => {
		const problems = [];
		fakeClock();
		try {
			const run = async (answers) => {
				const discord = fakeDiscord({ answers });
				const env = await setup(discord);
				try {
					return await env.call('discord_ask_ojousama', {
						image: env.image,
						question: '這是什麼狗',
					});
				} finally {
					env.cleanup();
				}
			};
			// 她转寄了这次的发问（message_reference.type 1）：不是回答。
			{
				const out = await run([
					{
						...her(1, 'PRIVATE-forward 那是狐狸'),
						message_reference: {
							type: 1,
							message_id: ASK,
							channel_id: CHANNEL,
						},
					},
				]);
				if (String(out.message).includes('PRIVATE'))
					problems.push('转寄被当成引用这次发问的回答');
			}
			// 同一批：一则精确回覆这次发问＋一则只带编号的：只收精确回覆。
			{
				const out = await run([
					{
						...her(1, '這是柴犬'),
						type: 19,
						message_reference: {
							type: 0,
							message_id: ASK,
							channel_id: CHANNEL,
						},
					},
					her(2, 'PRIVATE-code 那是狐狸 {code}'),
				]);
				const text = String(out.message);
				if (text.includes('PRIVATE'))
					problems.push('精确回覆跟只带编号的话被并在一起');
				if (!text.includes('柴犬'))
					problems.push('（前提）精确回覆要收：' + text.slice(0, 120));
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

// ---- 第 6 轮（主人的决定，2026-11-29）：leftovers-6a443f7 副本每一项都要失败，这一轮的副本都要通过 ----
check(
	'第 6 轮：私讯收件人 ID 不是合法的 Snowflake、查回来的频道 ID 对不上：一律不送（工具和桥接）',
	async () => {
		const problems = [];
		const channels = {
			'/channels/6200000000000000001': {
				id: '6200000000000000001',
				type: 1,
				recipients: [{ id: '123' }],
			},
			'/channels/6200000000000000002': {
				id: '6200000000000000002',
				type: 1,
				recipients: [{ id: '18446744073709551616' }],
			},
			// 查回来的是别的频道。
			'/channels/6200000000000000003': {
				id: DM_FRIEND,
				type: 1,
				recipients: [{ id: FRIEND }],
			},
		};
		for (const route of Object.keys(channels)) {
			const id = route.slice('/channels/'.length);
			const discord = fakeDiscord({ channels });
			const env = await setup(discord);
			try {
				const out = await env.call('discord_send_message', {
					channel_id: id,
					content: '嗨，在嗎',
				});
				if (out.ok || discord.posts.length)
					problems.push(
						`工具送到 ${id}（${JSON.stringify(channels[route])}）了`,
					);
			} finally {
				env.cleanup();
			}
			const bridge = fakeDiscord({ channels });
			await gate(bridge)
				.request('POST', `/channels/${id}/messages`, { content: '嗨' })
				.catch(() => {});
			if (bridge.posts.length) problems.push(`桥接送到 ${id} 了`);
		}
		// 开私讯：recipient_id 不是合法的 Snowflake 不开。
		const dm = fakeDiscord();
		await gate(dm)
			.request('POST', '/users/@me/channels', { recipient_id: '123' })
			.catch(() => {});
		if (dm.posts.length) problems.push('recipient_id「123」的私讯开了');
		// 合法、对得上的照送（前提）。
		const discord = fakeDiscord();
		const env = await setup(discord);
		try {
			const out = await env.call('discord_send_message', {
				channel_id: DM_FRIEND,
				content: '嗨',
			});
			if (!out.ok) problems.push('（前提）跟群友的私讯要照送');
		} finally {
			env.cleanup();
		}
		return problems;
	},
);

check(
	'第 6 轮：重复判断只统一空白与全形半形英数字（上标、圈圈数字、全形标点、半形片假名不统一）',
	async () => {
		const problems = [];
		for (const [text, tool] of [
			['答案是 x²', ['答案是 x2']],
			['選 ①', ['選 1']],
			['真的嗎？', ['真的嗎?']],
			['ｶﾞ', ['ガ']],
		])
			if (tg.repeatsToolText(text, tool))
				problems.push(`「${text}」被当成跟「${tool[0]}」一样吞掉了`);
		if (!tg.repeatsToolText(' 總共　ＡＢ１２  元 ', ['總共 AB12 元']))
			problems.push('（前提）只差全形英数字与连续空白要算重复');
		return problems;
	},
);

check(
	'第 6 轮：编号只拿掉我们加的那个编号本身，「編號」两个字与其他文字不动',
	async () => {
		const problems = [];
		fakeClock();
		try {
			const quoted = (n, content) => ({
				...her(n, content),
				type: 19,
				message_reference: { type: 0, message_id: ASK, channel_id: CHANNEL },
			});
			const discord = fakeDiscord({
				answers: [quoted(1, '請看編號 {code} 的說明：那是柴犬')],
			});
			const env = await setup(discord);
			try {
				const out = await env.call('discord_ask_ojousama', {
					image: env.image,
					question: '這是什麼狗',
				});
				const text = String(out.message);
				if (!text.includes('請看編號 的說明：那是柴犬'))
					problems.push('「編號」两个字被一起删掉了：' + text.slice(0, 160));
				if (text.includes(discord.code))
					problems.push('（前提）编号本身要拿掉：' + text.slice(0, 160));
			} finally {
				env.cleanup();
			}
		} finally {
			mock.restoreAll();
		}
		return problems;
	},
);

check(
	'第 6 轮：等大小姐回答时跳过系统讯息（钉选通知、成员加入），轮询换组时不提早结束',
	async () => {
		const problems = [];
		fakeClock();
		try {
			const ask = async (answers) => {
				const discord = fakeDiscord({ answers });
				const env = await setup(discord);
				try {
					const out = await env.call('discord_ask_ojousama', {
						image: env.image,
						question: '這是什麼狗',
					});
					return String(out.message);
				} finally {
					env.cleanup();
				}
			};
			const quoted = (n, content) => ({
				...her(n, content),
				type: 19,
				message_reference: { type: 0, message_id: ASK, channel_id: CHANNEL },
			});
			// 她钉选了这次发问（type 6，挂着指向发问的 message_reference）、她加入（type 7，内容刚好有编号）。
			const pin = {
				...her(1, ''),
				type: 6,
				message_reference: { message_id: ASK, channel_id: CHANNEL },
			};
			const join = { ...her(2, '{code}'), type: 7 };
			{
				const text = await ask((poll) =>
					poll < 4 ? [pin, join] : [pin, join, quoted(3, '那是柴犬')],
				);
				if (!text.includes('柴犬'))
					problems.push(
						'系统讯息让等待提早结束（没等到她的回答）：' + text.slice(0, 160),
					);
			}
			// 先只有带编号的话，下一轮多了精确回覆（换组），再下一轮精确回覆又多一则：都要收到。
			{
				const code = her(1, '狐狸 {code}');
				const text = await ask((poll) =>
					poll === 1
						? [code]
						: poll === 2
							? [code, quoted(2, '那是柴犬')]
							: [code, quoted(2, '那是柴犬'), quoted(3, '還是幼犬')],
				);
				if (!text.includes('柴犬') || !text.includes('幼犬'))
					problems.push(
						'轮询换组时提早结束（第二则精确回覆没收到）：' + text.slice(0, 160),
					);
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
