// 日记本上锁（核心逻辑，不直接依赖 DSH 宿主，方便本机测试）。
//
// 她的「操作电脑」工具改用权限比较小的 dsh-tools 帐号：
// - bash（还有搜寻 glob／grep 用的 ripgrep、workflow 的 node 子程序）由 sandbox-local 的 runnerCommand
//   交给 dsh-tools 的执行代理（broker.py），在那个帐号底下跑；记忆、私讯、人物卡、日记、原文帐本、金钥
//   所在的资料夹，那个帐号的权限根本打不开（核心层挡，不是程式里比对路径）。
// - 读写档工具（read、write、edit、read_image、present……）是在 dsh 程序里直接读写的，没办法换帐号；
//   改成每一次都先请 dsh-tools 帐号去开同一个位置，它开得了、而且 dsh 自己开到的是同一个档（装置号与
//   inode 都一样），才经由那个已经开好的档读写。它开不了就不给。
// - 只管「她叫的工具」：记忆、背景整理、/記憶、附件、会话这些是 dsh 自己在读写，不经过这里。
// - 不准提权到 danger-full-access（那条路会直接用 dsh 的权限跑 bash，绕过上面所有安排）。
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path/posix';

// 读写档的工具：执行期间的 ctx.fs 操作都要先过 dsh-tools 这一关。
export const FS_TOOLS = [
	'read',
	'write',
	'edit',
	'read_image',
	'glob',
	'grep',
	'present',
	'str_replace_editor',
	'working_directory',
];
// 这些工具执行期间开的子程序，没有走 dsh-tools 的就改走（glob／grep 的 ripgrep 本来直接用 dsh 跑）。
export const ROUTE_TOOLS = ['glob', 'grep', 'bash', 'workflow', 'run_code'];

const DANGER = 'danger-full-access';

export const DENIED_TEXT =
	'工具帳號（dsh-tools）沒有權限打開這個位置：記憶、私訊、人物卡、日記、原文帳本、金鑰這些私人資料都鎖起來了。要想起以前的事用 chat_search／chat_open。';

export function createToolsLock({
	runner,
	fsTools = FS_TOOLS,
	routeTools = ROUTE_TOOLS,
} = {}) {
	if (!Array.isArray(runner) || runner.length === 0)
		throw new Error('tools-lock：runner 要是非空的指令阵列');
	const scope = new AsyncLocalStorage();
	const fsSet = new Set(fsTools);
	const routeSet = new Set(routeTools);
	const startsWithRunner = (argv) =>
		Array.isArray(argv) &&
		argv.length >= runner.length &&
		runner.every((part, i) => argv[i] === part);
	return {
		scope,
		// tools/execute 的包装：这一次工具执行（含 await 之后）都带着工具名。
		wrapExecute(exec, next) {
			return scope.run({ tool: String(exec?.name ?? '') }, next);
		},
		tool() {
			return scope.getStore()?.tool;
		},
		fenced() {
			const tool = scope.getStore()?.tool;
			return tool !== undefined && fsSet.has(tool);
		},
		// 子程序：工具执行期间、还没走 dsh-tools 的，前面接上执行代理（没有沙盒参数＝只读）。
		routeSpawn(request) {
			const tool = scope.getStore()?.tool;
			if (tool === undefined || !routeSet.has(tool)) return request;
			if (!request || !Array.isArray(request.argv)) return request;
			if (startsWithRunner(request.argv)) return request;
			return { ...request, argv: [...runner, '--', ...request.argv] };
		},
		startsWithRunner,
		// 会话层级的模式：danger-full-access 一律当成 workspace-write。
		clampPolicy(policy) {
			if (policy && policy.mode === DANGER)
				return { ...policy, mode: 'workspace-write' };
			return policy;
		},
		// 提权：要升到 danger-full-access 的一律拒绝（其他照原本的流程问）。
		rejectsEscalation(request) {
			return new RegExp(`escalate sandbox to ${DANGER}\\b`).test(
				String(request?.reason ?? ''),
			);
		},
	};
}

const sameFile = (a, b) =>
	String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);

// 把 Base（DSH 的 SandboxedFileSystem）包成上锁的版本。
//   LocalBase：DSH 的 LocalFileSystem（绕过 SandboxedFileSystem 对 displayPath 的重新解析）。
//   FsError：DSH 的错误类别。
//   io：{ probe(path, need), open(path, need), fdPath(fd), share(path), scratch(), readBytesAt(path), writeBytesAt(path, data), lstatId(path) }
//     probe：请 dsh-tools 帐号开那个位置，回 { ok, dev, ino, real, code }。
//     open：dsh 自己开（回 { fd, dev, ino, close() }）。
export function lockFileSystem(Base, LocalBase, FsError, lock, io) {
	const deny = (display, code) => {
		if (code === 'ENOENT')
			return new FsError(`cannot open "${display}": not found`, 'FS_NOT_FOUND');
		if (code === 'ENOTDIR')
			return new FsError(
				`cannot open "${display}": a parent path segment is not a directory`,
				'FS_NOT_FOUND',
			);
		return new FsError(
			`cannot open "${display}": ${DENIED_TEXT}`,
			'FS_PERMISSION_DENIED',
		);
	};
	const display = (target) =>
		String(target?.displayPath ?? target?.targetKey ?? '');

	return class LockedFileSystem extends Base {
		// 请 dsh-tools 开 path（need：read、dir、lstat、write、create），再由 dsh 开同一个档、比对是不是同一个。
		async lockedOpen(path, need, shown) {
			const probe = await io.probe(String(path), need);
			if (!probe?.ok) throw deny(shown, probe?.code);
			let handle;
			try {
				handle = await io.open(probe.real, need);
			} catch (error) {
				throw deny(shown, error?.code);
			}
			if (!sameFile(handle, probe)) {
				await handle.close();
				throw deny(shown, 'ECHANGED');
			}
			return { probe, handle };
		}

		async withLocked(target, need, op, missing) {
			if (!lock.fenced()) return undefined;
			const shown = display(target);
			let opened;
			try {
				opened = await this.lockedOpen(target.targetKey, need, shown);
			} catch (error) {
				if (missing && error?.code === 'FS_NOT_FOUND')
					return { value: missing() };
				throw error;
			}
			try {
				const via = {
					targetKey: io.fdPath(opened.handle.fd),
					displayPath: target.displayPath,
				};
				return { value: await op(via, opened.probe) };
			} finally {
				await opened.handle.close();
			}
		}

		async stat(target, signal) {
			const got = await this.withLocked(
				target,
				'read',
				(via) => super.stat(via, signal),
				() => undefined,
			);
			return got ? got.value : super.stat(target, signal);
		}

		async lstat(path, opts, signal) {
			if (!lock.fenced()) return super.lstat(path, opts, signal);
			const shown = String(path);
			const abs = isAbsolute(shown)
				? resolve(shown)
				: resolve(String(opts?.cwd ?? this.config?.cwd ?? '.'), shown);
			const probe = await io.probe(abs, 'lstat');
			if (!probe?.ok) {
				if (probe?.code === 'ENOENT') return undefined;
				throw deny(shown, probe?.code);
			}
			const info = await super.lstat(path, opts, signal);
			const after = await io.lstatId(abs).catch(() => undefined);
			if (!after || !sameFile(after, probe)) throw deny(shown, 'ECHANGED');
			return info;
		}

		async readText(target, signal) {
			const got = await this.withLocked(target, 'read', (via) =>
				super.readText(via, signal),
			);
			return got ? got.value : super.readText(target, signal);
		}

		async readBytes(target, signal, maxBytes) {
			const got = await this.withLocked(target, 'read', (via) =>
				super.readBytes(via, signal, maxBytes),
			);
			return got ? got.value : super.readBytes(target, signal, maxBytes);
		}

		async readByteRange(target, range, signal) {
			const got = await this.withLocked(target, 'read', (via) =>
				super.readByteRange(via, range, signal),
			);
			return got ? got.value : super.readByteRange(target, range, signal);
		}

		// 串流是之后才读：开好的档要等读完（或中途放弃）才关。
		async streamText(target, signal) {
			if (!lock.fenced()) return super.streamText(target, signal);
			const opened = await this.lockedOpen(
				target.targetKey,
				'read',
				display(target),
			);
			let iterable;
			try {
				iterable = await super.streamText(
					{
						targetKey: io.fdPath(opened.handle.fd),
						displayPath: target.displayPath,
					},
					signal,
				);
			} catch (error) {
				await opened.handle.close();
				throw error;
			}
			return (async function* () {
				try {
					yield* iterable;
				} finally {
					await opened.handle.close();
				}
			})();
		}

		async listDir(target, signal) {
			const got = await this.withLocked(target, 'dir', async (via, probe) => {
				const prefix = `${probe.real.replace(/\/+$/, '')}/`;
				const entries = await super.listDir(via, signal);
				return entries.map((entry) => {
					let key = String(entry.target?.targetKey ?? '');
					if (key.startsWith(`${via.targetKey}/`))
						key = prefix + key.slice(via.targetKey.length + 1);
					const fixed = {
						...entry,
						target: { ...entry.target, targetKey: key },
					};
					// 子项是指到外面的捷径：不透露那边的大小与版本。
					if (!key.startsWith(prefix)) {
						delete fixed.size;
						delete fixed.version;
						fixed.type = 'other';
					}
					return fixed;
				});
			});
			return got ? got.value : super.listDir(target, signal);
		}

		async watch(target, changed, signal) {
			if (lock.fenced()) {
				const opened = await this.lockedOpen(
					target.targetKey,
					'read',
					display(target),
				);
				await opened.handle.close();
			}
			return super.watch(target, changed, signal);
		}

		// 写：先过 DSH 自己的工作目录围栏（不准 danger-full-access），再确认 dsh-tools 能写那个资料夹，
		// 经由已经开好的资料夹写进去。diff 用的「改之前」只信核对过的那个档。
		async writeText(target, content, expected, signal, sandboxPolicy) {
			if (!lock.fenced())
				return super.writeText(
					target,
					content,
					expected,
					signal,
					sandboxPolicy,
				);
			const policy = lock.clampPolicy(
				sandboxPolicy ?? this.ctx?.sandboxPolicy?.resolve?.(),
			);
			const fresh = await this.checkedTarget(target, policy);
			return this.lockedWrite(
				fresh,
				display(target),
				content,
				expected,
				signal,
			);
		}

		async lockedWrite(fresh, shown, content, expected, signal) {
			const key = String(fresh.targetKey);
			let verifiedBefore = null;
			const existing = await io.probe(key, 'write');
			if (existing?.ok) {
				const file = await this.lockedOpen(key, 'read', shown);
				try {
					verifiedBefore = await LocalBase.prototype.readText.call(
						this,
						{ targetKey: io.fdPath(file.handle.fd), displayPath: shown },
						signal,
					);
				} catch {
					verifiedBefore = null;
				} finally {
					await file.handle.close();
				}
			} else if (existing?.code !== 'ENOENT') throw deny(shown, existing?.code);
			const dir = await this.lockedOpen(dirname(key), 'create', shown);
			try {
				const via = join(io.fdPath(dir.handle.fd), basename(key));
				const out = await LocalBase.prototype.writeText.call(
					this,
					{ targetKey: via, displayPath: shown },
					content,
					expected,
					signal,
				);
				if (out?.operation === 'create') await io.share(via);
				return {
					...out,
					before: out?.before == null ? out?.before : verifiedBefore,
				};
			} finally {
				await dir.handle.close();
			}
		}

		// 改：原文从核对过的那个档读，在 dsh 自己的暂存资料夹里照 DSH 的规则替换一次，再原子写回。
		async editText(target, edit, expected, signal, sandboxPolicy) {
			if (!lock.fenced())
				return super.editText(target, edit, expected, signal, sandboxPolicy);
			const shown = display(target);
			const policy = lock.clampPolicy(
				sandboxPolicy ?? this.ctx?.sandboxPolicy?.resolve?.(),
			);
			const fresh = await this.checkedTarget(target, policy);
			const key = String(fresh.targetKey);
			const writable = await io.probe(key, 'write');
			if (!writable?.ok) {
				if (writable?.code === 'ENOENT')
					throw new FsError(
						`cannot edit "${shown}": file changed since it was read`,
						'FS_STALE_VERSION',
					);
				throw deny(shown, writable?.code);
			}
			const file = await this.lockedOpen(key, 'read', shown);
			const scratch = await io.scratch();
			try {
				const via = {
					targetKey: io.fdPath(file.handle.fd),
					displayPath: shown,
				};
				const info = await LocalBase.prototype.stat.call(this, via, signal);
				if (!info || info.type !== 'file')
					throw new FsError(
						`cannot edit "${shown}": not a regular file`,
						'FS_NOT_REGULAR_FILE',
					);
				if (expected && info.version !== expected.version)
					throw new FsError(
						`cannot edit "${shown}": file changed since it was read`,
						'FS_STALE_VERSION',
					);
				const copy = join(scratch.path, 'edit');
				await io.writeBytesAt(copy, await io.readBytesAt(via.targetKey));
				const result = await LocalBase.prototype.editText.call(
					this,
					{ targetKey: copy, displayPath: shown },
					edit,
					undefined,
					signal,
				);
				const edited = (await io.readBytesAt(copy)).toString('utf8');
				const written = await this.lockedWrite(
					fresh,
					shown,
					edited,
					{ kind: 'replaceIfVersion', version: info.version },
					signal,
				);
				return {
					version: written.version,
					before: result.before,
					after: result.after,
				};
			} finally {
				await scratch.remove();
				await file.handle.close();
			}
		}
	};
}

// 真的 IO：经由 unix socket 请 dsh-tools 的执行代理开档；dsh 自己开档、比对。只在 Linux 上用。
export function createBrokerIO({ socket, toolsGid, timeoutMs = 5000, deps }) {
	const { net, fsp, os, Buffer, setTimeout, clearTimeout } = deps;
	const O_PATH = 0o10000000;
	const flagsFor = (need) => {
		const c = fsp.constants ?? {};
		if (need === 'dir' || need === 'create') return c.O_RDONLY | c.O_DIRECTORY;
		if (need === 'lstat') return O_PATH | c.O_NOFOLLOW;
		return c.O_RDONLY | c.O_NONBLOCK | c.O_NOCTTY;
	};
	const ask = (body) =>
		new Promise((done) => {
			const payload = Buffer.from(JSON.stringify(body), 'utf8');
			const head = Buffer.alloc(8);
			head.write('DSHT', 0, 'ascii');
			head.writeUInt32BE(payload.length, 4);
			let reply = Buffer.alloc(0);
			let settled = false;
			const finish = (value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				conn.destroy();
				done(value);
			};
			const conn = net.createConnection(socket);
			const timer = setTimeout(
				() => finish({ ok: false, code: 'EBROKER' }),
				timeoutMs,
			);
			conn.on('connect', () => conn.end(Buffer.concat([head, payload])));
			conn.on('data', (chunk) => {
				reply = Buffer.concat([reply, chunk]);
				const end = reply.indexOf(10);
				if (end < 0) return;
				try {
					const parsed = JSON.parse(reply.subarray(0, end).toString('utf8'));
					finish(
						parsed && typeof parsed === 'object'
							? parsed
							: { ok: false, code: 'EBROKER' },
					);
				} catch {
					finish({ ok: false, code: 'EBROKER' });
				}
			});
			conn.on('error', () => finish({ ok: false, code: 'EBROKER' }));
			conn.on('close', () => finish({ ok: false, code: 'EBROKER' }));
		});
	return {
		probe: (path, need) => ask({ op: 'open', path, need }),
		async open(path, need) {
			const handle = await fsp.open(path, flagsFor(need));
			try {
				const info = await handle.stat({ bigint: true });
				return {
					fd: handle.fd,
					dev: String(info.dev),
					ino: String(info.ino),
					close: () => handle.close().catch(() => {}),
				};
			} catch (error) {
				await handle.close().catch(() => {});
				throw error;
			}
		},
		fdPath: (fd) => `/proc/self/fd/${fd}`,
		async lstatId(path) {
			const info = await fsp.lstat(path, { bigint: true });
			return { dev: String(info.dev), ino: String(info.ino) };
		},
		// 她用写档工具新建的档：交给 dsh-tools 群组、0660，bash 那边才读得到、改得了。
		async share(path) {
			if (Number.isInteger(toolsGid))
				await fsp.chown(path, -1, toolsGid).catch(() => {});
			await fsp.chmod(path, 0o660).catch(() => {});
		},
		async scratch() {
			const path = await fsp.mkdtemp(`${os.tmpdir()}/dsh-tools-lock-`);
			return {
				path,
				remove: () => fsp.rm(path, { recursive: true, force: true }),
			};
		},
		readBytesAt: (path) => fsp.readFile(path),
		writeBytesAt: (path, data) => fsp.writeFile(path, data, { mode: 0o600 }),
	};
}

// /etc/group 里某个群组的 gid（找不到回 undefined）。
export function groupId(text, name) {
	for (const line of String(text).split('\n')) {
		const [group, , gid] = line.split(':');
		if (group === name && /^\d+$/.test(gid ?? '')) return Number(gid);
	}
	return undefined;
}
