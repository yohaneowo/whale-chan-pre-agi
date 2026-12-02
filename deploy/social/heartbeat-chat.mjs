import { createHash } from 'node:crypto';

const DISCORD_ID = /^\d{16,22}$/;
const DAY = 86_400_000;
const digest = (s) => createHash('sha256').update(s).digest('hex');

// 直接採用既有帳本。除素材占用的雜湊外，心跳不保留第二份聊天內容。
export class HeartbeatChat {
	constructor(archive, request) {
		this.archive = archive;
		this.request = request;
	}

	sameScope(row, target, destination) {
		return Boolean(!row.bot && DISCORD_ID.test(row.id) && DISCORD_ID.test(row.author_id ?? '') &&
			row.channel_id === target.channelId && row.guild_id === destination.guildId &&
			(target.ownerId ? row.scope === 'dm' && row.author_id === target.ownerId : row.scope === 'group'));
	}

	text(content) {
		return this.archive.redact(content).replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>|https?:\/\/\S+/gi, ' ')
			.replace(/\s+/gu, ' ').trim().slice(0, 160);
	}

	async check(row, target, destination, signal) {
		const id = row.sourceId ?? row.id;
		const path = '/channels/' + target.channelId + '/messages/' + id;
		const deleted = () => this.archive.deletedMessageIds([{
			id, channelId: target.channelId, guildId: destination.guildId,
		}]).size > 0;
		if (!DISCORD_ID.test(id) || deleted()) return null;
		let message;
		try { message = await this.request(path, signal); } catch { return null; }
		if (deleted() || message?.id !== id || message.channel_id !== target.channelId ||
			(message.guild_id != null && message.guild_id !== destination.guildId) || message.author?.bot ||
			message.author?.id !== (row.authorId ?? row.author_id) ||
			(target.ownerId && message.author.id !== target.ownerId) ||
			typeof message.content !== 'string') return null;
		const text = this.text(message.content);
		// REST 和 Gateway 仍不同步時，不能用被編輯前的素材。
		const expected = row.hash ?? digest(this.text(row.content));
		if (text.length < 12 || !/[\p{L}]/u.test(text) || text.startsWith('/') || digest(text) !== expected) return null;
		if (row.sourceId) {
			const current = this.archive.load({ since: Date.now() - 3 * DAY })
				.find((entry) => entry.id === id && this.sameScope(entry, target, destination));
			if (!current || typeof current.content !== 'string' || digest(this.text(current.content)) !== expected) return null;
		}
		return { kind: 'chat', id: 'chat:' + id, sourceId: id, authorId: message.author.id, hash: expected, text };
	}

	async select(target, destination, signal, used) {
		const rows = this.archive.load({ since: Date.now() - 3 * DAY });
		// 會話身分來自橋接，內容只作素材，無權決定下一跳的目的地。
		const candidates = rows.filter((row) => this.sameScope(row, target, destination) &&
			typeof row.content === 'string' && this.text(row.content).length >= 12 && !used({ id: 'chat:' + row.id }));
		for (const row of candidates.reverse().slice(0, 3)) {
			if (signal.aborted) return null;
			const material = await this.check(row, target, destination, signal);
			if (material) return material;
		}
		return null;
	}
}
