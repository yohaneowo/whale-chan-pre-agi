// 统一的隐私关卡：出口登记与扫描。资料送进模型或显示出来的每一条路都要经过 privacy-gate.mjs 的 pass。
// 这里扫描移植后的 release 副本：凡是读资料的呼叫（帐本、召回记录、人物卡、事实、承诺、心跳素材、ingress……），
// 所在的函式都要登记在下面；登记成「出口」的函式里一定要呼叫关卡。以后新增一条读资料的路，
// 没登记或没呼叫关卡，这个扫描就失败（memory-rules-repro.mjs 与 test_port_memory_rules.py 都会跑）。
//
//   node deploy/dsh/privacy-exits.mjs --release <副本根目录>
//
// 第 3 轮审查：这里只认字串写法，是第一道防线；第二道看真的资料流——memory-rules-repro.mjs 的「第 3 輪：出口資料流」
// 在所有资料里放假暗号，包住所有送进模型或显示出来的出口（模型的每一次请求、系统提示、闸道附上的记忆、每一个
// Discord 与翻纪录工具、她送出去的 Discord 请求、/記憶 的回覆）实际跑一遍，任何一个出口出现暗号就失败。
// 这里另外扫 Discord 工具（discord-tools.mjs）：读讯息原文的工具都要经过关卡。
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 读资料的呼叫（读出来的东西可能被送进模型或显示出来）。
export const READS =
	/\b(?:archive\.(?:load|related|search|around)|memory\.(?:active|recallAcross)|notes\.(?:card|context|facts)|heartbeatChat\.(?:select|check)|commitments\.(?:heartbeatMaterial|validHeartbeatMaterial|checkedRecall|recall)|imageMemory\.notes|drawGateFacts|ingress\.(?:values|entries))\(|\bimageMemory\.match\b/gu;

// 函式里出现这些，才算「经过关卡」：直接呼叫关卡，或呼叫本身就过关卡的出口函式。
export const GATED = [
	'privacy.pass(',
	'privacy.compaction(',
	'gate.pass(',
	'this.liveEntries(',
	'this.recallMemories(',
	'this.relatedLines(',
	'this.heartbeatAllowed(',
	'this.checkedCommitments(',
];

// dsh-social-runtime/index.mjs：会读资料的函式。exit＝读出来的会送进模型或显示（一定要过关卡）；
// internal＝只拿来写入、核对或交给别的出口（不直接给人看），写明理由。
export const RUNTIME = {
	mount: [
		'exit',
		'系统提示 social-memory：群聊与私讯每轮的长期记忆、自动想起、人物卡、承诺',
	],
	computeRecall: ['exit', '自动想起的候选：搜寻时先过关卡再比对'],
	liveEntries: ['exit', '眼前的对话：守门员看的前十分钟、在场的人（近期旁听）'],
	recallMemories: ['exit', '长期记忆（召回记录）'],
	cardsText: ['exit', '人物卡的条目、名字（昵称）、站长确认的长期事实'],
	recallGateFacts: [
		'exit',
		'回忆守门员看的前十分钟（只用 liveEntries 过了关卡的）',
	],
	checkedCommitments: ['exit', '承诺的追问'],
	heartbeatMaterial: ['exit', '心跳（她主动开口）的素材'],
	validHeartbeatMaterial: ['exit', '心跳交付前的核对'],
	consolidationText: ['exit', '背景整理给模型的现有人物卡与名字'],
	control: ['exit', '/記憶 指令的输出（人物卡、事實、列表、查）'],
	imageGate: ['exit', '认得的图（以前在哪里出现过、谁传的）'],
	recallCommitments: [
		'internal',
		'找承诺记录；结果交给 checkedCommitments 过关卡才用',
	],
	noteWhere: ['internal', '背景整理：这批在哪个频道（写入用）'],
	reviseNoteLines: ['internal', '背景整理：写入前核对删改'],
	runNoteBatch: ['internal', '背景整理：写入召回记录要的频道'],
	imageBackfill: [
		'internal',
		'启动时补登记旧图的作者与频道（写入用；说出来之前走 imageGate）',
	],
};

// 函式的范围：类别方法（一个 tab 缩排）与最外层的 function；顶层那段（init）里的几个用注解标出名字。
function units(source) {
	const header =
		/^(?:\t(?:static )?(?:async )?(?:\* ?)?(?:get |set )?([A-Za-z_$][\w$]*) ?\([^\n]*\) ?\{$|(?:export )?(?:async )?function ?\*? ?([A-Za-z_$][\w$]*) ?\(|\t\/\/ 认得的图：|\t\/\/ 启动后把工作目录里存过的旧图补进来|\tconst imageTimer)/gmu;
	const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return']);
	const heads = [];
	for (const match of source.matchAll(header)) {
		let name = match[1] ?? match[2];
		if (!name)
			name = match[0].includes('认得的图') ? 'imageGate' : 'imageBackfill';
		if (keywords.has(name)) continue;
		heads.push({ at: match.index, name });
	}
	return heads.map((head, index) => ({
		...head,
		body: source.slice(head.at, heads[index + 1]?.at ?? source.length),
	}));
}

// 扫描 index.mjs：回传问题清单（空的就是通过）。
export function scanRuntime(source, registry = RUNTIME) {
	const problems = [];
	const found = new Map();
	for (const unit of units(source)) {
		const reads = [...unit.body.matchAll(READS)].map((match) => match[0]);
		if (!reads.length) continue;
		found.set(unit.name, reads);
		const entry = registry[unit.name];
		if (!entry) {
			problems.push(
				`${unit.name} 读了资料（${[...new Set(reads)].join(' ')}），但没有登记成出口或内部用途`,
			);
			continue;
		}
		if (
			entry[0] === 'exit' &&
			!GATED.some((needle) => unit.body.includes(needle))
		)
			problems.push(`出口 ${unit.name}（${entry[1]}）没有经过统一的隐私关卡`);
	}
	for (const [name, [kind]] of Object.entries(registry))
		if (kind === 'exit' && !found.has(name))
			problems.push(
				`登记的出口 ${name} 在 index.mjs 里找不到（改名了要一起改登记）`,
			);
	return problems;
}

// 翻纪录的工具：每一次读帐本都要带关卡的 filter，执行时要建关卡的「看的人」。
export function scanTools(source) {
	const problems = [];
	if (!source.includes('runtime.privacy.pass('))
		problems.push('chat-tools.mjs 没有呼叫统一的隐私关卡');
	for (const match of source.matchAll(
		/runtime\.archive\s*\.(search|around)\(/gu,
	)) {
		const call = source.slice(match.index, source.indexOf('})', match.index));
		if (!/\bfilter\b/u.test(call))
			problems.push(
				`chat-tools.mjs 的 archive.${match[1]} 没有带关卡的 filter`,
			);
	}
	return problems;
}

// 闸道：附上的记忆与聊天回放用的讯息都要过关卡；外挂把 runtime 交给 historyEligible。
export function scanGateway(scopes, plugin) {
	const problems = [];
	const method = (name) => {
		const at = scopes.indexOf('\t' + name + '(');
		const next = scopes.indexOf('\n\t', scopes.indexOf('\n\t}', at));
		return at < 0 ? '' : scopes.slice(at, next < 0 ? undefined : next);
	};
	if (!method('historyEligible').includes('gate.pass('))
		problems.push(
			'gateway-scopes.mjs 的 historyEligible（聊天回放）没有经过关卡',
		);
	if (
		!method('async historyMemories').includes('privacy.pass(') &&
		!method('historyMemories').includes('privacy.pass(')
	)
		problems.push(
			'gateway-scopes.mjs 的 historyMemories（闸道附上的记忆）没有经过关卡',
		);
	if (!/historyEligible\(target,ids,runtime\.archive,runtime\)/u.test(scopes))
		problems.push('historyMemories 没把 runtime 交给 historyEligible');
	if (
		plugin !== undefined &&
		!/historyEligible\(target,events,\s*ctx\.get\('socialHeartbeatSessions'\)\?\.runtime\.archive, ctx\.get\('socialHeartbeatSessions'\)\?\.runtime\)/u.test(
			plugin,
		)
	)
		problems.push(
			'外挂的 eligible（聊天回放）没把 runtime 交给 historyEligible',
		);
	return problems;
}

// Discord 工具：会拿到讯息原文的定义（GET …/messages）一定要把讯息交给 screen（runtime.discordReadable → 关卡）；
// 例外写明理由。runtime 那边的 discordReadable 一定要呼叫关卡。
export const DISCORD_EXEMPT = {
	discord_ask_ojousama:
		'只收大小姐回她这次发问的话（大小姐本人的、挂回覆指着这次发问或带着这次编号的），不回传频道里别人的原文',
	discord_edit_message: '只看那则是不是她自己发的，不回传内容',
	discord_delete_message: '只认站长或群主，只回传删了哪则',
	discord_bulk_delete: '只认站长或群主，只回传删了几则',
};
export function scanDiscordTools(tools, runtime) {
	const problems = [];
	const blocks = tools.split(/\n\t\{\n\t\tname: '/u).slice(1);
	for (const block of blocks) {
		const name = block.slice(0, block.indexOf("'"));
		if (!/'GET',\s*`\/channels\/\$\{[^}]+\}\/messages/u.test(block)) continue;
		if (DISCORD_EXEMPT[name]) continue;
		if (!block.includes('await screen('))
			problems.push(
				`discord-tools.mjs 的 ${name} 拿到讯息原文，但没有交给关卡（screen）`,
			);
	}
	if (
		!/screen: async \(channelId, messages\) =>[\s\S]{0,200}runtime\.discordReadable\(/u.test(
			tools,
		)
	)
		problems.push(
			'discord-tools.mjs 的 screen 没有接到 runtime.discordReadable',
		);
	const at = runtime.indexOf('\tasync discordReadable(');
	const body = at < 0 ? '' : runtime.slice(at, runtime.indexOf('\n\t}\n', at));
	if (!body.includes('this.privacy.pass('))
		problems.push(
			'index.mjs 的 discordReadable（discord_read_messages 读到的原文）没有经过关卡',
		);
	return problems;
}

export function scanRelease(root) {
	const read = (path) =>
		readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n');
	return [
		...scanRuntime(read('dsh-social-runtime/index.mjs')),
		...scanTools(read('dsh-social-runtime/chat-tools.mjs')),
		...scanDiscordTools(
			read('dsh-social-runtime/discord-tools.mjs'),
			read('dsh-social-runtime/index.mjs'),
		),
		...scanGateway(
			read('dsh-plugin-discord/lib/gateway-scopes.mjs'),
			read('dsh-plugin-discord/lib/index.js'),
		),
	];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const at = process.argv.indexOf('--release');
	if (at < 0 || !process.argv[at + 1]) {
		console.error('需要 --release <副本根目录>。');
		process.exit(2);
	}
	const problems = scanRelease(resolve(process.argv[at + 1]));
	for (const problem of problems) console.log('✗ ' + problem);
	console.log(
		problems.length
			? `出口扫描：${problems.length} 个问题`
			: '出口扫描：全部经过统一的隐私关卡',
	);
	process.exit(problems.length ? 1 : 0);
}
