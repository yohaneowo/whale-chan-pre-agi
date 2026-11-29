// 日记本上锁的 DSH 外挂：把读写档工具换成上锁的版本、bash 以外的子程序也改走 dsh-tools、不准提权到
// danger-full-access。设计与部署见 deploy/lock/README.md；逻辑在 tools-lock-core.mjs。
// 要跟 cordis.patch.yml 一起用：sandbox 的 runnerCommand 指到 run.py、停用原本的 fs-sandbox。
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
} from './tools-lock-core.mjs';

export const name = 'tools-lock';
export const inject = ['tools', 'subprocess', 'sandboxPolicy'];

export const Config = z.object({
	socket: z.string().default('/run/dsh-tools/tools.sock'),
	runner: z.array(z.string()).default([]),
	toolsGroup: z.string().default('dsh-tools'),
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
	const lock = createToolsLock({
		runner: [...runner, '--socket', config.socket],
		fsTools: config.fsTools,
		routeTools: config.routeTools,
	});
	let toolsGid;
	try {
		toolsGid = groupId(readFileSync('/etc/group', 'utf8'), config.toolsGroup);
	} catch {
		toolsGid = undefined;
	}
	const io = createBrokerIO({
		socket: config.socket,
		toolsGid,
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
	ctx.inject(['approval'], (inner) => {
		guarded = wrapMethod(
			inner,
			inner.get('approval'),
			'request',
			(original) =>
				async function (request, ...rest) {
					if (lock.rejectsEscalation(request)) return 'rejected';
					return original.call(this, request, ...rest);
				},
		);
	});
	journal(
		`已上锁：读写档工具先请 ${config.toolsGroup} 开档` +
			`，子程序改道 ${routed ? '有' : '没有'}，模式夹住 ${clamped ? '有' : '没有'}` +
			`，${toolsGid === undefined ? '找不到群组 ' + config.toolsGroup : 'gid ' + toolsGid}`,
	);
	setTimeout(() => {
		if (!guarded) journal('提权拦截还没接上（approval 服务不在）');
	}, 30000).unref?.();
}
