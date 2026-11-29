// 统一的隐私关卡（小鲸鱼记忆第一阶段，第 2 轮审查后）：不管资料从哪里来（人物卡的条目与名字、召回记录、原文帐本的讯息、
// 背景整理给模型的现有人物卡、/記憶 指令、自动想起、在场的人、守门员看的前十分钟、翻纪录的工具、闸道附上的记忆、
// 聊天回放、心跳的素材、承诺、压缩摘要），送进模型或显示出来之前都经过这里的 pass(item, view)：逐条核对来源，
// 查不到就不放行。其他地方不再自己判断「能不能给」。所有出口列在 deploy/dsh/memory-rules-port.md「统一的隐私关卡」。
//
// view（看的人）：where = { guildId, channelId, dm, authorId } 是输出要去的地方；purpose 是用途：
//   recall  自动想起、长期记忆、人物卡（要守门员说要翻，plan.recall）
//   tool    翻纪录的工具 chat_search／chat_open（plan.tools）
//   scope   只看范围、不看线索与时间：/記憶 指令在群组里的输出、背景整理给模型的现有人物卡、承诺
//   live    眼前的对话：聊天回放、闸道附上的本频道记忆、守门员看的前十分钟、在场的人、心跳素材、压缩摘要
// 唯一的例外：主人本人在私讯里下 /記憶 指令（ownerCommand），看得到所有频道（含不公开的）的内容。
//
// 能不能给（place）：
//   - 同一个地方（同一个频道，或同一个私讯）→ 可以，不标来源。
//   - 私讯的讯息只回到同一个私讯；不是所有人都看得到的频道（含私人讨论串）不拿到别处。
//   - 别的公开频道（含别的服务器的，主人 2026-11-29 的决定）：私讯里可以；群聊里要有人点名那个频道或明确在问
//     以前的事（scope 用途不看这条）；一律标出来源（频道，别的服务器再加服务器名）。live 用途只认同一个地方。
//   - 「公开」由 ChannelVisibility 判断（完整的权限覆写，查不到就当不公开）。
// 来源怎么核对：
//   - 讯息：要在原文帐本里（删掉的不在）；直接向 Discord／闸道核对过的讯息（proof）帐本里可以还没有，
//     但帐本里有明确删除纪录的不行。编辑过的讯息 id「原讯息:editN」一律换回原讯息 id。
//   - 召回记录、人物卡的一条、待确认的事实：它的每一个出处都要过（在帐本里、不是她自己说的、写下之后没被改过、
//     这里看得到、在这一轮的时间范围内），有一个不行就整条不给；没有出处的不给。私讯的召回记录只回到同一位拥有者的私讯。
//     人物卡的一条、事实与提议的出处只信程式写的结构化栏位（notes.noteEntry：frontmatter 的 note_sources／note_private），
//     正文里看起来像「(src:: …)」的字只是普通文字（第 3 轮审查）；item 要带那张卡（或 facts.md）的 meta。
//   - 名字：记着在哪几则讯息看到的（name_sources），至少一则这里看得到才显示；没记出处的旧名字不显示。
//   - 站长确认过的长期事实（facts.md 的「事實」）：主人亲手确认、说好每次聊天都带，算明确公开，放行。
import { ChannelVisibility, inWindow } from './recall-rules.mjs';

export const GROUP_SCOPE = 'group';
export const PRIVATE_NOTE = '（私下）';
const ID = /^\d{5,25}$/u;
const PURPOSES = new Set(['recall', 'tool', 'scope', 'live']);
// 翻纪录的工具：压缩摘要不收它们的输出（要核对就再翻一次，翻的时候照当时的关卡）。
export const RECALL_TOOLS = new Set(['chat_search', 'chat_open']);
export const COMPACTION_REDACTED =
	'（這段是翻紀錄或已經刪掉的內容，不放進摘要；要核對就再用 chat_search 查。）';

// 编辑事件的 id 是「原讯息 id:editN」：核对删改、记出处都用原讯息 id。
export const baseId = (id) =>
	String(id ?? '')
		.trim()
		.replace(/:edit\d+$/u, '');

const unique = (ids) => [
	...new Set(
		(Array.isArray(ids) ? ids : []).map(baseId).filter((id) => ID.test(id)),
	),
];

export class PrivacyGate {
	// visibility：ChannelVisibility；ledger()：原文帐本（删掉的不在）；deleted(records)：帐本里明确删掉的讯息 id；
	// notes：NotesStore（读人物卡一条的文字与出处）。
	constructor({
		visibility,
		ownerIds = [],
		ledger = () => [],
		deleted = () => new Set(),
		notes,
	} = {}) {
		this.visibility = visibility;
		this.ownerIds = ownerIds;
		this.ledger = ledger;
		this.deletedIds = deleted;
		this.notes = notes;
	}

	// 建一个「看的人」。rows 可以共用同一轮已经读过的帐本（Map id → 讯息）。
	view(where, { purpose, plan, rows, ownerCommand = false } = {}) {
		const ledger = () => this.ledger();
		let loaded = rows;
		return {
			where: where?.channelId ? where : undefined,
			purpose,
			plan,
			// 主人本人、在私讯里、下 /記憶 指令：唯一看得到全部的情况。
			everything: Boolean(
				ownerCommand &&
				where?.dm &&
				!where.guildId &&
				this.ownerIds.includes(String(where.authorId ?? '')),
			),
			get rows() {
				if (!loaded) {
					loaded = new Map();
					try {
						for (const row of ledger() ?? []) loaded.set(String(row.id), row);
					} catch {
						/* 帐本读不到：什么来源都查不到，一律不放行。 */
					}
				}
				return loaded;
			},
			deletedCache: new Map(),
		};
	}

	// 唯一的判断：回传来源标签（同一个地方是空字串），不能给就回 null。
	pass(item, view) {
		try {
			if (!item || !view?.where || !PURPOSES.has(view.purpose)) return null;
			if (view.everything) return this.everything(item, view);
			// 站长确认过的长期事实：主人亲手确认、说好每次聊天都带（明确公开），不看线索。
			if (item.type === 'fact') return item.confirmed === true ? '' : null;
			if (view.purpose === 'recall' && view.plan?.recall !== true) return null;
			if (view.purpose === 'tool' && view.plan?.tools !== true) return null;
			switch (item.type) {
				case 'message':
					return this.message(item, view);
				case 'record':
					return this.record(item.record, view);
				case 'note':
					return this.note(item, view);
				case 'name':
					return this.sources(unique(item.sources), view, {
						any: true,
						window: false,
					});
				default:
					return null;
			}
		} catch {
			return null;
		}
	}

	// 主人在私讯的 /記憶：全部放行，但照样标出是在哪里来的。
	everything(item, view) {
		const ids =
			item.type === 'message'
				? unique([item.row?.id])
				: item.type === 'record'
					? recordSources(item.record)
					: item.type === 'note'
						? unique(this.notes?.noteEntry(item.line, item.meta).sources)
						: unique(item.sources);
		const row = ids.map((id) => view.rows.get(id)).find(Boolean);
		return row ? this.label(row, view) : '';
	}

	// 讯息本身（原文帐本的一行，或刚向 Discord 核对过的讯息）。
	message(item, view) {
		const given = item.row ?? {};
		const id = baseId(given.id);
		if (!ID.test(id)) return null;
		// 想起与翻纪录：叫她的这一则本身不算「以前的事」。
		if (
			(view.purpose === 'recall' || view.purpose === 'tool') &&
			view.plan?.self === id
		)
			return null;
		let row = view.rows.get(id);
		if (!row) {
			// 帐本里查不到：只有直接核对过的讯息可以，而且帐本里不能有它的删除纪录。
			if (!item.proof) return null;
			const channel = String(given.channel_id ?? given.channelId ?? '');
			row = {
				id,
				channel_id: channel,
				// 没说是哪个服务器：用频道真的所在的服务器（核对删除纪录要对得上）。
				guild_id:
					given.guild_id ??
					given.guildId ??
					this.visibility?.guildOf?.(channel) ??
					null,
				scope: given.scope,
				t: given.t,
			};
			if (this.isDeleted(row, view)) return null;
		}
		const place = this.place(row, view);
		if (!place) return null;
		if (item.window !== false && !this.inTime(row, view)) return null;
		// 私讯的原话就算在同一个私讯也标「私訊（私下）」（提醒她这是私下说的）。
		const direct = row.scope ? row.scope === 'dm' : !row.guild_id;
		return place === 'here' && !direct ? '' : this.label(row, view);
	}

	// 召回记录：私讯的只回到同一位拥有者的私讯；每一个出处都要过。
	record(record, view) {
		if (!record) return null;
		const scope = String(record.scope ?? GROUP_SCOPE);
		if (
			scope !== GROUP_SCOPE &&
			(!view.where.dm || scope !== 'owner-' + view.where.authorId)
		)
			return null;
		const ids = recordSources(record);
		if (!ids.length) return null;
		return this.sources(ids, view, { written: Date.parse(record.at) });
	}

	// 人物卡的一条、待确认的事实（{ line, meta }：line 是「2026-11-28 文字 (importance:: 3) (src:: 1, 2) ^n…」，
	// meta 是那张卡或 facts.md 的 frontmatter）。出处与私下标记只信 noteEntry（程式写的结构化栏位）；私下的只在私讯。
	note(item, view) {
		const line = item?.line;
		if (!this.notes || typeof line !== 'string') return null;
		const entry = this.notes.noteEntry(line, item.meta);
		if (
			(entry.private || entry.text.startsWith(PRIVATE_NOTE)) &&
			!view.where.dm
		)
			return null;
		const ids = unique(entry.sources);
		if (!ids.length) return null;
		const day = /^(\d{4}-\d{2}-\d{2}) /u.exec(line)?.[1];
		const written = day ? Date.parse(day + 'T23:59:59+08:00') : NaN;
		return this.sources(ids, view, { written });
	}

	// 出处核对：any=false 每一个都要过（内容来自全部出处）；any=true 至少一个过（名字：在这里用过就能叫）。
	sources(ids, view, { written, any = false, window = true } = {}) {
		if (!ids.length) return null;
		let label;
		for (const id of ids) {
			const row = view.rows.get(id);
			let from = null;
			if (row && !row.bot) {
				// 写下之后被改过：内容可能过时（以现在为准），不给；名字不看这条。
				const stale =
					!any && row.edited && !(Date.parse(row.edited) <= written);
				const place = stale ? null : this.place(row, view);
				if (place && (!window || this.inTime(row, view)))
					from = place === 'here' ? '' : this.label(row, view);
			}
			if (from === null) {
				if (!any) return null;
				continue;
			}
			if (label === undefined || (label === '' && from)) label = from;
			if (any && label !== undefined) return label;
		}
		return label ?? null;
	}

	// 这一则在 where 能不能用：'here'、'elsewhere' 或 null。
	place(row, view) {
		const where = view.where;
		const channel = String(row?.channel_id ?? row?.channelId ?? '');
		const guild = row?.guild_id ?? row?.guildId ?? null;
		if (!ID.test(channel)) return null;
		const direct = row.scope ? row.scope === 'dm' : !guild;
		if (direct)
			return where.dm && channel === String(where.channelId) ? 'here' : null;
		if (
			!where.dm &&
			channel === String(where.channelId) &&
			String(guild) === String(where.guildId ?? '')
		)
			return 'here';
		if (view.purpose === 'live') return null;
		// 公开：完整的权限覆写，而且那个频道真的在讯息说的那个服务器（帐本写错了也不放行）。
		if (!this.visibility?.isPublic(channel)) return null;
		if (String(this.visibility.guildOf?.(channel) ?? '') !== String(guild))
			return null;
		if (where.dm || view.purpose === 'scope') return 'elsewhere';
		return view.plan?.channels?.has(channel) || view.plan?.explicit
			? 'elsewhere'
			: null;
	}

	// 时间范围：recall／tool 用这一轮的（平常 6 个月内，提到日期就那段）；scope／live 不看时间。
	inTime(row, view) {
		if (view.purpose !== 'recall' && view.purpose !== 'tool') return true;
		const at = Date.parse(row.t ?? row.at ?? '');
		return inWindow(at, view.plan);
	}

	isDeleted(row, view) {
		const key = row.id + ':' + row.channel_id;
		if (view.deletedCache.has(key)) return view.deletedCache.get(key);
		let gone = false;
		try {
			// 删除纪录要对得上服务器：不知道是哪个服务器的，每个知道的服务器都对一次（宁可当成删掉）。
			const guilds = row.guild_id
				? [row.guild_id]
				: [null, ...(this.visibility?.known ?? [])];
			for (const guildId of guilds)
				if (
					this.deletedIds([
						{ id: row.id, channelId: row.channel_id, guildId },
					]).has(row.id)
				) {
					gone = true;
					break;
				}
		} catch {
			// 删除纪录读不到：查不到就不放行。
			gone = true;
		}
		view.deletedCache.set(key, gone);
		return gone;
	}

	// 来源标签：私讯的标私下；别的频道写 #频道名；别的服务器再加服务器名。
	label(row, view) {
		const channel = String(row?.channel_id ?? row?.channelId ?? '');
		const guild = row?.guild_id ?? row?.guildId ?? null;
		if (row?.scope === 'dm' || !guild) return '私訊（私下）';
		const name = this.visibility?.name(channel);
		const tag = name ? '#' + name : '別的頻道';
		if (String(guild) === String(view.where?.guildId ?? '')) return tag;
		const server = this.visibility?.guildName?.(guild);
		// 私讯里没有「这个服务器」：知道名字就标出是哪个服务器。
		if (view.where?.dm) return server ? `${tag}（${server} 伺服器）` : tag;
		return `${tag}（${server ? server + ' 伺服器' : '別的伺服器'}）`;
	}

	// 压缩摘要的输入：Discord 来的讯息现在核对不过（被删、看不到）就换成一句说明；翻纪录工具的输出不放进摘要。
	// 只改内容、不动讯息的结构（工具呼叫与结果仍然成对）。
	compaction(messages) {
		if (!Array.isArray(messages)) return messages;
		const recallCalls = new Set();
		for (const message of messages)
			for (const block of Array.isArray(message?.content)
				? message.content
				: [])
				if (
					block?.type === 'tool-call' &&
					RECALL_TOOLS.has(String(block.toolName ?? block.name ?? ''))
				)
					recallCalls.add(
						String(block.toolCallId ?? block.id ?? block.callId ?? ''),
					);
		const blank = (message) => ({
			...message,
			content: Array.isArray(message.content)
				? message.content.map((block) =>
						block?.type === 'text'
							? { ...block, text: COMPACTION_REDACTED }
							: block,
					)
				: COMPACTION_REDACTED,
		});
		// 帐本整段只读一次。
		const base = this.view(undefined);
		return messages.map((message) => {
			if (!message || typeof message !== 'object') return message;
			if (
				message.role === 'tool' &&
				(RECALL_TOOLS.has(String(message.toolName ?? '')) ||
					recallCalls.has(String(message.toolCallId ?? message.callId ?? '')))
			)
				return blank(message);
			const source = message.source;
			if (source?.kind === 'runtime-context') return blank(message);
			if (source?.kind === 'user' && source.discordMessageId) {
				const id = baseId(source.discordMessageId);
				const channelId = String(source.discordChannelId ?? '');
				const row = base.rows.get(id);
				// 摘要是这一段对话自己的：看的地方就是那则讯息所在的地方（只核对它还在不在、是不是同一个频道）。
				const guildId =
					row?.guild_id ?? this.visibility?.guildOf?.(channelId) ?? null;
				const where = {
					channelId,
					guildId,
					dm: !guildId || row?.scope === 'dm',
					authorId: row?.author_id,
				};
				const live = this.view(where, { purpose: 'live', rows: base.rows });
				const ok =
					this.pass(
						{
							type: 'message',
							row: row ?? {
								id,
								channel_id: channelId,
								guild_id: where.guildId,
							},
							proof: 'discord',
						},
						live,
					) !== null;
				return ok ? message : blank(message);
			}
			return message;
		});
	}
}

// 召回记录的出处：sources（全部出处）；旧记录只有 messageId。
export function recordSources(record) {
	const list =
		Array.isArray(record?.sources) && record.sources.length
			? record.sources
			: [record?.messageId];
	return unique(list);
}

// discord_list_channels 的出口（#86 第 8 条）：以前在群聊也列出服务器所有频道的名字与主题（含不公开的）。
// 群聊只列这里的人都看得到的：公开频道与现在这个频道；full（主人私讯、本机私人会话）列全部。
// 第 1 轮审查：
//   - 公不公开照「当次 REST」拿到的服务器（guild：@everyone 的权限）与每个频道的权限覆写逐个算（统一的规则
//     ChannelVisibility.everyone），不用可见性快取放行：频道刚改成不公开、同时改了主题，REST 回的已经是新主题，
//     闸道事件还没到时快取还说公开。这次没问到服务器（或问到的不是这个服务器）：只列现在这个频道。
//   - 分类自己验证：分类本身对大家公开才列名字；不公开的分类不会因为底下有公开的子频道就露出来。
export function listableChannels(
	rows,
	{ guild, guildId, current, full = false } = {},
) {
	const list = Array.isArray(rows) ? rows : [];
	if (full) return list;
	const fresh =
		guild && (!guildId || String(guild.id) === String(guildId))
			? guild
			: undefined;
	const here = String(current ?? '');
	const shown = list.filter(
		(row) =>
			(row?.type !== 4 && here !== '' && String(row?.id) === here) ||
			(fresh !== undefined && ChannelVisibility.everyone(fresh, row)),
	);
	// 第 2 轮审查：上层分类没列出来（不公开）的，parent_id 也遮掉（不然不公开分类的 id 还是露出来）。
	const ids = new Set(shown.map((row) => String(row?.id)));
	return shown.map((row) =>
		row?.parent_id !== undefined &&
		row.parent_id !== null &&
		!ids.has(String(row.parent_id))
			? { ...row, parent_id: null }
			: row,
	);
}

// 当次 REST 算出来的公开与否跟可见性快取对不上（权限刚改、闸道事件还没到）：回传 true，叫的人作废那个服务器的快取。
// 第 2 轮审查：分类也比（快取里分类也记着公开与否；只有分类对不上也要作废）。
export function staleVisibility(rows, { guild, isPublic = () => false } = {}) {
	if (!guild || !Array.isArray(rows)) return false;
	return rows.some(
		(row) =>
			row?.id !== undefined &&
			(isPublic(String(row.id)) === true) !==
				ChannelVisibility.everyone(guild, row),
	);
}
