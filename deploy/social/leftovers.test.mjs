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
// 第 1 轮审查：可见性要用「当次 REST」拿到的服务器（@everyone 的权限）与频道权限覆写逐个核对，不能用旧快取放行
// （频道刚改成不公开、同时改了主题：REST 回的已经是新主题，闸道事件还没到，快取还说公开）；
// 分类要自己验证：不公开的分类不能因为底下有公开的子频道就露出名字。
const VIEW = 1n << 10n;
const HISTORY = 1n << 16n;
const GUILD = '900000001';
const freshGuild = {
	id: GUILD,
	roles: [{ id: GUILD, permissions: String(VIEW | HISTORY) }],
};
const hidden = [{ id: GUILD, type: 0, allow: '0', deny: String(VIEW) }];
const shown = [
	{ id: GUILD, type: 0, allow: String(VIEW | HISTORY), deny: '0' },
];
const channelRows = () => [
	{
		id: '10',
		name: 'Text channels',
		type: 4,
		parent_id: null,
		permission_overwrites: [],
	},
	{
		id: '11',
		name: 'general',
		type: 0,
		parent_id: '10',
		topic: '大家聊天',
		permission_overwrites: [],
	},
	{
		id: '12',
		name: 'here',
		type: 0,
		parent_id: '10',
		topic: '魚缸',
		permission_overwrites: hidden,
	},
	{
		id: '13',
		name: 'staff-only',
		type: 0,
		parent_id: '20',
		topic: '管理員討論停權名單',
		permission_overwrites: hidden,
	},
	{
		id: '20',
		name: '管理區',
		type: 4,
		parent_id: null,
		permission_overwrites: hidden,
	},
	// 不公开的分类底下有一个自己开放给大家的频道：频道可以列，分类名字不行。
	{
		id: '30',
		name: '秘密分類',
		type: 4,
		parent_id: null,
		permission_overwrites: hidden,
	},
	{
		id: '31',
		name: 'open-in-secret',
		type: 0,
		parent_id: '30',
		permission_overwrites: shown,
	},
	// 刚改成不公开、主题也改了（REST 回的是新的）；闸道事件还没到，快取还说它公开。
	{
		id: '14',
		name: 'just-hidden',
		type: 0,
		parent_id: '10',
		topic: '剛改成私密的新主題',
		permission_overwrites: hidden,
	},
];

test('#86 第 8 条：群聊列频道只列公开的与这个频道（用当次 REST 的权限核对）；私讯（主人）列全部', async () => {
	const { listableChannels } = await import('./privacy-gate.mjs');
	const rows = channelRows();
	// 旧快取说全部公开：不能拿来放行。
	const group = listableChannels(rows, {
		guild: freshGuild,
		current: '12',
		isPublic: () => true,
	});
	assert.deepEqual(
		group.map((row) => row.id),
		['10', '11', '12', '31'],
	);
	const text = JSON.stringify(group);
	for (const secret of [
		'staff-only',
		'停權',
		'管理區',
		'秘密分類',
		'剛改成私密',
		'just-hidden',
	])
		assert.ok(!text.includes(secret), `不公开的「${secret}」不能出现`);
	assert.equal(
		listableChannels(rows, { guild: freshGuild, current: '12', full: true })
			.length,
		rows.length,
		'主人私讯列全部',
	);
	assert.deepEqual(
		listableChannels(rows, { current: '12', isPublic: () => true }).map(
			(row) => row.id,
		),
		['12'],
		'这次问不到服务器（没有当次的权限）：只列现在这个频道，不靠快取',
	);
	assert.deepEqual(
		listableChannels(rows, {
			guild: { ...freshGuild, id: '999999999' },
			current: '12',
		}).map((row) => row.id),
		['12'],
		'问到的是别的服务器：不算',
	);
});

test('#86 第 8 条：当次 REST 跟可见性快取对不上（权限刚改、闸道事件还没到）就作废那个服务器的快取', async () => {
	const { staleVisibility } = await import('./privacy-gate.mjs');
	const rows = channelRows();
	assert.equal(
		staleVisibility(rows, {
			guild: freshGuild,
			isPublic: (id) => ['10', '11', '14', '31'].includes(id),
		}),
		true,
		'快取说 14 公开，当次说不公开',
	);
	assert.equal(
		staleVisibility(rows, {
			guild: freshGuild,
			isPublic: (id) => ['10', '11', '31'].includes(id),
		}),
		false,
	);
});

// ---- 第 4 条（第 1 轮审查）：工具贴了附件或发问以后，她真正的结论不能被吞掉；只略过真的重复 ----
test('#86 第 4 条：工具送到频道的讯息，把 Discord 回的内容交给记帐（判断最后那段是不是重复用）', async () => {
	const { trackSocialSends } = await import('./turn-guard.mjs');
	const seen = [];
	const rest = trackSocialSends(
		{
			// 第 4 轮审查：关卡会先查频道（是不是跟大小姐的私讯），假 Discord 回一个服务器里的文字频道。
			request: async (method, path, body) =>
				method === 'GET'
					? {
							id: String(path).split('/')[2],
							type: 0,
							guild_id: '1000000000000000004',
						}
					: { id: '555', content: body?.content ?? '' },
		},
		(...args) => seen.push(args),
	);
	await rest.request('POST', '/channels/1000000000000000077/messages', {
		content: '算好了，檔案在這',
		message_reference: { message_id: '4200000000000000042' },
	});
	assert.deepEqual(seen, [
		['1000000000000000077', '4200000000000000042', '555', '算好了，檔案在這'],
	]);
});

test('#86 第 4 条：最后那段跟工具送过的一样才略过；有新内容（结论）照送', async () => {
	const { repeatsToolText } = await import('./turn-guard.mjs');
	const sent = ['算好了：總共 1,234 元，檔案在這 拿去'];
	assert.equal(
		repeatsToolText('算好了：總共 1,234 元，檔案在這 拿去', sent),
		true,
	);
	// 第 6 轮：全形标点与中文旁的空白也算数（只统一全形英数字与连续空白）。
	assert.equal(
		repeatsToolText('算好了:總共 1,234 元,檔案在這拿去', sent),
		false,
		'全形标点、中文旁的空白算数',
	);
	assert.equal(
		repeatsToolText('算好了：總共  １,２３４ 元，檔案在這   拿去', sent),
		true,
		'只差连续空白与全形数字',
	);
	// 第 2 轮审查：只是送过的一部分不算（只有全文等价才略过）。
	assert.equal(repeatsToolText('總共 1,234 元', sent), false, '是送过的一部分');
	assert.equal(repeatsToolText('', sent), true, '没有字');
	assert.equal(
		repeatsToolText('所以結論是：這個月超支了 200 元，下個月少買點零食', sent),
		false,
		'新的结论',
	);
	// 工具只是贴了附件（文字只有档名）或去问大小姐：她最后说的结论要照送。
	assert.equal(
		repeatsToolText('那隻是柴犬，不是狐狸，我剛剛看錯了', [
			'<@1565256739425751070> 這是什麼狗',
		]),
		false,
	);
	assert.equal(repeatsToolText('結果在這：答案是 42', ['']), false);
	assert.equal(
		repeatsToolText('結果在這：答案是 42', []),
		false,
		'工具没送过字',
	);
});

// ---- 第 2 轮审查 ----
test('#86 第 4 条（第 2 轮审查）：只有确定全文等价才算重复；只差一个数字或正负号的结论照送', async () => {
	const { repeatsToolText } = await import('./turn-guard.mjs');
	assert.equal(
		repeatsToolText('改到下午 5 點', ['改到下午 3 點']),
		false,
		'下午 3 點→5 點',
	);
	assert.equal(
		repeatsToolText('這個月 -100 元', ['這個月 +100 元']),
		false,
		'+100→-100',
	);
	assert.equal(
		repeatsToolText('總共 1,234 元', ['算好了：總共 1,234 元，檔案在這 拿去']),
		false,
		'只是送过的一部分，不是全文等价',
	);
	assert.equal(
		repeatsToolText('答案是 1.5', ['答案是 15']),
		false,
		'小数点不能忽略',
	);
	assert.equal(
		repeatsToolText('算好了，總共 １,２３４ 元', ['算好了，總共 1,234 元']),
		true,
		'只差空白与全形半形',
	);
	// 主人的决定（2026-11-29）：表情、千分位也算数（只有一字不差才略过）。
	assert.equal(
		repeatsToolText('算好了，總共１２３４元 😄', ['算好了，總共 1,234 元']),
		false,
	);
});

test('#86 第 8 条（第 2 轮审查）：只有分类自己的公开与否跟快取对不上，也要作废快取', async () => {
	const { staleVisibility } = await import('./privacy-gate.mjs');
	const rows = channelRows();
	// 频道都对得上；只有分类 10（当次公开）快取说不公开、分类 20（当次不公开）快取说公开。
	const channelsOk = ['11', '31'];
	assert.equal(
		staleVisibility(rows, {
			guild: freshGuild,
			isPublic: (id) => [...channelsOk, '20'].includes(id),
		}),
		true,
		'不公开的分类 20 快取说公开',
	);
	assert.equal(
		staleVisibility(rows, {
			guild: freshGuild,
			isPublic: (id) => channelsOk.includes(id),
		}),
		true,
		'公开的分类 10 快取说不公开',
	);
	assert.equal(
		staleVisibility(rows, {
			guild: freshGuild,
			isPublic: (id) => [...channelsOk, '10'].includes(id),
		}),
		false,
	);
});

test('#86 第 8 条（第 2 轮审查）：列出来的频道上层分类没列出来（不公开），parent_id 要遮掉', async () => {
	const { listableChannels } = await import('./privacy-gate.mjs');
	const group = listableChannels(channelRows(), {
		guild: freshGuild,
		current: '12',
	});
	const byId = Object.fromEntries(group.map((row) => [row.id, row]));
	assert.equal(byId['31'].parent_id, null, '秘密分類 30 的 id 不能露出来');
	assert.equal(byId['11'].parent_id, '10', '公开的分类照旧');
	assert.ok(!JSON.stringify(group).includes('"30"'));
	// 主人私讯列全部，照原样。
	const full = listableChannels(channelRows(), { full: true });
	assert.equal(full.find((row) => row.id === '31').parent_id, '30');
	// 不改到传进来的资料。
	const rows = channelRows();
	listableChannels(rows, { guild: freshGuild, current: '12' });
	assert.equal(rows.find((row) => row.id === '31').parent_id, '30');
});

// ---- 第 3 轮审查 ----
test('#86 第 4 条（第 3 轮审查）：句子中间的标点、提及、英文字之间的空白都算数；只差句尾标点、表情、中文旁的空白才算重复', async () => {
	const { repeatsToolText } = await import('./turn-guard.mjs');
	assert.equal(
		repeatsToolText('選 B、C', ['選 BC']),
		false,
		'「B、C」跟「BC」不一样',
	);
	assert.equal(
		repeatsToolText('選 B C', ['選 BC']),
		false,
		'英文字之间的空白算数',
	);
	assert.equal(
		repeatsToolText('叫 <@1000000000000000002> 來', [
			'叫 <@1000000000000000005> 來',
		]),
		false,
		'提及不同的人',
	);
	assert.equal(repeatsToolText('甲，乙', ['甲乙']), false, '中间的逗号算数');
	assert.equal(
		repeatsToolText('答案是 15%', ['答案是 15']),
		false,
		'百分比算数',
	);
	// 主人的决定（2026-11-29）：句尾标点与表情也算数。
	assert.equal(repeatsToolText('好喔！🐳', ['好喔']), false);
	// 第 6 轮（主人的决定）：全形半形的标点、中文旁的空白也算数。
	assert.equal(repeatsToolText('好喔！', ['好喔!']), false, '全形半形的标点');
	assert.equal(
		repeatsToolText('改到下午 3 點', ['改到下午3點']),
		false,
		'中文旁的空白',
	);
	assert.equal(
		repeatsToolText('叫 <@1000000000000000002> 來', [
			'叫<@1000000000000000002>來',
		]),
		false,
	);
	assert.equal(
		repeatsToolText('叫  <@1000000000000000002>   來', [
			'叫 <@1000000000000000002> 來',
		]),
		true,
		'连续空白收成一个',
	);
});

// ---- 第 4 轮审查 ----
test('#86 第 4 条（第 4 轮审查）：句尾的问号算数（问句跟直述句不一样）', async () => {
	const { repeatsToolText } = await import('./turn-guard.mjs');
	assert.equal(repeatsToolText('要不要去？', ['要不要去']), false);
	assert.equal(repeatsToolText('明天下雨?', ['明天下雨。']), false);
	// 第 6 轮：全形半形的问号也算不一样（只统一全形英数字）。
	assert.equal(
		repeatsToolText('真的嗎？', ['真的嗎?']),
		false,
		'全形半形的问号',
	);
	// 主人的决定（2026-11-29）：惊叹号也算数。
	assert.equal(repeatsToolText('好喔！', ['好喔']), false);
});

// 主人的决定（2026-11-29）：拿掉「已经传了／档案在这」这类交件说法的规则判断（不靠规则猜意思）。
// 只有跟工具刚送过的文字完全相同（先做空白和全形半形的正规化）才略过；其他一律照送。
// Sol 复验找出的误判（以前都被当成重复吞掉）现在都照送。
test('#86 第 4 条（主人的决定）：只有跟工具送过的一字不差才略过；Sol 找到的误判都照送', async () => {
	const { repeatsToolText } = await import('./turn-guard.mjs');
	for (const [text, tool] of [
		['商店已經開門了', ['我查了商店開門的時間，檔案在這']],
		['已經傳了，文件週五公開', ['週五公開的是報告，文件下週一公開，檔案在這']],
		['已經傳了，明日東京は晴れじゃない', ['明日東京は晴れ，檔案在這']],
		['已經傳了，A 組 5 人，B 組 3 人', ['A 組 3 人，B 組 5 人，檔案在這']],
		['檔案在這，B 組 3 人、A 組 5 人', ['A 組 3 人，B 組 5 人，檔案在這']],
		[
			'已經傳了，有 25 個質數',
			[
				'1 到 100 有 25 個質數，檔案在這\n2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97',
			],
		],
	])
		assert.equal(repeatsToolText(text, tool), false, text);
	// 完全相同（只差连续空白、全形英数字）：略过。
	const tool = ['已經傳了，有 25 個質數'];
	assert.equal(repeatsToolText('已經傳了，有 25 個質數', tool), true);
	// 第 6 轮：全形半形的标点、中文旁的空白算数。
	assert.equal(repeatsToolText('已經傳了,有25個質數', tool), false);
	assert.equal(repeatsToolText(' 已經傳了，有　２５　個質數 ', tool), true);
	// 字不一样就照送（标点、表情、大小写、千分位也算数）。
	assert.equal(repeatsToolText('已經傳了，有 25 個質數！', tool), false);
	assert.equal(repeatsToolText('已經傳了，有 25 個質數 🐳', tool), false);
	assert.equal(repeatsToolText('OK', ['ok']), false);
	assert.equal(repeatsToolText('總共 1234 元', ['總共 1,234 元']), false);
	assert.equal(repeatsToolText('已經傳了', tool), false);
});

// 主人的决定（2026-11-29，第 6 轮）：重复判断只统一空白与全形半形的英数字，不用 NFKC。
// NFKC 会把上标、圈圈数字、全形标点、半形片假名、连字都统一掉（「x²」跟「x2」、「①」跟「1」被当成一样吞掉）。
// 现在只把全形英数字转成半形、连续的空白收成一个，其他字元照原样比对。
test('#86 第 4 条（第 6 轮）：重复判断只统一空白与全形半形的英数字，上标、圈圈数字、全形标点都照原样比', async () => {
	const { repeatsToolText } = await import('./turn-guard.mjs');
	for (const [text, tool] of [
		['答案是 x²', ['答案是 x2']],
		['選 ①', ['選 1']],
		['真的嗎？', ['真的嗎?']],
		['算好了：總共 3 元', ['算好了:總共 3 元']],
		['ｶﾞ', ['ガ']],
		['ﬁle', ['file']],
		['改到下午 3 點', ['改到下午3點']],
		['好\u200d喔', ['好喔']],
	])
		assert.equal(repeatsToolText(text, tool), false, text);
	// 全形英数字与连续空白照旧统一。
	assert.equal(repeatsToolText('總共 ＡＢ１２ 元', ['總共 AB12 元']), true);
	assert.equal(repeatsToolText(' 總共　 3  元 ', ['總共 3 元']), true);
	assert.equal(repeatsToolText('   ', ['總共 3 元']), true, '没有字');
});
