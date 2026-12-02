import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const MAX_AGE = 90000;
const REST_TIMEOUT = 5000;
const RETIRED_SOURCE = 'plugin:dsh-social-runtime';
const snowflake = /^\d{16,22}$/;
const sessionId = /^session-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const selectedIds = /^[a-z][\w-]{0,63}$/i;

function heartbeatSource(message, phase) {
	const { source } = message ?? {};
	return (
		source?.kind === 'heartbeat' &&
		source.plugin === 'heartbeat' &&
		source.form === 'snapshot' &&
		source.sections?.length === 1 &&
		source.sections[0]?.name === 'heartbeat' &&
		source.sections[0]?.text === phase
	);
}

function completedText(session, work) {
	let turn;
	let admitted = false;
	let text;
	for (const event of session.snapshotEvents()) {
		if (event.seq <= work.after) continue;
		const data = event.data;
		if (event.type === 'turn/start') {
			if (turn !== undefined) return;
			turn = data.turn;
		}
		if (event.type === 'user/message') {
			if (data.id === work.id && heartbeatSource(data, 'expression'))
				admitted = turn !== undefined;
			else if (
				data.source?.kind !== 'runtime-context' &&
				!(data.source?.kind === 'model-selection' && data.source.form === 'notice') &&
				data.source?.kind !== RETIRED_SOURCE
			)
				return;
		}
		if (event.type === 'assistant/message' && data.turn === turn && admitted) {
			if (data.interrupted || data.message?.source?.kind !== 'model') return;
			text = data.message.content
				.filter((part) => part.type === 'text')
				.map((part) => part.text)
				.join('');
		}
		if (event.type === 'turn/end')
			return turn === data.turn && admitted && data.reason?.kind === 'completed'
				? { turn, text }
				: undefined;
	}
}

export class HeartbeatDm {
	constructor(runtime, mapping, redact) {
		if (
			!mapping ||
			Object.keys(mapping).sort().join(',') !== 'channelId,ownerId,sessionId' ||
			!Object.values(mapping).every((value) => typeof value === 'string') ||
			!snowflake.test(mapping.channelId) ||
			!snowflake.test(mapping.ownerId) ||
			!sessionId.test(mapping.sessionId) ||
			!runtime.ownerIds.includes(mapping.ownerId)
		)
			throw new Error('心跳私讯须配置一个有效的拥有者私人会话映射。');
		this.runtime = runtime;
		this.mapping = { ...mapping };
		this.redact = redact;
		this.revision = 0;
		this.foreground = 0;
		this.liveTurn = false;
		this.work = new Map();
		this.finished = new WeakSet();
		this.claims = join(runtime.root, 'heartbeat-dm-claims');
		mkdirSync(this.claims, { mode: 0o700, recursive: true });
	}

	get maxTokens() {
		return Math.min(2048, this.runtime.ledger.limits.maxOutput);
	}

	// 来自桥接闸道的真人活动必须在第一次异步等待前记录。
	enterForeground(message) {
		const { channelId, ownerId } = this.mapping;
		if (
			message.guild_id !== undefined ||
			message.channel_id !== channelId ||
			message.author?.id !== ownerId ||
			message.author.bot
		)
			return;
		this.revision++;
		this.foreground++;
		const work = this.work.get(this.mapping.sessionId);
		if (work) {
			try {
				if (work.inTurn && work.agent.status === 'running')
					work.agent.cancel(
						{ kind: 'hook', reason: 'heartbeat-foreground' },
						{ keepInbox: true },
					);
				else work.agent.inbox?.remove(work.id);
			} catch {
				// 真人回合仍走原桥接，旧心跳凭据已撤销。
			}
		}
		return () => this.foreground--;
	}

	observe(session, event) {
		const work = this.work.get(session.id);
		if (work && event.type === 'user/message' && event.data.id === work.id)
			work.inTurn = true;
		if (work && event.type === 'turn/end') {
			work.inTurn = false;
			if (work.closing) this.close(work);
		}
		if (session.id !== this.mapping.sessionId) return;
		if (event.type === 'turn/start') this.liveTurn = true;
		if (event.type === 'turn/end') this.liveTurn = false;
		if (event.type !== 'agent/inbox/spliced') return;
		if (event.data.inserted?.some((message) => message.id !== work?.id))
			this.revision++;
	}

	ready() {
		return this.transport?.isBound(this.mapping) && !this.foreground;
	}

	valid(permit) {
		const age = Date.now() - permit.started;
		return (
			this.ready() &&
			permit.transport === this.transport &&
			permit.revision === this.revision &&
			age >= 0 &&
			age <= MAX_AGE
		);
	}

	async privateChannel(transport) {
		try {
			const { channelId, ownerId } = this.mapping;
			const result = await transport.channel(
				channelId,
				globalThis.AbortSignal.timeout(REST_TIMEOUT),
			);
			return (
				result?.id === channelId &&
				result.type === 1 &&
				result.recipients?.length === 1 &&
				result.recipients[0]?.id === ownerId
			);
		} catch {
			return false;
		}
	}

	async begin(targets) {
		const permit = {
			transport: this.transport,
			revision: this.revision,
			started: Date.now(),
		};
		if (
			targets.length !== 1 ||
			targets[0].sessionId !== this.mapping.sessionId ||
			targets[0].deliver !== true ||
			targets[0].observe !== false ||
			!this.valid(permit) ||
			this.liveTurn ||
			this.runtime.inFlight ||
			this.runtime.ctx.agents.get(this.mapping.sessionId)?.status ===
				'running' ||
			!(await this.privateChannel(permit.transport)) ||
			!this.valid(permit) ||
			this.liveTurn ||
			this.runtime.inFlight
		)
			return null;
		return permit;
	}

	async acquireTarget(permit, id) {
		if (id !== this.mapping.sessionId || !this.valid(permit)) return null;
		try {
			const agent = await permit.transport.acquire(id);
			return { agent, release() {} };
		} catch {
			return null;
		}
	}

	open(permit, agent, message, phase, delivery) {
		if (
			!this.valid(permit) ||
			!heartbeatSource(message, phase) ||
			!message.id ||
			agent.status !== 'idle' ||
			this.runtime.inFlight
		)
			return;
		const id = agent.session.id;
		if (this.work.has(id)) return;
		if (phase === 'expression') {
			if (
				id !== this.mapping.sessionId ||
				this.runtime.isGroup(agent) ||
				!delivery?.id ||
				!delivery.ids.length ||
				this.liveTurn ||
				delivery.ids.some(
					(key) =>
						typeof key !== 'string' ||
						!selectedIds.test(key) ||
						!delivery.offered.includes(key),
				)
			)
				return;
		} else if (
			phase !== 'decision' ||
			id === this.mapping.sessionId ||
			this.liveTurn
		)
			return;
		const work = {
			permit,
			phase,
			agent,
			id: message.id,
			sessionId: id,
			after: agent.session.seq,
			delivery: delivery?.id,
			candidates: new Set(delivery?.ids),
		};
		this.work.set(id, work);
		return work;
	}

	close(work) {
		if (this.work.get(work.sessionId) !== work) return;
		if (work.inTurn) {
			work.closing = true;
			return;
		}
		this.work.delete(work.sessionId);
		this.finished.add(work);
	}

	blockModel(options) {
		const work = this.work.get(options.sessionId);
		return (
			work?.inTurn &&
			(!this.valid(work.permit) ||
				this.runtime.inFlight ||
				!Number.isSafeInteger(options.maxTokens) ||
				options.maxTokens > this.maxTokens)
		);
	}

	blockTool(exec) {
		const work = this.work.get(exec.agent?.session?.id);
		return (
			work?.inTurn &&
			(work.phase !== 'expression' ||
				exec.name !== 'seed_report' ||
				!this.valid(work.permit))
		);
	}

	// 已收尾的心跳指令不进下一轮模型输入，原始事件保留供核对。
	retireExpressions(agent, currentTurn) {
		const session = agent.session;
		if (session.id !== this.mapping.sessionId) return;
		const surface = new Set(session.surface.nodes);
		const expressions = new Set();
		let turn;
		for (const event of session.snapshotEvents()) {
			if (event.type === 'turn/start') turn = event.data.turn;
			if (turn === undefined || turn >= currentTurn) continue;
			const expression =
				event.type === 'user/message' &&
				heartbeatSource(event.data, 'expression');
			if (expression) expressions.add(turn);
			const output =
				(event.type === 'assistant/message' || event.type === 'tool/result') &&
				expressions.has(event.data.turn);
			if (!surface.has(event.seq) || (!expression && !output)) continue;
			session.append(
				'user/message',
				{
					id: randomUUID(),
					role: 'user',
					source: { kind: RETIRED_SOURCE },
					content: [{ type: 'text', text: '上一轮主动心跳已结束。' }],
				},
				{
					surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq },
					sourceEventSeqs: [event.seq],
				},
			);
		}
	}

	// 持久占用在 REST 之前。失败或结果不明时保留占用，重启也不补送。
	claim(turn) {
		const key = createHash('sha256')
			.update(JSON.stringify([this.mapping.sessionId, turn]))
			.digest('hex');
		try {
			const fd = openSync(join(this.claims, key), 'wx', 0o600);
			try {
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			if (process.platform !== 'win32') {
				const folder = openSync(this.claims, 'r');
				try {
					fsyncSync(folder);
				} finally {
					closeSync(folder);
				}
			}
			return true;
		} catch {
			return false;
		}
	}

	async complete(work, agent, delivery, actualIds) {
		if (
			!work ||
			!this.finished.has(work) ||
			work.phase !== 'expression' ||
			work.delivery !== delivery ||
			work.sessionId !== agent.session.id ||
			this.runtime.isGroup(agent) ||
			!actualIds.length ||
			actualIds.some((id) => !work.candidates.has(id)) ||
			!this.valid(work.permit) ||
			this.liveTurn ||
			agent.status !== 'idle'
		)
			return;
		const result = completedText(agent.session, work);
		if (!result?.text || !Number.isSafeInteger(result.turn)) return;
		const text = this.redact(result.text).trim();
		if (
			!/[\p{L}\p{N}\p{P}\p{S}]/u.test(text) ||
			text.length > 500 ||
			/^\s*(?:本轮沉默|本輪沉默|\[\s*silent\s*\])\s*[。！!.]?\s*$/iu.test(text)
		)
			return;
		const { transport } = work.permit;
		if (
			!(await this.privateChannel(transport)) ||
			!this.valid(work.permit) ||
			this.liveTurn ||
			agent.status !== 'idle' ||
			!this.claim(result.turn)
		)
			return;
		try {
			await transport.send(
				this.mapping.channelId,
				text,
				globalThis.AbortSignal.timeout(REST_TIMEOUT),
			);
		} catch {
			this.runtime.ctx.logger.warn('心跳私讯送达未确认，已保留占用。');
		}
	}
}
