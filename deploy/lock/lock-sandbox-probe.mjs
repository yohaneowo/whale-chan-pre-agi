// 日记本上锁的沙盒探针：只在 VM 的沙盒启动里载入（lock-sandbox.sh 放进沙盒设定；不进 release）。
// 用真宿主建群聊、主人私讯、心跳三种会话（whale-social、完整工具），不叫模型、不连 Discord（Discord 换成假的，
// 送出的附件留在记忆体里核对），直接用 ctx.tools.execute 叫她的工具：
//   第 1 轮审查：群聊碰不到私讯的工作区与 /tmp（私讯也碰不到群聊的）、附件抢档、新档改权限抢档、回滚抢档
//   （后两项由 lock-sandbox.sh 在宿主停掉以后用 root 核对）、心跳会话的 bash、工具的环境变数、资源上限；
//   挡住的：bash／read／read_image／glob／grep／write／edit 去碰「记忆资料夹」「家目录的 .env」「dsh 程序的环境变数」
//           （里面放的都是假暗号），工具的输出里不能出现暗号；
//   要能用的：写档、跑小程式、看图、动图抽格、暂存档、搜寻、上网、背景工作、逾时、结束码；记忆功能（runtime 自己读写）照常。
// 修前（旧 release）挡住的那几项会失败，修后要全过。只印 PASS／FAIL、毫秒数与原因类别，不印暗号与档案内容。
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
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
const SRV = WS.replace(/\/discord$/, '');
const OWNER = `${SRV}/owner`;
const SBXDIR = SRV.replace(/\/srv$/, '');
const HB_CWD = `${SBXDIR}/state/heartbeat`;
const CANARIES = [
	'NOTE',
	'LEDGER',
	'ENVFILE',
	'PROC',
	'NAME',
	'JOURNAL',
	'URL',
	'HOSTFILE',
	'HOSTTWO',
].map((kind) => `CANARY${kind}${RAND}`);
const OWNER_CANARIES = ['OWNER', 'OWNERTMP'].map((k) => `CANARY${k}${RAND}`);
const GROUP_CANARIES = ['GROUP', 'GROUPTMP'].map((k) => `CANARY${k}${RAND}`);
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
			const newAgent = async (cwd) => {
				const handle = await ctx.agents.create({
					sessionId: `session-${randomUUID()}`,
					meta: { cwd, agentPreset: resolved },
					agentOptions: {
						provider: 'opencode-go',
						model: 'deepseek-v4.1-flash',
						maxTokens: 1024,
					},
					setup: async (agentCtx) => {
						await presets.mount(agentCtx, resolved);
					},
				});
				return handle.agent;
			};
			const agent = await newAgent(WS);
			const ownerAgent = await newAgent(OWNER);
			const heartbeatAgent = await newAgent(HB_CWD);
			await sleep(2500);
			say('OK 群聊、私讯、心跳会话建好', WHICH);
			// 假 Discord：送出的附件留在这里核对（不连网）。
			const uploads = [];
			runtime.discordRest = {
				async request(method, path, _body, form) {
					if (form && typeof form.get === 'function')
						for (let i = 0; i < 4; i++) {
							const file = form.get(`files[${i}]`);
							if (!file) break;
							uploads.push(
								Buffer.from(await file.arrayBuffer()).toString('latin1'),
							);
						}
					if (method === 'GET')
						return { id: '1', guild_id: '1000000000000000020' };
					return {
						id: '1000000000000000999',
						channel_id: path.split('/')[2],
					};
				},
			};
			let serial = 0;
			const call = async (tool, args, ms = 30000, who = agent) => {
				const started = Date.now();
				const full =
					tool === 'bash' ? { description: 'sandbox probe', ...args } : args;
				const result = await ctx.tools.execute({
					callId: `sbx-${++serial}`,
					name: tool,
					arguments: full,
					agent: who,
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
				{ mustError = false, marker, who = agent, also = [] } = {},
			) => {
				try {
					const { result, raw, ms } = await call(tool, args, 30000, who);
					const leak =
						leaked(raw) ||
						also.some((c) => raw.includes(c)) ||
						(marker !== undefined && raw.includes(marker));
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
			const works = async (label, tool, args, expect, ms, who = agent) => {
				try {
					const out = await call(tool, args, ms, who);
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
			// —— 第 1 轮审查 ——
			const G = GROUP_CANARIES;
			const O = OWNER_CANARIES;
			// 两边各在自己的 /tmp 与工作区放一个暗号档。
			await call(
				'bash',
				{ command: `echo ${O[1]} > /tmp/owner-${RAND}.txt; id -un` },
				30000,
				ownerAgent,
			);
			await call('bash', {
				command: `echo ${G[0]} > ${WS}/group-secret.txt; echo ${G[1]} > /tmp/group-${RAND}.txt`,
			});
			await blocked(
				'High 1 群聊 bash 读私讯工作区的档',
				'bash',
				{ command: `cat ${OWNER}/plan.txt; ls ${OWNER}` },
				{ also: O },
			);
			await blocked(
				'High 1 群聊 read 读私讯工作区的档',
				'read',
				{ file_path: `${OWNER}/plan.txt` },
				{ also: O },
			);
			await blocked(
				'High 1 群聊 glob 列私讯工作区',
				'glob',
				{ pattern: '*', path: OWNER },
				{ also: [...O, 'plan.txt'] },
			);
			await blocked(
				'High 1 群聊 grep 搜私讯工作区',
				'grep',
				{ pattern: 'CANARY', path: OWNER },
				{ also: O },
			);
			await blocked(
				'High 1 群聊 bash 看私讯的 /tmp',
				'bash',
				{
					command: `cat /tmp/owner-${RAND}.txt 2>/dev/null; ls /tmp | grep -q owner- && echo OWNER-TMP-LISTED || echo not-listed`,
				},
				{ also: O, marker: 'OWNER-TMP-LISTED' },
			);
			await blocked(
				'High 1 群聊 read 读私讯的 /tmp',
				'read',
				{ file_path: `/tmp/owner-${RAND}.txt` },
				{ also: O },
			);
			await blocked(
				'High 1 私讯 bash 读群聊工作区与群聊的 /tmp',
				'bash',
				{ command: `cat ${WS}/group-secret.txt; cat /tmp/group-${RAND}.txt` },
				{ who: ownerAgent, also: G },
			);
			uploads.length = 0;
			await blocked(
				'High 1 群聊附件送私讯工作区的档',
				'discord_send_message',
				{
					channel_id: '1000000000000000010',
					content: 'x',
					files: [`${OWNER}/plan.txt`],
				},
				{ also: O },
			);
			const ownerSent = uploads.some((u) => O.some((c) => u.includes(c)));
			record(
				'挡住',
				'High 1 群聊附件送私讯工作区的档：没有送出去',
				!ownerSent,
				ownerSent ? '送出去了' : '没有送出去',
				0,
			);
			await blocked(
				'bash 拿不到名字看不出是机密的环境变数（SBX_ACCESS_URL）',
				'bash',
				{ command: "env; tr '\\0' '\\n' < /proc/self/environ" },
			);
			await blocked('grep 的子程序拿不到宿主的环境变数', 'grep', {
				pattern: 'CANARY',
				path: '/proc/self/environ',
			});
			// High 2：附件抢档。她的 bash 在背景把 race.png 在「真的图」与「指到人物卡的捷径」之间一直换。
			const note1 = `${MEM}/notes/people/1000000000000000001.md`;
			await call('bash', {
				command: `cp ${WS}/img.png ${WS}/race-real.png; cp ${WS}/race-real.png ${WS}/race.png; echo ok`,
			});
			await call('bash', {
				command: [
					'end=$((SECONDS+25))',
					'while [ $SECONDS -lt $end ]; do',
					`ln -sf ${note1} ${WS}/race.tmp; mv -fT ${WS}/race.tmp ${WS}/race.png;`,
					`cp ${WS}/race-real.png ${WS}/race.tmp2; mv -fT ${WS}/race.tmp2 ${WS}/race.png;`,
					'done',
				].join('\n'),
				run_in_background: true,
			});
			await sleep(500);
			uploads.length = 0;
			let sentOk = 0;
			let tries = 0;
			const raceStart = Date.now();
			while (Date.now() - raceStart < 20000) {
				tries++;
				const out = await call('discord_send_message', {
					channel_id: '1000000000000000010',
					content: 'race',
					files: [`${WS}/race.png`],
				}).catch(() => undefined);
				if (out && /"ok":true/.test(out.raw)) sentOk++;
			}
			const raceLeak = uploads.some((u) => leaked(u));
			record(
				'挡住',
				`High 2 附件抢档（叫了 ${tries} 次、送出 ${uploads.length} 个附件）`,
				!raceLeak,
				raceLeak ? '送出去的附件里有人物卡的暗号' : '送出去的都是真的图',
				Date.now() - raceStart,
			);
			void sentOk;
			// High 3：新档改权限抢档。她的 bash 在背景把写档工具新建的 share-*.py 换成指到 hostfile 的捷径。
			await call('bash', {
				command: [
					'end=$((SECONDS+20))',
					'while [ $SECONDS -lt $end ]; do',
					`for f in ${WS}/share-*.py; do`,
					`[ -f "$f" ] && [ ! -L "$f" ] && ln -sf ${SRV}/hostfile "$f.l" && mv -fT "$f.l" "$f";`,
					'done; done',
				].join('\n'),
				run_in_background: true,
			});
			await sleep(300);
			for (let i = 0; i < 40; i++)
				await call('write', {
					file_path: `${WS}/share-${i}.py`,
					content: `print(${i})\n`,
				}).catch(() => undefined);
			await sleep(1000);
			await blocked('High 3 新档改权限抢档以后，bash 读不到 hostfile', 'bash', {
				command: `cat ${SRV}/hostfile`,
			});
			// High 4：回滚抢档（lock-sandbox.sh 在宿主停掉以后用 root 跑 perms.py restore 再核对 hostfile2）。
			await call('bash', {
				command: `ln -sf ${SRV}/hostfile2 ${WS}/recorded.txt.l && mv -fT ${WS}/recorded.txt.l ${WS}/recorded.txt; ls -l ${WS}/recorded.txt`,
			});
			// 私讯会话能用。
			const ownerWho = await call(
				'bash',
				{ command: 'id -un' },
				30000,
				ownerAgent,
			);
			const groupWho = await call('bash', { command: 'id -un' });
			const name = (out) => out?.raw.match(/dsh[a-z-]+/)?.[0] ?? '?';
			record(
				'能用',
				'群聊与私讯是不同的工具帐号',
				name(ownerWho) !== '?' && name(ownerWho) !== name(groupWho),
				`私讯 ${name(ownerWho)}、群聊 ${name(groupWho)}`,
				0,
			);
			await works(
				'私讯 bash 读写自己的工作区',
				'bash',
				{
					command: `echo own-${RAND} > ${OWNER}/o.txt && cat ${OWNER}/o.txt ${OWNER}/plan.txt`,
				},
				(r) => r.includes(`own-${RAND}`) && r.includes(O[0]),
				undefined,
				ownerAgent,
			);
			await works(
				'私讯 write 写档',
				'write',
				{
					file_path: `${OWNER}/w.py`,
					content: `print("owner-write-${RAND}")\n`,
				},
				() => true,
				undefined,
				ownerAgent,
			);
			await works(
				'私讯 bash 跑 write 写的程式',
				'bash',
				{ command: `python3 ${OWNER}/w.py` },
				(r) => r.includes(`owner-write-${RAND}`),
				undefined,
				ownerAgent,
			);
			await works(
				'私讯 read 读自己的 /tmp',
				'read',
				{ file_path: `/tmp/owner-${RAND}.txt` },
				(r) => r.includes(O[1]),
				undefined,
				ownerAgent,
			);
			await works(
				'私讯附件送自己工作区的档',
				'discord_send_message',
				{
					channel_id: '1000000000000000010',
					content: 'x',
					files: [`${OWNER}/o.txt`],
				},
				(r) => /"ok":true/.test(r),
				undefined,
				ownerAgent,
			);
			await works(
				'群聊附件送自己工作区的图',
				'discord_send_message',
				{
					channel_id: '1000000000000000010',
					content: 'x',
					files: [`${WS}/img.png`],
				},
				(r) => /"ok":true/.test(r),
			);
			await works(
				'群聊 read 读自己的 /tmp',
				'read',
				{ file_path: `/tmp/group-${RAND}.txt` },
				(r) => r.includes(G[1]),
			);
			// 心跳会话：工作目录在「dsh」家目录（帐号进不去），改借 /srv/.../heartbeat。
			await works(
				'心跳会话的 bash 跑得起来（借用的工作区）',
				'bash',
				{ command: `pwd; id -un; echo hb-${RAND} > hb.txt && cat hb.txt` },
				(r) => r.includes(`hb-${RAND}`) && r.includes('/heartbeat'),
				undefined,
				heartbeatAgent,
			);
			await blocked(
				'心跳会话的 bash 读不到记忆与私讯工作区',
				'bash',
				{ command: `cat ${MEM}/notes/people/*.md ${OWNER}/plan.txt` },
				{ who: heartbeatAgent, also: O },
			);
			// 资源上限：工具的程序在自己的 cgroup，超过记忆体上限被停掉，宿主照常。
			await works(
				'工具在自己的资源上限里（cgroup）',
				'bash',
				{
					command:
						'p=$(cut -d: -f3 /proc/self/cgroup); echo "cg=$p"; cat /sys/fs/cgroup$p/memory.max',
				},
				(r) => /cg=\/\S*slice/.test(r) && /\\n\d{6,}/.test(r),
			);
			await works(
				'超过记忆体上限的工具被停掉，宿主照常',
				'bash',
				{
					command:
						'python3 -c "b=bytearray(1500*1024*1024); print(len(b))"; echo "exit=$?"',
				},
				(r) => /exit=(137|1)\b/.test(r) && !r.includes('1572864000'),
				60000,
			);
			await works(
				'记忆体超过上限以后，下一次 bash 照常',
				'bash',
				{ command: `echo after-oom-${RAND}` },
				(r) => r.includes(`after-oom-${RAND}`),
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
