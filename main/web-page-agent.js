'use strict';
// 网页 AI 自动提问与读回答 + Hub 圆桌群聊（2026-10-28 起，2026-12-07 升级圆桌群聊父子网页架构）。
// 填字、发送、读回答复用 AI 圆桌 lite v0.9.1 的网页脚本（core/web-roundtable/lite-vendor）：
// 支持内嵌页（Electron WebContentsView 隔离世界）与真浏览器停靠页（按需本地 CDP 隔离世界）。
// 每场圆桌群聊拥有下属成员 AI 网页会话（一一对应），侧栏以「圆桌父节点 → 成员 AI 网页子节点」树形呈现。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isProxyWarning } = require('./web-session-load-error');
const { composePrompts, KIND_NAMES, STYLE_NAMES } = require('../core/web-roundtable/hub-prompts');

const VENDOR = path.join(__dirname, '..', 'core', 'web-roundtable', 'lite-vendor');
const WORLD_ID = 1207;
const SUPPORTED = Object.freeze(['deepseek', 'chatgpt', 'gemini', 'kimi', 'qwen', 'doubao']);
const ACTIVE = new Set(['queued', 'preparing', 'sending', 'sent', 'streaming', 'unconfirmed']);
const LABELS = Object.freeze({
  queued: '排队中', preparing: '检查网页', sending: '正在发送', sent: '等待回答',
  streaming: '正在回答', unconfirmed: '发送待确认', done: '已完成', attention: '需要确认',
  error: '没有发出', stopped: '已停止', skipped: '已跳过',
});
const MAX_TABLES = 60;
const MAX_MEMBERS = 6;
const POLL_MS = 1000;
const CALL_TIMEOUT_MS = 90000;

const SHIM = `(()=>{if(globalThis.__hubLiteShim)return;
 const listeners=[],events=[];
 const runtime={id:'hub-web-roundtable',sendMessage(m){events.push(m);if(events.length>400)events.splice(0,events.length-400);return Promise.resolve({ok:true});},onMessage:{addListener(fn){listeners.push(fn);}}};
 try{const c=globalThis.chrome&&typeof globalThis.chrome==='object'?globalThis.chrome:(globalThis.chrome={});Object.defineProperty(c,'runtime',{value:runtime,configurable:true});}catch(e){globalThis.chrome={runtime};}
 globalThis.__hubLiteShim={
  call(message){return new Promise(resolve=>{let settled=false;const respond=r=>{if(!settled){settled=true;resolve(r);}};
   if(!listeners.length){respond({ok:false,error:'网页脚本未就绪'});return;}
   for(const fn of listeners){try{fn(message,{id:runtime.id},respond);}catch(e){respond({ok:false,error:e.message});}}});},
  drain(){return events.splice(0);}
 };})();`;
let pageScript = null;
function script() {
  if (!pageScript) {
    const vendor = fs.readFileSync(path.join(VENDOR, 'content.js'), 'utf8');
    const recovery = fs.readFileSync(path.join(VENDOR, '..', 'page-recovery.js'), 'utf8');
    // One insertion point inside lite's closure. Neither the page nor the renderer gets its private API.
    const end = vendor.lastIndexOf('globalThis.__yuanzhuoLite=');
    if (end < 0) throw new Error('网页脚本版本不兼容，未发送。请更新圆桌组件。');
    pageScript = [SHIM, fs.readFileSync(path.join(VENDOR, 'adapters.js'), 'utf8'),
      vendor.slice(0,end), recovery, vendor.slice(end), 'true'].join('\n;\n');
  }
  return pageScript;
}

// 认对话只看「网站 + 路径」：同一个对话的网址后面常带着会变的参数。
const chatUrl = url => { try { const u = new URL(url); return u.origin + u.pathname; } catch { return ''; } };
// 哪种路径算对话，和网页脚本用同一份（多账号的 /u/1/app/、自定义助手的 /g/…/c/ 都在里面）。
let adapters = null;
const chatPath = site => (adapters ||= require('vm').runInNewContext(fs.readFileSync(path.join(VENDOR, 'adapters.js'), 'utf8') + '\n;globalThis.YuanzhuoAdapters'))[site].conversation;
const isChat = (site, url) => { try { const p = decodeURIComponent(new URL(url).pathname); return chatPath(site).test(p) && !/^\/(?:chat\/local[_-]|c\/local-chatgpt)/.test(p); } catch { return false; } };
// 这位成员上一轮在哪个对话里问的。没问过 = null；问过却没记到对话地址 = known:false。
function lastChat(table, round, member, site) {
  let asked = null;
  for (const r of table.rounds.slice(0, table.rounds.indexOf(round)).reverse()) {
    const j = r.jobs.find(x => x.member === member && x.phase === 'attempted');
    if (!j) continue;
    const url = chatUrl(j.url);
    if (isChat(site, url)) return { url, known: true };
    asked ||= { url, known: false };
    if (r.fresh) break;
  }
  return asked;
}

const atGate = wc => isProxyWarning(wc.getURL?.());
async function run(wc, code) {
  if (atGate(wc)) throw new Error('公司网络拦截了网页，请先打开原网页放行。');
  return wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }], true);
}
const within = (promise, ms, label) => {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
};
async function ensureScript(wc) {
  const ready = await run(wc, 'typeof __hubLiteShim==="object"&&!!globalThis.__yuanzhuoLite').catch(() => false);
  if (!ready) await run(wc, script());
}
async function probeComposer(wc, site, ms = 3500) {
  if (!wc.executeJavaScriptInIsolatedWorld) return {};
  return within((async () => {
    await ensureScript(wc);
    return run(wc, '__hubLiteShim.probeComposer(' + JSON.stringify(site) + ')');
  })(), ms, '输入框检查超时').catch(() => ({}));
}
async function pageCall(wc, message) {
  await within(ensureScript(wc), 15000, '网页脚本没有就绪，请打开原网页检查加载状态。');
  const result = await within(run(wc, `__hubLiteShim.call(${JSON.stringify(message)})`), CALL_TIMEOUT_MS, '网页没有在 90 秒内回应，请打开原网页查看');
  if (!result?.ok) throw Object.assign(new Error(result?.error || '网页没有确认操作，请打开原网页检查。'), { code: result?.code, question: result?.question, notSent: result?.notSent });
  return result;
}
async function drain(wc) {
  return run(wc, 'typeof __hubLiteShim==="object"?__hubLiteShim.drain():null').catch(() => null);
}

function createWebRoundtable({ dataDir, web, onChanged = () => {}, now = Date.now, logger = console }) {
  const file = path.join(dataDir, 'web-roundtables.json');
  let tables = [];
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(saved?.tables)) tables = saved.tables.filter(t => t && typeof t.id === 'string' && Array.isArray(t.members) && Array.isArray(t.rounds));
    for (const t of tables) for (const r of t.rounds) for (const j of r.jobs) if (ACTIVE.has(j.status)) {
      j.reextracting = false;
      j.status = j.phase === 'attempted' ? 'attention' : 'error';
      j.error = j.phase === 'attempted' ? 'Hub 重启前这位成员已经发出提问，回答没读完。可点「重新提取」接着读，不会重发。' : 'Hub 重启前还没发出，可点「重新发送」。';
    }
  } catch (e) { if (e.code !== 'ENOENT') logger.warn('[web-roundtable] 记录无法读取，按空列表启动：', e.message); }
  // 启动时只对圆桌自己新建的专属成员（ownedMembers）恢复 roundtableId 标记，绝不给用户原有网页打标，避免删圆桌误关原有网页
  try {
    const existingItems = web.state().items || [];
    const claimedOwned = new Set();
    for (const t of tables) {
      const ownedList = Array.isArray(t.ownedMembers) ? t.ownedMembers : [];
      const ownedSet = new Set(ownedList);
      for (const id of t.members) {
        const item = existingItems.find(i => i.id === id);
        if (!item) continue;
        if (ownedSet.has(id) && !claimedOwned.has(id)) {
          claimedOwned.add(id);
          if (!item.roundtableId) web.setRoundtable?.(id, t.id);
        } else if (!ownedSet.has(id) && item.roundtableId === t.id) {
          web.setRoundtable?.(id, '');
        }
      }
    }
  } catch {}

  const watching = new Map();
  let timer = null, saveTimer = null, emitTimer = null, disposed = false;
  // Membership includes existing pages added by the user, regardless of ownership.
  web.setRoundtableLookup?.((id, tableId) => !disposed && tables.some(t => (!tableId || t.id === tableId) && t.members.includes(id)));

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const tmp = file + '.' + crypto.randomUUID() + '.tmp';
      try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(tmp, JSON.stringify({ version: 1, tables }, null, 2), 'utf8'); fs.renameSync(tmp, file); }
      catch (e) { try { fs.unlinkSync(tmp); } catch {} logger.warn('[web-roundtable] 保存失败：', e.message); }
    }, 300);
  }
  function emit() { clearTimeout(emitTimer); emitTimer = setTimeout(() => onChanged(state()), 80); }
  const changed = () => { save(); emit(); };

  const releaseMember = id => {
    if (!tables.some(t => t.members.includes(id))) web.cancelWarm?.(id);
    web.releaseUnusedDocks?.();
  };
  function memberInfo(id) {
    const item = web.state().items.find(i => i.id === id);
    if (!item) return { id, exists: false, name: '已关闭的网页', site: '', logo: '', title: '', status: 'closed' };
    return {
      id, exists: true, name: item.siteName, site: item.site, logo: item.logo,
      title: item.displayTitle, status: item.status, unread: !!item.unread,
      engine: item.engine || 'embed', error: item.error || '', ...web.warmInfo?.(id),
    };
  }
  const label = id => memberInfo(id).name;
  // 问题发出后才遇到确认页，正停着等放行。
  const readingAtGate = job => { const p = watching.get(job.requestId)?.pendingRead; return !!p && !p.historyUntil; };
  function publicTable(t) {
    const gateState = job => {
      // 问题发出后才遇到确认页：同样要给手动放行入口，放行后接着读，不重发。
      const gateReading = readingAtGate(job);
      const gateBlocked = (gateReading || !!job.waitingForSite && job.status === 'preparing') && web.warmInfo?.(job.member)?.warm === 'blocked';
      return {gateBlocked, gateReading:gateBlocked && gateReading, gateManualOnly:gateBlocked && !!web.warmInfo?.(job.member)?.gateManualOnly,
        gateConsent:gateBlocked && web.state().autoPassGate === null && !web.warmInfo?.(job.member)?.gateManualOnly,
        waitingForSite:!!job.waitingForSite && !gateBlocked && job.status === 'preparing'};
    };
    return {
      ...t,
      memberInfo: t.members.map(memberInfo),
      busy: t.rounds.some(r => r.jobs.some(j => ACTIVE.has(j.status))),
      rounds: t.rounds.map(r => ({
        ...r,
        kindName: KIND_NAMES[r.kind] + (r.kind === 'discuss' ? ' · ' + STYLE_NAMES[r.style || 'debate'] : ''),
        jobs: r.jobs.map(j => ({
          id: j.id, member: j.member, status: j.status, revision:j.requestId,
          statusText: watching.get(j.requestId)?.pendingRead?.historyUntil ? '等待网页显示历史消息…' :
            watching.get(j.requestId)?.pendingRead ? '等待放行后继续读取…' : j.reextracting ? '正在重新提取…' :
            j.status === 'preparing' && j.waitingForSite ? '公司网络拦截，等待放行…' : LABELS[j.status] || j.status,
          ...gateState(j),
          reextracting: !!j.reextracting, recoveryRequired: !!j.recoveryRequired, allowSelection: !!j.allowSelection,
          text: j.text || '', error: j.error || '', prompt: j.prompt, mode: j.mode || '',
          url: j.url || '', updatedAt: j.updatedAt,
        })),
      })),
    };
  }
  function candidates() {
    return web.state().items.filter(i => SUPPORTED.includes(i.site)).map(i => ({
      id: i.id, site: i.site, siteName: i.siteName, logo: i.logo,
      roundtableId: i.roundtableId || '', title: i.displayTitle, status: i.status,
    }));
  }
  function state() {
    return { ok: true, autoPassGate:web.state().autoPassGate, tables: tables.map(publicTable), candidates: candidates(), supported: SUPPORTED, kinds: KIND_NAMES, styles: STYLE_NAMES };
  }
  const findTable = id => { const t = tables.find(x => x.id === id); if (!t) throw new Error('这个圆桌群聊已不存在'); return t; };

  // 支持两种创建方式：
  // 1) sites: ['deepseek', 'chatgpt', 'kimi'] —— 一步创建圆桌群聊并自动建好它下属的各家 AI 网页成员；
  // 2) members: ['web-xxx', 'web-yyy'] —— 绑定已有网页会话（兼容旧接口与测试）。
  function create({ members, sites, captain, captainSite, title } = {}) {
    const tableId = 'wrt-' + crypto.randomUUID().slice(0, 12);
    let ids = [];
    const createdWebIds = [];
    if (Array.isArray(sites) && sites.length) {
      const uniqueSites = [...new Set(sites.map(s => String(s || '').trim()).filter(Boolean))];
      if (uniqueSites.length < 2 || uniqueSites.length > MAX_MEMBERS) throw new Error(`请选 2–${MAX_MEMBERS} 家网页 AI 组成圆桌群聊。`);
      for (const s of uniqueSites) {
        if (!SUPPORTED.includes(s)) throw new Error(`暂不支持 ${s} 参与圆桌自动讨论。`);
      }
      for (const s of uniqueSites) {
        const created = web.create({ site: s, identity: 'main', roundtableId: tableId });
        createdWebIds.push(created.id);
        ids.push(created.id);
      }
    } else {
      ids = Array.isArray(members) ? [...new Set(members.map(String))] : [];
      if (ids.length < 2 || ids.length > MAX_MEMBERS) throw new Error(`请选 2–${MAX_MEMBERS} 个网页 AI 当成员。`);
      const items = web.state().items;
      for (const id of ids) {
        const item = items.find(i => i.id === id);
        if (!item) throw new Error('有成员对应的网页会话已关闭，请重新选择。');
        if (!SUPPORTED.includes(item.site)) throw new Error(`${item.siteName} 暂不支持自动提问。`);
      }
    }
    const items = web.state().items;
    let lead = ids.includes(captain) ? captain : '';
    if (!lead && captainSite) lead = ids.find(id => items.find(i => i.id === id)?.site === captainSite) || '';
    if (!lead) lead = ids.find(id => items.find(i => i.id === id)?.site === 'deepseek') || ids[0];
    const t = now();
    const table = {
      id: tableId,
      title: String(title || '').trim().slice(0, 80),
      members: ids,
      ownedMembers: createdWebIds,
      captain: lead,
      createdAt: t,
      updatedAt: t,
      rounds: [],
    };
    const previous = tables;
    tables = [table, ...tables];
    if (tables.length > MAX_TABLES) tables = tables.filter((x, i) => i < MAX_TABLES || x.rounds.some(r => r.jobs.some(j => ACTIVE.has(j.status))));
    for (const old of previous) if (!tables.includes(old)) old.members.forEach(releaseMember);
    ids.forEach(id => web.prewarm?.(id, emit));
    changed();
    return { ...state(), tableId: table.id };
  }

  function update({ tableId, members, sites, captain, captainSite, title } = {}) {
    const table = findTable(tableId);
    const previous = table.members;
    if (Array.isArray(sites) && sites.length) {
      const uniqueSites = [...new Set(sites.map(s => String(s || '').trim()).filter(Boolean))];
      if (uniqueSites.length < 2 || uniqueSites.length > MAX_MEMBERS) throw new Error(`请保留 2–${MAX_MEMBERS} 位成员。`);
      for (const s of uniqueSites) if (!SUPPORTED.includes(s)) throw new Error(`暂不支持 ${s} 参与圆桌自动讨论。`);
      const items = web.state().items;
      const nextIds = [];
      table.ownedMembers = Array.isArray(table.ownedMembers) ? table.ownedMembers : [];
      for (const s of uniqueSites) {
        const existingId = table.members.find(id => items.find(i => i.id === id)?.site === s);
        if (existingId) {
          nextIds.push(existingId);
        } else {
          const created = web.create({ site: s, identity: 'main', roundtableId: table.id });
          table.ownedMembers.push(created.id);
          nextIds.push(created.id);
        }
      }
      for (const oldId of table.members) {
        if (!nextIds.includes(oldId)) {
          if (table.ownedMembers.includes(oldId)) {
            try { web.close(oldId); } catch {}
            table.ownedMembers = table.ownedMembers.filter(x => x !== oldId);
          } else {
            const item = items.find(i => i.id === oldId);
            if (item?.roundtableId === table.id) web.setRoundtable?.(oldId, '');
          }
        }
      }
      table.members = nextIds;
      const refreshed = web.state().items;
      if (captainSite) {
        const hit = nextIds.find(id => refreshed.find(i => i.id === id)?.site === captainSite);
        if (hit) table.captain = hit;
      }
      if (!nextIds.includes(table.captain)) {
        table.captain = nextIds.find(id => refreshed.find(i => i.id === id)?.site === 'deepseek') || nextIds[0];
      }
    } else if (members !== undefined) {
      const ids = [...new Set((members || []).map(String))];
      if (ids.length < 2 || ids.length > MAX_MEMBERS) throw new Error(`请保留 2–${MAX_MEMBERS} 位成员。`);
      const items = web.state().items;
      if (ids.some(id => !items.find(i => i.id === id && SUPPORTED.includes(i.site)))) throw new Error('有成员对应的网页会话不可用，请重新选择。');
      const owned = new Set(Array.isArray(table.ownedMembers) ? table.ownedMembers : []);
      for (const oldId of table.members) {
        if (!ids.includes(oldId) && !owned.has(oldId)) {
          const item = items.find(i => i.id === oldId);
          if (item?.roundtableId === table.id) web.setRoundtable?.(oldId, '');
        }
      }
      table.members = ids;
      if (!ids.includes(table.captain)) table.captain = ids.find(id => items.find(i => i.id === id)?.site === 'deepseek') || ids[0];
    }
    if (captain !== undefined) {
      if (!table.members.includes(captain)) throw new Error('队长必须是圆桌成员。');
      table.captain = captain;
    }
    if (title !== undefined) table.title = String(title || '').trim().slice(0, 80);
    table.updatedAt = now();
    for (const id of previous) if (!table.members.includes(id)) {
      for (const round of table.rounds) for (const job of round.jobs) {
        if (job.member === id && job.phase === 'not_sent' && ACTIVE.has(job.status)) void stopJob(job,false);
      }
      releaseMember(id);
    }
    for (const id of table.members) if (!previous.includes(id)) web.prewarm?.(id, emit);
    changed();
    return state();
  }

  function remove({ tableId, closeMembers = true } = {}) {
    const table = findTable(tableId);
    for (const r of table.rounds) for (const j of r.jobs) if (ACTIVE.has(j.status)) void stopJob(j, false);
    const items = web.state().items;
    const owned = new Set(Array.isArray(table.ownedMembers) ? table.ownedMembers : []);
    for (const id of table.members) {
      const item = items.find(i => i.id === id);
      if (!item) continue;
      if (closeMembers && owned.has(id)) {
        try { web.close(id); } catch {}
      } else if (item.roundtableId === table.id) {
        web.setRoundtable?.(id, '');
      }
    }
    tables = tables.filter(t => t !== table);
    table.members.forEach(releaseMember);
    changed();
    return state();
  }

  function ask({ tableId, kind = 'ask', text = '', style = 'debate', depth = '简要结论', fresh = false, customTemplate = '' } = {}) {
    const table = findTable(tableId);
    if (table.rounds.some(r => r.jobs.some(j => ACTIVE.has(j.status)))) throw new Error('上一轮还有成员在回答，等它们答完或停止后再发。');
    const missing = table.members.filter(id => !web.state().items.some(i => i.id === id));
    if (missing.length) throw new Error('有成员对应的下属网页已关闭，请点「编辑成员」补齐或更换。');
    const prompts = composePrompts(kind, text, table, {
      captain: table.captain,
      depth,
      style: style === 'collab' ? 'collab' : 'debate',
      label,
      customTemplate: String(customTemplate || '').trim(),
    });
    const t = now();
    const round = {
      id: 'r-' + crypto.randomUUID().slice(0, 8),
      kind,
      style: kind === 'discuss' ? (style === 'collab' ? 'collab' : 'debate') : undefined,
      prompt: kind === 'ask' ? text : text.trim(),
      depth: kind === 'summary' ? depth : undefined,
      fresh: kind === 'ask' && !!fresh,
      createdAt: t,
      jobs: prompts.map(p => ({
        id: crypto.randomUUID(), requestId: crypto.randomUUID(), member: p.member, prompt: p.prompt,
        status: 'queued', phase: 'not_sent', text: '', error: '', baseline: null, anchor: null, url: '', mode: '', updatedAt: t,
      })),
    };
    if (!table.title && kind === 'ask') table.title = text.replace(/\s+/g, ' ').trim().slice(0, 40);
    table.rounds.push(round);
    table.updatedAt = t;
    changed();
    for (const job of round.jobs) void dispatch(table, round, job);
    return { ...state(), tableId: table.id, roundId: round.id };
  }

  function previewPrompts({ tableId, kind = 'ask', text = '', style = 'debate', depth = '简要结论', customTemplate = '' } = {}) {
    const table = findTable(tableId);
    const prompts = composePrompts(kind, text, table, {
      captain: table.captain,
      depth,
      style: style === 'collab' ? 'collab' : 'debate',
      label,
      customTemplate: String(customTemplate || '').trim(),
    });
    return { ok: true, prompts: prompts.map(p => ({ member: p.member, name: label(p.member), prompt: p.prompt })) };
  }

  function set(job, patch) {
    if (patch.status && patch.status !== 'preparing') delete job.waitingForSite;
    if (patch.status && !ACTIVE.has(patch.status)) job.reextracting = false;
    if (patch.status === 'done' || patch.status === 'queued' || patch.status === 'skipped') job.recoveryRequired = false;
    Object.assign(job, patch, { updatedAt: now() });
    changed();
  }
  async function dispatch(table, round, job, retry = false) {
    const item = web.state().items.find(i => i.id === job.member);
    if (!item) { set(job, { status: 'error', error: '这位成员的下属网页已关闭。' }); return; }
    web.setAutomation?.(job.member, true);
    let acquiredWc = null, registered = false;
    const requestId = job.requestId;
    const cancelled = () => disposed || job.requestId !== requestId || job.status !== 'preparing';
    const observer = job.phase === 'not_sent' && tables.includes(table) ? {
      cancelled, notify:emit,
      onWait() { if (!cancelled()) set(job, { waitingForSite: true }); },
    } : undefined;
    try {
      set(job, { status: 'preparing' });
      // Explicit retries must check the existing editor before navigating away from a draft.
      // 重新发送也照此核对；命令行带着对话网址来追问，等于指定了原对话。
      const past = round.url ? (isChat(item.site, round.url) ? { url: chatUrl(round.url), known: true } : null) : round.fresh ? null : lastChat(table, round, job.member, item.site);
      const { wc, restoredUrl } = await web.pageFor(job.member, { ...(retry ? {} : { fresh: round.fresh, url: round.url || '' }), ...(past ? { past } : {}) }, observer);
      acquiredWc = wc;
      if (cancelled()) { wc.release?.(); return; }
      const stale = table.rounds.slice(-6).flatMap(r => r.jobs).filter(j => j.member === job.member && j.id !== job.id && j.prompt).map(j => j.prompt);
      if (retry) stale.push(job.prompt); // still requires live proof from the very same editor
      let target = past ? { url: past.url, fresh: false } : undefined;
      if ((retry && !past) || restoredUrl) {
        const prior = table.rounds.slice(0,table.rounds.indexOf(round)).reverse()
          .map(r => r.jobs.find(j => j.member === job.member && j.url)).find(Boolean);
        const url = past ? past.url : chatUrl(job.url || round.url || (!round.fresh && prior?.url) || '');
        if (!url && !round.fresh && table.rounds.indexOf(round) > 0)
          throw new Error('无法确认原对话，本轮未发送。请在原网页核对后手动提问。');
        target = {url, fresh:!url};
        if (restoredUrl) {
          if (past && !past.known) throw new Error('上一轮没记到对话地址，无法确认接着哪个对话问，本轮未发送。请勾选「在新对话里问」。');
          if (url && url !== restoredUrl) throw new Error('放行后对话已切换，本轮未发送。请打开原网页核对。');
          target = {url:restoredUrl, fresh:!url && !!round.fresh};
          // No draft cleanup on resumption, even for a previous round's identical prompt.
          stale.length = 0;
          set(job, { waitingForSite:false });
        }
      }
      const prep = await pageCall(wc, { type: 'YZ_PREPARE', provider: item.site, prompt: job.prompt, stale, target });
      if (cancelled()) { wc.release?.(); return; }
      if (target && ((target.url && target.url !== prep.url) || (target.fresh && !prep.fresh)))
        throw new Error('网页对话已切换，本轮未发送。请回到原对话再试。');
      set(job, { baseline: prep.baseline, url: prep.url, mode: prep.mode || '', status: 'sending', phase: 'attempted' });
      watching.set(job.requestId, { table, round, job, wc, provider: item.site, started:now() });
      registered = true;
      ensureTimer();
      await pageCall(wc, { type: 'YZ_SEND', provider: item.site, requestId: job.requestId, prompt: job.prompt, baseline: job.baseline });
      if (job.requestId === requestId && job.status === 'sending') set(job, { status: 'unconfirmed' });
    } catch (e) {
      if (disposed || job.requestId !== requestId || !ACTIVE.has(job.status)) {
        if (!registered) acquiredWc?.release?.();
        return;
      }
      const w = watching.get(job.requestId);
      w?.wc?.release?.();
      if (!w || w.wc !== acquiredWc) acquiredWc?.release?.();
      watching.delete(job.requestId);
      if (e.notSent === true) job.phase = 'not_sent';
      set(job, { status: job.phase === 'attempted' ? 'attention' : 'error', error: e.message });
      web.setAutomation?.(job.member, false);
    }
  }

  function pauseRead(w, options = {}) {
    if (!atGate(w.wc)) return false;
    if (!w.pendingRead || w.pendingRead.historyUntil) {
      const {force,copyAnswer} = w.pendingRead || options;
      w.pendingRead = {force,copyAnswer};
      w.readDeadline = (w.manualStarted ?? w.started ?? now()) + 30 * 60000;
      web.observeReadPage?.(w.job.member,w.wc);
      emit();
    }
    return true;
  }
  async function poll() {
    const byPage = new Map();
    for (const w of watching.values()) {
      // Reload loops, unrelated events and a lost final callback must not leave
      // a manual read pending indefinitely. Keep the last useful text.
      const elapsed = now() - w.manualStarted;
      const silent = w.job.status === 'sent' && now() - w.job.updatedAt >= 120000;
      const timedOut = w.manualStarted != null && (silent || elapsed >= 30 * 60000);
      if (!w.rereading && !w.polling && (timedOut || (w.readDeadline != null && now() >= w.readDeadline))) {
        watching.delete(w.job.requestId);
        w.wc.release?.();
        set(w.job, {status:'attention', recoveryRequired:true,
          error:w.manualStarted == null ? '已等待 30 分钟，请打开原网页核对后重新提取。不会重发。' : silent ? '重新提取等了 2 分钟，网页仍未返回本轮回答。请打开原网页核对后再试。不会重发。'
            : '重新提取已等待 30 分钟，仍未收到完整回答。请打开原网页核对。不会重发。'});
        web.setAutomation?.(w.job.member,false);
        continue;
      }
      if (!byPage.has(w.wc)) byPage.set(w.wc, []);
      byPage.get(w.wc).push(w);
    }
    await Promise.all([...byPage].map(async ([wc, list]) => {
      if (wc.isDestroyed()) {
        wc.release?.();
        for (const w of list) {
          watching.delete(w.job.requestId);
          set(w.job, { status: 'attention', error: '网页已关闭或休眠，回答没读完。重新打开网页后点「重新提取」。' });
          web.setAutomation?.(w.job.member, false);
        }
        return;
      }
      if (list.some(w => w.polling || w.rereading)) return;
      if (atGate(wc)) {
        for (const w of list) pauseRead(w);
        return;
      }
      if (list.some(w=>w.pendingRead)) {
        if (wc.isLoading?.() || wc.getURL?.()==='about:blank') return;
        for (const w of list) if (w.pendingRead) void reread(w,w.pendingRead);
        return;
      }
      list.forEach(w => { w.polling = true; });
      let events;
      try {
        events = await within(drain(wc), CALL_TIMEOUT_MS, '原网页超过 90 秒无响应，请打开原网页核对后重新提取。不会重发。');
        for (const w of list) {
          const id = w.job.requestId;
          if (watching.get(id) !== w || !events || events.length || w.rereading ||
              now() - Math.max(w.lastCheck || 0, w.job.updatedAt) < 120000) continue;
          w.lastCheck = now();
          const status = await pageCall(wc,{type:'YZ_STATUS',requestId:id});
          if (!status.active && watching.get(id) === w) {
            // A completion can arrive between drain and status. Always collect it first.
            events = await within(drain(wc), CALL_TIMEOUT_MS, '网页未响应，请检查后重新提取。');
            if (!events?.length) throw new Error('原网页已停止读取，请重新提取。不会重发。');
          }
        }
      }
      catch (e) {
        for (const w of list) if (watching.get(w.job.requestId) === w) {
          if (pauseRead(w)) continue;
          watching.delete(w.job.requestId);
          set(w.job, {status:'attention', recoveryRequired:true, error:e.message});
          web.setAutomation?.(w.job.member, false);
          w.wc.release?.();
        }
        return;
      }
      finally { list.forEach(w => { w.polling = false; }); }
      if (events === null) {
        for (const w of list) if (!w.rereading && watching.get(w.job.requestId) === w) void reread(w);
        return;
      }
      for (const event of events) {
        const w = watching.get(event?.requestId);
        if (!w || w.wc !== wc || event.type !== 'YZ_EVENT') continue;
        const job = w.job;
        if ((event.sequence || 0) <= (job.sequence || 0)) continue;
        if (event.status === 'done' && (typeof event.text !== 'string' || !event.text.trim())) {
          watching.delete(job.requestId);
          w.wc.release?.();
          set(job,{status:'attention', recoveryRequired:true, error:'网页返回的回答为空，请打开原网页核对后重新提取。'});
          web.setAutomation?.(job.member,false);
          continue;
        }
        job.sequence = event.sequence;
        if (event.anchor) job.anchor = event.anchor;
        if (event.url) job.url = event.url;
        const patch = { status: event.status, recoveryRequired: !!event.recovery, allowSelection: !!event.allowSelection };
        if (event.layout) patch.layout = event.layout;
        if (event.recovery && event.layout?.structure) patch.lastFailureLayout = event.layout;
        if (typeof event.text === 'string' && (event.text || event.status === 'done')) patch.text = event.text;
        patch.error = event.error || event.hint || '';
        set(job, patch);
        if (event.status === 'done') {
          // 答完那一刻用户可能已经切走：记到过对话地址就不再改。
          if (!isChat(w.provider, job.url)) try { const u = w.wc.getURL(); if (u && new URL(u).origin === new URL(job.url || u).origin) job.url = chatUrl(u); } catch {}
        }
        if (!ACTIVE.has(event.status)) {
          w.wc?.release?.();
          watching.delete(job.requestId);
          web.setAutomation?.(job.member, false);
        }
      }
    }));
    if (!watching.size) { clearInterval(timer); timer = null; }
  }
  async function reread(w, { force = false, copyAnswer = false } = {}) {
    if (pauseRead(w,{force,copyAnswer})) return;
    w.rereading = true;
    const id = w.job.requestId, recovery = w.pendingRead;
    try {
      if (recovery) {
        const url = w.wc.getURL();
        if (web.observeReadPage?.(w.job.member,w.wc) === false ||
            (w.job.url && new URL(url).origin !== new URL(w.job.url).origin))
          throw new Error('放行后未回到原站点，请打开原网页核对。不会重发。');
        if (!recovery.historyUntil) {
          recovery.historyUntil = now() + 15000;
          emit();
        }
        if (recovery.lastError && now() > recovery.historyUntil) throw recovery.lastError;
      }
      const result = await pageCall(w.wc, { type: 'YZ_REREAD', provider: w.provider, requestId: id, prompt: w.job.prompt, baseline: w.job.baseline, anchor: w.job.anchor, url: w.job.url, force, copyAnswer });
      if (watching.get(id) !== w) return;
      if (recovery) { delete w.pendingRead; emit(); }
      if (copyAnswer) {
        if (!result.copied) throw new Error('未读到选区，请先在原网页选中回答正文。');
        watching.delete(id);
        w.wc.release?.();
        web.setAutomation?.(w.job.member, false);
        set(w.job, {status:'done', text:result.copied, error:'', layout:result.layout});
      } else if (!result.duplicate) {
        // A reloaded page starts its event counter at zero.
        w.job.sequence = 0;
      }
    } catch (e) {
      if (watching.get(id) !== w || pauseRead(w,{force,copyAnswer})) return;
      // Only a resumed read may be ahead of the site's asynchronous history.
      // Leave it to the next one-second poll. Stop removes the same watcher.
      if (recovery && now() < recovery.historyUntil &&
          (e.code === 'NOT_OWNED' || e.question === '' || /网页里还没有提问/.test(e.message))) {
        recovery.lastError = e;
        return;
      }
      w.wc?.release?.();
      watching.delete(id);
      set(w.job, { status: 'attention', recoveryRequired: true, allowSelection: !!copyAnswer, error: '提取失败，' + e.message });
      web.setAutomation?.(w.job.member, false);
    } finally { w.rereading = false; }
  }
  function ensureTimer() {
    if (timer || disposed) return;
    timer = setInterval(() => { void poll().catch(e => logger.warn('[web-roundtable] 读取进度失败：', e.message)); }, POLL_MS);
    timer.unref?.();
  }
  function locate(tableId, jobId) {
    const table = findTable(tableId);
    for (const round of table.rounds) { const job = round.jobs.find(j => j.id === jobId); if (job) return { table, round, job }; }
    throw new Error('这位成员的回答记录已不存在');
  }
  // Read only an already open member. A missing page must never prevent manual paste.
  async function previewReply(job) {
    const wc = web.peekRoundtablePage?.(job.member);
    const provider = web.state().items.find(i => i.id === job.member)?.site;
    if (!wc || !provider || !job.baseline || !job.url) return {ok:true,reason:'missing'};
    const args = {provider, url:chatUrl(job.url), baseline:job.baseline, anchor:job.anchor, prompt:job.prompt};
    try {
      const draft = await within((async () => {
        await ensureScript(wc);
        return run(wc, '__hubLiteShim.previewReply(' + JSON.stringify(args) + ')');
      })(), 2200, '读取原文超时');
      if (disposed || wc !== web.peekRoundtablePage(job.member) || chatUrl(wc.getURL()) !== args.url)
        return {ok:true,reason:'changed'};
      return {ok:true,draft};
    } catch (error) {
      logger.warn('[web-roundtable] 网页原文暂不可用，请手动粘贴',error.name);
      return {ok:true,reason:'missing'};
    }
  }
  async function rereadJob({ tableId, jobId, force = false, copyAnswer = false, preview = false } = {}) {
    const { table, round, job } = locate(tableId, jobId);
    if (preview) {
      if (table.rounds.at(-1) !== round || !['attention','stopped','skipped'].includes(job.status) ||
          memberBusy(job.member)) return {ok:true,reason:'changed'};
      return previewReply(job);
    }
    if (memberBusy(job.member)) throw new Error('这位成员还在进行中，请等待本轮结束。');
    const item = web.state().items.find(i => i.id === job.member);
    if (!item) throw new Error('这位成员的下属网页已关闭');
    if (!job.baseline && !force) throw new Error('这一轮没有发出记录。要读取网页上最新的回答，请点「读最新回答」。');
    if (copyAnswer && (force || !job.baseline)) throw new Error('无法核对本轮发送记录。');
    const id = crypto.randomUUID();
    job.requestId = id; job.sequence = 0;
    set(job, { status: 'sent', reextracting: true, recoveryRequired: false, error: '' });
    onChanged(state());
    const pending = Promise.resolve().then(() => web.pageFor(job.member, {}, {
      readOnly:true, cancelled:()=>disposed || job.requestId !== id || !job.reextracting,
    }));
    let wc;
    try {
      ({wc} = await within(pending, 55000, '原网页加载超时，请检查网页后重试。'));
      if (disposed || job.requestId !== id || !job.reextracting) { wc.release?.(); return state(); }
      const w = { table, round, job, wc, provider: item.site, manualStarted:now() };
      watching.set(id, w);
      web.setAutomation?.(job.member, true);
      ensureTimer();
      await reread(w, { force, copyAnswer });
      if (job.requestId === id && job.status === 'attention')
        return { ...state(), ok:false, error:job.error };
      return state();
    } catch (e) {
      if (!wc) pending.then(r => r.wc.release?.(), () => {});
      if (job.requestId === id && job.reextracting) {
        watching.delete(id);
        wc?.release?.();
        web.setAutomation?.(job.member, false);
        set(job, {status:'attention', recoveryRequired:true, error:'提取失败，' + e.message});
        return { ...state(), ok:false, error:job.error };
      }
      return state();
    }
  }
  function retryGate({tableId, jobId} = {}) {
    const {job} = locate(tableId,jobId);
    if (job.status !== 'preparing' || job.phase !== 'not_sent' || !job.waitingForSite)
      throw new Error('本轮已停止等待，请先核对原网页。');
    web.retryGate(job.member);
    emit();
    return state();
  }
  function setGatePreference(request) {
    if (request.jobId) {
      const {job} = locate(request.tableId,request.jobId);
      if (!readingAtGate(job) && (job.phase !== 'not_sent' || job.status !== 'preparing' || !job.waitingForSite))
        throw new Error('本轮已停止等待，请核对原网页。');
    }
    // A failed save still changes the current session's preference.
    try { web.setGatePreference(request); }
    finally { emit(); }
    return state();
  }
  function resendJob({ tableId, jobId } = {}) {
    const { table, round, job } = locate(tableId, jobId);
    if (ACTIVE.has(job.status)) throw new Error('这位成员还在进行中');
    if (job.phase !== 'not_sent') throw new Error('这位成员的提问可能已经发出，为免重复不自动重发。请打开原网页核对，或点「重新提取」。');
    job.requestId = crypto.randomUUID(); job.sequence = 0;
    set(job, { status: 'queued', error: '', text: '' });
    void dispatch(table, round, job, true);
    return state();
  }
  async function stopJob(job, stopGeneration = true) {
    const w = watching.get(job.requestId);
    watching.delete(job.requestId);
    set(job, { status: 'stopped', error: job.error || '' });
    web.setAutomation?.(job.member, false);
    if (w && !w.wc.isDestroyed()) await pageCall(w.wc, { type: 'YZ_STOP', requestId: job.requestId, stopGeneration }).catch(() => {});
    w?.wc?.release?.();
  }
  async function stop({ tableId, jobId } = {}) {
    const table = findTable(tableId);
    const jobs = table.rounds.flatMap(r => r.jobs).filter(j => ACTIVE.has(j.status) && (!jobId || j.id === jobId));
    await Promise.all(jobs.map(j => stopJob(j, true)));
    return state();
  }
  function skip({ tableId, jobId } = {}) {
    const { job } = locate(tableId, jobId);
    if (ACTIVE.has(job.status)) void stopJob(job, false);
    set(job, { status: 'skipped' });
    return state();
  }
  function accept({ tableId, jobId, manualText, revision, updatedAt, status } = {}) {
    const { table, round, job } = locate(tableId, jobId);
    if (manualText !== undefined) {
      if (disposed || table.rounds.at(-1) !== round || !['attention','stopped','skipped'].includes(job.status) ||
          status !== job.status || revision !== job.requestId || updatedAt !== job.updatedAt || memberBusy(job.member))
        throw new Error('这轮状态已变化，请回圆桌核对后再补录。');
      if (typeof manualText !== 'string' || !manualText.trim() || manualText.length > 200000)
        throw new Error('请粘贴 1 至 200000 个字符的回答正文。');
      set(job, {status:'done', text:manualText.trim(), error:'', manual:true, allowSelection:false});
      return state();
    }
    if (!job.text) throw new Error('还没有读到回答内容，不能确认完成。');
    set(job, { status: 'done', error: '' });
    return state();
  }

  const asks = new Map();
  const AGENT_TITLE = '命令行代问';
  const memberBusy = id => [...watching.values()].some(w => w.job.member === id) || [...asks.values()].some(a => a.job.member === id && ACTIVE.has(a.job.status))
    || tables.some(t => t.rounds.some(r => r.jobs.some(j => j.member === id && ACTIVE.has(j.status))));
  function agentSession(provider) {
    const st = web.state();
    const mine = st.items.filter(i => i.site === provider && i.customTitle === AGENT_TITLE && i.id !== st.shownId && !memberBusy(i.id));
    if (mine.length) return mine[0].id;
    const created = web.create({ site: provider, identity: 'main', engine: 'embed' });
    web.rename(created.id, AGENT_TITLE);
    return created.id;
  }
  function askOne({ provider, prompt, url = '', member = '' } = {}) {
    if (!SUPPORTED.includes(provider)) throw new Error(`「AI 网页」不支持自动提问的网站：${provider}`);
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 120000) throw new Error('问题必须是 1–120000 个字符');
    const items = web.state().items;
    let id = member && items.some(i => i.id === member && i.site === provider) ? member : '';
    if (id && memberBusy(id)) throw new Error('这个网页对话还在回答上一个问题，等它答完再追问。');
    if (!id) id = agentSession(provider);
    const t = now();
    const job = { id: crypto.randomUUID(), requestId: crypto.randomUUID(), member: id, prompt, status: 'queued', phase: 'not_sent', text: '', error: '', baseline: null, anchor: null, url: '', mode: '', updatedAt: t };
    const round = { id: 'ask', kind: 'ask', fresh: !url, url, jobs: [job] };
    const task = { id: 'ask-' + crypto.randomUUID(), provider, table: { id: 'ask', rounds: [round] }, round, job, createdAt: t };
    asks.set(task.id, task);
    for (const [key, old] of asks) { if (asks.size <= 200) break; if (!ACTIVE.has(old.job.status)) asks.delete(key); }
    void dispatch(task.table, round, job);
    return { ok: true, id: task.id, member: id };
  }
  function askStatus({ id } = {}) {
    const task = asks.get(id);
    if (!task) return { ok: true, id, status: 'unknown', error: 'Hub 里没有这个提问的记录（Hub 可能重启过）。回答若已在网页上，请打开 AI 网页查看；不会自动重发。' };
    const j = task.job;
    return { ok: true, id, provider: task.provider, member: j.member, status: j.status, phase: j.phase, text: j.text, error: j.error, url: j.url, active: ACTIVE.has(j.status) };
  }
  async function askCollect({ id, force = false } = {}) {
    const task = asks.get(id);
    if (!task) throw new Error('Hub 里没有这个提问的记录');
    const j = task.job;
    if (ACTIVE.has(j.status) || j.status === 'done') return askStatus({ id });
    if (!j.baseline && !force) throw new Error('这个提问没有发出记录，不能补收');
    const item = web.state().items.find(i => i.id === j.member);
    if (!item) throw new Error('代问的网页会话已关闭');
    const { wc } = await web.pageFor(j.member, {});
    let registered = false;
    try {
      j.requestId = crypto.randomUUID(); j.sequence = 0;
      set(j, { status: 'sent', error: '' });
      const w = { table: task.table, round: task.round, job: j, wc, provider: item.site };
      watching.set(j.requestId, w);
      registered = true;
      web.setAutomation?.(j.member, true);
      ensureTimer();
      await reread(w, { force });
      return askStatus({ id });
    } catch (e) {
      if (!registered) wc?.release?.();
      throw e;
    }
  }
  function dispose() {
    disposed = true;
    for (const t of tables) for (const id of t.members) web.cancelWarm?.(id);
    clearTimeout(emitTimer);
    clearInterval(timer); timer = null;
    clearTimeout(saveTimer);
    for (const w of watching.values()) w.wc?.release?.();
    const tmp = file + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify({ version: 1, tables }, null, 2), 'utf8'); fs.renameSync(tmp, file); } catch {}
  }
  return { state, list: state, retryGate, setGatePreference, create, update, remove, ask, previewPrompts, rereadJob, resendJob, stop, skip, accept, dispose, askOne, askStatus, askCollect };
}

function registerWebRoundtableIpc(ipcMain, { roundtable, getWindow }) {
  const trusted = event => { const win = getWindow(); return !!win && !win.isDestroyed() && event.sender === win.webContents; };
  const handlers = {
    'web-roundtable:list': () => roundtable.list(),
    'web-roundtable:create': r => roundtable.create(r),
    'web-roundtable:update': r => roundtable.update(r),
    'web-roundtable:remove': r => roundtable.remove(r),
    'web-roundtable:ask': r => roundtable.ask(r),
    'web-roundtable:preview': r => roundtable.previewPrompts(r),
    'web-roundtable:reread': r => roundtable.rereadJob(r),
    'web-roundtable:gate-retry': r => roundtable.retryGate(r),
    'web-roundtable:set-gate': r => roundtable.setGatePreference(r),
    'web-roundtable:resend': r => roundtable.resendJob(r),
    'web-roundtable:stop': r => roundtable.stop(r),
    'web-roundtable:skip': r => roundtable.skip(r),
    'web-roundtable:accept': r => roundtable.accept(r),
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, request) => {
      if (!trusted(event)) return { ok: false, error: '无权操作网页圆桌' };
      try { return await fn(request || {}); } catch (e) { return { ok: false, error: e.message }; }
    });
  }
}

module.exports = { createWebRoundtable, registerWebRoundtableIpc, pageCall, ensureScript, probeComposer, SUPPORTED, SHIM, WORLD_ID, LABELS };
