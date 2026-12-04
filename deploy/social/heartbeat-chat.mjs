import { createHash } from 'node:crypto';

const DISCORD_ID = /^\d{16,22}$/;
const HOUR = 3_600_000;
const digest = (s) => createHash('sha256').update(s).digest('hex');
const at = (row) => Date.parse(row?.t ?? '');

// 心跳拿群聊当素材的时限（#1）：超过这么久的讯息不算「眼前的对话」，不拿来接（跟聊天回放的 6 小时一致）。
// 做成设定：social-runtime 的 heartbeatChatMaxAgeMinutes。
export const CHAT_MAX_AGE_MS = 6 * HOUR;

// 叫她的名字与「魚」：跟 dsh-plugin-discord 的 discord-policy.mjs（defaultNames、fishCall）一致
// （那个套件不开放子路径，所以抄一份；测试核对两边一样）。
export const CALL_NAMES = [
	'鲸鱼娘',
	'鯨魚娘',
	'大肥鱼',
	'大肥魚',
	'小鲸鱼',
	'小鯨魚',
	'小肥鱼',
	'小肥魚',
];
export const FISH_CALL =
	/^(?:@|oi|ok|hey|喂|欸|誒)?\s*[魚鱼](?![缸肉片丸竿塘苗排湯汤池類类香翅餌饵干乾生板卵鱗鳞油露])|(?:^|[\s,，、。.!！?？~～…]|[嘛吧啊呢啦喔哦欸呀耶咧捏])[魚鱼]+(?:[\s,，、。.!！?？~～…]|$)/iu;

// 直接採用既有帳本。除素材占用的雜湊外，心跳不保留第二份聊天內容。
// #1：素材只拿「她上次在这个频道说话之后、群友之间说的、没在叫她的」讯息：
// 在叫她的（@ 她、回覆她）一般聊天已经回答过；她说话之前的，她已经接过话了；太旧的不算眼前的对话。
// 私讯里拥有者的每一句都是在跟她说话（一般聊天已经回过），所以私讯不拿聊天素材。
export class HeartbeatChat {
	constructor(
		archive,
		request,
		{ maxAgeMs = CHAT_MAX_AGE_MS, now = () => Date.now() } = {},
	) {
		this.archive = archive;
		this.request = request;
		this.maxAgeMs = maxAgeMs;
		this.now = now;
	}

	sameScope(row, target, destination) {
		return Boolean(
			!row.bot &&
			DISCORD_ID.test(row.id) &&
			DISCORD_ID.test(row.author_id ?? '') &&
			row.channel_id === target.channelId &&
			row.guild_id === destination.guildId &&
			(target.ownerId
				? row.scope === 'dm' && row.author_id === target.ownerId
				: row.scope === 'group'),
		);
	}

	text(content) {
		return this.archive
			.redact(content)
			.replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>|https?:\/\/\S+/gi, ' ')
			.replace(/\s+/gu, ' ')
			.trim()
			.slice(0, 160);
	}

	// 在叫她：内文 @ 她、叫她的名字或「魚」（跟一般聊天认定「叫你」的规则一样），或用 Discord 回覆她说过的话。
	addressed(row, botId, mine) {
		const content = String(row.content ?? '').trim();
		const lower = content.toLocaleLowerCase();
		return Boolean(
			(botId &&
				(content.includes(`<@${botId}>`) ||
					content.includes(`<@!${botId}>`))) ||
			CALL_NAMES.some((name) => lower.includes(name)) ||
			FISH_CALL.test(content) ||
			(row.reply_to && mine.has(row.reply_to)),
		);
	}

	async check(row, target, destination, signal, botId) {
		const id = row.sourceId ?? row.id;
		const path = '/channels/' + target.channelId + '/messages/' + id;
		const deleted = () =>
			this.archive.deletedMessageIds([
				{
					id,
					channelId: target.channelId,
					guildId: destination.guildId,
				},
			]).size > 0;
		if (!DISCORD_ID.test(id) || deleted()) return null;
		let message;
		try {
			message = await this.request(path, signal);
		} catch {
			return null;
		}
		if (
			deleted() ||
			message?.id !== id ||
			message.channel_id !== target.channelId ||
			(message.guild_id != null && message.guild_id !== destination.guildId) ||
			message.author?.bot ||
			message.author?.id !== (row.authorId ?? row.author_id) ||
			(target.ownerId && message.author.id !== target.ownerId) ||
			typeof message.content !== 'string' ||
			// 回覆她的（就算她那则早于时限、不在帐本这段里）：照 Discord 回的被回覆者认（Codex 第 1 轮）。
			(botId && message.referenced_message?.author?.id === botId) ||
			// 是回覆、但 Discord 没附上被回覆的那则（查不到回覆的是谁）：不拿（Codex 第 2 轮）。
			(message.message_reference?.message_id && !message.referenced_message)
		)
			return null;
		const text = this.text(message.content);
		// REST 和 Gateway 仍不同步時，不能用被編輯前的素材。
		const expected = row.hash ?? digest(this.text(row.content));
		if (
			text.length < 12 ||
			!/[\p{L}]/u.test(text) ||
			text.startsWith('/') ||
			digest(text) !== expected
		)
			return null;
		const sent = Date.parse(message.timestamp ?? '') || row.at || at(row);
		// 送出前再核对一次：这则还在时限内。
		if (!Number.isFinite(sent) || this.now() - sent > this.maxAgeMs)
			return null;
		if (row.sourceId) {
			const current = this.archive
				.load({ since: this.now() - this.maxAgeMs })
				.find(
					(entry) =>
						entry.id === id && this.sameScope(entry, target, destination),
				);
			if (
				!current ||
				typeof current.content !== 'string' ||
				digest(this.text(current.content)) !== expected
			)
				return null;
		}
		return {
			kind: 'chat',
			id: 'chat:' + id,
			sourceId: id,
			authorId: message.author.id,
			name: String(
				message.author.global_name ||
					message.author.username ||
					row.author ||
					'',
			)
				.replace(/[\r\n［］[\]：:「」]/gu, '')
				.slice(0, 40),
			at: sent,
			hash: expected,
			text,
		};
	}

	// 挑最多 limit 则（新的先）。botId 是她自己的 Discord ID（判断哪些是她说的、哪些在叫她）。
	async select(target, destination, signal, used, { botId, limit = 2 } = {}) {
		if (target.ownerId || !DISCORD_ID.test(botId ?? '')) return [];
		const now = this.now();
		const rows = this.archive.load({ since: now - this.maxAgeMs });
		const latest = new Map();
		let lastMine = -Infinity;
		const mine = new Set();
		for (const row of rows) {
			if (row.channel_id !== target.channelId || !DISCORD_ID.test(row.id ?? ''))
				continue;
			if (row.kind === 'delete') {
				latest.delete(row.id);
				continue;
			}
			if (row.bot && row.author_id === botId) {
				mine.add(row.id);
				if (row.kind !== 'edit') lastMine = Math.max(lastMine, at(row));
				continue;
			}
			// 编辑过的讯息照最新的内容，时间照原讯息。
			const first = latest.get(row.id);
			latest.set(row.id, first ? { ...row, t: first.t } : row);
		}
		// 她回覆过的讯息（她的讯息挂了回覆）也不拿。
		const answered = new Set(
			rows
				.filter((row) => row.bot && row.author_id === botId && row.reply_to)
				.map((row) => row.reply_to),
		);
		const candidates = [...latest.values()].filter(
			(row) =>
				this.sameScope(row, target, destination) &&
				typeof row.content === 'string' &&
				at(row) > lastMine &&
				now - at(row) <= this.maxAgeMs &&
				!this.addressed(row, botId, mine) &&
				!answered.has(row.id) &&
				this.text(row.content).length >= 12 &&
				!used({ id: 'chat:' + row.id }),
		);
		candidates.sort((a, b) => at(b) - at(a));
		const picked = [];
		for (const row of candidates.slice(0, limit + 2)) {
			if (signal.aborted || picked.length >= limit) break;
			const material = await this.check(
				{ ...row, at: at(row) },
				target,
				destination,
				signal,
				botId,
			);
			if (material)
				picked.push({ ...material, after: this.after(rows, target, row.id) });
		}
		return picked;
	}

	// 这则之后这个频道又有几则讯息、几个人说话（#1：给她判断要不要用 Discord 回覆掛在那则下面；
	// 程式只给事实，不替她决定）。照帐本算：删掉的不算，改过的不重复算，别的 bot 也算（大家一样看得到）。
	after(rows, target, id) {
		const later = new Map();
		for (const row of rows) {
			if (row.channel_id !== target.channelId || !DISCORD_ID.test(row.id ?? ''))
				continue;
			if (row.kind === 'delete') later.delete(row.id);
			else if (row.kind === 'message' && newer(row.id, id))
				later.set(row.id, row.author_id);
		}
		return {
			messages: later.size,
			speakers: new Set([...later.values()].filter(Boolean)).size,
		};
	}
}

function newer(id, than) {
	try {
		return BigInt(id) > BigInt(than);
	} catch {
		return false;
	}
}
