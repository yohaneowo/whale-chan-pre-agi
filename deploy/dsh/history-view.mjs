const key = Symbol.for('dsh.discord.history-view.51a37');
const requests = new WeakMap();
const discordId = value => typeof value === 'string' && /^\d{16,22}$/u.test(value);
const messageOf = event => event?.data?.message ?? event?.data;
const attachments = new WeakMap();
const liveTurns = new WeakMap();
let authority;
// 聊天回放只放这么久以内的讯息；更早的不当成眼前的对话（要找旧事用记忆与聊天纪录搜寻）。
const REPLAY_MAX_AGE_MS=6*3600_000;
const snowflakeTime=id=>{ try { return Number((BigInt(id)>>22n)+1420070400000n); } catch { return NaN; } };
const replayStamp=at=>Number.isFinite(at) ? new Intl.DateTimeFormat('zh-TW',{timeZone:'Asia/Taipei',month:'2-digit',day:'2-digit',
	hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at)) : '時間不明';
// 回放的每一则都标上时间与说话的人（都取自 Discord 核对过的原讯息）；这次的那则再标明是不是在叫她
// （取桥接自己写的那行标头，群友的内文伪造不了换行）。
function replayText(current,native,live) {
	const when=replayStamp(Number.isFinite(current.at)?current.at:snowflakeTime(current.id));
	const who=current.name ? current.name+'：' : '';
	if (!live) return `［${when}，之前的訊息］${who}${current.text}`;
	const header=String(native?.content?.find(block=>block.type==='text')?.text??'').split('\n',1)[0];
	const how=/沒人叫你/u.test(header) ? '沒人叫你，是你自己想插一句，只說一兩句'
		: /沒人直接叫你/u.test(header) ? '沒人直接叫你，但大家在接你剛說的話' : '這則在叫你';
	return `［${when}，這次的新訊息；${how}］${who}${current.text}`;
}
// 她在这个频道对每则讯息实际送出的文字（桥接每次成功送出时记下，historyView.sent）。回放接上的「她当时的回答」
// 只用这里的，不从会话里抓（会话里有心跳另开一轮的定时输出、没送出去的草稿）。只记这次启动以后送出的。
const sentReplies=new Map();
const sentText=(channel,event)=>(sentReplies.get(channel+':'+event)??[]).join('\n').trim();
// #1 心跳在频道会话里跑的那一轮：会话 → 那一轮的提示讯息与频道（心跳开始时登记，结束就拿掉）。
const heartbeatTurns=new Map();
// 接上的回答用宿主产生的 assistant 讯息当形状（同一轮她自己的回答；没有就用之前最近一则），文字换成实际送出的。
function replyShape(session,whole,seq,start) {
	let shape;
	let open=false;
	for (const event of whole) {
		if (event.seq>=start) break;
		if (event.seq===seq) { open=true; continue; }
		if (event.seq>seq && (event.type==='turn/end' || origin(event))) { if (open && shape?.same) break; open=false; }
		if (event.type!=='assistant/message' || (event.seq>seq && !open)) continue;
		const message=derivedWithoutCursor(session,event);
		if (message?.role==='assistant') shape={message,same:open};
	}
	return shape?.message;
}

function origin(event) {
	if (event?.type !== 'user/message') return null;
	const source = messageOf(event)?.source;
	return source?.kind === 'user' && discordId(source.discordChannelId) &&
		discordId(source.discordMessageId) ? source : null;
}

function rootedEvents(session, sequences) {
	const stack = [...sequences];
	const seen = new Set();
	while (stack.length && seen.size < 20_000) {
		const seq = stack.pop();
		if (seen.has(seq)) continue;
		seen.add(seq);
		const event = session.eventAt(seq);
		if (event?.type === 'user/message' && event.surfaceOp?.op === 'replace') {
			for (const prior of event.sourceEventSeqs ?? []) {
				if (prior < seq) stack.push(prior);
			}
		}
	}
	return [...seen].sort((a,b)=>a-b).map(seq=>session.eventAt(seq));
}

function derivedWithoutCursor(session,event) {
	const message=session.deriveEventMessage(event);
	if (message?.role!=='assistant' || !message.source ||
		!Object.hasOwn(message.source,'replayState')) return message;
	const {replayState,...source}=message.source;
	return {...message,source};
}

async function replay(material,target,signal,liveId,recent=false) {
	const sources=new Map();
	for (const event of material) {
		const source=origin(event);
		if (source?.discordChannelId!==target.channelId) continue;
		sources.delete(source.discordMessageId);
		sources.set(source.discordMessageId,event);
	}
	// 聊天（有当轮讯息）时，太久以前的不再当成眼前的对话回放。时间照 Discord 讯息本身（讯息编号里的时间），
	// 不照进会话的时间（很晚才进会话的旧讯息也算旧的；部署前审查）。
	const since=Date.now()-REPLAY_MAX_AGE_MS;
	// #1：心跳那一轮没有当轮讯息，也照同样的时限（眼前的对话只算 6 小时内的）。
	const chosen=[...sources].filter(([id])=>(!liveId && !recent) || id===liveId || snowflakeTime(id)>=since).slice(-26);
	const eligible=await authority.eligible(target,chosen.map(([id])=>id),signal);
	const permitted=chosen.filter(([id])=>eligible.has(id));
	if (!permitted.length || (liveId && !eligible.has(liveId))) return [];
	const anchor=liveId??permitted.at(-1)[0];
	const rows=permitted.length>1
		? await authority.batch(target,permitted.map(([id])=>id),anchor,signal) : undefined;
	const principals=new Map();
	const verify=async ([id,event])=>{
		const current=await authority.source(target,id,signal,principals,rows);
		if (!current) return null;
		const native=messageOf(event);
		return {id,seq:event.seq,attachments:current.attachments,images:current.images,name:current.name,
			at:Number.isFinite(current.at)?current.at:snowflakeTime(id),message:{id:native.id,role:'user',source:native.source,
			content:[{type:'text',text:replayText(current,native,id===liveId)}]}};
	};
	const proven=[];
	if (liveId) {
		// 歷史回查之前先確定當輪來源，避免舊查詢耗盡當輪的讀取額度。
		const current=await verify(permitted.find(([id])=>id===liveId));
		if (!current) return [];
		proven.push(current);
	}
	// 超出一批的旧消息可以略过，保留当前消息的单笔校验额度。
	const history=permitted.filter(([id])=>id!==liveId &&
		(permitted.length===1 || rows?.has(id)));
	for (let start=0;start<history.length;start+=4) {
		signal?.throwIfAborted();
		const checked=await Promise.all(history.slice(start,start+4).map(verify));
		proven.push(...checked.filter(Boolean));
	}
	return proven.sort((a,b)=>a.seq-b.seq);
}

function loopNotice(message) {
	return message?.source?.kind==='loop-guard' && message.source.form==='notice';
}

function authoredInThisTurn(metadata, continueDiscord, heartbeatId) {
	const live=new Set((metadata.live??[]).filter(message=>
		['user','schedule','agent-message','subagent-settled'].includes(message?.source?.kind) ||
		(continueDiscord && loopNotice(message)) ||
		(heartbeatId && message?.id===heartbeatId)
	).map(message=>message.id));
	return event=>{
		const message=messageOf(event);
		return event.type==='user/message' && live.has(message?.id) && message?.source?.kind!=='runtime-context';
	};
}

async function project(metadata,options,target) {
	const {session,kind,turn,sequences,system}=metadata;
	const signal=options.signal;
	const whole=session.snapshotEvents();
	if (kind==='compaction') {
		const proven=await replay(rootedEvents(session,sequences),target,signal);
		const checked=await authority.eligible(target,proven.map(row=>row.id),signal);
		if (!checked.size) return null;
		return {messages:[...proven.filter(row=>checked.has(row.id)).map(row=>row.message),options.messages.at(-1)],compact:true};
	}
	const start=whole.findLast(event=>event.type==='turn/start'&&event.data.turn===turn)?.seq;
	if (start==null) return null;
	let liveDiscord=whole.findLast(event=>event.seq>start&&origin(event));
	// #1：这一轮是心跳（她自己想说话）：只认心跳登记的那则提示，而且是这个频道的。
	const beat=heartbeatTurns.get(session.id);
	const heartbeatId=beat?.channelId===target.channelId && (metadata.live??[]).some(message=>message?.id===beat.id) ? beat.id : null;
	if (heartbeatId && liveDiscord) return null;
	const loopContinuation=(metadata.live??[]).some(loopNotice);
	if (!liveDiscord && loopContinuation && !heartbeatId) {
		// 防重复提示可能另开一轮，只有原 Discord 消息仍属当前请求才续跑。
		liveDiscord=whole.findLast(event=>{
			const prior=origin(event);
			return prior?.discordChannelId===target.channelId && authority.live(target,prior.discordMessageId);
		});
		if (!liveDiscord) return null;
	}
	const source=origin(liveDiscord);
	if (source && (source.discordChannelId!==target.channelId ||
		!authority.live(target,source.discordMessageId))) return null;
	const proven=await replay(whole,target,signal,source?.discordMessageId,Boolean(heartbeatId));
	const hints=source && authority.live(target,source.discordMessageId)
		? await authority.memories(target,signal) : [];
	const verified=await authority.eligible(target,[...new Set([...proven.map(row=>row.id),...hints.map(row=>row.id)])],signal);
	if (source && (source.discordChannelId!==target.channelId || !authority.live(target,source.discordMessageId) ||
		!verified.has(source.discordMessageId) || !proven.some(row=>row.id===source.discordMessageId))) return null;
	const bySeq=new Map(proven.filter(row=>verified.has(row.id)).map(row=>[row.seq,row]));
	// 回放的旧讯息后面接上她当时在这个频道实际送出的回答（只取文字）：不然一串旧问题看起来都还没回。
	const replies=new Map();
	// #1：这次启动以前送出的回答（重启后 sentReplies 是空的）：从原文帐本找她挂了回覆的讯息补上，
	// 不然重启后回放里的旧问题看起来都还没回（心跳会去重答）。
	const missing=[...bySeq].filter(([seq,row])=>seq<start && !sentText(target.channelId,row.id)).map(([,row])=>row.id);
	let archived=new Map();
	if (missing.length) try { archived=await authority.replies?.(target,missing,signal) ?? new Map(); } catch { archived=new Map(); }
	for (const [seq,row] of bySeq) {
		if (seq>=start) continue;
		const text=sentText(target.channelId,row.id) || archived.get(row.id) || '';
		const shape=text && replyShape(session,whole,seq,start);
		if (shape) replies.set(seq,{...shape,id:'verified-reply-'+seq,content:[{type:'text',text}]});
	}
	const current=authoredInThisTurn(metadata,Boolean(source),heartbeatId);
	// #1：心跳送出去的话留在对话里：照那一轮的提示讯息在会话里的位置，放她实际送出的那句（只放回放时限内的）。
	let said;
	try { said=await authority.said?.(target) ?? []; } catch { said=[]; }
	const heard=new Map(said.filter(row=>Date.now()-row.at<=REPLAY_MAX_AGE_MS && typeof row.text==='string' && row.text.trim())
		.map(row=>[row.prompt,{text:row.text.trim(),replyTo:row.replyTo}]));
	// #1：心跳那句用 Discord 回覆掛在某则下面时，回放在那句前面注明掛在谁哪一则下面（只认这次回放里核对过的那则；
	// 看不到的就不提），之后她才知道那句是在回谁。那则本身不会再接上这句（帐本里心跳送的回覆不算「当时的回答」）。
	const replied=new Map([...bySeq.values()].map(row=>[row.id,row]));
	const result=system?[system]:[];
	const guide=source ? await authority.guide(target,source.discordMessageId) : '';
	if (guide) result.push({id:'verified-tool-guide-'+liveDiscord.seq,role:'user',source:{kind:'runtime-context'},
		content:[{type:'text',text:guide}]});
	const memories=hints.filter(row=>verified.has(row.id)).map(row=>row.text);
	if (memories.length) result.push({id:'verified-memory-'+liveDiscord.seq,role:'user',source:{kind:'runtime-context'},
		content:[{type:'text',text:'本頻道有原始來源可核對的記憶\n'+memories.join('\n')}]});
	let currentInput=false;
	for (const event of whole) {
		const retained=bySeq.get(event.seq);
		if (retained) {
			if (event.seq>start) {
				currentInput=true;
				const allowed=new Set(retained.attachments);
				const notes=historyView.notes(session,retained.id).filter(row=>allowed.has(row.id)).map(row=>row.text);
				if (retained.images?.length) {
					notes.push('本輪 Discord 圖片附件編號：'+retained.images.join('、'));
				}
				if (notes.length) result.push({id:'verified-attachments-'+event.seq,role:'user',source:{kind:'runtime-context'},
					content:[{type:'text',text:notes.join('\n')}]});
			}
			result.push(retained.message);
			if (event.seq<start && replies.has(event.seq)) result.push(replies.get(event.seq));
		} else if (event.seq<start && event.type==='user/message' && heard.has(messageOf(event)?.id)) {
			const shape=replyShape(session,whole,event.seq,start);
			const line=heard.get(messageOf(event).id);
			const quoted=line.replyTo && replied.get(line.replyTo);
			if (shape && quoted) result.push({id:'verified-heartbeat-reply-'+event.seq,role:'user',source:{kind:'runtime-context'},
				content:[{type:'text',text:`（你下面這句是用 Discord 回覆掛在${quoted.name ? ' '+quoted.name+' ' : ''}${replayStamp(quoted.at)} 那則訊息下面。）`}]});
			if (shape) result.push({...shape,id:'verified-heartbeat-'+event.seq,content:[{type:'text',text:line.text}]});
		} else if (event.seq>start && !origin(event) && current(event)) {
			const message=derivedWithoutCursor(session,event);
			if (message) { result.push(message); currentInput=true; }
		} else if (event.seq>start && ['assistant/message','tool/result'].includes(event.type)) {
			const message=derivedWithoutCursor(session,event);
			if (message) result.push(message);
		}
	}
	return currentInput && (!source || authority.live(target,source.discordMessageId))
		? {messages:result,compact:false} : null;
}

export const historyView=Object.freeze({
	install(provider) { authority=provider; },
	mark(options,metadata) {
		if (metadata.kind==='chat') {
			const previous=liveTurns.get(metadata.session);
			const inputs=previous?.turn===metadata.turn ? previous.inputs : new Map();
			for (const message of metadata.live??[]) inputs.set(message.id,message);
			liveTurns.set(metadata.session,{turn:metadata.turn,inputs});
			metadata={...metadata,live:[...inputs.values()]};
		}
		requests.set(options,metadata);
		return options;
	},
	owns(id) { return authority?.owns(id)===true; },
	// #1：心跳那一轮开始时登记（会话、提示讯息、频道），结束时拿掉。
	heartbeat: Object.freeze({
		begin(session,id,channelId) { if (discordId(channelId) && id) heartbeatTurns.set(session,{id,channelId}); },
		end(session,id) { if (heartbeatTurns.get(session)?.id===id) heartbeatTurns.delete(session); },
		active(session) { return heartbeatTurns.get(session)?.id; },
	}),
	// 桥接每次成功送出（她的回答、补的那句、画室的那句）都记一笔：哪个频道、回应哪则讯息、送了什么。
	sent(channel,event,text) {
		if (!discordId(channel) || !discordId(event) || typeof text!=='string' || !text.trim()) return;
		const key=channel+':'+event;
		const rows=sentReplies.get(key)??[];
		sentReplies.delete(key);
		sentReplies.set(key,[...rows,text.trim().slice(0,1000)].slice(-6));
		// #1：也记到磁碟（重启后 sentReplies 是空的；回放与心跳要知道她当时回了哪则、回了什么）。
		try { authority?.remember?.(channel,event,text.trim().slice(0,1000)); } catch { /* 记不下来只影响重启后的回放。 */ }
		if (sentReplies.size>2048) sentReplies.delete(sentReplies.keys().next().value);
	},
	note(session,event,notes) { attachments.set(session,{event,notes}); },
	notes(session,event) {
		const row=attachments.get(session);
		return row?.event===event ? row.notes : [];
	},
	async apply(options) {
		const metadata=requests.get(options);
		const id=options.sessionId;
		const parent=metadata?.session?.header?.parentSession;
		// 由現行橋接或原生子會話的真父 ID 決定歷史邊界。
		const selected=authority?.owns(id)?id:parent?await authority?.ancestor(parent,options.signal):null;
		if (!selected) return undefined;
		if (!metadata) return null;
		const target=await authority.route(selected,options.signal);
		if (!target) return null;
		if (metadata.kind==='heartbeat') return metadata.channelId===target.channelId ? undefined : null;
		return project(metadata,options,target);
	},
});

if (globalThis[key]) throw Error('歷史檢視已註冊');
Object.defineProperty(globalThis,key,{value:historyView});
