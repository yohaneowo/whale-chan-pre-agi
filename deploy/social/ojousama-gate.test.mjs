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
	[`/channels/${CHANNEL}`]: { id: CHANNEL, guild_id: GUILD },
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
