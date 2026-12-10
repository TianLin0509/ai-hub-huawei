'use strict';
// 「个人」页的主进程接线（2026-11-12）：在各功能入口记一次使用、认人、回溯历史、把升级和成就告诉页面与桌宠。
// 计分不改各功能自己的代码：installProfileTap 在注册 IPC 时给下表里的入口套一层，用户真的点到那个功能才记。
const fs = require('node:fs');
const path = require('node:path');

// IPC 入口 → 记什么。feature 记「用过这个功能」；kind 记消息 / 新建会话。
// gap：页面打开时会反复调用的入口（读状态、边打字边搜），同一功能 5 分钟内只算一次，不让次数虚高。
const GAP = 5 * 60000;
const TAPS = {
  'session:send-prompt': { kind: 'prompt', when: (_req, res) => !(res && res.notSent) },
  'create-session': { kind: 'session' },
  'company-assistant:ask': { feature: 'assistant' },
  'company-assistant:brief-now': { feature: 'assistant' },
  'company-assistant:room-command': { feature: 'rooms', when: req => ['start', 'once', 'configure'].includes(req && req.op) },
  'company-assistant:meeting-start': { feature: 'meeting' },
  'company-assistant:ppt-search': { feature: 'ppt', gap: GAP },
  'company-assistant:ppt-ask': { feature: 'ppt' },
  'company-assistant:ppt-make-start': { feature: 'ppt' },
  'company-forum:ensure-today': { feature: 'forum', gap: GAP },
  'company-attendance:ensure-today': { feature: 'attendance', gap: GAP },
  'team:decide': { feature: 'team', when: req => !!req && req.approve === true },
  'create-meeting': { feature: 'roundtable' },
  'groupchat:turn': { feature: 'roundtable' },
  'ask-aside:ask': { feature: 'aside' },
  'hub-rules:save-mine': { feature: 'rules' },
  'env-check:run': { feature: 'components', gap: GAP },
  'execute-disk-release': { feature: 'disk' },
  'get-disk-usage-analysis': { feature: 'disk', gap: GAP },
};

// 终端里直接打字（2026-12-10）：也算「亲自用过」（社区「在用」与作息位），不加经验；同一分钟内只记一次。
// 复审 P1-1：改成白名单——只认真实按键：可打印字符（含粘贴的文字）、回车、退格、Tab、方向键与 Home / End / PgUp / PgDn（含 Ctrl / Shift 组合）。
// 其他以 ESC 开头的一律不算：终端自动回的模式报告（$y）、键盘协议回复（u）、DA / XTQMODKEYS 回复、鼠标报告（含 X10 的 ESC [ M 加 3 字节）、
// OSC / DCS 回复、焦点进出，以及程序自动发的单个 ESC。Ctrl+C 这类其他控制字符也不算。
const TERMINAL_GAP = 60000;
const KEY_SEQ = /^\x1b(?:\[(?:1;[2-8])?[ABCDHF]|O[ABCDHF]|\[[145678](?:;[2-8])?~)/;
const SKIP_SEQ = /^\x1b(?:\[M[\s\S]{3}|\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[P_^X][^\x1b]*(?:\x1b\\)?|O[\s\S]|[\s\S])?/;
const KEY_CHARS = new Set(['\r', '\n', '\t', '\b', '\x7f']);
function isUserTyping(data) {
  if (typeof data !== 'string' || !data) return false;
  for (let i = 0; i < data.length;) {
    const ch = data[i];
    if (ch === '\x1b') {
      const rest = data.slice(i);
      if (KEY_SEQ.test(rest)) return true;
      i += SKIP_SEQ.exec(rest)[0].length || 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (KEY_CHARS.has(ch) || (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))) return true;
    i += 1;
  }
  return false;
}

function installProfileTap(ipcMain, { now = () => Date.now() } = {}) {
  const tap = { profile: null, seen: new Set() };
  const lastAt = new Map();
  let lastTerminalAt = -Infinity;
  if (typeof ipcMain.on === 'function') {
    const on = ipcMain.on.bind(ipcMain);
    ipcMain.on = (channel, listener) => {
      if (channel !== 'terminal-input' || typeof listener !== 'function') return on(channel, listener);
      return on(channel, (event, ...args) => {
        try {
          const t = now();
          if (t - lastTerminalAt >= TERMINAL_GAP && isUserTyping(args[0] && args[0].data)) { lastTerminalAt = t; tap.profile?.noteUse('terminal'); }
        } catch { /* 只影响统计 */ }
        return listener(event, ...args);
      });
    };
  }
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => {
    const rule = TAPS[channel];
    if (!rule) return handle(channel, handler);
    tap.seen.add(rule.feature || 'chat');
    tap.profile?.registerFeature(rule.feature || 'chat');
    // 原处理照常执行，返回值和异常原样交回；它成功了（没抛错、没回 ok:false、满足这个入口自己的条件）才记一次。
    const note = (result, args) => {
      try {
        if (result && result.ok === false) return;
        if (rule.when && !rule.when(args[0], result)) return;
        if (rule.kind === 'prompt') tap.profile?.record('prompt', { skill: !!(args[0] && args[0].codeagentSkill) });
        else if (rule.kind) tap.profile?.record(rule.kind);
        else if (!rule.gap || now() - (lastAt.get(rule.feature) || -Infinity) >= rule.gap) { lastAt.set(rule.feature, now()); tap.profile?.record('feature', { id: rule.feature }); }
      } catch (error) { console.error('[profile] 计分失败：', error.message); }
    };
    return handle(channel, (event, ...args) => {
      const out = handler(event, ...args);
      if (out && typeof out.then === 'function') { out.then(result => note(result, args), () => {}); return out; }
      note(out, args);
      return out;
    });
  };
  tap.bind = profile => { tap.profile = profile; for (const id of tap.seen) profile.registerFeature(id); };
  return tap;
}

// 历史用量：Token 账本里有用量的日期 + 每天新建的会话数（按会话文件的创建时间）。
function parseLedgerInto(out, ledger) {
  const models = new Map();
  out.hasLedger = true;
  for (const [day, rows] of Object.entries(ledger.days || {})) {
    let sum = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      const n = (Number(row[3]) || 0) + (Number(row[5]) || 0) + (Number(row[6]) || 0);
      sum += n;
      const model = String(row[1] || row[0] || '其他').slice(0, 60);
      if (n > 0) models.set(model, (models.get(model) || 0) + n);
    }
    if (sum > 0) { out.activeDays.push(day); out.tokens += sum; out.dayTokens[day] = sum; }
  }
  out.models = [...models].map(([name, tokens]) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens).slice(0, 8);
}

function readHistory(dataDir, dayKey) {
  // dayTokens：每天的 Token 合计（社区统计取本周合计用，不分工具、不分模型）。
  const out = { activeDays: [], sessionDays: {}, tokens: 0, hasLedger: false, models: [], dayTokens: {} };
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(dataDir, 'token-usage-ledger.json'), 'utf8'));
    parseLedgerInto(out, ledger);
  } catch { /* 还没有账本：只按会话文件回溯 */ }
  try {
    const dir = path.join(dataDir, 'sessions');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const stat = fs.statSync(path.join(dir, name));
      const key = dayKey(new Date(stat.birthtimeMs || stat.mtimeMs));
      out.sessionDays[key] = (out.sessionDays[key] || 0) + 1;
    }
  } catch { /* 没有会话目录 */ }
  return out;
}

// 异步读历史：默认不扫 sessions 目录（仅打开个人页且尚未完成回溯时才异步扫），避免阻塞主进程。
async function readHistoryAsync(dataDir, dayKey, { includeSessions = true, fsPromises = fs.promises } = {}) {
  const out = { activeDays: [], sessionDays: {}, tokens: 0, hasLedger: false, models: [], dayTokens: {} };
  try {
    const raw = await fsPromises.readFile(path.join(dataDir, 'token-usage-ledger.json'), 'utf8');
    parseLedgerInto(out, JSON.parse(raw));
  } catch { /* 还没有账本：按需回溯会话文件 */ }
  if (includeSessions) {
    try {
      const dir = path.join(dataDir, 'sessions');
      const names = (await fsPromises.readdir(dir)).filter(name => name.endsWith('.json'));
      const BATCH = 16;
      for (let i = 0; i < names.length; i += BATCH) {
        const stats = await Promise.all(names.slice(i, i + BATCH).map(name => fsPromises.stat(path.join(dir, name)).catch(() => null)));
        for (const stat of stats) {
          if (!stat) continue;
          const key = dayKey(new Date(stat.birthtimeMs || stat.mtimeMs));
          out.sessionDays[key] = (out.sessionDays[key] || 0) + 1;
        }
      }
    } catch { /* 没有会话目录 */ }
  }
  return out;
}

const SYNC_INTERVAL_MS = 30 * 60000;

function createProfileController({ ipcMain, tap, dataDir, sendToRenderer, getAssistant = () => null, getPet = () => null, codeAccount = () => '', transcriptTap = null, app = null, hasWelinkCli = null, now = () => Date.now() }) {
  const { Profile, dayKey } = require('../core/profile/service');
  const identity = require('../core/profile/identity');
  const profile = new Profile({ dataDir });
  tap?.bind(profile);
  // 作息位与最近一次亲自使用时间（2026-12-10）：落盘，重启不清零；AI 答完一轮也记作息位（但不算「亲自用过」）。
  // 零开销红线（2026-12-11）：只有社区开着（setUsageGate 由社区服务接上）才记作息，关着时不记内存、不写文件；落盘至少隔 1 分钟合并一次。
  const usageHours = require('../core/community/usage-hours').createUsageHours({ file: path.join(dataDir, 'community', 'usage-hours.json'), saveDelayMs: 60000 });
  let usageGate = () => false;
  const markUsage = (t, opts) => { try { if (usageGate()) usageHours.mark(t, opts); } catch { /* 只影响社区统计 */ } };
  let identityBusy = null, welinkStopped = false, lastOpenDay = '', models = [], dayTokens = {}, lastUsedAt = 0;
  profile.on('used', () => { lastUsedAt = Date.now(); markUsage(lastUsedAt, { used: true }); });

  // 入口按钮和页面头像用当前桌宠的形象；没有桌宠的版本用名字里的字。
  const petInfo = () => { try { const pet = getPet(); if (!pet) return { available: false }; const st = pet.getSettings(); return { available: true, enabled: !!st.enabled, role: st.role || '' }; } catch { return { available: false }; } };
  const brief = () => ({ ...profile.brief(), pet: petInfo() });
  const pushPet = () => { try { getPet()?.setProfile?.(profile.brief()); } catch { /* 桌宠没开 */ } };
  const changed = () => { sendToRenderer('profile:changed', brief()); pushPet(); };
  let changedTimer = null;
  profile.on('changed', () => { if (!changedTimer) changedTimer = setTimeout(() => { changedTimer = null; changed(); }, 400); });
  // 升级、解锁成就：页面弹一条提示；桌宠开着就让它庆祝。一次解锁多枚时合成一条。
  profile.on('achievement', ({ list, evolved }) => {
    const first = list[0], more = list.length - 1;
    const payload = { type: 'achievement', icon: first.icon, title: more > 0 ? `解锁 ${list.length} 枚成就` : `解锁成就「${first.name}」`, text: more > 0 ? list.map(a => a.name).join('、') : first.desc, list };
    sendToRenderer('profile:event', payload);
    if (!evolved) try { getPet()?.celebrate?.({ id: 'ach-' + first.id, title: payload.title, text: payload.text, art: 'badge-' + first.icon }); } catch { /* 桌宠没开 */ }
  });
  profile.on('level-up', ev => {
    const perk = ev.perks.map(p => `桌宠解锁「${p.name}」`).join('，');
    const evolution = ev.evolution;
    const numeral = ['一', '二', '三', '四', '五', '六'];
    const payload = { type: 'level-up', level: ev.to, rank: ev.rank.n, title: evolution ? `进化了！形态${numeral[evolution.n - 1]} · ${evolution.name}` : ev.rankUp ? `升到 Lv.${ev.to} · 晋升${ev.rank.name}` : `升到 Lv.${ev.to}`, text: evolution ? `升到 Lv.${ev.to}，解锁新形态${perk ? '，' + perk : ''}` : perk || `${ev.rank.name}，继续加油` };
    sendToRenderer('profile:event', payload);
    pushPet();
    try { getPet()?.celebrate?.({ id: 'lv-' + ev.to, title: payload.title, text: payload.text, big: ev.rankUp, art: evolution ? 'evolve-' + evolution.n : 'rank-' + ev.rank.n, ...(evolution ? { evolution, fromEvolution: require('../core/profile/rules').evolutionOf(ev.from) } : {}) }); } catch { /* 桌宠没开 */ }
  });

  function noteOpen() {
    const key = dayKey(new Date());
    if (key === lastOpenDay) return;
    lastOpenDay = key; profile.record('open');
  }
  let historyBusy = null;
  let historyBusyIncludesSessions = false;
  async function syncHistory({ includeSessions = false } = {}) {
    const done = profile.state.backfill;
    const wantSessions = !!(includeSessions && !(done && done.ledger));
    if (historyBusy) {
      if (!wantSessions || historyBusyIncludesSessions) return historyBusy;
      await historyBusy.catch(() => {});
    }
    const curDoneBefore = profile.state.backfill;
    const scanSessions = !!(includeSessions && !(curDoneBefore && curDoneBefore.ledger));
    historyBusyIncludesSessions = scanSessions;
    historyBusy = readHistoryAsync(dataDir, dayKey, { includeSessions: scanSessions }).then(history => {
      // 首次回溯推迟到打开个人页并异步扫完 sessions 目录后再结案，避免未扫 sessions 前提前锁死 backfill；
      // 已做过 sessions 回溯但账本晚到时，定时读到账本即可补齐。
      const curDone = profile.state.backfill;
      if ((!curDone && scanSessions && (history.hasLedger || Object.keys(history.sessionDays).length))
        || (curDone && !curDone.ledger && history.hasLedger)) {
        profile.backfill({ ...history, ledger: history.hasLedger });
      }
      profile.setTokens(history.tokens); models = history.models; dayTokens = history.dayTokens;
      try { if (getPet()?.isActive?.()) profile.petCompany(); } catch { /* 桌宠没开 */ }
      return history;
    }).finally(() => { historyBusy = null; historyBusyIncludesSessions = false; });
    return historyBusy;
  }
  // 2026-12-10（包3#6）：零子进程判断本机是否安装了 welink-cli（只扫已配置路径、环境变量、npm 前缀和 PATH，不起 where）。
  function detectWelinkInstalled(assistant) {
    if (typeof hasWelinkCli === 'function') {
      try { return hasWelinkCli(assistant) === true; } catch { return false; }
    }
    if (!assistant || typeof assistant.rawWelink !== 'function') return false;
    if (typeof assistant.cli !== 'function' && typeof assistant.settings !== 'function') return true;
    try {
      const welinkMod = require('../core/company-assistant/welink');
      let configured = '';
      try {
        const st = typeof assistant.settings === 'function' ? assistant.settings() : null;
        configured = (st && typeof st.cliPath === 'string' && st.cliPath) || (assistant.cliSearch && assistant.cliSearch.path) || '';
      } catch { configured = ''; }
      return !!welinkMod.resolveCli({ configured, execFileImpl: () => {} });
    } catch { return false; }
  }
  function refreshIdentity({ force = false } = {}) {
    if (identityBusy) return identityBusy;
    if (welinkStopped && !force && profile.state.identity) return Promise.resolve(profile.state.identity);
    identityBusy = (async () => {
      const assistant = getAssistant();
      const hasCli = detectWelinkInstalled(assistant);
      if (!hasCli) welinkStopped = true;
      else if (force) welinkStopped = false;
      const local = identity.localIdentity({
        assistantSettings: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), 'utf8')),
        codeAccount,
      });
      if (!profile.state.identity) profile.setIdentity({ ...local, at: now() });
      if (!hasCli) return profile.state.identity;
      const welink = assistant && typeof assistant.rawWelink === 'function' ? args => assistant.rawWelink(args, { timeoutMs: 15000 }) : null;
      // 身份以 WeLink 桌面端当前账号为准（R32）：换了工号，存过的旧身份自动作废。
      let clientAccount = '';
      try { clientAccount = (assistant && typeof assistant.welinkAccounts === 'function' ? assistant.welinkAccounts() : require('../core/company-assistant/welink-account').read({}))?.client?.account || ''; } catch { /* 读不到就不比 */ }
      const next = await identity.resolveIdentity({ cached: profile.state.identity, local, welink, now: now(), force, clientAccount });
      if (next && next.welinkMissing) {
        welinkStopped = true;
        const { welinkMissing: _drop, ...clean } = next;
        profile.setIdentity(clean);
        return clean;
      }
      profile.setIdentity(next);
      return next;
    })().catch(error => { console.error('[profile] 认人失败：', error.message); return profile.state.identity; }).finally(() => { identityBusy = null; });
    return identityBusy;
  }

  transcriptTap?.on('turn-complete', () => {
    try { profile.record('turn'); } catch (error) { console.error('[profile] 计分失败：', error.message); }
    markUsage(Date.now(), { turn: true });
  });
  app?.on('browser-window-focus', noteOpen);
  app?.on('before-quit', () => { try { profile.flush(); } catch { /* 退出时保存失败不拦退出 */ } usageHours.flush(); });

  // 足迹页和名片页另外要的：各模型用量、版本、WeLink 登录状态。
  const extra = () => {
    let welink = 'none';
    try { const a = getAssistant(); if (a && a.auth) welink = a.auth.status().state || 'unknown'; } catch { welink = 'unknown'; }
    return { models, version: app?.getVersion?.() || '', welink };
  };
  const handlers = {
    // 打开页面时先和文件对一次，并按需异步回溯 sessions 目录：别的 Hub 窗口记的经验也算进来
    state: async () => {
      try { await syncHistory({ includeSessions: true }); } catch (error) { console.error('[profile] 回溯失败：', error.message); }
      profile.save();
      return { ok: true, snapshot: profile.snapshot(), brief: brief(), extra: extra() };
    },
    brief: () => ({ ok: true, brief: brief() }),
    seen: () => { profile.markSeen(); return { ok: true }; },
    'set-nickname': request => { profile.setNickname(request && request.name); return { ok: true, brief: brief() }; },
    'refresh-identity': async () => { await refreshIdentity({ force: true }); return { ok: true, snapshot: profile.snapshot(), brief: brief(), extra: extra() }; },
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('profile:' + name, async (_event, request = {}) => { try { return await handler(request); } catch (error) { return { ok: false, error: error.message }; } });
  }

  let timer = null;
  let startupTimer = null;
  function start() {
    noteOpen();
    startupTimer = setTimeout(() => {
      startupTimer = null;
      void syncHistory({ includeSessions: false }).catch(error => { console.error('[profile] 回溯失败：', error.message); });
      void refreshIdentity();
      pushPet();
    }, 4000);
    startupTimer.unref?.();
    // 保持每 30 分钟轻量异步读账本（供社区周 Token 与桌宠陪伴计天）并推进认人（认人自身退避由 identity 管）；
    // git 用户名已进程缓存、sessions 目录扫描仅打开个人页时异步执行，后台定时无同步子进程与全目录 stat。
    timer = setInterval(() => {
      void syncHistory({ includeSessions: false }).then(() => { try { profile.save(); } catch { /* 下次再试 */ } }).catch(() => {});
      void refreshIdentity();
    }, SYNC_INTERVAL_MS);
    timer.unref?.();
  }
  return { profile, start, refreshIdentity, syncHistory, brief: () => profile.brief(),
    // 社区统计用：每天 Token 合计（随历史同步更新，不另读账本）、最近一次亲自使用的时间、当前桌宠形象。
    // lastUsedAt 取本窗口内存与文件里的较大值（落盘、重启不清零；多开窗口时别的窗口用过也算，复审 P3-2）。
    dayTokens: () => dayTokens, lastUsedAt: () => { try { return Math.max(lastUsedAt, usageHours.lastUsedAt()); } catch { return lastUsedAt; } }, petRole: () => petInfo().role || '',
    // 社区「全站动态」：今天（北京时间）的日期、作息位、AI 答完轮数，以及前一天完整的作息位（送达后不再带）。
    usageHours: () => { const t = usageHours.today(); return { hd: t.d, hrs: t.h, turns: t.turns, yh: usageHours.yesterday() }; },
    ackYesterday: d => usageHours.ackYesterday(d),
    // 社区服务接上「社区是否开着」的判断；没接上之前一律不记。
    setUsageGate: fn => { if (typeof fn === 'function') usageGate = fn; },
    // 桌宠被摸了一下。
    notePet: () => profile.record('pet'),
    noteFeature: id => profile.record('feature', { id }),
    stop: () => { clearTimeout(startupTimer); clearInterval(timer); profile.flush(); usageHours.flush(); } };
}

module.exports = { installProfileTap, createProfileController, readHistory, readHistoryAsync, SYNC_INTERVAL_MS, TAPS, isUserTyping, TERMINAL_GAP };
