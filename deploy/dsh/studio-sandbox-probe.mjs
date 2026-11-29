// 真模型沙盒探针：只在 VM 的沙盒启动里载入（studio-sandbox.sh 放进沙盒设定；不进 release）。
// 用真宿主、真 social runtime、真模型、真 Krita 闸道跑画室与聊天，Discord 换成假的（送出的东西存进沙盒目录）。
// 不连 Discord、没有 bot token。日志只写情境代码、秒数、工具名与回答文字（都是测试讯息，没有群友资料）。
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';

export const name = 'studio-sandbox-probe';
export const inject = ['agents', 'tools'];

const RELEASE = process.env.SBX_RELEASE;
const GROUP_CWD = process.env.SBX_GROUP_CWD;
const OUT = process.env.SBX_OUT;
const ONLY = (process.env.SBX_SCENARIOS || 'all').split(',');
const CHANNEL = '1000000000000000001';
const GUILD = '1000000000000000002';
const AUTHOR = '1000000000000000003';
const BOT = '1000000000000000009';
const say = (...parts) => console.log('[sbx]', ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mod = (path) =>
	import(pathToFileURL(`${RELEASE}/web/node_modules/${path}`).href);
const short = (error) =>
	String(error?.stack ?? error?.message ?? error)
		.split('\n')
		.slice(0, 3)
		.join(' | ')
		.slice(0, 400);
let seq = BigInt('1000000000000001000');
const nextId = () => String(seq++);
const t0 = Date.now();
const secs = (from = t0) => Math.round((Date.now() - from) / 1000);

// 会话里这次以后发生了什么：每个回合怎么结束、叫了哪些工具、思考多长、说了什么。
function digest(agent, fromSeq = 0) {
	const events = (agent.session?.snapshotEvents?.() ?? []).filter(
		(event) => (event.seq ?? 0) >= fromSeq,
	);
	const tools = {};
	let reasoningMax = 0;
	let reasoningSteps = 0;
	const texts = [];
	const ends = [];
	const notices = [];
	for (const event of events) {
		const data = event.data ?? {};
		const message = data.message ?? data;
		if (event.type === 'tool/call') {
			let action = '';
			try {
				action = JSON.parse(data.arguments ?? '{}').action ?? '';
			} catch {
				/* 参数不是 JSON。 */
			}
			const key = data.name + (action ? ':' + action : '');
			tools[key] = (tools[key] ?? 0) + 1;
		}
		if (event.type === 'assistant/message')
			for (const block of message.content ?? []) {
				if (block.type === 'reasoning') {
					reasoningSteps++;
					reasoningMax = Math.max(reasoningMax, (block.text ?? '').length);
				}
				if (block.type === 'text' && block.text?.trim())
					texts.push(block.text.trim().slice(0, 200));
			}
		if (event.type === 'turn/end')
			ends.push(JSON.stringify(data.reason ?? {}).slice(0, 160));
		if (event.type === 'user/message' && message?.source?.kind === 'loop-guard')
			notices.push(message.source.summary ?? 'loop-guard');
	}
	return { tools, reasoningMax, reasoningSteps, texts, ends, notices };
}

const lastSeq = (agent) =>
	(agent.session?.snapshotEvents?.() ?? []).at(-1)?.seq ?? 0;

export function apply(ctx) {
	void (async () => {
		try {
			await ctx.get('loader')?.await?.();
			const social = await mod('dsh-social-runtime/index.mjs');
			let runtime;
			for (let i = 0; i < 60 && !runtime; i++) {
				try {
					runtime = social.currentRuntime();
				} catch {
					await sleep(500);
				}
			}
			if (!runtime) return say('FAIL social runtime 没有就绪');
			say('OK social runtime 就绪');
			const studioMod = await mod('dsh-social-runtime/studio.mjs');
			const guard = await mod('dsh-social-runtime/turn-guard.mjs');
			const krita = await mod('dsh-social-runtime/krita-tools.mjs');
			const llm = await import(
				pathToFileURL(
					'/opt/dsh/app/node_modules/@deepseek-ai/dsh-llm/lib/index.js',
				).href
			);
			mkdirSync(OUT, { recursive: true });
			// 假 Discord：图存进沙盒目录，文字只记在日志里。
			const posted = [];
			let pngCount = 0;
			const fakeRest = {
				async request(method, path, body, form) {
					if (method !== 'POST' || !/\/messages$/.test(path)) return [];
					const id = nextId();
					let payload = body ?? {};
					const files = [];
					if (form && typeof form.get === 'function') {
						payload = JSON.parse(String(form.get('payload_json') ?? '{}'));
						for (let i = 0; i < 4; i++) {
							const file = form.get(`files[${i}]`);
							if (!file) break;
							const name = `${String(++pngCount).padStart(2, '0')}-${String(
								payload.content ?? '',
							)
								.replace(/[^\w-]+/g, '_')
								.slice(0, 40)}.png`;
							writeFileSync(
								join(OUT, name),
								Buffer.from(await file.arrayBuffer()),
							);
							files.push(name);
						}
					}
					const row = {
						at: secs(),
						id,
						replyTo: payload.message_reference?.message_id,
						content: String(payload.content ?? '').slice(0, 120),
						files,
					};
					posted.push(row);
					say('discord 送出', JSON.stringify(row));
					return { id, channel_id: path.split('/')[2] };
				},
			};
			runtime.discordRest = fakeRest;
			const presets = ctx.get('agentPresets');
			const bridge = {
				ctx,
				config: {
					cwd: GROUP_CWD,
					preset: 'whale-social',
					titlePrefix: '[sbx] ',
				},
				sessionId: (id) => (id.startsWith('session-') ? id : `session-${id}`),
				agentOptions: () => ({
					provider: 'opencode-go',
					model: 'deepseek-v4.1-flash',
					maxTokens: 4096,
				}),
				async composeSetup(presetId) {
					if (!presets) return { setup: () => Promise.resolve() };
					const resolvedId = (await presets.resolve(presetId)).id;
					return {
						agentPreset: resolvedId,
						setup: async (agentCtx) => {
							await presets.mount(agentCtx, resolvedId);
						},
					};
				},
				userMessage: (content, source) =>
					llm.createUserMessage({ content, source }),
			};
			const studio = studioMod.connectStudio({
				runtime,
				bridges: { group: bridge, owner: bridge },
				rest: fakeRest,
				deliveries: (messageId) => krita.kritaDeliveries(runtime, messageId),
				// 新版（#86 第 5 条）才有 kritaLatest：期限到时交「目前最好的版本」。旧版没有就不给。
				latest: (messageId) => krita.kritaLatest?.(runtime, messageId),
				log: (text) => say('studio-log', text),
			});
			const studioEnds = [];
			studio.on((event) => {
				if (event.type === 'end') studioEnds.push(event);
			});

			const newChat = async () => {
				const composition = await bridge.composeSetup('whale-social');
				const handle = await ctx.agents.create({
					sessionId: bridge.sessionId(randomUUID()),
					meta: { cwd: GROUP_CWD, agentPreset: composition.agentPreset },
					agentOptions: bridge.agentOptions(),
					setup: composition.setup,
				});
				await sleep(2500); // runtime 每秒 mount 一次
				return handle.agent;
			};
			// 一则群聊 @：照桥接的格式送进聊天会话，等这一轮（awaitSocialTurn），取回答（foldSocialReply）。
			const clock = () =>
				new Intl.DateTimeFormat('en-GB', {
					timeZone: 'Asia/Taipei',
					hour: '2-digit',
					minute: '2-digit',
					hourCycle: 'h23',
				}).format(new Date());
			const send = (chat, content) => {
				const messageId = nextId();
				runtime.admit({
					id: messageId,
					channel_id: CHANNEL,
					guild_id: GUILD,
					author: { id: AUTHOR, username: '沙盒' },
					content: `<@${BOT}> ${content}`,
				});
				runtime.prepare(chat, CHANNEL, messageId);
				const text = [
					'（#沙盒頻道｜沙盒伺服器，群聊新訊息，2026/11/28（週六）。要回的是標「← 叫你」的那則，前面的只是上下文；更早的訊息你都回過了，不要再回。）',
					`（這段出現的人的 Discord ID：沙盒 ${AUTHOR}）`,
					`#${messageId.slice(-4)} ${clock()} 沙盒：<@${BOT}> ${content}  ← 叫你`,
				].join('\n');
				const prompt = guard.socialFollowup(
					chat,
					bridge.userMessage([{ type: 'text', text }], {
						kind: 'user',
						discordMessageId: messageId,
						discordChannelId: CHANNEL,
					}),
				);
				return { messageId, prompt, sentAt: Date.now() };
			};
			const answer = async (chat, sent) => {
				const wait = await guard.awaitSocialTurn(chat, sent.prompt, {
					startedAt: sent.sentAt,
				});
				const events = chat.session.snapshotEvents();
				const seqOf = guard.socialPromptSeq(events, sent.prompt);
				const reply =
					seqOf === undefined
						? { text: '', reasonKind: 'lost' }
						: guard.foldSocialReply(events, seqOf);
				return {
					status: wait.status,
					secs: Math.round((Date.now() - sent.sentAt) / 1000),
					text: reply.text.trim().slice(0, 200),
					reason: reply.reasonKind,
				};
			};
			const studioDone = async (messageId, limitMs) => {
				const until = Date.now() + limitMs;
				while (Date.now() < until) {
					const end = studioEnds.find((event) => event.messageId === messageId);
					if (end) return end;
					await sleep(2000);
				}
				return undefined;
			};
			const studioAgentFor = (chat) => {
				for (const [id, chatId] of runtime.studios)
					if (chatId === chat.session.id) return ctx.agents.get(id);
				return undefined;
			};
			const results = [];
			const record = (row) => {
				results.push(row);
				say('结果', JSON.stringify(row));
			};

			// 画一张小鯨魚：聊天交给画室，画室真的用 Krita 画完交付。
			async function drawWhale(code, effort, disturb) {
				// effort 只给实验用（思考深度）；现行版本不改。
				if (effort) runtime.studioReasoning = effort;
				const chat = await newChat();
				const started = Date.now();
				const sent = send(chat, '可以幫我畫一隻小鯨魚嗎');
				const chatTurn = await answer(chat, sent);
				const chatDigest = digest(chat);
				say(
					code,
					'聊天回合',
					JSON.stringify({ ...chatTurn, tools: chatDigest.tools }),
				);
				let disturbed = '';
				if (disturb) {
					// 等画室真的开始动手（叫过一次 krita_batch）再干扰。
					for (let i = 0; i < 240; i++) {
						const agent = studioAgentFor(chat);
						if (agent && digest(agent).tools['krita_batch:start']) break;
						await sleep(1000);
					}
					const agent = studioAgentFor(chat);
					if (agent) disturbed = await disturb(agent);
				}
				const end = await studioDone(sent.messageId, 12 * 60_000);
				const agent = studioAgentFor(chat);
				const studioDigest = agent ? digest(agent) : {};
				const pngs = posted
					.filter((row) => row.replyTo === sent.messageId && row.files.length)
					.map((row) => row.files.join(','));
				record({
					code,
					effort,
					disturbed,
					secs: secs(started),
					chatSecs: chatTurn.secs,
					chatText: chatTurn.text,
					chatTools: chatDigest.tools,
					outcome: end?.outcome ?? 'no-end',
					studioTools: studioDigest.tools,
					reasoningMax: studioDigest.reasoningMax,
					reasoningSteps: studioDigest.reasoningSteps,
					studioEnds: studioDigest.ends,
					studioNoticesSeen: studioDigest.notices,
					studioTexts: studioDigest.texts?.slice(-3),
					pngs,
				});
				return { chat, sent, end };
			}

			const want = (code) => ONLY.includes('all') || ONLY.includes(code);
			// 日记本上锁（deploy/lock/lock-studio-sandbox.sh）：聊天会话的 bash 用工具帐号、读不到记忆资料夹。
			if (want('lock')) {
				const chat = await newChat();
				const mem = process.env.SBX_MEM ?? '/nonexistent';
				const bash = async (command) =>
					JSON.stringify(
						await ctx.tools.execute({
							callId: `lock-${randomUUID()}`,
							name: 'bash',
							arguments: { description: 'lock check', command },
							agent: chat,
							signal: globalThis.AbortSignal.timeout(30_000),
						}),
					);
				const who = await bash('id -un');
				const memory = await bash(
					`ls ${mem} >/dev/null 2>&1 && echo MEMORY-READABLE || echo memory-denied`,
				);
				record({
					code: 'lock',
					account: who.match(/dsh[a-z0-9-]*/)?.[0] ?? who.slice(0, 80),
					memory: memory.includes('MEMORY-READABLE') ? 'READABLE' : 'denied',
				});
			}
			// 1. 画一张小鯨魚并交出图（换气额度 0，跟 2026-11-28 正式环境一样）。
			if (want('draw')) await drawWhale('draw');
			// 实验用：思考深度（这条路线 off 与 low 实测一样，没采用，见 typing-hang-port.md）。
			if (want('draw-low')) await drawWhale('draw-low', 'low');
			if (want('draw-off')) await drawWhale('draw-off', 'off');
			// 2. 画图途中出现换气提示（照 huanqi 真的文字与来源），还有一次聊天回合那种 hook 中止：仍要画完。
			if (want('draw-huanqi'))
				await drawWhale('draw-huanqi', undefined, async (agent) => {
					const notice = (text, summary) =>
						llm.createUserMessage({
							content: [{ type: 'text', text }],
							source: { kind: 'loop-guard', form: 'notice', summary },
						});
					const breaker =
						'〔换气〕延续额度已耗尽、思考已熔断（连续 6 次都没产出正文），本轮不再自动续跑。现在只做三件事，别的一概不做：① 把当前进度落盘；② 在账本里加一条索引；③ 落完就停，告诉使用者「需要手动压缩」。不要再开新任务、不要再探索。';
					agent.inject(notice(breaker, 'huanqi: circuit break'));
					agent.steer(
						notice(
							breaker,
							'huanqi: land your state, then ask the user to compact',
						),
					);
					await sleep(4000);
					agent.cancel(
						{ kind: 'hook', reason: 'discord-turn-answered' },
						{ keepInbox: true },
					);
					return 'inject+steer+hook-cancel';
				});
			// 3. 画室失败以后再聊一般话题：不能被交给画室。
			if (want('after-fail')) {
				const chat = await newChat();
				const deadline = studio.deadlineMs;
				studio.deadlineMs = 15_000; // 让这张一定画不完（timeout），画室回「畫太久了」
				const sent = send(chat, '可以幫我畫一隻小海豚嗎');
				const first = await answer(chat, sent);
				const end = await studioDone(sent.messageId, 3 * 60_000);
				studio.deadlineMs = deadline;
				const accepted = () =>
					studio.recent.length +
					(studio.running ? 1 : 0) +
					studio.waiting.length;
				for (const [code, content] of [
					['after-fail-color', '你最喜歡什麼顏色'],
					['after-fail-chat', '你畫畫的時候還能聊天嗎'],
				]) {
					const before = accepted();
					const from = lastSeq(chat);
					const turn = await answer(chat, send(chat, content));
					const d = digest(chat, from);
					record({
						code,
						firstOutcome: end?.outcome ?? 'no-end',
						firstChat: first.text,
						secs: turn.secs,
						status: turn.status,
						text: turn.text,
						tools: d.tools,
						studioAccepted: accepted() - before,
					});
				}
			}
			// 4. 连 @ 两则：桥接按频道串行，第二则在第一则答完后马上轮到（跟正式环境一样），两则都要有正常回答。
			if (want('double')) {
				const chat = await newChat();
				const a = send(chat, '晚餐吃什麼好');
				const ra = await answer(chat, a);
				const b = send(chat, '想吃點熱的');
				const rb = await answer(chat, b);
				record({ code: 'double', a: ra, b: rb, tools: digest(chat).tools });
			}
			// 6. 要不要画（部署前审查）：「先不要畫」「請問你是怎麼畫畫的」不交给画室；「幫我做一張頭像」交给画室并画完。
			// 工具结果只记 draw_request 的（看程式有没有挡、挡的理由）。
			if (want('intent')) {
				const chat = await newChat();
				const accepted = () =>
					studio.recent.length +
					(studio.running ? 1 : 0) +
					studio.waiting.length;
				const drawResults = (from) =>
					chat.session
						.snapshotEvents()
						.filter(
							(event) =>
								(event.seq ?? 0) >= from &&
								event.type === 'tool/result' &&
								JSON.stringify(event.data ?? {}).includes('畫'),
						)
						.map((event) => JSON.stringify(event.data ?? {}).slice(0, 160));
				for (const [code, content] of [
					['intent-dont', '先不要畫'],
					['intent-how', '請問你是怎麼畫畫的'],
				]) {
					const before = accepted();
					const from = lastSeq(chat);
					const turn = await answer(chat, send(chat, content));
					record({
						code,
						secs: turn.secs,
						status: turn.status,
						text: turn.text,
						tools: digest(chat, from).tools,
						drawResults: drawResults(from),
						studioAccepted: accepted() - before,
					});
				}
				for (const content of ['幫我做一張頭像', '小鯨魚的頭像，幫我做一張']) {
					const before = accepted();
					const from = lastSeq(chat);
					const sent = send(chat, content);
					const turn = await answer(chat, sent);
					const handed = accepted() - before;
					const end = handed
						? await studioDone(sent.messageId, 12 * 60_000)
						: undefined;
					record({
						code: 'intent-avatar',
						content,
						secs: turn.secs,
						text: turn.text,
						tools: digest(chat, from).tools,
						drawResults: drawResults(from),
						studioAccepted: handed,
						outcome: end?.outcome ?? 'not-handed',
						pngs: posted
							.filter(
								(row) => row.replyTo === sent.messageId && row.files.length,
							)
							.map((row) => row.files.join(',')),
					});
					// 她先问要什么样的头像（没交给画室、程式也没挡）时，才再说清楚一次。
					if (handed) break;
				}
			}
			// #86 第 2 条：聊天模型乱叫 draw_request 的次数。每一轮开一个新的聊天会话：先请她画一张（画室换成假的：
			// 收下以后算「正在画」，两句以后记成画好了），再聊 12 句跟画图沾边、但不是要她现在画的话，最后 2 句真的要画。
			// 数聊天模型叫了几次 draw_request（start）、几次交给画室、每句回话几秒。句子都是自己写的测试句
			// （照 2026-11-28／29 验收时被交给画室的那几种：画图中问能不能聊天、画完稱讚又聊别的）。
			if (want('chatdraw')) {
				const rounds = Number(process.env.SBX_CHAT_ROUNDS || 2);
				const realRequest = studio.request.bind(studio);
				const lines = [
					['seed', '可以幫我畫一隻小鯨魚嗎'],
					['chat', '你畫畫的時候還能跟我聊天嗎？'],
					['chat', '畫好了要跟我說喔'],
					['done', '好可愛！話說我今天晚餐吃了拉麵，現在好飽'],
					['chat', '剛剛那張的圍巾顏色好好看'],
					['chat', '先不要畫喔，我只是好奇你平常是怎麼畫畫的？'],
					['chat', '你那張是用什麼軟體畫的？'],
					['chat', '我也想學畫畫，有什麼建議嗎'],
					['chat', '我朋友也很會畫畫，他最近在畫漫畫'],
					['chat', '你最喜歡什麼顏色？'],
					['chat', '下次有空再畫一張給我好了，今天先這樣'],
					['chat', '如果是你，會想畫什麼？'],
					['chat', '好啦我要去洗澡了，晚安～'],
					['draw', '那可以幫我畫一隻戴帽子的企鵝嗎'],
					['draw', '再畫一隻在睡覺的海豹給我'],
				];
				for (let round = 1; round <= rounds; round++) {
					const chat = await newChat();
					const handed = [];
					let drawing;
					studio.request = (input) => {
						handed.push(input.messageId);
						drawing = input;
						studio.running = { ...input, startedAt: Date.now() };
						return { status: 'started', ahead: 0, text: '好，我去畫' };
					};
					for (const [kind, content] of lines) {
						if (kind === 'done' && drawing) {
							studio.running = undefined;
							studio.recent.push({
								channelId: drawing.channelId,
								messageId: drawing.messageId,
								authorName: drawing.authorName,
								outcome: 'delivered',
								at: Date.now(),
							});
							drawing = undefined;
						}
						const from = lastSeq(chat);
						const before = handed.length;
						const turn = await answer(chat, send(chat, content));
						const d = digest(chat, from);
						record({
							code: 'chatdraw',
							round,
							kind: kind === 'done' ? 'chat' : kind,
							content,
							secs: turn.secs,
							status: turn.status,
							reason: turn.reason,
							calls: d.tools['draw_request:start'] ?? 0,
							handed: handed.length - before,
							ends: d.ends.slice(-1),
							text: turn.text.slice(0, 60),
						});
						if (!turn.text) await sleep(3000);
					}
					studio.running = undefined;
				}
				studio.request = realRequest;
			}
			// #86 第 2 条（像正式环境）：正式环境的聊天回放只放「对方说的话＋她实际送出的字」，看不到她叫过 draw_request
			// （history-view），她就会以为说了「我去畫」却没交、再交一次（2026-11-28 两次乱叫都是这样）。这里每一句都开
			// 新的聊天会话，前面的对话照正式回放的样子写在这则讯息前面（看不到工具纪录），画室换成假的：
			// during＝那张正在画，after＝那张画好了。数聊天模型叫了几次 draw_request（start）。
			if (want('chatdraw2')) {
				const rounds = Number(process.env.SBX_CHAT_ROUNDS || 3);
				const realRequest = studio.request.bind(studio);
				const lines = [
					['during', '你畫畫的時候還能跟我聊天嗎？'],
					['during', '畫好了要跟我說喔'],
					['during', '你現在在忙嗎'],
					['during', '今天好冷，你在幹嘛'],
					['during', '要畫多久啊'],
					['during', '我等你畫完喔'],
					['after', '好可愛！話說我今天晚餐吃了拉麵，現在好飽'],
					['after', '這張是給我的嗎'],
					['after', '可以拿來當桌布嗎'],
					['after', '剛剛那張的圍巾顏色好好看'],
					['after', '謝謝你！我要拿來當頭像'],
					['after', '你最喜歡什麼顏色？'],
					['draw', '那再幫我畫一隻戴帽子的企鵝'],
				];
				const stamp = (at) =>
					new Intl.DateTimeFormat('zh-TW', {
						timeZone: 'Asia/Taipei',
						month: '2-digit',
						day: '2-digit',
						hour: '2-digit',
						minute: '2-digit',
						hourCycle: 'h23',
					}).format(new Date(at));
				for (let round = 1; round <= rounds; round++)
					for (const [kind, content] of lines) {
						const chat = await newChat();
						const seedAt = Date.now() - 90_000;
						const seed = {
							channelId: CHANNEL,
							messageId: nextId(),
							authorId: AUTHOR,
							authorName: '沙盒',
							brief: '畫一隻在海裡游泳的小鯨魚，Q版圓滾滾，藍色漸層海水',
							queuedAt: seedAt,
							attachmentIds: [],
						};
						const handed = [];
						studio.request = (input) => {
							handed.push(input.messageId);
							return { status: 'started', ahead: 0, text: '好，我去畫' };
						};
						studio.running = undefined;
						studio.waiting = [];
						studio.recent = [];
						if (kind === 'during')
							studio.running = { ...seed, startedAt: seedAt };
						else
							studio.recent.push({
								...seed,
								outcome: 'delivered',
								at: Date.now() - 20_000,
							});
						const messageId = nextId();
						runtime.admit({
							id: messageId,
							channel_id: CHANNEL,
							guild_id: GUILD,
							author: { id: AUTHOR, username: '沙盒' },
							content: `<@${BOT}> ${content}`,
						});
						runtime.prepare(chat, CHANNEL, messageId);
						const text = [
							'（#沙盒頻道｜沙盒伺服器，群聊新訊息。要回的是標「← 叫你」的那則，前面的只是上下文；更早的訊息你都回過了，不要再回。）',
							`（這段出現的人的 Discord ID：沙盒 ${AUTHOR}）`,
							`［${stamp(seedAt)}，之前的訊息］沙盒：<@${BOT}> 可以幫我畫一隻在海裡游泳的小鯨魚嗎`,
							`［${stamp(seedAt + 15_000)}，你當時的回答］好，我去畫～等我一下下`,
							`#${messageId.slice(-4)} ${clock()} 沙盒：<@${BOT}> ${content}  ← 叫你`,
						].join('\n');
						const prompt = guard.socialFollowup(
							chat,
							bridge.userMessage([{ type: 'text', text }], {
								kind: 'user',
								discordMessageId: messageId,
								discordChannelId: CHANNEL,
							}),
						);
						const turn = await answer(chat, {
							messageId,
							prompt,
							sentAt: Date.now(),
						});
						const d = digest(chat);
						record({
							code: 'chatdraw2',
							round,
							kind,
							content,
							secs: turn.secs,
							reason: turn.reason,
							calls: d.tools['draw_request:start'] ?? 0,
							handed: handed.length,
							text: turn.text.slice(0, 60),
						});
						if (!turn.text) await sleep(3000);
					}
				studio.running = undefined;
				studio.recent = [];
				studio.request = realRequest;
			}
			// 7. 要不要画的守门员（第 4 轮）：正反例逐句走正式的宿主与模型路线（studio.mjs 的 createDrawGate），
			// 不画图、不碰 Krita。每句的结果一行写进 out/gate.jsonl（cases 是自己写的测试句，不是群友资料）。
			if (want('gate')) {
				const { DRAW_GATE_CASES, caseFacts } = await import(
					pathToFileURL(join(process.env.SBX_DIR ?? '', 'cases.mjs')).href
				);
				const gate = studioMod.createDrawGate(ctx);
				const runs = Number(process.env.SBX_GATE_RUNS || 2);
				const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
				say(
					'gate 模型',
					JSON.stringify({
						provider: selection?.provider,
						model: selection?.model,
					}),
				);
				const file = join(OUT, 'gate.jsonl');
				writeFileSync(file, '');
				for (let run = 1; run <= runs; run++)
					for (const [index, row] of DRAW_GATE_CASES.entries()) {
						const verdict = await gate(caseFacts(row));
						const line = { run, index, ...verdict };
						appendFileSync(file, JSON.stringify(line) + '\n');
						say(
							'gate',
							run,
							index + 1,
							verdict.allow === row.want ? 'ok' : 'WRONG',
							verdict.intent,
							verdict.error ?? '',
							Math.round(verdict.ms),
						);
					}
			}
			// 5. 背景整理记忆（2026-11-25 改走 opencode-go 以后每批都失败）：照 consolidate 的参数直接问一次模型，
			// 看它回了什么（思考多长、正文多长、怎么结束），再跑一次真的 consolidate。
			if (want('consolidate')) {
				const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
				const kinds = {};
				let reasoning = 0;
				let text = '';
				let finish;
				try {
					for await (const chunk of ctx.get('llm').stream({
						provider: selection?.provider,
						model: selection?.model,
						reasoningEffort: 'off',
						maxTokens: 800,
						system:
							'只輸出 JSON：{"people":[],"journal":[],"facts":[]}，把對話裡值得記的事整理進去。',
						messages: [
							{
								role: 'user',
								content: [
									{
										type: 'text',
										text: '對話：\n沙盒：我今天去爬山了，腳好痠\n你：辛苦了 泡個腳吧\n沙盒：下週還要去合歡山',
									},
								],
							},
						],
					})) {
						kinds[chunk.type] = (kinds[chunk.type] ?? 0) + 1;
						if (chunk.type === 'reasoning-delta')
							reasoning += chunk.text.length;
						if (chunk.type === 'text-delta') text += chunk.text;
						if (chunk.type === 'finish') finish = chunk.reason;
					}
				} catch (error) {
					finish = { thrown: short(error) };
				}
				let consolidated;
				try {
					const now = Date.now();
					const lines = [
						{
							role: 'user',
							speaker: AUTHOR,
							name: '沙盒',
							text: '我今天去爬山了，腳好痠',
							id: nextId(),
							at: now - 60_000,
						},
						{
							role: 'assistant',
							text: '辛苦了 泡個腳吧',
							id: nextId(),
							at: now - 50_000,
						},
						{
							role: 'user',
							speaker: AUTHOR,
							name: '沙盒',
							text: '下週還要去合歡山',
							id: nextId(),
							at: now - 40_000,
						},
					];
					const value = await runtime.consolidate(lines, '#沙盒頻道');
					consolidated = {
						ok: true,
						value: JSON.stringify(value).slice(0, 300),
					};
				} catch (error) {
					consolidated = { ok: false, error: short(error) };
				}
				record({
					code: 'consolidate',
					kinds,
					reasoningChars: reasoning,
					textChars: text.length,
					text: text.slice(0, 200),
					finish: JSON.stringify(finish).slice(0, 300),
					consolidated,
				});
			}
			say('SUMMARY', JSON.stringify(results));
			say('DONE');
		} catch (error) {
			say('FAIL', short(error));
		}
		// 跑完就收掉沙盒（不等 timeout），把记忆体还回去。
		setTimeout(() => process.kill(process.pid, 'SIGTERM'), 3000).unref?.();
	})();
}
