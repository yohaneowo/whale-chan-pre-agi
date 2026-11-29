// 日记本上锁（核心逻辑，不直接依赖 DSH 宿主，方便本机测试）。
//
// 她的「操作电脑」工具改用权限比较小的帐号，而且依会话的可见范围分开（第 1 轮审查 High 1）：
// - 群聊（所有服务器的频道、画室，还有借用 /srv/dsh/heartbeat 的心跳会话）用 dsh-tools 帐号，工作区 /srv/dsh/discord；
//   主人私讯用 dsh-tools-owner 帐号，工作区 /srv/dsh/owner。两个帐号互相打不开对方的工作区，也各有自己的 /tmp
//   （主机上在 /var/lib/dsh-tools-tmp/<名字>，执行代理里看起来是 /tmp）。记忆、私讯、人物卡、日记、原文帐本、金钥
//   所在的资料夹，两个帐号都打不开（核心层挡，不是程式里比对路径）。
// - 哪个会话用哪个帐号，只看宿主记下的会话工作目录（session.header.cwd），不看模型给的参数；认不得的一律不给。
// - bash（还有搜寻 glob／grep 用的 ripgrep、workflow 的 node 子程序）由 sandbox-local 的 runnerCommand 交给那个帐号的
//   执行代理（broker.py）；runnerCommand 本身不带 socket，这里在工具执行期间接上，没接上的 run.py 一律拒绝。
// - 读写档工具（read、write、edit、read_image、present……）是在 dsh 程序里直接读写的，没办法换帐号；
//   改成每一次都先请那个帐号去开同一个位置，它开得了、而且 dsh 自己开到的是同一个档（装置号与
//   inode 都一样），才经由那个已经开好的档读写。它开不了就不给。
// - 只管「她叫的工具」：记忆、背景整理、/記憶、附件、会话这些是 dsh 自己在读写，不经过这里。
// - 不准提权到 danger-full-access（那条路会直接用 dsh 的权限跑 bash，绕过上面所有安排）；看不懂的提权请求一律拒绝。
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path/posix';
import process from 'node:process';

// 读写档的工具：执行期间的 ctx.fs 操作都要先过执行代理这一关。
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
// 提权只放行这几种目标（照原本的流程问）；看不懂的一律拒绝。
const SAFE_ESCALATIONS = new Set(['workspace-write']);

export const DENIED_TEXT =
	'工具帳號沒有權限打開這個位置：記憶、私訊、人物卡、日記、原文帳本、金鑰這些私人資料都鎖起來了，別的聊天的工作區也打不開。要想起以前的事用 chat_search／chat_open。';
export const NO_WORKSPACE_TEXT =
	'這個會話沒有可以用的工具工作區（只有群聊、主人私訊、心跳會話有），所以讀寫檔與 bash 都不能用。';

const inside = (path, root) =>
	path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);

// 会话工作目录 → 哪一个工作区（帐号）。classes：[{ name, socket, roots, tmp, gid }]；
// remaps：[{ from, class, workspace }]（工作目录在帐号进不去的地方，例如心跳会话，改借那个工作区底下的一个目录）。
export function workspaceClassifier(classes = [], remaps = []) {
	const byName = new Map(classes.map((cls) => [cls.name, cls]));
	const absolute = (path) =>
		typeof path === 'string' &&
		isAbsolute(path) &&
		resolve(path) === path &&
		path !== '/';
	for (const cls of classes)
		if (
			!cls?.name ||
			!cls.socket ||
			!Array.isArray(cls.roots) ||
			!cls.roots.length ||
			!cls.roots.every(absolute) ||
			(cls.tmp !== undefined && !absolute(cls.tmp))
		)
			throw new Error(`tools-lock：工作区 ${cls?.name ?? '?'} 的设定不完整`);
	for (const remap of remaps) {
		const cls = byName.get(remap?.class);
		if (
			!cls ||
			!absolute(remap.from) ||
			!absolute(remap.workspace) ||
			!cls.roots.some((root) => inside(remap.workspace, root))
		)
			throw new Error(
				'tools-lock：remaps 的设定不完整（workspace 要在那个工作区里）',
			);
	}
	return (cwd) => {
		if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
		const path = resolve(cwd);
		for (const cls of classes)
			if (cls.roots.some((root) => inside(path, root))) return { cls };
		for (const remap of remaps)
			if (inside(path, remap.from))
				return { cls: byName.get(remap.class), workspace: remap.workspace };
		return undefined;
	};
}

export function createToolsLock({
	runner,
	classes = [],
	remaps = [],
	fsTools = FS_TOOLS,
	routeTools = ROUTE_TOOLS,
} = {}) {
	if (!Array.isArray(runner) || runner.length === 0)
		throw new Error('tools-lock：runner 要是非空的指令阵列');
	if (runner.includes('--socket'))
		throw new Error('tools-lock：runner 不能自己带 --socket（要照会话决定）');
	const classify = workspaceClassifier(classes, remaps);
	const scope = new AsyncLocalStorage();
	const fsSet = new Set(fsTools);
	const routeSet = new Set(routeTools);
	const startsWithRunner = (argv) =>
		Array.isArray(argv) &&
		argv.length >= runner.length &&
		runner.every((part, i) => argv[i] === part);
	return {
		scope,
		classify,
		// tools/execute 的包装：这一次工具执行（含 await 之后）都带着工具名与会话的工作区。
		wrapExecute(exec, next) {
			let cwd;
			try {
				cwd = exec?.agent?.session?.header?.cwd;
			} catch {
				cwd = undefined;
			}
			const place = classify(cwd);
			return scope.run(
				{
					tool: String(exec?.name ?? ''),
					cls: place?.cls,
					workspace: place?.workspace,
				},
				next,
			);
		},
		tool() {
			return scope.getStore()?.tool;
		},
		current() {
			return scope.getStore();
		},
		fenced() {
			const tool = scope.getStore()?.tool;
			return tool !== undefined && fsSet.has(tool);
		},
		// 子程序：工具执行期间的，接上这个会话的执行代理（还没走的前面接上；没有沙盒参数＝只读）。
		// 会话没有工作区就接「--no-workspace」，run.py 看到就拒绝；不在工具执行期间的原样交出去，
		// run.py 没有 --socket 也一律拒绝（失败就拒绝）。
		routeSpawn(request) {
			const store = scope.getStore();
			if (!store || !request || !Array.isArray(request.argv)) return request;
			const confined = startsWithRunner(request.argv);
			if (!confined && !routeSet.has(store.tool)) return request;
			const rest = confined
				? request.argv.slice(runner.length)
				: ['--', ...request.argv];
			const head = store.cls
				? [
						'--socket',
						store.cls.socket,
						...(store.workspace ? ['--workspace', store.workspace] : []),
					]
				: ['--no-workspace'];
			return { ...request, argv: [...runner, ...head, ...rest] };
		},
		startsWithRunner,
		// 会话层级的模式：danger-full-access 一律当成 workspace-write。
		clampPolicy(policy) {
			if (policy && policy.mode === DANGER)
				return { ...policy, mode: 'workspace-write' };
			return policy;
		},
		// 提权：失败就拒绝。提到 danger-full-access、看起来跟沙盒或权限有关却看不懂目标、或读请求本身就出错的，
		// 一律拒绝；只有「escalate sandbox to workspace-write: …」这种看得懂又安全的，才照原本的流程问。
		rejectsEscalation(request) {
			try {
				const reason = String(request?.reason ?? '');
				const shown = [
					request?.displayReason?.en,
					request?.displayReason?.zh,
					request?.toolName,
				]
					.filter((part) => part !== undefined && part !== null)
					.map(String);
				const text = [reason, ...shown].join('\n');
				if (/danger[\s_-]*full[\s_-]*access/i.test(text)) return true;
				if (!/sandbox|escalat|沙盒|提[權权]|[權权]限/i.test(text)) return false;
				const asked = /^escalate sandbox to ([a-z-]+): /.exec(reason);
				return !(asked && SAFE_ESCALATIONS.has(asked[1]));
			} catch {
				return true;
			}
		},
	};
}

const sameFile = (a, b) =>
	String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);

// 把 Base（DSH 的 SandboxedFileSystem）包成上锁的版本。
//   LocalBase：DSH 的 LocalFileSystem（绕过 SandboxedFileSystem 对 displayPath 的重新解析）。
//   FsError：DSH 的错误类别。
//   io：{ probe(path, need, cls), open(path, need), fdPath(fd), share(path, cls), scratch(), readBytesAt(path), writeBytesAt(path, data), lstatId(path) }
//     probe：请这个会话的帐号（cls）开那个位置，回 { ok, dev, ino, real, code }（real 是那个帐号看到的路径）。
//     open：dsh 自己开（回 { fd, dev, ino, close() }）。那个帐号的 /tmp 在主机上是 cls.tmp，dsh 照那里开。
export function lockFileSystem(Base, LocalBase, FsError, lock, io) {
	const deny = (display, code) => {
		if (code === 'ENOWORKSPACE')
			return new FsError(
				`cannot open "${display}": ${NO_WORKSPACE_TEXT}`,
				'FS_PERMISSION_DENIED',
			);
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
	// 这一次工具执行的工作区（帐号）；没有就不给。
	const place = (shown) => {
		const cls = lock.current()?.cls;
		if (!cls) throw deny(shown, 'ENOWORKSPACE');
		return cls;
	};
	// 那个帐号看到的 /tmp/…，在主机上是 cls.tmp/…（各工作区有自己的 /tmp）。
	const onHost = (cls, path) => {
		const text = String(path);
		if (!cls.tmp) return text;
		if (text === '/tmp') return cls.tmp;
		if (text.startsWith('/tmp/')) return cls.tmp + text.slice(4);
		return text;
	};

	return class LockedFileSystem extends Base {
		// 请这个会话的帐号开 path（need：read、dir、lstat、write、create），再由 dsh 开同一个档、比对是不是同一个。
		async lockedOpen(path, need, shown) {
			const cls = place(shown);
			const probe = await io.probe(String(path), need, cls);
			if (!probe?.ok) throw deny(shown, probe?.code);
			let handle;
			try {
				handle = await io.open(onHost(cls, probe.real), need);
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
			const cls = place(shown);
			const probe = await io.probe(abs, 'lstat', cls);
			if (!probe?.ok) {
				if (probe?.code === 'ENOENT') return undefined;
				throw deny(shown, probe?.code);
			}
			const info = await super.lstat(onHost(cls, abs), opts, signal);
			const after = await io.lstatId(onHost(cls, abs)).catch(() => undefined);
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
			const cls = place(shown);
			let verifiedBefore = null;
			const existing = await io.probe(key, 'write', cls);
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
				// 新档（DSH 建成 0600）：经由开好的档改成那个帐号读写得到（不照路径改，名字随时可能被换掉）。
				// #86 第 9 条：建好到分享之间名字可能被换成同一个资料夹里别的档，所以只分享内容正是这次写的那个档。
				if (out?.operation === 'create') await io.share(via, cls, content);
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
			const writable = await io.probe(key, 'write', place(shown));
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

// 真的 IO：经由 unix socket 请这个会话的帐号的执行代理开档；dsh 自己开档、比对。只在 Linux 上用。
export function createBrokerIO({ timeoutMs = 5000, deps }) {
	const { net, fsp, os, Buffer, setTimeout, clearTimeout } = deps;
	const O_PATH = 0o10000000;
	const c = () => fsp.constants ?? {};
	const flagsFor = (need) => {
		if (need === 'dir' || need === 'create')
			return c().O_RDONLY | c().O_DIRECTORY;
		if (need === 'lstat') return O_PATH | c().O_NOFOLLOW;
		return c().O_RDONLY | c().O_NONBLOCK | c().O_NOCTTY;
	};
	const ask = (socket, body) =>
		new Promise((done) => {
			if (typeof socket !== 'string' || !socket) {
				done({ ok: false, code: 'ENOWORKSPACE' });
				return;
			}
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
		probe: (path, need, cls) => ask(cls?.socket, { op: 'open', path, need }),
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
		// 她用写档工具新建的档（DSH 建成 0600）：改成那个帐号读写得到。第 1 轮审查 High 3：不照路径改——
		// 先开那个名字（不跟随捷径），确认是 dsh 自己建的一般档、只有一个名字，再对开好的档 fchown／fchmod。
		// 名字被换成捷径或别人的档就不改（回 false）。工作区有预设 ACL，0660 就让那个帐号读写得到。
		// #86 第 9 条：给了 content（这次写进去的字）就再核对开到的档内容正是它——建好到分享之间，名字被换成
		// 同一个资料夹里别的 dsh 的档（大小、内容不一样），就不改。
		async share(path, cls, content) {
			let handle;
			try {
				handle = await fsp.open(
					path,
					c().O_RDONLY | c().O_NOFOLLOW | c().O_NONBLOCK | c().O_NOCTTY,
				);
			} catch {
				return false;
			}
			try {
				const info = await handle.stat();
				const uid =
					typeof process.getuid === 'function' ? process.getuid() : info.uid;
				if (!info.isFile() || info.nlink !== 1 || info.uid !== uid)
					return false;
				if (content !== undefined) {
					const want = Buffer.from(String(content), 'utf8');
					if (info.size !== want.length) return false;
					const got = Buffer.alloc(want.length);
					let at = 0;
					while (at < got.length) {
						const { bytesRead } = await handle.read(
							got,
							at,
							got.length - at,
							at,
						);
						if (!bytesRead) break;
						at += bytesRead;
					}
					if (at !== want.length || !got.equals(want)) return false;
				}
				if (Number.isInteger(cls?.gid))
					await handle.chown(info.uid, cls.gid).catch(() => {});
				await handle.chmod(0o660);
				return true;
			} catch {
				return false;
			} finally {
				await handle.close().catch(() => {});
			}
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

// #86 第 11 条：三道关键拦截（子程序改道、会话模式夹住、提权拦截）都接上，才算上锁就绪。
// 部署的切换与检查只认 READY_LINE 这一行（以前只看「已上锁」，拦截没接上也会印那一行）。
export const READY_LINE = '上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有';
export function lockReadiness({ routed, clamped, guarded } = {}) {
	const mark = (value) => (value === true ? '有' : '没有');
	return routed === true && clamped === true && guarded === true
		? READY_LINE
		: `上锁不完整：子程序改道 ${mark(routed)}，模式夹住 ${mark(clamped)}，提权拦截 ${mark(guarded)}（不能切换）`;
}

// /etc/group 里某个群组的 gid（找不到回 undefined）。
export function groupId(text, name) {
	for (const line of String(text).split('\n')) {
		const [group, , gid] = line.split(':');
		if (group === name && /^\d+$/.test(gid ?? '')) return Number(gid);
	}
	return undefined;
}
