'use strict';
// WeLink 客户端逐会话自动导出的调度（2026-12-23）：用户授权一次后，只在他离开电脑（锁屏，或键鼠闲置）时，
// 一次导出一个私聊（从 1 月 1 日起的 TXT），导出的文件交给 welink-export-import 补进档案。
// 界面操作由 drive(conv) 完成（welink-export-driver.js），这里只管：挑哪些会话、什么时候能动、被打断就停、进度和终态。
// 规则：用户一碰键鼠、解锁、换号、关助理立刻停在当前会话，等下次闲置再从这一位接着来；不自动确认意外弹窗（交给 drive 判断后报 stop）。
const DAY = 86400000;
const TOP = 30, FIRST_BATCH = 10;
const { same } = require('./welink-account');
const { safeAccount } = require('./identity');
const { sameAccount } = require('../self-distill/self-ids');
const XI = require('./welink-export-import');
const { WHOLE, CUT } = require('./welink-export-view');
const { STOPPING, STRUCTURE, failureText } = require('./welink-export-driver');
const IDLE_S = 210;         // 键鼠闲置 3 分半才开始动：停手几秒到一两分钟不算离开；比系统默认的前台锁定时长（200 秒）略长，免得白起一次驱动
const YIELD_MS = 60000, YIELD_MAX_MS = 1800000; // 让路后隔多久再试：1 分钟起、连着让路就翻倍，最长 30 分钟
const GAP_MS = 4000;        // 两个会话之间留口气
const SKIP = { unreadable: '文件可能还在写入或被占用，请稍后重试', 'not-export': '没读到聊天记录，请重新导出 TXT', 'unknown-conv': '认不出会话，请确认文件名和对方或群名一致', 'no-group': '这一版还不能自动导出群聊，可以自己导出 TXT 再选文件', maybe: '最后一条是对方发的，可能有未读，没去点开', sync: '没能核对有没有未读，没去点开', unseen: '会话列表里没看到，不确定有没有未读，没去点开', 'not-in-list': '不在 WeLink 最近会话里', unread: '有未读消息，没去点开', 'no-link': 'WeLink 没能打开和他的聊天', ignored: '已加进忽略名单', other: '同名的另一位', mismatch: '导出的内容对不上，没有写入', 'no-self': '里面没有你的发言', whole: WHOLE, cut: CUT };
const FINAL = new Set(['ignored', 'other', 'mismatch', 'no-self', 'whole', 'cut']); // 再导一次也一样，不列进「只补没导的」
const UNSURE = new Set(['maybe', 'unread', 'unseen', 'sync']); // 有未读、或看不出有没有：本人点头才导，导了未读会变成已读
const OFFLINE = 'WeLink 暂时没连上，连上后继续';
// 这个姓名在通讯录和聊过的人里只有他一位：标题上没显示工号时，可以按全名认
const onlyOne = (idx, id, name) => { const low = x => String(x || '').toLowerCase(); return !!name && [...Object.entries(idx.names || {}), ...Object.entries(idx.convs || {}).map(([k, m]) => [k, m?.group === false ? m.name : ''])].every(([k, n]) => n !== name || low(k) === low(id)); };
const MAX_TRIES = 2;        // 同一会话失败两次就跳过，记进「没导出成功」
const LOCAL = new Set(['no-scrollbar', 'no-link', 'moved', 'not-in-list', 'cut', 'unread', 'window-changed']);
Object.assign(SKIP, { 'no-scrollbar': '没能在会话列表里找到这位', moved: '会话位置发生变化', 'window-changed': '窗口大小或缩放已变化' });
const flatName = s => String(s || '').normalize('NFKC').replace(/[\s·.,，。()（）]/g, '').toLowerCase();
const lower = s => String(s || '').toLowerCase();

// 与年度统计一致：只有唯一同名、同号的私聊才接收旧导入中的纯数字键。
// 只有两边都有记录才需要读正文去重。按账号归一发言人，保留同秒重复发言。
function candidates(idx, im, start, ctx, archive, owner) {
  const byId = new Map(), byDigits = new Map(), names = new Map();
  const reached = new Set(Object.values(im.files || {}).filter(f => f?.to >= start &&
    (f.from < start + 2 * DAY || (f.since > 0 && f.since < start + DAY))).map(f => f.conv));
  const remember = (name, id) => {
    if (!name) return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(lower(id));
  };
  for (const [id, name] of Object.entries(idx.names || {})) remember(name, id);
  const add = (id, m, imported) => {
    if (m?.group !== false || !safeAccount(id)) return;
    const labels = [!imported && idx.names?.[id], m.name, ...(m.names || [])].filter(Boolean);
    let c = byId.get(lower(id));
    if (imported && !c && /^\d{5,12}$/.test(id)) {
      const want = new Set(labels.map(flatName).filter(Boolean));
      const hits = (byDigits.get(id) || []).filter(x => same(x.id, id) && x.labels.some(n => want.has(flatName(n))));
      if (hits.length === 1) c = hits[0];
    }
    if (!c) {
      c = { id, labels: [], count: 0, keys: [], whole: false };
      byId.set(lower(id), c);
      const digits = /\d+$/.exec(id)?.[0];
      if (!imported && digits) {
        if (!byDigits.has(digits)) byDigits.set(digits, []);
        byDigits.get(digits).push(c);
      }
    }
    c.labels.push(...labels);
    for (const name of labels) remember(name, c.id);
    if (imported) c.keys.push(id);
    else c.count = Math.max(c.count, Number(m.count) || 0);
    c.whole ||= imported ? reached.has(XI.h16(id)) : !!m.oldestAt && m.oldestAt < start + 2 * DAY;
  };
  for (const [id, m] of Object.entries(idx.convs)) add(id, m, false);
  for (const [id, m] of Object.entries(im.convs || {})) add(id, m, true);
  return [...byId.values()].flatMap(({ id, labels, keys, count, whole }) => {
    const name = labels.find(n => lower(n) !== lower(id)) || id;
    const extras = keys.map(k => im.convs[k]);
    const alts = [...new Set(extras.flatMap(m => m.alts || []))].filter(a => safeAccount(a) && !byId.has(lower(a)));
    if ([id, ...keys, ...alts].some(k => ctx.isMine(k) ||
        [name, ...labels].some(n => ctx.excluded(k, { name: n, group: false })))) return [];
    const imported = Math.max(0, ...extras.map(m => Number(m.rows ?? m.count) || 0));
    if (imported && (count || keys.length > 1)) {
      const canonical = r => !r.m && r.a && !ctx.isMine(r.a) && [id, ...alts].some(a => sameAccount(r.a, a)) ? { ...r, a: id } : r;
      const original = archive.read(owner, id).map(canonical);
      const more = keys.flatMap(k => archive.imports().read(owner, k)).map(canonical);
      count += new Set(XI.dedupe(original, more).map(r => r.id)).size;
    }
    count = Math.max(count, imported);
    return count ? [{ id, name, count, group: false, uniqueName: name !== id && names.get(name)?.size === 1, ...(whole ? { whole } : {}) }] : [];
  }).sort((a, b) => b.count - a.count);
}

class ExportRunner {
  constructor({ studio, drive, idle, now = Date.now, tickMs = 15000, gapMs = GAP_MS, yieldMs = YIELD_MS }) {
    Object.assign(this, { studio, drive, idle, now, tickMs, gapMs, yieldMs });
    this.job = null; this.timer = null; this.running = null; this.open = new Map();
  }
  // 要导出的：私聊、不在忽略名单、档案最早一条晚于 1 月 2 日、还没用导出补到年初的；聊得多的先来。
  // every：连已经有全年的也列出来（whole 标着），用来数「最常聊的前 30 位里还差几位」
  targets(owner, every = false) {
    const { archive } = this.studio.service, idx = archive.loadIndex(owner);
    let im = { convs: {} }; try { im = archive.imports().loadIndex(owner); } catch { /* 还没导入过 */ }
    const { start } = require('./annual-badges-season').yearRange(this.now());
    const ctx = this.studio.importCtx(require('./annual-badges-scope').snapshot(this.studio.service, owner));
    return candidates(idx, im, start, ctx, archive, owner).filter(c => every || !c.whole);
  }
  // 没导成的人记到导成为止，不只记这一趟：接着「再导 20 位」「只补没导的」时，先前等本人点头的不能悄悄没了。本人去掉的不再提
  miss(j, conv, reason) { if (!j.byList && conv.id) this.open.set(String(conv.id).toLowerCase(), { id: conv.id, name: conv.name, reason }); return { id: conv.id, name: conv.name, reason }; }
  state() {
    const j = this.job; if (!j || j.closed) return null;
    const text = r => SKIP[r] || '没导出成功';
    const retry = new Set(j.failed.filter(f => !FINAL.has(f.reason)).map(f => f.id));
    const remaining = j.handedOver ? [] : j.list.filter((c, i) => c.id && (i >= j.done + j.failed.length || retry.has(c.id)))
      .map(c => ({ id: (c.fresh && c.rawId) || c.id, name: c.name, group: false }));
    return { mode: 'auto', needRelay: false, remaining, mixed: j.mixed || 0, visible: !!j.visible, at: j.at || null, closing: j.state === 'paused' && !!this.running, off: j.off || [], open: [...this.open.values()].map(f => ({ id: f.id, name: f.name, again: !FINAL.has(f.reason) && !UNSURE.has(f.reason), unsure: UNSURE.has(f.reason) })), step: j.step || '', added: j.added || 0, missed: j.failed.slice(0, 60).map(f => ({ id: f.id || '', name: f.name, why: text(f.reason), again: !FINAL.has(f.reason) && !UNSURE.has(f.reason), unsure: UNSURE.has(f.reason) })), state: j.state, why: j.why || '', done: j.done, total: j.total, failed: j.failed.length, failedWhy: Object.entries(j.failed.reduce((o, f) => { const k = SKIP[f.reason] || '没导出成功'; o[k] = (o[k] || 0) + 1; return o; }, {})).map(([why, n]) => ({ why, n })), current: j.current?.name || '', startedAt: j.startedAt, endedAt: j.endedAt || 0 };
  }
  clearHandover() {
    if (!this.job) return;
    this.job.needRelay = false;
    this.job.handedOver = true;
    this.job.closed = true;
  }
  // limit：只做最常聊的几位（0＝全部）；skip：名单里点掉的账号；add：自己加的人 [{ account, name }]。
  // visible：本人在电脑前看着它做：不用等离开，一有情况就暂停，点继续才接着做
  // force：这几位可能有未读，本人已经点头，不再看未读直接导
  // only：页面上列出来的就是这几位；后台重排过名单，也只导本人看到的
  // pass：这一趟先不碰的（前面没导成的），和本人去掉的 skip 分开
  start({ limit = 0, only = null, skip = [], pass = [], add = [], visible = false, force = false, byList = false } = {}) {
    if (this.job?.state === 'stopping') return this.state();
    const snap = this.studio.need();
    if (this.job && ['waiting', 'running', 'paused'].includes(this.job.state)) {
      if (this.job.owner === snap.owner) return this.state();
      this.stop('WeLink 换了账号'); // 旧账号的任务不能接着用
      if (this.running || this.retiring) return this.state();
    }
    this.trips = 0;
    if (this.openOf !== snap.owner) { this.open.clear(); this.openOf = snap.owner; }
    for (const x of skip) this.open.delete(String(x || '').toLowerCase());
    const selected = limit < 0 || only || skip.length || pass.length || add.length || force;
    if (byList && selected) throw Object.assign(new Error('名单已变，请重新选人'), { user: true });
    const local = byList ? [] : this.targets(snap.owner, true);
    if (byList || (!local.length && !selected)) {
      if (byList) limit = Math.min(limit || TOP, TOP);
      this.job = { owner: snap.owner, state: 'waiting', why: '', byList: true, need: true, limit, visible, raise: visible, list: [], done: 0, total: 0, failed: [], tries: {}, startedAt: this.now(), abort: null };
      this.studio.emit(); this.schedule(0); return this.state();
    }
    const all = local.filter(c => !c.whole), low = lower, off = new Set([...skip, ...pass].map(low)), whole = [];
    const list = (only ? only.map(id => all.find(c => low(c.id) === low(id))).filter(Boolean) : all.slice(0, limit > 0 ? limit : limit < 0 ? 0 : undefined)).filter(c => !off.has(low(c.id)));
    for (const a of add) { // 自己加的：名单里有就用名单里的；档案里有却不在名单里，是已经有全年了；都没有的按新加的人导
      if (!a?.account || list.some(c => low(c.id) === low(a.account))) continue;
      const hit = all.find(c => low(c.id) === low(a.account)), idx = this.studio.service.archive.loadIndex(snap.owner), id = Object.keys(idx.convs).find(k => low(k) === low(a.account) && idx.convs[k]?.group === false);
      if (hit) list.push(hit);
      else if (id && !this.allowed({ owner: snap.owner }, { id, name: a.name || '' })) whole.push({ id, name: a.name || id, reason: 'ignored' });
      else if (local.some(c => c.whole && low(c.id) === low(a.account)) || (id && this.reached(snap.owner, id))) whole.push({ id: id || a.account, name: a.name || a.account, reason: 'whole' });
      else if (id) list.push({ id, name: a.name || id, group: false, uniqueName: onlyOne(idx, id, a.name) }); // 档案里只有账号没有姓名的，用通讯录查到的名字
      else list.push({ id: a.account, name: a.name || a.account, group: false, uniqueName: onlyOne(idx, a.account, a.name), fresh: true, digits: XI.digits(a.account) });
    }
    for (const w of whole) this.open.delete(low(w.id)); // 已经有全年、已忽略的不再列
    // 离开时做的：最后一条是本人发的先做，不用翻列表；同一档里聊得多的先。看着做的就按聊得多少排
    const own = new Map((visible ? [] : list).map(c => { try { return [c.id, this.last({ owner: snap.owner }, c).mine]; } catch { return [c.id, false]; } }));
    if (!visible) list.sort((a, b) => own.get(b.id) - own.get(a.id));
    this.job = { owner: snap.owner, state: list.length ? 'waiting' : 'done', why: list.length ? '' : '没有需要从 WeLink 导出的私聊', visible, raise: visible, off: skip.map(String), force: force && visible, list: [...whole, ...list], done: 0, total: list.length + whole.length, failed: whole, tries: {}, startedAt: this.now(), endedAt: list.length ? 0 : this.now(), abort: null };
    this.studio.emit();
    this.schedule(0);
    return this.state();
  }
  // 用户点「停止」：当前这一位做完界面操作立即停，已导出的保留。
  releaseWorker() {
    const wait = this.worker?.close(); this.worker = null;
    if (wait) this.retiring = wait.finally(() => { this.retiring = null; });
  }
  stop(why = '已停止') {
    const j = this.job; if (!j) return;
    j.abort?.abort(); this.releaseWorker(); clearTimeout(this.timer); this.timer = null;
    if (['waiting', 'running', 'paused', 'stopping'].includes(j.state)) {
      if (this.running || this.retiring) {
        Object.assign(j, { state: 'stopping', why: STOPPING, stopWhy: why, step: '' });
        // 两位之间停止时，上一位已有结果，但闲置的工作进程还在退出。
        if (!this.running) this.retiring.then(() => {
          if (this.job === j && j.state === 'stopping') { this.stopped(j); this.studio.emit(); this.over(); }
        });
      } else Object.assign(j, { state: 'stopped', why, endedAt: this.now() });
    }
    this.studio.emit(); this.over();
  }
  stopped(j) {
    if (j.afterStop === 'paused' && !j.stopWhy) Object.assign(j, { state: 'paused', why: '已暂停' });
    else Object.assign(j, { state: 'stopped', why: j.stopWhy || '已停止', endedAt: this.now() });
    delete j.afterStop; delete j.stopWhy;
  }
  // 这一趟结束、补进过新记录：已经出过的报告跟着重新统计一次
  over() { const j = this.job; if (j?.endedAt && j.added && !j.told) { j.told = true; this.studio.freshen?.(j.owner); } }
  // 看着做的才有暂停：这一位停下，点继续从这一位重来
  pause(why = '已暂停') {
    const j = this.job; if (!j?.visible || !['waiting', 'running'].includes(j.state)) return;
    Object.assign(j, { state: 'paused', why, step: '', selfFront: false, prevInput: 0, warmScale: 0, turn: (j.turn || 0) + 1 }); j.abort?.abort(); this.releaseWorker(); clearTimeout(this.timer); this.timer = null; this.studio.emit();
  }
  resume() {
    const j = this.job; if (j?.state !== 'paused') return;
    Object.assign(j, { state: 'waiting', why: '', raise: true, selfFront: false, prevInput: 0, warmScale: 0, retryAt: 0, stops: 0, yields: 0 }); this.studio.emit(); this.schedule(0);
  }
  close() { this.stop('Hub 已关闭'); }
  schedule(ms = this.tickMs) { clearTimeout(this.timer); this.timer = setTimeout(() => { this.timer = null; this.tick().then(() => { this.trips = 0; }, () => this.tripped()); }, ms); this.timer.unref?.(); }
  // 读档案、读设置偶尔会失败（文件正被占用）：隔一会儿再试，连着五次才停下说明，不能停在「等待」没有下文
  tripped() {
    const j = this.job; if (!j || !['waiting', 'running'].includes(j.state)) return;
    this.trips = (this.trips || 0) + 1;
    if (this.trips >= 5) return this.stop('本机聊天记录一直读不出来，请稍后重试');
    j.state = 'waiting'; j.current = null; this.schedule();
  }
  locked() { try { return this.idle()?.locked === true; } catch { return false; } }
  // 能不能动：键鼠闲置够久、没锁屏、账号没变、助理开着。返回不能动的原因（人话），能动返回 ''。
  blocked() {
    const j = this.job, svc = this.studio.service;
    if (this.studio.closed || svc.closed || svc.paused) return '助理已关闭';
    if (this.studio.gone?.() || this.studio.relayOwnerOk?.(j.owner) === false) return 'WeLink 换了账号';
    const owner = svc.archive.owner(); // 和写入时同一口径，免得导出来又写不进去
    if (!owner) return OFFLINE; // 登录续期、短暂掉线：等着，不停
    if (owner !== j.owner) return 'WeLink 换了账号';
    if (this.studio.driving) return '正在单独分析一位，等它做完';
    let st; try { st = this.idle(); } catch { st = null; }
    if (j.visible) return ''; // 本人点的开始，不用等离开；中途锁屏走开也接着做
    if (st?.locked === true) return ''; // 锁着屏说明人不在：驱动全程后台，锁屏也能操作
    if (!st || st.locked !== false || !(st.seconds >= IDLE_S)) return '等你离开电脑一会儿再继续';
    return '';
  }
  // 本机记录或导入的文件已经覆盖到年初
  reached(owner, id) {
    const { archive } = this.studio.service, { start } = require('./annual-badges-season').yearRange(this.now()), at = archive.loadIndex(owner).convs[id]?.oldestAt;
    if (at && at < start + 2 * DAY) return true;
    try { const im = archive.imports().loadIndex(owner); return Object.keys(im.convs || {}).some(k => k.toLowerCase() === id.toLowerCase() && XI.reached(im, k, start)); } catch { return false; }
  }
  allowed(j, conv) {
    const snap = require('./annual-badges-scope').snapshot(this.studio.service, j.owner); if (!snap) return null;
    const ctx = this.studio.importCtx(snap), idx = this.studio.service.archive.loadIndex(j.owner);
    if (j.byList && this.ignoredDigits().has(conv.digits)) return false;
    return ![conv.name, idx.convs[conv.id]?.name, idx.names?.[conv.id]].some(n => ctx.excluded(conv.id, { name: n || '', group: false }));
  }
  // 打开聊天会把未读点成已读。最后一条是本人发的，就不会有未读，可以按工号直达；最后一条是对方发的，要先翻一遍列表，亲眼看到这一位、而且没有红点才打开。
  // 返回 'mine' | 'other'，at 是最后一条的时间；rows 读的是刚补过新消息的本机档案。
  last(j, conv) {
    const { archive } = this.studio.service, rows = archive.read(j.owner, archive.keyOf(archive.loadIndex(j.owner), conv.id)), r = rows[rows.length - 1];
    const ctx = this.studio.importCtx(require('./annual-badges-scope').snapshot(this.studio.service, j.owner));
    return { mine: !!r && ctx.isMine(r.a), at: r?.at || 0 };
  }
  // 现在能不能打开这一位：'go' 可以；'scan' 要先看一遍列表；'unread' 有（或可能有）未读；'unseen' 列表里没看到这一位；'sync' 没补到最新一条
  async peek(j, conv, signal) {
    if (j.force || j.visible) return 'go'; // 看着做的：开始前写明了打开后未读会变已读，名单上的都直接导（产品负责人 2026-12-25 定）
    const { archive } = this.studio.service;
    // 最新的消息没补上（报错、返回认不出、还没接上），本机的「最后一条」就是旧的，不能拿来判断
    try { if (!(await archive.syncOne({ id: conv.id, name: conv.name }, { signal, expect: j.owner }))?.fresh) return 'sync'; } catch { return 'sync'; }
    const l = this.last(j, conv);
    if (j.scan?.red.has(conv.id) && l.at <= j.scan.at) return 'unread'; // 看到过红点，之后又没有新的往来：以看到的为准
    if (l.mine) return 'go';
    if (!j.scan) return 'scan';
    return l.at > j.scan.at ? 'unread' : j.scan.seen.has(conv.id) ? 'go' : 'unseen';
  }
  // 列表上最近联系的排在前面，读够这一批就不用翻到底：多读一些，留给会被剔掉的（本人、群、忽略的、已补过的）
  spare(limit) { return Math.min(limit + 15, 60); }
  ignoredDigits() { return new Set((this.studio.service.settings().ignoreConversations || []).map(c => XI.digits(c?.id)).filter(Boolean)); }
  // 从会话列表读出来的人 → 要导的名单：去掉本人、忽略的、已补到年初的；档案里有的用档案里的账号。有红点的放最后（点开前还会再看一次）
  fromList(owner, people, limit = 0) {
    const { archive } = this.studio.service, idx = archive.loadIndex(owner), ctx = this.studio.importCtx(require('./annual-badges-scope').snapshot(this.studio.service, owner));
    let im = { convs: {} }; try { im = archive.imports().loadIndex(owner); } catch { /* 还没导入过 */ }
    const { start } = require('./annual-badges-season').yearRange(this.now()), key = n => String(n || '').replace(/[\s·.,，。]/g, '');
    const known = id => Object.entries(idx.convs).filter(([k, m]) => m?.group === false && XI.digits(k) === id), ignored = this.ignoredDigits(), groups = Object.values(idx.convs).filter(m => m?.group).map(m => key(m.name).replace(/\d+$/, d => d.replace(/^0+/, '')));
    return people.flatMap(p => {
      const hit = known(p.digits), same = hit.length === 1 && key(idx.names?.[hit[0][0]] || hit[0][1].name) === key(p.name) ? hit[0][0] : '', id = same || p.digits, name = same ? idx.names?.[same] || idx.convs[same].name : p.name;
      // 群名也可能以一串数字结尾（评审202601）：档案里的群、像年月日的，都不当成人
      if (!hit.length && (groups.includes(key(p.name) + p.digits) || /^20\d\d(0[1-9]|1[0-2])(\d\d)?$/.test(p.digits))) return [];
      if (p.digits === XI.digits(owner) || ignored.has(p.digits) || ctx.excluded(id, { name, group: false }) || ctx.excluded(id, { name: p.name, group: false })) return [];
      if (same && idx.convs[same].oldestAt && idx.convs[same].oldestAt < start + 2 * DAY) return [];
      if (Object.keys(im.convs || {}).some(k => XI.fits(p.digits, k) && XI.reached(im, k, start))) return [];
      const rawId = !p.cut && typeof p.rawId === 'string' && /^(?:\d{8}|wx\d{7})$/i.test(p.rawId) &&
        XI.digits(p.rawId) === p.digits ? p.rawId : '';
      return [{ id, name, group: false, digits: p.digits, rawId, at: p.at, red: p.red, fresh: !same }];
    }).sort((a, b) => a.at - b.at).slice(0, limit > 0 ? limit : undefined).sort((a, b) => a.red - b.red); // 不知道谁聊得多，按列表从上往下＝最近联系过的先
  }
  // 工号看不全的人没法按账号比忽略名单，按露出来的名字比：对得上忽略的人就不提
  cutOf(owner, names = []) {
    const flat = n => String(n || '').replace(/[\s·.,，。]/g, '').toLowerCase(), idx = this.studio.service.archive.loadIndex(owner), ctx = this.studio.importCtx(require('./annual-badges-scope').snapshot(this.studio.service, owner));
    const off = (this.studio.service.settings().ignoreConversations || []).flatMap(c => [c?.name, idx.names?.[c?.id], idx.convs[c?.id]?.name]).map(flat).filter(Boolean);
    return names.filter(n => !ctx.excluded('', { name: n, group: false }) && !off.some(o => o.startsWith(flat(n))));
  }
  finished(j) {
    if (j.need) return false;
    if (j.done + j.failed.length < j.list.length) return false;
    this.releaseWorker();
    Object.assign(j, { state: 'done', why: j.total ? '' : '列表里的人都已经有全年记录了', current: null, endedAt: this.now() }); this.studio.emit(); this.over(); return true;
  }
  // 看着做时每步仍查本机桌面端账号。仅在在线确认过期时轻查一次，失败也不逐人重试。
  async verify() {
    const j = this.job, { auth } = this.studio.service;
    if (j.visible) {
      if (this.studio.relayOwnerOk?.(j.owner) === false || this.studio.cliDown() || this.studio.gone?.() || this.studio.service.archive.owner() !== j.owner) return;
      const last = Math.max(auth?.status?.()?.lastOkAt || 0, j.checkedAt || 0);
      if (last && this.now() - last <= 5 * 60000) return;
      j.checkedAt = this.now();
    }
    try { await auth?.check?.({ force: !j.visible, refresh: false }); } catch { /* 随后复核本机账号 */ }
  }
  // 同一时刻只许一趟往下走：核对占用、核对账号也要等，这期间点了暂停又继续，不能再起第二趟
  async tick() {
    if (this.busy) { if (['waiting', 'running'].includes(this.job?.state)) this.schedule(this.job.visible ? 500 : this.tickMs); return; }
    this.busy = true; try { await this.turn(); } catch (e) { this.releaseWorker(); throw e; } finally { this.busy = false; }
  }
  async turn() {
    const j = this.job;
    if (!j || !['waiting', 'running'].includes(j.state)) return;
    if (this.running) { this.schedule(j.visible ? 500 : this.tickMs); return; } // 上一位还没收尾（比如停止后立刻重开）：稍后再看，不丢调度
    if (this.finished(j)) return; // 都做完了就收尾，不用等人离开
    const why = this.blocked();
    if (why) {
      this.releaseWorker();
      j.yields = /离开电脑/.test(why) ? 0 : j.yields; // 人回来过：下次离开重新从 1 分钟等起
      if (/换了账号|助理已关闭/.test(why)) return this.stop(why);
      if (j.why !== why) { j.state = 'waiting'; j.why = why; this.studio.emit(); }
      return this.schedule();
    }
    // 让路后的等待：每次照常核对换号、关助理（上面），只是没到点不起驱动
    if (j.visible && !this.locked()) j.retryAt = 0; // 人回来了，不用再等
    if (this.now() < (j.retryAt || 0)) return this.schedule(Math.min(this.tickMs, j.retryAt - this.now()));
    // 不替用户按会议软件或麦克风状态自动停下：需要暂停由用户自己在右下角小条决定
    await this.verify();
    if (j !== this.job || !['waiting', 'running'].includes(j.state)) return;
    if (this.blocked()) return this.schedule(0); // 查的这一会儿里用户回来了、锁屏了或换了号：下一轮按原因处理
    // 开始后才加进忽略名单的、改了归档设置的：跳过这一位，不去点
    let conv = j.need ? { id: '', name: '' } : j.list[j.done + j.failed.length];
    while (conv) {
      const allowed = this.allowed(j, conv);
      if (allowed === null) return this.stop('归档设置刚改过，请重新开始');
      if (j.need || allowed) break;
      j.failed.push(this.miss(j, conv, 'ignored'));
      conv = j.list[j.done + j.failed.length];
    }
    if (!conv) { this.finished(j); return; }
    Object.assign(j, { state: 'running', why: '', current: conv, abort: new AbortController(), step: '' }); this.studio.emit();
    const turn = j.turn || 0; // 点过暂停就换一轮：旧一轮的结果只做清理
    const dark = !!j.visible && this.locked(); // 锁着屏没人看：按离开时的方式做，一解锁这一位就停下，再按看着做重来
    const live = { signal: j.abort.signal, owner: j.owner, ...(j.visible ? { attended: !dark, visible: !dark, raise: !dark && !!j.raise, ...(!dark && !j.raise && j.selfFront && j.prevInput > 0 ? { selfFront: true, prevInput: j.prevInput } : {}), ...(!dark && !j.raise && j.warmScale >= 0.9 && j.warmScale <= 4 ? { warmScale: j.warmScale } : {}), onStep: s => { if (j === this.job && (j.turn || 0) === turn && j.step !== s) { j.step = s; this.studio.emit(); } }, onAt: r => { if (j === this.job && (!j.at || j.at.x !== r.x || j.at.y !== r.y || j.at.width !== r.width || j.at.height !== r.height)) { j.at = r; this.studio.emit(); } } } : {}) }; j.raise = dark; j.selfFront = false; j.prevInput = 0; j.warmScale = 0; // 锁屏时 WeLink 会被压到最底下：解锁后第一位先把它露出来
    // 操作窗口期间每秒核对：换号、关助理立刻中断当前这一位（有人回来由驱动每一步前自查）
    live.diagnostics = j.diagnostics ||= {};
    if (live.warmScale && j.warmKey) live.warmKey = j.warmKey;
    j.warmKey = '';
    live.onStopping = () => {
      if (j !== this.job || j.state === 'stopping') return;
      // 暂停后点继续也必须等旧进程退出；超时后不再自动接着开聊天。
      j.afterStop = j.turn !== undefined && j.turn !== turn ? 'paused' : 'stopped';
      j.state = 'stopping'; j.why = STOPPING; j.step = ''; this.studio.emit();
    };
    const halt = why2 => { if (!j.halt) { j.halt = why2; j.abort.abort(); } };
    const watch = setInterval(() => {
      const svc = this.studio.service;
      if (svc.closed || svc.paused) halt('助理已关闭'); else { const o = this.studio.ownerNow(); if (this.studio.gone?.() || this.studio.relayOwnerOk?.(j.owner) === false || (o && o !== j.owner)) halt('WeLink 换了账号'); }
    }, 1000);
    watch.unref?.();
    let keepWorker = false;
    let wait = j.visible ? Math.min(this.gapMs, 60) : this.gapMs;
    this.running = (async () => {
      let r;
      try {
        const since = require('./annual-badges-season').yearRange(this.now()).start;
        const p = j.byList ? 'go' : await this.peek(j, conv, j.abort.signal);
        if (j.abort.signal.aborted || j !== this.job || j.state !== 'running' || (j.turn || 0) !== turn) return;
        if (j.need) {
          j.current = { name: '' }; j.why = '正在从 WeLink 会话列表里读名单，最多约 5 分钟'; this.studio.emit();
          r = await this.drive({ name: '' }, { list: true, max: j.limit > 0 ? this.spare(j.limit) : 0, ...live, since }); if ((j.turn || 0) === turn) j.why = '';
          if (j.abort.signal.aborted || j !== this.job || j.state !== 'running' || (j.turn || 0) !== turn) return;
          if (r.ok && !r.people?.length && !r.cut?.length) r = { ok: false, reason: 'no-list' };
          if (r.ok) { const cut = this.cutOf(j.owner, r.cut).map(name => ({ id: '', name, reason: 'cut' })); j.failed = cut; j.list = [...cut, ...this.fromList(j.owner, r.people, j.limit)]; j.total = j.list.length; j.need = false; r = { again: true }; }
        } else if (p === 'scan') {
          j.current = { name: '' }; j.why = '正在看哪些同事有未读，最多约 5 分钟'; this.studio.emit();
          const at = this.now(), who = j.list.slice(j.done + j.failed.length), s = await this.drive({ name: '' }, { who, ...live, since: require('./annual-badges-season').yearRange(this.now()).start });
          if ((j.turn || 0) === turn) j.why = '';
          // 没翻到底也能用：只认亲眼看到的，没看到的不打开
          if (s.ok) { const ids = a => new Set((a || []).map(i => who[i]?.id)); j.scan = { at, red: ids(s.red), seen: ids(s.seen) }; r = { again: true }; } else r = s;
        } else if (p !== 'go') r = { ok: false, reason: p };
        else {
          // 同一趟只连续复用成功导入的私聊。读名单、查未读和单人导出仍走独立驱动。
          if (j.list.length > 1) live.worker = this.worker ||= require('./welink-export-driver').createWorker();
          const direct = j.visible && conv.rawId;
          const request = j.byList ? { ...conv, archiveId: conv.id, id: direct || conv.digits, link: !!direct } : { ...conv, link: true };
          r = await this.drive(request, { ...live, since });
        }
      }
      catch (e) { r = { ok: false, reason: 'error', detail: String(e?.code || e?.name || '') }; }
      finally { clearInterval(watch); }
      try {
      if (j !== this.job || j.state === 'stopped') return;
      if (j.state === 'stopping') {
        if (!j.stopWhy && j.afterStop !== 'paused') j.stopWhy = j.halt || failureText(r);
        return;
      }
      if ((j.turn || 0) !== turn || j.state !== 'running') return; // 点过暂停（或已进入下一轮）：旧一轮只做清理，不写入也不改状态
      if (j.halt) { const h = j.halt; j.halt = null; if (/换了账号|助理已关闭/.test(h)) Object.assign(j, { state: 'stopped', why: h + '，已停下', endedAt: this.now() }); else { j.state = 'waiting'; j.why = h + '，先停下'; } return; }
      // WeLink 每导一位会弹一个文件夹窗口，驱动负责关；连着两位都没关成就停，别在用户桌面上堆一片
      if (r.folder === 'mixed') j.mixed = (j.mixed || 0) + 1;
      if (r.folder) j.folders = ['left', 'error'].includes(r.folder) ? (j.folders || 0) + 1 : 0;
      const localFailure = !j.need && LOCAL.has(r.reason) && (r.reason !== 'no-scrollbar' || r.step === 'find');
      if (r.noReplay || r.ambiguous || (r.reason === 'no-scrollbar' && !localFailure) ||
          ['spawn', 'no-result', 'worker', 'timeout', 'no-ocr', 'en-ui', 'post-failed'].includes(r.reason)) {
        Object.assign(j, { state: 'stopped', why: failureText(r) || '无法确认导出结果，已停下，请手动检查', endedAt: this.now() });
        return;
      }
      if (r.reason === 'typing' && j.visible && !dark) {
        j.why = '等你停笔再打开聊天…'; j.step = ''; wait = 2000; return;
      }
      if (r.stop && (r.covered || r.env?.covered)) r.why = failureText({ ...r, env: { ...r.env, covered: 1 } });
      else if (!j.need && !r.user && STRUCTURE.has(r.reason)) {
        j.failed.push(this.miss(j, conv, r.reason));
        j.wrong = j.bad = 0;
        if (lower(conv.id) !== j.structId) j.structFails = (j.structFails || 0) + 1;
        j.structId = lower(conv.id);
        if (j.structFails >= 2) Object.assign(j, { state: 'stopped', endedAt: this.now(),
          why: '这台电脑的 WeLink 界面暂未自动识别，已停下，可先看已补好的报告或手动导出 TXT 导入' });
        return;
      } else if (localFailure && !r.user && !(r.reason === 'unread' && !j.visible && !r.stop)) {
        j.structFails = j.wrong = j.bad = j.stops = 0; j.structId = '';
        j.failed.push(this.miss(j, conv, r.reason));
        return;
      }
      if (r.reason === 'not-ready') { Object.assign(j, { state: 'stopped', why: '这台电脑上的 WeLink 还不支持自动导出，请先用「自己导出再选文件」', endedAt: this.now() }); return; }
      if (r.again) return; // 刚看完未读，这一位接着做
      if (!r.stop) { j.structFails = 0; j.structId = ''; }
      if (r.ok && r.file) {
        // 驱动返回后再核一次账号，导入时也只认开始时的账号
        await this.verify();
        if (j !== this.job || j.state !== 'running' || (j.turn || 0) !== turn) return; // 核对期间点了暂停/停止/撤销：旧轮次不写入、不覆盖暂停状态
        const now = this.studio.service.archive.owner();
        if (this.studio.service.closed || this.studio.service.paused || this.studio.closed) return this.stop('助理已关闭');
        if (this.studio.gone?.() || this.studio.relayOwnerOk?.(j.owner) === false || (now && now !== j.owner)) return this.stop('WeLink 换了账号，已停下，没有写入');
        if (!now) { j.state = 'waiting'; j.why = OFFLINE; return; } // 没连上不写，连上后这一位重来
        if (j.visible && (j.turn || 0) === turn && j.step !== 'done') { j.step = 'done'; this.studio.emit(); }
        // 新人没有历史档案作证。走列表或直达都必须核对标题，绝不退回无目标认领。
        const confirmed = (r.by === 'id' || r.by === 'link') && r.verified === true;
        const listed = j.byList && conv.fresh && confirmed &&
          /^(?:wx)?[1-9]\d{4,7}$/.test(conv.digits) && conv.id === conv.digits;
        const target = listed ? { id: conv.id, name: conv.name, group: false, fromList: true } : { ...conv, alts: r.alts || [] };
        const out = j.byList && (!confirmed || (conv.fresh && !listed)) ? { ok: false, codes: ['mismatch'] } :
          await this.studio.importFiles([r.file], { target, digits: conv.digits || '', expect: j.owner, since: r.since || 0,
          own: true, verified: listed || (r.by === 'link' && r.verified === true), signal: j.abort.signal }).catch(() => null);
        const sameTurn = j === this.job && j.state === 'running' && (j.turn || 0) === turn;
        if (out?.ok && !out.failed?.length && !out.stopped) {
          this.open.delete(String(conv.id).toLowerCase()); j.done += 1; j.added = (j.added || 0) + (out.added || 0);
          if (!sameTurn) return; // 导入途中点了暂停或停止：保留已完成记账，但不回写热启动缩放或改状态
          keepWorker = !j.folders && j.done + j.failed.length < j.list.length;
          j.wrong = 0; j.bad = 0; j.stops = 0; j.yields = 0;
          if (r.selfFront && r.endInput > 0) { j.selfFront = true; j.prevInput = r.endInput; }
          if (j.visible && !dark && r.scale >= 0.9 && r.scale <= 4) { j.warmScale = r.scale; j.warmKey = r.warmKey || ''; }
          return;
        }
        if (!sameTurn) return;
        if (out?.stopped) { Object.assign(j, { state: 'stopped', why: out.stopped + '，已停下', endedAt: this.now() }); return; }
        const code = out?.codes?.[0] || '';
        // 对不上的一律没有写入。只按全名认的可能是同名同事，跳过；工号对上了内容却对不上，连着两位就说明界面不可信，整个停下
        j.wrong = code === 'mismatch' && r.by !== 'name' ? (j.wrong || 0) + 1 : 0;
        j.failed.push(this.miss(j, conv, code === 'mismatch' && r.by === 'name' ? 'other' : code || 'import'));
        if (j.wrong >= 2) Object.assign(j, { state: 'stopped', why: '导出的文件和要导出的会话对不上，已停下，没有写入', endedAt: this.now() });
        return;
      }
      // 用户回来了：停在这一位，下次闲置再来，不算失败。窗口被挡、弹出没见过的框这类自己消不掉的，连着三次就整个停下说明原因
      if (r.stop) {
        // 看着做的：说清为什么停，等本人点继续，不自己接着来
        if (j.visible && (dark ? r.user : this.locked())) { j.state = 'waiting'; j.why = ''; if (dark && this.locked()) j.retryAt = this.now() + this.yieldMs; return; } // 刚锁屏或刚解锁：换个方式，这一位重来；锁着屏却有键鼠输入，隔一会儿再试
        // 本人一动 WeLink 就是要接手：停着等他点继续，不自己抢回来——他可能正给别人打着字，切走了会发错人
        if (j.visible && !dark) return this.pause(r.reason === 'popped' ? 'WeLink 自己弹到了最前面，已先停下免得误打字，切到别的窗口再点继续' : r.reason === 'busy' ? '你正用着 WeLink，先交给你' : r.user ? 'WeLink 上有键鼠动作，先交给你' : (r.why || 'WeLink 没有反应，看一眼窗口').replace(/再继续$/, '') + '，再点继续');
        // 不能马上重试：前台申请一直被拒时会整夜反复起驱动、任务栏反复闪
        wait = Math.min(this.yieldMs * 2 ** Math.min(j.yields || 0, 10), YIELD_MAX_MS); j.yields = (j.yields || 0) + 1; j.retryAt = this.now() + wait; wait = Math.min(wait, this.tickMs);
        // 用户在用、锁屏都不是故障，不累计；连着三次自己消不掉的才停
        j.stops = r.user || r.reason === 'locked' ? 0 : (j.stops || 0) + 1;
        if (j.stops >= 3) { Object.assign(j, { state: 'stopped', why: r.why ? r.why + '，已停下' : 'WeLink 窗口一直被挡住或有没见过的提示，已停下', endedAt: this.now() }); return; }
        j.state = 'waiting'; j.why = r.why || '你回来了，先停下，等你再离开一会儿继续'; return;
      }
      // 有未读的先放到最后再看一次：到那时可能已经读过了
      if ((r.reason === 'unread' || r.reason === 'sync') && !j.tries[conv.id]) { j.tries[conv.id] = 1; const k = j.list.indexOf(conv); j.list.push(...j.list.splice(k, 1)); return; }
      if (j.need) { j.bad = (j.bad || 0) + 1; if (j.bad >= 2) Object.assign(j, { state: 'stopped', why: '没能从 WeLink 会话列表里读出名单，已停下。可以自己导出 TXT，再「选择已导出的文件」', endedAt: this.now() }); return; }
      j.stops = 0; // 走到这里是这一位有了结论，窗口没有被一直挡住
      j.tries[conv.id] = (j.tries[conv.id] || 0) + (['maybe', 'not-in-list', 'unread', 'unseen', 'sync', 'no-link', 'cut'].includes(r.reason) ? MAX_TRIES : 1);
      if (j.tries[conv.id] >= MAX_TRIES) {
        j.wrong = 0;
        j.failed.push(this.miss(j, conv, r.reason));
        // 不是「不在列表、有未读」这类个别原因，连着三位都没成：多半是界面和预想的不一样，别空跑完全部
        j.bad = SKIP[r.reason] ? 0 : (j.bad || 0) + 1;
        if (j.bad >= 3) Object.assign(j, { state: 'stopped', why: '连着几位都没导出成功，已停下。可以改用「自己导出再选文件」', endedAt: this.now() });
      }
      } finally { r?.cleanup?.(); } // 不管怎么结束，导出的临时文件都删
    })();
    try { await this.running; } finally {
      if (j.state === 'stopping') {
        if (this.retiring) await this.retiring;
        this.stopped(j);
      }
      if (j.folders >= 2 && ['waiting', 'running'].includes(j.state)) Object.assign(j, { state: 'stopped', why: 'WeLink 弹出的文件夹窗口没能自动关掉，已停下，请手动关一下', endedAt: this.now() });
      if (!keepWorker || j !== this.job || j.state !== 'running') this.releaseWorker();
      this.running = null; j.current = j.state === 'running' ? null : j.current;
      if (j === this.job && ['waiting', 'running'].includes(j.state)) { if (j.state === 'running') j.state = 'waiting'; this.schedule(wait); }
      this.studio.emit(); this.over();
    }
  }
}
module.exports = { ExportRunner, IDLE_S, YIELD_MS, YIELD_MAX_MS, SKIP, TOP, FIRST_BATCH };
