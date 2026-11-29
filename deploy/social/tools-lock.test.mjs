// 日记本上锁的核心逻辑（tools-lock-core.mjs）：用假的宿主类别与假的 dsh-tools 执行代理测。
// 真的帐号、权限与 DSH 宿主在 VM 沙盒测（deploy/lock/lock-sandbox.sh）。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import * as fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import process from 'node:process';
import { test } from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import {
	DENIED_TEXT,
	NO_WORKSPACE_TEXT,
	createBrokerIO,
	createToolsLock,
	READY_LINE,
	groupId,
	lockFileSystem,
	lockReadiness,
} from './tools-lock-core.mjs';

class FsError extends Error {
	constructor(message, code) {
		super(message);
		this.code = code;
	}
}

class FakeLocal {
	constructor() {
		this.config = { cwd: '/ws' };
		this.calls = [];
	}
	async stat(t) {
		this.calls.push(['stat', t.targetKey]);
		return { type: 'file', version: `v:${t.targetKey}`, size: 1 };
	}
	async lstat(path) {
		this.calls.push(['lstat', path]);
		return { type: 'file', version: 'v', size: 1 };
	}
	async readText(t) {
		this.calls.push(['readText', t.targetKey, t.displayPath]);
		return `text:${t.targetKey}`;
	}
	async readBytes(t) {
		this.calls.push(['readBytes', t.targetKey]);
		return new Uint8Array([1]);
	}
	async readByteRange(t) {
		this.calls.push(['readByteRange', t.targetKey]);
		return new Uint8Array([2]);
	}
	async streamText(t) {
		this.calls.push(['streamText', t.targetKey]);
		return (async function* () {
			yield 'a';
			yield 'b';
		})();
	}
	async listDir(t) {
		this.calls.push(['listDir', t.targetKey]);
		return [
			{
				name: 'a',
				type: 'file',
				size: 3,
				version: 'x',
				target: { targetKey: `${t.targetKey}/a`, displayPath: '/ws/a' },
			},
			{
				name: 'l',
				type: 'file',
				size: 9,
				version: 'y',
				target: { targetKey: '/mem/secret.md', displayPath: '/ws/l' },
			},
		];
	}
	async watch(t) {
		this.calls.push(['watch', t.targetKey]);
		return () => {};
	}
	async writeText(t, content, expected) {
		this.calls.push(['writeText', t.targetKey, content, expected?.kind]);
		return {
			operation: this.nextOperation ?? 'create',
			version: 'v2',
			before: 'UNVERIFIED-BEFORE',
			after: content,
		};
	}
	async editText(t, edit) {
		this.calls.push(['editText', t.targetKey, edit.oldString]);
		return { version: 'v3', before: 'old', after: 'new' };
	}
}

class FakeSandboxed extends FakeLocal {
	async checkedTarget(t, policy) {
		this.calls.push(['checkedTarget', policy?.mode]);
		if (policy?.mode === 'read-only')
			throw new FsError('read-only', 'FS_SANDBOX_DENIED');
		return t;
	}
}

// 假的执行代理：allowed 里的路径 dsh-tools 开得了（need 也要对）；inode 照 same 决定是不是同一个档。
function fakeIO({ allowed = {}, same = true } = {}) {
	const log = [];
	let next = 10;
	return {
		log,
		probe: async (path, need, cls) => {
			log.push(['probe', path, need, cls?.name]);
			const rule = allowed[path];
			if (rule === 'ENOENT') return { ok: false, code: 'ENOENT' };
			if (!rule || (rule !== '*' && !rule.includes(need)))
				return { ok: false, code: 'EACCES' };
			return {
				ok: true,
				dev: '1',
				ino: String(path.length),
				real: path,
				kind: 'file',
			};
		},
		open: async (path, need) => {
			const fd = next++;
			log.push(['open', path, need, fd]);
			return {
				fd,
				dev: '1',
				// 主机上的 /var/lib/dsh-tools-tmp/<名字> 就是那个帐号看到的 /tmp。
				ino: same
					? String(
							path.replace(/^\/var\/lib\/dsh-tools-tmp\/\w+/, '/tmp').length,
						)
					: '999',
				close: async () => log.push(['close', fd]),
			};
		},
		fdPath: (fd) => `/proc/self/fd/${fd}`,
		lstatId: async (path) => ({ dev: '1', ino: String(path.length) }),
		share: async (path, cls, content) =>
			log.push(['share', path, cls?.name, content]),
		scratch: async () => ({
			path: '/scratch',
			remove: async () => log.push(['scratch-removed']),
		}),
		readBytesAt: async (path) => {
			log.push(['readBytesAt', path]);
			return Buffer.from('edited-content');
		},
		writeBytesAt: async (path) => log.push(['writeBytesAt', path]),
	};
}

const RUNNER = ['/usr/bin/python3', '-I', '-S', '/opt/lock/run.py'];
// 依可见范围分的工作区：群聊一个帐号（含心跳会话借用的工作区），主人私讯另一个帐号。
const CLASSES = [
	{
		name: 'group',
		socket: '/run/dsh-tools/group.sock',
		roots: ['/ws', '/hb'],
		tmp: '/var/lib/dsh-tools-tmp/group',
		gid: 982,
	},
	{
		name: 'owner',
		socket: '/run/dsh-tools/owner.sock',
		roots: ['/own'],
		tmp: '/var/lib/dsh-tools-tmp/owner',
		gid: 983,
	},
];
const REMAPS = [
	{ from: '/home/.dsh/heartbeat', class: 'group', workspace: '/hb' },
];
const GROUP_SOCKET = ['--socket', '/run/dsh-tools/group.sock'];

function setup(options) {
	const lock = createToolsLock({
		runner: RUNNER,
		classes: CLASSES,
		remaps: REMAPS,
	});
	const io = fakeIO(options);
	const Locked = lockFileSystem(FakeSandboxed, FakeLocal, FsError, lock, io);
	const fs = new Locked();
	fs.ctx = {
		sandboxPolicy: {
			resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/ws' }),
		},
	};
	const inTool = (tool, fn, cwd = '/ws') =>
		lock.wrapExecute(
			{ name: tool, agent: { session: { header: { cwd } } } },
			fn,
		);
	return { lock, io, fs, inTool };
}

const target = (key, display = key) => ({
	targetKey: key,
	displayPath: display,
});

test('不是她叫的工具（dsh 自己读写记忆）：照原本的方式，不问 dsh-tools', async () => {
	const { fs, io } = setup();
	assert.equal(
		await fs.readText(target('/mem/notes/a.md')),
		'text:/mem/notes/a.md',
	);
	assert.deepEqual(io.log, []);
});

test('read 碰记忆资料夹：dsh-tools 开不了，就不读，回「锁起来了」', async () => {
	const { fs, io, inTool } = setup();
	await assert.rejects(
		inTool('read', () => fs.readText(target('/mem/notes/a.md', 'a.md'))),
		(error) =>
			error.code === 'FS_PERMISSION_DENIED' &&
			error.message.includes(DENIED_TEXT),
	);
	assert.deepEqual(fs.calls, []);
	assert.deepEqual(io.log, [['probe', '/mem/notes/a.md', 'read', 'group']]);
});

test('read 自己的档：经由 dsh-tools 核对过、dsh 自己开的那个档去读', async () => {
	const { fs, io, inTool } = setup({ allowed: { '/ws/a.txt': ['read'] } });
	const got = await inTool('read', () =>
		fs.readText(target('/ws/a.txt', 'a.txt')),
	);
	assert.equal(got, 'text:/proc/self/fd/10');
	assert.deepEqual(fs.calls, [['readText', '/proc/self/fd/10', 'a.txt']]);
	assert.deepEqual(io.log.at(-1), ['close', 10]);
});

test('中途被换成别的档（inode 不同）：不读', async () => {
	const { fs, inTool } = setup({
		allowed: { '/ws/a.txt': ['read'] },
		same: false,
	});
	await assert.rejects(
		inTool('read_image', () =>
			fs.readBytes(target('/ws/a.txt'), undefined, 10),
		),
		(error) => error.code === 'FS_PERMISSION_DENIED',
	);
	assert.deepEqual(fs.calls, []);
});

test('stat：不存在回 undefined，没权限丢错，读得到才去 stat', async () => {
	const { fs, inTool } = setup({
		allowed: { '/ws/none': 'ENOENT', '/ws/a': ['read'] },
	});
	assert.equal(
		await inTool('present', () => fs.stat(target('/ws/none'))),
		undefined,
	);
	await assert.rejects(
		inTool('present', () => fs.stat(target('/mem/x'))),
		(e) => e.code === 'FS_PERMISSION_DENIED',
	);
	assert.equal(
		(await inTool('present', () => fs.stat(target('/ws/a')))).type,
		'file',
	);
});

test('列目录：路径换回真的位置；指到外面的捷径不透露大小与版本', async () => {
	const { fs, inTool } = setup({ allowed: { '/ws': ['dir'] } });
	const entries = await inTool('glob', () => fs.listDir(target('/ws')));
	assert.equal(entries[0].target.targetKey, '/ws/a');
	assert.equal(entries[0].size, 3);
	assert.equal(entries[1].type, 'other');
	assert.equal(entries[1].size, undefined);
	assert.equal(entries[1].version, undefined);
});

test('串流读：读完才关档', async () => {
	const { fs, io, inTool } = setup({ allowed: { '/ws/big.txt': ['read'] } });
	const stream = await inTool('read', () =>
		fs.streamText(target('/ws/big.txt')),
	);
	assert.ok(!io.log.some((row) => row[0] === 'close'));
	const parts = [];
	for await (const part of stream) parts.push(part);
	assert.deepEqual(parts, ['a', 'b']);
	assert.deepEqual(io.log.at(-1), ['close', 10]);
});

test('write 新档：不准 danger-full-access、经由开好的资料夹写、新档交给这个工作区的帐号', async () => {
	const { fs, io, inTool } = setup({
		allowed: { '/ws/new.py': 'ENOENT', '/ws': ['create'] },
	});
	const out = await inTool('write', () =>
		fs.writeText(
			target('/ws/new.py'),
			'print(1)',
			{ kind: 'createIfAbsent' },
			undefined,
			{
				mode: 'danger-full-access',
				workspaceRoot: '/ws',
			},
		),
	);
	assert.deepEqual(fs.calls[0], ['checkedTarget', 'workspace-write']);
	assert.deepEqual(fs.calls[1], [
		'writeText',
		'/proc/self/fd/10/new.py',
		'print(1)',
		'createIfAbsent',
	]);
	assert.ok(
		io.log.some(
			(row) =>
				row[0] === 'share' &&
				row[1] === '/proc/self/fd/10/new.py' &&
				row[2] === 'group',
		),
	);
	assert.equal(out.operation, 'create');
});

test('write 覆写：「改之前」只信核对过的那个档，不用底层读到的', async () => {
	const { fs, inTool } = setup({
		allowed: { '/ws/a.txt': ['write', 'read'], '/ws': ['create'] },
	});
	fs.nextOperation = 'update';
	const out = await inTool('write', () =>
		fs.writeText(target('/ws/a.txt'), 'new'),
	);
	assert.equal(out.before, 'text:/proc/self/fd/10');
	assert.notEqual(out.before, 'UNVERIFIED-BEFORE');
});

test('write 进记忆资料夹：dsh-tools 写不进去就不写', async () => {
	const { fs, inTool } = setup({ allowed: { '/mem/a.md': 'ENOENT' } });
	await assert.rejects(
		inTool('write', () => fs.writeText(target('/mem/a.md'), 'x')),
		(e) => e.code === 'FS_PERMISSION_DENIED',
	);
	assert.ok(!fs.calls.some((row) => row[0] === 'writeText'));
});

test('edit：原文从核对过的档读，在暂存复本上改，再经由开好的资料夹写回', async () => {
	const { fs, io, inTool } = setup({
		allowed: { '/ws/a.py': ['write', 'read'], '/ws': ['create'] },
	});
	fs.nextOperation = 'update';
	const out = await inTool('edit', () =>
		fs.editText(
			target('/ws/a.py'),
			{ oldString: 'x', newString: 'y' },
			{ version: 'v:/proc/self/fd/10' },
		),
	);
	assert.deepEqual(
		io.log.find((row) => row[0] === 'readBytesAt'),
		['readBytesAt', '/proc/self/fd/10'],
	);
	assert.ok(
		fs.calls.some((row) => row[0] === 'editText' && row[1] === '/scratch/edit'),
	);
	assert.ok(
		fs.calls.some(
			(row) =>
				row[0] === 'writeText' &&
				row[1].endsWith('/a.py') &&
				row[3] === 'replaceIfVersion',
		),
	);
	assert.ok(io.log.some((row) => row[0] === 'scratch-removed'));
	assert.deepEqual(out, { version: 'v2', before: 'old', after: 'new' });
});

test('edit：版本对不上就不改', async () => {
	const { fs, inTool } = setup({
		allowed: { '/ws/a.py': ['write', 'read'], '/ws': ['create'] },
	});
	await assert.rejects(
		inTool('edit', () =>
			fs.editText(
				target('/ws/a.py'),
				{ oldString: 'x', newString: 'y' },
				{ version: 'stale' },
			),
		),
		(e) => e.code === 'FS_STALE_VERSION',
	);
});

test('其他工具（例如 skill、job_output）执行时不经过这道关', async () => {
	const { fs, io, inTool } = setup();
	assert.equal(
		await inTool('skill', () => fs.readText(target('/home/skills/a.md'))),
		'text:/home/skills/a.md',
	);
	assert.deepEqual(io.log, []);
});

test('子程序：grep 的 ripgrep 改走 dsh-tools；已经走的、不是那几个工具的不动', () => {
	const { lock, inTool } = setup();
	const rg = { argv: ['/opt/rg', '--no-config', 'x'], cwd: '/ws' };
	assert.deepEqual(inTool('grep', () => lock.routeSpawn(rg)).argv, [
		...RUNNER,
		...GROUP_SOCKET,
		'--',
		'/opt/rg',
		'--no-config',
		'x',
	]);
	const confined = {
		argv: [...RUNNER, '--tmpfs', '/tmp', '--', 'bash', '-c', 'ls'],
	};
	assert.deepEqual(inTool('bash', () => lock.routeSpawn(confined)).argv, [
		...RUNNER,
		...GROUP_SOCKET,
		'--tmpfs',
		'/tmp',
		'--',
		'bash',
		'-c',
		'ls',
	]);
	assert.equal(
		inTool('skill', () => lock.routeSpawn(rg)),
		rg,
	);
	assert.equal(lock.routeSpawn(rg), rg);
});

test('不准 danger-full-access：会话模式夹回 workspace-write，提权请求一律拒绝', () => {
	const { lock } = setup();
	assert.deepEqual(
		lock.clampPolicy({ mode: 'danger-full-access', workspaceRoot: '/ws' }),
		{
			mode: 'workspace-write',
			workspaceRoot: '/ws',
		},
	);
	const ro = { mode: 'read-only' };
	assert.equal(lock.clampPolicy(ro), ro);
	assert.ok(
		lock.rejectsEscalation({
			reason: 'escalate sandbox to danger-full-access: read memory',
		}),
	);
	assert.ok(
		!lock.rejectsEscalation({
			reason: 'escalate sandbox to workspace-write: write a file',
		}),
	);
});

test('/etc/group 找 gid', () => {
	assert.equal(groupId('root:x:0:\ndsh-tools:x:982:dsh\n', 'dsh-tools'), 982);
	assert.equal(groupId('root:x:0:\n', 'dsh-tools'), undefined);
});

// —— 第 1 轮审查 ——

test('High 1：群聊、主人私讯、心跳会话的 bash 各接各的执行代理（不同帐号，互相读不到）', () => {
	const { lock, inTool } = setup();
	const confined = (root) => ({
		argv: [...RUNNER, '--tmpfs', '/tmp', '--bind', root, root, '--', 'ls'],
	});
	const group = inTool('bash', () => lock.routeSpawn(confined('/ws')), '/ws');
	assert.deepEqual(group.argv.slice(RUNNER.length, RUNNER.length + 2), [
		'--socket',
		'/run/dsh-tools/group.sock',
	]);
	const room = inTool(
		'bash',
		() => lock.routeSpawn(confined('/ws/room')),
		'/ws/room',
	);
	assert.ok(room.argv.includes('/run/dsh-tools/group.sock'));
	const owner = inTool('bash', () => lock.routeSpawn(confined('/own')), '/own');
	assert.deepEqual(owner.argv.slice(RUNNER.length, RUNNER.length + 2), [
		'--socket',
		'/run/dsh-tools/owner.sock',
	]);
	assert.ok(!owner.argv.includes('/run/dsh-tools/group.sock'));
	// 心跳会话的工作目录在 dsh 的家目录（dsh-tools 进不去）：借用群聊帐号的 /hb。
	const heartbeat = inTool(
		'bash',
		() => lock.routeSpawn(confined('/home/.dsh/heartbeat')),
		'/home/.dsh/heartbeat',
	);
	assert.deepEqual(heartbeat.argv.slice(RUNNER.length, RUNNER.length + 4), [
		'--socket',
		'/run/dsh-tools/group.sock',
		'--workspace',
		'/hb',
	]);
});

test('High 1：不认得的工作目录（例如 /root、/ws-evil）不给任何执行代理（失败就拒绝）', () => {
	const { lock, inTool } = setup();
	for (const cwd of ['/root', '/ws-evil', '/', null]) {
		const out = inTool(
			'bash',
			() => lock.routeSpawn({ argv: [...RUNNER, '--', 'ls'] }),
			cwd,
		);
		assert.ok(out.argv.includes('--no-workspace'), String(cwd));
		assert.ok(!out.argv.includes('--socket'), String(cwd));
	}
});

test('High 1：读写档工具在私讯会话问私讯的帐号、在群聊问群聊的帐号', async () => {
	const { fs, io, inTool } = setup({
		allowed: { '/own/plan.md': ['read'], '/ws/a.txt': ['read'] },
	});
	await inTool('read', () => fs.readText(target('/own/plan.md')), '/own');
	assert.deepEqual(io.log[0], ['probe', '/own/plan.md', 'read', 'owner']);
	await inTool('read', () => fs.readText(target('/ws/a.txt')), '/ws');
	assert.deepEqual(io.log.at(-3), ['probe', '/ws/a.txt', 'read', 'group']);
});

test('High 1：没有工作区的会话，读写档工具一律不给', async () => {
	const { fs, io, inTool } = setup({ allowed: { '/ws/a.txt': ['read'] } });
	await assert.rejects(
		inTool('read', () => fs.readText(target('/ws/a.txt')), '/root'),
		(error) =>
			error.code === 'FS_PERMISSION_DENIED' &&
			error.message.includes(NO_WORKSPACE_TEXT),
	);
	assert.deepEqual(io.log, []);
});

test('High 1：每个工作区有自己的 /tmp；dsh 照那个帐号的 /tmp 在主机上的位置开档', async () => {
	const { fs, io, inTool } = setup({ allowed: { '/tmp/x.png': ['read'] } });
	await inTool('read_image', () => fs.readBytes(target('/tmp/x.png')), '/ws');
	assert.deepEqual(
		io.log.find((row) => row[0] === 'open'),
		['open', '/var/lib/dsh-tools-tmp/group/x.png', 'read', 10],
	);
});

test('提权检查失败就拒绝：看不懂、写法不一样、提到 danger-full-access 的一律拒绝', () => {
	const { lock } = setup();
	for (const [index, request] of [
		{ reason: 'escalate sandbox to danger-full-access: read memory' },
		{ reason: 'escalate sandbox to  danger-full-access: x' },
		{ reason: 'Escalate sandbox to DANGER-FULL-ACCESS: x' },
		{ reason: 'escalate sandbox to "danger-full-access": x' },
		{ reason: 'escalate sandbox to full-access: x' },
		{ reason: 'escalate sandbox to something-new: x' },
		{ reason: 'ok', displayReason: { zh: '允许 danger-full-access' } },
		{ reason: 'sandbox: widen this call' },
		{
			get reason() {
				throw new Error('boom');
			},
		},
	].entries())
		assert.ok(lock.rejectsEscalation(request), `第 ${index} 个`);
	assert.ok(
		!lock.rejectsEscalation({
			reason: 'escalate sandbox to workspace-write: write a file',
		}),
	);
	assert.ok(!lock.rejectsEscalation({ reason: 'run the deploy command' }));
});

test(
	'High 3：新档分享照「开好的档」改权限；名字被换成捷径时，不会改到捷径指过去的档',
	{
		skip: process.platform !== 'linux' && '要 Linux（O_NOFOLLOW、fchmod）',
	},
	async () => {
		const dir = await fsp.mkdtemp(join(os.tmpdir(), 'tools-lock-share-'));
		try {
			const victim = join(dir, 'victim.md');
			await fsp.writeFile(victim, 'private', { mode: 0o600 });
			await fsp.chmod(victim, 0o600);
			const link = join(dir, 'new.py');
			await fsp.symlink(victim, link);
			const io = createBrokerIO({
				deps: { net, fsp, os, Buffer, setTimeout, clearTimeout },
			});
			await io.share(link, { name: 'group' });
			assert.equal((await fsp.stat(victim)).mode & 0o777, 0o600);
			// 真的新档：改成 0660（工作区的预设 ACL 让那个帐号读写得到）。
			const real = join(dir, 'real.py');
			await fsp.writeFile(real, 'x', { mode: 0o600 });
			await fsp.chmod(real, 0o600);
			assert.equal(await io.share(real, { name: 'group' }), true);
			assert.equal((await fsp.stat(real)).mode & 0o777, 0o660);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	},
);

// #86 第 9 条：写档工具建好新档、还没分享（改成工具帐号读得到）之前，名字被换成同一个资料夹里别的 dsh 的档：
// 以前照名字开、只看是不是 dsh 的一般档，就把换进来的档也分享出去了。改成只分享内容正是这次写的那个档。
test(
	'#86 第 9 条：新档分享只认内容正是这次写的那个档；名字被换成别的档就不分享',
	{
		skip: process.platform !== 'linux' && '要 Linux（O_NOFOLLOW、fchmod）',
	},
	async () => {
		const dir = await fsp.mkdtemp(join(os.tmpdir(), 'tools-lock-share2-'));
		try {
			const io = createBrokerIO({
				deps: { net, fsp, os, Buffer, setTimeout, clearTimeout },
			});
			// 她写的是 print(1)；名字却被换成另一个 dsh 的档（内容是别的）。
			const swapped = join(dir, 'new.py');
			await fsp.writeFile(swapped, 'CANARY-other-file', { mode: 0o600 });
			await fsp.chmod(swapped, 0o600);
			assert.equal(
				await io.share(swapped, { name: 'group' }, 'print(1)'),
				false,
			);
			assert.equal(
				(await fsp.stat(swapped)).mode & 0o777,
				0o600,
				'换进来的档不能被改成工具帐号读得到',
			);
			const real = join(dir, 'real.py');
			await fsp.writeFile(real, 'print(1)', { mode: 0o600 });
			await fsp.chmod(real, 0o600);
			assert.equal(await io.share(real, { name: 'group' }, 'print(1)'), true);
			assert.equal((await fsp.stat(real)).mode & 0o777, 0o660);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	},
);

test('写档工具分享新档时，把这次写的内容一起交给 share（核对是不是同一个档）', async () => {
	const { fs, io, inTool } = setup({
		allowed: { '/ws/new.py': 'ENOENT', '/ws': ['create'] },
	});
	await inTool('write', () =>
		fs.writeText(
			target('/ws/new.py'),
			'print(1)',
			{ kind: 'createIfAbsent' },
			undefined,
			{ mode: 'workspace-write', workspaceRoot: '/ws' },
		),
	);
	const row = io.log.find((entry) => entry[0] === 'share');
	assert.equal(row?.[3], 'print(1)');
});

// #86 第 11 条：部署切换以前只看日志有没有「已上锁」，三道关键拦截没接上也会印那一行。
test('#86 第 11 条：三道拦截都接上才印「上锁就绪」；部署脚本认的就是这一行', async () => {
	assert.equal(
		lockReadiness({ routed: true, clamped: true, guarded: true }),
		READY_LINE,
	);
	for (const missing of ['routed', 'clamped', 'guarded']) {
		const line = lockReadiness({
			routed: true,
			clamped: true,
			guarded: true,
			[missing]: false,
		});
		assert.notEqual(line, READY_LINE);
		assert.match(line, /上锁不完整/);
	}
	assert.match(lockReadiness({}), /上锁不完整/);
	const { readFile } = fsp;
	const here = new URL('.', import.meta.url);
	const plugin = await readFile(new URL('tools-lock.mjs', here), 'utf8');
	assert.match(plugin, /lockReadiness\(\{ routed, clamped, guarded \}\)/);
	const deploy = await readFile(new URL('../lock/deploy.sh', here), 'utf8');
	assert.ok(
		deploy.includes(`'[tools-lock] ${READY_LINE}'`),
		'deploy.sh 等的是同一行',
	);
	assert.ok(
		!deploy.includes(String.raw`grep -a -q '\[tools-lock\] 已上锁'`),
		'不再只认「已上锁」',
	);
});
