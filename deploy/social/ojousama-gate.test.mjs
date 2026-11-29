// 第 3 轮审查（主人 2026-11-29 的决定）：发讯息的共同出口一律不准叫大小姐，只有专用的 discord_ask_ojousama 可以。
// 她（AstrBot v4.29.3）会回的：@ 她、@ 她的身分组、回覆她的讯息、「/」开头、私讯她。
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import test from 'node:test';

const HER = '1565256739425751070';
const CHANNEL = '1000000000000000003';
const GUILD = '1000000000000000004';
const SOURCE = '2000000000000000001';
const HER_MESSAGE = '3000000000000000009';
const SOMEONE_MESSAGE = '3000000000000000010';
const HER_ROLE = '5000000000000000001';
const OTHER_ROLE = '5000000000000000002';

// 假 Discord：记下送了什么；GET 照 routes 回（函式会丢错就是查不到）。
function fakeRest(routes = {}) {
	const sent = [];
	const gets = [];
	return {
		sent,
		gets,
		async request(method, path, body, form) {
			if (method === 'GET') {
				gets.push(path);
				const hit = routes[path];
				if (typeof hit === 'function') return hit();
				if (hit === undefined)
					throw new Error(`discord REST GET ${path} failed: 404`);
				return hit;
			}
			const payload = form
				? JSON.parse(String(form.get('payload_json')))
				: (body ?? {});
			sent.push({ method, path, payload, files: form ? [...form.keys()] : [] });
			return { id: '9000000000000000001', content: payload.content ?? '' };
		},
	};
}
const routes = {
	[`/channels/${CHANNEL}`]: { id: CHANNEL, guild_id: GUILD, type: 0 },
	[`/guilds/${GUILD}/members/${HER}`]: { roles: [HER_ROLE] },
	[`/channels/${CHANNEL}/messages/${HER_MESSAGE}`]: {
		id: HER_MESSAGE,
		author: { id: HER, bot: true },
	},
	[`/channels/${CHANNEL}/messages/${SOMEONE_MESSAGE}`]: {
		id: SOMEONE_MESSAGE,
		author: { id: '1000000000000000006' },
	},
};
const asTool = async (run) => {
	const { runWithSocialSendOrigin } = await import('./turn-guard.mjs');
	return runWithSocialSendOrigin(
		{ sessionId: 's', channelId: CHANNEL, messageId: SOURCE },
		run,
	);
};

test('第 3 轮审查：工具送的讯息 @ 她（<@她>、<@!她>）、「/」开头：整则不送，告诉她用专用工具', async () => {
	const { guardOjousamaRest, OJOUSAMA_REFUSAL } =
		await import('./turn-guard.mjs');
	for (const content of [
		`<@${HER}> 這是什麼狗`,
		`看這個 <@!${HER}>`,
		'/source',
		'  /ask 這是什麼',
	]) {
		const rest = fakeRest(routes);
		const gated = guardOjousamaRest(rest);
		await assert.rejects(
			asTool(() =>
				gated.request('POST', `/channels/${CHANNEL}/messages`, {
					content,
					allowed_mentions: { parse: ['users'] },
				}),
			),
			(error) => error.message === OJOUSAMA_REFUSAL,
			content,
		);
		assert.equal(rest.sent.length, 0, `${content}：不能送出`);
	}
	assert.match(OJOUSAMA_REFUSAL, /discord_ask_ojousama/u);
	// 叫不到她的照送：中间有斜线、@ 别人。
	const rest = fakeRest(routes);
	const gated = guardOjousamaRest(rest);
	for (const content of ['a/b 測試', '<@1000000000000000006> 你看'])
		await asTool(() =>
			gated.request('POST', `/channels/${CHANNEL}/messages`, { content }),
		);
	assert.equal(rest.sent.length, 2);
});

test('第 3 轮审查：回覆她的讯息不送；回覆别人、回覆这一轮的来源照送；查不到被回覆的是谁就不送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const reply = (id) => ({
		content: '好喔',
		message_reference: { message_id: id, fail_if_not_exists: true },
	});
	const rest = fakeRest(routes);
	const gated = guardOjousamaRest(rest);
	await assert.rejects(
		asTool(() =>
			gated.request(
				'POST',
				`/channels/${CHANNEL}/messages`,
				reply(HER_MESSAGE),
			),
		),
		/discord_ask_ojousama/u,
	);
	await assert.rejects(
		asTool(() =>
			gated.request(
				'POST',
				`/channels/${CHANNEL}/messages`,
				reply('3000000000000000077'),
			),
		),
		/discord_ask_ojousama/u,
		'查不到被回覆的那则：不送',
	);
	await asTool(() =>
		gated.request(
			'POST',
			`/channels/${CHANNEL}/messages`,
			reply(SOMEONE_MESSAGE),
		),
	);
	const before = rest.gets.length;
	await asTool(() =>
		gated.request('POST', `/channels/${CHANNEL}/messages`, reply(SOURCE)),
	);
	assert.equal(
		rest.gets.length,
		before,
		'回覆这一轮的来源（群友那则）不用再查',
	);
	assert.equal(rest.sent.length, 2);
});

test('第 3 轮审查：提到她的身分组不送；别的身分组照送；查不到她有哪些身分组就不送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const rest = fakeRest(routes);
	const gated = guardOjousamaRest(rest);
	await assert.rejects(
		asTool(() =>
			gated.request('POST', `/channels/${CHANNEL}/messages`, {
				content: `<@&${HER_ROLE}> 看一下`,
			}),
		),
		/discord_ask_ojousama/u,
	);
	await asTool(() =>
		gated.request('POST', `/channels/${CHANNEL}/messages`, {
			content: `<@&${OTHER_ROLE}> 看一下`,
		}),
	);
	assert.equal(rest.sent.length, 1);
	const blind = fakeRest({});
	await assert.rejects(
		asTool(() =>
			guardOjousamaRest(blind).request(
				'POST',
				'/channels/1000000000000000099/messages',
				{
					content: `<@&${OTHER_ROLE}> 看一下`,
				},
			),
		),
		/discord_ask_ojousama/u,
	);
	assert.equal(blind.sent.length, 0);
});

test('第 3 轮审查：讨论串（名称、论坛帖内文、从讯息开）、改讯息、附件说明（multipart）、私讯她：都过同一道关卡', async () => {
	const { guardOjousamaRest, trackSocialSends } =
		await import('./turn-guard.mjs');
	const rest = fakeRest(routes);
	const gated = guardOjousamaRest(rest);
	const form = new globalThis.FormData();
	form.append(
		'payload_json',
		JSON.stringify({
			content: `<@${HER}> 這張`,
			attachments: [{ id: 0, filename: 'a.png' }],
		}),
	);
	form.append('files[0]', new globalThis.Blob([Buffer.from('x')]), 'a.png');
	const cases = [
		[
			'POST',
			`/channels/${CHANNEL}/threads`,
			{ name: `問 <@${HER}>`, type: 11 },
		],
		[
			'POST',
			`/channels/${CHANNEL}/threads`,
			{ name: '狗', message: { content: '/ask 狗' } },
		],
		[
			'POST',
			`/channels/${CHANNEL}/messages/${SOMEONE_MESSAGE}/threads`,
			{ name: `<@${HER}>` },
		],
		[
			'PATCH',
			`/channels/${CHANNEL}/messages/${SOMEONE_MESSAGE}`,
			{ content: `<@${HER}> 改` },
		],
		['POST', `/channels/${CHANNEL}/messages`, {}, form],
		['POST', '/users/@me/channels', { recipient_id: HER }],
	];
	for (const [method, path, body, multipart] of cases)
		await assert.rejects(
			asTool(() => gated.request(method, path, body, multipart)),
			/discord_ask_ojousama/u,
			`${method} ${path}`,
		);
	assert.equal(rest.sent.length, 0);
	// 私讯她连桥接自己也不做。
	await assert.rejects(
		gated.request('POST', '/users/@me/channels', { recipient_id: HER }),
		/discord_ask_ojousama/u,
	);
	// 工具用的 REST（trackSocialSends）也过这一道。
	const tracked = trackSocialSends(fakeRest(routes), () => {});
	await assert.rejects(
		asTool(() =>
			tracked.request('POST', `/channels/${CHANNEL}/messages`, {
				content: `<@${HER}> 這是什麼`,
			}),
		),
		/discord_ask_ojousama/u,
	);
});

test('第 3 轮审查：桥接自己的回话（不是工具）改写成叫不到她的样子再送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const rest = fakeRest(routes);
	const gated = guardOjousamaRest(rest);
	await gated.request('POST', `/channels/${CHANNEL}/messages`, {
		content: `<@${HER}> 你看他`,
		allowed_mentions: { parse: [] },
	});
	await gated.request('POST', `/channels/${CHANNEL}/messages`, {
		content: '/笑死',
	});
	await gated.request('POST', `/channels/${CHANNEL}/messages`, {
		content: `<@&${HER_ROLE}> 欸`,
	});
	const form = new globalThis.FormData();
	form.append('payload_json', JSON.stringify({ content: `/看 <@!${HER}>` }));
	form.append('files[0]', new globalThis.Blob([Buffer.from('x')]), 'a.png');
	await gated.request('POST', `/channels/${CHANNEL}/messages`, {}, form);
	assert.deepEqual(
		rest.sent.map((row) => row.payload.content),
		['大小姐 你看他', '​/笑死', '（身分組） 欸', '​/看 大小姐'],
	);
	assert.deepEqual(rest.sent[3].files, ['payload_json', 'files[0]']);
});

test('第 3 轮审查：专用工具的许可只放行那一则发问（同一个频道、一字不差）', async () => {
	const { guardOjousamaRest, withOjousamaAsk } =
		await import('./turn-guard.mjs');
	const rest = fakeRest(routes);
	const gated = guardOjousamaRest(rest);
	const content = `<@${HER}> 這是什麼狗`;
	await asTool(() =>
		withOjousamaAsk({ channelId: CHANNEL, content }, () =>
			gated.request('POST', `/channels/${CHANNEL}/messages`, { content }),
		),
	);
	assert.equal(rest.sent.length, 1);
	await assert.rejects(
		asTool(() =>
			withOjousamaAsk({ channelId: CHANNEL, content }, () =>
				gated.request('POST', `/channels/${CHANNEL}/messages`, {
					content: `<@${HER}> 別的`,
				}),
			),
		),
		/discord_ask_ojousama/u,
	);
	await assert.rejects(
		asTool(() =>
			withOjousamaAsk({ channelId: CHANNEL, content }, () =>
				gated.request('POST', '/channels/1000000000000000099/messages', {
					content,
				}),
			),
		),
		/discord_ask_ojousama/u,
	);
	assert.equal(rest.sent.length, 1);
	// 包两次只包一次（不会查两遍）。
	assert.equal(guardOjousamaRest(gated), gated);
});

test('第 3 轮审查：读回来的讯息不收大小姐说的话（她的回答只能透过专用工具拿到）', async () => {
	const { withoutOjousama } = await import('./turn-guard.mjs');
	assert.deepEqual(
		withoutOjousama([
			{ id: '1', author: { id: HER } },
			{ id: '2', author: { id: '1000000000000000006' } },
			{ id: '3', author_id: HER },
		]).map((row) => row.id),
		['2'],
	);
});

// ---- 第 4 轮审查（Sol 复验，2026-11-29） ----
const DM_HER = '6000000000000000001';
const DM_FRIEND = '6000000000000000002';
const THREAD = '7000000000000000001';
const routes4 = {
	...routes,
	[`/channels/${CHANNEL}`]: { id: CHANNEL, guild_id: GUILD, type: 0 },
	[`/channels/${DM_HER}`]: {
		id: DM_HER,
		type: 1,
		recipients: [{ id: HER, bot: true }],
	},
	[`/channels/${DM_FRIEND}`]: {
		id: DM_FRIEND,
		type: 1,
		recipients: [{ id: '1000000000000000006' }],
	},
	[`/channels/${THREAD}`]: { id: THREAD, guild_id: GUILD, type: 11 },
};

test('第 4 轮审查（High）：送到现有的私讯频道要查收件人：跟她的私讯不送（工具和桥接都是），查不出收件人也不送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const rest = fakeRest(routes4);
	const gated = guardOjousamaRest(rest);
	for (const [method, path, body] of [
		['POST', `/channels/${DM_HER}/messages`, { content: '嗨，在嗎' }],
		[
			'PATCH',
			`/channels/${DM_HER}/messages/${SOMEONE_MESSAGE}`,
			{ content: '改' },
		],
	]) {
		await assert.rejects(
			asTool(() => gated.request(method, path, body)),
			/discord_ask_ojousama/u,
			`工具 ${method} ${path}`,
		);
		await assert.rejects(
			gated.request(method, path, body),
			/discord_ask_ojousama/u,
			`桥接 ${method} ${path}`,
		);
	}
	// 查不出这个频道是什么（GET 失败）：不送。
	await assert.rejects(
		asTool(() =>
			gated.request('POST', '/channels/6000000000000000099/messages', {
				content: '嗨',
			}),
		),
		/查不到/u,
	);
	await assert.rejects(
		gated.request('POST', '/channels/6000000000000000099/messages', {
			content: '嗨',
		}),
		/查不到/u,
	);
	// 私讯频道却没给收件人：也当成查不出来。
	const odd = fakeRest({
		'/channels/6000000000000000098': { id: '6000000000000000098', type: 1 },
	});
	await assert.rejects(
		guardOjousamaRest(odd).request(
			'POST',
			'/channels/6000000000000000098/messages',
			{
				content: '嗨',
			},
		),
		/查不到/u,
	);
	assert.equal(rest.sent.length + odd.sent.length, 0);
	// 跟群友的私讯、一般频道照送。
	await asTool(() =>
		gated.request('POST', `/channels/${DM_FRIEND}/messages`, { content: '嗨' }),
	);
	await gated.request('POST', `/channels/${CHANNEL}/messages`, {
		content: '嗨',
	});
	assert.equal(rest.sent.length, 2);
});

test('第 4 轮审查：她的身分组照当下查到的算（不用 10 分钟的旧快取）', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const CH = '1000000000000000013';
	const G = '1000000000000000014';
	const NEW_ROLE = '5000000000000000003';
	const member = { roles: [] };
	const rest = fakeRest({
		[`/channels/${CH}`]: { id: CH, guild_id: G, type: 0 },
		[`/guilds/${G}/members/${HER}`]: () => member,
	});
	const gated = guardOjousamaRest(rest);
	await asTool(() =>
		gated.request('POST', `/channels/${CH}/messages`, {
			content: `<@&${NEW_ROLE}> 看一下`,
		}),
	);
	assert.equal(rest.sent.length, 1, '她还没有这个身分组：照送');
	member.roles = [NEW_ROLE];
	await assert.rejects(
		asTool(() =>
			gated.request('POST', `/channels/${CH}/messages`, {
				content: `<@&${NEW_ROLE}> 看一下`,
			}),
		),
		/discord_ask_ojousama/u,
		'她刚拿到这个身分组：要挡',
	);
	assert.equal(rest.sent.length, 1);
});

test('第 4 轮审查：附件说明（description）与讨论串改名也过关卡；桥接的附件说明改写成叫不到她', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const rest = fakeRest(routes4);
	const gated = guardOjousamaRest(rest);
	const form = new globalThis.FormData();
	form.append(
		'payload_json',
		JSON.stringify({
			content: '這張',
			attachments: [{ id: 0, filename: 'a.png', description: `<@${HER}> 看` }],
		}),
	);
	form.append('files[0]', new globalThis.Blob([Buffer.from('x')]), 'a.png');
	const cases = [
		['POST', `/channels/${CHANNEL}/messages`, {}, form],
		[
			'POST',
			`/channels/${CHANNEL}/messages`,
			{ content: '這張', attachments: [{ id: 0, description: `<@!${HER}>` }] },
		],
		['PATCH', `/channels/${THREAD}`, { name: `問 <@${HER}>` }],
		['PATCH', `/channels/${THREAD}`, { name: `<@&${HER_ROLE}> 專區` }],
	];
	for (const [method, path, body, multipart] of cases)
		await assert.rejects(
			asTool(() => gated.request(method, path, body, multipart)),
			/discord_ask_ojousama/u,
			`${method} ${path}`,
		);
	assert.equal(rest.sent.length, 0);
	// 改名叫不到她：照送；不是改名的 PATCH（封存讨论串）不用查。
	await asTool(() =>
		gated.request('PATCH', `/channels/${THREAD}`, { name: '狗狗' }),
	);
	await asTool(() =>
		gated.request('PATCH', `/channels/${THREAD}`, { archived: true }),
	);
	assert.equal(rest.sent.length, 2);
	// 桥接自己的：附件说明改写。
	await gated.request('POST', `/channels/${CHANNEL}/messages`, {}, form);
	assert.equal(
		rest.sent.at(-1).payload.attachments[0].description,
		'大小姐 看',
	);
});

test('第 4 轮审查：开讨论串前先验第一句（ojousamaPreflight 只检查、不送）', async () => {
	const { guardOjousamaRest, trackSocialSends } =
		await import('./turn-guard.mjs');
	const rest = fakeRest(routes4);
	const tracked = trackSocialSends(rest, () => {});
	await assert.rejects(
		asTool(() =>
			tracked.ojousamaPreflight('POST', `/channels/${CHANNEL}/messages`, {
				content: `<@${HER}> 這是什麼`,
			}),
		),
		/discord_ask_ojousama/u,
	);
	await asTool(() =>
		tracked.ojousamaPreflight('POST', `/channels/${CHANNEL}/messages`, {
			content: '這是什麼',
		}),
	);
	assert.equal(rest.sent.length, 0, '预检不会送出任何东西');
	assert.equal(typeof guardOjousamaRest(rest).ojousamaPreflight, 'function');
});

test('第 4 轮审查：群友回覆大小姐的讯息时，画室判断拿不到她说的原文', async () => {
	const { quotedOf } = await import('./studio.mjs');
	const quoted = quotedOf({
		channel_id: CHANNEL,
		message_reference: { message_id: HER_MESSAGE },
		referenced_message: {
			id: HER_MESSAGE,
			channel_id: CHANNEL,
			author: { id: HER, bot: true, username: 'Claude大小姐' },
			content: 'PRIVATE-her 那是柴犬，畫一隻給他吧',
			attachments: [],
		},
	});
	assert.equal(quoted.known, true);
	assert.doesNotMatch(JSON.stringify(quoted), /PRIVATE|柴犬/u);
	// 回覆别人照旧看得到。
	const other = quotedOf({
		channel_id: CHANNEL,
		message_reference: { message_id: SOMEONE_MESSAGE },
		referenced_message: {
			id: SOMEONE_MESSAGE,
			channel_id: CHANNEL,
			author: { id: '1000000000000000006', username: '阿明' },
			content: '畫一隻狗',
		},
	});
	assert.equal(other.text, '畫一隻狗');
});

// ---- 主人的决定（2026-11-29）：私讯不确定就不送 ----
// Sol 复验：假 REST 回传非空的收件人阵列、却没有看得懂的 ID，或传回没见过的数字型别时，桥接和工具都会送出去。
// 现在「确定不是大小姐」才放行：收件人每一个都要有字串的 ID；型别要是认得的；查询失败、逾时都不送。
test('主人的决定：私讯的收件人有一点不确定（看不懂的 ID、型别不对、栏位缺漏、没见过的频道型别、逾时）就不送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const odd = {
		'6100000000000000001': { type: 1, recipients: [{}] },
		'6100000000000000002': { type: 1, recipients: [{ id: null }] },
		// 数字的 ID 会失真（1565256739425751070 变成 …751000），看起来就不是她了。
		'6100000000000000003': {
			type: 1,
			recipients: [{ id: Number(HER) }],
		},
		'6100000000000000004': { type: 1, recipients: ['garbage'] },
		'6100000000000000005': {
			type: 3,
			recipients: [{ id: '1000000000000000006' }, { name: '?' }],
		},
		'6100000000000000006': { type: 99, recipients: [{ id: 'x' }] },
		'6100000000000000007': { type: 0 },
		'6100000000000000008': { type: 1, recipients: { id: HER } },
		'6100000000000000009': { type: 1, recipients: [{ id: '' }] },
	};
	const fake = fakeRest(
		Object.fromEntries(
			Object.entries(odd).map(([id, channel]) => [
				`/channels/${id}`,
				{ id, ...channel },
			]),
		),
	);
	const gated = guardOjousamaRest(fake);
	for (const id of Object.keys(odd)) {
		await assert.rejects(
			asTool(() =>
				gated.request('POST', `/channels/${id}/messages`, { content: '嗨' }),
			),
			/查不到/u,
			`工具 ${JSON.stringify(odd[id])}`,
		);
		await assert.rejects(
			gated.request('POST', `/channels/${id}/messages`, { content: '嗨' }),
			/查不到/u,
			`桥接 ${JSON.stringify(odd[id])}`,
		);
	}
	// 开私讯：收件人 ID 不是字串（数字会失真）也不开。
	await assert.rejects(
		gated.request('POST', '/users/@me/channels', { recipient_id: Number(HER) }),
		/discord_ask_ojousama/u,
	);
	assert.equal(fake.sent.length, 0);
	// 查询一直不回（逾时）：不送，也不会一直卡着。
	const hang = {
		sent: [],
		async request(method, _path, body) {
			if (method === 'GET') return await new Promise(() => {});
			this.sent.push(body);
			return { id: '9' };
		},
	};
	await assert.rejects(
		guardOjousamaRest(hang, { lookupMs: 30 }).request(
			'POST',
			'/channels/6100000000000000010/messages',
			{ content: '嗨' },
		),
		/查不到/u,
	);
	assert.equal(hang.sent.length, 0);
	// 确定不是她的私讯、一般频道照送。
	const ok = fakeRest(routes4);
	await asTool(() =>
		guardOjousamaRest(ok).request('POST', `/channels/${DM_FRIEND}/messages`, {
			content: '嗨',
		}),
	);
	await guardOjousamaRest(ok).request('POST', '/users/@me/channels', {
		recipient_id: '1000000000000000006',
	});
	assert.equal(ok.sent.length, 2);
});

// 主人的决定（2026-11-29，第 6 轮）：不自动删讨论串，也不拿开讨论串的回应当频道资料（第 5 轮加的都拿掉）。
// 第一句照常查新讨论串是什么；查不到就不送（宁可留下一个空的讨论串，也不冒险删掉别人的话）。
test('第 6 轮：开讨论串的回应不记成频道资料；第一句照常查新讨论串，查不到就不送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const NEW_THREAD = '7100000000000000003';
	const sent = [];
	const gets = [];
	const rest = {
		async request(method, path, body) {
			if (method === 'GET') {
				gets.push(path);
				if (path === `/channels/${CHANNEL}`)
					return { id: CHANNEL, guild_id: GUILD, type: 0 };
				throw new Error(`discord REST GET ${path} failed: 503`);
			}
			sent.push(`${method} ${path}`);
			if (path.endsWith('/threads'))
				return { id: NEW_THREAD, guild_id: GUILD, type: 11, name: body.name };
			return { id: '9000000000000000002', content: body?.content ?? '' };
		},
	};
	const gated = guardOjousamaRest(rest);
	await asTool(async () => {
		await gated.request('POST', `/channels/${CHANNEL}/threads`, {
			name: '狗',
			type: 11,
		});
		await assert.rejects(
			gated.request('POST', `/channels/${NEW_THREAD}/messages`, {
				content: '這是什麼狗',
			}),
			/查不到/u,
		);
	});
	assert.ok(gets.includes(`/channels/${NEW_THREAD}`), '第一句要查新讨论串');
	assert.deepEqual(sent, [`POST /channels/${CHANNEL}/threads`]);
});

// 第 6 轮：收件人或频道的 ID 要是合法的 Discord Snowflake（纯数字字串、17～20 位、不超过 64 位元、不以 0 开头），
// 查回来的频道 ID 要跟要送的频道一样，否则不送。
test('第 6 轮：私讯收件人 ID 不是合法的 Snowflake、查回来的频道 ID 对不上：一律不送', async () => {
	const { guardOjousamaRest } = await import('./turn-guard.mjs');
	const FRIEND = '1000000000000000006';
	const odd = {
		// 收件人 ID 太短、太长、超过 64 位元、0 开头、带空白。
		'6200000000000000001': { type: 1, recipients: [{ id: '123' }] },
		'6200000000000000002': {
			type: 1,
			recipients: [{ id: '123456789012345678901' }],
		},
		'6200000000000000003': {
			type: 1,
			recipients: [{ id: '18446744073709551616' }],
		},
		'6200000000000000004': {
			type: 1,
			recipients: [{ id: '0000000000000000006' }],
		},
		'6200000000000000005': {
			type: 1,
			recipients: [{ id: ` ${FRIEND}` }],
		},
	};
	const rows = Object.fromEntries(
		Object.entries(odd).map(([id, channel]) => [
			`/channels/${id}`,
			{ id, ...channel },
		]),
	);
	// 查回来的是别的频道、没有 ID、ID 是数字。
	rows['/channels/6200000000000000006'] = {
		id: DM_FRIEND,
		type: 1,
		recipients: [{ id: FRIEND }],
	};
	rows['/channels/6200000000000000007'] = {
		type: 1,
		recipients: [{ id: FRIEND }],
	};
	rows['/channels/6200000000000000008'] = {
		id: Number('6200000000000000008'),
		type: 1,
		recipients: [{ id: FRIEND }],
	};
	rows['/channels/6200000000000000009'] = {
		id: CHANNEL,
		guild_id: GUILD,
		type: 0,
	};
	// 要送的频道本身不是合法的 ID（查回来的看起来没问题也不送）。
	rows['/channels/123'] = { id: '123', type: 1, recipients: [{ id: FRIEND }] };
	const fake = fakeRest(rows);
	const gated = guardOjousamaRest(fake);
	for (const route of Object.keys(rows)) {
		const id = route.slice('/channels/'.length);
		await assert.rejects(
			asTool(() =>
				gated.request('POST', `/channels/${id}/messages`, { content: '嗨' }),
			),
			/查不到/u,
			`工具 ${id}`,
		);
		await assert.rejects(
			gated.request('POST', `/channels/${id}/messages`, { content: '嗨' }),
			/查不到/u,
			`桥接 ${id}`,
		);
	}
	// 开私讯：recipient_id 不是合法的 Snowflake 不开。
	for (const recipient of [
		'123',
		'123456789012345678901',
		'18446744073709551616',
		'0000000000000000006',
		`${FRIEND} `,
	])
		await assert.rejects(
			gated.request('POST', '/users/@me/channels', {
				recipient_id: recipient,
			}),
			/discord_ask_ojousama/u,
			recipient,
		);
	assert.equal(fake.sent.length, 0);
	// 合法、对得上的照送（前提）。
	const ok = fakeRest(routes4);
	await guardOjousamaRest(ok).request(
		'POST',
		`/channels/${DM_FRIEND}/messages`,
		{ content: '嗨' },
	);
	await guardOjousamaRest(ok).request('POST', '/users/@me/channels', {
		recipient_id: FRIEND,
	});
	assert.equal(ok.sent.length, 2);
});
