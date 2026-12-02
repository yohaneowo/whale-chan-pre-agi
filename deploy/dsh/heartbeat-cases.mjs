// #1 旧案例重放：调查里那 11 次「心跳拿群聊旧讯息当素材」，换成这一版的挑素材规则还会不会挑到。
// VM 上用 root 跑（读正式的原文帐本、心跳占用档、桥接状态；只读不写）。
// 只印数字与分类（第几个案例、过了几小时、她之后有没有说过话、新规则挑不挑），不印群友原文、名字、任何 ID。
//
//   node heartbeat-cases.mjs --chat <heartbeat-chat.mjs> --root <social-runtime 目录> --state <discord-bridge-state.json>
import console from 'node:console';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: {
		chat: { type: 'string' },
		root: { type: 'string' },
		state: { type: 'string' },
	},
});
if (!values.chat || !values.root || !values.state) {
	console.error('需要 --chat、--root、--state。');
	process.exit(2);
}
const { HeartbeatChat } = await import(pathToFileURL(values.chat).href);
const HOUR = 3_600_000;
const at = (row) => Date.parse(row.t);
const digest = (...args) =>
	createHash('sha256').update(JSON.stringify(args)).digest('hex');

const archiveDir = join(values.root, 'archive');
const rows = readdirSync(archiveDir)
	.filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
	.sort()
	.flatMap((name) =>
		readFileSync(join(archiveDir, name), 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line)),
	);
const channels = JSON.parse(readFileSync(values.state, 'utf8')).channels ?? {};

// 她自己的 Discord ID：这几个频道里最常说话的机器人。
const bots = new Map();
for (const row of rows)
	if (row.bot && channels[row.channel_id])
		bots.set(row.author_id, (bots.get(row.author_id) ?? 0) + 1);
const botId = [...bots].sort((a, b) => b[1] - a[1])[0]?.[0];

// 占用档：digest(会话, 频道, 'chat:' + 讯息 ID)。档案的修改时间约等于那次心跳。
const claimsDir = join(values.root, 'heartbeat-session-claims');
const claims = new Map(
	readdirSync(claimsDir)
		.filter((name) => /^[\da-f]{64}$/.test(name))
		.map((name) => [name, statSync(join(claimsDir, name)).mtimeMs]),
);
const cases = [];
const seen = new Set();
for (const row of rows) {
	if (row.kind !== 'message' || row.bot || seen.has(row.id)) continue;
	const session = channels[row.channel_id];
	if (!session) continue;
	const name = digest(session, row.channel_id, 'chat:' + row.id);
	if (!claims.has(name)) continue;
	seen.add(row.id);
	cases.push({ row, session, sentAt: claims.get(name) });
}
cases.sort((a, b) => a.sentAt - b.sentAt);

const report = [];
for (const [index, { row, session, sentAt }] of cases.entries()) {
	const now = sentAt;
	const before = rows.filter((entry) => at(entry) <= now);
	const archive = {
		load: ({ since }) => before.filter((entry) => at(entry) >= since),
		redact: (text) => text,
		deletedMessageIds: (refs) =>
			new Set(
				refs
					.filter((ref) =>
						before.some(
							(entry) => entry.kind === 'delete' && entry.id === ref.id,
						),
					)
					.map((ref) => ref.id),
			),
	};
	// 假 Discord：照帐本回那则讯息（改过的用最新内容，时间用原讯息）。
	const request = async (path) => {
		const id = path.split('/').at(-1);
		const versions = before.filter(
			(entry) => entry.id === id && entry.kind !== 'delete',
		);
		if (!versions.length) throw new Error('not found');
		const first = versions[0];
		const last = versions.at(-1);
		return {
			id,
			channel_id: first.channel_id,
			guild_id: first.guild_id,
			author: { id: first.author_id, bot: first.bot, username: first.author },
			content: last.content,
			timestamp: first.t,
		};
	};
	const chat = new HeartbeatChat(archive, request, { now: () => now });
	const target = { sessionId: session, channelId: row.channel_id };
	const destination = { guildId: row.guild_id, botId };
	const picked = await chat.select(
		target,
		destination,
		new globalThis.AbortController().signal,
		() => false,
		{ botId, limit: 2 },
	);
	const channelRows = before.filter(
		(entry) => entry.channel_id === row.channel_id,
	);
	const mine = new Set(
		channelRows
			.filter((entry) => entry.bot && entry.author_id === botId)
			.map((entry) => entry.id),
	);
	const content = String(row.content ?? '');
	report.push({
		case: index + 1,
		ageHours: Math.round(((now - at(row)) / HOUR) * 10) / 10,
		spokeAfter: channelRows.some(
			(entry) =>
				entry.bot &&
				entry.author_id === botId &&
				entry.kind === 'message' &&
				at(entry) > at(row),
		),
		addressed:
			content.includes(`<@${botId}>`) ||
			content.includes(`<@!${botId}>`) ||
			Boolean(row.reply_to && mine.has(row.reply_to)),
		answered: channelRows.some(
			(entry) =>
				entry.bot && entry.author_id === botId && entry.reply_to === row.id,
		),
		othersAfter: channelRows.some(
			(entry) => !entry.bot && entry.kind === 'message' && at(entry) > at(row),
		),
		newPicksSame: picked.some((material) => material.sourceId === row.id),
		newPicksOther: picked.filter((material) => material.sourceId !== row.id)
			.length,
	});
}
for (const line of report) console.log(JSON.stringify(line));
console.log(
	JSON.stringify({
		cases: report.length,
		newPicksSame: report.filter((r) => r.newPicksSame).length,
		over6h: report.filter((r) => r.ageHours > 6).length,
		spokeAfter: report.filter((r) => r.spokeAfter).length,
	}),
);
