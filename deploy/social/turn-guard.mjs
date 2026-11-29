// 一则 Discord 讯息在桥接里的那一轮：期限、取消、归帐，都绑在这一轮自己的识别码上。
// 桥接按频道串行 runPrompt，但送讯在串行之外；这里不靠「最早还没结束的那轮」这类顺序假设。
// 同一则讯息自动续做（「我看看」之后再给一轮）时，期限与停止讯号沿用第一轮的，不重新计时。
// 画图不在这里：聊天回合只交代给背景画室（studio.mjs），几秒就结束。
import { AsyncLocalStorage } from 'node:async_hooks';
import process from 'node:process';
import {
	clearInterval,
	clearTimeout,
	setInterval,
	setTimeout,
} from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortController } = globalThis;

// 一则讯息（含自动续做、huanqi 补救轮、附件、flush）最多多久。依 VM 上 881 轮的耗时：p95 28 秒；
// 画图搬到背景画室以后，聊天回合应该在几十秒内结束，这只是保护上限。
// 仍短于闸道 5 分钟的讯息效期，排在后面的那则 @ 轮到时还有效。DISCORD_TURN_DEADLINE_MS 可调。
export const DEFAULT_TURN_DEADLINE_MS = 280_000;
export const TURN_STEPS_TEXT = '這一輪我做了太多步，先停一下；要繼續再叫我。';
export const TURN_DEADLINE_NOTICE = '⚠️ 回合失败: ' + TURN_STEPS_TEXT;
// 讯息已经被删或改掉（闸道记成撤销）：桥接回这句，群聊行为处理认得它，不发出去、也不补「卡住了」
// （回覆对象不在了，补的那句会掉成一般群讯）。开头跟「⏹️ 回合被取消」一样，旧的处理也不会发出去。
export const TURN_REVOKED_NOTICE = '⏹️ 回合被取消（訊息已撤回）';
// 期限到了以后，给桥接自己收尾（取消回合、写 turn/end、回传提示）的时间；再久就不等了。
const GRACE_MS = 15_000;
// 取消后等回合写入 turn/end 的时间。
const CANCEL_SETTLE_MS = 5_000;

export function turnDeadlineMs(env = process.env) {
	const value = Number(env.DISCORD_TURN_DEADLINE_MS);
	return Number.isInteger(value) && value >= 30_000 && value <= 1_800_000
		? value
		: DEFAULT_TURN_DEADLINE_MS;
}

// 日志只写固定的错误类别与堆疊里的「位置」那几行，不写 error.message
// （它可能带着私讯或群聊内文、Discord 回传的内容）。
export function errorTrace(error) {
	const name = /^[A-Za-z]{1,40}$/.test(String(error?.name ?? ''))
		? error.name
		: 'Error';
	const status =
		/^discord REST [A-Z]+ \S+ failed: (\d{3})\b/.exec(
			String(error?.message ?? ''),
		)?.[1] ?? '';
	// 只认「at 函式名 (档案:行:列)」这种格式的行，取函式名、档名与行号；其余（含 eval 的）不收。
	const frames = String(error?.stack ?? '')
		.split('\n')
		.slice(1)
		.map((line) =>
			/^\s*at (?:([\w$.<>[\] ]{1,80}) \()?(?:file:\/\/|node:)?[\w./:@\\-]*?([\w.-]{1,80}):(\d{1,6}):\d{1,6}\)?$/.exec(
				line,
			),
		)
		.filter(Boolean)
		.slice(0, 3)
		.map(([, fn, file, row]) => `${fn ? fn.trim() + '@' : ''}${file}:${row}`);
	return [name + (status ? ' ' + status : ''), ...frames].join(' | ');
}

// ---- 每一轮的事件：开始、结束 ----
const listeners = new Set();
// 频道 → 桥接此刻正在跑的那则讯息 ID（runPrompt 期间）。
const active = new Map();
// 「频道:讯息 ID」→ 这则讯息的期限与停止讯号（同一则讯息的每一轮共用）。
const budgets = new Map();
// 频道 → 最近一次 /stop 的时间：之前就排进队列、还没轮到的讯息也不再跑。
const stops = new Map();
const budgetKey = (channelId, messageId) => `${channelId}:${messageId}`;

// 这则讯息的期限与停止讯号；第一次用到时开始计时，之后的每一轮（自动续做）都沿用。
function budgetFor(channelId, messageId, deadlineMs, now, queuedAt) {
	const key = budgetKey(channelId, messageId);
	let budget = budgets.get(key);
	// 很久以前的同一则（例如被编辑后再叫她）重新计时。
	if (
		budget &&
		now() - budget.startedAt > budget.deadlineMs + GRACE_MS + 60_000
	) {
		budgets.delete(key);
		budget = undefined;
	}
	if (!budget) {
		budget = {
			channelId,
			messageId,
			startedAt: now(),
			deadlineMs,
			controller: new AbortController(),
			stopped: false,
		};
		budgets.set(key, budget);
		if (budgets.size > 256) budgets.delete(budgets.keys().next().value);
	}
	const stoppedAt = stops.get(channelId);
	if (
		stoppedAt !== undefined &&
		queuedAt !== undefined &&
		queuedAt <= stoppedAt
	)
		stopBudget(budget);
	return budget;
}

function stopBudget(budget) {
	budget.stopped = true;
	budget.controller.abort();
}

// /stop：这个频道正在跑与已经排队的讯息都停掉（不再送进模型、不再送答）。回传停了几则。
export function stopSocialTurns(channelId, now = () => Date.now()) {
	const channel = String(channelId);
	stops.set(channel, now());
	let count = 0;
	for (const budget of budgets.values())
		if (budget.channelId === channel && !budget.stopped) {
			stopBudget(budget);
			count++;
		}
	return count;
}

// 这则讯息是不是被 /stop 停掉了（桥接送答前问）。
export function socialTurnStopped(channelId, messageId) {
	return Boolean(
		budgets.get(budgetKey(String(channelId), String(messageId)))?.stopped,
	);
}

export function onSocialTurn(listener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function emit(event) {
	for (const listener of listeners)
		try {
			listener(event);
		} catch {
			/* 听的人出错不影响这一轮。 */
		}
}

export function activeSocialTurn(channelId) {
	return active.get(String(channelId));
}

// 送讯挂的「回复」是哪一则（JSON 或附件表单的 payload_json）。
function referenceOf(body, form) {
	let payload = body;
	try {
		if (form && typeof form.get === 'function')
			payload = JSON.parse(String(form.get('payload_json') ?? '{}'));
	} catch {
		return undefined;
	}
	const id = payload?.message_reference?.message_id;
	return /^\d{16,22}$/.test(String(id ?? '')) ? String(id) : undefined;
}

// Discord 说那则讯息已经不在（被删）：带严格参照（fail_if_not_exists: true）的回覆被拒，或取原讯息查不到。
// 官方文件没写回覆被拒时的确切错误码，Unknown Message（10008）与表单错误里的 REPLIES_UNKNOWN_MESSAGE 都认。
export function socialMessageGone(error) {
	const text = String(error?.message ?? '');
	return (
		/^discord REST [A-Z]+ \S+ failed: (?:400|404)\b/u.test(text) &&
		/"code"\s*:\s*10008\b|REPLIES_UNKNOWN_MESSAGE|Unknown Message/iu.test(text)
	);
}

// DiscordRest 送讯失败时呼叫（index.js 的 request 接上）：挂了回复、而 Discord 说回复的那则不在，
// 就交给 rest.onGone(频道, 那则)，桥接把它当成对方撤回（跟收到删除事件一样）。错误照样丢出。
export function socialNoteGone(rest, path, body, form, error) {
	const channelId = /^\/channels\/(\d+)\/messages$/.exec(String(path))?.[1];
	const messageId = channelId && referenceOf(body, form);
	if (!messageId || !socialMessageGone(error)) return;
	try {
		rest?.onGone?.(channelId, messageId);
	} catch {
		/* 记撤回失败不影响原本的错误。 */
	}
}

// 桥接送一则回覆（严格参照）。她自己选的回覆对象（[回覆 #編號]）不在了、但叫她的那则还在：改回覆叫她的那则。
// 叫她的那则也不在，错误照样丢出（桥接当成撤回，不送、不补「卡住了」）。
export async function socialReply(send, replyTo, fallback) {
	try {
		return await send(replyTo);
	} catch (error) {
		if (
			!replyTo ||
			!fallback ||
			replyTo === fallback ||
			!socialMessageGone(error)
		)
			throw error;
		return await send(fallback);
	}
}

// 工具送讯的来源：工具一开始执行就记下「哪个会话、为哪则讯息」在跑（runtime 在注册工具时包上），
// 之后这次执行里送出的讯息，不管拖到什么时候才真的送出，都认这个来源。
const sendOrigin = new AsyncLocalStorage();

export function runWithSocialSendOrigin(origin, run) {
	return sendOrigin.run(origin ?? {}, run);
}

// runtime 注册工具时包一层：originOf(exec) 回传 { sessionId, channelId, messageId }（取自宿主核对过的本轮来源）。
export function socialSendOriginTool(tool, originOf) {
	return {
		...tool,
		execute(args, exec) {
			let origin;
			try {
				origin = originOf(exec);
			} catch {
				origin = undefined;
			}
			return runWithSocialSendOrigin(origin, () =>
				tool.execute.call(tool, args, exec),
			);
		},
	};
}

// 工具（discord_send_message、Krita 的预览与交付）用的 REST：送到某频道成功时记帐。
// 归给谁看「是哪则讯息送出的」：挂了回复就是被回复的那则；没挂回复时，看这次工具执行一开始记下的来源
// （同一个频道才算）。不看送出时桥接正在跑哪一轮：A 的工具拖到 B 那轮才送出，仍然算 A 的。
// 没有来源、也没挂回复的送讯不归给任何一则。桥接自己的送讯不经过这里，另外凭 ticket 记帐。
// onSent(channelId, messageId, sentId, content)：content 是 Discord 回的实际内容（群聊转繁体、遮机密以后的），
// 桥接拿最后那段文字跟它比，真的重复才略过（#86 第 4 条，第 1 轮审查）。
// 第 3 轮审查：一律先过「不准叫大小姐」的关卡（guardOjousamaRest；桥接已经包过的不再包）。
export function trackSocialSends(rest, onSent) {
	return new Proxy(guardOjousamaRest(rest), {
		get(target, key, receiver) {
			if (key !== 'request') return Reflect.get(target, key, receiver);
			return async (method, path, body, form, ...rest) => {
				const channelId =
					method === 'POST' &&
					/^\/channels\/(\d+)\/messages$/.exec(String(path))?.[1];
				const origin = channelId ? sendOrigin.getStore() : undefined;
				const result = await target.request(method, path, body, form, ...rest);
				if (!channelId || !result?.id) return result;
				const messageId =
					referenceOf(body, form) ??
					(origin?.messageId && String(origin.channelId) === channelId
						? String(origin.messageId)
						: undefined);
				if (messageId)
					try {
						onSent(
							channelId,
							messageId,
							String(result.id),
							typeof result.content === 'string' ? result.content : '',
						);
					} catch {
						/* 记帐失败不影响已送出的讯息。 */
					}
				return result;
			};
		},
	});
}

// 「正在输入」：每隔几秒送一次 typing。被限流（429）时不在 REST 里等着重送（onceOnly），
// 熄灯后连送到一半的那次也取消，不会熄灯后又亮。
export function socialTyping(
	rest,
	channelId,
	intervalMs = 8_000,
	{ every = setInterval, clear = clearInterval } = {},
) {
	const controller = new AbortController();
	let stopped = false;
	const fire = () => {
		if (stopped) return;
		Promise.resolve()
			.then(() =>
				rest.request(
					'POST',
					`/channels/${channelId}/typing`,
					undefined,
					undefined,
					controller.signal,
				),
			)
			.catch(() => {});
	};
	fire();
	const handle = every(fire, Math.max(intervalMs, 3_000));
	return () => {
		if (stopped) return;
		stopped = true;
		clear(handle);
		controller.abort();
	};
}

// 包住桥接的 runPrompt：「正在输入」从这里亮起，期限从这里算，任何情况都会熄灯。
// body(budget) 是原本的 runPrompt；期限到了先熄灯、发出取消信号，再给它一点时间自己收尾，
// 还不回来就直接回传超时提示（卡住的附件下载、flush 不会再拖住「正在输入」和频道队列）。
export async function runSocialTurn(
	{
		channelId,
		messageId,
		beginTyping,
		deadlineMs = turnDeadlineMs(),
		graceMs = GRACE_MS,
		now = () => Date.now(),
		timer = (run, ms) => {
			const handle = setTimeout(run, ms);
			return () => clearTimeout(handle);
		},
		log = () => {},
		// 这则讯息进入频道队列的时间（之后来的 /stop 也会停掉它）。
		queuedAt,
		// 这则讯息是不是已经被删或改掉（闸道的 revoked）。
		revoked = () => false,
	},
	body,
) {
	const shared = budgetFor(
		String(channelId),
		String(messageId),
		deadlineMs,
		now,
		queuedAt,
	);
	const controller = shared.controller;
	let stopTyping;
	let lit = false;
	const stop = () => {
		if (!lit) return;
		lit = false;
		try {
			stopTyping?.();
		} catch {
			/* 熄灯失败也不能卡住这一轮。 */
		}
	};
	const budget = {
		channelId: String(channelId),
		messageId: String(messageId),
		// 期限从这则讯息第一轮开始算（自动续做不重新计时）。
		startedAt: shared.startedAt,
		deadlineMs: shared.deadlineMs,
		signal: controller.signal,
		get stopped() {
			return shared.stopped;
		},
		// 原本的 runPrompt 自己会叫 beginTyping；只亮一次，熄灯交给这里。
		beginTyping: () => {
			if (!lit && !controller.signal.aborted) {
				lit = true;
				stopTyping = beginTyping();
			}
			return stop;
		},
	};
	active.set(budget.channelId, budget.messageId);
	emit({
		type: 'start',
		channelId: budget.channelId,
		messageId: budget.messageId,
	});
	let cancelGrace;
	const ended = () =>
		shared.stopped
			? { chunks: [], files: [], stopped: true }
			: { chunks: [TURN_DEADLINE_NOTICE], files: [], deadline: 'abandoned' };
	let offAbort = () => {};
	const late = new Promise((resolve) => {
		// 期限到或 /stop：先熄灯、发出取消信号，再给它一点时间自己收尾，还不回来就不等。
		const onAbort = () => {
			cancelGrace?.();
			stop();
			if (!shared.stopped) log(`回合到期 #${budget.messageId}：已熄灯，等收尾`);
			cancelGrace = timer(() => resolve(ended()), graceMs);
		};
		if (controller.signal.aborted) return onAbort();
		controller.signal.addEventListener('abort', onAbort, { once: true });
		offAbort = () => controller.signal.removeEventListener('abort', onAbort);
		const remaining = shared.startedAt + shared.deadlineMs - now();
		cancelGrace = timer(() => controller.abort(), Math.max(0, remaining));
	});
	try {
		const result = await Promise.race([
			Promise.resolve().then(() => body(budget)),
			late,
		]);
		// 收到 /stop 以后不再送答（runPrompt 已经拿到的答覆也不送）。
		if (shared.stopped) return { chunks: [], files: [], stopped: true };
		// 讯息在这一轮里被删或改掉了：不管这一轮怎么结束（答完、期限到、被放弃），都只回「訊息已撤回」，
		// 群聊行为处理不发出去、也不补「卡住了」（复验：删掉以后撞到期限，还会发期限的提示，
		// 回覆对象不在了就掉成一般群讯）。
		let gone = false;
		try {
			gone = Boolean(revoked());
		} catch {
			gone = false;
		}
		return gone
			? { chunks: [TURN_REVOKED_NOTICE], files: [], revoked: true }
			: result;
	} finally {
		offAbort();
		cancelGrace?.();
		stop();
		if (active.get(budget.channelId) === budget.messageId)
			active.delete(budget.channelId);
		emit({
			type: 'end',
			channelId: budget.channelId,
			messageId: budget.messageId,
		});
	}
}

// 期限到了就不再等的 I/O（flush、附件）：信号一到回传 fallback，不丢错。
export async function socialBounded(promise, signal, fallback) {
	if (!signal) return await promise;
	if (signal.aborted) return fallback;
	let off;
	const aborted = new Promise((resolve) => {
		const onAbort = () => resolve(fallback);
		signal.addEventListener('abort', onAbort, { once: true });
		off = () => signal.removeEventListener('abort', onAbort);
	});
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		off();
	}
}

// ---- 事件档里属于这一轮的那段 ----
const RESCUE = 'loop-guard';
// 会话里桥接、runtime、huanqi 自己插进来的讯息；其余的（群友、心跳、网页）都是别人的。
const INTERNAL = new Set([
	RESCUE,
	'runtime-context',
	'time-context',
	'compact-checkpoint',
	'model-selection',
	'plugin:dsh-plugin-discord',
	'maintenance-probe',
]);
const messageOf = (event) => event?.data?.message ?? event?.data;
const sourceOf = (event) => messageOf(event)?.source;
const eventsOf = (agent) =>
	agent.session?.snapshotEvents?.() ?? agent.session?.events ?? [];

function textOf(event) {
	return (messageOf(event)?.content ?? [])
		.filter((block) => block.type === 'text')
		.map((block) => block.text ?? '')
		.join('');
}

// 这一轮在事件档里的样子。promptId 是桥接这次送进 inbox 的那则讯息的 id（每次都不同），
// 同一则 Discord 讯息自动续做时 discordMessageId 会重复，不能拿来找。
export function socialTurnState(events, promptId) {
	const start = events.findIndex(
		(event) =>
			event.type === 'user/message' && messageOf(event)?.id === promptId,
	);
	if (start < 0) return { entered: false };
	const state = {
		entered: true,
		start,
		ended: false,
		completed: false,
		text: '',
		foreign: false,
		rescueRunning: false,
	};
	let lastStart = -1;
	let lastEnd = -1;
	for (let index = start + 1; index < events.length; index++) {
		const event = events[index];
		if (event.type === 'turn/start') lastStart = index;
		if (event.type === 'turn/end') lastEnd = index;
		if (event.type === 'user/message') {
			const kind = sourceOf(event)?.kind;
			if (!INTERNAL.has(kind)) state.foreign = true;
			if (state.ended && kind === RESCUE && !state.foreign)
				state.rescueRunning = true;
		}
		if (state.ended) continue;
		if (event.type === 'assistant/message') {
			const text = textOf(event);
			if (text !== '') state.text = text;
		}
		if (event.type === 'turn/end') {
			state.ended = true;
			state.completed = event.data?.reason?.kind === 'completed';
		}
	}
	// 「补救轮正在跑」：最后一个 turn/start 在最后一个 turn/end 之后。
	if (state.rescueRunning) state.rescueRunning = lastStart > lastEnd;
	state.answered = state.ended && state.completed && state.text.trim() !== '';
	return state;
}

// 只动属于这一轮的东西：inbox 里还没开始的本则讯息与它的补救讯息，正在跑的本轮或本轮的补救轮。
// 别人的回合（心跳、网页、下一则群聊）与别人的 inbox 一律不碰（keepInbox）。
function cancelOwned(agent, prompt, state, reason) {
	const pending = [
		...(agent.inbox?.nextTurn ?? []),
		...(agent.inbox?.nextStep ?? []),
	];
	const mine = (message) =>
		message?.id === prompt.id ||
		(state.entered && !state.foreign && message?.source?.kind === RESCUE);
	let removed = 0;
	for (const message of pending)
		if (mine(message) && agent.inbox?.remove?.(message.id)) removed++;
	const runningMine =
		state.entered && !state.foreign && (!state.ended || state.rescueRunning);
	if (runningMine)
		try {
			agent.cancel({ kind: 'hook', reason }, { keepInbox: true });
		} catch {
			return { removed, cancelled: false };
		}
	return { removed, cancelled: runningMine };
}

// 取代桥接原本的 `await agent.whenIdle()`（及 settleSocialTurn）：等这一轮与它的补救轮结束，
// 回合已经完整回答就不等补救轮（顺手停掉它，省 token），到期限就只取消自己的那一轮。
// 回传 status：answered／settled／lost（讯息没进会话）／deadline-cancelled／
// deadline-unsettled（取消了但 5 秒内没收尾）／deadline-not-owner（正在跑的是别人的回合，没有取消）。
// untilIdle：等到会话整个闲下来（含补救轮）才回来，不因为第一轮有文字就提早回传、也不停掉补救轮
// （画室用：画室要看的是图有没有交付，不是有没有说话）。
export async function awaitSocialTurn(
	agent,
	prompt,
	{
		signal,
		startedAt,
		deadlineMs = turnDeadlineMs(),
		pause = (ms) => delay(ms),
		now = () => Date.now(),
		poll = 500,
		untilIdle = false,
	} = {},
) {
	const started = startedAt ?? now();
	const promptId = typeof prompt === 'string' ? prompt : prompt?.id;
	let settled = false;
	const done = Promise.resolve()
		.then(() => agent.whenIdle())
		.then(() => settleRescues(agent, pause))
		.finally(() => {
			settled = true;
		});
	done.catch(() => {});
	const elapsed = () => now() - started;
	for (;;) {
		await Promise.race([done.catch(() => {}), pause(poll)]);
		const state = socialTurnState(eventsOf(agent), promptId);
		if (state.answered && !untilIdle) {
			const stopped =
				state.rescueRunning ||
				(agent.inbox?.nextTurn ?? []).some(
					(message) => message?.source?.kind === RESCUE,
				)
					? cancelOwned(
							agent,
							{ id: undefined },
							state,
							'discord-turn-answered',
						)
					: { removed: 0, cancelled: false };
			return {
				timedOut: false,
				status: 'answered',
				rescueStopped: stopped.removed + Number(stopped.cancelled),
				elapsedMs: elapsed(),
			};
		}
		if (settled) {
			await done;
			return {
				timedOut: false,
				status: state.entered ? 'settled' : 'lost',
				elapsedMs: elapsed(),
			};
		}
		if (signal?.aborted || elapsed() >= deadlineMs) {
			const outcome = cancelOwned(
				agent,
				{ id: promptId },
				state,
				'discord-turn-deadline',
			);
			if (!outcome.cancelled)
				return {
					timedOut: true,
					status: state.entered ? 'deadline-not-owner' : 'deadline-not-entered',
					elapsedMs: elapsed(),
				};
			await Promise.race([done.catch(() => {}), pause(CANCEL_SETTLE_MS)]);
			return {
				timedOut: true,
				status: settled ? 'deadline-cancelled' : 'deadline-unsettled',
				elapsedMs: elapsed(),
			};
		}
	}
}

// huanqi 判定一轮是废的时，会等这一轮结束、再补一则 loop-guard 讯息另开一轮。
// 等补救轮跑完（最多几次）。
async function settleRescues(agent, pause) {
	for (let round = 0; round < 8; round++) {
		await pause(300);
		const events = eventsOf(agent);
		const ended = events.findLastIndex((event) => event.type === 'turn/end');
		if (
			!events
				.slice(ended + 1)
				.some(
					(event) =>
						event.type === 'turn/start' ||
						(event.type === 'user/message' && sourceOf(event)?.kind === RESCUE),
				)
		)
			return;
		await agent.whenIdle();
	}
}

// 送答前的核对（闸道的 historyCanDeliver：要向 Discord 重新取原讯息、频道、成员与身分组，3 秒期限）
// 偶尔会因为 Discord 慢或限流而没过；没过就整轮答覆丢掉、补一句「我剛剛卡住了」
// （2026-11-28 第 4 则：回合正常答完，3 秒后核对没过）。所以没过时隔一下再核对，最多 attempts 次；
// 讯息已经被删或改掉（revoked）、期限到或 /stop 就不再试。核对过了，但核对的这段时间里被中止或撤销，
// 也不算过（部署前审查：核对成功时会忽略刚刚的中止讯号）。进来之前就已经到期限的（例如 flush 卡到期限）
// 不在此列：答案已经有了，核对过就照送（「flush 卡住」情境）。
export async function socialCanDeliver(
	check,
	{
		signal,
		revoked = () => false,
		attempts = 3,
		gapMs = 1_500,
		pause = (ms) => delay(ms),
		onMiss = () => {},
	} = {},
) {
	const abortedBefore = Boolean(signal?.aborted);
	for (let attempt = 1; ; attempt++) {
		let ok;
		try {
			ok = await check();
		} catch {
			ok = false;
		}
		if (ok) return (abortedBefore || !signal?.aborted) && !revoked();
		onMiss(attempt);
		if (attempt >= attempts || signal?.aborted || revoked()) return false;
		await pause(gapMs);
		if (signal?.aborted || revoked()) return false;
	}
}

// 同一个频道的会话一直延续下去（几天前的对话都还在会话里）。距离上一则群友讯息很久了，
// 就提醒她之前的话题已经过去（2026-11-28：4 天前同一个频道的一句闲聊，
// 她把这句当成刚刚的话接着回）。events 是会话事件，source 是这一轮（ingress 的那一则）。
export const STALE_GAP_MS = 3 * 3_600_000;
export function socialRecencyNote(events, source, now = Date.now()) {
	if (!source?.messageId || !Array.isArray(events)) return '';
	let last;
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (event?.type !== 'user/message') continue;
		const from = messageOf(event)?.source;
		if (from?.kind !== 'user' || !from.discordMessageId) continue;
		if (String(from.discordMessageId) === String(source.messageId)) continue;
		last = event;
		break;
	}
	const at = Number(last?.time);
	if (!Number.isFinite(at) || now - at < STALE_GAP_MS) return '';
	const hours = Math.floor((now - at) / 3_600_000);
	const gap = hours >= 48 ? `${Math.floor(hours / 24)} 天` : `${hours} 小時`;
	return `距離你上次在這裡聊天已經過了 ${gap}。那之前的話題都已經過去了，不要接舊話題、不要回舊訊息，只看這次的新訊息。`;
}

// 送进 inbox 并留下这则讯息本身（它的 id 是这一轮的识别码）。
export function socialFollowup(agent, message) {
	agent.followup(message);
	return message;
}

// 这一轮的讯息在事件档里的 seq（自动续做时 discordMessageId 会重复，只认这次的 id）。
export function socialPromptSeq(events, prompt) {
	return events.find(
		(event) =>
			event.type === 'user/message' && messageOf(event)?.id === prompt?.id,
	)?.seq;
}

// 取回答：与桥接的 extractReply 相同，但回合结束后紧接着是 huanqi 的补救讯息时继续往下收，
// 取最后一则有文字的回答；碰到别的讯息（下一个人说话）就停。
// 回合已经正常结束且有文字时不往下收：补救轮的回答会盖掉真正的答案
// （2026-11-28 「畫好了」被换成不相干的「這個我不畫啦」）。
export function foldSocialReply(events, promptSeq) {
	let text = '';
	let reasonKind;
	let errorMessage;
	for (const event of events) {
		if (event.seq < promptSeq) continue;
		if (event.type === 'user/message' && event.seq > promptSeq) {
			if (reasonKind === undefined) continue;
			if (sourceOf(event)?.kind !== RESCUE) break;
			if (reasonKind === 'completed' && text.trim() !== '') break;
			reasonKind = undefined;
			errorMessage = undefined;
			continue;
		}
		if (reasonKind !== undefined) continue;
		if (event.type === 'assistant/message') {
			const joined = textOf(event);
			if (joined !== '') text = joined;
			continue;
		}
		if (event.type === 'turn/end') {
			reasonKind = event.data.reason?.kind;
			errorMessage = event.data.reason?.error?.message;
		}
	}
	return { text, reasonKind, errorMessage };
}

// ---- 工具已经回过，最后那段是不是重复（#86 第 4 条，第 1 轮审查） ----
// 以前只要工具（discord_send_message、Krita、问大小姐）在这个频道回过这则，桥接就略过她最后那段文字；
// 工具只是贴了附件、或去问大小姐的时候，她真正的结论就被吞掉了。现在只略过「工具已经说过的」。
// 第 2 轮审查：以前去掉所有标点符号以后比「整段包含」或「九成的字两两一组都在」，「下午 3 點→5 點」
// 「+100→-100」都被当成重复吞掉；改成只有全文等价才算。
// 第 3 轮审查：第 2 轮还是把标点和 @ 全部拿掉再比，「B、C」跟「BC」、「叫 <@甲>」跟「叫 <@乙>」都被当成一样。
// 现在只忽略不改意思的差别：全形半形与大小写（NFKC）、表情符号与自订表情、千分位的逗号、句尾的句号惊叹号
// 之类、中文或标点旁边的空白；句子中间的标点（顿号、逗号、冒号……）、提及（<@…>）、两个英文字或数字之间的
// 空白都照留。剩下的要跟工具送过的某一则一模一样才算重复。没有字（只剩标点表情）也算重复。工具没送过字：不算重复。
// 第 4 轮审查：句尾的问号也算数（「要不要去？」是问句，跟「要不要去」不一样）；全形半形的问号一样（NFKC）。
const SPACED = /[\p{L}\p{N}]/u;
const UNSPACED =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const keepsSpace = (before, after) =>
	SPACED.test(before ?? '') &&
	SPACED.test(after ?? '') &&
	!UNSPACED.test(before) &&
	!UNSPACED.test(after);
const plainText = (text) => {
	const chars = [
		...String(text ?? '')
			.normalize('NFKC')
			.toLowerCase()
			.replace(/<a?:\w+:\d+>/gu, '')
			.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Cf}︎️⃣]/gu, '')
			.replace(/(?<=\d),(?=\d{3}(?!\d))/gu, '')
			.replace(/[\p{Z}\s]+/gu, ' ')
			.trim(),
	];
	return chars
		.filter(
			(char, index) =>
				char !== ' ' || keepsSpace(chars[index - 1], chars[index + 1]),
		)
		.join('')
		.replace(/[\s.!~…、,;:。．｡､]+$/u, '');
};
export function repeatsToolText(text, sent) {
	const earlier = (Array.isArray(sent) ? sent : []).map(plainText);
	if (!earlier.length) return false;
	const mine = plainText(text);
	if (!mine) return true;
	return earlier.some((row) => row === mine) || restatesToolText(mine, earlier);
}

// 魚缸验收（2026-11-29）：工具送了「1 到 100 有 25 個質數，檔案在這」＋档案以后，最后又多一句「已經傳了，有 25 個質數」。
// 字不一样，全文等价抓不到。只在这种「交件的话＋把工具说过的事再讲一次」才算重复，而且要同时满足：
//   - 有交件的话（已經傳了、傳好了、檔案在這、在上面、附上、請查收……），没有就照旧只认一模一样（不猜意思）；
//   - 不长（60 字以内）、不是问句（有问号就是在问新的事）；
//   - 每个数字（含正负号、小数、百分比）、英文字、提及、网址，工具都说过（+100 跟 100 一样，跟 -100 不一样）；
//   - 拿掉交件的话与语气词以后，剩下的中文：单一个字要在工具的字里出现过，两个字以上的每两个相邻的字都要在
//     工具的话里相邻出现过（「下午五點」的「午五」工具没说过，就不算）。「不過」「漏了」这类新的话都过不了。
const DELIVERY =
	/已[經经]|[傳传发發](?:好|了|給|给|上去|過|过)|附(?:上|好|檔|档|了)|(?:檔案|档案|檔|档|文件)(?:在|放)|上面|如上|查收/u;
const FILLER =
	/已[經经]|[傳传发發](?:好了|好|了|給你|给你|上去|過了|过了|過|过)|附(?:上了|上|好了|好|檔|档|了)|檔案|档案|文件|請查收|请查收|查收|在上面|上面|如上|給你|给你|在這裡|在这里|這裡|这里|在這|在这|這邊|这边|放在|[我你妳都就也好了喔哦噢囉啰咯啦呢吧呀啊喲唷嗯欸誒哈]/gu;
const FACT = /<@[!&]?\d+>|https?:\/\/\S+|[+\-−]?\d+(?:\.\d+)?%?|[a-z]+/gu;
const factOf = (token) => token.replace(/^[+]/u, '').replace(/^−/u, '-');
const hanRuns = (text) =>
	text
		.replace(FACT, ' ')
		.split(/[^\p{Script=Han}]+/u)
		.filter(Boolean);
function restatesToolText(mine, earlier) {
	if ([...mine].length > 60 || /\?/u.test(mine) || !DELIVERY.test(mine))
		return false;
	const said = earlier.join('\n');
	const facts = new Set((said.match(FACT) ?? []).map(factOf));
	if (!(mine.match(FACT) ?? []).every((token) => facts.has(factOf(token))))
		return false;
	const chars = new Set();
	const pairs = new Set();
	for (const run of hanRuns(said)) {
		const list = [...run];
		list.forEach((char, index) => {
			chars.add(char);
			if (index) pairs.add(list[index - 1] + char);
		});
	}
	return hanRuns(mine.replace(FACT, ' ').replace(FILLER, ' ')).every((run) => {
		const list = [...run];
		if (list.length === 1) return chars.has(list[0]);
		return list.slice(1).every((char, index) => pairs.has(list[index] + char));
	});
}

// ---- 送答前核对的 Discord 查询（#86 第 3 条） ----
// 实测（2026-11-29，VM、唯读）：闸道的一次核对（gateway-scopes current()）要 7 个 GET——频道两次、身分组两次、
// 成员两次、讯息一次，分两段；平常约 0.75 秒，偶尔单一个就要 1 秒多。成员与讯息的限流一秒只有 5 次，
// 而带着期限的请求（DiscordRest 的 onceOnly）遇到 429 不重试，直接丢错，整次核对就算没过（隔 1.5 秒重来才过）。
// request(path, signal) 包成：同一次核对里同样的 path 只问一次；遇到 429、而且照 Discord 说的秒数等得及
// （不超过 budgetMs），就等一下再问一次。其他错误照旧丢出去。
export function retryAfterMs(error) {
	const text = String(error?.message ?? error ?? '');
	if (!/\b429\b/u.test(text)) return undefined;
	const seconds = Number(/"retry_after"\s*:\s*([\d.]+)/u.exec(text)?.[1] ?? 1);
	return Math.ceil((Number.isFinite(seconds) ? seconds : 1) * 1000) + 50;
}

export function coalescedRequest(
	request,
	{ signal, pause = (ms) => delay(ms), budgetMs = 5_000, now = Date.now } = {},
) {
	const started = now();
	const asked = new Map();
	const once = async (path) => {
		for (let attempt = 0; ; attempt++) {
			try {
				return await request(path, signal);
			} catch (error) {
				const wait = retryAfterMs(error);
				if (
					attempt >= 1 ||
					wait === undefined ||
					signal?.aborted ||
					now() - started + wait > budgetMs - 300
				)
					throw error;
				await pause(wait);
			}
		}
	};
	return (path) => {
		if (!asked.has(path)) {
			const pending = once(path);
			pending.catch(() => {});
			asked.set(path, pending);
		}
		return asked.get(path);
	};
}

// ---- 一律不准叫大小姐（第 3 轮审查，主人 2026-11-29 的决定） ----
// 所有送讯（工具、桥接自己的回话、画室、心跳）都经过同一个出口：Discord REST 的 request。这里包一层：
// 除了专用的 discord_ask_ojousama（withOjousamaAsk 给的一次许可），任何会叫到 Claude大小姐的讯息都不送。
// 她那边是 AstrBot v4.29.3（Discord 适配器与唤醒阶段；2026-11-29 在她的主机上唯读核对过设定与原始码），会回的是：
//   - 讯息提到她（<@她> 或 <@!她>）；
//   - 提到她拥有的任一身分组（<@&身分组>，含她的 bot 身分组）；
//   - 回覆她发的讯息（Reply 的发送者是她）；
//   - 内容以唤醒前缀「/」开头（wake_prefix 是 ["/"]，群聊也算）；
//   - 私讯（私聊不用前缀就回）。
// 她只回小鲸鱼这一个 bot（OJOU_FRIEND_BOTS），不主动插话（active_reply 关），回答不挂回覆（reply_with_quote 关）。
// 工具送的（这次执行有送讯来源）：整则不送，丢出 OJOUSAMA_REFUSAL，工具结果会告诉她要用专用工具。
// 桥接自己送的（她这一轮最后的回话、分段、斜线指令的回覆）：没办法退回给她，改写成叫不到她的样子再送
// （@她换成「大小姐」，她的身分组换成「（身分組）」，开头的「/」前面加一个零宽空白）；开私讯给她一律不做。
// 桥接只回群友的讯息（bot 的讯息不进来），回覆的对象不会是她，所以桥接自己的回覆不另外查被回覆的是谁。
// 第 4 轮审查（Sol 复验）：
//   - 以前只挡「新开跟她的私讯」；拿到一个现有的私讯频道 ID 就直接送。现在送到任何频道（讯息、改讯息、讨论串）
//     都先查这个频道：是私讯就看收件人，有她就不送（工具和桥接都是）；查不出来（查询失败、私讯却没有收件人）就不送。
//   - 她的身分组不再快取 10 分钟：每次照当下查到的算。（频道是哪个服务器、私讯的收件人不会变，查到的会记着。）
//   - 附件说明（attachments[].description）、讨论串或频道改名（PATCH /channels/… 的 name、topic）也要检查。
//   - ojousamaPreflight：只检查、不送（开讨论串前先验第一句，免得第一句被挡时留下一个空的讨论串）。
export const OJOUSAMA_ID = '1565256739425751070';
export const OJOUSAMA_REFUSAL =
	'這則沒有發出去：它會叫到 Claude大小姐（@ 她或她的身分組、回覆她的訊息、用「/」開頭、私訊她都會）。要問大小姐請用專用工具 discord_ask_ojousama（只能在現在這個頻道問）。';
export const OJOUSAMA_UNKNOWN =
	'這則沒有發出去：查不到這個頻道是什麼（是不是跟 Claude大小姐的私訊），查不出來就不送。要問大小姐請用專用工具 discord_ask_ojousama（只能在現在這個頻道問）。';
const OJOUSAMA_GATED = Symbol.for('whale.ojousama-gate');
const ojousamaPermit = new AsyncLocalStorage();

// 专用工具发问：run 里送出的、发到这个频道、内容一字不差是这次发问的那一则才放行（同一个 nonce 重送也是同一则）。
export function withOjousamaAsk({ channelId, content }, run) {
	return ojousamaPermit.run(
		{ channelId: String(channelId ?? ''), content: String(content ?? '') },
		run,
	);
}

export function isOjousama(message) {
	return (
		String(message?.author?.id ?? message?.author_id ?? '') === OJOUSAMA_ID
	);
}

// 读回来的讯息（discord_read_messages、聊天纪录）不收她说的话：她的回答只能透过 discord_ask_ojousama 拿到。
export function withoutOjousama(rows) {
	return Array.isArray(rows) ? rows.filter((row) => !isOjousama(row)) : rows;
}

const HER_MENTION = new RegExp(`<@!?${OJOUSAMA_ID}>`, 'gu');
const ROLE_MENTION = /<@&(\d{5,25})>/gu;
const WAKE_PREFIX = /^\s*\//u;
const mentionsHer = (text) => new RegExp(HER_MENTION.source, 'u').test(text);
const mentionsRole = (text) => new RegExp(ROLE_MENTION.source, 'u').test(text);

function payloadOf(body, form) {
	if (form && typeof form.get === 'function') {
		try {
			return JSON.parse(String(form.get('payload_json') ?? '{}')) ?? {};
		} catch {
			return {};
		}
	}
	return body && typeof body === 'object' ? body : {};
}

// 这个请求会不会送出讯息（或讨论串名称）；会的话回传种类、频道与内容。不会就 undefined。
function outgoingOf(method, path, body, form) {
	const route = String(path ?? '').split('?')[0];
	const verb = String(method ?? '').toUpperCase();
	const of = (kind, channelId) => ({
		kind,
		channelId,
		payload: payloadOf(body, form),
	});
	let match;
	if (verb === 'POST' && (match = /^\/channels\/(\d+)\/messages$/u.exec(route)))
		return of('message', match[1]);
	if (
		verb === 'POST' &&
		(match = /^\/channels\/(\d+)\/(?:messages\/\d+\/)?threads$/u.exec(route))
	)
		return of('thread', match[1]);
	if (
		verb === 'PATCH' &&
		(match = /^\/channels\/(\d+)\/messages\/\d+$/u.exec(route))
	)
		return of('edit', match[1]);
	if (verb === 'POST' && /^\/webhooks\/\d+\/[^/]+$/u.test(route))
		return of('message', undefined);
	if (
		verb === 'PATCH' &&
		/^\/webhooks\/\d+\/[^/]+\/messages\/[^/]+$/u.test(route)
	)
		return of('edit', undefined);
	if (verb === 'POST' && /^\/interactions\/\d+\/[^/]+\/callback$/u.test(route))
		return of('interaction', undefined);
	if (verb === 'POST' && route === '/users/@me/channels') return of('dm');
	// 第 4 轮审查：讨论串或频道改名、改主题。
	if (verb === 'PATCH' && (match = /^\/channels\/(\d+)$/u.exec(route)))
		return of('channel', match[1]);
	return undefined;
}

// 要检查的文字：[放在 payload 的哪里, 栏位, 是不是讯息内容（要看「/」开头）]。
function fieldsOf(req, payload = req.payload) {
	const out = [];
	const add = (holder, key, message) => {
		if (holder && typeof holder[key] === 'string' && holder[key])
			out.push([holder, key, message]);
	};
	// 第 4 轮审查：附件说明也算。
	const attachments = (holder) => {
		for (const item of Array.isArray(holder?.attachments)
			? holder.attachments
			: [])
			add(item, 'description', false);
	};
	if (req.kind === 'message') {
		add(payload, 'content', true);
		attachments(payload);
	}
	if (req.kind === 'edit') {
		add(payload, 'content', false);
		attachments(payload);
	}
	if (req.kind === 'thread') {
		add(payload, 'name', false);
		add(payload.message, 'content', true);
		attachments(payload.message);
	}
	if (req.kind === 'interaction') {
		add(payload.data, 'content', true);
		attachments(payload.data);
	}
	if (req.kind === 'channel') {
		add(payload, 'name', false);
		add(payload, 'topic', false);
	}
	return out;
}

// 这个频道是什么：{ guildId }（服务器里的频道、讨论串）或 { dm: true, recipients }（私讯）。查不出来就丢错。
// 第 4 轮审查：频道属于哪个服务器、一对一私讯的收件人都不会变，查到就记着（最多 1000 个）；群组私讯（type 3）
// 的成员会变，每次重查。频道没给 type、私讯没给收件人，都当成查不出来。
const channelCache = new Map();
async function channelInfo(channelId, lookup) {
	const key = String(channelId);
	const hit = channelCache.get(key);
	if (hit) return hit;
	const channel = await lookup(`/channels/${key}`);
	const type = channel?.type;
	if (!Number.isInteger(type)) throw new Error('unknown channel type');
	let info;
	if (type === 1 || type === 3) {
		if (!Array.isArray(channel.recipients) || !channel.recipients.length)
			throw new Error('dm without recipients');
		info = {
			dm: true,
			recipients: new Set(
				channel.recipients.map((row) => String(row?.id ?? row ?? '')),
			),
		};
	} else
		info = {
			dm: false,
			guildId: channel.guild_id ? String(channel.guild_id) : undefined,
		};
	if (type !== 3) {
		channelCache.set(key, info);
		if (channelCache.size > 1000)
			channelCache.delete(channelCache.keys().next().value);
	}
	return info;
}

// 她在这个频道所在的服务器拥有的身分组（查不到就是 undefined：当成提到的身分组都是她的）。
// 第 4 轮审查：不快取，每次照当下查到的算（她刚拿到的身分组也挡得到）。
async function ojousamaRoles(channelId, lookup) {
	if (!channelId || typeof lookup !== 'function') return undefined;
	try {
		const { guildId } = await channelInfo(channelId, lookup);
		if (!guildId) return new Set();
		try {
			const member = await lookup(`/guilds/${guildId}/members/${OJOUSAMA_ID}`);
			return new Set((member?.roles ?? []).map(String));
		} catch (error) {
			// 她不在这个服务器（Unknown Member）：没有她的身分组。
			if (!/\b10007\b|Unknown Member/u.test(String(error?.message ?? '')))
				throw error;
			return new Set();
		}
	} catch {
		return undefined;
	}
}

// 这则会叫到她的原因（空的就是叫不到）。origin：工具执行一开始记下的来源；有来源（工具送的）才查被回覆的那则是谁的。
export async function ojousamaTriggers(req, { lookup, origin } = {}) {
	if (!req) return [];
	if (req.kind === 'dm')
		return String(req.payload?.recipient_id ?? '') === OJOUSAMA_ID
			? ['dm']
			: [];
	const reasons = new Set();
	// 第 4 轮审查：送到现有频道的讯息（含改讯息、讨论串）先查频道：跟她的私讯不送，查不出来也不送。
	if (['message', 'edit', 'thread'].includes(req.kind) && req.channelId) {
		try {
			const info = await channelInfo(req.channelId, lookup);
			if (info.dm && info.recipients.has(OJOUSAMA_ID)) reasons.add('dm');
		} catch {
			reasons.add('unknown');
		}
	}
	const roleIds = new Set();
	for (const [holder, key, message] of fieldsOf(req)) {
		const text = holder[key];
		if (mentionsHer(text)) reasons.add('mention');
		if (message && WAKE_PREFIX.test(text)) reasons.add('prefix');
		for (const [, id] of text.matchAll(ROLE_MENTION)) roleIds.add(id);
	}
	if (roleIds.size) {
		const roles = await ojousamaRoles(req.channelId, lookup);
		if (!roles || [...roleIds].some((id) => roles.has(id))) reasons.add('role');
	}
	const reference = req.payload?.message_reference;
	const ref = reference?.message_id;
	if ((req.kind === 'message' || req.kind === 'thread') && ref && origin) {
		const where = String(reference.channel_id ?? req.channelId ?? '');
		// 这一轮的来源讯息是群友叫她的那则（桥接只收群友的讯息），不用再查。
		const own =
			String(ref) === String(origin.messageId ?? '') &&
			where === String(origin.channelId ?? '');
		if (!own) {
			try {
				const quoted = await lookup(`/channels/${where}/messages/${ref}`);
				if (isOjousama(quoted)) reasons.add('reply');
			} catch {
				// 查不到被回覆的是谁：当成可能是她的，不送（工具会说清楚原因）。
				reasons.add('reply');
			}
		}
	}
	return [...reasons];
}

function permitted(req, permit) {
	return Boolean(
		permit &&
		req.kind === 'message' &&
		req.channelId === permit.channelId &&
		typeof req.payload?.content === 'string' &&
		req.payload.content === permit.content,
	);
}

// 桥接自己的送讯：改写成叫不到她的样子。
export function defuseOjousamaText(text, { message = true, roles } = {}) {
	let out = String(text ?? '').replace(HER_MENTION, '大小姐');
	out = out.replace(ROLE_MENTION, (whole, id) =>
		!roles || roles.has(id) ? '（身分組）' : whole,
	);
	if (message && WAKE_PREFIX.test(out)) out = out.replace(/^(\s*)\//u, '$1​/');
	return out;
}

async function defuse(req, body, form, lookup) {
	const roles = fieldsOf(req).some(([holder, key]) => mentionsRole(holder[key]))
		? await ojousamaRoles(req.channelId, lookup)
		: new Set();
	const payload = globalThis.structuredClone(req.payload);
	for (const [holder, key, message] of fieldsOf(req, payload))
		holder[key] = defuseOjousamaText(holder[key], { message, roles });
	if (!form) return { body: payload, form };
	const next = new globalThis.FormData();
	for (const [key, value] of form.entries())
		if (key === 'payload_json') next.append(key, JSON.stringify(payload));
		else if (typeof value === 'string') next.append(key, value);
		else next.append(key, value, value?.name);
	return { body, form: next };
}

// 包住 Discord REST（桥接建好 DiscordRest 以后马上包；trackSocialSends 也会包，已经包过的不再包）。
// 第 4 轮审查：多一个 ojousamaPreflight(method, path, body, form)：照同样的规矩检查、不送，会被挡就丢同样的错。
// 桥接自己的送讯（没有工具来源）可以改写的就改写；改写不了的（私讯她、查不到频道）也丢错。
export function guardOjousamaRest(rest) {
	if (!rest || rest[OJOUSAMA_GATED]) return rest;
	const judge = async (target, method, path, body, form) => {
		const req = outgoingOf(method, path, body, form);
		if (!req || permitted(req, ojousamaPermit.getStore())) return { ok: true };
		const lookup = (route) =>
			target.request(
				'GET',
				route,
				undefined,
				undefined,
				globalThis.AbortSignal.timeout(4_000),
			);
		const origin = sendOrigin.getStore();
		const reasons = await ojousamaTriggers(req, { lookup, origin });
		if (!reasons.length) return { ok: true };
		if (reasons.includes('unknown')) throw new Error(OJOUSAMA_UNKNOWN);
		if (origin || req.kind === 'dm' || reasons.includes('dm'))
			throw new Error(OJOUSAMA_REFUSAL);
		return { ok: false, req, lookup };
	};
	return new Proxy(rest, {
		get(target, key, receiver) {
			if (key === OJOUSAMA_GATED) return true;
			if (key === 'ojousamaPreflight')
				return async (method, path, body, form) => {
					await judge(target, method, path, body, form);
				};
			if (key !== 'request') return Reflect.get(target, key, receiver);
			return async (method, path, body, form, ...more) => {
				const send = (b = body, f = form) =>
					target.request(method, path, b, f, ...more);
				const verdict = await judge(target, method, path, body, form);
				if (verdict.ok) return await send();
				const fixed = await defuse(verdict.req, body, form, verdict.lookup);
				return await send(fixed.body, fixed.form);
			};
		},
	});
}
