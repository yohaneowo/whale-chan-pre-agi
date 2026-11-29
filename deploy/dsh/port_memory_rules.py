"""把「翻旧事的规则」（小鲸鱼记忆第一阶段）移植到 VM 现行 release 的副本（不整档覆盖）。

现行 release 是 …-studio-1128c（已经套过 port_typing_fix.py）。这里只替换翻旧事、背景整理与 fish-memory 设定
需要的接点，其余原样保留；任何接点对不上就整个停下，不写任何档案；写到一半失败会把已写的还原（不留半套）。

    python deploy/dsh/port_memory_rules.py <release 副本根目录> [--repo <仓库根目录>] [--rev HEAD] [--worktree]

release 副本根目录底下要有 dsh-plugin-discord/lib/、dsh-social-runtime/ 与 dsh-fish-memory/（VM 上是
web/node_modules/ 底下那几个套件）。步骤与验收见 memory-rules-port.md。
"""

import argparse
import pathlib
import subprocess
import sys

import social_patch as sp
from port_typing_fix import git, write_all

once = sp.once

# ---- dsh-social-runtime/index.mjs ----
CRYPTO = ("import { createHash } from 'node:crypto';\n", "import { createHash, randomUUID } from 'node:crypto';\n")
IMPORTS = ("import { MemoryStore } from './memory.mjs';\n",
           "import { MemoryStore } from './memory.mjs';\n"
           "import { ChannelVisibility, FOUND_NOTE, MEMORY_MANNERS, NOT_FOUND_NOTE, createRecallGate, noContent, recallPlan } from './recall-rules.mjs';\n"
           "import { PrivacyGate, baseId } from './privacy-gate.mjs';\n"
           "import { NoteBatches, failureKind, linesBasis } from './notes-batches.mjs';\n"
           "import { drawGateFacts } from './studio.mjs';\n")

CTOR = ("\t\tthis.notes = new NotesStore(join(this.root, 'notes'));\n\t\tthis.notesQueue = Promise.resolve();\n",
        "\t\tthis.notes = new NotesStore(join(this.root, 'notes'));\n\t\tthis.notesQueue = Promise.resolve();\n"
        "\t\t// 背景整理的批次帐：失败的批次留在这里（哪一步、什么原因），之后有限次重试，不重复写入。\n"
        "\t\tthis.noteBatches = new NoteBatches(join(this.root, 'notes', 'batches'));\n"
        "\t\t// 排队中或在跑的批次（同一批只排一次）。\n"
        "\t\tthis.noteTasks = new Map();\n"
        "\t\t// 冷启动：上一个程序留下、还没做完的批次，等宿主都好了再接着做（之后失败的批次到期会自己醒来）。\n"
        "\t\tthis.scheduleNotes(config.notesColdStartMs ?? 60000);\n"
        "\t\t// 频道是不是所有人都看得到：决定别的频道的事能不能拿出来讲。直接问 Discord（不用 10 分钟的资料快取），\n"
        "\t\t// 自己的快取最多 10 分钟、权限变动时作废；还不知道或问不到的当成不公开。\n"
        "\t\tthis.visibility = new ChannelVisibility((path) =>\n"
        "\t\t\tthis.discordRest ? this.discordRest.request('GET', path) : Promise.reject(new Error('no-rest')),\n"
        "\t\t);\n"
        "\t\t// 统一的隐私关卡（privacy-gate.mjs）：所有资料送进模型或显示出来之前都经过 this.privacy.pass，逐条核对来源。\n"
        "\t\tthis.privacy = new PrivacyGate({\n"
        "\t\t\tvisibility: this.visibility,\n"
        "\t\t\townerIds: this.ownerIds,\n"
        "\t\t\tledger: () => this.archive?.load() ?? [],\n"
        "\t\t\t// 删除纪录读不到（没有帐本）：当成删掉了（查不到就不放行）。\n"
        "\t\t\tdeleted: (records) =>\n"
        "\t\t\t\tthis.archive ? this.archive.deletedMessageIds(records) : new Set(records.map((row) => row.id)),\n"
        "\t\t\tnotes: this.notes,\n"
        "\t\t});\n"
        "\t\tthis.recallPlans = new Map();\n"
        "\t\t// 回忆守门员：这则要不要想起更早的事（同一则只问一次）。\n"
        "\t\tthis.recallGate = createRecallGate(this.ctx);\n"
        "\t\tthis.recallVerdicts = new Map();\n")

# 收到讯息时先把这个服务器的频道可见性载入（之后的同步判断只用快取）。
ADMIT_WARM = ("\t\tif (message.guild_id) this.lastGuildId = message.guild_id;\n",
              "\t\tif (message.guild_id) this.lastGuildId = message.guild_id;\n"
              "\t\tthis.visibility.track(message.guild_id);\n"
              "\t\tconst warming = this.visibility.warm(message.guild_id ?? this.lastGuildId);\n"
              "\t\tif (message.guild_id) void warming.then(() => this.visibility.warmChannel(message.channel_id));\n")

OLD_RELATED = r'''	// 每轮自动想起：用这句话从原文帐本捞几则相关的旧讯息（原话），同频道最近 3 小时的不捞。
	// 群聊只捞群聊的；私讯两边都捞。失败就不带，不影响聊天。
	relatedLines(agent, source) {
		if (!this.archive || !source?.text) return [];
		try {
			return this.archive.related(source.text, {
				scopes: this.isGroup(agent) ? ['group'] : ['group', 'dm'],
				normalize: (text) =>
					String(this.simplify?.(String(text)) ?? text).toLowerCase(),
				channel: source.channelId,
				recentSince: Date.now() - 3 * 3600000,
				excludeId: source.messageId,
				limit: 4,
				// 门槛是照正式帐本（几百则群聊讯息）实测定的。
				minScore: this.config.recallMinScore ?? 9,
			});
		} catch {
			return [];
		}
	}
'''

NEW_RELATED = r'''	// 这一轮在哪里说话（服务器、频道、是不是私讯、谁）。
	whereOf(source) {
		return source?.channelId
			? {
					guildId: source.guildId ?? null,
					channelId: source.channelId,
					dm: !source.guildId,
					authorId: source.authorId,
				}
			: undefined;
	}

	// 翻旧事的规则（recall-rules.mjs）：有线索才翻（回忆守门员判断，见 awaitRecall）、先按范围过滤再搜寻、
	// 平常只翻 6 个月内（提到日期才更早）。能不能给只问统一的隐私关卡（privacy-gate.mjs 的 this.privacy.pass）。
	// 同一则讯息只算一次（快取）：自动想起、长期记忆、人物卡、翻纪录的工具、闸道附上的记忆都用这一份的 plan；
	// 快取里的东西到出口还会再过一次关卡（权限可能刚收紧、讯息可能刚被删）。
	recallFor(source, now = Date.now()) {
		const where = this.whereOf(source);
		const plan = { recall: false, explicit: false, tools: false, queries: [], channels: new Set(), since: now, until: now };
		const none = {
			plan,
			where,
			view: this.privacy.view(where, { purpose: 'recall', plan, rows: new Map() }),
			related: [],
			query: '',
			toolUses: 0,
		};
		if (!where || !source?.messageId) return none;
		const verdict = this.recallVerdicts.get(source.messageId)?.verdict;
		const cached = this.recallPlans.get(source.messageId);
		if (cached?.source === source && cached.verdict === verdict && now - cached.at < 120000)
			return cached.value;
		let value = none;
		try {
			value = this.computeRecall(source, where, now, verdict);
		} catch {
			/* 算不出来就不翻（宁可不提）。 */
		}
		this.recallPlans.set(source.messageId, { source, verdict, at: now, value });
		if (this.recallPlans.size > 256)
			this.recallPlans.delete(this.recallPlans.keys().next().value);
		return value;
	}

	computeRecall(source, where, now, verdict) {
		const normalize = (text) =>
			String(this.simplify?.(String(text)) ?? text).toLowerCase();
		const plan = recallPlan(source.text, {
			now,
			verdict,
			// 点名频道：知道的所有服务器的频道名（别的服务器的公开频道也可以提）。
			channels: where.dm ? new Map() : this.visibility.names(),
		});
		// 这一则本身不算「以前的事」（关卡看 plan.self）。
		plan.self = String(source.messageId);
		const view = this.privacy.view(where, { purpose: 'recall', plan });
		// 能不能用只问关卡（范围、出处、6 个月）。
		const usable = (row) => this.privacy.pass({ type: 'message', row }, view) !== null;
		// 守门员从前后文推出来的搜寻词（「搞定了沒」→「重灌」）一起拿去找。
		const query = [source.text, ...plan.queries].filter(Boolean).join(' ');
		const search = (text, minScore) => {
			try {
				return this.archive.related(text, {
					scopes: where.dm ? ['group', 'dm'] : ['group'],
					normalize,
					// 眼前的对话（同一个地方 6 小时内）已经在聊天回放里，不当成「想起」。
					channel: source.channelId,
					recentSince: now - 6 * 3600000,
					excludeId: source.messageId,
					limit: 4,
					minScore,
					// 先按范围过滤再搜寻：关卡不放行的根本不参加比对。
					filter: usable,
				});
			} catch {
				return [];
			}
		};
		let lines = [];
		if (plan.recall && this.archive && source.text) {
			// 整句：门槛是照正式帐本（几百则群聊讯息）实测定的。
			lines = search(source.text, this.config.recallMinScore ?? 9);
			// 守门员推出来的搜寻词是具体的东西（「包裹」「重灌」）：在范围内照关键词找原话，每个词最多两则。
			const seen = new Set(lines.map((row) => row.id));
			for (const word of plan.queries) {
				let found = [];
				try {
					found = this.archive.search({
						query: word,
						scopes: where.dm ? ['group', 'dm'] : ['group'],
						normalize,
						limit: 2,
						filter: (row) =>
							!row.bot &&
							!(row.channel_id === source.channelId && Date.parse(row.t) >= now - 6 * 3600000) &&
							usable(row),
					});
				} catch {
					found = [];
				}
				for (const row of found)
					if (!seen.has(row.id) && lines.length < 4) {
						seen.add(row.id);
						lines.push(row);
					}
			}
		}
		return { plan, where, view, query, toolUses: 0, related: lines };
	}

	// 出口用的「看的人」：每次都重读帐本（快取的东西出门前再核对一次删改）。
	exitView(recall, purpose) {
		return this.privacy.view(recall?.where, { purpose, plan: recall?.plan });
	}

	// ingress 的一则（闸道核对过的讯息；id 是 ingress 的键）→ 关卡认得的讯息样子。
	ingressRow(entry, id) {
		return {
			id: entry?.messageId ?? id,
			channel_id: entry?.channelId,
			guild_id: entry?.guildId ?? null,
			scope: entry?.guildId ? 'group' : 'dm',
			t: Number.isFinite(entry?.at) ? new Date(entry.at).toISOString() : undefined,
		};
	}

	// 眼前的对话（同一个地方、没被删）：守门员看的前十分钟、在场的人。回传 [讯息 id, ingress 那一则]。
	liveEntries(source) {
		const view = this.privacy.view(this.whereOf(source), { purpose: 'live' });
		return [...this.ingress.entries()].filter(
			([id, entry]) =>
				entry === source ||
				(entry?.channelId === source?.channelId &&
					this.privacy.pass({ type: 'message', row: this.ingressRow(entry, id), proof: 'gateway' }, view) !== null),
		);
	}

	// 翻纪录的工具用：这一轮的来源核对过（sourceForTurn）才有范围；群聊或拥有者私讯没有来源就什么都不翻。
	// 没绑定的私人会话（主人在主机上自己开的，不是从 Discord 来的、也不会显示在 Discord）照旧。
	recallScope(agent) {
		const source = this.sourceForTurn(agent);
		if (
			!source &&
			!this.isGroup(agent) &&
			!String(this.scopeFor(agent)).startsWith('owner-')
		)
			return undefined;
		return this.recallFor(source);
	}

	// 每轮自动想起的旧讯息（原话）：出口，每一则都过关卡、标好来源（from）。
	relatedLines(agent, source) {
		if (!this.archive || !source?.text) return [];
		const recall = this.recallFor(source);
		const view = this.exitView(recall, 'recall');
		return recall.related.flatMap((row) => {
			const from = this.privacy.pass({ type: 'message', row }, view);
			return from === null ? [] : [{ ...row, from }];
		});
	}

	// 长期记忆（召回记录）：出口，每一条都过关卡（私讯的只回同一个私讯；每一个出处都核对）。
	recallMemories(scope, recall, query) {
		if (!recall?.plan.recall) return [];
		const view = this.exitView(recall, 'recall');
		return this.memory.recallAcross(
			scope === GROUP_SCOPE ? [GROUP_SCOPE] : [scope, GROUP_SCOPE],
			recall.query || query,
			Date.now(),
			(record) => this.privacy.pass({ type: 'record', record }, view),
		);
	}

	// 人物卡（条目、名字、站长确认过的长期事实）：出口，一条一条过关卡。
	cardsText(people, recall, shown) {
		const view = this.exitView(recall, 'recall');
		return this.notes.context(people, {
			admit: (line, card) => this.privacy.pass({ type: 'note', line, meta: card.meta }, view),
			names: (name, card) =>
				this.privacy.pass({ type: 'name', name, sources: card.meta.name_sources?.[name] }, view) !== null,
			facts: (line) => this.privacy.pass({ type: 'fact', line, confirmed: true }, view) !== null,
			shown,
		});
	}

	// /記憶 指令的输出也是出口：群组里照范围（scope：这里或公开频道、出处都还在）；
	// 主人本人在私讯里是关卡唯一的例外（ownerCommand：看得到所有频道的内容，照样标出来源）。
	commandView(message) {
		return this.privacy.view(
			this.whereOf({
				guildId: message.guild_id ?? null,
				channelId: message.channel_id,
				authorId: message.author?.id,
			}),
			{ purpose: 'scope', ownerCommand: !message.guild_id },
		);
	}

	// discord_read_messages 读到的原文也是出口（第 3 轮审查）：一则一则过统一的隐私关卡。看的人是这一轮在哪里说话，
	// scope 用途：同一个地方可以；这里的人都看得到的频道（公开，含别的服务器的，标出来源）可以；不公开的频道、私讯不行。
	// 主人本人在私讯里看得到全部（主人的决定，跟 /記憶 一样是关卡的例外 ownerCommand）。核对不了这一轮是谁在哪里叫的：
	// 什么都不给——只有没绑定 Discord 的本机私人会话（主人在主机上自己开的，不显示在 Discord）照旧。
	// 回传 [{ message, from }]（from 是来源标签，同一个地方是空字串）。
	async discordReadable(agent, channelId, messages) {
		if (!Array.isArray(messages)) return [];
		const source = this.sourceForTurn(agent);
		if (!source) {
			const local = !this.isGroup(agent) && !String(this.scopeFor(agent)).startsWith('owner-');
			return local ? messages.map((message) => ({ message, from: '' })) : [];
		}
		const id = String(channelId ?? '');
		// 频道可见性先载入（讨论串另外问 Discord）；还不知道是哪个服务器的频道当成私讯，一律只回同一个私讯。
		try {
			await this.visibility.warmChannel(id);
		} catch {
			/* 问不到：当成不公开。 */
		}
		const guildId = this.visibility.guildOf(id) ?? null;
		const view = this.privacy.view(this.whereOf(source), { purpose: 'scope', ownerCommand: !source.guildId });
		return messages.flatMap((message) => {
			const from = this.privacy.pass(
				{
					type: 'message',
					row: {
						id: message?.id,
						channel_id: id,
						guild_id: guildId,
						scope: guildId ? 'group' : 'dm',
						t: message?.timestamp,
					},
					proof: 'discord',
				},
				view,
			);
			return from === null ? [] : [{ message, from }];
		});
	}

	// 想起的东西带进提示时附的话：找到了怎么用；明确在问却什么都没找到，就说没找到、不要编。
	recallNote(recall, found) {
		if (!recall?.plan.recall) return '';
		if (found) return FOUND_NOTE;
		return recall.plan.explicit ? NOT_FOUND_NOTE : '';
	}

	// 她要回这则之前：先把频道可见性载好（冷启动的第一则也照规则走；别的服务器的也载），再问回忆守门员。
	// 同一则只问一次；守门员没判出来就记成 { error }（不自动带旧事，工具开着让聊天模型自己决定）。
	awaitRecall(source, agent) {
		if (!source?.messageId) return Promise.resolve();
		const known = this.recallVerdicts.get(source.messageId);
		if (known) return known.task;
		const started = Date.now();
		const task = (async () => {
			const bounded = (promise, ms) =>
				Promise.race([
					Promise.resolve(promise).catch(() => {}),
					new Promise((resolve) => {
						const handle = setTimeout(resolve, ms);
						handle.unref?.();
					}),
				]);
			this.visibility.track(source.guildId ?? this.lastGuildId);
			await bounded(
				Promise.all([
					this.visibility.warmAll(),
					source.guildId ? this.visibility.warmChannel(source.channelId) : undefined,
				]),
				3000,
			);
			let verdict;
			if (noContent(source.text)) verdict = { recall: false, explicit: false, queries: [], reason: 'no-content', ms: 0 };
			else
				try {
					verdict = await this.recallGate(this.recallGateFacts(source, agent));
				} catch {
					verdict = { error: 'error' };
				}
			const entry = this.recallVerdicts.get(source.messageId);
			if (entry) entry.verdict = verdict;
			// 正式宿主上 logger.info 不会进 journal；这一行只有编号与判断，没有内文。
			process.stdout.write(
				`回忆守门员 #${source.messageId}：` +
					(verdict.error
						? `没判出来（${verdict.error}），不自动带旧事`
						: `${verdict.recall ? '要翻' : '不翻'}${verdict.explicit ? '（明确在问）' : ''}`) +
					`，${Date.now() - started} ms\n`,
			);
		})();
		this.recallVerdicts.set(source.messageId, { task, verdict: undefined });
		if (this.recallVerdicts.size > 256)
			this.recallVerdicts.delete(this.recallVerdicts.keys().next().value);
		return task;
	}

	// 守门员看的客观事实：叫她的那则（核对过的来源）、被回覆的那则、这则之前十分钟同一个地方的几句（含她自己说的）。
	// 前十分钟的几句也是出口：只给过了关卡的（同一个地方、没被删）。
	recallGateFacts(source, agent) {
		const ingress = new Map(this.liveEntries(source));
		const facts = drawGateFacts(Object.create(this, { ingress: { value: ingress } }), agent, source);
		return { speaker: facts.speaker, text: facts.text, reply: facts.reply, recent: facts.recent };
	}

	// 承诺的追问：承诺记录（她当时送出的那则）也过关卡（scope：这里或公开频道、出处还在）。
	checkedCommitments(recall, source) {
		const checked = this.commitments.checkedRecall(recall, this.archive);
		if (!checked?.items?.length) return checked;
		const view = this.privacy.view(this.whereOf(source), { purpose: 'scope' });
		const items = checked.items.filter(
			(item) =>
				this.privacy.pass(
					{
						type: 'message',
						row: { id: item.id, channel_id: item.channelId, guild_id: item.guildId ?? null, scope: item.guildId ? 'group' : 'dm' },
						proof: 'discord',
					},
					view,
				) !== null,
		);
		return items.length ? { ...checked, items } : { kind: 'missing', items: [] };
	}

	// 心跳（她主动开口）的素材：也过关卡（live：同一个地方、没被删）。
	heartbeatAllowed(material, target, destination) {
		const guildId = destination?.guildId ?? null;
		const view = this.privacy.view(
			{ guildId, channelId: target?.channelId, dm: !guildId, authorId: target?.ownerId },
			{ purpose: 'live' },
		);
		return (
			this.privacy.pass(
				{
					type: 'message',
					row: { id: material?.sourceId ?? material?.id, channel_id: target?.channelId, guild_id: guildId, scope: guildId ? 'group' : 'dm' },
					proof: 'discord',
				},
				view,
			) !== null
		);
	}

	// 闸道：Discord 通知频道、讨论串、角色、服务器有变动，或闸道重新连上（READY／RESUMED／GUILD_CREATE）时，
	// 频道可见性的快取立刻作废（闸道本来只把讯息事件交给外挂；这里多看一眼，不改外挂）。
	set gateway(gateway) {
		this.discordGateway = gateway;
		if (!gateway || typeof gateway.dispatch !== 'function' || gateway.socialVisibilityWatched) return;
		const dispatch = gateway.dispatch.bind(gateway);
		gateway.socialVisibilityWatched = true;
		gateway.dispatch = (payload) => {
			try {
				if (this.visibility.observe(payload)) this.recallPlans.clear();
			} catch {
				/* 看不懂的事件不影响闸道。 */
			}
			return dispatch(payload);
		};
	}

	get gateway() {
		return this.discordGateway;
	}

	// 失败的批次到期时自己醒来重试（不用等下一批对话进来）；冷启动时把上一个程序留下的接着做。
	scheduleNotes(delay) {
		let next;
		try {
			next = this.noteBatches.nextDue();
		} catch {
			return;
		}
		if (next === undefined) return;
		const wait = Math.max(delay ?? next - Date.now(), this.config.notesWakeMinMs ?? 1000);
		if (this.notesWake && this.notesWakeAt <= Date.now() + wait) return;
		clearTimeout(this.notesWake);
		this.notesWakeAt = Date.now() + wait;
		this.notesWake = setTimeout(() => {
			this.notesWake = undefined;
			this.retryNotes();
			this.notesQueue.then(() => this.scheduleNotes());
		}, wait);
		this.notesWake.unref?.();
	}
'''

OLD_PLACE = r'''		// 频道名只用已快取的（这段说明是同步产生的）；私讯的标成私下。
		const place = (row) => {
			if (row.scope === 'dm') return ' 私訊（私下）';
			const name = this.guildOwners.get(`/channels/${row.channel_id}`)?.value
				?.name;
			return name ? ' #' + name : '';
		};
'''
NEW_PLACE = r'''		// 来源标签在算范围时就标好了（recallFor 的 from）：别的频道的写出 #频道名，同一个地方的不标；私讯的标私下。
		const place = (row) =>
			row.from ? (row.scope === 'dm' ? ' ' + row.from : ` ${row.from}（在那裡聽到的）`) : '';
'''

OLD_CONTEXT = r'''				const scope = this.scopeFor(agent);
				let memories = [];
				try {
					// 群聊与拥有者私讯是同一个她：两边的记忆一起找；没绑定来源的会话只找自己的。
					memories = this.memory.recallAcross(
						scope === GROUP_SCOPE || scope.startsWith('owner-')
							? this.memoryScopes(scope)
							: [scope],
						query,
					);
				} catch {
					/* 记忆损坏时不猜测，原档保留供维护。 */
				}
				const related = this.relatedLines(agent, source);
				if (this.isGroup(agent))
					return this.groupContext(
						source,
						memories,
						this.recentSpeakers(source),
						related,
					);
'''
NEW_CONTEXT = r'''				const scope = this.scopeFor(agent);
				// 翻旧事的规则：没有线索就不翻（长期记忆、人物卡、旧讯息都不带）；能给的只有关卡放行的（this.privacy.pass）。
				// 群聊只找群聊的记忆（私讯的一律看不到）；拥有者私讯找自己的私讯与公开频道的。
				// 没绑定的私人会话（主人在主机上自己开的，不经过 Discord）照旧。
				const bound =
					scope === GROUP_SCOPE || scope.startsWith('owner-');
				const recall = this.recallFor(
					source &&
						scope === (source.guildId ? GROUP_SCOPE : 'owner-' + source.authorId)
						? source
						: undefined,
				);
				let memories = [];
				try {
					memories = bound
						? this.recallMemories(scope, recall, query)
						: this.memory.recallAcross([scope], query);
				} catch {
					/* 记忆损坏时不猜测，原档保留供维护。 */
				}
				const related = bound ? this.relatedLines(agent, recall.where ? source : undefined) : [];
				if (this.isGroup(agent))
					return this.groupContext(
						source,
						memories,
						recall.plan.recall ? this.recentSpeakers(source) : [],
						related,
						recall,
					);
'''

OLD_DM_MEMORIES = r'''						memories: memories.map(
							({ id, at, authorId, authorName, text, scope: from }) => ({
								id,
								at,
								authorId,
								authorName,
								where: from === GROUP_SCOPE ? '群聊' : '私讯',
								text,
							}),
						),
					}),
					this.relatedText(related),
'''
NEW_DM_MEMORIES = r'''						memories: memories.map(
							({ id, at, authorId, authorName, text, scope: kind, from }) => ({
								id,
								at,
								authorId,
								authorName,
								where: kind === GROUP_SCOPE ? '群聊' + (from ? ' ' + from : '') : '私讯',
								text,
							}),
						),
					}),
					this.relatedText(related),
					this.recallNote(recall, memories.length > 0 || related.length > 0),
'''
OLD_DM_LINE = "'这是拥有者的私人会话；记忆与群聊相通（where 标出是群聊还是私讯的事），私讯的事在群里只是知道、不会说出来。'"
NEW_DM_LINE = "'这是拥有者的私人会话；这里想得起公开频道的事（where 标出是哪个频道）；私讯的事只留在私讯，群里看不到。'"
OLD_ROLE_DM = "'当前是拥有者私人会话。你在群里经历的事这里也记得；这里聊的私事会标成「私下」，你在群里知道但不会提。对真实工具和记忆能力要如实说明。'"
NEW_ROLE_DM = "'当前是拥有者私人会话。你在公开频道经历的事这里也记得；这里聊的私事只留在这里，群里看不到也不会提。对真实工具和记忆能力要如实说明。'"

# 她的行为规则（keeper 运行规则里适合当规矩的几条）：群聊与私讯都带，画室不带。
MANNERS = ("\t\tagent.ctx.systemPrompt.section({\n\t\t\tname: 'social-role-boundary',",
           "\t\tagent.ctx.systemPrompt.section({\n"
           "\t\t\tname: 'social-memory-manners',\n"
           "\t\t\torder: 89993,\n"
           "\t\t\tinterpolate: false,\n"
           "\t\t\ttext: () => (this.studios.has(agent.id) ? '' : MEMORY_MANNERS),\n"
           "\t\t});\n"
           "\t\tagent.ctx.systemPrompt.section({\n\t\t\tname: 'social-role-boundary',")

OLD_GROUP_SIGNATURE = r'''	groupContext(source, memories, people = [], related = []) {
		const title = this.config.ownerTitle ?? '主人';
		let notes = '';
		try {
			notes = this.notes.context(people);
		} catch {
			/* 人物卡读不到就不带。 */
		}
'''
NEW_GROUP_SIGNATURE = r'''	groupContext(source, memories, people = [], related = [], recall) {
		const title = this.config.ownerTitle ?? '主人';
		let notes = '';
		let cards = 0;
		try {
			// 人物卡：一条一条过关卡（cardsText）；别的频道来的标来源。
			notes = this.cardsText(people, recall, (count) => (cards = count));
		} catch {
			/* 人物卡读不到就不带。 */
		}
'''
OLD_GROUP_MEMORIES = r'''					memories
						.map(
							({ at, authorName, text, scope }) =>
								`- ${this.memory.day(Date.parse(at)).slice(5)} ${authorName}${scope && scope !== GROUP_SCOPE ? '（私下跟你說的，群裡別提）' : ''}：${text}`,
						)
						.join('\n')
				: '',
			notes,
			'標了「私下」的是站長私訊時跟你說的事：你知道就好，在群裡不要說出來、不要暗示，有人問起就裝不知道或帶過。',
			this.relatedText(related),
'''
NEW_GROUP_MEMORIES = r'''					memories
						.map(
							({ at, authorName, text, from }) =>
								`- ${this.memory.day(Date.parse(at)).slice(5)} ${authorName}${from ? `（在 ${from} 聽到的）` : ''}：${text}`,
						)
						.join('\n')
				: '',
			notes,
			this.relatedText(related),
			this.recallNote(recall, memories.length > 0 || related.length > 0 || cards > 0),
'''

OLD_CONSOLIDATE_START = "\t// 背景整理：把一段对话交给模型挑出值得记的事，写进人物卡、日记、长期事实提议与召回记录。\n"
OLD_CONSOLIDATE_END = "\t// 服务器与频道的资料（群主、名称），快取 10 分钟。\n"
# 现行 release 的整理：思考深度 off（这条模型路线不接受，2026-11-25 起一直失败）、maxTokens 800、
# 一失败整批就丢、只留一行通用警告、整理出的人物卡新笔记都标成「事实」。整段换掉之前先确认是这一版。
OLD_CONSOLIDATE_MARKS = ("reasoningEffort: 'off',\n\t\t\t\tmaxTokens: 800,", "{ text: note, kind: 'fact', importance: 0.6 }",
                         "const task = this.notesQueue.then(run, run);")
NEW_CONSOLIDATE = r'''	// 背景整理：把一段对话交给模型挑出值得记的事，写进人物卡、日记、长期事实提议与召回记录。
	// 私讯（personal）整理出的东西标成「私下」：人物卡加前缀、召回记录存进拥有者范围，不提议长期事实。
	// 所有写入排在同一个队列。先把这批存进批次帐（notes-batches.mjs），成功才收掉；
	// 失败留下「在哪一步、什么原因」（原因只记类别），之后有限次重试；做过的步骤不再做，不重复写入。
	// 整理出的笔记都是「事件」（用到才找），不再标成常驻的「事实」。
	consolidate(lines, place = '', { private: personal = false } = {}) {
		let batch;
		try {
			batch = this.noteBatches.open(lines, place, personal, this.noteWhere(lines));
		} catch (error) {
			this.noteLog(undefined, 'save', { kind: failureKind(error), attempts: 1 });
			return Promise.reject(Object.assign(new Error('背景整理失败：save'), { stage: 'save' }));
		}
		if (!batch) return Promise.resolve({ skipped: true });
		// 同一批已经在排队或在跑：不再排第二次（以前同一批同时交两次，会问两次模型、写两笔日记）。
		return this.noteTasks.get(batch.id) ?? this.queueNoteBatch(batch.id);
	}

	// 一批排进队列（一批同时只排一次）。排到了再从批次帐读最新的一份：已经收掉的不再做，做过的步骤照最新的记录跳过。
	queueNoteBatch(id) {
		const task = this.notesQueue.then(() => {
			const batch = this.noteBatches.read(id);
			return batch ? this.runNoteBatch(batch) : { skipped: true };
		});
		this.noteTasks.set(id, task);
		this.notesQueue = task
			.catch(() => {})
			.then(() => {
				if (this.noteTasks.get(id) === task) this.noteTasks.delete(id);
			})
			.then(() => this.retryNotes());
		return task;
	}

	// 失败过、到了重试时间的批次（含上一个程序留下的），排进同一个队列重跑。
	retryNotes() {
		let due = [];
		try {
			due = this.noteBatches.due();
		} catch {
			return;
		}
		for (const { id } of due) if (!this.noteTasks.has(id)) this.queueNoteBatch(id);
	}

	// 失败只记批次编号、范围、哪一步、原因类别与第几次，不记任何内文。
	noteLog(batch, stage, failure) {
		const where = batch ? (batch.personal ? '私讯' : '群聊') : '?';
		this.ctx.logger?.warn?.(
			`背景整理失败 批次 ${batch?.id ?? '-'}（${where}）：${stage} 这一步，原因 ${failure.kind}，第 ${failure.attempts ?? 1} 次` +
				(failure.gaveUp ? '，不再重试（批次留在 notes/batches/failed）' : '，稍后重试'),
		);
	}

	// 这批讯息在哪个频道（重试前核对删除要用）。编辑事件的 id「原讯息:editN」换回原讯息 id。
	noteWhere(lines) {
		const ids = new Set(lines.map((line) => baseId(line.id)));
		try {
			const row = this.archive?.load().find((entry) => ids.has(entry.id));
			return row ? { channelId: row.channel_id, guildId: row.guild_id ?? null } : undefined;
		} catch {
			return undefined;
		}
	}

	// 要整理（第一次、每次重试）之前，与要写入之前，都再看一次原文帐本：删掉的讯息不整理，改过的用改过的字。
	// 编辑事件那一行（id「原讯息:editN」）照原讯息处理：原讯息删了它也删，原讯息改过就用现在的字。
	// 删掉的只认帐本里明确的删除纪录（这批所在的频道）；帐本里没有的讯息照原样留着（对不上帐本时，
	// 不能把整批当成删掉默默不整理）。回传 { lines, gone }（gone 是原讯息 id）。
	reviseNoteLines(batch) {
		const ids = [
			...new Set(batch.lines.map((line) => baseId(line.id)).filter((id) => /^\d{5,25}$/.test(id))),
		];
		if (!this.archive || !ids.length) return { lines: batch.lines, gone: new Set() };
		const wanted = new Set(ids);
		const current = new Map(
			this.archive
				.load()
				.filter((row) => wanted.has(row.id))
				.map((row) => [row.id, row]),
		);
		const missing = ids.filter((id) => !current.has(id));
		const gone =
			missing.length && batch.where?.channelId
				? this.archive.deletedMessageIds(
						missing.map((id) => ({
							id,
							channelId: batch.where.channelId,
							guildId: batch.where.guildId ?? null,
						})),
					)
				: new Set();
		const lines = batch.lines.flatMap((line) => {
			const id = baseId(line.id);
			if (gone.has(id)) return [];
			const row = current.get(id);
			return [row?.edited ? { ...line, text: row.content } : line];
		});
		return { lines, gone };
	}

	// 这批在哪里（群聊的频道、私讯），给「现有人物卡只带这里看得到的」用。
	batchWhere(batch, owner) {
		if (!batch.where?.channelId) return undefined;
		return {
			guildId: batch.where.guildId ?? null,
			channelId: batch.where.channelId,
			dm: !batch.where.guildId,
			authorId: owner,
		};
	}

	async consolidationText(lines, place, speakers, where) {
		// 每行加行号；模型只回行号，这里再换成真的讯息 id，出处编不出来。
		const transcript = lines
			.map(
				(line, index) =>
					`[${index + 1}] ` +
					(line.role === 'assistant'
						? `你：${line.text}`
						: `${line.name}（id:${line.speaker}）：${line.text}`),
			)
			.join('\n');
		// 现有人物卡（给模型避免重复）也是出口：条目与名字一条一条过关卡（scope：这批所在的地方看得到的）——
		// 群聊的整理拿不到私下的条目、不公开频道的条目、只在私讯或不公开频道出现过的名字。
		const view = this.privacy.view(where, { purpose: 'scope' });
		const cards = this.notes.context(
			[...speakers].map(([id, name]) => ({ id, name })),
			{
				admit: (line, card) => this.privacy.pass({ type: 'note', line, meta: card.meta }, view),
				names: (name, card) =>
					this.privacy.pass({ type: 'name', name, sources: card.meta.name_sources?.[name] }, view) !== null,
				facts: (line) => this.privacy.pass({ type: 'fact', line, confirmed: true }, view) !== null,
			},
		);
		const selection = (() => {
			try {
				return this.ctx.get('agentDefaultModel')?.currentSelection?.();
			} catch {
				return undefined;
			}
		})();
		let text = '';
		let finish;
		// 正式的模型路线（opencode-go 的 deepseek-v4.1-flash）不接受思考深度 off（2026-11-25 起整理每批都失败：
		// UNSUPPORTED_REASONING_EFFORT），也要每次带会话编号（不然 400 MissingSessionID）；跟画室的守门员一样用 low、
		// 另给一个编号。回传的 JSON 给足 2000。
		const go = selection?.provider === 'opencode-go';
		for await (const chunk of this.ctx.get('llm').stream({
			provider: selection?.provider ?? 'deepseek-account',
			model: selection?.model ?? 'deepseek-flash',
			...(go ? { sessionId: `session-${randomUUID()}` } : {}),
			reasoningEffort: go ? 'low' : 'off',
			maxTokens: 2000,
			system: CONSOLIDATE_SYSTEM,
			messages: [
				{
					role: 'user',
					content: [
						{
							type: 'text',
							text:
								(place ? `地點：${place}\n` : '') +
								(cards ? `現有記憶：\n${cards}\n\n` : '') +
								`對話：\n${transcript}`,
						},
					],
				},
			],
		})) {
			if (chunk.type === 'text-delta') text += chunk.text;
			if (chunk.type === 'finish') finish = chunk.reason;
		}
		if (finish?.kind === 'error')
			throw Object.assign(new Error('model'), { kind: 'model-error' });
		if (!text.trim())
			throw Object.assign(new Error('model'), {
				kind: finish?.kind === 'length' ? 'no-text-length' : 'no-text',
			});
		return { text, cut: finish?.kind === 'length' };
	}

	async runNoteBatch(batch) {
		let stage = 'prepare';
		try {
			const personal = batch.personal;
			// 每次都先核对删改（排队的时候也可能被改、被删）。
			let { lines, gone } = this.reviseNoteLines(batch);
			let basis = linesBasis(lines);
			const speakersOf = (rows) =>
				new Map(
					rows
						.filter((line) => line.role === 'user' && line.speaker)
						.map((line) => [String(line.speaker), line.name]),
				);
			let speakers = speakersOf(lines);
			if (!speakers.size) {
				this.noteBatches.finish(batch);
				return { skipped: true };
			}
			// 出处只认群友说的那几行（她自己说的话不是证据），编辑事件那一行算原讯息。
			const sourceIds = (numbers, rows) => [
				...new Set(
					numbers
						.map((number) => rows[number - 1])
						.filter((line) => line?.role === 'user')
						.map((line) => baseId(line.id))
						.filter((id) => /^\d{5,25}$/.test(id)),
				),
			];
			const owner = [...speakers.keys()].find((id) => this.ownerIds.includes(id));
			const where = this.batchWhere(batch, owner);
			// 上次模型整理的结果是照当时的文字做的：讯息之后被改、被删（内容指纹变了），就照现在的文字重新整理。
			let result =
				batch.step.result && (batch.step.basis ?? linesBasis(batch.lines)) === basis
					? batch.step.result
					: undefined;
			// 模型整理要几秒：整理途中被删、被改的，写入之前再核对一次；变了就照现在的文字重来（最多两次，再变就留到下次）。
			for (let round = 0; ; round++) {
				if (!result) {
					stage = 'model';
					const { text, cut } = await this.consolidationText(lines, batch.place, speakers, where);
					stage = 'parse';
					let parsed;
					try {
						parsed = parseConsolidation(text, new Set(speakers.keys()));
					} catch (error) {
						throw Object.assign(error, { kind: cut ? 'cut-json' : 'bad-json' });
					}
					const rows = lines;
					result = {
						people: parsed.people.map((person) => ({
							...person,
							notes: person.notes.map((note) => ({ ...note, src: sourceIds(note.src, rows) })),
						})),
						journal: parsed.journal.map((entry) => ({ ...entry, src: sourceIds(entry.src, rows) })),
						facts: parsed.facts.map((entry) => ({ ...entry, src: sourceIds(entry.src, rows) })),
					};
					stage = 'save';
					this.noteBatches.mark(batch, { result, basis });
				}
				stage = 'prepare';
				const again = this.reviseNoteLines(batch);
				if (linesBasis(again.lines) === basis) break;
				({ lines, gone } = again);
				basis = linesBasis(lines);
				speakers = speakersOf(lines);
				result = undefined;
				if (!speakers.size) {
					this.noteBatches.finish(batch);
					return { skipped: true };
				}
				if (round >= 1)
					throw Object.assign(new Error('changed'), { kind: 'lines-changed' });
			}
			// 出处被删掉的条目不写（有一个出处被删就不写：内容来自全部出处）。
			const alive = (entry) => !entry.src?.length || entry.src.every((id) => !gone.has(id));
			stage = 'write';
			const now = Date.now();
			const scope = personal && owner ? 'owner-' + owner : GROUP_SCOPE;
			const wanted = new Set(
				result.people.flatMap((person) => person.notes.flatMap((note) => note.src ?? [])),
			);
			const rows = new Map(
				wanted.size && this.archive
					? this.archive
							.load()
							.filter((row) => wanted.has(row.id))
							.map((row) => [row.id, row])
					: [],
			);
			const done = new Set(batch.step.people ?? []);
			let saved = 0;
			for (const person of result.people) {
				if (done.has(person.id)) continue;
				const notes = (
					personal
						? person.notes.map((note) => ({ ...note, text: '（私下）' + note.text }))
						: person.notes
				).filter(alive);
				const name = person.name || speakers.get(person.id);
				// 名字记下是在哪几则讯息看到的（这个人在这批里说的话，原讯息 id）：关卡核对那几则这里看不看得到。
				const nameSources = [
					...new Set(
						lines
							.filter((line) => line.role === 'user' && String(line.speaker) === person.id)
							.map((line) => baseId(line.id))
							.filter((id) => /^\d{5,25}$/.test(id) && !gone.has(id)),
					),
				];
				const added = this.notes.updateCard(person.id, name, notes, now, { sources: nameSources, private: personal });
				const noteOf = (text) =>
					notes.find((note) => String(note.text).replace(/\s+/g, ' ').trim() === text);
				for (const text of added)
					try {
						// 召回记录保留这条的全部出处（关卡每一个都核对）；频道用第一个出处的。
						const src = noteOf(text)?.src ?? [];
						const row = src[0] ? rows.get(src[0]) : undefined;
						this.memory.remember(
							scope,
							{
								authorId: person.id,
								authorName: name,
								messageId: src[0] ?? 'consolidated',
								sources: src,
								...(row ? { channelId: row.channel_id, guildId: row.guild_id ?? undefined } : {}),
							},
							{ text, kind: 'event', importance: 0.6 },
							now,
						);
					} catch {
						/* 召回记录写不进去不影响人物卡。 */
					}
				saved += added.length;
				done.add(person.id);
				stage = 'save';
				this.noteBatches.mark(batch, { people: [...done] });
				stage = 'write';
			}
			const journal = result.journal.filter(alive);
			if (!batch.step.journal) {
				// 日记要能重试不重复：先记下写在哪一天、每条的编号，再写；写完、记检查点之间失败，重试看到编号已经在就不写。
				if (!batch.step.journalAt) {
					stage = 'save';
					this.noteBatches.mark(batch, { journalAt: now });
					stage = 'write';
				}
				this.notes.addJournal(journal, personal ? '私訊（私下）' : batch.place, batch.step.journalAt, {
					key: batch.id,
				});
				stage = 'save';
				this.noteBatches.mark(batch, { journal: true });
				stage = 'write';
			}
			const facts = personal ? [] : result.facts.filter(alive);
			if (!batch.step.facts) {
				for (const fact of facts)
					this.notes.addFact(fact.text, { pending: true, now, src: fact.src });
				stage = 'save';
				this.noteBatches.mark(batch, { facts: true });
			}
			stage = 'finish';
			this.noteBatches.finish(batch);
			return { people: saved, journal: journal.length, facts: facts.length };
		} catch (error) {
			let failure;
			try {
				failure = this.noteBatches.fail(batch, stage, error);
			} catch {
				failure = { kind: failureKind(error), attempts: (batch.attempts ?? 0) + 1 };
			}
			this.noteLog(batch, stage, failure);
			// 到期时自己醒来重试（不用等下一批对话进来）。
			if (!failure.gaveUp) this.scheduleNotes();
			throw Object.assign(new Error(`背景整理失败：${stage}（${failure.kind}）`), {
				stage,
				kind: failure.kind,
			});
		}
	}

'''

# 她要回话之前（prepare 会被 await）：先载好频道可见性、问回忆守门员。原本同步的检查与绑定照旧（同步丢错照旧）。
OLD_PREPARE = ("\t\trenameSync(temporary, this.scopePath);\n\t\tthis.mount(agent);\n\t\tobserveKritaScope(this, agent);\n\t}\n",
               "\t\trenameSync(temporary, this.scopePath);\n\t\tthis.mount(agent);\n\t\tobserveKritaScope(this, agent);\n"
               "\t\t// 画室不翻旧事；聊天要等回忆守门员（有期限，判不出来就不自动带旧事）。\n"
               "\t\treturn this.studios.has(agent.id) ? undefined : this.awaitRecall(source, agent);\n\t}\n")
# 同一个会话里接着进来的讯息（没经过 prepare）：也问守门员（问完之前当成没判出来）。
OLD_INBOX = ("\t\t\tif (id && this.ingress.has(id))\n\t\t\t\tthis.turns.set(agent.id, this.ingress.get(id));\n",
             "\t\t\tif (id && this.ingress.has(id)) {\n\t\t\t\tthis.turns.set(agent.id, this.ingress.get(id));\n"
             "\t\t\t\tif (!this.studios.has(agent.id)) void this.awaitRecall(this.ingress.get(id), agent);\n\t\t\t}\n")
# 在场的人（近期旁听）：同频道最近说话的人与他在这里用的名字，也是出口——只认过了关卡的讯息（live：同一个地方、没被删）。
OLD_SPEAKERS = ("""	recentSpeakers(source) {
		if (!source?.channelId) return [];
		const ids = [source.authorId];
		for (const entry of [...this.ingress.values()].reverse().slice(0, 200))
			if (
				entry.channelId === source.channelId &&
				!ids.includes(entry.authorId)
			) {
				ids.push(entry.authorId);
				if (ids.length >= 4) break;
			}
		return ids.map((id) => ({ id }));
	}
""", """	recentSpeakers(source) {
		if (!source?.channelId) return [];
		const live = this.liveEntries(source).map(([, entry]) => entry);
		const ids = [source.authorId];
		for (const entry of [...live].reverse().slice(0, 200))
			if (!ids.includes(entry.authorId)) {
				ids.push(entry.authorId);
				if (ids.length >= 4) break;
			}
		const names = new Map();
		for (const entry of live) if (entry.authorName) names.set(entry.authorId, entry.authorName);
		return ids.map((id) => ({ id, name: names.get(id) }));
	}
""")

# ---- /記憶 指令：输出也是出口，一条一条过关卡（commandView）。群组里只显示这里看得到的；
# 主人本人在私讯里看得到所有频道（含不公开的）的内容——关卡唯一的例外（主人 2026-11-29 的决定）。
OLD_CONTROL_PERSON = r"""			const card = id ? this.notes.card(id) : undefined;
			await reply(
				card?.notes.length
					? `${card.meta.names?.join('、') ?? id}（${id}）\n` +
							card.notes
								.slice(-20)
								.map((line) => '- ' + line)
								.join('\n')
					: '还没有这个人的人物卡。',
			);
			return true;
		}
"""
NEW_CONTROL_PERSON = r"""			const card = id ? this.notes.card(id) : undefined;
			const view = this.commandView(message);
			const lines = (card?.notes ?? []).flatMap((line) => {
				const from = this.privacy.pass({ type: 'note', line, meta: card.meta }, view);
				return from === null ? [] : ['- ' + line + (from ? `（${from}）` : '')];
			});
			const names = (card?.meta.names ?? []).filter(
				(name) => this.privacy.pass({ type: 'name', name, sources: card.meta.name_sources?.[name] }, view) !== null,
			);
			await reply(
				lines.length
					? `${names.join('、') || id}（${id}）\n` +
							lines.slice(-20).join('\n') +
							(lines.length < card.notes.length ? '\n（只列这里看得到的；完整的请主人私讯我查）' : '')
					: card?.notes.length
						? '这里没有看得到的条目；完整的请主人私讯我查。'
						: '还没有这个人的人物卡。',
			);
			return true;
		}
"""
OLD_CONTROL_FACTS = r"""			const { facts, pending } = this.notes.facts();
			await reply("""
NEW_CONTROL_FACTS = r"""			const { facts: confirmed, pending: proposed, meta: factsMeta } = this.notes.facts();
			// 站长确认过的事实照样列；待确认的提议是从聊天整理来的，一条一条过关卡。
			const view = this.commandView(message);
			const facts = confirmed.filter(
				(line) => this.privacy.pass({ type: 'fact', line, confirmed: true }, view) !== null,
			);
			const pending = proposed.flatMap((line) => {
				const from = this.privacy.pass({ type: 'note', line, meta: factsMeta }, view);
				return from === null ? [] : [line + (from ? `（${from}）` : '')];
			});
			await reply("""
OLD_CONTROL_LIST = r"""		const query = command.replace(/^(?:查|查询|查詢)\s*/, '');
		// 私讯里查得到两边的记忆；在群里只查群聊的，免得把私下的事列在群里。
		const scopes = message.guild_id ? [scope] : this.memoryScopes(scope);
		const records = query
			? this.memory.recallAcross(scopes, query)
			: scopes
					.flatMap((from) =>
						this.memory
							.active(from)
							.map((record) => ({ ...record, scope: from })),
					)
					.sort((a, b) => a.at.localeCompare(b.at))
					.slice(-8);
"""
NEW_CONTROL_LIST = r"""		const query = command.replace(/^(?:查|查询|查詢)\s*/, '');
		// 在群里只查群聊的，而且每一条都过关卡（出处在这里或公开频道、全部出处都还在）；主人本人在私讯里看得到全部。
		const scopes = message.guild_id ? [scope] : this.memoryScopes(scope);
		const view = this.commandView(message);
		const place = (record) => this.privacy.pass({ type: 'record', record }, view);
		const records = query
			? this.memory.recallAcross(scopes, query, Date.now(), place)
			: scopes
					.flatMap((from) =>
						this.memory
							.active(from)
							.map((record) => ({ ...record, scope: from })),
					)
					.filter((record) => place(record) !== null)
					.sort((a, b) => a.at.localeCompare(b.at))
					.slice(-8);
"""

# ---- 其他出口：承诺的追问、心跳素材、压缩摘要，也都过统一的隐私关卡 ----
COMMIT_SOURCE = ("\t\t\tcommitmentRecall: this.commitments.checkedRecall(\n\t\t\t\tsource.commitmentRecall,\n\t\t\t\tthis.archive,\n\t\t\t),\n",
                 "\t\t\tcommitmentRecall: this.checkedCommitments(source.commitmentRecall, source),\n")
COMMIT_CONTEXT = ("\t\t\t\t\t\t\t\t? this.commitments.checkedRecall(\n\t\t\t\t\t\t\t\t\t\tsource.commitmentRecall,\n\t\t\t\t\t\t\t\t\t\tthis.archive,\n\t\t\t\t\t\t\t\t\t)\n",
                  "\t\t\t\t\t\t\t\t? this.checkedCommitments(source.commitmentRecall, source)\n")
OLD_HEARTBEAT = r"""	async heartbeatMaterial(target, destination, signal, used) {
		const commitment = await this.commitments.heartbeatMaterial(target, destination, this.archive,
			(path) => this.discordRest.request('GET', path, undefined, undefined, signal), used);
		return commitment ?? await this.heartbeatChat?.select(target, destination, signal, used);
	}

	async validHeartbeatMaterial(material, target, destination, signal) {
		if (material.kind === 'chat') return Boolean(await this.heartbeatChat?.check(material, target, destination, signal));
		return this.commitments.validHeartbeatMaterial(material, target, destination, this.archive);
	}
"""
NEW_HEARTBEAT = r"""	// 心跳（她主动开口）的素材也是出口：挑出来、交付之前都过统一的隐私关卡（heartbeatAllowed）。
	async heartbeatMaterial(target, destination, signal, used) {
		const commitment = await this.commitments.heartbeatMaterial(target, destination, this.archive,
			(path) => this.discordRest.request('GET', path, undefined, undefined, signal), used);
		const material = commitment ?? await this.heartbeatChat?.select(target, destination, signal, used);
		return material && this.heartbeatAllowed(material, target, destination) ? material : null;
	}

	async validHeartbeatMaterial(material, target, destination, signal) {
		const valid = material.kind === 'chat'
			? Boolean(await this.heartbeatChat?.check(material, target, destination, signal))
			: this.commitments.validHeartbeatMaterial(material, target, destination, this.archive);
		return Boolean(valid) && this.heartbeatAllowed(material, target, destination);
	}
"""
STREAM = ("\tasync *stream(options, next) {\n\t\tif (this.heartbeatDm?.blockModel(options)) {\n",
          "\tasync *stream(options, next) {\n"
          "\t\t// 压缩摘要也是出口：要摘要的那段对话先过统一的隐私关卡（现在核对不过的 Discord 讯息、翻纪录工具的输出不放进摘要）。\n"
          "\t\tif (options?.purpose === 'compaction' && Array.isArray(options.messages))\n"
          "\t\t\toptions.messages = this.privacy.compaction(options.messages);\n"
          "\t\tif (this.heartbeatDm?.blockModel(options)) {\n")

# 认得的图（「這張圖 11/24 在 #某频道出現過（某人傳的）」）也是出口：以前出现的那一次要过统一的隐私关卡（scope：
# 这里或公开频道、那则讯息还在），不然群聊会说出不公开频道、别的地方的图与传图的人。
IMAGE_GATE = ("\t\tlabel: (channelId) => runtime.channelLabel(channelId),\n\t\ttimeZone: process.env.BOT_TIMEZONE || 'Asia/Taipei',\n\t});\n\t// 启动后",
              "\t\tlabel: (channelId) => runtime.channelLabel(channelId),\n\t\ttimeZone: process.env.BOT_TIMEZONE || 'Asia/Taipei',\n\t});\n"
              "\t// 认得的图：只认这里看得到的那一次（统一的隐私关卡；讯息不在 ingress、帐本里查不到就不认）。\n"
              "\tconst imageMatch = runtime.imageMemory.match;\n"
              "\truntime.imageMemory.match = function (hash, id, scope) {\n"
              "\t\tconst view = runtime.privacy.view(runtime.whereOf(runtime.ingress.get(String(id))), { purpose: 'scope' });\n"
              "\t\tconst entries = this.entries.filter(\n"
              "\t\t\t(seen) => runtime.privacy.pass({ type: 'message', row: { id: seen.id } }, view) !== null,\n"
              "\t\t);\n"
              "\t\treturn imageMatch.call({ ...this, entries }, hash, id, scope);\n"
              "\t};\n"
              "\t// 启动后")

# ---- dsh-social-runtime/memory.mjs：整理出的笔记都当「事件」（用到才找），只有标了 pinned 的才常驻；
# 召回先按范围过滤（place 回传来源标签，null 就不参加）。
MEMORY_SIGNATURE = ("\trecallAcross(scopes, query, now = Date.now()) {\n\t\tconst records = scopes.flatMap((scope) =>\n\t\t\tthis.active(scope).map((record) => ({ ...record, scope })),\n\t\t);\n",
                    "\trecallAcross(scopes, query, now = Date.now(), place) {\n\t\tconst records = scopes\n\t\t\t.flatMap((scope) => this.active(scope).map((record) => ({ ...record, scope })))\n"
                    "\t\t\t// 先按范围过滤再找：place 回传来源标签（同一个地方是空字串），null 就不参加。\n"
                    "\t\t\t.flatMap((record) => {\n\t\t\t\tif (!place) return [record];\n\t\t\t\tconst from = place(record);\n"
                    "\t\t\t\treturn from === null || from === undefined ? [] : [{ ...record, from }];\n\t\t\t});\n")
# 召回记录保留全部出处（sources）：关卡每一个都核对（以前只存第一个，删掉第二个出处还会被列出来）。
MEMORY_SOURCES = ("\t\t\t\t...(source.guildId ? { guildId: source.guildId } : {}),\n",
                  "\t\t\t\t...(source.guildId ? { guildId: source.guildId } : {}),\n"
                  "\t\t\t\t...(Array.isArray(source.sources) && source.sources.length\n"
                  "\t\t\t\t\t? { sources: [...new Set(source.sources.map(String))].slice(0, 6) }\n"
                  "\t\t\t\t\t: {}),\n")
MEMORY_CATEGORY = ("\t\t\tcategory: record.kind === 'fact' ? 'stable_profile' : 'event',\n",
                   "\t\t\t// 只有站长确认、可以公开的少量设定（pinned）才常驻；一般整理笔记（含旧的「事实」）都是事件，用到才找。\n"
                   "\t\t\tcategory: record.pinned === true ? 'stable_profile' : 'event',\n")

# ---- dsh-social-runtime/notes.mjs：人物卡、名字、长期事实一条一条交给呼叫端的关卡（admit／names／facts）----
OLD_NOTES_CONTEXT = r"""	context(people) {
		const parts = [];
		const { facts } = this.facts();
"""
NEW_NOTES_CONTEXT = r"""	// 每一条带不带都由呼叫端决定（统一的隐私关卡）：
	//   admit(line, card)：人物卡这一条（回传来源标签，同一个地方是空字串；null 就不带）；出处在 card.meta（noteEntry）；
	//   names(name, card)：这个名字能不能显示（name_sources 记着在哪几则讯息看到的）；
	//   facts(line)：这条长期事实能不能带。没给就照旧全带（维护工具用）。
	// 标题用看得到的最新名字，都看不到就用呼叫端给的、他在这里用的名字（people 的 name），再没有就用 id。
	context(people, { admit, shown, names, facts: fact } = {}) {
		const parts = [];
		const lines = (card) =>
			admit
				? card.notes.flatMap((line) => {
						const from = admit(line, card);
						return from === null || from === undefined
							? []
							: ['- ' + this.cite(line, card.meta) + (from ? `（在 ${from} 聽到的）` : '')];
					})
				: card.notes.map((line) => '- ' + this.cite(line, card.meta));
		const { facts: confirmed, meta: factsMeta } = this.facts();
		const facts = confirmed.filter((line) => !fact || fact(line));
"""
OLD_NOTES_FACTS_CITE = r"""					facts
						.slice(0, 30)
						.map((line) => '- ' + this.cite(line))
"""
NEW_NOTES_FACTS_CITE = r"""					facts
						.slice(0, 30)
						.map((line) => '- ' + this.cite(line, factsMeta))
"""
OLD_NOTES_CARDS = r"""		const cards = people
			.filter(({ id }) => ID.test(String(id)))
			.map(({ id }) => ({ id, ...this.card(id) }))
			.filter((card) => card.notes.length)
			.slice(0, 4)
			.map(
				(card) =>
					`【${card.meta.names?.at(-1) ?? card.id}】（曾用名：${(card.meta.names ?? []).join('、')}）\n` +
					card.notes
						.slice(-12)
						.map((line) => '- ' + this.cite(line))
						.join('\n'),
			);
"""
NEW_NOTES_CARDS = r"""		const cards = people
			.filter(({ id }) => ID.test(String(id)))
			.map(({ id, name }) => ({ id, here: name, ...this.card(id) }))
			.map((card) => ({ ...card, lines: lines(card) }))
			.filter((card) => card.lines.length)
			.slice(0, 4)
			.map((card) => {
				const seen = (card.meta.names ?? []).filter((name) => !names || names(name, card));
				// 标题带 id：两个同名的人（名字分范围以后更常见）也分得开。
				const title = seen.at(-1) ?? card.here ?? card.id;
				return (
					`【${title}】（id:${card.id}）${seen.length ? `（曾用名：${seen.join('、')}）` : ''}\n` +
					card.lines.slice(-12).join('\n')
				);
			});
		shown?.(cards.length);
"""

# 名字记下在哪几则讯息看到的（name_sources：{ 名字: [原文帐本的讯息 id] }，最多留 8 则），关卡照这几则核对；旧的名字没有出处。
OLD_NOTES_UPDATE = r"""	updateCard(id, name, notes, now) {
		const { meta, notes: existing } = this.card(id);
		const day = this.day(now);
		const names = [...new Set([...(meta.names ?? []), clean(name, 40)])].filter(
			Boolean,
		);
"""
NEW_NOTES_UPDATE = r"""	// sources：这个名字是在哪几则讯息看到的（原文帐本的讯息 id）。private：这批是私讯整理的（每一条都标私下）。
	// 每一条的出处与私下标记存在 frontmatter（note_sources：{ 编号: [讯息 id] }、note_private：[编号]），编号是这一条结尾的 ^n…；
	// 正文里看起来像出处的字只是普通文字（第 3 轮审查）。旧的条目没有这两个栏位：照程式当时写的固定结尾迁移（noteEntry）。
	updateCard(id, name, notes, now, { sources: seenIn = [], private: personal = false } = {}) {
		const { meta, notes: existing } = this.card(id);
		const day = this.day(now);
		const named = clean(name, 40);
		const names = [...new Set([...(meta.names ?? []), named])].filter(
			Boolean,
		);
		const nameSources = { ...(meta.name_sources ?? {}) };
		const fresh = (Array.isArray(seenIn) ? seenIn : []).map(String).filter((value) => ID.test(value));
		if (named && fresh.length)
			nameSources[named] = [...new Set([...(nameSources[named] ?? []), ...fresh])].slice(-8);
		const noteSources = {};
		const notePrivate = new Set();
		for (const line of existing) {
			const entry = this.noteEntry(line, meta);
			if (!entry.block) continue;
			noteSources[entry.block] = entry.sources;
			if (entry.private) notePrivate.add(entry.block);
		}
"""
OLD_NOTES_ADDED = r"""			added.push(
				`${day} ${text} (importance:: ${importance})${sources(note.src)} ^n${randomUUID().slice(0, 8)}`,
			);
"""
NEW_NOTES_ADDED = r"""			// 出处照程式拿到的讯息 id 记进 frontmatter；正文后面那段 (src:: …) 只是给人看的（Obsidian），不拿来核对。
			const ids = [...new Set((Array.isArray(note.src) ? note.src : []).map(String).filter((value) => ID.test(value)))];
			const block = 'n' + randomUUID().slice(0, 8);
			noteSources[block] = ids;
			if (personal || text.startsWith('（私下）')) notePrivate.add(block);
			added.push(
				`${day} ${text} (importance:: ${importance})${sources(ids)} ^${block}`,
			);
"""
OLD_NOTES_HEADER = r"""			`names: ${JSON.stringify(names)}`,
"""
NEW_NOTES_HEADER = r"""			`names: ${JSON.stringify(names)}`,
			...(Object.keys(nameSources).length
				? [`name_sources: ${JSON.stringify(nameSources)}`]
				: []),
			...(Object.keys(noteSources).length
				? [`note_sources: ${JSON.stringify(noteSources)}`]
				: []),
			...(notePrivate.size ? [`note_private: ${JSON.stringify([...notePrivate])}`] : []),
"""
# 出处只信程式写的结构化栏位（第 3 轮审查）：正文里看起来像「(src:: …)」的字只是普通文字。
OLD_NOTES_TEXT = r"""	// 「2026-10-28 文字 (importance:: 3) (src:: 123, 456) ^nabc」只取文字。
	noteText(line) {
		return line
			.replace(/^\d{4}-\d{2}-\d{2} /, '')
			.replace(/ \(importance:: \d\)/, '')
			.replace(/ \(src:: [\d, ]+\)/, '')
			.replace(/ \^[nj][0-9a-f]+$/, '')
			.trim();
	}

	// 这一条是从哪几则讯息整理来的（原文帐本的讯息 id）。
	noteSources(line) {
		return /\(src:: ([\d, ]+)\)/.exec(line)?.[1].split(/,\s*/) ?? [];
	}

	// 带进聊天的样子：文字加第一个出处，她可以用 chat_open 打开原话。
	cite(line) {
		const [first] = this.noteSources(line);
		return this.noteText(line) + (first ? `〔原文 ${first}〕` : '');
	}
"""
NEW_NOTES_TEXT = r"""	// 「2026-10-28 文字 (importance:: 3) (src:: 123, 456) ^nabc」只取文字：只拿掉程式写在最后面的那段
	// （正文经过 clean() 不会有 ^，结尾的编号只可能是程式写的）；正文里看起来像栏位的字照样留着，是普通文字。
	noteText(line) {
		const value = String(line ?? '').replace(/^\d{4}-\d{2}-\d{2} /, '');
		const tail = / \(importance:: \d\)(?: \(src:: [\d, ]+\))? \^n[0-9a-f]+$| ?(?: \(src:: [\d, ]+\))? \^[fj][0-9a-f]+$/;
		// 第 3 轮以前的事实与提议没有编号：最后面那段 (src:: …) 当成程式写的拿掉（只影响显示，不拿来核对）。
		return (tail.test(value) ? value.replace(tail, '') : value.replace(/ \(src:: [\d, ]+\)$/, '')).trim();
	}

	// 一条笔记（人物卡、事实、提议）的出处与私下标记，统一的隐私关卡只用这个：
	//   出处只信程式写进结构化栏位的——人物卡 frontmatter 的 note_sources／note_private、facts.md frontmatter 的
	//   note_sources（键是这一条结尾的编号 ^n…／^f…）。正文里看起来像出处的字一律当普通文字。
	//   旧资料（第 3 轮以前写的，没有结构化栏位）：人物卡的一条照程式当时写的固定结尾认
	//   「(importance:: n) (src:: …) ^n…」（正文不会有 ^，这段只可能是程式写的）；事实与提议当时没有编号，
	//   分不出最后面的 (src:: …) 是程式写的还是正文里的，一律当成没有出处（只有主人私讯的 /記憶 看得到）。
	//   私下：结构化栏位有标，或文字开头是「（私下）」（旧资料的标记），两个都认，不会弄丢。
	noteEntry(line, meta) {
		const value = String(line ?? '');
		const text = this.noteText(value);
		const block = / \^([nf][0-9a-f]+)$/.exec(value)?.[1];
		const stored = block ? meta?.note_sources?.[block] : undefined;
		const ids = Array.isArray(stored)
			? stored
			: block?.startsWith('n')
				? (/ \(importance:: \d\)(?: \(src:: ([\d, ]+)\))? \^n[0-9a-f]+$/.exec(value)?.[1] ?? '').split(/,\s*/)
				: [];
		const marked = Array.isArray(meta?.note_private) && Boolean(block) && meta.note_private.includes(block);
		return {
			text,
			block,
			sources: [...new Set(ids.map(String).filter((id) => ID.test(id)))],
			private: marked || text.startsWith('（私下）'),
		};
	}

	// 这一条是从哪几则讯息整理来的（原文帐本的讯息 id）：照 noteEntry（只信结构化栏位）。
	noteSources(line, meta) {
		return this.noteEntry(line, meta).sources;
	}

	// 带进聊天的样子：文字加第一个出处，她可以用 chat_open 打开原话。
	cite(line, meta) {
		const [first] = this.noteSources(line, meta);
		return this.noteText(line) + (first ? `〔原文 ${first}〕` : '');
	}
"""
OLD_NOTES_FACTS = r"""		return { facts: section('事實'), pending: section('待確認') };
	}

	addFact(text, { pending = false, now = Date.now(), src = [] } = {}) {
		const fact = clean(text, 200);
		if (!fact || SECRET.test(fact)) return false;
		const { facts, pending: waiting } = this.facts();
		if ([...facts, ...waiting].some((line) => line.includes(fact)))
			return false;
		const next = pending
			? {
					facts,
					pending: [
						...waiting,
						`${this.day(now)} 提議：${fact}${sources(src)}`,
					],
				}
			: { facts: [...facts, fact + sources(src)], pending: waiting };
		this.write(
			this.factsPath,
			'# 長期事實\n\n每次聊天都會帶上「事實」這一節；站長可以直接改這個檔。\n\n## 事實\n\n' +
"""
NEW_NOTES_FACTS = r"""		// frontmatter：每一条事实与提议的出处（note_sources，键是这一条结尾的编号 ^f…）。
		const meta = {};
		for (const line of /^---\n([\s\S]*?)\n---\n/.exec(content)?.[1].split('\n') ?? []) {
			const at = line.indexOf(': ');
			if (at > 0)
				try {
					meta[line.slice(0, at)] = JSON.parse(line.slice(at + 2));
				} catch {
					/* 手动改坏的栏位就略过。 */
				}
		}
		return { facts: section('事實'), pending: section('待確認'), meta };
	}

	// 每一条事实与提议结尾有编号（^f…），出处存在 facts.md 的 frontmatter（note_sources）；正文后面那段 (src:: …) 只给人看。
	addFact(text, { pending = false, now = Date.now(), src = [] } = {}) {
		const fact = clean(text, 200);
		if (!fact || SECRET.test(fact)) return false;
		const { facts, pending: waiting, meta } = this.facts();
		if ([...facts, ...waiting].some((line) => line.includes(fact)))
			return false;
		const ids = [...new Set((Array.isArray(src) ? src : []).map(String).filter((value) => ID.test(value)))];
		const block = 'f' + randomUUID().slice(0, 8);
		const noteSources = { ...(meta.note_sources ?? {}), [block]: ids };
		const line = (pending ? `${this.day(now)} 提議：` : '') + fact + sources(ids) + ' ^' + block;
		const next = pending
			? { facts, pending: [...waiting, line] }
			: { facts: [...facts, line], pending: waiting };
		this.write(
			this.factsPath,
			`---\nnote_sources: ${JSON.stringify(noteSources)}\n---\n\n` +
				'# 長期事實\n\n每次聊天都會帶上「事實」這一節；站長可以直接改這個檔。\n\n## 事實\n\n' +
"""
# 日记重试不重复：key（批次编号）＋第几条做成固定的编号，已经写进那天日记的不再写。
OLD_NOTES_JOURNAL = r"""	addJournal(entries, place, now) {
		if (!entries.length) return;
		const day = this.day(now);
		const path = join(this.root, 'journal', day + '.md');
		const content =
			this.read(path) ||
			`---\ndate: ${JSON.stringify(day)}\n---\n\n# ${day}\n\n`;
		this.write(
			path,
			content +
				entries
					.map(
						(entry) =>
							`- ${this.clock(now)}${place ? ' ' + place : ''}：${entry.text ?? entry}${sources(entry.src)} ^j${randomUUID().slice(0, 8)}`,
					)
					.join('\n') +
				'\n',
		);
	}
"""
NEW_NOTES_JOURNAL = r"""	addJournal(entries, place, now, { key } = {}) {
		if (!entries.length) return;
		const day = this.day(now);
		const path = join(this.root, 'journal', day + '.md');
		const content =
			this.read(path) ||
			`---\ndate: ${JSON.stringify(day)}\n---\n\n# ${day}\n\n`;
		const mark = (index) =>
			key
				? 'j' + createHash('sha256').update(`${key}:${index}`).digest('hex').slice(0, 12)
				: 'j' + randomUUID().slice(0, 8);
		const fresh = entries
			.map((entry, index) => ({ entry, id: mark(index) }))
			.filter(({ id }) => !content.includes(` ^${id}\n`));
		if (!fresh.length) return;
		this.write(
			path,
			content +
				fresh
					.map(
						({ entry, id }) =>
							`- ${this.clock(now)}${place ? ' ' + place : ''}：${entry.text ?? entry}${sources(entry.src)} ^${id}`,
					)
					.join('\n') +
				'\n',
		);
	}
"""
NOTES_CRYPTO = ("import { randomUUID } from 'node:crypto';\n", "import { createHash, randomUUID } from 'node:crypto';\n")

# ---- dsh-social-runtime/archive.mjs：搜寻之前先按范围过滤（filter），连「多常见」的权重也只算范围内的 ----
ARCHIVE_RELATED_OPT = ("\t\t\tminScore = 9,\n\t\t\twithScore = false,\n\t\t} = {},\n\t) {",
                       "\t\t\tminScore = 9,\n\t\t\twithScore = false,\n\t\t\tfilter,\n\t\t} = {},\n\t) {")
ARCHIVE_RELATED_ROWS = ("\t\t\t.filter((row) => scopes.includes(row.scope) && !row.bot)\n",
                        "\t\t\t.filter((row) => scopes.includes(row.scope) && !row.bot && (!filter || filter(row)))\n")
ARCHIVE_SEARCH_OPT = ("\t\tlimit = 20,\n\t\tnormalize = (text) => String(text).toLowerCase(),\n\t} = {}) {\n\t\tconst words",
                      "\t\tlimit = 20,\n\t\tnormalize = (text) => String(text).toLowerCase(),\n\t\tfilter,\n\t} = {}) {\n\t\tconst words")
ARCHIVE_SEARCH_ROWS = ("\t\t\t\tscopes.includes(row.scope) &&\n\t\t\t\t(!channel || row.channel_id === channel) &&\n",
                       "\t\t\t\tscopes.includes(row.scope) &&\n\t\t\t\t(!filter || filter(row)) &&\n\t\t\t\t(!channel || row.channel_id === channel) &&\n")
ARCHIVE_AROUND = (r'''	around(id, { before = 5, after = 5, scopes = ['group'] } = {}) {
		const all = this.load();
		const target = all.find((row) => row.id === id);
		if (!target || !scopes.includes(target.scope)) return [];
		const same = all.filter((row) => row.channel_id === target.channel_id);
''', r'''	around(id, { before = 5, after = 5, scopes = ['group'], filter } = {}) {
		const all = this.load();
		const target = all.find((row) => row.id === id);
		if (!target || !scopes.includes(target.scope) || (filter && !filter(target)))
			return [];
		const same = all.filter(
			(row) => row.channel_id === target.channel_id && (!filter || filter(row)),
		);
''')

# ---- dsh-social-runtime/chat-tools.mjs：翻纪录的工具照同一套规则 ----
TOOLS_IMPORT = ("const id = { type: 'string', pattern: '^\\\\d{5,25}$' };\n",
                "import { NO_CLUE_TOOL, TOOL_BUDGET, TOOL_SPENT } from './recall-rules.mjs';\n\nconst id = { type: 'string', pattern: '^\\\\d{5,25}$' };\n")
OLD_TOOLS_EXECUTE = r'''			try {
				return { ok: true, message: await run(args, scopes(exec.agent)) };
			} catch (error) {
'''
NEW_TOOLS_EXECUTE = r'''			// 翻旧事的规则（recall-rules.mjs）：这一轮没有线索就不翻；翻出来的每一则都要过统一的隐私关卡（tool 用途：
			// 这一轮看得到的范围、平常 6 个月内），别的地方来的标出来源。
			const recall = runtime.recallScope?.(exec.agent);
			if (recall && !recall.plan.tools) return { ok: true, message: NO_CLUE_TOOL };
			// 守门员没判出来（逾时、出错）：工具开着让她自己决定，但一轮最多翻 TOOL_BUDGET 次。
			if (recall && !recall.plan.recall && ++recall.toolUses > TOOL_BUDGET)
				return { ok: true, message: TOOL_SPENT };
			const view = recall ? runtime.exitView(recall, 'tool') : undefined;
			const labels = new Map();
			const filter = view
				? (row) => {
						const from = runtime.privacy.pass({ type: 'message', row }, view);
						if (from === null) return false;
						labels.set(row.id, from);
						return true;
					}
				: undefined;
			if (filter) filter.labels = labels;
			try {
				return { ok: true, message: await run(args, scopes(exec.agent), filter) };
			} catch (error) {
'''
OLD_TOOLS_SEARCH = r'''			async ({ query, author, channel_id, since, until, limit = 20 }, from) => {
				if (!query && !author && !channel_id && !since)
					throw new Error('至少要給關鍵詞、人、頻道或日期其中一個。');
				const rows = runtime.archive.search({
					query,
					author,
					channel: channel_id,
					since: edge(since, false),
					until: edge(until, true),
					scopes: from,
					limit,
					normalize,
				});
				return rows.length ? await render(rows) : '沒找到符合的聊天紀錄。';
			},
'''
NEW_TOOLS_SEARCH = r'''			async ({ query, author, channel_id, since, until, limit = 20 }, from, filter) => {
				if (!query && !author && !channel_id && !since)
					throw new Error('至少要給關鍵詞、人、頻道或日期其中一個。');
				let rows = runtime.archive.search({
					query,
					author,
					channel: channel_id,
					since: edge(since, false),
					until: edge(until, true),
					scopes: from,
					limit,
					normalize,
					filter,
				});
				// 她自己说过的话不是证据：一次最多跟别人的话一样多（以前一搜全是她自己的错话）。
				const others = rows.filter((row) => !row.bot).length;
				const own = new Set(rows.filter((row) => row.bot).slice(-Math.max(others, 1)));
				rows = rows
					.filter((row) => !row.bot || own.has(row))
					.map((row) => ({ ...row, from: filter?.labels?.get(row.id) }));
				return rows.length
					? await render(rows)
					: filter
						? '沒找到符合的聊天紀錄（找的是你這裡能翻的範圍）：就照實說沒找到，不要編。'
						: '沒找到符合的聊天紀錄。';
			},
'''
OLD_TOOLS_OPEN = r'''			async ({ message_id, before = 5, after = 5 }, from) => {
				const rows = runtime.archive.around(message_id, {
					before,
					after,
					scopes: from,
				});
'''
NEW_TOOLS_OPEN = r'''			async ({ message_id, before = 5, after = 5 }, from, filter) => {
				const rows = runtime.archive
					.around(message_id, {
						before,
						after,
						scopes: from,
						filter,
					})
					.map((row) => ({ ...row, from: filter?.labels?.get(row.id) }));
'''

# 翻纪录的输出：作者带 id（两个同名的人分得开）。
OLD_TOOLS_RENDER = ("${places.get(row.channel_id)} ${row.author}${row.edited ? '（改過）' : ''}：",
                    "${places.get(row.channel_id)}${row.from && row.from.includes('伺服器') ? `（${row.from}）` : ''} ${row.author}${row.author_id ? `（id:${row.author_id}）` : ''}${row.edited ? '（改過）' : ''}：")

# ---- dsh-social-runtime/discord-tools.mjs：discord_read_messages 读到的原文也过统一的隐私关卡（第 3 轮审查）----
OLD_DISCORD_READ = r"""	{
		name: 'discord_read_messages',
		description: '读某个频道最近的讯息（最多 50 则，新的在后面）。',
		parameters: object(
			{ channel_id: id, limit: { type: 'integer', minimum: 1, maximum: 50 } },
			['channel_id'],
		),
		run: async (rest, { channel_id, limit = 20 }) =>
			(
				await rest.request(
					'GET',
					`/channels/${channel_id}/messages?limit=${limit}`,
				)
			)
				.reverse()
				.map((message) => ({
					id: message.id,
					author: message.author?.global_name || message.author?.username,
					author_id: message.author?.id,
					content: String(message.content ?? '').slice(0, 500),
					time: message.timestamp,
				})),
	},
"""
NEW_DISCORD_READ = r"""	{
		name: 'discord_read_messages',
		description:
			'读某个频道最近的讯息（最多 50 则，新的在后面）。在群里只读得到这里的人都看得到的频道；不公开的频道、私讯读不到。',
		parameters: object(
			{ channel_id: id, limit: { type: 'integer', minimum: 1, maximum: 50 } },
			['channel_id'],
		),
		// 读到的原文是出口：每一则都过统一的隐私关卡（screen → runtime.discordReadable），过不了的不给。
		run: async (rest, { channel_id, limit = 20 }, { screen }) => {
			const messages = await rest.request(
				'GET',
				`/channels/${channel_id}/messages?limit=${limit}`,
			);
			const readable = await screen(channel_id, messages);
			if (Array.isArray(messages) && messages.length && !readable.length)
				throw new Error(
					'这个频道不是这里的人都看得到的（或是私讯），在这里不能读。',
				);
			return readable.reverse().map(({ message, from }) => ({
				id: message.id,
				author: message.author?.global_name || message.author?.username,
				author_id: message.author?.id,
				content: String(message.content ?? '').slice(0, 500),
				time: message.timestamp,
				...(from ? { from } : {}),
			}));
		},
	},
"""
DISCORD_SCREEN = ("\t\t\t\t\timageForOjousama: (image) =>\n\t\t\t\t\t\tgifs.imageForOjousama(image, source?.channelId),\n\t\t\t\t});\n",
                  "\t\t\t\t\timageForOjousama: (image) =>\n\t\t\t\t\t\tgifs.imageForOjousama(image, source?.channelId),\n"
                  "\t\t\t\t\t// 读到的讯息过统一的隐私关卡（runtime.discordReadable）；runtime 没有这一关就什么都不给。\n"
                  "\t\t\t\t\tscreen: async (channelId, messages) =>\n"
                  "\t\t\t\t\t\ttypeof runtime.discordReadable === 'function'\n"
                  "\t\t\t\t\t\t\t? runtime.discordReadable(exec.agent, channelId, messages)\n"
                  "\t\t\t\t\t\t\t: [],\n"
                  "\t\t\t\t});\n")

# ---- dsh-plugin-discord/lib/gateway-scopes.mjs：闸道附上的「本频道可核对的记忆」也照同一套规则 ----
OLD_SCOPES_MEMORIES = r'''		try {
			const rows=runtime.memory.active(scope).filter(row=>row.channelId===target.channelId &&
				(row.guildId??null)===target.guildId && id(row.messageId)).slice(-6);
'''
NEW_SCOPES_MEMORIES = r'''		// 闸道附上的「本頻道有原始來源可核對的記憶」也是出口：这一轮没有线索就不附；每一条都过统一的隐私关卡
		// （dsh-social-runtime/privacy-gate.mjs：全部出处都要在、这里看得到、平常 6 个月内）。
		const live=runtime.turns?.get(target.sessionId);
		const recall=typeof runtime.recallFor==='function' ? runtime.recallFor(live?.channelId===target.channelId ? live : undefined) : null;
		if (recall && !recall.plan.recall) return [];
		const view=recall ? runtime.exitView(recall,'recall') : null;
		try {
			const rows=runtime.memory.active(scope).filter(row=>row.channelId===target.channelId &&
				(row.guildId??null)===target.guildId && id(row.messageId) &&
				(!view || runtime.privacy.pass({type:'record',record:{...row,scope}},view)!==null)).slice(-6);
'''
OLD_SCOPES_ELIGIBLE_CALL = ("\t\t\tconst allowed=this.historyEligible(target,ids,runtime.archive);\n",
                            "\t\t\tconst allowed=this.historyEligible(target,ids,runtime.archive,runtime);\n")
# 聊天回放（history-view）与闸道附上的记忆用的讯息：也过统一的隐私关卡（live：同一个地方、帐本里没有删除纪录）。
OLD_SCOPES_ELIGIBLE = r'''	historyEligible(target,events,archive) {
		if (!archive || !this.bound(target.channelId,target.sessionId)) return new Set();
'''
NEW_SCOPES_ELIGIBLE = r'''	// 聊天回放与闸道附上的记忆要用的讯息：统一的隐私关卡（dsh-social-runtime/privacy-gate.mjs，live 用途：
	// 同一个地方、帐本里没有删除纪录；讯息本身另外直接向 Discord 核对）。外挂单独跑、没有 runtime 时照旧只看删除纪录。
	historyEligible(target,events,archive,runtime) {
		if (!archive || !this.bound(target.channelId,target.sessionId)) return new Set();
		const gate=runtime?.privacy;
		if (gate) {
			const guildId=target.guildId??null;
			const view=gate.view({guildId,channelId:target.channelId,dm:!guildId,authorId:target.ownerId},{purpose:'live'});
			return new Set(events.filter(event=>!this.revoked.has(event) && gate.pass({type:'message',
				row:{id:event,channel_id:target.channelId,guild_id:guildId,scope:guildId?'group':'dm'},proof:'discord'},view)!==null));
		}
'''

# ---- dsh-plugin-discord/lib/index.js：聊天回放的 eligible 把 runtime 交给 historyEligible（才能问关卡）----
PLUGIN_ELIGIBLE = ("    eligible: (target,events) => scopeAuthority.historyEligible(target,events,\n      ctx.get('socialHeartbeatSessions')?.runtime.archive),\n",
                   "    eligible: (target,events) => scopeAuthority.historyEligible(target,events,\n      ctx.get('socialHeartbeatSessions')?.runtime.archive, ctx.get('socialHeartbeatSessions')?.runtime),\n")

# ---- dsh-plugin-discord/lib/natural-participation.mjs：失败的批次现在会留着重试 ----
NP_WARN = (".catch(() => this.warn('背景整理记忆失败，这批先略过。'));",
           ".catch(() => this.warn('背景整理记忆失败，这批留着稍后重试（哪一步、原因见上一行）。'));")

# ---- dsh-fish-memory/lib/index.js：设定档不存在就用预设值，只提示一次；损坏或没有权限才报警 ----
OLD_FISH_CFG = r'''function loadCfg() {
  try {
    const raw = JSON.parse(读配置文本())
    return raw && typeof raw === 'object' ? raw : {}
  } catch (error) {
    try { diag('配置文件读不了（可能是 BOM / 写坏了）：' + String((error && error.message) || error)) } catch (error2) {}
    return {}
  }
}
'''
NEW_FISH_CFG = r'''// 设定档本来就是可选的：不存在就用预设值，这个程序只提示一次（以前每一步都写一行 ENOENT）。
// 档案损坏、没有权限这类真的读不了，才每次报警。
let 提示过没有配置 = false
function loadCfg() {
  try {
    const raw = JSON.parse(读配置文本())
    return raw && typeof raw === 'object' ? raw : {}
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      if (!提示过没有配置) {
        提示过没有配置 = true
        try { diag('没有配置文件，用默认值（这个提示只出现一次）') } catch (error2) {}
      }
      return {}
    }
    try { diag('配置文件读不了（可能是 BOM / 写坏了 / 没有权限）：' + String((error && error.code) || (error && error.name) || 'error')) } catch (error2) {}
    return {}
  }
}
'''


def port_runtime(content):
    if "recall-rules.mjs" in content:
        raise ValueError("这份 release 的 index.mjs 已经移植过翻旧事的规则。")
    for kept in ("drawRequestTool", "this.studios.has(agent.id)"):
        if kept not in content:
            raise ValueError("这份 release 的 index.mjs 还没套画室修正（port_typing_fix.py），停止。")
    start = content.index(OLD_CONSOLIDATE_START)
    end = content.index(OLD_CONSOLIDATE_END, start)
    body = content[start:end]
    if not all(mark in body for mark in OLD_CONSOLIDATE_MARKS):
        raise ValueError("现行 release 的 consolidate 和预期不同，须重新审阅。")
    content = content[:start] + NEW_CONSOLIDATE + content[end:]
    for anchor, replacement in (CRYPTO, IMPORTS, CTOR, ADMIT_WARM, (OLD_RELATED, NEW_RELATED), (OLD_PLACE, NEW_PLACE),
                                (OLD_CONTEXT, NEW_CONTEXT), (OLD_DM_MEMORIES, NEW_DM_MEMORIES), (OLD_DM_LINE, NEW_DM_LINE),
                                (OLD_ROLE_DM, NEW_ROLE_DM), MANNERS, (OLD_GROUP_SIGNATURE, NEW_GROUP_SIGNATURE),
                                (OLD_GROUP_MEMORIES, NEW_GROUP_MEMORIES), OLD_PREPARE, OLD_INBOX, OLD_SPEAKERS,
                                (OLD_CONTROL_PERSON, NEW_CONTROL_PERSON), (OLD_CONTROL_FACTS, NEW_CONTROL_FACTS),
                                (OLD_CONTROL_LIST, NEW_CONTROL_LIST), COMMIT_SOURCE, COMMIT_CONTEXT,
                                (OLD_HEARTBEAT, NEW_HEARTBEAT), STREAM, IMAGE_GATE):
        content = once(content, anchor, replacement)
    for gone in ("reasoningEffort: 'off',\n\t\t\t\tmaxTokens: 800,", "kind: 'fact', importance: 0.6", "（私下跟你說的，群裡別提）",
                 "this.commitments.checkedRecall(\n"):
        if gone in content:
            raise ValueError("旧的整理设定或私下标记还在，停止。")
    # 统一的隐私关卡：以前各自判断范围的函式不能留着（其他地方不再自己判断）。
    for gone in ("placeOf(", "recordPlace(", "noteLabel(", "namesVisible(", "scopeView(", "placeLabel("):
        if gone in content:
            raise ValueError("移植后还有各自判断范围的函式（" + gone + "），停止。")
    return content


def port_memory(content):
    if "record.pinned === true" in content:
        raise ValueError("这份 release 的 memory.mjs 已经移植过。")
    return once(once(once(content, *MEMORY_SIGNATURE), *MEMORY_CATEGORY), *MEMORY_SOURCES)


def port_notes(content):
    if "context(people, { admit" in content:
        raise ValueError("这份 release 的 notes.mjs 已经移植过。")
    for anchor, replacement in (NOTES_CRYPTO, (OLD_NOTES_CONTEXT, NEW_NOTES_CONTEXT), (OLD_NOTES_FACTS_CITE, NEW_NOTES_FACTS_CITE),
                                (OLD_NOTES_CARDS, NEW_NOTES_CARDS), (OLD_NOTES_UPDATE, NEW_NOTES_UPDATE),
                                (OLD_NOTES_ADDED, NEW_NOTES_ADDED), (OLD_NOTES_HEADER, NEW_NOTES_HEADER),
                                (OLD_NOTES_TEXT, NEW_NOTES_TEXT), (OLD_NOTES_FACTS, NEW_NOTES_FACTS),
                                (OLD_NOTES_JOURNAL, NEW_NOTES_JOURNAL)):
        content = once(content, anchor, replacement)
    return content


def port_archive(content):
    if "(!filter || filter(row))" in content:
        raise ValueError("这份 release 的 archive.mjs 已经移植过。")
    for anchor, replacement in (ARCHIVE_RELATED_OPT, ARCHIVE_RELATED_ROWS, ARCHIVE_SEARCH_OPT, ARCHIVE_SEARCH_ROWS, ARCHIVE_AROUND):
        content = once(content, anchor, replacement)
    return content


def port_tools(content):
    if "NO_CLUE_TOOL" in content:
        raise ValueError("这份 release 的 chat-tools.mjs 已经移植过。")
    for anchor, replacement in (TOOLS_IMPORT, (OLD_TOOLS_EXECUTE, NEW_TOOLS_EXECUTE), (OLD_TOOLS_SEARCH, NEW_TOOLS_SEARCH),
                                (OLD_TOOLS_OPEN, NEW_TOOLS_OPEN), OLD_TOOLS_RENDER):
        content = once(content, anchor, replacement)
    return content


def port_discord_tools(content):
    if "runtime.discordReadable" in content:
        raise ValueError("这份 release 的 discord-tools.mjs 已经移植过。")
    return once(once(content, OLD_DISCORD_READ, NEW_DISCORD_READ), *DISCORD_SCREEN)


def port_scopes(content):
    if "recall-rules.mjs" in content or "privacy-gate.mjs" in content:
        raise ValueError("这份 release 的 gateway-scopes.mjs 已经移植过翻旧事的规则。")
    content = once(content, OLD_SCOPES_MEMORIES, NEW_SCOPES_MEMORIES)
    content = once(content, *OLD_SCOPES_ELIGIBLE_CALL)
    return once(content, OLD_SCOPES_ELIGIBLE, NEW_SCOPES_ELIGIBLE)


def port_plugin(content):
    if "runtime.archive, ctx.get('socialHeartbeatSessions')?.runtime)" in content:
        raise ValueError("这份 release 的 dsh-plugin-discord/lib/index.js 已经移植过。")
    return once(content, *PLUGIN_ELIGIBLE)


def port_participation(content):
    if "这批留着稍后重试" in content:
        raise ValueError("这份 release 的 natural-participation.mjs 已经移植过。")
    return once(content, *NP_WARN)


def port_fish(content):
    if "提示过没有配置" in content:
        raise ValueError("这份 release 的 dsh-fish-memory 已经移植过。")
    return once(content, OLD_FISH_CFG, NEW_FISH_CFG)


# 移植后的档案（相对 release 副本根目录）；新增的两个来自仓库。
PATCHED = ("dsh-social-runtime/index.mjs", "dsh-social-runtime/memory.mjs", "dsh-social-runtime/notes.mjs",
           "dsh-social-runtime/archive.mjs", "dsh-social-runtime/chat-tools.mjs", "dsh-plugin-discord/lib/gateway-scopes.mjs",
           "dsh-plugin-discord/lib/natural-participation.mjs", "dsh-fish-memory/lib/index.js", "dsh-plugin-discord/lib/index.js",
           "dsh-social-runtime/discord-tools.mjs")
ADDED = ("dsh-social-runtime/recall-rules.mjs", "dsh-social-runtime/notes-batches.mjs", "dsh-social-runtime/privacy-gate.mjs")


def main(argv=None, replace=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("release", type=pathlib.Path)
    parser.add_argument("--repo", type=pathlib.Path, default=pathlib.Path(__file__).resolve().parents[2])
    parser.add_argument("--rev", default="HEAD", help="要移植的提交（预设 HEAD）")
    parser.add_argument("--worktree", action="store_true", help="用工作目录里还没提交的版本（只供本机检查）")
    args = parser.parse_args(argv)
    read = lambda name: (args.release / name).read_text(encoding="utf-8").replace("\r\n", "\n")
    source = lambda name: (args.repo / name).read_bytes() if args.worktree else git(args.repo, "show", f"{args.rev}:{name}")
    ports = (port_runtime, port_memory, port_notes, port_archive, port_tools, port_scopes, port_participation, port_fish, port_plugin,
             port_discord_tools)
    files = [(args.release / name, port(read(name)).encode("utf-8")) for name, port in zip(PATCHED, ports)]
    files += [(args.release / name, source("deploy/social/" + name.split("/")[-1])) for name in ADDED]
    write_all(files, **({"replace": replace} if replace else {}))
    print("已移植：" + "、".join(PATCHED) + "；新增 " + "、".join(ADDED))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, subprocess.CalledProcessError) as error:
        print("移植中止，没有写入任何档案：" + str(error), file=sys.stderr)
        sys.exit(1)
