'use strict';
const Local = require('./annual-badges-local');
// 「年度徽章」页签的后台：任务在主进程里跑，页面关掉、切走都不影响；页面随时来取进展。
// 两种任务：top（年度十佳 + 我的画像）、person（单独分析某个人）。一次跑一个，后来的排队。
// 结果存在本机助理目录下、按登录账号分开，重开 Hub 还在；只存统计和模型写的文案，不存聊天原文。
const fs = require('node:fs'), path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { season } = require('./annual-badges-season');
const { snapshot } = require('./annual-badges-scope');
const { sameAccount } = require('../self-distill/self-ids');
const { norm, same: sameId } = require('./welink-account');
const plainName = n => String(n || '').replace(/[\s·.,，。]/g, '').toLowerCase();
// 在一份会话表里找这个人的账号：先认完全一样的（不分大小写）；写法不同的（X00… / 00…），名字对得上、而且只有一位才算。strict：名字缺了也不算
function whichAccount(convs, job, namesOf, strict) {
  const all = Object.entries(convs).filter(([, m]) => m?.group === false), exact = all.find(([id]) => norm(id) === norm(job.account)); if (exact) return exact[0];
  const mine = plainName(job.name && norm(job.name) !== norm(job.account) ? job.name : ''), near = all.filter(([id, m]) => {
    if (!sameAccount(id, job.account) && !sameId(id, job.account)) return false;
    const names = namesOf(m, id).flatMap(n => [plainName(n), plainName(Identity.cleanSeedName(n, id))]).filter(Boolean); return mine && names.length ? names.includes(mine) : !strict;
  });
  return near.length === 1 ? near[0][0] : '';
}
const Identity = require('./identity');
const h16 = s => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const UNAVAILABLE = '请先登录 WeLink 电脑版，再点「重新检测」。仍无法使用时，请到助理设置核对账号和长期档案开关。';
// 这两种登录状态是明确离开，不是续期空档。
const OUT = { 'signed-out': '你退出了 WeLink 登录，分析已停下', 'account-mismatch': 'WeLink 换了账号，这次分析已停下' };
const PAUSED = '助理已关闭，打开助理后再来';
const GRACE = 10 * 60000;
const MAX_PEOPLE = 60, MAX_QUEUE = 6;
const scopeOf = snap => h16(JSON.stringify([snap.settings.ignoreKeywords || [], snap.settings.ignoreConversations || [], snap.settings.extraIds || []])); // 统计时的忽略范围
const clean = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim();
const fail = text => Object.assign(new Error(text), { user: true });

// 名单和双人故事共用账号映射。旧导入里的纯数字工号，只有唯一同号同名才并进档案。
function indexedPeople(index, imported) {
  const people = new Map();
  for (const [id, m] of Object.entries(index.convs)) {
    if (m?.group !== false || !Identity.safeAccount(id)) continue;
    const previous = people.get(norm(id));
    if (!previous || (previous.meta.count || 0) < (m.count || 0))
      people.set(norm(id), { id, name: index.names?.[id] || m.name || id, meta: m, keys: [] });
  }
  for (const [id, m] of Object.entries(imported.convs)) {
    if (m?.group !== false || !Identity.safeAccount(id)) continue;
    let p = people.get(norm(id));
    if (!p && /^\d{5,12}$/.test(id)) {
      const names = [m.name, ...(Array.isArray(m.names) ? m.names : [])].map(plainName).filter(Boolean);
      const hits = [...people.values()].filter(x => x.meta && sameId(x.id, id) &&
        [x.name, x.meta.name].some(n => names.includes(plainName(n))));
      if (hits.length === 1) p = hits[0];
    }
    if (!p) people.set(norm(id), p = { id, name: m.name || id, keys: [] });
    p.keys.push(id);
  }
  return people;
}

const Story = require('./annual-badges-story');
const Greetings = require('./annual-badges-greetings');
const Merits = require('./annual-badges-merits');
const Qa = require('./annual-badges-qa');
const localWriting = job => ['story', 'greetings', 'merits', 'qa'].includes(job.kind);
const storyMatch = (p, peer) => [peer.account, ...peer.aliases].some(id => norm(p.account) === norm(id));
const newer = (a, b) => !!a && (b.last > a.last || b.count >= a.count + 20 || (a.first && b.first && a.first - b.first > 7 * 86400000));

class BadgeStudio {
  constructor({ service: real, deskAccount = null, dataDir, emit = () => {}, createAgent, resolveAgent, analyze, enrich, now = Date.now, env = process.env, watchMs = 1000, documents, idle, drive }) {
    this.idleInfo = idle || (() => ({ seconds: 0, locked: false })); this.driveExport = drive;
    this.real = real; this.deskAccount = deskAccount;
    const service = this.viewOf(real);
    Object.assign(this, { service, dataDir, emitRaw: emit, now, env, watchMs });
    this.documents = documents || (() => path.join(require('node:os').homedir(), 'Documents'));
    this.createAgent = createAgent || require('./annual-badges-agent').createAgent;
    this.resolveAgent = resolveAgent || (dir => require('./annual-badges-agent').resolve(dir));
    this.analyze = analyze || ((...a) => require('./annual-badges').analyze(...a));
    this.enrich = enrich || ((...a) => require('./annual-badges-model').enrich(...a));
    this.jobs = []; this.timer = null; this.store = null;
    this.sweepExports();
  }
  // welink-cli 取不到时（没装、登录过期、续期失败），账号改认 WeLink 桌面端当前登录的那个，本机已有的记录和导出补的照样能看、能补。
  // 本人在 Hub 里退出登录、或命令行登着另一个账号时不这样做。只有年度徽章用这个口径，取数、归档仍按 welink-cli 确认过的账号。
  viewOf(real) {
    if (!this.deskAccount) return real;
    const bind = (o, own) => new Proxy(o, { get: (t, k) => { if (k in own) return own[k](); const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v; }, set: (t, k, v) => Reflect.set(t, k, v) });
    return bind(real, { archive: () => { const a = real.archive; if (this.view0?.a !== a) this.view0 = { a, p: bind(a, { owner: () => () => a.owner() || this.deskOwner() }) }; return this.view0.p; } });
  }
  // 本人在桌面端的写法和命令行的不同（z00123456 / 00123456）：导出的 TXT 里是桌面端那种，导入时统一成 owner
  selfAs(owner) { let d = ''; try { d = this.deskAccount?.() || ''; } catch { d = ''; } return d && d !== owner && require('./welink-account').same(d, owner) ? d : ''; }
  // welink-cli 恢复后账号写法变了：把取不到那段时间补进来的记录搬到现在的账号下
  adopt(owner) {
    if (this.real.archive.owner() !== owner) { this.adopted = ''; return; } // 取不到的这段时间可能又补了，恢复后重新看一次
    if (this.adopted === owner) return; this.adopted = owner;
    const old = this.selfAs(owner); if (!old) return;
    try { if (XI().adopt(this.real.archive, old, owner)) this.emit(); } catch (e) { console.warn('[annual-badges] adopt', e.code || ''); }
  }
  cliDown() { return !!this.deskAccount && !this.real.archive.owner() && !!this.deskOwner(); }
  deskOwner() {
    const state = this.real.auth?.status?.()?.state; if (!this.deskAccount || OUT[state]) return null;
    let acc = '', owner = null; try { acc = this.deskAccount() || ''; } catch { acc = ''; }
    if (this.desk?.acc === acc && this.now() - this.desk.at < 5000 && this.now() >= this.desk.at) return this.desk.owner;
    if (acc) { // 档案里同一个人可能是另一种写法：沿用已有的那份
      const { same } = require('./welink-account'), root = path.join(this.real.dir, 'archive'); let have = [];
      try { have = fs.readdirSync(root).map(n => { try { return JSON.parse(fs.readFileSync(path.join(root, n, 'index.json'), 'utf8')).owner; } catch { return ''; } }).filter(Boolean); } catch { /* 还没有档案 */ }
      owner = have.find(o => o === acc) || have.find(o => same(o, acc)) || acc;
    }
    this.desk = { at: this.now(), owner, acc }; return owner;
  }
  // 逐字进展很密，最多每 250 毫秒通知页面一次。
  emit() { if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; this.emitRaw(); }, 250); this.timer.unref?.(); } }

  // ---- 结果存取 ----（按账号和报告年份分开存，跨年不覆盖去年的）
  file(owner, year) { return path.join(this.service.dir, 'annual-badges', `${h16(owner)}-${year}.json`); }
  load(owner) {
    const year = season(this.now(), this.env).year;
    if (this.store?.owner === owner && this.store.year === year) return this.store;
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.file(owner, year), 'utf8')); } catch { data = null; }
    this.store = data?.owner === owner && data.year === year ? data : { version: 1, owner, year, top: null, people: [] };
    this.store.stories ||= [];
    this.store.greetings ||= [];
    this.store.merits ??= null;
    this.store.qa ||= [];
    return this.store;
  }
  save() {
    const s = this.store; if (!s) return;
    fs.mkdirSync(path.dirname(this.file(s.owner, s.year)), { recursive: true });
    require('../atomic-write').writeFileAtomic(fs, this.file(s.owner, s.year), JSON.stringify(s));
  }
  remove(id, who) {
    const snap = this.shownBy(); if (!snap) throw fail(UNAVAILABLE);
    if (who !== undefined && who !== h16(snap.owner)) throw fail('WeLink 换了账号，请重新打开'); // 确认框开着时换了号
    const s = this.load(snap.owner);
    if (id === 'top') s.top = null;
    else if (id === 'all') {
      this.cancelStories(snap.owner);
      for (const job of this.jobs) if (job.owner === snap.owner && job.kind === 'greetings') this.cancel(job.id);
      this.cancelMerits(snap.owner);
      this.cancelQa(snap.owner);
      const before = { ...s };
      s.top = null; s.people = []; s.stories = []; s.greetings = []; s.merits = null; s.qa = []; s.mbti = null;
      if (this.historyTask?.kind === 'mbti') this.historyTask.abort();
      try { this.save(); } catch { Object.assign(s, before); throw fail('删除未成功，请稍后重试。'); }
      return this.emit();
    } else s.people = s.people.filter(p => p.id !== id);
    this.save(); this.emit();
  }

  need() { if (this.service.paused) throw fail(PAUSED); const s = snapshot(this.service); if (!s) throw fail(UNAVAILABLE); return s; }
  gone() { return OUT[this.service.auth?.status?.()?.state] || ''; }
  // 当前账号。登录续期的空档最多沿用刚确认过的账号 10 分钟；一直连不上、本人退出或换号都算没有。
  ownerNow() {
    const owner = this.service.archive.owner(), auth = this.service.auth?.status?.();
    // 起点一律是登录模块最后一次真正确认成功的时刻：它自己的宽限（标 unverified 的「在线」）、这里读取的时刻都不算。
    if (owner) this.last = { owner, at: auth?.lastOkAt || (auth?.login?.unverified ? 0 : this.now()), sure: !auth?.login?.unverified };
    else if (this.last) this.last.sure = false;
    if (this.gone() || (!owner && this.last?.desk) || (this.last && !this.last.sure && this.now() - this.last.at > GRACE)) this.last = null;
    if (this.last && owner && this.deskAccount && !this.real.archive.owner()) this.last.desk = true;
    return this.last?.owner || '';
  }
  // 看结果用的账号：登录续期的空档里沿用刚确认过的那个；本人退出或换号就没有了。
  shownBy() {
    const owner = this.ownerNow();
    // 桌面端先换号时，登录续期的旧账号不能继续显示名单、报告和弹层。
    return owner && this.relayOwnerOk(owner) ? snapshot(this.service, owner) : null;
  }
  // 旧结果里有人后来被忽略了（或认成了本人自己），就不再展示、不能再分享；取消忽略即恢复。
  visible(snap) {
    const s = this.load(snap.owner), was = this.seen, key = `${snap.fingerprint}|${this.service.settings().collectGroups !== false}`; // 群聊收集的开关不在指纹里，关掉要立刻不显示群
    if (was && was.key === key && was.top === s.top && was.people === s.people) return was;
    let idx = { convs: {}, names: {} }; try { idx = this.service.archive.loadIndex(snap.owner); } catch { /* 名字用结果里存的 */ }
    const exclude = require('./annual-badges').exclusion(snap.settings);
    // 结果里存的名字也核对：后来改了名，忽略旧名字照样算
    const hidden = (id, name) => !!exclude({ id, name: idx.convs[id]?.name || name, alias: idx.names[id] || name }) || !!exclude({ id, name }) || snap.settings.extraIds.some(x => sameAccount(id, x));
    const out = this.groupOut(snap), topOff = !!s.top && (s.top.accounts || []).some((id, i) => hidden(id, s.top.result.people[i]?.name || ''));
    return this.seen = { key, top: s.top, people: s.people, topOff, shownTop: topOff ? null : s.top && this.partOff(s.top, snap), shown: s.people.filter(p => p.group ? !out(p.account, idx.convs[p.account]?.name || p.result.people[0]?.name || '') && !out(p.account, p.result.people[0]?.name || '') : !hidden(p.account, p.result.people[0]?.name || '')) };
  }
  // 统计之后改过忽略名单或忽略词：报告里的总数、最晚一条、关键词是按旧范围数的，收起等重新统计，十佳照看。改回来就恢复。
  // 时间错开 1 毫秒，已经打开的旧分享框就通不过核对。
  partOff(top, snap) {
    if (!top.result.report || top.scope === scopeOf(snap)) return top;
    const { report, ...result } = top.result; return { ...top, at: top.at + 1, reportOff: true, result };
  }
  // 分享、保存前再核对一次：这份结果此刻还能不能给出去。
  // 正在请 Agent 写时先给看的本机统计；忽略名单等一改（指纹变了）就不给。
  draftOf(snap) { const j = this.jobs.find(x => x.draft && x.state === 'running' && x.owner === snap.owner && x.fingerprint === snap.fingerprint); return j && !this.visible(snap).shownTop ? j.draft : null; }
  valid(id, at) {
    const snap = this.shownBy(); if (!snap) return false;
    if (id?.startsWith('qa:')) return this.qaView(snap).some(p => p.id === id && p.at === at);
    if (id?.startsWith('merits:')) {
      const record = this.visibleMerits(snap);
      return !!record && record.id === id && record.at === at;
    }
    if (id?.startsWith('story:')) return this.storyView(snap).stories.some(p => p.id === id && p.at === at);
    if (id?.startsWith('greeting:')) return this.greetingView(snap).records.some(p => p.id === id && p.at === at);
    const v = this.visible(snap), e = id === 'top' ? v.shownTop || this.draftOf(snap) : v.shown.find(p => p.id === id);
    return !!e && e.at === at;
  }
  // 只用来显示「由谁分析」。探测可用后端要扫磁盘（实测 100–300 毫秒），进展每秒刷几次，不能每次都探；真正开始分析时另行现查。
  agentNow() {
    if (!this.agent || this.now() - this.agent.at > 60000) {
      let v; try { v = this.resolveAgent(this.dataDir); } catch { v = { label: 'CodeAgent' }; }
      this.agent = { at: this.now(), label: v.label, blocked: v.blocked };
    }
    return this.agent;
  }
  state() {
    const se = season(this.now(), this.env), snap = this.shownBy();
    const { label: agent, blocked: agentIssue = '' } = this.agentNow();
    if (!snap) { this.store = null; this.seen = null; this.todoCache = null; } // 退出或换号后内存里不留上一位的结果
    if (!snap || this.checking) return { ok: true, season: se, agent, agentIssue, ready: false, checking: !!this.checking, reason: this.checking ? '正在确认 WeLink 登录…' : UNAVAILABLE, top: null, people: [], stories: [], greetings: [], merits: null, qa: [], jobs: [] };
    const v = this.visible(snap);
    let cover = null;
    try { const a = this.service.archive.status(snap.owner); cover = { messages: a.messages, convs: a.convs || 0, privates: this.privates(snap.owner), from: a.oldestAt, pending: a.backfillPending, job: a.job, lastRun: a.lastRun ? { at: a.lastRun.at, added: a.lastRun.added || 0, ok: !!a.lastRun.ok } : null }; this.settle(a); } catch { cover = null; }
    const imports = this.importState(snap.owner), { stories, shown } = this.storyView(snap);
    const greetings = this.greetingView(snap);
    const jobs = this.jobs.filter(j => j.owner === snap.owner && (j.kind !== 'story' || shown(j)) &&
      (j.kind !== 'qa' || (j.year === se.year && j.fingerprint === snap.fingerprint && this.service.archive.owner() === j.owner)) &&
      (j.kind !== 'greetings' || j.peers.every(greetings.shown))).map(j => this.view(j));
    return { ok: true, season: se, agent, agentIssue, ready: true, cliDown: this.cliDown(), who: h16(snap.owner), expiresIn: this.last?.sure === false ? Math.max(0, this.last.at + GRACE - this.now()) : null, cover, imports, stories, merits: this.meritsView(snap), qa: this.qaView(snap), greetings: Greetings.markSimilar(greetings.records), top: v.shownTop || this.draftOf(snap), topOff: v.topOff, people: v.shown, jobs };
  }
  // 有没有能统计的私聊：刚开始补档时可能只存进了群聊，那时出报告只会失败
  privates(owner) { try { return Object.values(this.service.archive.loadIndex(owner).convs).some(m => m?.group === false && m.count > 0); } catch { return false; } }
  // 补档刚结束：补到一半时出的报告照新记录再算一次，导出名单的线索也重新找
  settle(a) {
    if (a.job) { this.filledFrom ||= this.now(); return; }
    const t0 = this.filledFrom; if (!t0) return; this.filledFrom = 0;
    setImmediate(() => { if (this.closed) return; try { const { owner } = this.need(); this.todoCache = null; if (a.lastRun?.added && this.load(owner).top?.at >= t0) this.freshen(owner); } catch { /* 换了账号、助理关了 */ } });
  }
  view(j) {
    if (j.kind === 'merits' || j.kind === 'qa') {
      const { id, kind, title, state, step, chars, agent, startedAt, endedAt, error, log } = j;
      return { id, kind, ...(kind === 'qa' ? { question: j.question } : {}), title, state, step, chars, agent, startedAt, endedAt, error, log: [...log], now: this.now() };
    }
    if (j.kind === 'greetings') {
      const { id, kind, occasion, tone, title, state, step, done, total, current, agent, startedAt, endedAt, error, failedAccounts, log } = j;
      return { id, kind, occasion, tone, title, state, step, done, total, current, agent, startedAt, endedAt, error, failedAccounts: [...failedAccounts], log: [...log], now: this.now() };
    }
    if (j.kind === 'story') {
      const { id, kind, account, style, title, state, step, chars, agent, startedAt, endedAt, error, notice, log } = j;
      return { id, kind, account, style, title, state, step, chars, agent, startedAt, endedAt, error, notice, log, now: this.now() };
    }
    const { id, kind, title, account, group, model, keep, full, state, step, done, total, conv, convs, messages, startedAt, endedAt, error, notice, agent, people, log } = j;
    return { id, kind, title, account, group, model, keep, full, state, step, done, total, conv, convs, messages, startedAt, endedAt, error, notice, agent, people, log, now: this.now() };
  }

  // ---- 双人故事 ----
  storyIndex(snap) {
    const archive = this.service.archive;
    const index = archive.loadIndex(snap.owner), imported = archive.imports?.().loadIndex(snap.owner) || { convs: {} };
    const people = indexedPeople(index, imported);
    const exclude = require('./annual-badges').exclusion(snap.settings);
    const mine = id => sameAccount(id, snap.owner) || snap.settings.extraIds.some(x => sameAccount(id, x));
    const groups = new Set([index, imported].flatMap(idx => Object.keys(idx.convs).filter(k => idx.convs[k]?.group).map(norm)));
    const find = account => {
      const exact = people.get(norm(account));
      if (exact) return exact;
      const linked = [...people.values()].filter(p => p.keys.some(k => norm(k) === norm(account)));
      if (linked.length === 1) return linked[0];
      const matches = [...people.values()].filter(p => sameAccount(account, p.id) || sameAccount(p.id, account) ||
        p.keys.some(k => imported.convs[k].alts?.some(a => norm(a) === norm(account))));
      return matches.length === 1 ? matches[0] : null;
    };
    const describe = p => {
      const extras = p.keys.map(k => imported.convs[k]);
      const aliases = new Set([norm(p.id), p.id.toUpperCase(), ...p.keys, ...extras.flatMap(m => m.alts || [])]);
      const digits = /^[a-z](\d{5,10})$/i.exec(p.id)?.[1];
      if (digits && find(digits) === p) aliases.add(digits);
      aliases.delete(p.id);
      const first = Math.min(p.meta?.oldestAt || Infinity, ...extras.map(m => m.from || Infinity));
      return {
        aliases: [...aliases].filter(a => Identity.safeAccount(a) && find(a) === p),
        names: [p.name, p.meta?.name, ...extras.flatMap(m => [m.name, ...(m.names || [])])].filter(Boolean),
        coverage: { first: Number.isFinite(first) ? first : 0, last: Math.max(p.meta?.newestAt || 0, ...extras.map(m => m.to || 0)),
          count: (p.meta?.count || 0) + extras.reduce((n, m) => n + (m.rows || 0), 0) },
      };
    };
    const inspect = ({ account, name, aliases = [] }, removing = false) => {
      const p = find(account);
      const info = p && describe(p);
      if (removing) return p ? { ...info, account: p.id } : { account, aliases: [] };
      const names = [name || '', ...(info?.names || [])];
      const ids = [account, ...aliases, ...(info?.aliases || []), ...(p ? [p.id] : [])];
      if (ids.some(mine)) throw fail('这是你自己，请选一位私聊伙伴。');
      if (ids.some(id => groups.has(norm(id)))) throw fail('双人故事只支持私聊，不能选择群聊。');
      if (ids.some(id => names.some(n => exclude({ id, name: n })))) throw fail('这位伙伴在忽略名单里或属于系统服务号，不能写故事。');
      if (!p) throw Story.few();
      return { ...info, account: p.id, name: p.name };
    };
    return inspect;
  }
  storyView(snap) {
    const saved = this.load(snap.owner).stories;
    const hidden = { stories: [], shown: () => false };
    if (!saved.length && !this.jobs.some(j => j.kind === 'story')) return hidden;
    let inspect;
    try { inspect = this.storyIndex(snap); } catch { return hidden; }
    const visible = p => { try { return inspect(p); } catch { return null; } };
    const stories = [];
    for (const { coverage, ...story } of saved) {
      const now = visible(story);
      if (!now) continue;
      // 新档案有可能出现第二位同号伙伴。旧稿里的数字别名此时不能再作分享或删除依据。
      const aliases = [...new Set([...now.aliases, now.account])].filter(id => id !== story.account);
      stories.push({ ...story, aliases, hasNewer: newer(coverage, now.coverage) });
    }
    return { stories: stories.sort((a, b) => b.at - a.at), shown: j => !!visible(j) };
  }
  cancelStories(owner, match = () => true) {
    for (const j of this.jobs) if (j.kind === 'story' && j.owner === owner && match(j)) this.cancel(j.id);
  }
  removeStory({ who, account, style }) {
    const snap = this.shownBy();
    if (!snap || who !== h16(snap.owner)) throw fail('WeLink 换了账号，请重新打开。');
    if (!Identity.safeAccount(account) || (style != null && style !== '' && (typeof style !== 'string' || !Object.hasOwn(Story.styles, style)))) throw fail('请选择要删除的故事。');
    const target = this.storyIndex(snap)({ account }, true);
    const match = p => storyMatch(p, target) && (!style || p.style === style);
    this.cancelStories(snap.owner, match);
    const s = this.load(snap.owner), before = s.stories;
    s.stories = before.filter(p => !match(p));
    try { this.save(); } catch { s.stories = before; throw fail('删除未成功，请稍后重试。'); }
    this.emit();
  }
  startStory({ who, account, name: requested, style = 'warm', choice, group, readYear = false }) {
    const snap = this.importNeed(who);
    if (!who || this.shownBy()?.owner !== snap.owner) throw fail('请重新打开年度徽章，确认当前账号。');
    if (!Identity.safeAccount(account) || group) throw fail('请选择一位私聊伙伴。');
    if (typeof style !== 'string' || !Object.hasOwn(Story.styles, style)) throw fail('请选择一种写作风格。');
    if (!Local.isLocal(choice) && (!choice?.model || !require('./annual-badges-agent').validChoice(choice))) throw fail('请先明确选择可用的模型。');
    const peer = this.storyIndex(snap)({ account });
    if (norm(account) !== norm(peer.account) && requested && norm(requested) !== norm(account) &&
      !peer.names.some(n => [n, Identity.cleanSeedName(n, peer.account)].some(v => plainName(v) === plainName(requested)))) {
      throw fail('工号和伙伴姓名对不上，请重新打开详情。');
    }
    const name = !Story.unsafe(peer.name) && peer.name !== peer.account ? clean(peer.name).slice(0, 24) : '';
    const aliases = [...new Set([...peer.aliases, account])].filter(a => a !== peer.account);
    if (this.jobs.some(j => j.kind === 'story' && j.owner === snap.owner && j.style === style &&
      storyMatch(j, peer) && ['running', 'queued'].includes(j.state))) throw fail('正在写这篇故事，请等它写完或先取消。');
    if (this.jobs.filter(j => j.state === 'queued').length >= MAX_QUEUE) throw fail('排队的任务太多，请稍后再试。');
    const job = { id: randomUUID(), kind: 'story', readYear: readYear === true && !Local.isLocal(choice), account: peer.account, aliases, name, style, title: '你与' + (name || '这位伙伴') + '的这一年',
      owner: snap.owner, year: season(this.now(), this.env).year, fingerprint: snap.fingerprint, state: 'queued', step: 'queued',
      chars: 0, log: [], abort: new AbortController() };
    job.writer = this.writerFor(job, choice);
    if (job.writer?.blocked || (!job.writer?.local && !job.writer?.chat)) throw fail(job.writer?.blocked || '所选模型现在不可用，请重新选择。');
    job.agent = job.writer.label;
    this.jobs = this.jobs.filter(j => j.kind !== 'story' || j.owner !== job.owner || j.style !== style || !storyMatch(j, peer));
    this.jobs.push(job); this.emit();
    const queued = this.view(job);
    void this.pump();
    return queued;
  }
  async runStory(job) {
    const { owner, account, style, agent, year } = job;
    const check = () => {
      this.alive(job);
      const snap = snapshot(this.service, owner);
      const peer = this.storyIndex(snap)(job);
      if (peer.account !== account) throw fail('伙伴账号已变化，请重新打开。');
      return { peer, settings: snap.settings };
    };
    this.step(job, 'local');
    const { peer, settings } = check();
    let sample, ids, book;
    const signal = job.abort.signal;
    const result = await this.analyze(this.service.archive, owner, settings, { only: account, now: this.now(), signal,
      onTimeline: job.readYear ? lines => { book = require('./annual-badges-reading').index(lines); } : undefined,
      onSamples: rows => { sample = rows[0]; }, onAccounts: accounts => { ids = accounts; } });
    check();
    if (result.empty || !sample) throw Story.few();
    if (ids?.length !== 1 || ids[0] !== account) throw fail('无法确认私聊伙伴，请重新选择。');
    const mat = job.readYear ? await require('./annual-badges-reading').read(book, sample, { writer: job.writer, signal, check, year, style, progress: () => this.step(job, 'select') }) : Story.prepareMaterial(sample), scope = result.scope;
    const name = result.people[0]?.name || job.name;
    const safeName = name && !Story.unsafe(name) && !/[@\d]{5,}/.test(name) ? name : '这位伙伴';
    this.note(job, '本机读到 ' + scope.messages + ' 条私聊，选取 ' + mat.segMonths.size + ' 段。');
    if (!job.writer.local) this.step(job, 'model');
    const story = job.writer.local ? Local.story(job, mat, result.people[0]) : await Story.writeStory({ year, name: safeName, style, scope }, mat, {
      writer: job.writer, signal, check,
      onText: t => { if (!signal.aborted) { job.chars += String(t || '').length; this.emit(); } },
      verify: attempt => { this.step(job, 'verify'); if (attempt) this.note(job, '已核对修正后的故事。'); },
    });
    check();
    const s = this.load(owner), id = 'story:' + h16(account) + ':' + style;
    const at = Math.max(this.now(), (s.lastStoryAt || 0) + 1);
    const md = day => Number(day.slice(5, 7)) + ' 月 ' + Number(day.slice(8)) + ' 日';
    const partial = !scope.whole || !/-01-/.test(scope.from) || !/-12-/.test(scope.to) || mat.chars < 500;
    const record = { id, account, aliases: job.aliases, name: safeName, style, at, agent,
      ...(mat.chosen ? { selected: mat.chosen.length, monthsRead: mat.files, passages: mat.segMonths.size } : {}),
      scopeFrom: scope.from, scopeTo: scope.to, usedImports: !!scope.imported, msgCount: scope.messages,
      coverage: peer.coverage, ...story, partialNote: partial ? '基于 ' + md(scope.from) + '—' + md(scope.to) + ' 的对话写成' : '' };
    // 原子写成功后才替换内存稿，失败时旧的预览和缓存仍有效。
    const before = s.stories, previousAt = s.lastStoryAt;
    s.stories = [record, ...before.filter(p => p.style !== style || !storyMatch(p, peer))];
    s.lastStoryAt = at;
    try { this.save(); } catch { s.stories = before; s.lastStoryAt = previousAt; throw fail('故事没能保存，请检查磁盘空间后重试。'); }
    this.step(job, 'done');
    this.jobs = this.jobs.filter(j => j !== job);
    this.emitRaw({ finished: { job: job.id, kind: 'story', account, style, title: job.title, id, quiet: false } });
  }

  // ---- 给老搭档们拜年 ----
  greetingView(snap) {
    const saved = this.load(snap.owner).greetings;
    const hidden = { records: [], shown: () => false };
    if (!saved.length && !this.jobs.some(j => j.kind === 'greetings')) return hidden;
    let inspect;
    try { inspect = this.storyIndex(snap); } catch { return hidden; }
    const visible = entry => {
      try { return inspect(entry); } catch { return null; }
    };
    const records = [];
    for (const p of saved) {
      const now = visible(p);
      if (!now) continue;
      const aliases = [...new Set([now.account, ...now.aliases])].filter(a => a !== p.account);
      records.push({ ...p, aliases });
    }
    return { records, shown: peer => !!visible(peer) };
  }
  removeGreetings({ who, account = '', occasion = '', tone = '' }) {
    const snap = this.shownBy();
    if (!snap || who !== h16(snap.owner)) throw fail('WeLink 换了账号，请重新打开。');
    if ((account !== '' && !Identity.safeAccount(account)) ||
        (occasion !== '' && (typeof occasion !== 'string' || !Object.hasOwn(Greetings.occasions, occasion))) ||
        (tone !== '' && (typeof tone !== 'string' || !Object.hasOwn(Greetings.tones, tone)))) throw fail('请选择要删除的祝福。');
    const target = account && this.storyIndex(snap)({ account }, true);
    const matches = p => !target || storyMatch(p, target);
    const combo = p => (!occasion || p.occasion === occasion) && (!tone || p.tone === tone);
    const s = this.load(snap.owner), before = s.greetings;
    s.greetings = before.filter(p => !(combo(p) && matches(p)));
    try { this.save(); } catch { s.greetings = before; throw fail('删除未成功，请稍后重试。'); }
    for (const j of this.jobs) {
      if (j.owner !== snap.owner || j.kind !== 'greetings' || !combo(j)) continue;
      for (const p of j.peers) if (matches(p)) p.stop.abort();
      if (j.peers.every(p => p.stop.signal.aborted)) this.cancel(j.id);
      else j.failedAccounts = j.failedAccounts.filter(p => !matches(p));
    }
    this.emit();
  }
  startGreetings({ who, accounts, occasion = 'newyear', tone = 'warm', choice, single, group }) {
    const snap = this.importNeed(who);
    if (!who || this.shownBy()?.owner !== snap.owner) throw fail('请重新打开年度徽章，确认当前账号。');
    if (typeof occasion !== 'string' || !Object.hasOwn(Greetings.occasions, occasion) ||
        typeof tone !== 'string' || !Object.hasOwn(Greetings.tones, tone)) throw fail('请选择有效的节日和口吻。');
    if (!Local.isLocal(choice) && (!choice?.model || !require('./annual-badges-agent').validChoice(choice))) throw fail('请先明确选择可用的模型。');
    if (group || !Array.isArray(accounts)) throw fail('请选择私聊伙伴。');
    const inspect = this.storyIndex(snap), selected = new Map();
    for (const account of new Set(accounts)) {
      if (!Identity.safeAccount(account)) continue;
      let p;
      try { p = inspect({ account }); } catch (e) { if (e.user) continue; throw e; }
      if (selected.has(p.account)) continue;
      const name = p.name !== p.account && !Story.unsafe(p.name) && !/[@\d]{5,}/.test(p.name) ? clean(p.name).slice(0, 24) : '';
      selected.set(p.account, { account: p.account, aliases: p.aliases, name: name || '这位伙伴', stop: new AbortController() });
      if (selected.size > 10) throw fail('一次最多选 10 位伙伴。');
    }
    const peers = [...selected.values()];
    if (!peers.length) throw fail('请选择有本机记录的私聊伙伴，不能选择本人、群聊、服务号或已忽略的伙伴。');
    if (single && peers.length !== 1) throw fail('换一句时请选择一位伙伴。');
    const sameBatch = j => j.owner === snap.owner && j.kind === 'greetings' && j.occasion === occasion && j.tone === tone;
    if (this.jobs.some(j => sameBatch(j) && ['running', 'queued'].includes(j.state) && j.peers.some(p => selected.has(p.account))))
      throw fail('正在给所选伙伴写祝福，请等写完或先取消。');
    if (this.jobs.filter(j => j.state === 'queued').length >= MAX_QUEUE) throw fail('排队的任务太多，请稍后再试。');
    const job = { id: randomUUID(), kind: 'greetings', occasion, tone, peers, title: '给老搭档们拜个年',
      owner: snap.owner, year: season(this.now(), this.env).year, fingerprint: snap.fingerprint,
      state: 'queued', step: 'queued', done: 0, total: peers.length, current: '', error: '', failedAccounts: [], log: [], abort: new AbortController() };
    job.writer = this.writerFor(job, choice);
    if (job.writer?.blocked || (!job.writer?.local && !job.writer?.chat)) throw fail(job.writer?.blocked || '所选模型现在不可用，请重新选择。');
    job.agent = job.writer.label;
    this.jobs = this.jobs.filter(j => !sameBatch(j) || ['running', 'queued'].includes(j.state));
    this.jobs.push(job); this.emit();
    const queued = this.view(job);
    void this.pump();
    return queued;
  }
  async greetingMaterial(snap, peer, signal, archiveOnly = false) {
    if (archiveOnly) return this.greetingFromArchive(snap, peer, signal);
    const matches = p => storyMatch(p, peer);
    const story = this.storyView(snap).stories.find(matches);
    if (story) {
      const memory = Greetings.fromMemory(story, null, story.usedImports);
      if (memory) return memory;
    }
    const { shown, shownTop } = this.visible(snap);
    const person = shown.find(p => !p.group && matches(p));
    for (const [entry, i] of [[person, 0], [shownTop, shownTop?.accounts?.findIndex(account => matches({ account }))]]) {
      const card = entry?.result.people[i];
      if (!card?.relation) continue;
      const memory = Greetings.fromMemory(null, card, entry.result.scope?.imported);
      if (memory) return memory;
    }
    return this.greetingFromArchive(snap, peer, signal);
  }
  async greetingFromArchive(snap, peer, signal) {
    let samples, ids;
    const result = await this.analyze(this.service.archive, snap.owner, snap.settings, {
      only: peer.account, now: this.now(), signal,
      onSamples: rows => { samples = rows; }, onAccounts: accounts => { ids = accounts; },
    });
    if (result.empty || !samples?.length) throw fail('本机对话太少，暂时写不出专属祝福。');
    if (samples.length !== 1 || ids?.length !== 1 || ids[0] !== peer.account) throw fail('无法确认私聊伙伴，请重新选择。');
    return Greetings.fromArchive(samples[0], result.scope?.imported);
  }
  saveGreeting(job, peer, mat, greeting) {
    const { owner, occasion, tone, agent } = job, { account, aliases, name } = peer;
    const s = this.load(owner), before = s.greetings, previousAt = s.lastGreetingAt;
    const at = Math.max(this.now(), (previousAt || 0) + 1);
    const id = 'greeting:' + h16(account) + ':' + occasion + ':' + tone;
    const record = { id, account, aliases, name, occasion, tone, at, agent, usedImports: mat.usedImports, source: mat.source, ...greeting, similar: false };
    s.greetings = [record, ...before.filter(p => p.occasion !== occasion || p.tone !== tone || !storyMatch(p, peer))];
    s.lastGreetingAt = at;
    try { this.save(); } catch { s.greetings = before; s.lastGreetingAt = previousAt; throw fail('祝福没能保存，请检查磁盘空间后重试。'); }
  }
  async runGreetings(job) {
    const { owner, occasion, tone, title, total } = job;
    const avoid = new Set(), active = new Set();
    let next = 0, okCount = 0;
    this.step(job, 'local');
    const progress = () => { job.current = [...active].map(p => p.name).join('、'); this.emit(); };
    const worker = async () => {
      while (next < total) {
        this.alive(job);
        const p = job.peers[next++];
        const signal = AbortSignal.any([job.abort.signal, p.stop.signal]);
        const check = () => {
          this.alive(job); signal.throwIfAborted();
          const snap = snapshot(this.service, owner), peer = this.storyIndex(snap)(p);
          if (peer.account !== p.account) throw fail('伙伴账号已变化，请重新选择。');
          return { snap, peer };
        };
        active.add(p); progress();
        try {
          const { snap, peer } = check();
          const mat = await this.greetingMaterial(snap, peer, signal, job.writer.local);
          check();
          if (!job.writer.local && job.step !== 'model') this.step(job, 'model');
          const greeting = job.writer.local ? Local.greeting(job, mat, job.peers.indexOf(p)) : await Greetings.writeGreeting(job, mat, { writer: job.writer, signal, check, avoid });
          const current = check().peer;
          this.saveGreeting(job, { ...current, name: p.name }, mat, greeting);
          const opening = Greetings.opening(greeting.text);
          if (opening) avoid.add(opening);
          okCount++;
        } catch (e) {
          this.alive(job);
          if (!p.stop.signal.aborted) job.failedAccounts.push({ account: p.account, name: p.name,
            reason: e.user ? e.message : '没能读取这位伙伴的本机对话，请稍后重试。' });
        } finally {
          active.delete(p); job.done++; progress();
        }
      }
    };
    try { await Promise.all([worker(), worker()]); }
    catch (e) { job.abort.abort(); throw e; }
    this.alive(job);
    this.step(job, 'done');
    if (!job.failedAccounts.length) this.jobs = this.jobs.filter(j => j !== job);
    else if (!okCount) { job.state = 'failed'; job.error = job.failedAccounts[0].reason; }
    this.emitRaw({ finished: { job: job.id, kind: 'greetings', occasion, tone, title, done: okCount, total, quiet: false } });
  }

  // ---- 任务 ----
  // ---- 隐形战功：只取本机私聊，未通过整篇核验的内容不生成预览 ----
  visibleMerits(snap) {
    if (this.checking || this.service.archive.owner() !== snap.owner) return null;
    const s = this.load(snap.owner), p = s.merits;
    return p && p.id === 'merits:' + s.year && p.scope === scopeOf(snap) ? p : null;
  }
  meritIndexes(owner) {
    const archive = this.service.archive;
    return [archive.loadIndex(owner), archive.imports?.().loadIndex(owner)].filter(Boolean);
  }
  meritCoverage(snap, indexes) {
    const exclude = require('./annual-badges').exclusion(snap.settings);
    const coverage = { count: 0, first: 0, last: 0 };
    for (const idx of indexes) for (const [id, m] of Object.entries(idx.convs || {})) {
      if (m?.group !== false || sameAccount(id, snap.owner) || snap.settings.extraIds.some(x => sameAccount(id, x)) ||
          exclude({ id, name: m.name, alias: idx.names?.[id] })) continue;
      coverage.count += m.count || m.rows || 0;
      coverage.last = Math.max(coverage.last, m.newestAt || m.to || 0);
      const first = m.oldestAt || m.from;
      if (first && (!coverage.first || first < coverage.first)) coverage.first = first;
    }
    return coverage;
  }
  meritsView(snap) {
    const saved = this.visibleMerits(snap);
    if (!saved) return null;
    const { scope, coverage, ...record } = saved;
    let hasNewer = false;
    try { hasNewer = newer(coverage, this.meritCoverage(snap, this.meritIndexes(snap.owner))); }
    catch { /* 档案暂不可读时不推测新增记录 */ }
    return { ...record, hasNewer };
  }
  cancelMerits(owner) {
    for (const j of this.jobs) if (j.kind === 'merits' && j.owner === owner) this.cancel(j.id);
  }
  removeMerits({ who }) {
    const snap = this.shownBy();
    if (!snap || this.checking || who !== h16(snap.owner)) throw fail('请重新打开年度徽章，确认当前账号。');
    this.cancelMerits(snap.owner);
    const s = this.load(snap.owner), before = s.merits;
    s.merits = null;
    try { this.save(); } catch { s.merits = before; throw fail('删除未成功，请稍后重试。'); }
    this.emit();
  }
  startMerits({ who, choice }) {
    const snap = this.importNeed(who);
    if (!who || this.checking || this.shownBy()?.owner !== snap.owner) throw fail('请重新打开年度徽章，确认当前账号。');
    if (!Local.isLocal(choice) && (!choice?.model || !require('./annual-badges-agent').validChoice(choice))) throw fail('请先明确选择可用的模型。');
    const same = j => j.kind === 'merits' && j.owner === snap.owner;
    if (this.jobs.some(j => same(j) && ['queued', 'running'].includes(j.state))) throw fail('正在整理隐形战功，请等它完成或先取消。');
    if (this.jobs.filter(j => j.state === 'queued').length >= MAX_QUEUE) throw fail('排队的任务太多，请稍后再试。');
    const year = season(this.now(), this.env).year;
    const job = { id: randomUUID(), kind: 'merits', title: year + ' 隐形战功', year, owner: snap.owner, fingerprint: snap.fingerprint,
      state: 'queued', step: 'queued', chars: 0, error: '', log: [], abort: new AbortController() };
    job.writer = this.writerFor(job, choice);
    if (job.writer?.blocked || (!job.writer?.local && !job.writer?.chat)) throw fail(job.writer?.blocked || '所选模型现在不可用，请重新选择。');
    job.agent = job.writer.label;
    this.jobs = this.jobs.filter(j => !same(j));
    this.jobs.push(job); this.emit();
    const queued = this.view(job);
    void this.pump();
    return queued;
  }
  async runMerits(job) {
    const { owner, year, agent, title } = job, signal = job.abort.signal;
    const check = () => this.alive(job);
    this.step(job, 'local');
    check();
    const snap = snapshot(this.service, owner);
    let samples = [], accounts = [], result;
    try {
      result = await this.analyze(this.service.archive, owner, snap.settings, { now: this.now(), signal,
        onSamples: rows => { samples = rows; }, onAccounts: ids => { accounts = ids; } });
    } catch (e) {
      check();
      if (e?.code === 'ENOENT') throw Merits.few();
      throw fail('没能读完本机私聊档案，请稍后重试。');
    }
    check();
    if (result.empty) throw Merits.few();
    const indexes = this.meritIndexes(owner), coverage = this.meritCoverage(snap, indexes);
    const mat = Merits.prepareMaterial(samples, { people: result.people, accounts, indexes, ignored: snap.settings.ignoreConversations });
    const { scope } = result;
    this.note(job, '本机选取 ' + mat.peerCount + ' 位伙伴的 ' + mat.refMonths.size + ' 段工作私聊。');
    if (!job.writer.local) this.step(job, 'model');
    const draft = job.writer.local ? Local.merits(mat) : await Merits.writeMerits({ year }, mat, { writer: job.writer, signal, check,
      onText: t => { if (!signal.aborted) { job.chars += String(t || '').length; this.emit(); } },
      verify: () => this.step(job, 'verify') });
    check();
    const s = this.load(owner), before = s.merits, previousAt = s.lastMeritsAt;
    const id = 'merits:' + year, at = Math.max(this.now(), (previousAt || 0) + 1, (this.lastMeritsAt || 0) + 1);
    s.merits = { id, at, agent, scope: scopeOf(snap), coverage, scopeFrom: scope.from, scopeTo: scope.to,
      usedImports: !!scope.imported, peerCount: mat.peerCount, msgCount: scope.messages,
      caveat: '基于最常聊的伙伴中 ' + mat.peerCount + ' 位的工作私聊抽样整理，仅覆盖部分对话记录，供个人年终复盘核对。', ...draft };
    s.lastMeritsAt = at;
    try { this.save(); } catch { s.merits = before; s.lastMeritsAt = previousAt; throw fail('述职素材没能保存，请检查磁盘空间后重试。'); }
    this.lastMeritsAt = at;
    this.step(job, 'done');
    this.jobs = this.jobs.filter(j => j !== job);
    this.emitRaw({ finished: { job: job.id, kind: 'merits', title, id, quiet: false } });
  }

  // ---- 问问这一年 ----
  qaView(snap) {
    if (this.checking || this.service.archive.owner() !== snap.owner) return [];
    const scope = scopeOf(snap);
    return this.load(snap.owner).qa.filter(p => p.scope === scope).slice(0, 10).map(({ scope, ...p }) => p);
  }
  qaNeed(who) {
    const snap = this.importNeed(who);
    if (!who || this.checking || this.shownBy()?.owner !== snap.owner) throw fail('请重新打开年度徽章，确认当前账号。');
    return snap;
  }
  cancelQa(owner) {
    for (const j of this.jobs) if (j.kind === 'qa' && j.owner === owner) this.cancel(j.id);
  }
  removeQa({ who, id = '' }) {
    const snap = this.shownBy();
    if (!snap || this.checking || who !== h16(snap.owner)) throw fail('请重新打开年度徽章，确认当前账号。');
    const { owner } = snap;
    if (typeof id !== 'string' || (id && !id.startsWith('qa:'))) throw fail('请选择要删除的问答。');
    this.cancelQa(owner);
    const s = this.load(owner), before = s.qa;
    s.qa = id ? before.filter(p => p.id !== id) : [];
    try { this.save(); } catch { s.qa = before; throw fail('删除未成功，请稍后重试。'); }
    this.emit();
  }
  async qaMaterial(job) {
    this.alive(job);
    const { owner, question } = job, signal = job.abort.signal, now = this.now();
    const { settings } = snapshot(this.service, owner);
    const people = [], accounts = [], samples = [], seen = new Set();
    let usedImports = false;
    const archive = this.service.archive;
    const collect = async (only, source = archive) => {
      let batch = [], ids = [];
      const result = await this.analyze(source, owner, settings, { now, signal, only,
        onSamples: rows => { batch = rows; }, onAccounts: keys => { ids = keys; } });
      this.alive(job);
      usedImports ||= !!result.scope?.imported;
      for (const [i, id] of ids.entries()) {
        if (seen.has(id)) continue;
        seen.add(id);
        accounts.push(id);
        people.push(result.people[i]);
        samples.push({ segs: batch[i].segs }); // 不保留分析器用于称呼计数的原始消息闭包
      }
      return result.eligible;
    };
    let indexes;
    try {
      indexes = this.meritIndexes(owner);
      const eligible = await collect('');
      // 年度总览仅返回前十位的片段。其余私聊排除本人/系统号/忽略/同号重复导入后，优先补查问题点名伙伴与高频前 30 位。
      if (eligible > seen.size) {
        const imports = archive.imports?.(), imported = Object.entries(indexes[1]?.convs || {});
        const exclude = require('./annual-badges').exclusion(settings);
        const qLower = question.normalize('NFKC').toLowerCase();
        const extra = new Map();
        const seenList = () => [...seen];
        for (const idx of indexes) {
          for (const [id, m] of Object.entries(idx.convs || {})) {
            if (m?.group !== false || seen.has(id) || sameAccount(id, owner) ||
                settings.extraIds?.some(x => sameAccount(id, x)) ||
                exclude({ id, name: m.name, alias: idx.names?.[id] }) ||
                seenList().some(k => sameId(k, id))) continue;
            const prev = extra.get(id) || { id, count: 0, named: false };
            prev.count += m.count || m.rows || 0;
            const names = [m.name, idx.names?.[id], ...(m.names || [])].filter(Boolean);
            const matched = names.some(n => {
              const raw = String(n).normalize('NFKC').trim().toLowerCase();
              const short = Identity.cleanSeedName(raw, id).split(/[（(【]/)[0].trim();
              return [raw, short].some(t => Array.from(t).length >= 2 && qLower.includes(t));
            });
            if (matched) prev.named = true;
            extra.set(id, prev);
          }
        }
        const ranked = [...extra.values()].sort((a, b) => Number(b.named) - Number(a.named) || b.count - a.count);
        let extraDone = 0, attempts = 0;
        for (const item of ranked) {
          if (seen.size >= eligible) break;
          if (!item.named && (extraDone >= 30 || attempts >= 60)) break;
          if (seen.has(item.id) || seenList().some(k => sameId(k, item.id))) continue;
          const id = item.id, before = seen.size;
          attempts++;
          // 单人补查只传可能同号的导入索引，避免逐人反复合并整张导入表。最终归属仍由分析器核对。
          if (!imported.length) { await collect(id); }
          else {
            const convs = Object.fromEntries(imported.filter(([key]) => sameId(key, id)));
            const subset = Object.create(imports, { loadIndex: { value: () => ({ ...indexes[1], convs }) } });
            await collect(id, Object.create(archive, { imports: { value: () => subset } }));
          }
          if (seen.size > before) extraDone++;
        }
      }
    } catch (e) {
      this.alive(job);
      if (e?.code !== 'ENOENT' || seen.size) throw fail('没能读完本机私聊档案，请稍后重试。');
    }
    const mat = Qa.searchMaterial(samples, question, { people, accounts, indexes, ignored: settings.ignoreConversations });
    return { ...mat, usedImports };
  }
  async previewQa({ who, question }) {
    const { owner, fingerprint } = this.qaNeed(who), year = season(this.now(), this.env).year;
    const q = Qa.checkQuestion(question);
    const { hitSegs, hitPeers, chars, usedImports, text } = await this.qaMaterial({
      kind: 'qa', owner, fingerprint, year, question: q, abort: new AbortController(),
    });
    // 不缓存原文。模型确认框打开期间范围若变化，不把新片段当成已确认的内容发出。
    this.qaPreview = { key: h16([owner, q]), digest: h16([year, fingerprint, usedImports, text]) };
    return { ok: true, hitSegs, hitPeers, chars, usedImports };
  }
  startQa({ who, question, choice }) {
    const { owner, fingerprint } = this.qaNeed(who), q = Qa.checkQuestion(question);
    if (!Local.isLocal(choice) && (!choice?.model || !require('./annual-badges-agent').validChoice(choice))) throw fail('请先明确选择可用的模型。');
    const same = j => j.kind === 'qa' && j.owner === owner;
    if (this.jobs.some(j => same(j) && ['queued', 'running'].includes(j.state))) throw fail('正在回答上一个问题，请等它完成或先取消。');
    if (this.jobs.filter(j => j.state === 'queued').length >= MAX_QUEUE) throw fail('排队的任务太多，请稍后再试。');
    const job = { id: randomUUID(), kind: 'qa', title: '问问这一年', question: q, owner, fingerprint,
      year: season(this.now(), this.env).year, state: 'queued', step: 'queued', chars: 0, error: '', log: [], abort: new AbortController() };
    if (this.qaPreview?.key === h16([owner, q])) job.digest = this.qaPreview.digest;
    job.writer = this.writerFor(job, choice);
    if (job.writer?.blocked || (!job.writer?.local && !job.writer?.chat)) throw fail(job.writer?.blocked || '所选模型现在不可用，请重新选择。');
    job.agent = job.writer.label;
    this.jobs = this.jobs.filter(j => !same(j));
    this.jobs.push(job); this.emit();
    const queued = this.view(job);
    void this.pump();
    return queued;
  }
  async runQa(job) {
    const { owner, year, question, agent, title } = job, signal = job.abort.signal;
    const check = () => this.alive(job);
    this.step(job, 'local');
    const mat = await this.qaMaterial(job);
    check();
    const { hitSegs, hitPeers, usedImports } = mat;
    if (!hitSegs) throw fail('本机记录里暂未找到相关片段，换个关键词再试。');
    if (job.digest && job.digest !== h16([year, job.fingerprint, usedImports, mat.text]))
      throw fail('本机记录有变化，请重新确认发送范围。');
    this.note(job, '本机选取 ' + hitPeers + ' 位伙伴的 ' + hitSegs + ' 段私聊。');
    if (!job.writer.local) this.step(job, 'model');
    const draft = job.writer.local ? Local.qa(mat) : await Qa.writeQa({ year, question }, mat, { writer: job.writer, signal, check,
      onText: t => { if (!signal.aborted) { job.chars += String(t || '').length; this.emit(); } },
      verify: () => this.step(job, 'verify') });
    check();
    const s = this.load(owner), before = s.qa, id = 'qa:' + randomUUID(), at = this.now();
    const record = { id, at, question, agent, scope: scopeOf(snapshot(this.service, owner)), usedImports, hitSegs, hitPeers, ...draft,
      caveat: '仅基于本机命中的 ' + hitSegs + ' 段私聊抽样回答，未覆盖全部对话与群聊。' };
    s.qa = [record, ...before].sort((a, b) => b.at - a.at).slice(0, 10);
    try { this.save(); } catch { s.qa = before; throw fail('回答没能保存，请检查磁盘空间后重试。'); }
    this.step(job, 'done');
    this.jobs = this.jobs.filter(j => j !== job);
    this.emitRaw({ finished: { job: job.id, kind: 'qa', title, id, quiet: false } });
  }

  start({ kind = 'top', account = '', name = '', group = false, model = true, choice, showDept = true, keep = false, full = false, quiet = false, localOnly = false, who } = {}) {
    if (Local.isLocal(choice)) { localOnly = true; full = false; showDept = false; keep = false; }
    else if (localOnly) { model = false; full = false; showDept = false; }
    if (kind === 'qa') throw fail('请从「问问这一年」提问。');
    if (kind === 'merits') throw fail('请从「我的画像」选择整理隐形战功。');
    if (kind === 'story' || kind === 'greetings') throw fail('请从伙伴详情选择写故事或祝福。');
    const snap = this.importNeed(who);
    const title = kind === 'person' ? clean(name).slice(0, 24) || clean(account) : '年度十佳';
    if (kind === 'person') {
      if (!Identity.safeAccount(account)) throw fail('没认出这个人，请从搜索结果里选一位');
      if (!group && sameAccount(account, snap.owner)) throw fail('这是你自己。想看自己，去「我的画像」');
    }
    const live = this.jobs.find(j => ['queued', 'running'].includes(j.state) && j.owner === snap.owner && j.kind === kind && (kind === 'top' || (!!j.group === !!group && (group ? j.account === account : sameAccount(j.account, account)))));
    if (live) {
      if (choice !== undefined && model && !group) throw fail('这份分析正在进行。等它结束，或先取消，再用所选模型生成。');
      return this.view(live);
    }
    if (this.jobs.filter(j => j.state === 'queued').length >= MAX_QUEUE) throw fail('排队的已经有 ' + MAX_QUEUE + ' 位，等前面的做完再加');
    const job = { id: randomUUID(), kind, account, name: clean(name), title, localOnly, group: kind === 'person' && !!group, model: model && !group, // 群聊只在本机数，不发给模型
      showDept, keep, quiet, full: kind === 'person' && full && this.autoExportOn() && (!group || this.groupOn()), owner: snap.owner, fingerprint: snap.fingerprint, state: 'queued', step: 'queued',
      done: 0, total: 0, people: [], log: [], createdAt: this.now(), abort: new AbortController() };
    if (job.model && choice !== undefined) {
      job.writer = this.writerFor(job, choice);
      if (job.writer.blocked) throw fail(job.writer.blocked);
      job.agent = job.writer.label;
    }
    // 新任务可运行后才替换旧记录。
    this.jobs = this.jobs.filter(j => ['queued', 'running'].includes(j.state) || !(j.owner === snap.owner && j.kind === kind && (kind === 'top' || j.account === account)));
    this.jobs.push(job); this.emit();
    void this.pump();
    return this.view(job);
  }
  // 重新统计年度报告和条数，几秒、不用 Agent；Agent 写过的徽章故事和画像按人保留。
  refreshReport({ showDept = true } = {}) { return this.start({ kind: 'top', model: false, keep: true, showDept }); }
  // 补进了新记录、又已经出过报告：照原样重新统计一次（只算本机，不调模型，写过的故事保留），免得页面还停在旧数字。
  // 正在一位一位导的，等这一趟结束再算；没出过报告的不替他出。
  freshen(owner) {
    if (this.closed || ['waiting', 'running', 'paused'].includes(this.exporter?.job?.state)) return;
    if (this.running?.kind === 'top' && this.running.owner === owner) { this.stale = owner; return; } // 正在写故事的那次读的还是旧记录：等它做完再补算一次
    try { const snap = this.need(), t = snap.owner === owner && this.load(owner).top; if (t) this.start({ kind: 'top', model: false, keep: true, quiet: true, showDept: !!t.result.deptAsked }); } catch { /* 换了账号、助理关了：页面上还有「重新统计」 */ }
  }
  cancel(id) {
    const job = this.jobs.find(j => j.id === id);
    if (!job) return;
    if (['queued', 'running'].includes(job.state)) { job.state = 'cancelled'; job.endedAt = this.now(); job.abort.abort(); }
    this.jobs = this.jobs.filter(j => j !== job);
    this.emit();
  }
  close() { this.closed = true; this.historyTask?.abort(); for (const j of this.jobs) j.abort.abort(); clearTimeout(this.timer); this.exporter?.close(); this.letter?.close(); }
  note(job, text) { job.log.push({ at: this.now(), text }); if (job.log.length > 40) job.log.shift(); this.emit(); }
  writerFor(job, choice) {
    if (Local.isLocal(choice)) return Local.local;
    return this.createAgent({ dataDir: this.dataDir, choice, onNotice: text => { job.notice = text; this.note(job, text); } });
  }
  // 换了账号、本人退出登录、改了忽略名单就停；WeLink 只是短暂掉线不算（长任务里登录续期很常见）。
  alive(job) {
    job.abort.signal.throwIfAborted();
    const owner = this.ownerNow();
    if (this.service.closed || this.service.paused) throw fail(PAUSED);
    if (this.gone()) throw fail(this.gone());
    if (!owner) throw fail('WeLink 一直没连上，分析先停下了，连上后再试');
    if (owner !== job.owner) throw fail('WeLink 换了账号，这次分析已停下');
    if (localWriting(job)) {
      if (this.service.archive.owner() !== owner || !this.relayOwnerOk(owner)) throw fail('WeLink 换了账号，已停止' + ({ merits: '整理', story: '写故事', greetings: '写祝福', qa: '回答' })[job.kind] + '。');
      if (season(this.now(), this.env).year !== job.year) throw fail('年度已变化，请重新生成。');
    }
    if (snapshot(this.service, job.owner)?.fingerprint !== job.fingerprint) throw fail('忽略名单或归档设置刚改过，请重新生成');
  }
  async pump() {
    if (this.running) return;
    const job = this.jobs.find(j => j.state === 'queued');
    if (!job) return;
    this.running = job; if (job.kind === 'top') this.stale = '';
    Object.assign(job, { state: 'running', startedAt: this.now() });
    // 每秒核对一次，不等下一次模型调用：退出登录、换号后正在进行的请求也立刻中断。
    // 分析期间登录也按登录模块的节奏（5 分钟）核对，免得取数时段以外没人核对、一次抖动就停。
    const watch = setInterval(() => { try { this.alive(job); if (!localWriting(job)) void this.service.auth?.check?.({ refresh: false })?.catch?.(() => {}); } catch (e) { if (e.user && !job.stopped) { job.stopped = e; job.abort.abort(); } } }, this.watchMs);
    watch.unref?.();
    try { await this.run(job); if (job.state === 'running') job.state = 'done'; }
    catch (raw) {
      const e = job.stopped || raw;
      job.draft = null;
      if (snapshot(this.service, job.owner)?.fingerprint !== job.fingerprint) { job.people = []; job.log = []; if (job.kind === 'person') Object.assign(job, { title: '这一位', name: '', account: '' }); } // 忽略名单变了：进展里不留名字
      if (job.state === 'running') {
        job.state = 'failed';
        job.error = e.user ? e.message : e.code === 'ENOENT' ? '本机还没有聊天记录。请点「一键获取全年记录」或「手动导入」。' : '没能读完本机档案，请稍后重试。';
        if (!e.user && !localWriting(job)) console.warn('[annual-badges]', e.code || e.name || '', String(e.message || '').slice(0, 160));
      }
    } finally { clearInterval(watch); job.endedAt = this.now(); this.running = null; if (job.kind === 'top' && job.state === 'done' && this.stale) this.freshen(this.stale); this.emit(); setTimeout(() => { void this.pump(); }, 0); }
  }
  step(job, step) { if (job.step !== step) { job.step = step; this.emit(); } }

  async run(job) {
    if (job.kind === 'qa') return this.runQa(job);
    if (job.kind === 'merits') return this.runMerits(job);
    if (job.kind === 'story') return this.runStory(job);
    if (job.kind === 'greetings') return this.runGreetings(job);
    const { archive } = this.service, signal = job.abort.signal, single = job.kind === 'person';
    let only = '';
    this.alive(job); // 排队期间可能已换号、退出或改了忽略名单
    if (single) {
      // 要全年的直接去 WeLink 导，导出里近几个月的也都有，不用先一页页取；没导成、或本机早有全年只缺新消息，才向命令行取
      let why = '';
      if (job.full) { only = this.guardPerson(job); why = job.yearWhy = await this.exportPerson(job); this.alive(job); }
      if (!job.full || why || job.had) {
        if (!job.localOnly) this.step(job, 'fetch');
        try { only = await this.fetchPerson(job); } catch (e) { only = e.miss ? this.importedAs(job) : ''; if (!only && (!job.full || !e.miss)) throw e; }
        if (!only) throw fail(`没能从 WeLink 取到和 ${job.title} 的聊天${why ? '：' + why : ''}`);
      }
      // 本机档案里没有这一位、只有导出补的：刚导进来的就用写进去的那个账号，否则按导出里的写法认（X00123456 / 00123456 是同一位）
      if (!job.group && !archive.loadIndex(job.owner).convs[only]?.count) only = job.wrote || this.importedAs(job) || only;
    }
    this.step(job, 'local');
    this.alive(job);
    let materials = [], accounts = [];
    const { settings } = snapshot(this.service, job.owner);
    const result = job.group ? await require('./annual-badges-group').analyzeGroup(archive, job.owner, settings, { id: only, name: job.name === only ? '' : job.name, now: this.now(), signal, onProgress: (n, total, messages) => { Object.assign(job, { conv: n, convs: total, messages }); this.emit(); } })
      : await this.analyze(archive, job.owner, settings, { now: this.now(), signal, only,
      onSamples: job.model ? rows => { materials = rows; } : undefined, onAccounts: ids => { accounts = ids; },
      onProgress: (n, total, messages) => { Object.assign(job, { conv: n, convs: total, messages }); this.emit(); } });
    this.alive(job);
    if (single && job.yearWhy) result.yearWhy = job.yearWhy;
    if (result.empty) throw fail(single ? (result.excluded?.ignored ? `${job.title} 在你的忽略名单里，去助理设置里取消忽略后再试`
      : job.group ? `本机没有「${job.title}」今年的记录${job.yearWhy ? '，全年的也没取到：' + job.yearWhy : ''}` : job.yearWhy ? `近几个月和 ${job.title} 没有私聊，全年的也没取到：${job.yearWhy}` : `今年和 ${job.title} 还没有能统计的私聊`) : '今年还没有能统计的私聊。请点「一键获取全年记录」或「手动导入」，也可以检查忽略名单。');
    this.note(job, single ? `读到 ${result.scope.messages.toLocaleString('en-US')} 条${job.group ? '群消息' : '私聊'}` : `读完 ${result.scope.convs} 个私聊、${result.scope.messages.toLocaleString('en-US')} 条消息，选出最常聊的 ${result.people.length} 位`);
    job.people = result.people.map((p, i) => ({ i, name: p.name || (single ? job.title : ''), n: p.n, tag: '', state: job.model ? 'queued' : 'local' }));
    if (job.group) { accounts = [only]; if (result.group.title) job.title = result.group.title.slice(0, 24); }
    // 部门与级别只在本机合并，不交给模型。
    const dept = job.showDept && !job.group && typeof this.service.welink === 'function'
      ? require('./annual-badges-dept').departments((a, o) => this.service.welink(a, o), accounts) : null;
    // 本机统计几秒就好：不等 Agent 写完，先让人看到年度报告和徽章。只放内存、不落盘，任务取消、退出登录就跟着没了；已有结果时看原来的。
    if (job.model && !single) { job.draft = { at: this.now(), agent: '', accounts, scope: scopeOf(snapshot(this.service, job.owner)), result: structuredClone(result) }; this.emit(); }
    const agent = job.model ? job.writer || this.writerFor(job) : null;
    if (agent?.local) {
      Local.cards(result, materials, !single);
      job.people.forEach((row,i) => Object.assign(row,{ state:'done',tag:result.people[i].tag }));
    } else if (agent?.blocked) { result.fallback = agent.blocked; this.note(job, agent.blocked); }
    else if (agent) {
      job.agent = agent.label;
      this.step(job, 'model');
      const issues = new Set();
      const extra = await this.enrich(result, materials, { signal, issues, chat: agent.chat, limits: agent.limits, agent: agent.label === 'CodeAgent' ? undefined : agent.label, self: !single,
        check: () => this.alive(job),
        progress: (step, done, total) => { if (total) Object.assign(job, { done, total }); this.step(job, step === 'self' ? 'self' : 'model'); this.emit(); },
        onPerson: (k, x) => {
          const row = job.people[k]; if (!row) return;
          const before = row.state;
          row.state = x.state; if (x.chars != null) row.chars = x.chars;
          if (x.card?.tag) row.tag = x.card.tag;
          if (x.state === 'running' && before !== 'running') this.note(job, `正在读和${row.name || '第 ' + (k + 1) + ' 位伙伴'}的 ${materials[k]?.segs?.length || 0} 段对话`);
          if (x.state === 'done') this.note(job, `${row.name || '第 ' + (k + 1) + ' 位伙伴'}：${row.tag ? '「' + row.tag + '」' : '写好了'}`);
          this.emit();
        } });
      this.alive(job);
      Object.assign(result, extra);
      if (issues.size) result.issueCodes = [...issues].slice(0, 40);
      materials = null;
    }
    if (dept) {
      const map = await dept;
      result.people.forEach((p, i) => { const d = map.get(accounts[i]); if (d?.dept) p.dept = d.dept; if (d?.level) p.level = d.level; });
      result.deptAsked = true;
    }
    this.alive(job);
    const s = this.load(job.owner), at = this.now();
    if (single) {
      const [p] = result.people;
      if (!p.name) p.name = job.name.slice(0, 16);
      const id = h16((job.group ? 'group:' : '') + accounts[0]), previous = s.people.find(x => x.id === id), was = previous?.result.people[0];
      if (!job.model && was?.relation) for (const k of ['tag', 'story', 'relation', 'pattern', 'split', 'topics', 'callMe', 'callThem', 'moment']) if (was[k] !== undefined) p[k] = was[k]; // 只补记录、不重写：Agent 写过的留着
      const agentLabel = job.agent || (!job.model && was?.relation ? previous.agent : '') || '';
      s.people = [{ id, account: accounts[0], ...(job.group ? { group: true } : {}), at, agent: agentLabel, ...(job.model ? {} : { local: true }), result }, ...s.people.filter(x => x.id !== id)].slice(0, MAX_PEOPLE);
      job.resultId = id; if (job.full && !job.yearWhy && !job.group) this.freshen(job.owner); // 这一位可能在十佳里：榜单跟着重算
    } else {
      // 按人把 Agent 写过的文案搬过来；一个都没搬到（十佳全换了）就老实标成本机统计
      const old = job.keep && s.top?.agent ? s.top : null, low = a => String(a).toLowerCase(), byId = new Map((old?.accounts || []).map((a, i) => [low(a), old.result.people[i]]));
      const WRITTEN = ['tag', 'story', 'relation', 'pattern', 'split', 'topics', 'callMe', 'callThem', 'moment']; let moved = 0;
      // 重新统计时查不到部门和级别（welink-cli 掉线）：同一个人沿用上次的
      if (job.keep && job.showDept && s.top) { const was = new Map((s.top.accounts || []).map((a, i) => [low(a), s.top.result.people[i]])); result.people.forEach((p, i) => { const o = was.get(low(accounts[i])); for (const k of ['dept', 'level']) if (!p[k] && o?.[k]) p[k] = o[k]; }); }
      result.people.forEach((p, i) => { const o = byId.get(low(accounts[i])); if (!o?.relation) return; moved++; for (const k of WRITTEN) if (o[k] !== undefined) p[k] = o[k]; });
      // 画像里的依据按名次指人：名次一个没变才能留
      if (moved && old.result.self && accounts.length === old.accounts.length && accounts.every((a, i) => low(a) === low(old.accounts[i]))) result.self = old.result.self;
      s.top = { at, agent: job.agent || (moved ? old.agent : ''), accounts, scope: scopeOf(snapshot(this.service, job.owner)), result };
    }
    this.save();
    this.step(job, 'done');
    this.jobs = this.jobs.filter(j => j !== job); // 做完就看结果，进展明细不留
    this.emitRaw({ finished: { job: job.id, kind: job.kind, title: job.title, id: job.resultId || 'top', fallback: result.fallback || '', quiet: !!job.quiet } });
  }

  // 只在导出补的记录里有的这一位，按导出里的写法找；索引读不出来就当没有
  importedAs(job) { let convs = {}; try { convs = this.service.archive.imports().loadIndex(job.owner).convs || {}; } catch { /* 读不出来 */ } return whichAccount(convs, job, m => [m.name, ...(m.names || [])], true); }
  // 先判断能不能读，再决定要不要取：忽略名单里的人和群一条都不拉、不落盘。返回档案里的写法
  guardPerson(job) {
    const idx = this.service.archive.loadIndex(job.owner), target = job.group ? job.account : whichAccount(idx.convs, job, (m, id) => [idx.names[id], m.name], false) || job.account, known = idx.convs[target];
    if (job.group && known && known.group !== true) throw fail(`${job.account} 不是群号`);
    if (job.group) { if (this.groupOut(snapshot(this.service, job.owner))(target, known?.name || (job.name === target ? '' : job.name))) throw fail(`${job.title} 在你的忽略范围里（或助理设置里关了群聊收集），改过设置后再试`); return target; }
    const why = require('./annual-badges').exclusion(snapshot(this.service, job.owner).settings)({ id: target, name: known?.name || job.name, alias: idx.names[target] || job.name });
    if (why) throw fail(why === 'ignored' ? `${job.title} 在你的忽略名单里，去助理设置里取消忽略后再试` : `${job.title} 属于人事、服务号一类，不参与统计`);
    return target;
  }
  // 档案里有就用档案；没有（掉出最近 100 个会话的老同事）就向 WeLink 单独补这一个私聊。
  async fetchPerson(job) {
    const { archive } = this.service, target = this.guardPerson(job), idx = archive.loadIndex(job.owner), known = idx.convs[target] ? target : '';
    if (job.group || job.localOnly) return target; // 从目录浏览只读已合并的本机记录
    if (this.cliDown()) { // 取不了新的：用本机已有的，或从 WeLink 导出补进来的
      const im = known ? '' : this.importedAs(job);
      if (!known && !im) throw Object.assign(fail('WeLink 消息服务暂时没连上，本机也没有和 ' + job.title + ' 的记录'), { miss: true });
      this.note(job, 'WeLink 消息服务暂时没连上，用本机已有的'); return known || im;
    }
    if (known && (idx.convs[known].backfill === 'done' && this.now() - (idx.convs[known].checkedAt || 0) < 6 * 3600000 || archive.job)) return known;
    if (archive.job) this.note(job, '正在补全部会话的记录，等它做完再读这一位');
    try {
      this.note(job, `向 WeLink 取和${job.title}的私聊`);
      // 一次补档每段最多翻 8000 条，聊得多的分几次补；没有新进展、或整库补档插进来了就停。
      for (let round = 0, got = 0; round < 6; round += 1) {
        const r = await archive.syncOne({ id: target, name: job.name }, { signal: job.abort.signal, expect: job.owner, onPage: n => { job.messages = got + n; this.emit(); } });
        const m = archive.loadIndex(job.owner).convs[target];
        if (m?.backfill === 'done' && !m.resume) break;
        if (!r?.added || archive.job) { if (r?.ok === false) this.note(job, '有一段记录这次没取到，先用已有的'); break; }
        got += r.added;
      }
    } catch (e) {
      this.alive(job);
      if (!known) throw Object.assign(fail('没能从 WeLink 取到和 ' + job.title + ' 的私聊，请稍后重试'), { miss: true });
      this.note(job, '这次没能补新消息，先用本机已有的');
    }
    return target;
  }

  // 单独看一个人时，从 WeLink 电脑版把和这一位的全年聊天导出来（本人刚点过，约半分钟，会切到 TA 的聊天）。
  // 返回没做成的原因（人话），成了返回空串；没做成就用近几个月的继续，不让整个分析白跑。
  async exportPerson(job) {
    const { archive } = this.service, idx = archive.loadIndex(job.owner), id = job.group ? job.account : archive.keyOf(idx, job.account), known = idx.convs[id], name = idx.names[id] || known?.name || job.name;
    const { start } = require('./annual-badges-season').yearRange(this.now()), im = archive.imports().loadIndex(job.owner);
    if ((known?.oldestAt && known.oldestAt < start + 2 * 86400000 || Object.keys(im.convs || {}).some(k => (job.group ? k === id : (sameAccount(k, id) || (im.convs[k]?.alts || []).some(a => norm(a) === norm(id)))) && XI().reached(im, k, start))) && !(job.group && this.now() - Math.max(known?.checkedAt || 0, im.convs?.[id]?.at || 0) > 86400000)) { job.had = true; // 群不能单独取新消息：超过一天没更新过就重新导一次
      this.note(job, '本机已经有全年的记录'); return ''; }
    const batchLive = this.exporter?.job && require('./welink-export-view').LIVE.includes(this.exporter.job.state);
    if (this.exporter?.running || batchLive || this.driving || this.historyTask) return batchLive || this.historyTask ? '正在批量获取全年消息，请先停止或等它做完再单独看' : '正在给别人获取消息，等它停下再试';
    this.driving = true; this.solo = { visible: true, single: true, id: job.id, state: 'running', current: job.title, step: '', why: '', done: 0, failed: 0, total: 1, startedAt: this.now(), at: null }; this.step(job, 'export');
    try {
      await this.recheck(job);
      this.step(job, 'export'); this.note(job, `从 WeLink 导出${job.group ? '' : '和'}${job.title}的全年聊天，约半分钟`);
      const uniqueName = !job.group && [...Object.entries(idx.names), ...Object.entries(idx.convs).map(([k, m]) => [k, m?.group === false ? m.name : ''])].every(([k, n]) => n !== name || sameAccount(k, id) || sameAccount(id, k));
      const r = await this.driveOne({ id, name: job.group && name === id ? '' : name, group: job.group, link: true, uniqueName }, { attended: true, visible: true, raise: true, owner: job.owner, signal: job.abort.signal, since: start,
        onStep: s => { if (this.solo) { this.solo.step = s; this.emit(); } }, onAt: at => { if (this.solo && (!this.solo.at || this.solo.at.x !== at.x || this.solo.at.y !== at.y || this.solo.at.width !== at.width || this.solo.at.height !== at.height)) { this.solo.at = at; this.emit(); } } });
      try {
        this.alive(job);
        if (!r.ok && job.group && r.reason === 'no-link') return !name || name === id
          ? '没能确认打开的是这个群。若 WeLink 刚好停在这个群，请先切到别的聊天，再回这里点「重试」，或直接「手动选 TXT 导入」'
          : '没能确认打开的是这个群，请先在 WeLink 点开这个群，再回这里点「重试」';
        if (!r.ok) return r.reason === 'typing' ? '你一直在打字，先没打扰你，稍后再试' : r.reason === 'popped' ? 'WeLink 自己弹到了最前面，已先停下，点一下别的窗口再试' : r.user ? '你正在用 WeLink，切到别的窗口再试' : r.why || require('./welink-export-runner').SKIP[r.reason] || 'WeLink 没有导出成功';
        await this.recheck(job);
        if (this.solo) { this.solo.step = 'done'; this.emit(); }
        const target = { id, name: name === id ? '' : name, group: !!job.group, alts: r.alts || [] };
        const out = await this.importFiles([r.file], { target, expect: job.owner, since: r.since || 0, own: true, verified: r.by === 'link' && r.verified === true, signal: job.abort.signal });
        if (!out.failed.length && !out.stopped) { if (!job.group) { const now = archive.imports().loadIndex(job.owner).convs || {}; job.wrote = Object.keys(now).find(k => out.ids?.includes(h16(k))) || ''; } this.note(job, out.added ? `补进 ${out.added.toLocaleString('en-US')} 条` : '近几个月的已经是全部'); return ''; }
        return out.stopped || (job.group && ['mismatch', 'unknown-conv'].includes(out.codes?.[0]) ? 'WeLink 导出来的不是这个群（群号对不上），没有写入。请先在 WeLink 里打开这个群，再试一次' : out.failed[0].why);
      } finally { r?.cleanup?.(); }
    } finally { this.driving = false; this.solo = null; this.emit(); }
  }
  // 登录状态平时几分钟才核一次：动 WeLink 前、写入前各强制核一次，换了号就停
  async recheck(job) { try { await this.service.auth?.check?.({ force: true, refresh: false }); } catch { /* 查不出来按现有状态 */ } this.alive(job); }
  async driveOne(conv, o) {
    if (!conv.group && conv.id && (conv.link || !conv.fresh)) try {
      const { archive } = this.service, ctx = this.importCtx(snapshot(this.service, o.owner));
      const source = conv.archiveId || conv.id;
      const alts = XI().alternateIds(archive.read(o.owner, source), { ...conv, id: source }, ctx.isMine, archive.loadIndex(o.owner));
      if (alts.some(id => ctx.excluded(id, { name: conv.name || '', group: false }))) return { ok: false, reason: 'ignored' };
      if (alts.length) conv = { ...conv, alt: alts[0], alts };
    } catch { return { ok: false, reason: 'unreadable' }; }
    if (o.signal?.aborted) return { ok: false, stop: true, why: '已停止' };
    const r = await (this.driveExport || ((c, x) => require('./welink-export-driver').drive(c, { ...x, workDir: this.exportInbox(x.owner), log: path.join(this.service.dir, 'welink-export-log.jsonl') })))(conv, o);
    return conv.alts ? { ...r, alts: conv.alts } : r;
  }

  // ---- 找人：先本机档案，再公司通讯录 ----
  // 群：按群名或群号在本机记录里找；输的就是一串群号、本机又没有的，也给一条，直接去 WeLink 导
  // 群被忽略没有：忽略名单、忽略词，关掉「收集 WeLink 群聊」时所有群都算
  groupOut(snap) { const why = require('./annual-badges').exclusion(snap.settings), skip = this.service.archive.ignored(); return (id, name) => !!why({ id, name, group: true }) || skip(id, { name, group: true }); }
  groupsLike(snap, q) {
    if (!this.groupOn()) return []; // 打不开群就不列群：列出来只能给近几个月，会被当成全年
    const low = q.toLowerCase(), found = new Map(), hidden = new Set(), out = this.groupOut(snap);
    const add = (id, m, n) => { const name = clean(m.name || ''); if (!/^\d{5,20}$/.test(id)) return; if (out(id, name)) { hidden.add(id); return; } if (id === q || (q.length >= 5 && id.includes(q)) || name.toLowerCase().includes(low)) { const x = found.get(id); if (x) x.count += n; else found.set(id, { account: id, name: name === id ? '' : name.slice(0, 40), group: true, count: n }); } };
    for (const [id, m] of Object.entries(this.service.archive.loadIndex(snap.owner).convs)) if (m?.group === true) add(id, m, m.count || 0);
    try { for (const [id, m] of Object.entries(this.service.archive.imports().loadIndex(snap.owner).convs || {})) if (m?.group === true) add(id, m, m.rows || 0); } catch { /* 读不出来就只找档案 */ }
    const list = [...found.values()].sort((a, b) => (b.account === q) - (a.account === q) || b.count - a.count).slice(0, 6);
    if (/^\d{9,20}$/.test(q) && !found.has(q) && !hidden.has(q) && !out(q, '')) list.unshift({ account: q, name: '', group: true, count: 0 });
    return list;
  }
  async search(text, who) {
    const snap = this.importNeed(who), q = clean(text).slice(0, 40);
    if (q.length < 2) return { ok: true, people: [] };
    const idx = this.service.archive.loadIndex(snap.owner), low = q.toLowerCase(), out = [];
    const add = p => {
      if (!p.account || sameAccount(p.account, snap.owner)) return;
      // 写法不同的账号，名字也对得上才算同一位：工号数字相同的可能是两个人。条数只加写法一样的，统计时也是这么并的
      const hit = out.find(x => norm(x.account) === norm(p.account)) || out.find(x => (sameAccount(x.account, p.account) || sameAccount(p.account, x.account)) && (!x.name || !p.name || plainName(x.name) === plainName(p.name)));
      if (hit) { for (const k of ['name', 'dept', 'title']) if (!hit[k] && p[k]) hit[k] = p[k]; if (norm(hit.account) === norm(p.account)) hit.count += p.count; } else out.push(p);
    };
    for (const [id, m] of Object.entries(idx.convs)) {
      if (m?.group !== false) continue;
      const name = Identity.cleanSeedName(idx.names[id] || m.name, id) || '';
      if (id.toLowerCase().includes(low) || name.toLowerCase().includes(low)) add({ account: id, name, count: m.count || 0 });
    }
    // 只在自己导出的 TXT 里出现的人（离职的、很久没聊的）也要能找到；补进来的条数一并算上
    try {
      for (const [id, m] of Object.entries(this.service.archive.imports().loadIndex(snap.owner).convs || {})) {
        if (m?.group === false && [id, m.name, ...(m.names || [])].some(x => String(x || '').toLowerCase().includes(low))) add({ account: id, name: Identity.cleanSeedName(m.name, id) || '', count: m.rows || 0 });
      }
    } catch { /* 读不出来就只找档案和通讯录 */ }
    out.sort((a, b) => b.count - a.count); out.splice(8);
    const groups = this.groupsLike(snap, q);
    let remote = true;
    try {
      if (this.cliDown()) throw new Error('offline');
      const r = await this.service.welink(['search', 'person', '--text', q], { priority: 'user', timeoutMs: 12000 });
      const data = require('./welink').parseJson(r.stdout);
      if (Number(r.code || 0) !== 0 || !data) throw new Error('search');
      const walk = (v, d) => {
        if (d > 5 || !v || typeof v !== 'object') return;
        if (Array.isArray(v)) return v.forEach(x => walk(x, d + 1));
        if (v.chineseName || v.employeeNumber) {
          // 真机字段是小写的 w3account（2026-12-22 核对）；通讯录详情那边才写 w3Account。welinkId 含义不同，不当账号用。
          const account = [v.w3account, v.w3Account, v.personAccount, v.uid].find(x => typeof x === 'string' && Identity.safeAccount(x.trim()));
          if (account) add({ account: account.trim(), name: clean(v.chineseName || v.englishName).slice(0, 16), dept: clean(v.deptNameCn || v.deptName || v.departmentName).slice(0, 40), title: clean(v.appointPos).slice(0, 40), count: 0 });
          return;
        }
        Object.values(v).forEach(x => walk(x, d + 1));
      };
      walk(data, 0);
    } catch { remote = false; }
    if (!out.length && (/^[a-z]{1,3}\d{5,9}$/i.test(q) || (this.cliDown() && /^\d{8}$/.test(q) && !groups.length))) add({ account: q, name: '', count: 0 });
    if (this.importNeed(who).owner !== snap.owner) throw fail('WeLink 换了账号，请重新搜索');
    return { ok: true, people: /^\d{9,20}$/.test(q) ? [...groups, ...out].slice(0, 12) : [...out.slice(0, 12), ...groups], remote };
  }
  // 助理只在取数时段、助理页开着时核对登录；晚上重启后直接点进来，要自己核对一次，不能误报「没连上」。
  verify(refresh) {
    const { auth } = this.service;
    if (this.checking || typeof auth?.check !== 'function') return;
    this.checking = Promise.resolve().then(() => auth.check({ force: true, refresh })).catch(() => {}).then(() => {
      this.checking = null; if (this.closed) return;
      this.scanExports(); // 核对账号后只认领已授权的 TXT，不用命令行拉消息。
      this.emit();
    });
    this.emit();
  }
  // 打开页面只核对身份。同步近期记录必须由用户在导出指引里明确发起。
  opened() {
    this.agent = null; // 重新打开页面时按助理的最新选择显示
    if (this.service.paused) return false;
    // 离开期间可能换过号：上次核对超过 5 分钟就先核对，核对完才显示内容。没连上的顺便续期。
    const known = !!snapshot(this.service), auth = this.service.auth?.status?.();
    if (!this.cliDown() && (!known || this.now() - (auth?.lastCheckAt || 0) > 5 * 60000)) this.verify(!known);
    this.scanExports();
    return false;
  }
  // 「补齐记录」：立即补全部会话，进度从 state().cover.job 看。
  // 正在单独补某个人时，档案会等那一位补完再开始；返回 true 表示要等。
  backfill(who) {
    this.importNeed(who);
    if (this.cliDown()) throw fail('消息服务暂时没连上，可以直接从 WeLink 电脑版导出全年记录');
    const { archive } = this.service, done = () => { this.todoCache = null; this.emit(); }, waiting = archive.job?.trigger === 'person';
    archive.start({ trigger: 'manual' }).then(done, done); this.emit();
    return waiting;
  }
}
// ---- 客户端导出补档（2026-12-23）----
// WeLink 服务器只留约 4 个月；本人在 WeLink「聊天记录 → 高级搜索 → 导出 → TXT」导出的文件可以补到年初。
// 用户点一次「允许」后，打开本页、回到窗口时自动认领「文档\HistoryRecord*」里新出现的导出；也可以手动选文件。
// 只读这些 TXT，在本机解析，导入行另存（原档案不改），「撤销」一键删掉。
const XI = () => require('./welink-export-import');
// 只重试读取，不重复追加。读取前后比对长度和修改时间，文件仍在增长就重新等一轮。
async function readExport(file, signal, diag) {
  for (const delay of [0, 120, 300, 600]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (signal?.aborted) return null;
    try {
      if (file.dir && (fs.lstatSync(file.dir).isSymbolicLink() || !fs.lstatSync(file.path).isFile() ||
          path.relative(path.join(file.realDir, file.name), fs.realpathSync.native(file.path)))) throw new Error('unreadable');
      const before = fs.statSync(file.path);
      if (file.dir) { file.size = before.size; file.mtimeMs = before.mtimeMs; }
      diag.fileBytes = before.size;
      if (before.size > XI().MAX_BYTES) return null;
      const buf = fs.readFileSync(file.path), after = fs.statSync(file.path);
      if (buf.length && before.size === buf.length && after.size === buf.length && before.mtimeMs === after.mtimeMs) return buf;
      diag.subReason = 'changing';
    } catch (e) {
      if (!['EBUSY', 'EACCES', 'EPERM'].includes(e.code)) throw e;
      diag.subReason = e.code.toLowerCase();
    }
  }
  throw new Error('unreadable');
}
function noteFailure(dir, reason, d) {
  // 只记录核验结论，未核验与核验未通过要能区分。
  const checks = {};
  for (const key of ['verified', 'hasTag', 'tagMatched', 'senderMatched', 'nameMatched']) {
    if (typeof d[key] === 'boolean') checks[key] = d[key];
  }
  require('./welink-export-driver').note(path.join(dir, 'welink-export-log.jsonl'), {
    kind: 'import', reason, subReason: d.subReason || reason, rows: d.rows || 0, othersCount: d.othersCount || 0,
    fileBytes: d.fileBytes || 0, hasAlt: !!d.hasAlt, hasOverlap: !!d.hasOverlap, ...checks,
  });
}
const REASON = { 'not-export': '不是 WeLink 导出的聊天记录', 'no-self': '里面没有你的发言，认不出是不是你这个账号导出的', 'unknown-conv': '认不出是和谁的聊天（文件名要是对方名字或群名）', mismatch: '导出的文件和目标会话对不上，为避免记错人，未写入', ignored: '在忽略名单里', 'too-big': '文件太大', account: 'WeLink 换了账号', unreadable: '文件可能还在写入或被占用，请稍后重试' };
Object.assign(BadgeStudio.prototype, {
  importDir(owner) { return this.service.archive.imports().root(owner); },
  importAuth(owner) { try { return JSON.parse(fs.readFileSync(path.join(this.importDir(owner), 'auth.json'), 'utf8')); } catch { return null; } },
  importState(owner) {
    this.adopt(owner);
    let idx = null, broken = false; try { idx = this.service.archive.imports().loadIndex(owner); } catch { broken = true; }
    const convs = Object.entries(idx?.convs || {}), privates = convs.filter(([, c]) => c.group === false);
    const { start } = require('./annual-badges-season').yearRange(this.now());
    const run = this.importRun?.owner === owner ? this.importRun : null;
    // 条数和最早日期只算私聊：群导入不进年度徽章统计，算进来会和徽章墙的数字对不上
    const skip = this.service.archive.ignored();
    const groups = convs.filter(([id, c]) => c.group === true && !skip(id, c));
    const covered = new Set(Object.values(idx?.files || {}).filter(f => f?.to >= start &&
      (f.from < start + 2 * 86400000 || (f.since > 0 && f.since < start + 86400000))).map(f => f.conv));
    return { auth: !!this.importAuth(owner), has: broken || fs.existsSync(this.importDir(owner)), files: Object.keys(idx?.files || {}).length, convs: convs.length, privates: privates.length,
      historyBusy: this.historyTask?.owner === owner ? this.historyTask.kind : '', groups: groups.length,
      historyStep: this.historyTask?.owner === owner ? this.historyTask.step : '',
      historyScope: h16(JSON.stringify([this.seen?.key, this.service.settings().collectGroups, season(this.now(), this.env).year, idx?.files && Object.keys(idx.files).length])),
      rows: privates.reduce((t, [, c]) => t + (c.rows || 0), 0), from: privates.reduce((m, [, c]) => (c.from && (!m || c.from < m) ? c.from : m), 0) || null,
      reached: privates.filter(([id]) => covered.has(h16(id))).length,
      run: run && { at: run.at, running: !!run.running, files: run.files, added: run.added, convs: typeof run.convs === 'number' ? run.convs : run.convs.size, done: run.done, total: run.total, failed: Array.isArray(run.failed) ? run.failed : [], skipped: run.skipped || 0, stopped: run.stopped || '' },
      todo: this.todo(owner, idx, broken), autoAvailable: this.autoExportOn(), autoGroup: this.groupOn(), auto: this.autoExportOn() && this.exporter?.job?.owner === owner ? this.exporter.state() : null };
  },
  // 排名只读本机，和报告一样先归并账号。档案与导出交叉的会话按消息去重，缓存不含正文。
  todo(owner, imported, broken = false) {
    const { archive } = this.service, snap = snapshot(this.service, owner);
    const empty = () => ({ convs: {}, names: {} });
    let index = empty();
    try { index = archive.loadIndex(owner); } catch { broken = true; }
    if (!imported) try { imported = archive.imports().loadIndex(owner); } catch { broken = true; }
    if (!index?.convs || Array.isArray(index.convs) || typeof index.convs !== 'object') { broken = true; index = empty(); }
    if (!imported?.convs || Array.isArray(imported.convs) || typeof imported.convs !== 'object') { broken = true; imported = empty(); }
    const hasArchive = Object.values(index.convs).some(m => m?.group === false && Number(m.count) > 0);
    const result = { status: 'broken', firstBatch: 10, hasArchive, n: 0, top: 0, list: [] };
    if (!snap) return result;
    const { start } = require('./annual-badges-season').yearRange(this.now());
    const ctx = this.importCtx(snap), people = indexedPeople(index, imported), rows = [];
    const reached = new Set(Object.values(imported.files || {}).filter(f => f?.to >= start &&
      (f.from < start + 2 * 86400000 || (f.since > 0 && f.since < start + 86400000))).map(f => f.conv));
    const prev = this.todoCache?.owner === owner ? this.todoCache.counts : null, counts = new Map();
    for (const { id, name, meta, keys } of people.values()) {
      const extras = keys.map(k => imported.convs[k]);
      const names = [name, meta?.name, ...extras.flatMap(m => [m.name, ...(Array.isArray(m.names) ? m.names : [])])].filter(Boolean);
      if ([id, ...keys].some(k => ctx.isMine(k) || names.some(n => ctx.excluded(k, { name: n, group: false })))) continue;
      const alts = [...new Set(extras.flatMap(m => m.alts || []))].filter(a => Identity.safeAccount(a) && !people.has(norm(a)));
      if (alts.some(a => ctx.isMine(a) || names.some(n => ctx.excluded(a, { name: n, group: false })))) continue;
      const importedCount = Math.max(0, ...extras.map(m => Number(m.rows ?? m.count) || 0));
      let count = Number(meta?.count) || 0;
      if (importedCount) {
        // 同一个导出可能已被后来的补档覆盖，只有一边有数据时才可直接用索引。
        const key = JSON.stringify([id, count, meta?.newestAt, meta?.oldestAt, keys, extras.map(m => [m.at, m.rows ?? m.count]), alts, snap.fingerprint]);
        if (!count && keys.length === 1) count = importedCount;
        else if (prev?.has(key)) count = prev.get(key);
        else try {
          const canonical = r => r.a && !r.m && !ctx.isMine(r.a) && [id, ...alts].some(a => sameAccount(r.a, a)) ? { ...r, a: id } : r;
          const have = archive.read(owner, id).map(canonical);
          const more = keys.flatMap(k => archive.imports().read(owner, k)).map(canonical);
          count += new Set(XI().dedupe(have, more).map(r => r.id)).size;
        } catch { broken = true; }
        count = Math.max(count, importedCount);
        if (!broken) counts.set(key, count);
      }
      if (!count) continue;
      const whole = (meta?.oldestAt && meta.oldestAt < start + 2 * 86400000) || keys.some(k => reached.has(XI().h16(k)));
      rows.push({ id, name, count, ...(alts.length ? { alts } : {}), whole });
    }
    this.todoCache = { owner, counts };
    const top = rows.sort((a, b) => b.count - a.count).slice(0, 30);
    const list = top.filter(p => !p.whole).map(({ whole, ...p }) => p);
    return { ...result, top: top.length, list, n: list.length, status: broken ? 'broken' : !top.length ? 'empty' : list.length ? 'ok' : 'all-reached' };
  },
  importCtx(snap) {
    const owner = snap.owner, extra = snap.settings.extraIds || [];
    const exclude = require('./annual-badges').exclusion(snap.settings), skip = this.service.archive.ignored();
    return { owner, isMine: a => sameAccount(a, owner) || extra.some(x => require('../self-distill/self-ids').sameStrict(a, x)),
      excluded: (id, meta) => !!exclude({ id, name: meta.name, group: !!meta.group }) || skip(id, meta) };
  },
  // 页面发起的操作要带上它看到的账号（state().who）：换号后旧弹层上的点击不作用到新账号。
  importNeed(who) {
    const snap = this.need();
    if ((who !== undefined && who !== h16(snap.owner)) || !this.relayOwnerOk(snap.owner)) throw fail('WeLink 换了账号，请重新打开');
    return snap;
  },
  async historyWork(who, kind, task) {
    const snap = this.importNeed(who);
    if (!who || this.driving || this.historyTask || this.importing || ['waiting', 'running', 'paused', 'stopping'].includes(this.exporter?.job?.state)) throw fail('有一批记录还在处理，请稍后再试');
    const controller = this.historyTask = Object.assign(new AbortController(), { owner: snap.owner, kind });
    const groups = this.service.settings().collectGroups !== false;
    const check = () => {
      if (controller.signal.aborted) throw fail('已停止');
      if (this.importNeed(who).fingerprint !== snap.fingerprint || groups !== (this.service.settings().collectGroups !== false)) throw fail('设置已变化，请重新打开');
    };
    this.emit();
    try { return await task(snap, controller.signal, check); }
    catch (e) { if (controller.signal.aborted) throw fail('已停止'); if (e.user) throw e; throw fail('读不到记录，请检查文件夹和读取权限后重试'); }
    finally { this.historyTask = null; this.emit(); }
  },
  importFolder(who, folder, automatic = false) {
    return this.historyWork(who, automatic ? 'export' : 'folder', async (snap, signal, check) => {
      let exported, desktop = '';
      const current = () => String(this.deskAccount?.() || '').toLowerCase();
      try {
        if (automatic) {
          if (!this.autoExportOn()) throw fail('请在 WeLink 电脑版导出后选择文件夹');
          const { start } = require('./annual-badges-season').yearRange(this.now());
          desktop = current();
          if (desktop && !sameId(desktop, snap.owner)) throw fail('WeLink 账号与本机档案不一致');
          const onStep = step => { if (this.historyTask?.signal === signal) { this.historyTask.step = step; this.emit(); } };
          onStep('window');
          const watch = setInterval(() => { try { check(); if (desktop && current() !== desktop) this.historyTask?.abort(); } catch { this.historyTask?.abort(); } }, 500);
          try {
            exported = await this.driveOne({ allChats: true }, { owner: snap.owner, signal, since: start, visible: true, raise: true, onStep });
          } finally { clearInterval(watch); }
          check();
          if (!exported.ok || !exported.dir || exported.since !== start) {
            const reason = exported.reason;
            if (['no-window', 'not-running', 'other-window', 'no-nav', 'covered', 'blank'].includes(reason)) {
              throw fail(require('./welink-export-driver').failureText(exported));
            }
            throw fail(reason === 'no-file' ? '没有确认导出完成，请等 WeLink 导完再选文件夹' :
              reason === 'no-ocr' ? '这台电脑无法识别中文窗口，按图手动导出即可' : '没能自动导出，按下面三步操作即可');
          }
          folder = exported.dir;
          onStep('scan');
        }
      const { files, unreadable, other } = await require('./welink-history').discover(folder, { signal });
      check();
      if (!files.length) throw fail(unreadable ? '文件夹无法读取，请选择本机的导出目录' : '没找到 TXT，请选择 HistoryRecord 或其中的联系人、固定群、讨论组文件夹');
      if (desktop && desktop !== current()) throw fail('WeLink 账号有变化，请重新打开');
      const verifiedDesk = automatic && exported?.by === 'history' && desktop && sameId(desktop, snap.owner);
      const run = await this.importFiles(files, { expect: snap.owner, signal, historyDesk: verifiedDesk ? desktop : '', since: exported?.since || 0 });
      return { ...run, unreadable, other };
      } finally { exported?.cleanup?.(); }
    });
  },
  stopHistory(who) {
    if (this.historyTask?.owner === this.importNeed(who).owner) this.historyTask.abort();
  },
  browseHistory(who, groupsOnly = false) {
    return this.historyWork(who, 'browse', async (snap, signal, check) => {
      const { archive } = this.service;
      const index = archive.loadIndex(snap.owner), imported = archive.imports().loadIndex(snap.owner);
      if (groupsOnly && this.service.settings().collectGroups === false) throw fail('助理设置里已关闭群聊收集。');
      const people = groupsOnly ? new Map() : indexedPeople(index, imported);
      const result = await require('./welink-history').browse({ ...this.importCtx(snap), signal, check, people, archive, index, imported, now: this.now() });
      check();
      return { ok: true, who, ...result };
    });
  },
  // 一批文件逐个导入（串行，一次只跑一批）；files: [{ path, name, size, mtimeMs }]。
  // 每份开始前都重新核对：账号、忽略名单和归档设置没变；自动认领的还要授权仍在。变了就停在这里，剩下的不处理。
  // 返回本批汇总，原因只给人话，不带文件名。
  async importFiles(files, { auto = false, target = null, digits = '', expect = '', since = 0, own = false, verified = false, historyDesk = '', signal } = {}) {
    const snap = this.need(), { archive } = this.service;
    if (expect && expect !== snap.owner) { noteFailure(this.service.dir, 'account', {}); throw fail('WeLink 换了账号，这次没有导入'); }
    while (this.importing) await this.importing.catch(() => {});
    const run = this.importRun = { owner: snap.owner, at: this.now(), running: true, files: files.length, done: 0, total: files.length, added: 0, convs: new Set(), failed: {}, codes: new Set(), skipped: 0, stopped: '' };
    this.emit();
    const seenFile = path.join(this.importDir(snap.owner), 'seen.json');
    let changed = false, seen = {}; try { seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')); } catch { seen = {}; }
    this.importing = (async () => {
      for (const f of files) {
        const diag = { hasAlt: !!(target?.alt || target?.alts?.length) };
        const stopped = () => {
          const now = snapshot(this.service, snap.owner);
          const why = signal?.aborted ? '已停止' : this.closed || this.service.paused ? '助理已关闭' : archive.owner() !== snap.owner || this.gone() || !this.relayOwnerOk(snap.owner) || (historyDesk && String(this.deskAccount?.() || '').toLowerCase() !== historyDesk) ? 'WeLink 换了账号' : !now || now.fingerprint !== snap.fingerprint ? '忽略名单或归档设置刚改过' : auto && !this.importAuth(snap.owner) ? '已停止自动认领' : '';
          if (!why) return false;
          const code = why === 'WeLink 换了账号' ? 'account' : 'scope';
          run.stopped = why; run.codes.add(code); noteFailure(this.service.dir, code, diag); return true;
        };
        if (stopped()) break;
        const key = () => h16(f.path) + ':' + f.size + ':' + Math.round(f.mtimeMs || 0);
        if (auto && seen[key()]) { run.done += 1; run.skipped += 1; continue; }
        let r;
        try {
          const buf = await readExport(f, signal, diag);
          const ctx = this.importCtx(snap);
          if (stopped()) break;
          delete diag.subReason;
          r = XI().importOne({ archive, buf, fileName: f.name, category: target ? '' : f.category, target, ...ctx, now: this.now(), since, peer: digits, self: this.selfAs(snap.owner), own, verified, historyOwner: !!historyDesk, diag });
        } catch (e) { diag.subReason = String(e?.code || e?.name || 'error').slice(0, 32); r = { ok: false, reason: 'unreadable' }; }
        if (!r.ok) noteFailure(this.service.dir, r.reason, diag);
        // 用别的办法补好了的，不再列进「没导的」
        if (r.ok) { run.added += r.dup ? 0 : r.stats.added; run.convs.add(r.conv); if (this.exporter?.reached?.(snap.owner, String(r.conv))) this.exporter.open.delete(String(r.conv).toLowerCase()); } else { run.failed[r.reason] = (run.failed[r.reason] || 0) + 1; run.codes.add(r.reason); }
        // 只记下不会变的结论；忽略名单、认不出会话、对不上目标、读不出来这些以后可能变，下次还要再试
        if (r.ok || ['not-export', 'no-self', 'too-big'].includes(r.reason)) { seen[key()] = r.ok ? 1 : r.reason; changed = true; }
        run.done += 1; this.emit();
        await new Promise(res => setImmediate(res));
      }
      if (changed) try { fs.mkdirSync(path.dirname(seenFile), { recursive: true }); require('../atomic-write').writeFileAtomic(fs, seenFile, JSON.stringify(seen)); } catch { /* 下次重新认 */ }
    })();
    let ids = [];
    try { await this.importing; } finally {
      this.importing = null; run.running = false; ids = [...run.convs]; run.convs = run.convs.size;
      run.failed = Object.entries(run.failed).map(([k, n]) => ({ why: REASON[k] || '没能导入', n }));
      run.codeList = [...run.codes]; delete run.codes; this.seen = null; this.emit();
    }
    if (run.added) this.freshen(snap.owner);
    return { ok: true, added: run.added, convs: run.convs, ids, failed: run.failed, codes: run.codeList, stopped: run.stopped, skipped: run.skipped };
  },
  // 授权后自动认领：文档下 HistoryRecord 目录里、授权之后才出现或改过的 TXT（授权前的旧文件分不清是谁导出的，请手动选）。
  scanExports() {
    if (this.checking) return false; // 登录还没核对完，先不动
    const snap = snapshot(this.service);
    if (!snap || this.service.paused || this.importing || this.historyTask) return false;
    const auth = this.importAuth(snap.owner); if (!auth) return false;
    let seen = {}; try { seen = JSON.parse(fs.readFileSync(path.join(this.importDir(snap.owner), 'seen.json'), 'utf8')); } catch { seen = {}; }
    // 处理过的不再起一批（免得每次回到窗口都闪「正在导入」、把上次的结果盖成「没有新增」）
    const files = XI().findExports(this.documents()).filter(f => f.mtimeMs >= (auth.at || 0) && !seen[h16(f.path) + ':' + f.size + ':' + Math.round(f.mtimeMs || 0)]);
    if (!files.length) return false;
    void this.importFiles(files, { auto: true, expect: snap.owner }).catch(() => {});
    return true;
  },
  importAllow(on, who) {
    const snap = this.importNeed(who), file = path.join(this.importDir(snap.owner), 'auth.json');
    try {
      if (on) { fs.mkdirSync(path.dirname(file), { recursive: true }); require('../atomic-write').writeFileAtomic(fs, file, JSON.stringify({ at: this.now(), scope: 'documents/HistoryRecord' })); }
      else fs.rmSync(file, { force: true });
    } catch (e) { console.warn('[annual-badges] import-allow', e.code || ''); throw fail(on ? '没能保存授权，请稍后重试' : '没能收回授权，请稍后重试'); }
    if (on) this.scanExports(); // 自动导出是另一件事，用户单独点，不跟着开或停
    this.emit();
  },
  // 用户主动启动后逐会话自动导出（界面驱动见 welink-export-driver.js）；环境变量 CLAUDE_HUB_WELINK_AUTO_EXPORT=0 可整个关掉。
  autoExportOn() { return process.platform === 'win32' && String(this.env.CLAUDE_HUB_WELINK_AUTO_EXPORT || '1') !== '0'; },
  groupOn() { return this.autoExportOn() && require('./welink-export-driver').GROUP; }, // 能不能按群号直接打开群
  // 登录续期时命令行可能仍显示旧号，打开聊天和写入都核对桌面端。
  relayOwnerOk(owner) {
    try { const desk = this.deskAccount?.(); return !desk || sameId(desk, owner); }
    catch { return false; }
  },
  exportStart(who, opts = {}) {
    if (!this.autoExportOn()) throw fail('自动导出还没开放');
    this.importNeed(who);
    if (this.driving || this.historyTask) throw fail('正在获取记录，等它结束后再开始批量导出');
    const { ExportRunner } = require('./welink-export-runner');
    this.exporter ||= new ExportRunner({ studio: this, idle: () => this.idleInfo(), drive: (conv, o) => this.driveOne(conv, o), now: this.now });
    return this.exporter.start(typeof opts === 'number' ? { limit: opts } : opts);
  },
  // 导出的 TXT 只在这里过一下手，导入完就删
  exportInbox(owner) { return path.join(this.service.archive.root(owner), 'export-inbox'); },
  // 上次没删掉的（被占用、中途退出）：打开 Hub 时收走
  sweepExports() { try { const root = path.join(this.service.dir, 'archive'); for (const n of fs.readdirSync(root)) require('./welink-export-driver').sweep(path.join(root, n, 'export-inbox')); } catch { /* 还没有档案 */ } },
  // 小条上写什么：单独看和整批导出互斥；有单独看时显单独看，否则显整批导出
  exportShown() {
    const owner = this.solo ? this.running?.owner : this.exporter?.job?.owner;
    if (!owner || owner !== this.ownerNow() || !this.relayOwnerOk(owner)) return null;
    return this.solo || this.exporter.state();
  },
  exportStop(scope = 'shown') {
    if (scope === 'batch') return void this.exporter?.stop('已停止，已导出的保留');
    if (scope === 'all') { if (this.solo) this.cancel(this.solo.id); return void this.exporter?.stop('已停止，已导出的保留'); }
    if (this.solo) return this.cancel(this.solo.id);
    this.exporter?.stop('已停止，已导出的保留');
  },
  exportPause() { this.exporter?.pause(); },
  exportResume() { this.exporter?.resume(); },
  // 撤销：删掉这个账号全部导入的记录和授权；原档案不动。
  importUndo(who) {
    const snap = this.importNeed(who);
    if (this.importing || this.historyTask) throw fail('正在导入，等这一批做完再撤销');
    this.exporter?.stop('已撤销'); this.sweepExports();
    if (this.letter?.job?.scope?.who === h16(snap.owner)) this.letter.cancel();
    if (this.letter) this.letter.linked = null;
    try { require('./annual-letter-welink').source(this).undo(snap.owner); }
    catch { throw fail('没能移除使用了导入记录的来信，请检查文件权限后再撤销。'); }
    // 正在做的那份读的是撤销前的记录：停掉，不给看也不落盘
    for (const j of this.jobs) if (j.state === 'running' && j.owner === snap.owner) { j.draft = null; j.stopped = fail('刚撤销了导入的记录，请重新生成'); j.abort.abort(); }
    // 数字里算进了这些记录的结果一起收走，重新统计只要几秒
    const s = this.load(snap.owner), used = x => !!x?.result?.scope?.imported;
    if (s.mbti?.usedImports || used(s.top) || s.people.some(used) || s.stories.some(p => p.usedImports) || s.greetings.some(p => p.usedImports) || s.merits?.usedImports || s.qa.some(p => p.usedImports)) {
      const before = { ...s };
      if (s.mbti?.usedImports) s.mbti = null;
      s.qa = s.qa.filter(p => !p.usedImports);
      if (s.merits?.usedImports) s.merits = null;
      if (used(s.top)) s.top = null;
      s.people = s.people.filter(p => !used(p));
      s.stories = s.stories.filter(p => !p.usedImports);
      s.greetings = s.greetings.filter(p => !p.usedImports);
      try { this.save(); }
      catch { Object.assign(s, before); throw fail('未能清除使用过导入记录的结果，请检查磁盘后重试。'); }
    }
    try {
      require('./annual-badges-mbti').forgetPast(this, snap.owner, s.year);
      this.service.archive.imports().clear(snap.owner);
    } catch (e) { console.warn('[annual-badges] import-undo', e.code || ''); throw fail('没能删干净，可能有文件被占用，请稍后再点一次'); }
    this.importRun = null; this.seen = null; this.todoCache = null; this.emit();
  },
});
module.exports = { BadgeStudio, UNAVAILABLE };
