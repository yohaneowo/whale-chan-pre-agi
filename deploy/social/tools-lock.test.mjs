// 日记本上锁的核心逻辑（tools-lock-core.mjs）：用假的宿主类别与假的 dsh-tools 执行代理测。
// 真的帐号、权限与 DSH 宿主在 VM 沙盒测（deploy/lock/lock-sandbox.sh）。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import {
	DENIED_TEXT,
	createToolsLock,
	groupId,
	lockFileSystem,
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
		probe: async (path, need) => {
			log.push(['probe', path, need]);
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
				ino: same ? String(path.length) : '999',
				close: async () => log.push(['close', fd]),
			};
		},
		fdPath: (fd) => `/proc/self/fd/${fd}`,
		lstatId: async (path) => ({ dev: '1', ino: String(path.length) }),
		share: async (path) => log.push(['share', path]),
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

const RUNNER = [
	'/usr/bin/python3',
	'-I',
	'-S',
	'/opt/lock/run.py',
	'--socket',
	'/run/t.sock',
];

function setup(options) {
	const lock = createToolsLock({ runner: RUNNER });
	const io = fakeIO(options);
	const Locked = lockFileSystem(FakeSandboxed, FakeLocal, FsError, lock, io);
	const fs = new Locked();
	fs.ctx = {
		sandboxPolicy: {
			resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/ws' }),
		},
	};
	const inTool = (tool, fn) => lock.wrapExecute({ name: tool }, fn);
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
	assert.deepEqual(io.log, [['probe', '/mem/notes/a.md', 'read']]);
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

test('write 新档：不准 danger-full-access、经由开好的资料夹写、新档交给 dsh-tools 群组', async () => {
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
			(row) => row[0] === 'share' && row[1] === '/proc/self/fd/10/new.py',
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
		'--',
		'/opt/rg',
		'--no-config',
		'x',
	]);
	const confined = {
		argv: [...RUNNER, '--tmpfs', '/tmp', '--', 'bash', '-c', 'ls'],
	};
	assert.equal(
		inTool('bash', () => lock.routeSpawn(confined)),
		confined,
	);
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
