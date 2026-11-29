// 她看动图的办法：模型只看得懂静态图，动图（GIF 档、Tenor／GIPHY／KLIPY 连结、mp4）平均抽 6 格，
// 拼成一张 3×2 的格子图存进工作目录，她再用 read_image 看那张。用 ffmpeg 做（VM 上要装）。
// 分享页的网址先找 Discord 替那则讯息附好的预览（动图本身的网址，像 KLIPY 的分享页会挡程式），
// 找不到才抓分享页的 og 标签；网址本身带的描述（tenor.com/view/cat-vibing-gif-1）当标题。
//
// 日记本上锁第 1 轮审查：来源档与做好的格子图都照会话的可见范围放（群聊在群聊工作区、主人私讯在私讯工作区），
// 来源档只开一次、照开好的档复制到 dsh 自己的暂存资料夹再给 ffmpeg（检查完到读之间档名被换掉也读不到别的档）。
// #86 第 9 条：主人私讯也只收自己工作区的档（以前是整个 /srv/dsh）；做好的东西照开好的资料夹写，
// 写的时候资料夹被换成捷径（指到别的范围）也写不过去。
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	readlinkSync,
	realpathSync,
} from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

// 会话的可见范围 → 附件与动图来源可以用哪些目录、做好的东西放哪里。只看宿主记下的会话工作目录。
//   主人私讯（工作目录在 /srv/dsh/owner）：只有私讯自己的工作区（#86 第 9 条：以前是整个 /srv/dsh）。
//   群聊、心跳会话与认不得的：群聊工作区（/srv/dsh/discord）与心跳借用的 /srv/dsh/heartbeat。
// home 是这个范围放东西的工作区（.discord-uploads 在它底下）。
export function workspaceRoots(runtime, agent) {
	const base = dirname(runtime.groupRoot);
	const owner = join(base, 'owner');
	let cwd;
	try {
		cwd = agent?.session?.header?.cwd;
	} catch {
		cwd = undefined;
	}
	const path = typeof cwd === 'string' && cwd ? resolve(cwd) : '';
	if (
		path &&
		!runtime.isGroup?.(agent) &&
		(path === owner || path.startsWith(owner + sep))
	)
		return {
			kind: 'owner',
			roots: [owner],
			home: owner,
			uploads: join(owner, '.discord-uploads'),
		};
	return {
		kind: 'group',
		roots: [runtime.groupRoot, join(base, 'heartbeat')],
		home: runtime.groupRoot,
		uploads: join(runtime.groupRoot, '.discord-uploads'),
	};
}

// 放东西的资料夹（#86 第 9 条）：从工作区本身（它的上层是 root 的，换不掉）开始一层一层开，每一层都 O_NOFOLLOW、
// 不存在就建；之后的档照开好的资料夹写（Linux 经由 /proc/self/fd/<资料夹>）。核对完到写之间资料夹被换成捷径，
// 也只会开不了、写不到别的地方。回传 { path（给人看、之后再用的路径）, write(name, data), close() }。
// 别的系统（只有测试用）没有 /proc/self/fd：照路径建、核对真的在工作区里。
export function placeIn(home, parts) {
	const shown = join(home, ...parts);
	if (process.platform !== 'linux') {
		mkdirSync(shown, { recursive: true });
		const real = realpathSync(shown);
		if (
			!real.startsWith(realpathSync(home) + sep) &&
			real !== realpathSync(home)
		)
			throw new Error('放東西的資料夾不在工作目錄裡。');
		return {
			path: shown,
			write: (name, data) =>
				writeFile(join(shown, name), data, { flag: 'wx', mode: 0o666 }),
			close() {},
		};
	}
	const DIR =
		constants.O_RDONLY |
		(constants.O_DIRECTORY ?? 0) |
		(constants.O_NOFOLLOW ?? 0);
	let fd = openSync(realpathSync(home), DIR);
	try {
		for (const name of parts) {
			const at = `/proc/self/fd/${fd}/${name}`;
			try {
				mkdirSync(at, { mode: 0o777 });
			} catch (error) {
				if (error?.code !== 'EEXIST') throw error;
			}
			let next;
			try {
				next = openSync(at, DIR);
			} catch {
				throw new Error('放東西的資料夾不在工作目錄裡（被換成捷徑了）。');
			}
			closeSync(fd);
			fd = next;
		}
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	const dir = fd;
	return {
		path: shown,
		// 新建（不盖过别的档、不跟随捷径）；照 0666 建，工作区的预设 ACL 才会让这个会话的工具帐号读得到。
		write: (name, data) =>
			writeFile(`/proc/self/fd/${dir}/${basename(name)}`, data, {
				flag: 'wx',
				mode: 0o666,
			}),
		close: () => {
			try {
				closeSync(dir);
			} catch {
				/* 已经关了。 */
			}
		},
	};
}

// 开好的档实际上是哪一个（Linux 看 /proc/self/fd；别的系统只给测试用，退回路径）。
function openedPath(fd, path) {
	try {
		return readlinkSync(`/proc/self/fd/${fd}`);
	} catch {
		if (process.platform === 'linux') throw new Error('看不出開到的是哪個檔');
		return realpathSync(String(path));
	}
}

// 只开一次 path（不会卡在 FIFO 上），核对开到的档在 roots 里、是一般档案、不超过 max，再照开好的档读出来。
// 回传 { real, data }；不合格就丢错。
export function readInside(
	path,
	roots,
	max,
	label = '附件只能是工作目录里的档案：',
) {
	const fd = openSync(
		String(path),
		constants.O_RDONLY |
			(constants.O_NONBLOCK ?? 0) |
			(constants.O_NOCTTY ?? 0),
	);
	try {
		const real = openedPath(fd, path);
		const ok = [roots].flat().some((root) => {
			try {
				return real.startsWith(realpathSync(root) + sep);
			} catch {
				return false;
			}
		});
		if (!ok) throw new Error(label + path);
		const info = fstatSync(fd);
		if (!info.isFile()) throw new Error('不是一般档案：' + basename(real));
		if (info.size > max)
			throw new Error(
				`档案超过 ${Math.round(max / 1048576)} MB：` + basename(real),
			);
		const chunks = [];
		let total = 0;
		for (;;) {
			const chunk = Buffer.alloc(Math.min(1 << 20, max + 1 - total));
			const got = readSync(fd, chunk, 0, chunk.length, null);
			if (got === 0) break;
			chunks.push(chunk.subarray(0, got));
			total += got;
			if (total > max)
				throw new Error(
					`档案超过 ${Math.round(max / 1048576)} MB：` + basename(real),
				);
		}
		return { real, data: Buffer.concat(chunks) };
	} finally {
		closeSync(fd);
	}
}

const run = promisify(execFile);
const MAX_BYTES = 20 * 1024 * 1024;
const FRAMES = 6;
const ANIMATED = /\.(gif|mp4|webm|mov|m4v)$/i;
const EXTENSION = {
	'image/gif': '.gif',
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/webp': '.webp',
	'video/mp4': '.mp4',
	'video/webm': '.webm',
};
const object = (properties, required = []) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false,
});

// 分享页网址里的描述：tenor.com/view/cat-vibing-gif-123、giphy.com/gifs/funny-cat-AbC123、klipy.com/gifs/a7med-434。
export function gifTitle(url) {
	const match =
		/tenor\.com\/(?:[a-z-]+\/)?view\/([^/?#]+?)-gif-\d+/i.exec(url) ??
		/giphy\.com\/gifs\/(?:[^/?#]+\/)?([^/?#]+)-[A-Za-z0-9]{6,}(?:[/?#]|$)/i.exec(
			url,
		) ??
		/klipy\.com\/gifs\/([^/?#]+)/i.exec(url);
	if (!match) return '';
	let title;
	try {
		title = decodeURIComponent(match[1]);
	} catch {
		title = match[1];
	}
	return title.replace(/[-_]+/g, ' ').trim().slice(0, 80);
}

const pageMeta = (html, property) =>
	new RegExp(
		`<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']+)["']`,
		'i',
	).exec(html)?.[1] ??
	new RegExp(
		`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${property}["']`,
		'i',
	).exec(html)?.[1];

async function download(url, signal) {
	const response = await globalThis.fetch(url, {
		signal,
		redirect: 'follow',
		headers: {
			'user-agent': 'Mozilla/5.0 (compatible; whale-chan gif frames)',
		},
	});
	if (!response.ok)
		throw new Error(`下載失敗（HTTP ${response.status}）：${url}`);
	const size = Number(response.headers.get('content-length') ?? 0);
	if (size > MAX_BYTES) throw new Error('動圖太大（超過 20 MB）');
	const data = Buffer.from(await response.arrayBuffer());
	if (data.length > MAX_BYTES) throw new Error('動圖太大（超過 20 MB）');
	return {
		data,
		type: String(response.headers.get('content-type') ?? '').split(';')[0],
	};
}

// Discord 已经替贴了这个网址的讯息附好预览：在这个频道最近的讯息里找，用预览里的动图网址。
async function embedMedia(runtime, url, channelId) {
	if (!channelId || !runtime.discordRest) return undefined;
	const messages = await runtime.discordRest
		.request('GET', `/channels/${channelId}/messages?limit=50`)
		.catch(() => []);
	for (const message of messages ?? []) {
		if (!String(message.content ?? '').includes(url)) continue;
		for (const embed of message.embeds ?? []) {
			const media =
				embed.video?.proxy_url ??
				embed.video?.url ??
				embed.image?.proxy_url ??
				embed.image?.url ??
				embed.thumbnail?.proxy_url ??
				embed.thumbnail?.url;
			if (media) return { url: media, title: embed.title ?? '' };
		}
	}
	return undefined;
}

// 分享页换成真正的动图网址；本来就是档案的网址原样回传。
async function resolveMedia(runtime, url, channelId, signal) {
	const host = new globalThis.URL(url).host;
	const direct =
		ANIMATED.test(new globalThis.URL(url).pathname) ||
		/\.(png|jpe?g|webp)$/i.test(new globalThis.URL(url).pathname) ||
		/(?:^|\.)(?:discordapp\.(?:com|net)|discord\.com)$/i.test(host);
	if (direct) return { url, title: gifTitle(url) };
	const fromEmbed = await embedMedia(runtime, url, channelId);
	if (fromEmbed)
		return { url: fromEmbed.url, title: gifTitle(url) || fromEmbed.title };
	const page = await download(url, signal);
	if (!page.type.includes('html')) return { url, title: gifTitle(url), page };
	const html = page.data.toString('utf8');
	const media =
		pageMeta(html, 'og:video:secure_url') ??
		pageMeta(html, 'og:video') ??
		pageMeta(html, 'og:image');
	if (!media) throw new Error('這個頁面找不到動圖。');
	return {
		url: media.replace(/&amp;/g, '&'),
		title: gifTitle(url) || (pageMeta(html, 'og:title') ?? '').slice(0, 80),
	};
}

// options.agent()：工具执行期间是哪个会话（gif_frames 自己有 exec.agent；问大小姐那条路由 discord-tools 告诉这里）。
export function gifToolkit(
	runtime,
	{ agent: currentAgent = () => undefined } = {},
) {
	// 这个会话放东西的地方（照开好的资料夹写，见 placeIn）。用完要 close()。
	async function uploadsFor(agent) {
		const place = workspaceRoots(runtime, agent);
		return placeIn(place.home, ['.discord-uploads', 'gif-frames']);
	}
	// dsh 自己的暂存资料夹（别的帐号进不来）；用完整个删掉。
	const scratch = () => mkdtemp(join(tmpdir(), 'whale-gif-'));

	// 来源（工作目录里的路径、图片／动图网址、分享页）变成两份：path 是工作目录里的那个档（给要再附出去的人用），
	// input 是 dsh 暂存资料夹里的复本（给 ffmpeg 读）。cleanup() 删掉这次做的东西。
	async function fetchSource(source, channelId, signal, agent) {
		const input = String(source).trim();
		const temp = await scratch();
		const dropScratch = () => rm(temp, { recursive: true, force: true });
		const cleanup = [dropScratch];
		const done = async () => {
			for (const step of cleanup.reverse()) await step().catch(() => {});
		};
		try {
			if (!/^[a-z]+:\/\//i.test(input)) {
				const place = workspaceRoots(runtime, agent);
				const got = readInside(
					input,
					place.roots,
					MAX_BYTES,
					'只收工作目錄裡的檔案或 http(s) 網址：',
				);
				const copy = join(temp, `source${extname(got.real).toLowerCase()}`);
				await writeFile(copy, got.data, { flag: 'wx', mode: 0o600 });
				return {
					path: got.real,
					input: copy,
					title: '',
					cleanup: done,
					dropScratch,
				};
			}
			if (!/^https?:\/\//i.test(input))
				throw new Error('只收工作目錄裡的檔案或 http(s) 網址：' + input);
			const media = await resolveMedia(runtime, input, channelId, signal);
			const file = media.page ?? (await download(media.url, signal));
			const extension =
				EXTENSION[file.type] ??
				(extname(new globalThis.URL(media.url).pathname).toLowerCase() ||
					'.bin');
			const copy = join(temp, `source${extension}`);
			await writeFile(copy, file.data, { flag: 'wx', mode: 0o600 });
			// 静态图要再附出去，所以工作目录里也放一份（新建、不盖过别的档）；用完删掉。
			const dir = await uploadsFor(agent);
			const name = `${randomUUID().slice(0, 8)}${extension}`;
			const path = join(dir.path, name);
			try {
				await dir.write(name, file.data);
			} finally {
				dir.close();
			}
			cleanup.push(() => rm(path, { force: true }));
			return {
				path,
				input: copy,
				title: media.title,
				cleanup: done,
				dropScratch,
			};
		} catch (error) {
			await done();
			throw error;
		}
	}

	// 平均抽 6 格拼成 3×2 的格子图：ffmpeg 读暂存复本、写进暂存资料夹，再新建一份到这个会话的工作目录。
	async function frameSheet(input, signal, agent) {
		const dir = await uploadsFor(agent);
		const temp = await scratch().catch((error) => {
			dir.close();
			throw error;
		});
		try {
			const probe = await run(
				'ffprobe',
				[
					'-v',
					'error',
					'-show_entries',
					'format=duration',
					'-of',
					'csv=p=0',
					input,
				],
				{ signal, timeout: 15_000 },
			).catch(() => ({ stdout: '' }));
			const seconds = Number.parseFloat(probe.stdout) || 0;
			// 抽格的速率：整段平均 6 格；量不到长度就每秒一格。
			const rate = seconds > 0 ? `${FRAMES}/${seconds.toFixed(3)}` : '1';
			const made = join(temp, 'sheet.jpg');
			await run(
				'ffmpeg',
				[
					'-v',
					'error',
					'-y',
					'-i',
					input,
					'-vf',
					`fps=${rate},scale=320:-2:flags=lanczos,tile=3x2:padding=4:color=white`,
					'-frames:v',
					'1',
					'-q:v',
					'4',
					made,
				],
				{ signal, timeout: 30_000 },
			);
			const name = `${randomUUID().slice(0, 8)}.jpg`;
			await dir.write(name, await readFile(made));
			return { sheet: join(dir.path, name), seconds };
		} finally {
			dir.close();
			await rm(temp, { recursive: true, force: true });
		}
	}

	// 给大小姐看的图：动图先拆成格子图（她的模型也只看得到动图第一格），静态图原样。
	async function imageForOjousama(source, channelId, agent = currentAgent()) {
		const signal = globalThis.AbortSignal.timeout(30_000);
		const got = await fetchSource(source, channelId, signal, agent);
		if (!ANIMATED.test(got.path)) {
			// 静态图：工作目录里的那个档（之后照样由附件那一关再开一次核对）；这次下载的留在工作目录给附件用（跟以前一样）。
			await got.dropScratch().catch(() => {});
			return { path: got.path, animated: false };
		}
		try {
			return {
				path: (await frameSheet(got.input, signal, agent)).sheet,
				animated: true,
			};
		} finally {
			await got.cleanup();
		}
	}

	const tools = [
		{
			name: 'gif_frames',
			description:
				'看動圖：模型只看得懂靜態圖，動圖（.gif 檔、Tenor／GIPHY／KLIPY 連結、mp4）用這個平均抽 6 格，拼成一張 3×2 的格子圖，再用 read_image 看那張（格子由左到右、上到下是時間順序）。source 給群友傳的圖存好的路徑，或動圖／分享頁的網址（貼在現在這個頻道的連結會直接用 Discord 附好的預覽）。被問到、或那張動圖跟話題有關時才用。',
			parameters: object(
				{ source: { type: 'string', minLength: 1, maxLength: 500 } },
				['source'],
			),
			output: {
				schema: object(
					{ ok: { type: 'boolean' }, message: { type: 'string' } },
					['ok'],
				),
				render: (_args, result) => [
					{
						type: 'text',
						text: result.ok ? result.message : '沒有做成：' + result.message,
					},
				],
			},
			execute: async ({ source }, exec) => {
				const signal = globalThis.AbortSignal.timeout(30_000);
				let got;
				try {
					got = await fetchSource(
						source,
						runtime.sourceForTurn?.(exec?.agent)?.channelId,
						signal,
						exec?.agent,
					);
					const { sheet, seconds } = await frameSheet(
						got.input,
						signal,
						exec?.agent,
					);
					return {
						ok: true,
						message: `做好了：${sheet}（${seconds ? `約 ${seconds.toFixed(1)} 秒，` : ''}6 格，左到右、上到下是時間順序${got.title ? `；網址上的描述：${got.title}` : ''}）。用 read_image 看這張。`,
					};
				} catch (error) {
					return {
						ok: false,
						message: String(error?.message ?? error).slice(0, 300),
					};
				} finally {
					await got?.cleanup?.();
				}
			},
		},
	];
	return { tools, imageForOjousama };
}

export function gifTools(runtime) {
	return gifToolkit(runtime).tools;
}
