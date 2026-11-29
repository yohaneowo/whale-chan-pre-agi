// 日记本上锁的 DSH 外挂：把读写档工具换成上锁的版本、bash 与其他子程序依会话的可见范围交给不同帐号的执行代理、
// 不准提权到 danger-full-access。设计与部署见 deploy/lock/README.md；逻辑在 tools-lock-core.mjs。
// 要跟 cordis.patch.yml 一起用：sandbox 的 runnerCommand 指到 run.py（不带 socket）、停用原本的 fs-sandbox。
import { readFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { FsError } from '@deepseek-ai/dsh-fs';
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local';
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox';
import z from '@deepseek-ai/schemastery';
import {
	FS_TOOLS,
	ROUTE_TOOLS,
	createBrokerIO,
	createToolsLock,
	groupId,
	lockFileSystem,
	lockReadiness,
} from './tools-lock-core.mjs';

export const name = 'tools-lock';
export const inject = ['tools', 'subprocess', 'sandboxPolicy'];

// classes：[{ name, socket, roots, tmp, group }]（group：那个帐号的群组名，新档交给它）；
// remaps：[{ from, class, workspace }]（会话工作目录在帐号进不去的地方，例如心跳会话）。
export const Config = z.object({
	runner: z.array(z.string()).default([]),
	classes: z.array(z.any()).default([]),
	remaps: z.array(z.any()).default([]),
	fsTools: z.array(z.string()).default(FS_TOOLS),
	routeTools: z.array(z.string()).default(ROUTE_TOOLS),
	fs: z.any(),
});

const journal = (text) => process.stdout.write(`[tools-lock] ${text}\n`);

// 把服务上的一个方法换掉，停用外挂时换回来。
function wrapMethod(ctx, service, method, make) {
	if (!service || typeof service[method] !== 'function') return false;
	const original = service[method];
	service[method] = make(original);
	ctx.on('dispose', () => {
		service[method] = original;
	});
	return true;
}

export function apply(ctx, config) {
	const runner = config.runner;
	if (!runner.length) throw new Error('tools-lock：config.runner 没设');
	if (!config.classes.length)
		throw new Error('tools-lock：config.classes 没设');
	let groups = '';
	try {
		groups = readFileSync('/etc/group', 'utf8');
	} catch {
		groups = '';
	}
	const classes = config.classes.map((cls) => ({
		...cls,
		gid: groupId(groups, cls.group ?? ''),
	}));
	const lock = createToolsLock({
		runner,
		classes,
		remaps: config.remaps,
		fsTools: config.fsTools,
		routeTools: config.routeTools,
	});
	const io = createBrokerIO({
		deps: { net, fsp, os, Buffer, setTimeout, clearTimeout },
	});
	const Locked = lockFileSystem(
		SandboxedFileSystem,
		LocalFileSystem,
		FsError,
		lock,
		io,
	);
	const fsConfig = (SandboxedFileSystem.Config ?? LocalFileSystem.Config)(
		config.fs ?? {},
	);
	ctx.plugin(Locked, fsConfig);

	ctx.on('tools/execute', (exec, next) => lock.wrapExecute(exec, next));

	const routed = wrapMethod(
		ctx,
		ctx.get('subprocess'),
		'spawn',
		(original) =>
			function (request, ...rest) {
				return original.call(this, lock.routeSpawn(request), ...rest);
			},
	);
	const clamped = wrapMethod(
		ctx,
		ctx.get('sandboxPolicy'),
		'resolve',
		(original) =>
			function (...args) {
				return lock.clampPolicy(original.apply(this, args));
			},
	);
	let guarded = false;
	// #86 第 11 条：三道拦截都确定了才印一次「上锁就绪」（或「上锁不完整」）；部署只认这一行。
	let reported = false;
	const report = () => {
		if (reported) return;
		reported = true;
		journal(lockReadiness({ routed, clamped, guarded }));
	};
	ctx.inject(['approval'], (inner) => {
		guarded = wrapMethod(
			inner,
			inner.get('approval'),
			'request',
			(original) =>
				async function (request, ...rest) {
					// 失败就拒绝：判断本身出错也当成拒绝。
					let reject;
					try {
						reject = lock.rejectsEscalation(request);
					} catch {
						reject = true;
					}
					if (reject) return 'rejected';
					return original.call(this, request, ...rest);
				},
		);
		if (guarded) report();
	});
	journal(
		`已上锁：工作区 ${classes
			.map(
				(cls) =>
					`${cls.name}（${cls.gid === undefined ? '找不到群组 ' + cls.group : 'gid ' + cls.gid}）`,
			)
			.join('、')}` +
			`，子程序改道 ${routed ? '有' : '没有'}，模式夹住 ${clamped ? '有' : '没有'}`,
	);
	if (guarded) report();
	setTimeout(() => {
		if (!guarded) {
			journal('提权拦截还没接上（approval 服务不在）');
			report();
		}
	}, 30000).unref?.();
}
