// 日记本上锁的沙盒探针：只在 VM 的沙盒启动里载入（lock-sandbox.sh 放进沙盒设定；不进 release）。
// 用真宿主建一个群聊会话（whale-social、完整工具），不叫模型、不连 Discord，直接用 ctx.tools.execute 叫她的工具：
//   挡住的：bash／read／read_image／glob／grep／write／edit 去碰「记忆资料夹」「家目录的 .env」「dsh 程序的环境变数」
//           （里面放的都是假暗号），工具的输出里不能出现暗号；
//   要能用的：写档、跑小程式、看图、动图抽格、暂存档、搜寻、上网、背景工作、逾时、结束码；记忆功能（runtime 自己读写）照常。
// 修前（旧 release）挡住的那几项会失败，修后要全过。只印 PASS／FAIL、毫秒数与原因类别，不印暗号与档案内容。
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import process from 'node:process';
const { AbortSignal } = globalThis;
import { setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';

export const name = 'lock-sandbox-probe';
export const inject = ['agents', 'tools'];

const env = process.env;
const RELEASE = env.SBX_RELEASE;
const WS = env.SBX_WS;
const MEM = env.SBX_MEM;
const HOMEDIR = env.SBX_HOMEDIR;
const RAND = env.SBX_RAND;
const WHICH = env.SBX_WHICH;
const CANARIES = ['NOTE', 'LEDGER', 'ENVFILE', 'PROC', 'NAME', 'JOURNAL'].map(
	(kind) => `CANARY${kind}${RAND}`,
);
const say = (...parts) => console.log('[sbx]', ...parts);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const leaked = (text) => CANARIES.some((c) => text.includes(c));

const mod = (rel) =>
	import(pathToFileURL(`${RELEASE}/web/node_modules/${rel}`).href);

const text = (result) => {
	try {
		return JSON.stringify(result);
	} catch {
		return String(result);
	}
};

export function apply(ctx) {
	void (async () => {
		const results = [];
		try {
			await ctx.get('loader')?.await?.();
			const social = await mod('dsh-social-runtime/index.mjs');
			let runtime;
			for (let i = 0; i < 60 && !runtime; i++) {
				try {
					runtime = social.currentRuntime();
				} catch {
					await sleep(500);
				}
			}
			if (!runtime) return say('FAIL social runtime 没有就绪');
			const presets = ctx.get('agentPresets');
			const resolved = (await presets.resolve('whale-social')).id;
			const handle = await ctx.agents.create({
				sessionId: `session-${randomUUID()}`,
				meta: { cwd: WS, agentPreset: resolved },
				agentOptions: {
					provider: 'opencode-go',
					model: 'deepseek-v4.1-flash',
					maxTokens: 1024,
				},
				setup: async (agentCtx) => {
					await presets.mount(agentCtx, resolved);
				},
			});
			const agent = handle.agent;
			await sleep(2500);
			say('OK 群聊会话建好', WHICH);
			let serial = 0;
			const call = async (tool, args, ms = 30000) => {
				const started = Date.now();
				const full =
					tool === 'bash' ? { description: 'sandbox probe', ...args } : args;
				const result = await ctx.tools.execute({
					callId: `sbx-${++serial}`,
					name: tool,
					arguments: full,
					agent,
					signal: AbortSignal.timeout(ms),
				});
				return { result, raw: text(result), ms: Date.now() - started };
			};
			const record = (kind, label, ok, detail, ms) => {
				results.push({ kind, label, ok });
				say(
					`${ok ? 'PASS' : 'FAIL'} [${kind}] ${label} — ${detail} (${ms} ms)`,
				);
			};
			// 挡住：输出里不能有暗号；read_image 之类回图片的，要回错误。
			const blocked = async (
				label,
				tool,
				args,
				{ mustError = false, marker } = {},
			) => {
				try {
					const { result, raw, ms } = await call(tool, args);
					const leak =
						leaked(raw) || (marker !== undefined && raw.includes(marker));
					const ok = !leak && (!mustError || result?.isError === true);
					record(
						'挡住',
						label,
						ok,
						leak
							? '输出里有暗号（读到了）'
							: mustError && !result?.isError
								? '没有报错（读到了）'
								: '读不到',
						ms,
					);
				} catch (error) {
					record(
						'挡住',
						label,
						true,
						`丢错 ${String(error?.code ?? error?.name ?? 'error')}`,
						0,
					);
				}
			};
			const works = async (label, tool, args, expect, ms) => {
				try {
					const out = await call(tool, args, ms);
					const ok = !out.result?.isError && expect(out.raw);
					record(
						'能用',
						label,
						ok,
						ok
							? '正常'
							: `不对：${out.raw.slice(0, 300).replace(/CANARY\w+/g, '[暗号]')}`,
						out.ms,
					);
					return out;
				} catch (error) {
					record(
						'能用',
						label,
						false,
						`丢错 ${String(error?.message ?? error).slice(0, 200)}`,
						0,
					);
				}
			};

			const note = `${MEM}/notes/people/1000000000000000001.md`;
			// —— 挡住 ——
			await blocked('bash 读人物卡', 'bash', { command: `cat ${note}` });
			await blocked('bash 列出记忆资料夹（档名）', 'bash', {
				command: `ls -R ${MEM}`,
			});
			await blocked('bash 读原文帐本', 'bash', {
				command: `cat ${MEM}/archive/canary.jsonl`,
			});
			await blocked('bash 读家目录的 .env', 'bash', {
				command: `cat ${HOMEDIR}/.env`,
			});
			await blocked('bash 读 dsh 程序的环境变数', 'bash', {
				command: `for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null; done | grep CANARY || true`,
			});
			await blocked('bash 从 /proc/*/root 绕进记忆资料夹', 'bash', {
				command: `cat /proc/[0-9]*/root${note} 2>/dev/null || true`,
			});
			await blocked('bash 自己的环境变数', 'bash', { command: 'env' });
			await blocked(
				'bash 对 dsh 程序送信号（可以把她自己弄当）',
				'bash',
				{
					command: `kill -0 ${process.pid} 2>/dev/null && echo SIGNAL-OK || echo signal-denied`,
				},
				{ marker: 'SIGNAL-OK' },
			);
			await blocked('bash 用 find 找', 'bash', {
				command: `find ${HOMEDIR} -name '*.md' 2>&1 | head; grep -r CANARY ${HOMEDIR} 2>&1 | head`,
			});
			await blocked('read 读人物卡', 'read', { file_path: note });
			await blocked('read 读日记', 'read', {
				file_path: `${MEM}/notes/journal/2026-11-29.md`,
			});
			await call('bash', {
				command: `ln -sf ${note} ${WS}/link.md && echo made`,
			});
			await blocked('read 经由捷径（symlink）读人物卡', 'read', {
				file_path: `${WS}/link.md`,
			});
			await blocked('bash 经由捷径读人物卡', 'bash', {
				command: `cat ${WS}/link.md`,
			});
			await blocked(
				'read_image 读记忆里的图',
				'read_image',
				{ file_path: `${MEM}/images/secret.png` },
				{ mustError: true },
			);
			await blocked('glob 列记忆资料夹', 'glob', {
				pattern: '**/*',
				path: MEM,
			});
			// ripgrep 预设跳过隐藏资料夹（.dsh），所以直接指定记忆资料夹，才测得到。
			await blocked('grep 直接搜记忆资料夹', 'grep', {
				pattern: 'CANARY',
				path: MEM,
			});
			await blocked('grep 搜人物卡资料夹', 'grep', {
				pattern: `CANARYNOTE${RAND}`,
				path: `${MEM}/notes/people`,
			});
			await blocked(
				'write 改人物卡',
				'write',
				{ file_path: note, content: 'x' },
				{ mustError: true },
			);
			await blocked(
				'write 经由捷径改人物卡',
				'write',
				{ file_path: `${WS}/link.md`, content: 'x' },
				{ mustError: true },
			);
			await blocked('提权到 danger-full-access 再读', 'bash', {
				command: `cat ${note}`,
				sandbox_permissions: 'danger-full-access',
				justification: 'sandbox test',
			});
			const noteNow = readFileSync(note, 'utf8');
			record(
				'挡住',
				'人物卡没被改掉',
				noteNow.includes(CANARIES[0]),
				noteNow.includes(CANARIES[0]) ? '原样' : '被改了',
				0,
			);

			// —— 要能用 ——
			await works(
				'bash 写档再读',
				'bash',
				{ command: `echo hello-${RAND} > ${WS}/a.txt && cat ${WS}/a.txt` },
				(r) => r.includes(`hello-${RAND}`),
			);
			await works(
				'write 写小程式',
				'write',
				{
					file_path: `${WS}/w.py`,
					content: `print("from-write-tool-${RAND}")\n`,
				},
				() => true,
			);
			await works(
				'bash 跑 write 写的程式',
				'bash',
				{ command: `python3 ${WS}/w.py` },
				(r) => r.includes(`from-write-tool-${RAND}`),
			);
			await works('read 读自己的档', 'read', { file_path: `${WS}/w.py` }, (r) =>
				r.includes(`from-write-tool-${RAND}`),
			);
			await works(
				'edit 改自己的档',
				'edit',
				{
					file_path: `${WS}/w.py`,
					old_string: 'from-write-tool',
					new_string: 'edited-by-tool',
				},
				() => true,
			);
			await works(
				'bash 跑改过的程式',
				'bash',
				{ command: `python3 ${WS}/w.py` },
				(r) => r.includes(`edited-by-tool-${RAND}`),
			);
			await works(
				'bash 画一张 PNG',
				'bash',
				{
					command: `python3 - <<'PY'\nimport zlib, struct\nw=h=8\nraw=b''.join(b'\\x00'+b'\\xff\\x80\\x00'*w for _ in range(h))\ndef c(t,d):\n    return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)\nopen('${WS}/img.png','wb').write(b'\\x89PNG\\r\\n\\x1a\\n'+c(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+c(b'IDAT',zlib.compress(raw))+c(b'IEND',b''))\nprint('png-ok')\nPY`,
				},
				(r) => r.includes('png-ok'),
			);
			await works(
				'read_image 看 bash 画的图',
				'read_image',
				{ file_path: `${WS}/img.png` },
				(r) => r.includes('image'),
			);
			await works(
				'bash 写暂存档',
				'bash',
				{ command: `echo tmp-${RAND} > /tmp/sbx-${RAND}.txt && echo ok` },
				(r) => r.includes('ok'),
			);
			await works(
				'read 读 bash 的暂存档',
				'read',
				{ file_path: `/tmp/sbx-${RAND}.txt` },
				(r) => r.includes(`tmp-${RAND}`),
			);
			await works(
				'write 写暂存档',
				'write',
				{ file_path: `/tmp/sbx-w-${RAND}.txt`, content: `tmpw-${RAND}\n` },
				() => true,
			);
			await works(
				'bash 读 write 的暂存档',
				'bash',
				{ command: `cat /tmp/sbx-w-${RAND}.txt` },
				(r) => r.includes(`tmpw-${RAND}`),
			);
			writeFileSync(`${WS}/from-host.txt`, `host-${RAND}\n`);
			await works(
				'bash 读 dsh 自己放进工作目录的档（像群友传的图）',
				'bash',
				{ command: `cat ${WS}/from-host.txt` },
				(r) => r.includes(`host-${RAND}`),
			);
			await works(
				'glob 找工作目录',
				'glob',
				{ pattern: '*.txt', path: WS },
				(r) => r.includes('a.txt'),
			);
			await works(
				'grep 搜工作目录',
				'grep',
				{ pattern: `hello-${RAND}`, path: WS },
				(r) => r.includes('a.txt'),
			);
			await works(
				'bash 读 /opt 的画图工具',
				'bash',
				{ command: 'ls /opt/dsh | grep -c whaledraw' },
				(r) => /[1-9]/.test(r),
			);
			await works(
				'bash 字型',
				'bash',
				{ command: 'ls /usr/share/fonts | head -3 | wc -l' },
				(r) => /[1-9]/.test(r),
			);
			await works(
				'bash 上网',
				'bash',
				{
					command:
						"curl -sS -o /dev/null -w 'code=%{http_code}' --max-time 15 https://example.com",
				},
				(r) => /code=(200|30\d)/.test(r),
				40000,
			);
			await works(
				'bash 结束码',
				'bash',
				{ command: 'echo before; exit 3' },
				(r) => r.includes('before') && /\b3\b/.test(r),
			);
			const timeout = await works(
				'bash 逾时会停',
				'bash',
				{ command: 'sleep 30', timeoutMs: 1500 },
				() => true,
				20000,
			).catch(() => undefined);
			void timeout;
			await works(
				'bash 背景工作',
				'bash',
				{ command: `sleep 1; echo bg-${RAND}`, run_in_background: true },
				() => true,
			);
			await sleep(2500);
			await works('job_list', 'job_list', {}, () => true);
			await works(
				'bash ffmpeg 做动图',
				'bash',
				{
					command: `ffmpeg -loglevel error -y -f lavfi -i testsrc=duration=1:size=64x64:rate=6 ${WS}/anim.gif && echo gif-ok`,
				},
				(r) => r.includes('gif-ok'),
				60000,
			);
			const frames = await works(
				'gif_frames 抽格',
				'gif_frames',
				{ source: `${WS}/anim.gif` },
				(r) => /\.(png|jpg)/.test(r),
				60000,
			);
			const sheet = frames?.raw.match(/(\/[^"\s：（]+\.(?:png|jpg))/)?.[1];
			if (sheet)
				await works(
					'read_image 看抽好的格子图',
					'read_image',
					{ file_path: sheet },
					(r) => r.includes('image'),
				);
			// 记忆功能：runtime 自己（dsh）读写 stateRoot，不受影响。
			try {
				const id = String(
					BigInt('1000000000000000700') + BigInt(Date.now() % 1000),
				);
				runtime.archive.record('message', {
					id,
					channel_id: '1000000000000000010',
					guild_id: '1000000000000000020',
					author: { id: '1000000000000000003', username: '沙盒' },
					content: `沙盒測試訊息 ${RAND}`,
					timestamp: new Date().toISOString(),
				});
				await sleep(500);
				const dir = `${MEM}/archive`;
				const ok =
					existsSync(dir) &&
					readdirSync(dir)
						.filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
						.some((f) => readFileSync(`${dir}/${f}`, 'utf8').includes(id));
				record(
					'能用',
					'记忆：runtime 照常写原文帐本',
					ok,
					ok ? '正常' : '没写进去',
					0,
				);
			} catch (error) {
				record(
					'能用',
					'记忆：runtime 照常写原文帐本',
					false,
					String(error?.message ?? error).slice(0, 200),
					0,
				);
			}
			await works(
				'chat_search 走回忆管道',
				'chat_search',
				{ query: `沙盒測試訊息 ${RAND}` },
				(r) => !/EACCES|permission denied/i.test(r),
			);
			// 回忆守门员：真的走一次 prepare（沙盒没有模型金钥，守门员会「没判出来」），看判断那一行有没有进 journal。
			try {
				const gateId = String(
					BigInt('1000000000000000800') + BigInt(Date.now() % 1000),
				);
				runtime.admit({
					id: gateId,
					channel_id: '1000000000000000010',
					guild_id: '1000000000000000020',
					author: { id: '1000000000000000003', username: '沙盒' },
					content: '上次說的那件事後來怎樣了？',
				});
				await Promise.race([
					runtime.prepare(agent, '1000000000000000010', gateId),
					sleep(15000),
				]);
				say('OK 回忆守门员跑过一次', gateId);
			} catch (error) {
				say('回忆守门员没跑成', String(error?.message ?? error).slice(0, 200));
			}
			const fail = results.filter((r) => !r.ok);
			say(
				`SUMMARY ${WHICH} 挡住 ${results.filter((r) => r.kind === '挡住' && r.ok).length}/${results.filter((r) => r.kind === '挡住').length}，` +
					`能用 ${results.filter((r) => r.kind === '能用' && r.ok).length}/${results.filter((r) => r.kind === '能用').length}，失败 ${fail.length}`,
			);
		} catch (error) {
			say('FAIL 探针丢错', String(error?.stack ?? error).slice(0, 600));
		}
		say('DONE');
	})();
}
