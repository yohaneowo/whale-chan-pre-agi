// 重现并验收 2026-11-28「@ 了只显示正在输入、不回话」与第 1、2 轮审查列出的情境，
// 以及背景画室（画图交给另一个会话，聊天不被卡住）与第 3 轮审查的 5 条 High：画室不带私讯内容、
// 每一段等待都有期限、请求被删时图不掉成一般群讯、工具送讯照发送来源归帐、画室在 chat／full 都能用 krita_batch。
// Sol 部署前审查：送答前的核对过了、POST 期间原讯息才被删，回答、贴图、画室交图都不掉成一般群讯，记成撤回。
// 直接拿 VM release 副本里真正的桥接程式码来跑：index.js 的 enqueuePrompt／runPrompt／saveIncoming／
// commandStop、DiscordRest 与 deliverMessage（送讯回圈），接上同一份副本的 natural-participation.mjs、
// turn-guard.mjs 与 studio.mjs（画室：真的 Studio／connectStudio／draw_request，画室会话是假的）。
// Discord、模型、时钟都是假的，不连网路、不发任何真讯息。公开仓库不收录上游桥接原文，
// 所以要给一份 release 副本（VM 上 web/node_modules 底下的 dsh-plugin-discord 与 dsh-social-runtime）。
//
//   node deploy/dsh/typing-hang-repro.mjs --release <副本根目录> [--only 情境名]
//
// 判定是「每一则 @ 都有正确、及时的回应」：逐则讯息 ID 检查送出的内容、补的那句、先说的那句、
// 几秒内回应、画好的图回覆到原本那则，每则都要有一组「收到／结果」纪录，「正在输入」一定熄灯、
// 不超过期限（同一则讯息的每一轮加起来算），日志不能出现讯息内文。
// 另外几项检查直接用副本里真的 social runtime（index.mjs）、krita-tools.mjs 与 DiscordRest（假 fetch）跑。
// 任何一项不符就以代码 1 结束。
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { mock } from 'node:test';
import { URL, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: { release: { type: 'string' }, only: { type: 'string' } },
});
if (!values.release) {
	console.error('需要 --release <副本根目录>。');
	process.exit(2);
}
const root = resolve(values.release);
const plugin = join(root, 'dsh-plugin-discord/lib');
const runtimeDir = join(root, 'dsh-social-runtime');

const START = Date.parse('2026-11-27T23:57:24.665Z'); // 台湾 07:57:24，第一则 @
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: START });
const { setTimeout: delay } = await import('node:timers/promises');
const realImmediate = () =>
	new Promise((done) => globalThis.setImmediate(done));

// ---- 从原始码取出整段宣告（按括号配对，略过字串、样板字串与注释） ----
function blockEnd(text, open) {
	let depth = 0;
	const stack = [];
	for (let index = open; index < text.length; index++) {
		const char = text[index];
		const mode = stack.at(-1);
		if (mode === '`') {
			if (char === '\\') index++;
			else if (char === '`') stack.pop();
			else if (char === '$' && text[index + 1] === '{') {
				stack.push('${');
				index++;
			}
			continue;
		}
		if (mode === "'" || mode === '"') {
			if (char === '\\') index++;
			else if (char === mode) stack.pop();
			continue;
		}
		if (char === '/' && text[index + 1] === '/') {
			index = text.indexOf('\n', index);
			continue;
		}
		if (char === '/' && text[index + 1] === '*') {
			index = text.indexOf('*/', index) + 1;
			continue;
		}
		if (char === "'" || char === '"' || char === '`') {
			stack.push(char);
			continue;
		}
		if (char === '{') {
			if (mode === '${') stack.push('{');
			else depth++;
		} else if (char === '}') {
			if (mode === '{') stack.pop();
			else if (mode === '${') stack.pop();
			else if (--depth === 0) return index + 1;
		}
	}
	throw new Error('括号对不上');
}
function declaration(text, marker) {
	const start = text.indexOf(marker);
	if (start < 0 || text.indexOf(marker, start + 1) >= 0)
		throw new Error('找不到唯一的宣告：' + marker);
	return text.slice(start, blockEnd(text, text.indexOf('{', start)));
}

const indexText = readFileSync(join(plugin, 'index.js'), 'utf8');
const methods = [
	'async enqueuePrompt(',
	'async saveIncoming(',
	'async runPrompt(',
	'commandStop(channelId) {',
].map((marker) => declaration(indexText, marker));
const restSource = declaration(indexText, 'var DiscordRest = class {');
// 「正在输入」的那段：修正前是一整个函式，修正后是一行 socialTyping。
const typingStart = indexText.indexOf('const beginTypingFor = (channelId) =>');
const typingSource = indexText.slice(
	typingStart,
	indexText[indexText.indexOf('=>', typingStart) + 3] === '{'
		? blockEnd(indexText, indexText.indexOf('{', typingStart)) + 1
		: indexText.indexOf('\n', typingStart),
);
const helpers = ['function findPromptSeq(', 'function sanitizeFilename('].map(
	(marker) => declaration(indexText, marker),
);
const deliverSource = declaration(
	indexText,
	'const deliverMessage = (message, naturalTicket) => {',
);
// 讯息被删：index.js 原本那一行（修正后会通知画室）。
const deleteStart = indexText.indexOf('const onMessageDelete = (data) =>');
const deleteSource = indexText.slice(
	deleteStart,
	indexText.indexOf('\n', deleteStart),
);
const patched = indexText.includes('runSocialTurn');
// 送出时 Discord 说回覆的那则不在：index.js 把它当成撤回的接线（修正后才有）。
const goneStart = indexText.indexOf('rest.onGone = (channelId, messageId) =>');
const goneSource =
	goneStart < 0
		? undefined
		: indexText.slice(
				goneStart,
				blockEnd(indexText, indexText.indexOf('{', goneStart)),
			) + ';';

// turn-guard（修正后才有）；修正前用副本 bridge.mjs 里原本的 settleSocialTurn／extractSocialReply。
let guard = {};
const guardPath = join(runtimeDir, 'turn-guard.mjs');
if (existsSync(guardPath)) guard = await import(pathToFileURL(guardPath).href);
let oldBridge = {};
if (!patched) {
	const bridgeText = readFileSync(join(runtimeDir, 'bridge.mjs'), 'utf8');
	const pieces = [
		"const RESCUE = 'loop-guard';",
		'const sourceOf = (event) => event?.data?.source ?? event?.data?.message?.source;',
		declaration(bridgeText, 'export async function settleSocialTurn(').replace(
			/^export /,
			'',
		),
		declaration(bridgeText, 'export function extractSocialReply(').replace(
			/^export /,
			'',
		),
	];
	oldBridge = new Function(
		'delay',
		'currentRuntime',
		'reconcileKritaReply',
		pieces.join('\n') + '\nreturn { settleSocialTurn, extractSocialReply };',
	)(
		delay,
		() => ({}),
		(runtime, id, text) => text,
	);
}
const { NaturalParticipation, naturalConfig } = await import(
	pathToFileURL(join(plugin, 'natural-participation.mjs')).href
);
// 照正式 DSH 宿主规则检查工具定义与会话作用域（测试用，不含宿主原始码）。
const contract = await import(
	new URL('../social/host-contract.mjs', import.meta.url).href
);
const { GatewayScopes } = await import(
	pathToFileURL(join(plugin, 'gateway-scopes.mjs')).href
);
// 背景画室（修正后才有）。
let studioModule;
const studioPath = join(runtimeDir, 'studio.mjs');
if (existsSync(studioPath))
	studioModule = await import(pathToFileURL(studioPath).href);
// 桥接收到「讯息被删」时通知画室（修正后才有），取 bridge.mjs 里的原文，currentRuntime 换成情境自己的。
const bridgeSource = readFileSync(join(runtimeDir, 'bridge.mjs'), 'utf8');
const deletedSource = bridgeSource.includes(
	'export function noteSocialStudioDeleted(',
)
	? declaration(
			bridgeSource,
			'export function noteSocialStudioDeleted(',
		).replace(/^export /, '')
	: undefined;

const BOT = '1000000000000000001';
const OWNER = '1000000000000000002';
const FRIEND = '1000000000000000005';
const CHANNEL = '1000000000000000003';
const GUILD = '1000000000000000004';
const SESSION = 'session-00000000-0000-0000-0000-000000000000';
const STUCK = '欸 我剛剛卡住了，你再說一次';
const STEPS = '這一輪我做了太多步，先停一下；要繼續再叫我。';
const GO = '好，我去畫';
const QUEUED = '前面還有一張，畫完就畫你的';
const FINAL = '畫好了 · 作品';
const STUDIO_FAILED = '這張我畫到一半卡住了，先停下來；要再畫再叫我。';
const STUDIO_TIMEOUT = '這張畫太久了，我先停筆；要繼續再叫我。';
const DEADLINE_MS = 280_000;
// 每个情境用自己的一段时间与自己的讯息 ID（真的 Discord ID 不会重复；
// turn-guard 按讯息 ID 记期限、按频道记 /stop，情境之间不能互相影响）。
let sceneStart = START;
let sceneCount = 0;
let nextId = 2000000000000000000n;
const seconds = (at) => Math.round((at - sceneStart) / 100) / 10;

// 副本真的 DiscordRest（换上假 fetch）。修正后它的 request 会呼叫 turn-guard 的 socialNoteGone。
function realDiscordRest(fetch) {
	return new Function(
		'scope',
		`with (scope) { return ${restSource.replace(/^var DiscordRest = /, '')} }`,
	)(
		new Proxy(
			{ ...guard, fetch, API_BASE: 'https://discord.invalid/api/v10' },
			{
				has: () => true,
				get: (target, key) =>
					key === Symbol.unscopables
						? undefined
						: key in target
							? target[key]
							: globalThis[key],
			},
		),
	);
}
// Discord 拒绝回覆已删讯息（fail_if_not_exists: true）时回的内容（表单错误，回覆对象不在）。
const REPLY_GONE_BODY = JSON.stringify({
	message: 'Invalid Form Body',
	code: 50035,
	errors: {
		message_reference: {
			_errors: [
				{ code: 'REPLIES_UNKNOWN_MESSAGE', message: 'Unknown message' },
			],
		},
	},
});

// ---- 假的会话（agent loop）：照 inbox 一则一则开回合，回合内容由情境的 model 决定 ----
class FakeAgent {
	constructor(scene, rest, id = SESSION, model = scene.model) {
		this.scene = scene;
		this.rest = rest;
		this.id = id;
		this.model = model;
		this.events = [];
		this.seq = 0;
		this.queue = [];
		this.rounds = new Map();
		this.cancels = [];
		this.activity = Promise.resolve();
		this.running = undefined;
		this.session = {
			id,
			header: { cwd: '/srv/dsh/discord' },
			snapshotEvents: () => this.events,
		};
		this.inbox = {
			nextTurn: this.queue,
			nextStep: [],
			remove: (id) => {
				const index = this.queue.findIndex((message) => message.id === id);
				if (index < 0) return false;
				this.queue.splice(index, 1);
				return true;
			},
		};
	}
	push(type, data) {
		this.events.push({ seq: ++this.seq, type, time: Date.now(), data });
	}
	followup(message) {
		this.queue.push(message);
		if (this.running) return;
		this.running = true;
		this.activity = (async () => {
			while (this.queue.length) await this.turn(this.queue.shift());
			this.running = undefined;
		})();
	}
	async whenIdle() {
		let activity;
		do await (activity = this.activity);
		while (activity !== this.activity);
	}
	cancel(cause, options = {}) {
		this.cancels.push({
			reason: cause?.reason ?? cause?.kind,
			keepInbox: Boolean(options.keepInbox),
		});
		if (!options.keepInbox) this.queue.length = 0;
		this.controller?.abort();
	}
	async turn(message) {
		const controller = (this.controller = new globalThis.AbortController());
		const signal = controller.signal;
		this.push('turn/start', {});
		this.push('user/message', message);
		const id = message.source?.discordMessageId;
		const round = (this.rounds.get(id) ?? 0) + 1;
		if (message.source?.kind === 'user') this.rounds.set(id, round);
		const wait = (ms) =>
			new Promise((done, fail) => {
				const handle = globalThis.setTimeout(done, ms);
				signal.addEventListener(
					'abort',
					() => {
						globalThis.clearTimeout(handle);
						fail(new Error('aborted'));
					},
					{ once: true },
				);
			});
		let rescues = 0;
		const tools = {
			wait,
			say: (text) =>
				this.push('assistant/message', {
					message: { content: [{ type: 'text', text }] },
				}),
			tool: (name, args) =>
				this.push('tool/call', { name, arguments: JSON.stringify(args) }),
			// 工具送讯（discord_send_message 不挂回复）。after：工具开始以后过多久才真的送出。
			// 修正后 runtime 在工具一开始执行时记下来源（哪个会话、为哪则讯息），这里照做。
			post: (content, { after = 0 } = {}) => {
				const send = async () => {
					if (after) await delay(after);
					return this.rest.tracked.request(
						'POST',
						`/channels/${CHANNEL}/messages`,
						{ content },
					);
				};
				return guard.runWithSocialSendOrigin
					? guard.runWithSocialSendOrigin(
							{ sessionId: this.id, channelId: CHANNEL, messageId: id },
							send,
						)
					: send();
			},
			// Krita 的预览与交付：回覆原本那则请求。strict：照移植后的 krita-tools（fail_if_not_exists: true）。
			reply: (content, replyTo, { strict = false } = {}) =>
				this.rest.tracked.request('POST', `/channels/${CHANNEL}/messages`, {
					content,
					message_reference: {
						message_id: replyTo,
						fail_if_not_exists: strict,
					},
				}),
			// 聊天回合交代画图（修正后才有 draw_request）。
			drawRequest: this.rest.drawTool
				? (args) =>
						this.rest.drawTool.execute(
							{ action: 'start', brief: '畫圖', ...args },
							{ agent: this },
						)
				: undefined,
			rescue: (count) => {
				rescues = count;
			},
			fail: () => {
				throw Object.assign(new Error('模型出错'), { failed: true });
			},
			cancelled: () => {
				throw Object.assign(new Error('取消'), { cancelled: true });
			},
		};
		try {
			const kind = message.source?.kind === 'loop-guard' ? 'rescue' : 'user';
			await this.model(
				{
					key: this.keyOf?.(id),
					messageId: id,
					round,
					kind,
					text: message.content?.[0]?.text ?? '',
					idOf: (key) => this.idOf?.(key),
				},
				tools,
			);
			this.push('turn/end', { reason: { kind: 'completed' } });
		} catch (error) {
			this.push('turn/end', {
				reason:
					signal.aborted || error.cancelled
						? { kind: 'cancelled' }
						: { kind: 'error', error: { message: '模型出错' } },
			});
		}
		for (let index = 0; index < rescues; index++)
			this.queue.push({
				id: randomUUID(),
				role: 'user',
				content: [{ type: 'text', text: '〔换气〕' }],
				source: { kind: 'loop-guard', form: 'notice' },
			});
	}
}

// ---- 一个情境：假 Discord + 真桥接程式码 + 真群聊行为处理 ----
async function play(scene) {
	sceneStart = START + sceneCount++ * 3_600_000;
	mock.timers.setTime(sceneStart);
	const logs = [];
	const posted = [];
	const typing = [];
	const id = () => String(nextId++);
	// 被删掉的讯息：回覆它时，fail_if_not_exists=false 会掉成一般讯息（orphan），否则 Discord 拒绝（400）。
	const deleted = new Set();
	const logger = {
		info: (text) => logs.push({ at: Date.now(), level: 'info', text }),
		warn: (text) => logs.push({ at: Date.now(), level: 'warn', text }),
	};
	// 桥接、补话、工具与画室的送讯都走副本真的 DiscordRest（假 fetch）：fail_if_not_exists 照副本自己的写法，
	// Discord 照真的规则（false 掉成一般讯息，否则 400 拒绝）。
	let via = 'bridge';
	const discordFetch = async (url, options = {}) => {
		const tag = via;
		// 第 4 轮审查：送讯关卡会先查频道（是不是跟大小姐的私讯）：回一个服务器里的文字频道。
		const channel = /\/channels\/(\d+)$/.exec(url)?.[1];
		if ((options.method ?? 'GET') === 'GET' && channel)
			return new globalThis.Response(
				JSON.stringify({ id: channel, type: 0, guild_id: GUILD }),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		if (options.method !== 'POST' || !/\/channels\/\d+\/messages$/.test(url))
			return new globalThis.Response(null, { status: 204 });
		const form = options.body instanceof globalThis.FormData;
		const payload = form
			? JSON.parse(options.body.get('payload_json'))
			: JSON.parse(options.body ?? '{}');
		const reference = payload.message_reference;
		const orphan = Boolean(reference && deleted.has(reference.message_id));
		if (orphan && reference.fail_if_not_exists !== false)
			return new globalThis.Response(REPLY_GONE_BODY, { status: 400 });
		const sent = {
			id: id(),
			at: Date.now(),
			content: form
				? `［附件 ${payload.attachments.length}］`
				: (payload.content ?? ''),
			replyTo: orphan ? undefined : reference?.message_id,
			orphan,
			via: tag,
		};
		posted.push(sent);
		return new globalThis.Response(JSON.stringify(sent), { status: 200 });
	};
	const discord = new (realDiscordRest(discordFetch))({ token: 'x' });
	// 情境要的「POST 期间原讯息被删」：送出这句（或附件）时，先等 1 秒再删，删完 Discord 才收到。
	const deleteDuringPost = async (match) => {
		const item = scene.messages.find(match);
		const message = item && messages.get(item.key);
		if (!message || deleted.has(message.id)) return;
		await delay(1_000);
		deleted.add(message.id);
		if (item.silent) gone.add(message.id);
		else
			onMessageDelete({ id: message.id, channel_id: CHANNEL, guild_id: GUILD });
	};
	const rest = {
		async createMessage(channelId, content, replyTo, signal) {
			await scene.sendDelay?.(content);
			await deleteDuringPost((item) => item.deleteOnSend === content);
			via = 'bridge';
			return discord.createMessage(channelId, content, replyTo, signal);
		},
		async createMessageWithFiles(channelId, content, files, replyTo) {
			await scene.filesFail?.();
			await deleteDuringPost((item) => item.deleteOnFiles);
			via = 'bridge';
			return discord.createMessageWithFiles(channelId, content, files, replyTo);
		},
		async request(method, path, body, form, signal) {
			if (method === 'POST' && /\/messages$/.test(path))
				await scene.toolDelay?.(body?.content ?? '');
			via = 'tool';
			return discord.request(method, path, body, form, signal);
		},
		triggerTyping: async () => {},
	};
	const directory = mkdtempSync(join(tmpdir(), 'typing-hang-repro-'));
	const participation = new NaturalParticipation({
		ctx: {
			get: (name) =>
				name === 'agentDefaultModel'
					? { currentSelection: () => ({ provider: 'x', model: 'y' }) }
					: {
							async *stream() {
								yield {
									type: 'text-delta',
									text: '{"speak":false,"reason":"x"}',
								};
								yield { type: 'finish', reason: { kind: 'stop' } };
							},
						},
		},
		stateFile: join(directory, 'state.json'),
		ownerIds: [OWNER],
		config: naturalConfig({}),
		warn: logger.warn,
		log: logger.info,
	});
	await participation.ready;
	rest.tracked = guard.trackSocialSends
		? guard.trackSocialSends(rest, (channelId, messageId) =>
				participation.recordToolMessage(channelId, messageId),
			)
		: rest;
	const unsubscribe = guard.onSocialTurn?.((event) =>
		participation.turnEvent(event),
	);
	const agent = new FakeAgent(scene, rest);
	const messages = new Map();
	const keyOf = (messageId) =>
		[...messages].find(([, message]) => message.id === messageId)?.[0];
	agent.keyOf = keyOf;
	agent.idOf = (key) => messages.get(key)?.id;
	// 宿主核对过的本轮来源（runtime.turns／sourceForTurn 的替身）：draw_request 从这里取请求者。
	const sourceOf = (messageId) => {
		const message = [...messages.values()].find((row) => row.id === messageId);
		return (
			message && {
				messageId: message.id,
				channelId: message.channel_id,
				guildId: message.guild_id,
				authorId: message.author.id,
				authorName: message.author.username,
				owner: message.author.id === OWNER,
				text: message.content,
				referenceAttachments: (message.attachments ?? []).map(({ id }) => ({
					id,
				})),
			}
		);
	};
	const runtime = {
		turns: new Map(),
		studios: new Map(),
		sourceForTurn: (current) => {
			const last = current.events.findLast(
				(event) =>
					event.type === 'user/message' && event.data?.source?.kind === 'user',
			);
			return sourceOf(last?.data?.source?.discordMessageId);
		},
		prepare: (current, channelId, messageId) =>
			runtime.turns.set(current.id, sourceOf(messageId)),
		// 要不要画的守门员（真的是另问一次模型；这里照情境给的答案，记下它看到了什么）。
		// 情境没给就当成「是在请她画」。
		drawGate: async (facts) => {
			gateSeen.push(facts);
			const verdict = await (scene.gate ?? (() => true))(facts);
			return typeof verdict === 'object'
				? { ms: 0, usage: {}, ...verdict }
				: {
						allow: Boolean(verdict),
						intent: verdict ? 'new' : 'question',
						ms: 0,
						usage: {},
					};
		},
	};
	const gateSeen = [];
	const historySent = [];
	const studioAgents = [];
	let studio;
	if (studioModule) {
		const fakeBridge = {
			config: {
				preset: 'whale-social',
				cwd: '/srv/dsh/discord',
				titlePrefix: '',
			},
			composeSetup: async () => ({ setup: async () => {} }),
			sessionId: (raw) => 'session-studio-' + raw,
			agentOptions: () => ({}),
			userMessage: (content, source) => ({
				id: randomUUID(),
				role: 'user',
				content,
				source,
			}),
			ctx: {
				agents: {
					create: async ({ sessionId }) => {
						const studioAgent = new FakeAgent(
							scene,
							rest,
							sessionId,
							scene.studio ?? (async () => {}),
						);
						studioAgent.keyOf = keyOf;
						studioAgents.push(studioAgent);
						return { agent: studioAgent };
					},
				},
			},
		};
		studio = studioModule.connectStudio({
			runtime,
			bridges: { group: fakeBridge, owner: fakeBridge },
			rest,
			log: logger.info,
			// Krita 实际回覆了几张：看送到原本那则的「畫好了」与「預覽」。
			deliveries: (messageId) => ({
				final: posted.filter(
					(row) => row.replyTo === messageId && row.content.startsWith(FINAL),
				).length,
				previews: posted.filter(
					(row) => row.replyTo === messageId && row.content.startsWith('預覽'),
				).length,
			}),
			...(scene.drawDeadlineMs ? { deadlineMs: scene.drawDeadlineMs } : {}),
		});
		studio.on((event) => participation.drawEvent(event));
		rest.drawTool = studioModule.drawRequestTool(runtime);
	}
	const sources = new Map();
	// 已经被删、但删除事件还没到的讯息：REST 回 404 Unknown Message（Discord 的原样）。
	const gone = new Set();
	const scopes = new GatewayScopes({
		socket: null,
		bindings: {
			get: (channel) => (channel === CHANNEL ? SESSION : undefined),
			entries: () => [[CHANNEL, SESSION]],
		},
		stat: async () => null,
		inspect: async () => {},
		request: async (path) => {
			const event = path.split('/').at(-1);
			if (gone.has(event))
				throw new Error(
					`discord REST GET ${path} failed: 404 {"message": "Unknown Message", "code": 10008}`,
				);
			return sources.get(event);
		},
		destination: async () => ({ botId: BOT, guildId: GUILD }),
		principal: async (target, actor) => ({ guildId: GUILD, botId: actor }),
		bot: () => BOT,
		continuity: new Map(),
	});
	scopes.rpc = async () => 'scope';
	// 只看租约是不是还是这一则的（不连 Discord 核对来源）。scene.deliverMiss(key) 回传 true 时
	// 这次核对当成没过（Discord 慢或限流，2026-11-28 第 4 则）。
	// scene.realCheck：走副本真的 historyCanDeliver（真的向假 Discord 取原讯息）。
	const realCanDeliver = scopes.historyCanDeliver.bind(scopes);
	scopes.historyCanDeliver = async (current, event) =>
		scene.realCheck
			? realCanDeliver(current, event)
			: !scene.deliverMiss?.(keyOf(event)) &&
				!scopes.revoked.has(event) &&
				scopes.active.get(current)?.row.event === event;

	// 桥接：从 index.js 取出的真方法，挂在一个只有必要栏位的物件上。
	const env = {
		...guard,
		...(guard.foldSocialReply
			? { extractSocialReply: guard.foldSocialReply }
			: {}),
		...oldBridge,
		prepareSocialTurn: async (current, channelId, messageId) => {
			await scene.prepareDelay?.(keyOf(messageId));
			runtime.prepare(current, channelId, messageId);
		},
		stopSocialStudio: (channelId) => studio?.stopChannel(channelId) ?? 0,
		historyView: {
			note() {},
			sent: (channel, event, text) =>
				historySent.push({ channel, event, text }),
		},
		fetch: (url, options) => scene.fetch(url, options),
		mkdir: async () => {},
		writeFile: async () => {},
		join,
		chunkReply: (text) => (text.trim() ? [text.trim()] : []),
		extractFileMarkers: (text) => ({ text, paths: [] }),
	};
	const scope = (values) =>
		new Proxy(values, {
			has: () => true,
			get: (target, key) =>
				key === Symbol.unscopables
					? undefined
					: key in target
						? target[key]
						: globalThis[key],
		});
	const Bridge = new Function(
		'scope',
		`with (scope) { ${helpers.join('\n')}\n return class Bridge { ${methods.join('\n')} } }`,
	)(scope(env));
	const bridge = Object.assign(new Bridge(), {
		channelChains: new Map(),
		config: {
			preset: 'whale-social',
			cwd: '/srv/dsh/discord',
			maxChunksPerReply: 6,
			maxIncomingBytes: 8e6,
			uploadRoots: [],
		},
		log: (level, text) => logger[level === 'warn' ? 'warn' : 'info'](text),
		ctx: {
			get: (name) =>
				name === 'sessions' ? { flush: () => scene.flush?.() } : undefined,
			agents: { get: () => agent },
		},
		gatewayScopes: scopes,
		store: { get: (channel) => (channel === CHANNEL ? SESSION : undefined) },
		sessionId: (raw) => raw,
		ensureChannelAgent: async () => ({ agent, created: false }),
		injectNoticeOnce() {},
		userMessage: (content, source) => ({
			id: randomUUID(),
			role: 'user',
			content,
			source,
		}),
		collectUploads: async () => ({ files: [], problems: [] }),
		async handle(command, channelId, messageId, beginTyping, attachments) {
			if (command.kind === 'stop')
				return { chunks: this.commandStop(channelId), files: [] };
			return await this.enqueuePrompt(
				channelId,
				messageId,
				command.text,
				beginTyping,
				attachments,
			);
		},
	});
	const beginTypingFor = () => {
		const row = { on: Date.now(), off: undefined };
		typing.push(row);
		return () => {
			row.off ??= Date.now();
		};
	};
	const deliverMessage = new Function(
		'scope',
		`with (scope) { ${deliverSource}; return deliverMessage; }`,
	)(
		scope({
			...env,
			isAllowed: () => true,
			botUserId: BOT,
			config: { allowedUsers: [OWNER], allowedChannels: ['*'] },
			emptyContentWarned: new Set(),
			rest,
			parseCommand: (content) =>
				/^\/stop\b/.test(content)
					? { kind: 'stop' }
					: { kind: 'prompt', text: content },
			socialCommitmentFollowup: () => false,
			parseCommitmentReply: (text) => ({ text, drafts: [] }),
			prepareGroupReply: async (text) =>
				(await scene.prepare?.(text)) ?? { text, files: [] },
			redactSecrets: (text) => text,
			toGroupText: async (text) => text,
			recordSocialCommitment: async () => {},
			logger,
			participation,
			bridge,
			ownerBridge: bridge,
			beginTypingFor,
		}),
	);

	const noteSocialStudioDeleted = deletedSource
		? new Function(
				'currentRuntime',
				`${deletedSource}; return noteSocialStudioDeleted;`,
			)(() => runtime)
		: undefined;
	const onMessageDelete = deleteSource
		? new Function(
				'scope',
				`with (scope) { ${deleteSource}; return onMessageDelete; }`,
			)(
				scope({
					// 跟正式版一样：删掉的讯息记成撤销（送答前的核对、闸道租约都不再认它）。
					scopeAuthority: scopes,
					socialArchive: () => {},
					noteSocialStudioDeleted,
				}),
			)
		: () => {};
	// 送出时 Discord 说回覆的那则不在（严格参照被拒）：照副本 index.js 自己的接线（修正后才有）。
	if (goneSource)
		new Function('scope', `with (scope) { ${goneSource}; }`)(
			scope({
				rest: discord,
				participation,
				scopeAuthority: scopes,
				noteSocialStudioDeleted,
			}),
		);
	for (const item of scene.messages)
		if (item.deleteAt !== undefined)
			globalThis.setTimeout(() => {
				const message = messages.get(item.key);
				if (!message) return;
				deleted.add(message.id);
				onMessageDelete({
					id: message.id,
					channel_id: CHANNEL,
					guild_id: GUILD,
				});
			}, item.deleteAt);
	for (const item of scene.messages)
		if (item.goneAt !== undefined)
			globalThis.setTimeout(() => {
				const message = messages.get(item.key);
				if (!message) return;
				deleted.add(message.id);
				gone.add(message.id);
			}, item.goneAt);

	const handlers = [];
	for (const [index, item] of scene.messages.entries()) {
		globalThis.setTimeout(() => {
			const message = {
				id: id(),
				channel_id: CHANNEL,
				guild_id: GUILD,
				author: item.author ?? { id: OWNER, username: '站長' },
				content: item.content,
				attachments: item.attachments ?? [],
				...(item.extra ?? {}),
				timestamp: new Date().toISOString(),
				mentions: item.content.includes(`<@${BOT}>`) ? [{ id: BOT }] : [],
			};
			messages.set(item.key ?? String(index), message);
			sources.set(message.id, { ...message });
			scopes.receive(message);
			const controlReply = async (text) => {
				const sent = await rest.createMessage(CHANNEL, text, message.id);
				participation.recordReply(CHANNEL, text, sent.id);
			};
			handlers.push(
				participation
					.receive(
						message,
						{ botUserId: BOT, botName: '小鯨魚' },
						(text, ticket) =>
							deliverMessage({ ...message, content: text }, ticket),
						controlReply,
					)
					.catch((error) =>
						logger.warn(
							`群聊行为处理未完成，保持安静 #${message.id}：${guard.errorTrace ? guard.errorTrace(error) : ''}`,
						),
					),
			);
		}, item.at);
	}
	const last = Math.max(...scene.messages.map((item) => item.at));
	const cap = sceneStart + 16 * 60_000;
	let quietSince;
	for (;;) {
		mock.timers.tick(250);
		for (let index = 0; index < 6; index++) await realImmediate();
		const busy =
			Date.now() < sceneStart + last + 1000 ||
			agent.running ||
			studioAgents.some((row) => row.running) ||
			Boolean(studio?.running || studio?.waiting.length) ||
			typing.some((row) => row.off === undefined) ||
			handlers.length < scene.messages.length;
		const settled = await Promise.race([
			Promise.all(handlers).then(() => true),
			realImmediate().then(() => false),
		]);
		if (!busy && settled) quietSince ??= Date.now();
		else quietSince = undefined;
		if ((quietSince && Date.now() - quietSince > 30_000) || Date.now() > cap)
			break;
	}
	unsubscribe?.();
	await participation.saves.catch(() => {});
	rmSync(directory, { recursive: true });
	return {
		logs,
		posted,
		typing,
		messages,
		agent,
		studioAgents,
		gateSeen,
		historySent,
	};
}

// ---- 判定 ----
function judge(scene, result) {
	const problems = [...(scene.check?.(result) ?? [])];
	const { logs, posted, typing, messages } = result;
	for (const row of typing) {
		if (row.off === undefined)
			problems.push(`「正在输入」从 ${seconds(row.on)}s 起一直没熄`);
		else if (row.off - row.on > DEADLINE_MS + 1000)
			problems.push(
				`「正在输入」亮了 ${Math.round((row.off - row.on) / 1000)} 秒，超过期限`,
			);
	}
	if (scene.typingMax) {
		const total = typing.reduce(
			(sum, row) => sum + ((row.off ?? Date.now()) - row.on),
			0,
		);
		if (total > scene.typingMax)
			problems.push(
				`「正在输入」一共亮了 ${Math.round(total / 1000)} 秒（应在 ${scene.typingMax / 1000} 秒内）`,
			);
	}
	for (const line of logs)
		if (/PRIVATE/.test(line.text))
			problems.push(
				'日志出现讯息内文：' +
					line.text.slice(0, 40).replace(/PRIVATE\S*/g, '<内文>'),
			);
	for (const [key, expect] of Object.entries(scene.expect)) {
		const message = messages.get(key);
		if (!message) {
			problems.push(`#${key} 没有送出`);
			continue;
		}
		const replies = posted
			.filter((row) => row.replyTo === message.id)
			.map((row) => row.content);
		if (expect.final) {
			const final = posted.find(
				(row) => row.replyTo === message.id && row.content.startsWith(FINAL),
			);
			if (!final) problems.push(`#${key} 画好的图没有回覆到原本那则`);
			else if (final.at - Date.parse(message.timestamp) > expect.final)
				problems.push(
					`#${key} 画好的图太晚（${Math.round((final.at - Date.parse(message.timestamp)) / 1000)} 秒）`,
				);
			if (expect.finalAfter) {
				const other = posted.find(
					(row) =>
						row.replyTo === messages.get(expect.finalAfter)?.id &&
						row.content.startsWith(FINAL),
				);
				if (!other || !final || final.at < other.at)
					problems.push(`#${key} 应该排在 #${expect.finalAfter} 后面才画好`);
			}
		}
		if (expect.lastTypingBy) {
			const lastOff = Math.max(
				0,
				...typing.map((row) => row.off ?? Number.POSITIVE_INFINITY),
			);
			if (lastOff - Date.parse(message.timestamp) > expect.lastTypingBy)
				problems.push(
					`#${key} 的「正在输入」到 ${Math.round((lastOff - Date.parse(message.timestamp)) / 1000)} 秒才熄（同一则讯息的每一轮合起来应在 ${expect.lastTypingBy / 1000} 秒内）`,
				);
		}
		const anyText = posted.map((row) => row.content);
		for (const text of expect.posts ?? [])
			if (!anyText.includes(text)) problems.push(`#${key} 没有送出「${text}」`);
		for (const text of expect.once ?? [])
			if (anyText.filter((row) => row === text).length !== 1)
				problems.push(`#${key}「${text}」应该刚好送一次`);
		for (const text of expect.replies ?? [])
			if (!replies.includes(text)) problems.push(`#${key} 没有回覆「${text}」`);
		for (const text of expect.never ?? [])
			if (replies.includes(text)) problems.push(`#${key} 不该回覆「${text}」`);
		for (const text of expect.absent ?? [])
			if (posted.some((row) => row.content === text))
				problems.push(`#${key} 不该送出「${text}」`);
		if (
			expect.noStudio &&
			logs.some((line) => line.text.startsWith(`畫室 收到 #${message.id} `))
		)
			problems.push(`#${key} 不该交给画室`);
		if (expect.prefaceBy) {
			const preface = posted.find(
				(row) => row.replyTo === message.id && row.content === expect.preface,
			);
			if (!preface)
				problems.push(`#${key} 动手前没有先说「${expect.preface}」`);
			else if (preface.at - Date.parse(message.timestamp) > expect.prefaceBy)
				problems.push(
					`#${key} 先说的那句太晚（${Math.round((preface.at - Date.parse(message.timestamp)) / 1000)} 秒）`,
				);
		}
		if (expect.within) {
			const first = posted.find(
				(row) =>
					row.at >= Date.parse(message.timestamp) &&
					(row.replyTo === message.id ||
						(expect.posts ?? []).includes(row.content)),
			);
			if (!first || first.at - Date.parse(message.timestamp) > expect.within)
				problems.push(`#${key} 没有在 ${expect.within / 1000} 秒内回应`);
		}
		const received = logs.filter(
			(line) => line.text === `直接呼叫 收到 #${message.id}`,
		);
		const results = logs.filter((line) =>
			line.text.startsWith(`直接呼叫 结果 #${message.id} `),
		);
		if (received.length !== 1 || results.length !== 1)
			problems.push(
				`#${key} 的「收到／结果」纪录不成对（收到 ${received.length}、结果 ${results.length}）`,
			);
		else if (
			expect.status &&
			!results[0].text.includes(`status=${expect.status} `)
		)
			problems.push(
				`#${key} 结果应为 ${expect.status}：${results[0].text.replace(/^直接呼叫 结果 #\d+ /, '')}`,
			);
	}
	return problems;
}

// 聊天回合要画图：修正后交给画室（draw_request），照工具结果回一句；修正前在聊天回合里自己画
// （Krita 的预览与交付回覆原本那则），画完才回话。
const chatDraw = async (tools, turn, { minutes = 3, silent = false } = {}) => {
	if (tools.drawRequest) {
		const result = await tools.drawRequest({ brief: '畫一張圖 PRIVATE-BRIEF' });
		await tools.wait(1_500);
		if (!silent) tools.say(/前面還有/.test(result.message) ? QUEUED : GO);
		return;
	}
	await tools.wait(4_000);
	tools.tool('krita_batch', { action: 'start', width: 512, height: 512 });
	await tools.wait(30_000);
	await tools.reply('預覽 · 作品', turn.messageId);
	await tools.wait(minutes * 60_000 - 34_000);
	await tools.reply(FINAL, turn.messageId);
	tools.say('畫好了');
};
// 画室会话画一张：实际时间照 VM 上的中位数（约 3 分钟），预览与交付都回覆原本那则。
const studioDraw = async (turn, tools, minutes = 3) => {
	await tools.wait(10_000);
	tools.tool('krita_batch', { action: 'start', width: 512, height: 512 });
	await tools.wait(30_000);
	await tools.reply('預覽 · 作品', turn.messageId);
	await tools.wait(minutes * 60_000 - 40_000);
	await tools.reply(FINAL, turn.messageId);
	tools.say('畫好了');
};
const mention = `<@${BOT}>`;
const friend = { id: FRIEND, username: '小羅' };
const scenes = [
	{
		name: '事故：只 @、问「你怎么了」、再 @',
		messages: [
			{ key: 'A', at: 0, content: mention },
			{ key: 'Q', at: 31_120, content: '你怎麼了 PRIVATE-Q' },
			{ key: 'B', at: 35_379, content: mention },
		],
		// 修正前：空 @ 让她续画半天前的旧图（445 秒，含两轮补救）。
		async model(turn, tools) {
			if (turn.kind === 'rescue')
				return (await tools.wait(60_000), tools.say('這個我不畫啦'));
			if (turn.key === 'Q')
				return (await tools.wait(9_000), tools.say('我沒事啦'));
			if (turn.key === 'A') {
				await tools.wait(4_000);
				tools.tool('krita_batch', { action: 'start' });
				await tools.wait(316_000);
				tools.say('好啦畫好了，脖子拉短了。');
				return tools.rescue(2);
			}
			await tools.wait(9_000);
			tools.say('我在啦');
		},
		expect: {
			A: { replies: ['怎麼了？'], within: 5_000, status: 'bare-sent' },
			Q: { status: 'answered', never: [STUCK] },
			B: { posts: ['我在啦'], never: [STUCK], within: 30_000 },
		},
	},
	{
		name: '画图期间同频道另一则 @ 马上回话；画好回覆原本那则；画图时不亮「正在输入」',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一隻貓 PRIVATE-A` },
			{
				key: 'B',
				at: 20_000,
				content: `${mention} 今天星期幾 PRIVATE-B`,
				author: friend,
			},
		],
		async model(turn, tools) {
			if (turn.key === 'A') return chatDraw(tools, turn);
			await tools.wait(3_000);
			tools.say('今天星期五');
		},
		studio: (turn, tools) => studioDraw(turn, tools),
		typingMax: 30_000,
		expect: {
			A: {
				posts: [GO],
				within: 10_000,
				final: 240_000,
				never: [STUCK],
				status: 'answered',
			},
			B: {
				posts: ['今天星期五'],
				within: 15_000,
				never: [STUCK],
				status: 'answered',
			},
		},
	},
	{
		name: '第二个画图请求排队并告知，前一张画完才画它',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一隻貓 PRIVATE-A` },
			{
				key: 'C',
				at: 10_000,
				content: `${mention} 也幫我畫一隻狗 PRIVATE-C`,
				author: friend,
			},
		],
		async model(turn, tools) {
			return chatDraw(tools, turn);
		},
		studio: (turn, tools) => studioDraw(turn, tools),
		typingMax: 30_000,
		expect: {
			A: { posts: [GO], within: 10_000, final: 240_000, status: 'answered' },
			C: {
				posts: [QUEUED],
				within: 10_000,
				final: 480_000,
				finalAfter: 'A',
				never: [STUCK],
				status: 'answered',
			},
		},
	},
	{
		name: '交给画室后她没说话：替她说「好，我去畫」',
		messages: [{ key: 'A', at: 0, content: `${mention} 畫月亮 PRIVATE-A` }],
		async model(turn, tools) {
			return chatDraw(tools, turn, { silent: true });
		},
		studio: (turn, tools) => studioDraw(turn, tools, 1),
		typingMax: 30_000,
		expect: {
			A: {
				posts: [GO],
				within: 10_000,
				final: 120_000,
				never: [STUCK],
				status: 'draw-ack-sent',
			},
		},
	},
	{
		name: '背景画图失败：回一句简短说明',
		messages: [{ key: 'A', at: 0, content: `${mention} 畫一座城堡 PRIVATE-A` }],
		async model(turn, tools) {
			if (!tools.drawRequest) {
				await tools.wait(60_000);
				return tools.fail();
			}
			return chatDraw(tools, turn);
		},
		async studio(turn, tools) {
			await tools.wait(60_000);
			tools.fail();
		},
		typingMax: 30_000,
		expect: {
			A: {
				posts: [GO],
				replies: [STUDIO_FAILED],
				within: 10_000,
				never: [STUCK],
			},
		},
	},
	{
		name: '背景画图超时：停笔并说明，画室换下一张',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一幅超大的畫 PRIVATE-A` },
			{
				key: 'C',
				at: 5_000,
				content: `${mention} 畫一顆蘋果 PRIVATE-C`,
				author: friend,
			},
		],
		drawDeadlineMs: 300_000,
		async model(turn, tools) {
			return chatDraw(tools, turn, { minutes: turn.key === 'A' ? 12 : 1 });
		},
		async studio(turn, tools) {
			if (turn.key === 'A') return tools.wait(20 * 60_000);
			return studioDraw(turn, tools, 1);
		},
		typingMax: 30_000,
		expect: {
			A: {
				posts: [GO],
				replies: [STUDIO_TIMEOUT],
				within: 10_000,
				never: [STUCK],
			},
			C: { posts: [QUEUED], final: 420_000, never: [STUCK] },
		},
	},
	{
		name: '同频道 A 送讯慢、B 先送达：各记各的',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 問題A PRIVATE-A` },
			{ key: 'B', at: 1_000, content: `${mention} 問題B PRIVATE-B` },
		],
		sendDelay: async (content) => content === '答覆A' && (await delay(10_000)),
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say(turn.key === 'B' ? '答覆B' : '答覆A');
		},
		expect: {
			A: { posts: ['答覆A'], never: [STUCK], status: 'answered' },
			B: { posts: ['答覆B'], never: [STUCK], status: 'answered' },
		},
	},
	{
		name: 'A 的工具讯息在 B 那轮才送达：不算给 B',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 傳個東西 PRIVATE-A` },
			{ key: 'B', at: 10_000, content: `${mention} 說點什麼 PRIVATE-B` },
		],
		toolDelay: async (content) => content === '工具A' && (await delay(20_000)),
		async model(turn, tools) {
			if (turn.key === 'A') {
				await tools.wait(279_000);
				void tools.post('工具A');
				return tools.wait(60_000);
			}
			await tools.wait(25_000);
		},
		expect: {
			A: { replies: [STEPS], status: 'notice-sent' },
			B: { replies: [STUCK], status: 'fallback-sent' },
		},
	},
	{
		name: 'A 被放弃后才收尾：不清掉 B 的闸道验证',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 問題A PRIVATE-A` },
			{ key: 'B', at: 5_000, content: `${mention} 在嗎 PRIVATE-B` },
		],
		prepareDelay: async (key) => key === 'A' && (await delay(300_000)),
		async model(turn, tools) {
			await tools.wait(turn.key === 'B' ? 20_000 : 1_000);
			tools.say(turn.key === 'B' ? '在喔' : '答覆A');
		},
		expect: {
			A: { replies: [STEPS], never: ['答覆A'], status: 'notice-sent' },
			B: { posts: ['在喔'], never: [STUCK], status: 'answered' },
		},
	},
	{
		name: '单则 @ 模型正常结束但没有正文',
		messages: [{ key: 'A', at: 0, content: `${mention} 說點什麼 PRIVATE-A` }],
		async model(turn, tools) {
			await tools.wait(3_000);
		},
		expect: { A: { replies: [STUCK], status: 'fallback-sent' } },
	},
	{
		name: '单则 @ 回合被取消',
		messages: [{ key: 'A', at: 0, content: `${mention} 幫我看看 PRIVATE-A` }],
		async model(turn, tools) {
			await tools.wait(3_000);
			tools.cancelled();
		},
		expect: { A: { replies: [STUCK], status: 'fallback-sent' } },
	},
	{
		name: '附件下载卡住',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 看這張 PRIVATE-A`,
				attachments: [
					{
						id: '1',
						url: 'https://cdn.example/a.png',
						filename: 'a.png',
						size: 10,
						content_type: 'image/png',
					},
				],
			},
		],
		fetch: () => new Promise(() => {}),
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say('看到了');
		},
		expect: { A: { replies: [STEPS], status: 'notice-sent' } },
	},
	{
		name: '附件下载失败：日志不记附件档名与网址',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 看這份 PRIVATE-A`,
				attachments: [
					{
						id: '1',
						url: 'https://cdn.example/PRIVATE-FILE.pdf',
						filename: 'PRIVATE-FILE.pdf',
						size: 10,
						content_type: 'application/pdf',
					},
				],
			},
		],
		fetch: async (url) => {
			throw new TypeError(`fetch failed: ${url}`);
		},
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say('檔案打不開耶');
		},
		expect: { A: { posts: ['檔案打不開耶'], status: 'answered' } },
	},
	{
		name: '附件下载中收到 /stop：不再送进模型、不再送答',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 看這張 PRIVATE-A`,
				attachments: [
					{
						id: '1',
						url: 'https://cdn.example/a.png',
						filename: 'a.png',
						size: 10,
						content_type: 'image/png',
					},
				],
			},
			{ key: 'S', at: 5_000, content: '/stop' },
		],
		fetch: async () => {
			await delay(20_000);
			return new globalThis.Response(new Uint8Array([1, 2, 3]));
		},
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say('看到了');
		},
		expect: { A: { never: [STUCK, '看到了'], status: 'stopped' } },
		check: ({ posted }) =>
			posted.some((row) => row.content === '看到了')
				? ['/stop 之后还是送了答覆']
				: [],
	},
	{
		name: 'flush 卡住',
		messages: [{ key: 'A', at: 0, content: `${mention} 你好 PRIVATE-A` }],
		flush: () => new Promise(() => {}),
		async model(turn, tools) {
			await tools.wait(3_000);
			tools.say('嗨嗨');
		},
		expect: { A: { posts: ['嗨嗨'], status: 'answered' } },
	},
	{
		name: '说「我查一下」后自动续做（同一个 Discord ID）',
		messages: [{ key: 'A', at: 0, content: `${mention} 幫我查 PRIVATE-A` }],
		async model(turn, tools) {
			if (turn.round === 1)
				return (await tools.wait(2_000), tools.say('我查一下'));
			await tools.wait(5_000);
			tools.say('查到了：明天會下雨');
		},
		expect: {
			A: { once: ['我查一下', '查到了：明天會下雨'], status: 'answered' },
		},
	},
	{
		name: '自动续做不重新计时：同一则讯息的「正在输入」合起来不超过期限',
		messages: [{ key: 'A', at: 0, content: `${mention} 幫我找資料 PRIVATE-A` }],
		async model(turn, tools) {
			if (turn.round === 1)
				return (await tools.wait(200_000), tools.say('我找一下'));
			await tools.wait(200_000);
			tools.say('找到了');
		},
		expect: {
			A: {
				posts: ['我找一下'],
				replies: [STEPS],
				never: ['找到了'],
				lastTypingBy: DEADLINE_MS + 1_000,
				status: 'notice-sent',
			},
		},
	},
	{
		// 主人：一般聊天常常 20～60 秒，几乎每次都先插「等我一下」，不像真人。只有交给画室才可能先说。
		name: '一般聊天慢一点（45 秒）也不先插「等我一下」',
		messages: [{ key: 'A', at: 0, content: `${mention} 查天氣 PRIVATE-A` }],
		async model(turn, tools) {
			await tools.wait(45_000);
			tools.say('晴天');
		},
		expect: {
			A: {
				posts: ['晴天'],
				absent: ['等我一下，我弄一下'],
				status: 'answered',
			},
		},
	},
	{
		// 2026-11-28 真频道验收：换气（huanqi）要画室「落盘进度、请人手动压缩」，画室照做、回一段文字就结束，
		// 画室把第一个有文字的回合当成结果，4 次都判失败。
		name: '画室收到换气提示、回一段「需要手动压缩」就结束：期限内接着画完交付',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 可以幫我畫一隻小鯨魚嗎 PRIVATE-A`,
			},
		],
		async model(turn, tools) {
			return chatDraw(tools, turn);
		},
		async studio(turn, tools) {
			if (!/接著畫/.test(turn.text)) {
				await tools.wait(10_000);
				tools.tool('krita_batch', { action: 'start', width: 512, height: 512 });
				await tools.wait(40_000);
				tools.say('**需要手動壓縮。** 進度：已建畫布，下一步畫身體。');
				return;
			}
			return studioDraw(turn, tools, 1);
		},
		typingMax: 30_000,
		expect: {
			A: {
				posts: [GO],
				final: 300_000,
				never: [STUDIO_FAILED, STUCK],
				status: 'answered',
			},
		},
	},
	{
		// 同日第 2 轮：画室回了一句、换气排了补救轮，补救轮被聊天回合的 discord-turn-answered 中止。
		name: '画室的补救轮不被聊天回合的 discord-turn-answered 中止，照样画完',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一隻小鯨魚 PRIVATE-A` },
		],
		async model(turn, tools) {
			return chatDraw(tools, turn);
		},
		// 补救轮的讯息不是群友的讯息，Krita 核对不到请求者、交付不了（正式环境也一样），
		// 所以要靠画室自己「接着画」那一轮（绑着原本那则请求）才画得完。
		async studio(turn, tools) {
			if (turn.kind === 'rescue')
				return (await tools.wait(5_000), tools.say('嗯'));
			if (/接著畫/.test(turn.text)) return studioDraw(turn, tools, 1);
			await tools.wait(20_000);
			tools.say('我先想一下構圖');
			return tools.rescue(1);
		},
		typingMax: 30_000,
		expect: {
			A: {
				posts: [GO],
				final: 300_000,
				never: [STUDIO_FAILED, STUCK],
				status: 'answered',
			},
		},
	},
	{
		// 同日第 6、8 则：画室失败以后，跟画图无关的 @ 她也呼叫 draw_request，回「我去畫」接着又「卡住了」。
		// 这里的模型每则都先呼叫 draw_request（最坏的情况），要靠程式挡下。
		name: '画室失败以后，一般聊天不会被交给画室（程式挡下，不只靠提示词）',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 可以幫我畫一隻小鯨魚嗎 PRIVATE-A`,
			},
			{
				key: 'B',
				at: 120_000,
				content: `${mention} 你最喜歡什麼顏色 PRIVATE-B`,
			},
			{
				key: 'C',
				at: 240_000,
				content: `${mention} 你畫畫的時候還能聊天嗎 PRIVATE-C`,
			},
		],
		async model(turn, tools) {
			if (!tools.drawRequest) {
				await tools.wait(3_000);
				return tools.say(turn.key === 'A' ? GO : '藍色吧');
			}
			const result = await tools.drawRequest({
				brief: '畫小鯨魚 PRIVATE-BRIEF',
			});
			await tools.wait(1_500);
			tools.say(result.ok ? GO : turn.key === 'B' ? '藍色吧' : '可以啊');
		},
		// 守门员（真的是另问一次模型）：只有 A 是在请她画。
		gate: (facts) => facts.text.includes('可以幫我畫一隻小鯨魚嗎'),
		async studio(turn, tools) {
			await tools.wait(10_000);
			tools.fail();
		},
		typingMax: 30_000,
		expect: {
			A: { posts: [GO], replies: [STUDIO_FAILED], never: [STUCK] },
			B: {
				posts: ['藍色吧'],
				never: [GO, STUDIO_FAILED, STUCK],
				noStudio: true,
				status: 'answered',
			},
			C: {
				posts: ['可以啊'],
				never: [GO, STUDIO_FAILED, STUCK],
				noStudio: true,
				status: 'answered',
			},
		},
	},
	{
		// 同日第 4 则：回合正常答完，送答前的核对（向 Discord 重新取原讯息，3 秒期限）没过，答覆被丢掉。
		name: '连 @ 第二则：送答前的核对第一次没过，隔一下再核对就送出',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 晚餐吃什麼好 PRIVATE-A` },
			{ key: 'B', at: 5_000, content: `${mention} 想吃點熱的 PRIVATE-B` },
		],
		deliverMiss: (() => {
			let missed = 0;
			return (key) => key === 'B' && missed++ === 0;
		})(),
		async model(turn, tools) {
			await tools.wait(8_000);
			tools.say(turn.key === 'A' ? '白飯配罐頭' : '湯麵吧');
		},
		expect: {
			A: { posts: ['白飯配罐頭'], never: [STUCK], status: 'answered' },
			B: { posts: ['湯麵吧'], never: [STUCK], status: 'answered' },
		},
	},
	{
		name: '做太久到期限，排在后面的 @ 仍然有回应',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 整理一大堆資料 PRIVATE-A` },
			{ key: 'B', at: 36_000, content: `${mention} 在嗎 PRIVATE-B` },
		],
		async model(turn, tools) {
			if (turn.kind === 'rescue')
				return (await tools.wait(60_000), tools.say('這個我不做啦'));
			if (turn.key === 'A') {
				await tools.wait(445_000);
				tools.say('整理好了');
				return tools.rescue(2);
			}
			await tools.wait(9_000);
			tools.say('在喔');
		},
		check: ({ agent }) =>
			agent.cancels.some(
				(row) => row.reason === 'discord-turn-deadline' && row.keepInbox,
			)
				? []
				: ['到期限没有取消自己的回合（或没有保留 inbox）'],
		expect: {
			A: { replies: [STEPS], status: 'notice-sent' },
			B: { posts: ['在喔'], never: [STUCK], status: 'answered' },
		},
	},
	{
		name: '答完了，后面排着补救轮：不等它，也停掉它',
		messages: [{ key: 'A', at: 0, content: `${mention} 講個笑話 PRIVATE-A` }],
		async model(turn, tools) {
			if (turn.kind === 'rescue')
				return (await tools.wait(60_000), tools.say('這個我不講啦'));
			await tools.wait(20_000);
			tools.say('好啦講完了');
			tools.rescue(2);
		},
		// 补救讯息还在 inbox 就移掉，已经开跑就取消（keepInbox，别人的讯息不动）；补救轮不能有产出。
		check: ({ agent }) =>
			agent.cancels.every(
				(row) => row.reason === 'discord-turn-answered' && row.keepInbox,
			) &&
			!agent.events.some(
				(event) =>
					event.type === 'assistant/message' &&
					JSON.stringify(event.data).includes('這個我不講啦'),
			) &&
			agent.queue.length === 0
				? []
				: ['补救轮没有被停掉（只该停掉自己的补救轮、保留 inbox）'],
		expect: {
			A: { posts: ['好啦講完了'], never: [STUCK], status: 'answered' },
		},
	},
	{
		name: '送讯出错：日志只有错误类别，补一句固定文字',
		messages: [{ key: 'A', at: 0, content: `${mention} 你好 PRIVATE-A` }],
		prepare: async (text) => {
			throw new Error(`送不出去：${text} PRIVATE-ERR`);
		},
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say('嗨 PRIVATE-REPLY');
		},
		expect: { A: { replies: [STUCK], status: 'fallback-sent' } },
	},
	{
		name: '文字送出了、贴图上传失败：不再补「卡住了」',
		messages: [{ key: 'A', at: 0, content: `${mention} 你好 PRIVATE-A` }],
		prepare: async (text) => ({
			text,
			files: [{ filename: 'sticker.gif', data: new Uint8Array(1) }],
		}),
		filesFail: async () => {
			throw new Error(
				'discord REST POST /channels/x/messages failed: 500 PRIVATE-UP',
			);
		},
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say('嗨嗨');
		},
		expect: { A: { posts: ['嗨嗨'], never: [STUCK], status: 'answered' } },
	},
	{
		name: '/stop 停掉的不补「卡住了」',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 做很久的事 PRIVATE-A` },
			{ key: 'S', at: 10_000, content: '/stop' },
		],
		async model(turn, tools) {
			await tools.wait(200_000);
			tools.say('做完了');
		},
		expect: { A: { never: [STUCK], status: 'stopped' } },
	},
	{
		name: '不算「只 @」：附 PDF、Discord 贴图、引用抓不到、她一分钟内刚说过话',
		messages: [
			{
				key: 'P',
				at: 0,
				content: mention,
				attachments: [
					{
						id: '1',
						url: 'https://cdn.example/a.pdf',
						filename: 'a.pdf',
						size: 10,
						content_type: 'application/pdf',
					},
				],
			},
			{
				key: 'K',
				at: 30_000,
				content: mention,
				author: friend,
				extra: { sticker_items: [{ id: '9', name: 'wave' }] },
			},
			{
				key: 'R',
				at: 90_000,
				content: mention,
				author: { id: '1000000000000000006', username: '阿明' },
				extra: {
					message_reference: {
						message_id: '1999999999999999999',
						channel_id: CHANNEL,
					},
				},
			},
			{
				key: 'N',
				at: 100_000,
				content: mention,
				author: { id: '1000000000000000007', username: '小美' },
			},
		],
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say(`收到 ${turn.key}`);
		},
		expect: {
			P: {
				posts: ['收到 P'],
				never: ['怎麼了？', '嗯？怎麼了', '我在，怎麼了？'],
				status: 'answered',
			},
			K: {
				posts: ['收到 K'],
				never: ['怎麼了？', '嗯？怎麼了', '我在，怎麼了？'],
				status: 'answered',
			},
			R: {
				posts: ['收到 R'],
				never: ['怎麼了？', '嗯？怎麼了', '我在，怎麼了？'],
				status: 'answered',
			},
			N: {
				posts: ['收到 N'],
				never: ['怎麼了？', '嗯？怎麼了', '我在，怎麼了？'],
				status: 'answered',
			},
		},
	},
	{
		name: '画室回一句短话时 Discord 一直不回：不卡住画室，下一张照画',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一座城堡 PRIVATE-A` },
			{
				key: 'C',
				at: 5_000,
				content: `${mention} 畫一顆蘋果 PRIVATE-C`,
				author: friend,
			},
		],
		// 「卡住了」那句永远送不出去（不管走桥接的 createMessage 还是 REST）。
		sendDelay: (content) => content === STUDIO_FAILED && new Promise(() => {}),
		toolDelay: (content) => content === STUDIO_FAILED && new Promise(() => {}),
		async model(turn, tools) {
			return chatDraw(tools, turn, { minutes: 1 });
		},
		async studio(turn, tools) {
			if (turn.key === 'A') {
				await tools.wait(60_000);
				return tools.fail();
			}
			return studioDraw(turn, tools, 1);
		},
		typingMax: 30_000,
		check({ logs, messages }) {
			const id = messages.get('A')?.id;
			return logs.some(
				(line) =>
					line.text.startsWith(`畫室 结果 #${id} status=failed `) &&
					line.text.includes('note=timeout'),
			)
				? []
				: ['画室那句短话送不出去时，没有到期限就放弃'];
		},
		expect: {
			A: { posts: [GO], within: 10_000, never: [STUCK] },
			C: { posts: [QUEUED], final: 330_000, never: [STUCK] },
		},
	},
	{
		name: '请求讯息被删了：画室安静停掉，图不贴成一般群讯',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 畫一隻貓 PRIVATE-A`,
				deleteAt: 60_000,
			},
		],
		async model(turn, tools) {
			return chatDraw(tools, turn);
		},
		// 最坏的情况：画室会话照样画完，交付时 fail_if_not_exists=false（会掉成一般讯息）。
		studio: (turn, tools) => studioDraw(turn, tools),
		typingMax: 30_000,
		check({ logs, posted, messages }) {
			const problems = [];
			const id = messages.get('A')?.id;
			if (posted.some((row) => row.content.startsWith(FINAL)))
				problems.push('请求被删以后，画好的图还是贴出来了');
			for (const row of posted.filter((row) => row.orphan))
				problems.push(
					`回覆对象被删，「${row.content.slice(0, 12)}」掉成一般群讯`,
				);
			if (
				!logs.some((line) =>
					line.text.startsWith(`畫室 结果 #${id} status=deleted `),
				)
			)
				problems.push('画室没有因为请求被删而停下');
			return problems;
		},
		expect: {
			A: { posts: [GO], within: 10_000, never: [STUCK, STUDIO_FAILED] },
		},
	},
	{
		name: 'A 的工具讯息跨轮才发出、没挂回复：算给 A，不算给 B',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 傳個東西 PRIVATE-A` },
			{ key: 'B', at: 10_000, content: `${mention} 說點什麼 PRIVATE-B` },
		],
		async model(turn, tools) {
			if (turn.key === 'A') {
				await tools.wait(270_000);
				// 工具在 A 那轮开始，拖了 20 秒才真的送出：那时 A 已到期限、B 正在跑。
				void tools.post('工具A', { after: 20_000 });
				return tools.wait(60_000);
			}
			await tools.wait(25_000);
		},
		check({ posted, messages }) {
			const sent = posted.find((row) => row.content === '工具A');
			const b = messages.get('B');
			const bStart = Date.parse(b?.timestamp ?? '');
			return sent && sent.at > bStart + 270_000
				? []
				: ['工具A 应该在 B 那轮才送出（情境本身没有重现跨轮送讯）'];
		},
		expect: {
			A: { replies: [STEPS], status: 'notice-sent' },
			B: { replies: [STUCK], status: 'fallback-sent' },
		},
	},
	{
		// 部署前审查（2026-11-28）：画室先失败了，聊天那轮还没结束，20 秒到了照样补「等我一下」，
		// 这轮没说话又补「好，我去畫」。画室已经回过「卡住了」，这两句都不该再出现。
		name: '画室先失败了：不再补「等我一下」和「好，我去畫」',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一隻小鯨魚 PRIVATE-A` },
		],
		async model(turn, tools) {
			if (tools.drawRequest)
				await tools.drawRequest({ brief: '小鯨魚 PRIVATE-BRIEF' });
			// 聊天那轮拖了一阵、没说话（最坏的情况）。
			await tools.wait(25_000);
		},
		async studio(turn, tools) {
			await tools.wait(1_000);
			tools.fail();
		},
		typingMax: 30_000,
		expect: {
			A: {
				replies: [STUDIO_FAILED],
				never: ['等我一下，我弄一下', GO, STUCK],
			},
		},
	},
	{
		// 部署前审查：讯息在回合中被删（撤销），送答前的核对不会过；不能再走一般备援补「卡住了」
		// （回覆对象不在了，会掉成一般群讯）。
		name: '讯息在回合中被删：不补「卡住了」，也不掉成一般群讯',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 晚餐吃什麼 PRIVATE-A`,
				deleteAt: 3_000,
			},
		],
		async model(turn, tools) {
			await tools.wait(5_000);
			tools.say('吃麵');
		},
		check({ posted }) {
			return posted
				.filter((row) => row.orphan || row.content === STUCK)
				.map((row) => `讯息被删以后还送出「${row.content.slice(0, 12)}」`);
		},
		expect: { A: { never: [STUCK], absent: [STUCK], status: 'revoked' } },
	},
	{
		// 部署前审查：「請問你是怎麼畫畫的」「先不要畫」、带附件的「描述一下這張圖」被当成要画，
		// 「幫我做一張頭像」反而被挡。模型每则都先呼叫 draw_request（最坏的情况），要靠程式判断。
		name: '要不要画：询问、否定、描述图片都不交给画室；「幫我做一張頭像」交给画室',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 請問你是怎麼畫畫的 PRIVATE-A` },
			{ key: 'B', at: 60_000, content: `${mention} 先不要畫 PRIVATE-B` },
			{
				key: 'C',
				at: 120_000,
				content: `${mention} 描述一下這張圖 PRIVATE-C`,
				attachments: [
					{
						id: '1999999999999999001',
						filename: 'a.png',
						content_type: 'image/png',
						size: 10,
						url: 'https://cdn.discordapp.com/attachments/1/2/a.png',
					},
				],
			},
			{ key: 'D', at: 180_000, content: `${mention} 幫我做一張頭像 PRIVATE-D` },
		],
		fetch: async () => new globalThis.Response(new Uint8Array([1, 2, 3])),
		async model(turn, tools) {
			if (!tools.drawRequest) {
				await tools.wait(2_000);
				return tools.say('嗯');
			}
			const result = await tools.drawRequest({ brief: '頭像 PRIVATE-BRIEF' });
			await tools.wait(1_500);
			tools.say(result.ok ? GO : '嗯');
		},
		// 守门员（真的是另问一次模型，实测见 draw-intent-cases.mjs）：只有 D 是在请她画。
		gate: (facts) => facts.text.includes('幫我做一張頭像'),
		check: ({ gateSeen }) => {
			if (!gateSeen) return [];
			const problems = [];
			if (gateSeen.length !== 4)
				problems.push(`守门员应该看了 4 则，实际 ${gateSeen.length} 则`);
			if (
				gateSeen.some((facts) =>
					JSON.stringify(facts).includes('PRIVATE-BRIEF'),
				)
			)
				problems.push('守门员看到了聊天模型写的 brief（可能已经被带偏）');
			if (
				gateSeen.find((facts) => facts.text.includes('描述一下這張圖'))
					?.images !== 1
			)
				problems.push('守门员不知道 C 带了一张图');
			return problems;
		},
		studio: (turn, tools) => studioDraw(turn, tools, 1),
		typingMax: 30_000,
		expect: {
			A: { posts: ['嗯'], never: [GO], noStudio: true, status: 'answered' },
			B: { never: [GO], noStudio: true, status: 'answered' },
			C: { never: [GO], noStudio: true, status: 'answered' },
			D: { posts: [GO], final: 300_000, never: [STUCK] },
		},
	},
	{
		// 第 4 轮：守门员没回（逾时、出错、回的不是 JSON）就当成不画，不交给画室；她照常回话、不补「卡住了」。
		name: '要不要画的守门员逾时：不交给画室，照常回话',
		messages: [{ key: 'A', at: 0, content: `${mention} 畫一隻貓 PRIVATE-A` }],
		async model(turn, tools) {
			if (!tools.drawRequest) {
				await tools.wait(2_000);
				return tools.say('嗯');
			}
			const result = await tools.drawRequest({ brief: '貓 PRIVATE-BRIEF' });
			await tools.wait(1_500);
			tools.say(result.ok ? GO : '你再說一次要畫什麼？');
		},
		gate: () => ({
			allow: false,
			intent: 'error',
			error: 'timeout',
			ms: 20_000,
		}),
		studio: (turn, tools) => studioDraw(turn, tools, 1),
		typingMax: 30_000,
		expect: {
			A: {
				posts: ['你再說一次要畫什麼？'],
				never: [GO, STUCK],
				noStudio: true,
				status: 'answered',
			},
		},
	},
	{
		// 复验④：讯息在回合中被删，这一轮一直做到期限：不能再发期限的提示（回覆对象不在了，会掉成一般群讯）。
		name: '讯息被删以后撞到期限：不发期限提示，也不补「卡住了」',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 晚餐吃什麼 PRIVATE-A`,
				deleteAt: 3_000,
			},
		],
		async model(turn, tools) {
			await tools.wait(400_000);
		},
		check({ posted }) {
			return posted.map(
				(row) => `讯息被删以后还送出「${row.content.slice(0, 12)}」`,
			);
		},
		expect: {
			A: { never: [STUCK, STEPS], absent: [STUCK, STEPS], status: 'revoked' },
		},
	},
	{
		// 复验④：讯息已经被删，但删除事件还没到；送答前的核对向 Discord 取原讯息，回 404 Unknown Message。
		// 这也是撤销：不补「卡住了」，也不掉成一般群讯。
		name: '删除事件还没到、REST 已经查不到原文：不补「卡住了」',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 晚餐吃什麼 PRIVATE-A`,
				goneAt: 3_000,
			},
		],
		realCheck: true,
		async model(turn, tools) {
			await tools.wait(5_000);
			tools.say('吃麵');
		},
		check({ posted }) {
			return posted.map(
				(row) => `讯息被删以后还送出「${row.content.slice(0, 12)}」`,
			);
		},
		expect: { A: { never: [STUCK], absent: [STUCK], status: 'revoked' } },
	},
	{
		// 复验⑤：Discord 回得慢，「等我一下」20 秒时开始送、90 秒才送达；画室 70 秒就失败了，
		// 失败那句不能比「等我一下」先到（修正前：失败通知 90 秒先到，「等我一下」110 秒才到）。
		name: 'Discord 慢：「等我一下」还在送时画室失败了，失败那句等它送完才送',
		messages: [
			{ key: 'A', at: 0, content: `${mention} 畫一隻小鯨魚 PRIVATE-A` },
		],
		sendDelay: async (content) =>
			content === '等我一下，我弄一下' && (await delay(90_000)),
		async model(turn, tools) {
			if (tools.drawRequest)
				await tools.drawRequest({ brief: '小鯨魚 PRIVATE-BRIEF' });
			// 聊天那轮交给画室以后一直没说话（最坏的情况），比画室失败还晚结束。
			await tools.wait(100_000);
		},
		// 画室每轮 17 秒没画成、接着画到第 4 轮：大约 70 秒时整张结束。
		async studio(turn, tools) {
			await tools.wait(17_000);
			tools.fail();
		},
		typingMax: 120_000,
		check({ posted }) {
			const wait = posted.findIndex(
				(row) => row.content === '等我一下，我弄一下',
			);
			const failed = posted.findIndex((row) => row.content === STUDIO_FAILED);
			if (wait < 0 || failed < 0)
				return ['情境本身没有重现「等我一下」与失败那句都送出'];
			return failed < wait
				? [
						`失败那句（${seconds(posted[failed].at)}s）比「等我一下」（${seconds(posted[wait].at)}s）先到`,
					]
				: [];
		},
		expect: { A: { replies: [STUDIO_FAILED], never: [STUCK, GO] } },
	},
	{
		// 复验②：回放接上的「她当时的回答」要是实际送出的字：群聊送出前会拿掉 [sticker:…] 这种合成字、
		// 遮掉机密；记成过滤前的，回放会把拿掉的字又接回去。
		name: '聊天回放记下的是实际送出的字（拿掉的合成字、遮掉的机密都不在）',
		messages: [{ key: 'A', at: 0, content: `${mention} 早安 PRIVATE-A` }],
		prepare: (text) => ({
			text: text
				.replace(/\[sticker:[^\]]*\]/gu, '')
				.replace(/PRIVATE-KEY-\d+/gu, '［已遮蔽］')
				.trim(),
			files: [],
		}),
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say('早安 [sticker:wave] 金鑰是 PRIVATE-KEY-123');
		},
		check({ historySent, messages }) {
			const id = messages.get('A')?.id;
			const rows = (historySent ?? []).filter((row) => row.event === id);
			if (!rows.length) return ['回放没有记下她对 A 送出的话'];
			return rows.some((row) => /\[sticker|PRIVATE-KEY/u.test(row.text))
				? ['回放记的是过滤前的字（拿掉的合成字或机密又会被接回去）']
				: rows.some((row) => row.text.includes('［已遮蔽］'))
					? []
					: [`回放记的字跟送出的不一样：${rows[0].text.slice(0, 20)}`];
		},
		expect: { A: { never: [STUCK], status: 'answered' } },
	},
	// ---- Sol 部署前审查：送答前的核对过了，POST 等待或重试的期间原讯息才被删 ----
	{
		name: '送答核对通过以后、POST 期间原讯息被删：回答不掉成一般群讯，不补「卡住了」',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 晚餐吃什麼 PRIVATE-A`,
				deleteOnSend: '吃麵吧',
			},
		],
		async model(turn, tools) {
			await tools.wait(3_000);
			tools.say(`[回覆 #${turn.messageId}] 吃麵吧`);
		},
		check({ posted }) {
			return posted
				.filter((row) => row.orphan || row.content === STUCK)
				.map((row) => `原讯息被删以后还送出「${row.content.slice(0, 12)}」`);
		},
		expect: { A: { absent: [STUCK, '吃麵吧'], status: 'revoked' } },
	},
	{
		name: '只回贴图：POST 期间原讯息被删、删除事件漏了：贴图不掉成一般群讯，不补「卡住了」',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 早安 PRIVATE-A`,
				deleteOnFiles: true,
				silent: true,
			},
		],
		prepare: async (text) => ({
			text: text.replace(/\[sticker:[^\]]*\]/gu, '').trim(),
			files: [{ filename: 'wave.gif', data: new Uint8Array(1) }],
		}),
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say(`[回覆 #${turn.messageId}] [sticker:wave]`);
		},
		check({ posted }) {
			return posted.map(
				(row) => `原讯息被删以后还送出「${row.content.slice(0, 12)}」`,
			);
		},
		expect: { A: { absent: [STUCK], status: 'revoked' } },
	},
	{
		name: '她回覆的那则（[回覆 #编号]）已经被删、叫她的那则还在：改回覆叫她的那则',
		messages: [
			{
				key: 'O',
				at: 0,
				author: friend,
				content: '早安 PRIVATE-O',
				goneAt: 5_000,
			},
			{ key: 'A', at: 10_000, content: `${mention} 他剛剛說什麼 PRIVATE-A` },
		],
		async model(turn, tools) {
			await tools.wait(2_000);
			tools.say(`[回覆 #${turn.idOf('O')}] 他說早安`);
		},
		check({ posted }) {
			return posted
				.filter((row) => row.orphan)
				.map((row) => `「${row.content.slice(0, 12)}」掉成一般群讯`);
		},
		expect: {
			A: { replies: ['他說早安'], never: [STUCK], status: 'answered' },
		},
	},
	{
		name: '画室交图时请求已被删、删除事件漏了：画室记成撤回停下，不接着画、不补话',
		messages: [
			{
				key: 'A',
				at: 0,
				content: `${mention} 畫一隻貓 PRIVATE-A`,
				goneAt: 60_000,
			},
		],
		async model(turn, tools) {
			return chatDraw(tools, turn);
		},
		// 照移植后的 krita-tools：交付用严格参照；被拒时工具把错误交回给画室会话，它照样结束这一轮。
		async studio(turn, tools) {
			await tools.wait(10_000);
			tools.tool('krita_batch', { action: 'start', width: 512, height: 512 });
			await tools.wait(120_000);
			await tools
				.reply(FINAL, turn.messageId, { strict: true })
				.catch(() => tools.say('交付失敗'));
		},
		typingMax: 30_000,
		check({ logs, posted, messages, studioAgents }) {
			const problems = [];
			const id = messages.get('A')?.id;
			for (const row of posted.filter((row) => row.orphan))
				problems.push(`「${row.content.slice(0, 12)}」掉成一般群讯`);
			if (
				!logs.some((line) =>
					line.text.startsWith(`畫室 结果 #${id} status=deleted `),
				)
			)
				problems.push('画室没有把被删的请求记成撤回（status=deleted）');
			const rounds = studioAgents
				.flatMap((agent) => agent.events)
				.filter(
					(event) =>
						event.type === 'user/message' &&
						event.data?.source?.kind !== 'loop-guard',
				).length;
			if (rounds > 1)
				problems.push(`请求已经不在，画室还接着画（共 ${rounds} 轮）`);
			return problems;
		},
		expect: {
			A: { posts: [GO], within: 10_000, never: [STUCK, STUDIO_FAILED] },
		},
	},
];

// 「正在输入」被限流：拿副本里真正的 DiscordRest 与 beginTypingFor 跑。第一次 typing 回 429（retry_after 1 秒），
// 0.5 秒时熄灯；熄灯以后不能再送 typing。
async function typingRateLimited() {
	sceneStart = START + sceneCount++ * 3_600_000;
	mock.timers.setTime(sceneStart);
	const posts = [];
	const fetch = async (url, options = {}) => {
		posts.push({ at: Date.now(), url, signal: options.signal });
		if (posts.length === 1)
			return new globalThis.Response(JSON.stringify({ retry_after: 1 }), {
				status: 429,
			});
		return new globalThis.Response(null, { status: 204 });
	};
	const DiscordRest = realDiscordRest(fetch);
	const rest = new DiscordRest({ token: 'x' });
	const beginTypingFor = new Function(
		'scope',
		`with (scope) { ${typingSource}; return beginTypingFor; }`,
	)(
		new Proxy(
			{ ...guard, rest, config: { typingIntervalMs: 8_000 } },
			{
				has: () => true,
				get: (target, key) =>
					key === Symbol.unscopables
						? undefined
						: key in target
							? target[key]
							: globalThis[key],
			},
		),
	);
	const stop = beginTypingFor(CHANNEL);
	for (let index = 0; index < 4; index++) {
		mock.timers.tick(125);
		for (let round = 0; round < 6; round++) await realImmediate();
	}
	stop();
	const stoppedAt = Date.now();
	for (let index = 0; index < 120; index++) {
		mock.timers.tick(250);
		for (let round = 0; round < 6; round++) await realImmediate();
	}
	const after = posts.filter(
		(row) => row.at > stoppedAt && !row.signal?.aborted,
	);
	return after.length
		? [
				`熄灯后又送了 ${after.length} 次 typing（第一次在熄灯后 ${Math.round((after[0].at - stoppedAt) / 100) / 10} 秒）`,
			]
		: [];
}

// ---- 用副本里真的 social runtime、krita-tools、画室与 DiscordRest 跑的检查（第 3 轮审查） ----
const engine = {
	blank: () => ({ policy: {} }),
	recall: (data) => ({ selected: data.memories.map((m) => ({ m })) }),
};
// 1×1 的 PNG（Krita 交付的替身）。
const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const work = (n) => 'work-' + String(n).padStart(24, '0');
async function realRuntime(groupTools) {
	const { SocialRuntime } = await import(
		pathToFileURL(join(runtimeDir, 'index.mjs')).href
	);
	const stateRoot = mkdtempSync(join(tmpdir(), 'typing-hang-runtime-'));
	const runtime = new SocialRuntime(
		{ get: () => undefined },
		{
			stateRoot,
			ownerIds: [OWNER],
			allowedChannels: ['*'],
			groupCwd: '/srv/dsh/discord',
			groupTools,
		},
		engine,
	);
	// 要不要画的守门员是另问一次模型；这些检查不连模型，当成「是在请她画」。
	runtime.drawGate = async () => ({
		allow: true,
		intent: 'new',
		ms: 0,
		usage: {},
	});
	// 照正式宿主的规则登记 release 里的全部工具（跟 index.mjs 的 apply 同一份清单、同样包上送讯来源）：
	// 少了 output、output schema 用了宿主不支援的关键字、timeoutMs 不对，这里就会丢错。
	currentHost = contract.hostTools();
	for (const tool of await releaseTools(runtime))
		currentHost.register(
			guard.socialSendOriginTool
				? guard.socialSendOriginTool(tool, () => undefined)
				: tool,
		);
	return {
		runtime,
		host: currentHost,
		cleanup: () => rmSync(stateRoot, { recursive: true, force: true }),
	};
}
// 照宿主规则检查的工具登记处（realRuntime 建的那一个）；runtimeAgent 的 tools／systemPrompt 从它来。
let currentHost;
async function releaseTools(runtime) {
	const load = (file) => import(pathToFileURL(join(runtimeDir, file)).href);
	const [
		{ kritaTools },
		{ discordTools },
		{ chatTools },
		{ gifTools },
		{ balanceTools },
	] = await Promise.all(
		[
			'krita-tools.mjs',
			'discord-tools.mjs',
			'chat-tools.mjs',
			'gif-tools.mjs',
			'balance-tool.mjs',
		].map(load),
	);
	return [
		runtime.rememberTool(),
		...kritaTools(runtime),
		...(studioModule?.drawRequestTool
			? [studioModule.drawRequestTool(runtime)]
			: []),
		...discordTools(
			runtime,
			async (text) => text,
			(text) => text,
		),
		...chatTools(runtime),
		...gifTools(runtime),
		...balanceTools(runtime),
	];
}
// 挂在真 runtime 上的假会话：记下系统提示的每一段、工具清单、inbox 监听；followup 跑 model。
function runtimeAgent(id, { cwd = '/srv/dsh/discord', model } = {}) {
	const agent = {
		id,
		events: [],
		seq: 0,
		contexts: [],
		allowed: undefined,
		listeners: new Map(),
		inbox: { nextTurn: [], nextStep: [], remove: () => false },
		session: { id, header: { cwd }, snapshotEvents: () => agent.events },
		ctx: {
			on: (name, listener) => agent.listeners.set(name, listener),
		},
		push(type, data) {
			agent.events.push({ seq: ++agent.seq, type, time: Date.now(), data });
		},
		// 模型看得到的系统提示（每一段都展开）。
		prompt: () =>
			agent.contexts
				.map((row) => (typeof row.text === 'function' ? row.text() : row.text))
				.join('\n'),
		activity: Promise.resolve(),
		followup(message) {
			agent.listeners.get('agent/inbox/inserted')?.({ message });
			agent.activity = (async () => {
				agent.push('turn/start', {});
				agent.push('user/message', message);
				await model?.(agent, message);
				agent.push('turn/end', { reason: { kind: 'completed' } });
			})();
		},
		whenIdle: () => agent.activity,
		cancel() {},
	};
	// 会话作用域：restrict 只能点名已登记的全域工具、presentAs 只能一次、提示段落照宿主规则检查。
	agent.host = currentHost.scoped(agent);
	agent.ctx.tools = agent.host.tools;
	agent.ctx.systemPrompt = agent.host.systemPrompt;
	return agent;
}
const userTurn = (agent, messageId, text = '畫') => {
	agent.push('turn/start', {});
	agent.push('user/message', {
		id: randomUUID(),
		role: 'user',
		content: [{ type: 'text', text }],
		source: {
			kind: 'user',
			discordMessageId: messageId,
			discordChannelId: CHANNEL,
		},
	});
};
const admitted = (runtime, author = { id: OWNER, username: '站長' }) => {
	const messageId = String(nextId++);
	runtime.admit({
		id: messageId,
		channel_id: CHANNEL,
		guild_id: GUILD,
		author,
		content: `${mention} 幫我畫一隻貓`,
	});
	return messageId;
};
async function settle(done, ms = 120_000) {
	for (let elapsed = 0; elapsed < ms && !done(); elapsed += 250) {
		mock.timers.tick(250);
		for (let round = 0; round < 6; round++) await realImmediate();
	}
}
// 假 Discord 的 fetch：被删的讯息照 Discord 的规则（fail_if_not_exists=false 掉成一般讯息，否则 400）。
function fakeDiscord() {
	const created = [];
	const deleted = new Set();
	const fetch = async (url, options = {}) => {
		if (options.method === 'POST' && /\/channels\/\d+\/messages$/.test(url)) {
			const payload =
				options.body instanceof globalThis.FormData
					? JSON.parse(options.body.get('payload_json'))
					: JSON.parse(options.body ?? '{}');
			const reference = payload.message_reference;
			const orphan = Boolean(reference && deleted.has(reference.message_id));
			if (orphan && reference.fail_if_not_exists !== false)
				return new globalThis.Response(
					JSON.stringify({ code: 10008, message: 'Unknown Message' }),
					{ status: 400 },
				);
			const row = {
				id: String(nextId++),
				content: payload.content ?? '',
				replyTo: orphan ? undefined : reference?.message_id,
				orphan,
			};
			created.push(row);
			return new globalThis.Response(JSON.stringify(row), { status: 200 });
		}
		return new globalThis.Response(null, { status: 204 });
	};
	const DiscordRest = realDiscordRest(fetch);
	return { rest: new DiscordRest({ token: 'x' }), created, deleted };
}
const studioBridge = (create) => ({
	config: { preset: '', cwd: '/srv/dsh/discord', titlePrefix: '' },
	composeSetup: async () => ({ setup: async () => {} }),
	sessionId: (raw) => 'session-studio-' + raw,
	agentOptions: () => ({}),
	userMessage: (content, source) => ({
		id: randomUUID(),
		role: 'user',
		content,
		source,
	}),
	ctx: { agents: { create } },
});

// 1. 群聊的画室会话不带私讯记忆、拥有者人物卡（正式设定 groupTools=full）。
async function studioPrivacy() {
	const problems = [];
	const { runtime, cleanup } = await realRuntime('full');
	try {
		const SECRETS = ['DM-CANARY-記憶-7731', 'DM-CANARY-人物卡-7732'];
		// 合成的私讯资料：拥有者私讯范围的记忆、拥有者人物卡上「私下」的条目。
		// 翻旧事的规则（port_memory_rules.py）以后，群聊会话本身就拿不到私讯的东西，也只在有线索时才翻记忆；
		// 这里不管范围都塞给群聊会话（人物卡那段一定带得进去），检查的是「群聊会话有的，画室会话也拿不到」。
		runtime.memory.recallAcross = () => [
			{
				id: 'm-1',
				at: new Date().toISOString(),
				authorId: OWNER,
				authorName: '站長',
				text: SECRETS[0],
				scope: 'owner-' + OWNER,
			},
		];
		runtime.notes.context = () =>
			`你對在場的人知道的事（人物卡）：\n【站長｜${OWNER}】\n- 私下：${SECRETS[1]}`;
		const messageId = admitted(runtime);
		const chat = runtimeAgent('session-chat');
		userTurn(chat, messageId);
		runtime.prepare(chat, CHANNEL, messageId);
		const chatPrompt = chat.prompt();
		if (!SECRETS.some((secret) => chatPrompt.includes(secret)))
			problems.push('合成的私讯资料没进到群聊会话（检查本身无效）');
		const posted = [];
		runtime.discordRest = {
			request: async (method, path, body) => {
				const row = {
					id: String(nextId++),
					content: body?.content ?? '',
					replyTo: body?.message_reference?.message_id,
				};
				posted.push(row);
				return row;
			},
		};
		let studioAgent;
		const studio = studioModule.connectStudio({
			runtime,
			bridges: {
				group: studioBridge(async ({ sessionId }) => {
					// 最坏的模型：把看到的系统提示与收到的讯息全部贴进交付的那则。
					studioAgent = runtimeAgent(sessionId, {
						model: async (agent, message) => {
							const seen = [
								agent.prompt(),
								...message.content.map((block) => block.text),
							].join('\n');
							await runtime.discordRest.request(
								'POST',
								`/channels/${CHANNEL}/messages`,
								{
									content: `${FINAL}\n${seen}`,
									message_reference: {
										message_id: message.source.discordMessageId,
									},
								},
							);
							agent.push('assistant/message', {
								message: { content: [{ type: 'text', text: '畫好了' }] },
							});
						},
					});
					return { agent: studioAgent };
				}),
			},
			rest: { request: async () => ({ id: '1' }) },
			deliveries: (id) => ({
				final: posted.filter((row) => row.replyTo === id).length,
				previews: 0,
			}),
		});
		const result = await studioModule
			.drawRequestTool(runtime)
			.execute({ action: 'start', brief: '畫一隻橘貓' }, { agent: chat });
		if (!result.ok) problems.push('draw_request 没有收下');
		await settle(() => !studio.running && !studio.waiting.length);
		if (!studioAgent) problems.push('画室会话没有建立');
		else {
			const studioPrompt = studioAgent.prompt();
			for (const secret of SECRETS)
				if (studioPrompt.includes(secret))
					problems.push(`画室会话的上下文出现私讯内容（${secret.slice(10)}）`);
		}
		if (!posted.some((row) => row.replyTo === messageId))
			problems.push('画室没有把图回覆到原本那则（检查本身无效）');
		for (const secret of SECRETS)
			if (posted.some((row) => row.content.includes(secret)))
				problems.push(`画室的输出出现私讯内容（${secret.slice(10)}）`);
	} finally {
		cleanup();
	}
	return problems;
}

// 2. 请求那则被删了：真的 krita_batch 交付与画室补的那句都不掉成一般群讯（真 DiscordRest，假 fetch）。
async function deletedRequest() {
	const problems = [];
	const { runtime, cleanup } = await realRuntime('full');
	try {
		const discord = fakeDiscord();
		runtime.discordRest = discord.rest;
		const messageId = admitted(runtime);
		const studioAgent = runtimeAgent('session-studio-krita');
		runtime.studios.set(studioAgent.id, 'session-chat');
		userTurn(studioAgent, messageId);
		runtime.prepare(studioAgent, CHANNEL, messageId);
		const { kritaTools } = await import(
			pathToFileURL(join(runtimeDir, 'krita-tools.mjs')).href
		);
		let job = 0;
		const krita = kritaTools(runtime, {
			call: async (socket, data) =>
				data.cancel ? {} : { ok: true, png: PNG, job: work(job), revision: 2 },
		}).find((tool) => tool.name === 'krita_batch');
		job = 1;
		await krita.execute(
			{ action: 'deliver', job: work(1) },
			{ agent: studioAgent },
		);
		if (!discord.created.some((row) => row.replyTo === messageId))
			problems.push('Krita 交付没有回覆到原本那则（检查本身无效）');
		const before = discord.created.length;
		discord.deleted.add(messageId);
		job = 2;
		const result = await krita.execute(
			{ action: 'deliver', job: work(2) },
			{ agent: studioAgent },
		);
		if (discord.created.length > before)
			problems.push(
				`请求被删后，Krita 的图贴成了一般群讯（${discord.created.length - before} 则）`,
			);
		if (result.ok) problems.push('请求被删后，Krita 交付仍回报成功');
		// 画室没收到删除通知（例如闸道漏了这个事件）时，补的那句也不能掉成一般群讯。
		const failing = studioBridge(async () => {
			throw new Error('建立失败');
		});
		failing.composeSetup = async () => {
			throw new Error('建立失败');
		};
		const studio = studioModule.connectStudio({
			runtime,
			bridges: { group: failing, owner: failing },
			rest: discord.rest,
			deliveries: () => ({ final: 0, previews: 0 }),
		});
		studio.request({
			channelId: CHANNEL,
			guildId: GUILD,
			messageId,
			authorId: OWNER,
			authorName: '站長',
			chatSessionId: 'session-chat',
			brief: '畫一隻貓',
		});
		await settle(() => !studio.running && !studio.waiting.length);
		if (discord.created.length > before)
			problems.push('请求被删后，画室补的那句贴成了一般群讯');
	} finally {
		cleanup();
	}
	return problems;
}

// 3. 画室会话在 groupTools=chat 与 full 都能用 krita_batch（且只能用它）；聊天会话都不能用。
async function studioToolsByMode() {
	const problems = [];
	for (const mode of ['chat', 'full']) {
		const { runtime, cleanup } = await realRuntime(mode);
		try {
			const studioAgent = runtimeAgent('session-studio-tools');
			const ownerStudio = runtimeAgent('session-studio-owner', {
				cwd: '/srv/dsh/owner',
			});
			const chat = runtimeAgent('session-chat');
			runtime.studios.set(studioAgent.id, chat.id);
			runtime.studios.set(ownerStudio.id, 'session-owner');
			const blocked = (agent, name) =>
				runtime.toolGuard({ agent, name, arguments: {} }) !== undefined;
			if (blocked(studioAgent, 'krita_batch'))
				problems.push(`groupTools=${mode}：群聊画室的 krita_batch 被挡下`);
			if (blocked(ownerStudio, 'krita_batch'))
				problems.push(`groupTools=${mode}：私讯画室的 krita_batch 被挡下`);
			for (const name of ['remember', 'bash', 'discord_send_message'])
				if (!blocked(studioAgent, name))
					problems.push(`groupTools=${mode}：画室会话可以用 ${name}`);
			if (!blocked(chat, 'krita_batch'))
				problems.push(`groupTools=${mode}：聊天会话可以直接用 krita_batch`);
			if (blocked(chat, 'draw_request'))
				problems.push(`groupTools=${mode}：聊天会话不能用 draw_request`);
			runtime.mount(studioAgent);
			runtime.mount(chat);
			if (JSON.stringify(studioAgent.allowed) !== '["krita_batch"]')
				problems.push(
					`groupTools=${mode}：画室会话的工具清单不是只有 krita_batch`,
				);
			if (chat.allowed?.includes('krita_batch'))
				problems.push(`groupTools=${mode}：聊天会话的工具清单有 krita_batch`);
		} finally {
			cleanup();
		}
	}
	return problems;
}

// 4. 工具送讯照发送来源归帐：runtime 注册的每个工具都包了来源；A 的工具拖到 B 那轮才送出仍算 A。
async function sendOriginCheck() {
	if (!guard.socialSendOriginTool)
		return ['turn-guard 没有记下工具送讯的来源，仍照「送出时轮到谁」归帐'];
	const problems = [];
	const indexSource = readFileSync(join(runtimeDir, 'index.mjs'), 'utf8');
	const apply = indexSource.slice(
		indexSource.indexOf('export async function apply('),
	);
	if (
		apply.split('ctx.tools.register(').length !== 2 ||
		!apply.includes(
			'socialSendOriginTool(tool, (exec) => runtime.sendOrigin(exec))',
		)
	)
		problems.push('runtime 有工具没有包上送讯来源');
	const { runtime, cleanup } = await realRuntime('full');
	try {
		const a = admitted(runtime);
		const b = admitted(runtime, friend);
		const chat = runtimeAgent('session-chat');
		userTurn(chat, a);
		runtime.prepare(chat, CHANNEL, a);
		const sent = [];
		const tracked = guard.trackSocialSends(
			// 第 4 轮审查：送讯关卡会先查频道，GET 回一个服务器里的文字频道。
			{
				request: async (method) =>
					method === 'GET'
						? { id: CHANNEL, type: 0, guild_id: GUILD }
						: { id: String(nextId++) },
			},
			(channelId, messageId) => sent.push(messageId),
		);
		const tool = guard.socialSendOriginTool(
			{
				name: 'discord_send_message',
				execute: async () => {
					await delay(20_000);
					return tracked.request('POST', `/channels/${CHANNEL}/messages`, {
						content: '工具A',
					});
				},
			},
			(exec) => runtime.sendOrigin(exec),
		);
		const pending = tool.execute({}, { agent: chat });
		// A 那轮结束，轮到 B（会话事件与桥接此刻在跑的都换成 B），工具才送出。
		chat.push('turn/end', { reason: { kind: 'cancelled' } });
		userTurn(chat, b);
		let finished = false;
		const turn = guard
			.runSocialTurn(
				{ channelId: CHANNEL, messageId: b, beginTyping: () => () => {} },
				async () => {
					await pending;
					return { chunks: [], files: [] };
				},
			)
			.finally(() => {
				finished = true;
			});
		await settle(() => finished, 60_000);
		await turn;
		if (sent.join() !== a)
			problems.push(
				`工具A 记到 ${sent.map((id) => (id === a ? 'A' : id === b ? 'B' : '?')).join('、') || '没有人'}（应该是 A）`,
			);
	} finally {
		cleanup();
	}
	return problems;
}

// 5. 照正式宿主的规则：登记全部工具、挂上聊天与画室会话、组出系统提示、跑一次 draw_request，都不能丢错。
// （2026-11-28 第一次部署时，宿主因为 draw_request 没有 output 拒绝了整个 social runtime；假宿主没抓到。）
async function hostContractCheck() {
	const problems = [];
	for (const mode of ['chat', 'full']) {
		let built;
		try {
			built = await realRuntime(mode);
		} catch (error) {
			problems.push(
				`groupTools=${mode}：照宿主规则登记工具失败：${String(error?.message ?? error).slice(0, 160)}`,
			);
			continue;
		}
		const { runtime, host, cleanup } = built;
		try {
			const chat = runtimeAgent('session-chat');
			const studioAgent = runtimeAgent('session-studio-host');
			runtime.studios?.set(studioAgent.id, chat.id);
			const messageId = admitted(runtime);
			userTurn(chat, messageId);
			for (const agent of [chat, studioAgent]) {
				try {
					runtime.mount(agent);
					runtime.mount(agent);
					runtime.prepare(agent, CHANNEL, messageId);
					agent.host.systemPrompt.assemble();
				} catch (error) {
					problems.push(
						`groupTools=${mode}：${agent.id} 挂载或组系统提示时宿主会丢错：${String(error?.message ?? error).slice(0, 160)}`,
					);
				}
			}
			if (patched) {
				const studioTools = studioAgent.host.tools.visible();
				if (JSON.stringify(studioTools) !== '["krita_batch"]')
					problems.push(
						`groupTools=${mode}：宿主算出来画室会话看得到 ${studioTools.join('、')}`,
					);
				if (!chat.host.tools.visible().includes('draw_request'))
					problems.push(`groupTools=${mode}：聊天会话看不到 draw_request`);
				const definition = host.tools.get('draw_request');
				for (const args of [
					{ action: 'status' },
					{ action: 'start', brief: '畫一隻貓' },
				]) {
					try {
						contract.checkToolResult(
							definition,
							args,
							await definition.execute(args, { agent: chat }),
						);
					} catch (error) {
						problems.push(
							`groupTools=${mode}：draw_request ${args.action} 的回传值宿主不收：${String(error?.message ?? error).slice(0, 160)}`,
						);
					}
				}
			}
		} finally {
			runtime.studio?.stop?.();
			cleanup();
		}
	}
	return problems;
}

// 闸道核验过的聊天回放（副本真的 history-view.mjs）：2026-11-28：4 天前（11/24）同一个频道有人说了一句闲聊，
// 她当时回过了；11/28 站长没 @ 她说了一句，模型拿到的是一串没有日期、没有她回答的原文，把那句当成刚刚的话。
const snowflake = (ms) => ((BigInt(ms) - 1420070400000n) << 22n).toString();
async function historyReplayCheck() {
	const { historyView } = await import(
		pathToFileURL(join(plugin, 'history-view.mjs')).href
	);
	const problems = [];
	const now = Date.now();
	const run = async (oldAt, label) => {
		const oldId = snowflake(oldAt);
		const liveId = snowflake(now - 2_000);
		const user = (seq, time, id, text) => ({
			type: 'user/message',
			seq,
			time,
			data: {
				message: {
					id: 'm' + seq,
					role: 'user',
					content: [{ type: 'text', text }],
					source: {
						kind: 'user',
						discordMessageId: id,
						discordChannelId: CHANNEL,
					},
				},
			},
		});
		const events = [
			{ type: 'turn/start', seq: 1, time: oldAt, data: { turn: 1 } },
			user(
				2,
				oldAt,
				oldId,
				'（#閒聊｜沙盒，群聊新訊息。沒人叫你，是你自己想插一句，只說一兩句。）\n#0001 14:26 群友甲：明天幫我搬家',
			),
			{
				type: 'assistant/message',
				seq: 3,
				time: oldAt + 2_000,
				data: {
					message: {
						id: 'a3',
						role: 'assistant',
						content: [{ type: 'text', text: '下雨是要送什麼啦' }],
						source: { kind: 'model' },
					},
				},
			},
			{
				type: 'turn/end',
				seq: 4,
				time: oldAt + 2_000,
				data: { reason: { kind: 'completed' } },
			},
			{ type: 'turn/start', seq: 5, time: now - 1_000, data: { turn: 2 } },
			user(
				6,
				now - 1_000,
				liveId,
				'（#閒聊｜沙盒，群聊新訊息。沒人叫你，是你自己想插一句，只說一兩句。）\n#0002 14:46 站長：你今天好安靜',
			),
		];
		const session = {
			header: {},
			snapshotEvents: () => events,
			eventAt: (seq) => events.find((event) => event.seq === seq),
			deriveEventMessage: (event) => event.data.message,
		};
		const raw = {
			[oldId]: { text: '明天幫我搬家', name: '群友甲', at: oldAt },
			[liveId]: { text: '你今天好安靜', name: '站長', at: now - 2_000 },
		};
		// 她当时实际送出的回答（桥接每次成功送出就记；修正前没有这个接点）。
		historyView.sent?.(CHANNEL, oldId, '下雨是要送什麼啦');
		historyView.install({
			owns: () => true,
			route: async () => ({ channelId: CHANNEL, sessionId: SESSION }),
			eligible: async (target, ids) => new Set(ids),
			batch: async (target, ids) => new Map(ids.map((id) => [id, { id }])),
			source: async (target, id) =>
				raw[id] && {
					id,
					actor: FRIEND,
					attachments: [],
					images: [],
					...raw[id],
				},
			live: () => true,
			memories: async () => [],
			guide: async () => '',
		});
		const options = { sessionId: SESSION, messages: [] };
		historyView.mark(options, {
			kind: 'chat',
			session,
			turn: 2,
			sequences: [],
			system: {
				id: 'sys',
				role: 'system',
				content: [{ type: 'text', text: '系統' }],
			},
			live: [events[5].data.message],
		});
		const projected = await historyView.apply(options);
		const texts = (projected?.messages ?? []).map((message) => ({
			role: message.role,
			text: (message.content ?? []).map((block) => block.text ?? '').join(''),
		}));
		const at = texts.findIndex((row) => row.text.includes('明天幫我搬家'));
		const live = texts.find((row) => row.text.includes('你今天好安靜'));
		return { texts, at, live, label };
	};
	// 4 天前的那句：不能再当成眼前的对话回放。
	const stale = await run(now - 4 * 86_400_000, '4 天前');
	if (stale.at >= 0)
		problems.push(
			`4 天前的「明天幫我搬家」仍被回放成眼前的对话（${stale.texts[stale.at + 1]?.role === 'assistant' ? '有' : '没有'}接上她当时的回答）`,
		);
	if (!stale.live) problems.push('这次的讯息没有回放');
	else {
		if (!/\d{2}\/\d{2}/.test(stale.live.text))
			problems.push('这次的讯息没有标日期');
		if (!stale.live.text.includes('沒人叫你'))
			problems.push('这次的讯息没有标明是她自己想插话（没人叫她）');
		if (!stale.live.text.includes('站長'))
			problems.push('这次的讯息没有标说话的人');
	}
	// 1 小时前的：还在眼前的对话里，要标「之前的訊息」并接上她当时的回答。
	const recent = await run(now - 3_600_000, '1 小时前');
	if (recent.at < 0) problems.push('1 小时前的讯息没有回放');
	else {
		if (!recent.texts[recent.at].text.includes('之前的訊息'))
			problems.push('1 小时前的讯息没有标成「之前的訊息」');
		if (recent.texts[recent.at + 1]?.text !== '下雨是要送什麼啦')
			problems.push('1 小时前的讯息后面没有接上她当时的回答');
	}
	return problems;
}

// 部署前审查（2026-11-28）：回放的旧讯息后面接的「她当时的回答」是从会话里抓的，下一轮的定时输出
// （心跳在会话里另开一轮写的那段）会被接成上一则的回答；没送出去的草稿也会被当成她说过的话。
// 6 小时的回放范围也是用会话时间算的，不是 Discord 讯息的时间。
async function historyRepliesCheck() {
	const { historyView } = await import(
		pathToFileURL(join(plugin, 'history-view.mjs')).href
	);
	const problems = [];
	const now = Date.now();
	const ids = {
		sent: snowflake(now - 3_500_000),
		unsent: snowflake(now - 3_000_000),
		old: snowflake(now - 7 * 3_600_000),
		live: snowflake(now - 2_000),
	};
	let seq = 0;
	const events = [];
	const push = (type, time, data) =>
		events.push({ type, seq: ++seq, time, data });
	const user = (time, id, text) =>
		push('user/message', time, {
			message: {
				id: 'u' + (seq + 1),
				role: 'user',
				content: [
					{ type: 'text', text: '（#閒聊｜沙盒，群聊新訊息。）\n' + text },
				],
				source: {
					kind: 'user',
					discordMessageId: id,
					discordChannelId: CHANNEL,
				},
			},
		});
	const said = (time, text) =>
		push('assistant/message', time, {
			message: {
				id: 'a' + (seq + 1),
				role: 'assistant',
				content: [{ type: 'text', text }],
				source: { kind: 'model' },
			},
		});
	let turn = 0;
	const round = (time, body) => {
		push('turn/start', time, { turn: ++turn });
		body();
		push('turn/end', time, { turn, reason: { kind: 'completed' } });
	};
	round(now - 3_600_000, () => {
		user(now - 3_600_000, ids.sent, '明天幫我搬家');
		said(now - 3_598_000, '下雨是要送什麼啦');
	});
	// 心跳另开一轮写的定时输出（不是回覆谁，也没送到这个频道）。
	round(now - 3_300_000, () =>
		said(now - 3_300_000, '今天的海很安靜 PRIVATE-HEARTBEAT'),
	);
	round(now - 3_000_000, () => {
		user(now - 3_000_000, ids.unsent, '你喜歡貓嗎');
		said(now - 2_998_000, '這句沒送出去 PRIVATE-UNSENT');
	});
	// Discord 上是 7 小时前的讯息，但很晚才进会话（会话时间是 1 分钟前）。
	round(now - 60_000, () => {
		user(now - 60_000, ids.old, '七小時前的舊話');
		said(now - 59_000, '好喔');
	});
	push('turn/start', now - 1_000, { turn: ++turn });
	user(now - 1_000, ids.live, '你今天好安靜');
	const session = {
		header: {},
		snapshotEvents: () => events,
		eventAt: (at) => events.find((event) => event.seq === at),
		deriveEventMessage: (event) => event.data.message,
	};
	const raw = {
		[ids.sent]: { text: '明天幫我搬家', name: '群友甲', at: now - 3_500_000 },
		[ids.unsent]: { text: '你喜歡貓嗎', name: '群友乙', at: now - 3_000_000 },
		[ids.old]: {
			text: '七小時前的舊話',
			name: '群友丙',
			at: now - 7 * 3_600_000,
		},
		[ids.live]: { text: '你今天好安靜', name: '站長', at: now - 2_000 },
	};
	historyView.sent?.(CHANNEL, ids.sent, '下雨是要送什麼啦');
	// 别的频道同一则编号送出的话不算。
	historyView.sent?.(
		'1000000000000000099',
		ids.unsent,
		'別的頻道 PRIVATE-ELSEWHERE',
	);
	historyView.install({
		owns: () => true,
		route: async () => ({ channelId: CHANNEL, sessionId: SESSION }),
		eligible: async (target, list) => new Set(list),
		batch: async (target, list) => new Map(list.map((id) => [id, { id }])),
		source: async (target, id) =>
			raw[id] && { id, actor: FRIEND, attachments: [], images: [], ...raw[id] },
		live: () => true,
		memories: async () => [],
		guide: async () => '',
	});
	const options = { sessionId: SESSION, messages: [] };
	historyView.mark(options, {
		kind: 'chat',
		session,
		turn,
		sequences: [],
		system: {
			id: 'sys',
			role: 'system',
			content: [{ type: 'text', text: '系統' }],
		},
		live: [events.at(-1).data.message],
	});
	const projected = await historyView.apply(options);
	const texts = (projected?.messages ?? []).map((message) => ({
		role: message.role,
		text: (message.content ?? []).map((block) => block.text ?? '').join(''),
	}));
	if (!texts.length) return ['没有回放'];
	const at = (needle) => texts.findIndex((row) => row.text.includes(needle));
	const sentAt = at('明天幫我搬家');
	if (sentAt < 0) problems.push('1 小时前的讯息没有回放');
	else if (texts[sentAt + 1]?.text !== '下雨是要送什麼啦')
		problems.push(
			`「明天幫我搬家」后面接的不是她当时送出的回答（接的是「${(texts[sentAt + 1]?.text ?? '').slice(0, 12)}」）`,
		);
	if (at('PRIVATE-HEARTBEAT') >= 0)
		problems.push('心跳另开一轮的定时输出被接成上一则的回答');
	if (at('PRIVATE-UNSENT') >= 0)
		problems.push('没送出去的草稿被当成她当时的回答');
	if (at('PRIVATE-ELSEWHERE') >= 0) problems.push('别的频道送出的话被接进来');
	if (at('七小時前的舊話') >= 0)
		problems.push('Discord 上 7 小时前的讯息还在回放（范围是用会话时间算的）');
	if (at('你今天好安靜') < 0) problems.push('这次的讯息没有回放');
	return problems;
}

// 换气（huanqi）额度 0、模型回空白回合：拿副本真的 dsh-huanqi，接上照宿主规则写的假会话
// （发布 session/event 的时候不准再写会话，宿主原文：session append cannot reenter while another append is
// being published；观察者同步丢错、回传的 promise 被拒都只记一行；agent 的 inject／steer／followup 都会写 inbox）。
// 修正前：熔断那段在 async 的 IIFE 里同步 inject，被宿主拒绝，rejection 没人接，Node 会结束整个程序
// （2026-11-28 画室沙盒；第 4 轮在 VM 真宿主用 huanqi-sandbox-probe.mjs 也重现了）。
// 修正后：程序不结束，熔断的提示与「落盘」那句 steer 都在这一轮结束以后补上。
async function huanqiEmptyTurn() {
	const file = join(root, 'dsh-huanqi/lib/index.js');
	if (!existsSync(file))
		return ['副本里没有 dsh-huanqi（VM 上 web/node_modules/dsh-huanqi）'];
	const problems = [];
	const dir = mkdtempSync(join(tmpdir(), 'huanqi-'));
	const stubs = Symbol.for('typing-hang-repro.huanqi');
	// schemastery：模组载入时会建 Config，这里只要能一直串下去。
	const chain = new Proxy(function () {}, {
		get: (target, key) => (key === 'then' ? undefined : chain),
		apply: () => chain,
	});
	globalThis[stubs] = {
		Context: class {},
		z: chain,
		createUserMessage: ({ content, source }) => ({
			id: randomUUID(),
			role: 'user',
			content,
			source,
		}),
		isAgentLoopRequest: () => true,
		toolPairingBalancedBefore: () => 0,
	};
	let source = readFileSync(file, 'utf8');
	const imports = [
		["import { Context } from '@deepseek-ai/cordis';", 'Context'],
		["import z from '@deepseek-ai/schemastery';", 'z'],
		[
			"import { createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm';",
			'createUserMessage, isAgentLoopRequest',
		],
		[
			"import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction';",
			'toolPairingBalancedBefore',
		],
	];
	for (const [line, names] of imports) {
		if (!source.includes(line)) return [`dsh-huanqi 的 import 变了：${line}`];
		source = source.replace(
			line,
			`const { ${names} } = globalThis[Symbol.for('typing-hang-repro.huanqi')];`,
		);
	}
	const copy = join(dir, 'huanqi.mjs');
	writeFileSync(copy, source);
	const rejections = [];
	const onRejection = (error) =>
		rejections.push(String(error?.message ?? error));
	process.on('unhandledRejection', onRejection);
	try {
		const huanqi = await import(pathToFileURL(copy).href);
		const warnings = [];
		const handlers = new Map();
		const agents = new Map();
		const ctx = {
			on: (name, handler) => {
				handlers.set(name, [...(handlers.get(name) ?? []), handler]);
				return () => {};
			},
			get: () => undefined,
			agents: { get: (id) => agents.get(id) },
			logger: {
				warn: (text) => warnings.push(String(text)),
				info: () => {},
				debug: () => {},
			},
		};
		// 照宿主：发布事件时上锁，观察者同步丢错／回传的 promise 被拒都只记一行，不往外丢。
		const session = {
			id: 'session-huanqi',
			header: {},
			events: [],
			appending: false,
			append(type, data) {
				if (this.appending)
					throw new Error(
						'session append cannot reenter while another append is being published',
					);
				const event = {
					type,
					seq: this.events.length + 1,
					data,
					time: Date.now(),
				};
				this.appending = true;
				try {
					this.events.push(event);
					for (const handler of handlers.get('session/event') ?? [])
						try {
							Promise.resolve(handler(this, event)).catch((error) =>
								warnings.push(`listener rejected: ${String(error?.message)}`),
							);
						} catch (error) {
							warnings.push(`listener threw: ${String(error?.message)}`);
						}
				} finally {
					this.appending = false;
				}
				return event;
			},
			snapshotEvents() {
				return [...this.events];
			},
		};
		let finishTurn;
		const agent = {
			id: session.id,
			session,
			idle: Promise.resolve(),
			wakes: 0,
			send(message, target, wake) {
				session.append('agent/inbox/spliced', { target, inserted: [message] });
				if (wake) this.wakes++;
			},
			inject(message) {
				this.send(message, 'next-step', false);
			},
			steer(message) {
				this.send(message, 'next-step', true);
			},
			followup(message) {
				this.send(message, 'next-turn', true);
			},
			whenIdle() {
				return this.idle;
			},
		};
		agents.set(agent.id, agent);
		const state = join(dir, 'state');
		const ledgerPath = join(dir, 'dsh-huanqi.json');
		writeFileSync(
			ledgerPath,
			JSON.stringify({
				credit: 0,
				creditMax: 6,
				normalTurns: 0,
				stats: { continuations: 0, circuitBreaks: 0, anomalies: 0 },
				turnsSinceOutput: 0,
				lastAnomalyAt: 0,
			}),
		);
		const oldHome = process.env.DSH_HOME;
		process.env.DSH_HOME = state;
		try {
			huanqi.apply(ctx, {
				// 正式环境的设定（configure_social.py 的 HUANQI_CONFIG）＋预设值。
				fullCompactOnBreaker: false,
				regionCompactAfterCuts: 0,
				postCompactRecallHint: false,
				emptyTurnContinue: true,
				maxContinuations: 6,
				warnAtCredit: 1,
				normalTurnThreshold: 20,
				anomalyWindow: 3,
				subagentPolicy: 'strict',
				ledgerPath,
				language: 'zh',
			});
		} finally {
			if (oldHome === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = oldHome;
		}
		if (!handlers.get('session/event')?.length)
			return ['dsh-huanqi 没有挂上 session/event'];
		// 一轮：只有思考、没有正文，正常结束（宿主判 completed）。
		agent.idle = new Promise((resolve) => (finishTurn = resolve));
		session.append('turn/start', { turn: 1 });
		session.append('assistant/message', {
			message: {
				role: 'assistant',
				content: [{ type: 'reasoning', text: '想一想……' }],
			},
		});
		session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
		// 这一轮结束（driver 回到 idle）以后，再给 Node 几个 tick 回报没人接的 rejection。
		await realImmediate();
		finishTurn();
		for (let i = 0; i < 5; i++) await realImmediate();
		const notices = session.events
			.filter((event) => event.type === 'agent/inbox/spliced')
			.map((event) => event.data.inserted[0]?.source?.summary ?? '');
		if (rejections.length)
			problems.push(
				`换气丢出没人接的 rejection（正式环境会让整个 dsh 结束）：${rejections[0].slice(0, 80)}`,
			);
		if (warnings.some((text) => /listener (threw|rejected)/.test(text)))
			problems.push('换气在会话事件里同步写会话，被宿主拒绝（提示没有送进去）');
		if (!notices.includes('huanqi: circuit break (empty turn)'))
			problems.push('这一轮结束以后没有补上熔断的提示');
		if (
			!notices.includes(
				'huanqi: land your state, then ask the user to compact',
			) ||
			agent.wakes !== 1
		)
			problems.push('这一轮结束以后没有补上「落盘」那句（steer，只一次）');
	} catch (error) {
		problems.push(
			`检查本身出错：${String(error?.message ?? error).slice(0, 120)}`,
		);
	} finally {
		// 多等一下，让还在路上的 rejection 也算进来，再拿掉监听。
		await realImmediate();
		process.off('unhandledRejection', onRejection);
		rmSync(dir, { recursive: true, force: true });
	}
	return problems;
}

const runtimeChecks = [
	{
		name: '换气：额度 0 时模型回空白回合，整个程序不会结束，熔断提示在这一轮结束后补上',
		run: huanqiEmptyTurn,
	},
	{
		name: '聊天回放：几天前的旧讯息不当成眼前的对话；回放的讯息标日期、说话的人，接上她当时的回答',
		run: historyReplayCheck,
	},
	{
		name: '聊天回放：只接上她在这个频道实际送出的回答（不接定时输出、没送出的草稿），范围照 Discord 讯息的时间',
		run: historyRepliesCheck,
	},
	{
		name: '照正式宿主规则登记全部工具、挂上聊天与画室会话、组系统提示（不丢错）',
		run: hostContractCheck,
	},
	{
		name: '群聊画室不带私讯记忆与拥有者人物卡（上下文与输出）',
		run: studioPrivacy,
	},
	{
		name: '请求被删：真 krita_batch 交付与画室补话都不掉成一般群讯',
		run: deletedRequest,
	},
	{
		name: '画室会话在 groupTools=chat 与 full 都能用 krita_batch，聊天会话都不能',
		run: studioToolsByMode,
	},
	{
		name: '工具送讯照发送来源归帐（真 runtime 的 sendOrigin）',
		run: sendOriginCheck,
	},
];

console.log(`release 副本：${patched ? '已移植修正' : '未移植（现行版本）'}`);
let failed = 0;
for (const scene of scenes) {
	if (values.only && !scene.name.includes(values.only)) continue;
	const result = await play(scene);
	const problems = judge(scene, result);
	failed += problems.length ? 1 : 0;
	console.log(`\n${problems.length ? '✖' : '✔'} ${scene.name}`);
	for (const row of result.posted)
		console.log(
			`    ${seconds(row.at)}s ${row.via === 'tool' ? '工具' : '送出'}${row.replyTo ? '（回覆）' : ''}：${row.content.replace(/PRIVATE\S*/g, '<内文>')}`,
		);
	for (const row of result.typing)
		console.log(
			`    正在输入：${seconds(row.on)}s → ${row.off === undefined ? '没熄' : seconds(row.off) + 's'}`,
		);
	for (const problem of problems) console.log(`    问题：${problem}`);
	if (process.env.REPRO_DEBUG)
		for (const line of result.logs)
			console.log(`    日志 ${seconds(line.at)}s ${line.level}：${line.text}`);
}
if (!values.only || '「正在输入」被限流'.includes(values.only)) {
	const problems = await typingRateLimited();
	failed += problems.length ? 1 : 0;
	console.log(`
${problems.length ? '✖' : '✔'} 「正在输入」被限流：熄灯后不再重送`);
	for (const problem of problems) console.log(`    问题：${problem}`);
}
for (const check of runtimeChecks) {
	if (values.only && !check.name.includes(values.only)) continue;
	let problems;
	try {
		problems = await check.run();
	} catch (error) {
		problems = [
			`检查本身出错：${String(error?.message ?? error).slice(0, 120)}`,
		];
	}
	failed += problems.length ? 1 : 0;
	console.log(`\n${problems.length ? '✖' : '✔'} ${check.name}`);
	for (const problem of problems) console.log(`    问题：${problem}`);
}
mock.timers.reset();
console.log(
	failed
		? `\n结果：${failed} 个情境失败`
		: '\n结果：全部通过（每一则 @ 都有正确的回应）',
);
process.exit(failed ? 1 : 0);
