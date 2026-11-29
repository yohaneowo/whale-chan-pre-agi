// 日记本上锁第 1 轮审查：Discord 附件与动图的来源档。
// - High 2：检查与送出要用同一个已开好的档（检查完到送出之间，档名被换掉也送不出别的档）。
// - High 1：附件依会话的可见范围只收自己工作区的档（群聊附不了主人私讯工作区的档）。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs, {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test, { mock } from 'node:test';
import { attachmentReader, discordTools } from './discord-tools.mjs';
import { gifTools, workspaceRoots } from './gif-tools.mjs';

const temporary = (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'attach-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

// 检查到一半（核对工作目录那一步）把档名换成别的档：Linux 换成指到外面的捷径，其他系统直接盖过去。
function swapDuringCheck(t, root, path, secret) {
	let swapped = false;
	const original = fs.realpathSync;
	mock.method(fs, 'realpathSync', (value, ...rest) => {
		const real = original(value, ...rest);
		if (!swapped && String(value) === root) {
			try {
				if (process.platform === 'linux') {
					unlinkSync(path);
					symlinkSync(secret, path);
				} else renameSync(secret, path);
				swapped = true;
			} catch {
				// Windows 上开着的档盖不过去（修好以后档一直开着）：这种情况换不掉，测不了就跳过。
				swapped = 'unable';
			}
		}
		return real;
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.restoreAll();
		syncBuiltinESMExports();
	});
	return () => swapped;
}

test('High 2：附件检查完到送出之间档名被换掉，送出去的还是检查过的那个档', (t) => {
	const base = temporary(t);
	const root = join(base, 'srv');
	mkdirSync(root);
	const path = join(root, 'drawing.png');
	writeFileSync(path, Buffer.from('PNG-the-drawing'));
	const secret = join(base, 'secret.md');
	writeFileSync(secret, 'CANARY-person-card');
	const read = attachmentReader([root], (text) => text);
	const swapped = swapDuringCheck(t, root, path, secret);
	let got;
	try {
		got = read(path);
	} catch (error) {
		got = { error: String(error.message) };
	}
	if (swapped() === 'unable') {
		t.skip('这个系统上开着的档换不掉');
		return;
	}
	assert.equal(swapped(), true, '测试有真的换掉档名');
	assert.ok(
		!String(got.data ?? '').includes('CANARY'),
		'送出去的不能是换进来的档',
	);
	assert.equal(String(got.data ?? ''), 'PNG-the-drawing');
});

test(
	'High 2：附件是 FIFO 之类的特殊档：不会卡住，直接不收',
	{
		skip: process.platform !== 'linux' && '要 Linux（mkfifo）',
	},
	async (t) => {
		const base = temporary(t);
		const fifo = join(base, 'pipe.png');
		const { execFileSync } = await import('node:child_process');
		execFileSync('mkfifo', [fifo]);
		const read = attachmentReader([base], (text) => text);
		assert.throws(() => read(fifo), /一般档案|不是/);
	},
);

function runtimeAt(t) {
	const base = temporary(t);
	const groupRoot = join(base, 'srv', 'discord');
	const ownerRoot = join(base, 'srv', 'owner');
	const heartbeat = join(base, 'srv', 'heartbeat');
	for (const dir of [
		groupRoot,
		ownerRoot,
		heartbeat,
		join(base, 'home', 'social-runtime'),
	])
		mkdirSync(dir, { recursive: true });
	const posted = [];
	const runtime = {
		root: join(base, 'home', 'social-runtime'),
		groupRoot,
		isGroup: (agent) =>
			String(agent?.session?.header?.cwd ?? '').startsWith(groupRoot),
		sourceForTurn: () => ({
			authorId: '1',
			owner: true,
			guildId: '9',
			channelId: '700000001',
		}),
		discordRest: {
			request: async (method, path, body, form) => {
				posted.push({ method, path, files: form ? 1 : 0 });
				return { id: '2' };
			},
		},
	};
	return { runtime, groupRoot, ownerRoot, heartbeat, posted };
}

const agentAt = (cwd) => ({ session: { header: { cwd } } });

test('High 1：群聊会话附不了主人私讯工作区的档；私讯会话附得了自己的', async (t) => {
	const { runtime, groupRoot, ownerRoot, heartbeat } = runtimeAt(t);
	const plan = join(ownerRoot, 'plan.png');
	writeFileSync(plan, Buffer.from('owner-only'));
	const art = join(groupRoot, 'art.png');
	writeFileSync(art, Buffer.from('group-art'));
	const send = discordTools(runtime, async (text) => text).find(
		(tool) => tool.name === 'discord_send_message',
	);
	const args = (file) => ({
		channel_id: '700000001',
		content: 'x',
		files: [file],
	});
	const fromGroup = await send.execute(args(plan), {
		agent: agentAt(groupRoot),
	});
	assert.equal(fromGroup.ok, false, '群聊不能附私讯工作区的档');
	const heartbeatSession = await send.execute(args(plan), {
		agent: agentAt('/var/lib/dsh/.dsh/heartbeat-discord-go'),
	});
	assert.equal(heartbeatSession.ok, false, '心跳会话也不能附私讯工作区的档');
	assert.equal(
		(await send.execute(args(art), { agent: agentAt(groupRoot) })).ok,
		true,
	);
	assert.equal(
		(await send.execute(args(plan), { agent: agentAt(ownerRoot) })).ok,
		true,
	);
	assert.deepEqual(workspaceRoots(runtime, agentAt(groupRoot)).roots, [
		groupRoot,
		heartbeat,
	]);
});

// #86 第 9 条：主人私讯的附件以前可以从整个 /srv/dsh 拿（群聊工作区、心跳的都拿得到），缩成私讯自己的工作区。
test('#86 第 9 条：主人私讯的附件只收私讯自己工作区的档（不再是整个 /srv/dsh）', async (t) => {
	const { runtime, groupRoot, ownerRoot, heartbeat } = runtimeAt(t);
	const art = join(groupRoot, 'art.png');
	writeFileSync(art, Buffer.from('group-art'));
	const beat = join(heartbeat, 'beat.png');
	writeFileSync(beat, Buffer.from('heartbeat-art'));
	const send = discordTools(runtime, async (text) => text).find(
		(tool) => tool.name === 'discord_send_message',
	);
	const args = (file) => ({
		channel_id: '700000001',
		content: 'x',
		files: [file],
	});
	assert.equal(
		(await send.execute(args(art), { agent: agentAt(ownerRoot) })).ok,
		false,
		'私讯不能附群聊工作区的档',
	);
	assert.equal(
		(await send.execute(args(beat), { agent: agentAt(ownerRoot) })).ok,
		false,
		'私讯不能附心跳工作区的档',
	);
	assert.deepEqual(workspaceRoots(runtime, agentAt(ownerRoot)).roots, [
		ownerRoot,
	]);
});

// #86 第 9 条：做好的东西（下载的静态图、格子图）以前是核对完资料夹再照路径写；核对完到写之间，
// 工具帐号把资料夹换成指到别的范围的捷径，dsh 就写到那里去。改成照开好的资料夹写。
test(
	'#86 第 9 条：放图的资料夹在核对后被换成捷径（指到别的范围），图不会写到那里',
	{ skip: process.platform !== 'linux' && '要 Linux（捷径与 /proc/self/fd）' },
	async (t) => {
		const { runtime, groupRoot, ownerRoot } = runtimeAt(t);
		const { gifToolkit } = await import('./gif-tools.mjs');
		const frames = join(groupRoot, '.discord-uploads', 'gif-frames');
		mkdirSync(frames, { recursive: true });
		const elsewhere = join(ownerRoot, 'landing');
		mkdirSync(elsewhere);
		// 核对资料夹那一步（realpath 工作区）之后马上换掉。
		let swapped = false;
		const original = fs.realpathSync;
		mock.method(fs, 'realpathSync', (value, ...rest) => {
			const real = original(value, ...rest);
			if (!swapped && String(value) === groupRoot) {
				rmSync(frames, { recursive: true, force: true });
				symlinkSync(elsewhere, frames);
				swapped = true;
			}
			return real;
		});
		syncBuiltinESMExports();
		mock.method(globalThis, 'fetch', async () => ({
			ok: true,
			status: 200,
			headers: new Map([['content-type', 'image/png']]),
			arrayBuffer: async () => Buffer.from('PNG-downloaded'),
		}));
		t.after(() => {
			mock.restoreAll();
			syncBuiltinESMExports();
		});
		const { imageForOjousama } = gifToolkit(runtime);
		await imageForOjousama(
			'https://example.test/a.png',
			undefined,
			agentAt(groupRoot),
		).catch(() => undefined);
		assert.equal(swapped, true, '测试有真的换掉资料夹');
		assert.deepEqual(
			fs.readdirSync(elsewhere),
			[],
			'图不能写进别的范围（换进来的捷径指的地方）',
		);
	},
);

test('High 1：群聊会话的 gif_frames 不收主人私讯工作区的档', async (t) => {
	const { runtime, groupRoot, ownerRoot } = runtimeAt(t);
	const clip = join(ownerRoot, 'clip.gif');
	writeFileSync(clip, Buffer.from('GIF89a'));
	const frames = gifTools(runtime).find((tool) => tool.name === 'gif_frames');
	const out = await frames.execute(
		{ source: clip },
		{ agent: agentAt(groupRoot) },
	);
	assert.equal(out.ok, false);
	assert.match(out.message, /工作目錄/);
});
