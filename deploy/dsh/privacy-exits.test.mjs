// 出口扫描（privacy-exits.mjs）自己的测试：新增一条读资料、没经过统一隐私关卡的路，扫描一定要失败。
// 真的 release 副本由 memory-rules-repro.mjs 与 test_port_memory_rules.py（DSH_RELEASE_COPY）扫描。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
	scanDiscordTools,
	scanGateway,
	scanRuntime,
	scanTools,
} from './privacy-exits.mjs';

const registry = {
	cardsText: ['exit', '人物卡'],
	noteWhere: ['internal', '写入用'],
};
const runtime = (extra = '') => `export class SocialRuntime {
	cardsText(people, recall) {
		const view = this.exitView(recall, 'recall');
		return this.notes.context(people, { admit: (line) => this.privacy.pass({ type: 'note', line }, view) });
	}

	noteWhere(lines) {
		return this.archive.load().find(Boolean);
	}
${extra}}
`;

test('出口扫描：登记过、经过关卡的出口通过', () => {
	assert.deepEqual(scanRuntime(runtime(), registry), []);
});

test('出口扫描：新增一个读资料、没登记的函式就失败', () => {
	const problems = scanRuntime(
		runtime(`
	peopleNote(id) {
		return this.notes.card(id).notes.join('\\n');
	}
`),
		registry,
	);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /peopleNote 读了资料/u);
});

test('出口扫描：登记成出口、却没呼叫关卡就失败；登记的出口不见了也失败', () => {
	const ungated = runtime().replace(
		"{ admit: (line) => this.privacy.pass({ type: 'note', line }, view) }",
		'{}',
	);
	assert.match(
		scanRuntime(ungated, registry).join('\n'),
		/出口 cardsText（人物卡）没有经过统一的隐私关卡/u,
	);
	assert.match(
		scanRuntime(runtime(), { ...registry, gone: ['exit', '不见了'] }).join(
			'\n',
		),
		/登记的出口 gone 在 index\.mjs 里找不到/u,
	);
});

test('出口扫描：翻纪录的工具每次读帐本都要带关卡的 filter；闸道的回放与附上的记忆都要过关卡', () => {
	const tools = `const filter = (row) => runtime.privacy.pass({ type: 'message', row }, view) !== null;
		runtime.archive.search({ query, filter });
		runtime.archive.around(id, { before, after });`;
	assert.deepEqual(scanTools(tools), [
		'chat-tools.mjs 的 archive.around 没有带关卡的 filter',
	]);
	const scopes = `	historyEligible(target,events,archive,runtime) {
		return new Set(events.filter(event=>gate.pass({type:'message'},view)!==null));
	}

	async historyMemories(target,signal,runtime) {
		const allowed=this.historyEligible(target,ids,runtime.archive,runtime);
	}
`;
	assert.deepEqual(scanGateway(scopes), [
		'gateway-scopes.mjs 的 historyMemories（闸道附上的记忆）没有经过关卡',
	]);
});

test('出口扫描（第 3 轮）：Discord 工具拿到讯息原文就要交给关卡；runtime 的 discordReadable 要呼叫关卡', () => {
	const runtime = `export class SocialRuntime {
	async discordReadable(agent, channelId, messages) {
		return messages.filter((message) => this.privacy.pass({ type: 'message' }, view) !== null);
	}
}
`;
	const tools = (run) => `const DEFINITIONS = [
	{
		name: 'discord_read_messages',
		run: async (rest, { channel_id }, { screen }) => {
			const messages = await rest.request('GET', \`/channels/\${channel_id}/messages?limit=20\`);
			${run}
		},
	},
	{
		name: 'discord_server_info',
		run: async (rest) => rest.request('GET', '/guilds/1'),
	},
];
					screen: async (channelId, messages) =>
						typeof runtime.discordReadable === 'function'
							? runtime.discordReadable(exec.agent, channelId, messages)
							: [],
`;
	assert.deepEqual(
		scanDiscordTools(
			tools('return await screen(channel_id, messages);'),
			runtime,
		),
		[],
	);
	assert.deepEqual(scanDiscordTools(tools('return messages;'), runtime), [
		'discord-tools.mjs 的 discord_read_messages 拿到讯息原文，但没有交给关卡（screen）',
	]);
	assert.match(
		scanDiscordTools(
			tools('return await screen(channel_id, messages);'),
			runtime.replace('this.privacy.pass(', 'keep('),
		).join('\n'),
		/discordReadable（discord_read_messages 读到的原文）没有经过关卡/u,
	);
});
