// #86 剩下的小问题：repo 里的模组那几条（送答核对的查询、群聊列频道）。
// 桥接与 Krita 那几条要正式版副本，在 deploy/dsh/leftovers-repro.mjs。
import assert from 'node:assert/strict';
import test from 'node:test';

// ---- 第 3 条：送答前向 Discord 核对 ----
// 实测（2026-11-29，VM、唯读）：一次核对要 7 个 GET（频道两次、身分组两次、成员两次、讯息一次），分两段，
// 平常约 0.75 秒，偶尔单一个就要 1 秒多；成员与讯息的限流一秒只有 5 次；带着期限的请求遇到 429 不重试，直接算没过。
test('#86 第 3 条：同一次核对里同样的 GET 只问一次', async () => {
	const { coalescedRequest } = await import('./turn-guard.mjs');
	const asked = [];
	const request = coalescedRequest(async (path) => {
		asked.push(path);
		return { path };
	});
	await Promise.all([
		request('/channels/1'),
		request('/channels/1'),
		request('/guilds/2/roles'),
		request('/guilds/2/roles'),
		request('/guilds/2/members/3'),
	]);
	assert.deepEqual(asked, [
		'/channels/1',
		'/guilds/2/roles',
		'/guilds/2/members/3',
	]);
});

test('#86 第 3 条：被限流（429）而且期限内等得及：照 Discord 说的秒数等一下再问一次', async () => {
	const { coalescedRequest, retryAfterMs } = await import('./turn-guard.mjs');
	const limited = new Error(
		'discord REST GET /guilds/2/members/3 failed: 429 {"message": "You are being rate limited.", "retry_after": 0.4, "global": false}',
	);
	assert.equal(retryAfterMs(limited), 450);
	assert.equal(retryAfterMs(new Error('discord REST 404 ...')), undefined);
	let tries = 0;
	const waits = [];
	const request = coalescedRequest(
		async () => {
			tries++;
			if (tries === 1) throw limited;
			return { ok: true };
		},
		{ pause: async (ms) => waits.push(ms), budgetMs: 5000 },
	);
	assert.deepEqual(await request('/guilds/2/members/3'), { ok: true });
	assert.deepEqual(waits, [450]);
	// 等不及（要等的比剩下的期限还久）：不等，照旧算没过。
	let now = 0;
	const late = coalescedRequest(
		async () => {
			throw new Error('discord REST failed: 429 {"retry_after": 9}');
		},
		{ pause: async () => {}, budgetMs: 5000, now: () => now },
	);
	await assert.rejects(late('/x'), /429/);
	// 不是限流的错误：不重试。
	let other = 0;
	const broken = coalescedRequest(async () => {
		other++;
		throw new Error('discord REST failed: 500');
	});
	await assert.rejects(broken('/y'), /500/);
	assert.equal(other, 1);
	now = 0;
});

// ---- 第 8 条：discord_list_channels 在群聊只列这里的人看得到的频道 ----
test('#86 第 8 条：群聊列频道只列公开的与这个频道；分类只在底下有列出来的频道时才列；私讯（主人）列全部', async () => {
	const { listableChannels } = await import('./privacy-gate.mjs');
	const rows = [
		{ id: '10', name: 'Text channels', type: 4, parent_id: null },
		{ id: '11', name: 'general', type: 0, parent_id: '10', topic: '大家聊天' },
		{ id: '12', name: 'here', type: 0, parent_id: '10', topic: '魚缸' },
		{
			id: '13',
			name: 'staff-only',
			type: 0,
			parent_id: '20',
			topic: '管理員討論停權名單',
		},
		{ id: '20', name: '管理區', type: 4, parent_id: null },
	];
	const isPublic = (id) => id === '11';
	const group = listableChannels(rows, { isPublic, current: '12' });
	assert.deepEqual(
		group.map((row) => row.id),
		['10', '11', '12'],
	);
	assert.ok(
		!JSON.stringify(group).includes('staff-only') &&
			!JSON.stringify(group).includes('停權') &&
			!JSON.stringify(group).includes('管理區'),
		'不公开的频道名字、主题、只有它的分类都不能出现',
	);
	assert.equal(
		listableChannels(rows, { isPublic, current: '12', full: true }).length,
		5,
		'主人私讯列全部',
	);
	assert.deepEqual(
		listableChannels(rows, { isPublic: () => false }).map((row) => row.id),
		[],
		'可见性还不知道（都当不公开）、也不在任何频道：什么都不列',
	);
});
