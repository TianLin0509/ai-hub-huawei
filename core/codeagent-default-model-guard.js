'use strict';
// CodeAgent 配置目录默认模型（settings.json 的 model）的看护与留痕（2026-10-19 公司真机：Hub 重开、恢复个人号会话的同一秒，
// 个人目录 ~/.cac/settings.json 的 model 从刚改好的 GLM-5.2-WX-Auto 变回 deepseek-v4-flash-0731，随后两个会话报模型不存在）。
//
// 会改这份文件的只有三类：
//   1. CodeAgent 自己：/model 菜单按回车把选择存成默认模型（Hub 驱动菜单时事后改回，core/codeagent-model-picker.js guardDefaults）；
//      其他由 CodeAgent 内部触发的写入 Hub 看不到原因，只能看到结果；
//   2. Hub 的模型菜单驱动改回原值（来源 picker:<原因>）；
//   3. 经授权的远程维护 set-personal-model（来源 remote:set-personal-model，core/codeagent-personal-model.js）。
// 这里做三件事：
//   - 每一次 model 变化记一行到 logs/codeagent-model.log：会话、账号代称、写前、写后、来源；Hub 自己写的按登记认来源，
//     认不出的记 external，并带上前后 20 秒内启动的 CodeAgent 会话（恢复的带 --resume），方便判断是谁写的；
//   - 最近一次变化落盘（logs/codeagent-settings-state.json），直查的个人号行据此报「settings 最近一次被改写的来源」；
//   - 非法失效模型自动回滚（2026-12-02）：仅在「账号模型权限清单权威、外部写后的值不在清单内且非自配供应商模型、
//     写前的值在清单内」三者同时成立时，先备份被覆盖的文件再把 model 恢复为写前的合法值（带冷却防循环写盘，
//     设 AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK=0 可关）；用户主动切换任何合法模型一律不拦截。
const fs = require('fs');
const path = require('path');

const STATE_FILE = 'codeagent-settings-state.json';
const HUB_WRITE_WINDOW_MS = 15000;
const LAUNCH_WINDOW_MS = 20000;
const ROLLBACK_BACKUP_PREFIX = 'settings.json.hub-guard-backup-';
const KEEP_ROLLBACK_BACKUPS = 5;
const ROLLBACK_WINDOW_MS = 5 * 60 * 1000;
const ROLLBACK_MAX_IN_WINDOW = 3;
const ROLLBACK_MIN_GAP_MS = 5000;

function logsDir(dataDir) { return path.join(dataDir, 'logs'); }
function readModel(file, fsModule = fs) {
  try {
    const value = JSON.parse(fsModule.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return { exists: true, model: value && typeof value.model === 'string' ? value.model : '' };
  } catch (error) { return { exists: !(error && error.code === 'ENOENT'), model: '', unreadable: !(error && error.code === 'ENOENT') }; }
}
function sameDir(a, b) {
  const norm = d => require('./codeagent-model-picker').normalizeConfigDir(d).replace(/[\\/]+$/, '');
  const x = norm(a), y = norm(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// 会话属于哪个账号：号池号用固定代称（号 N），其余是个人。
function accountOf(session, dataDir) {
  const id = session && session.codeagentPoolAccount;
  if (!id) return { key: 'personal', alias: '个人' };
  let alias = '';
  try { alias = require('./codeagent-quota').aliasMap(dataDir).get(id) || ''; } catch { alias = ''; }
  return { key: id, alias: alias || '号池' };
}

// 会话的 CodeAgent 实际用的配置目录：启动时记下的那个；老会话没记时按账号推出来（号池号的目录 / 个人目录）。
function sessionConfigDir(session, { dataDir, env = process.env } = {}) {
  if (session && session.codeagentConfigDir) return String(session.codeagentConfigDir);
  if (session && session.codeagentPoolAccount && dataDir) {
    try { return require('./codeagent-pool').accountDir(dataDir, session.codeagentPoolAccount); } catch { return ''; }
  }
  try { return require('./codeagent-config').resolveCodeAgentConfig(env).configDir; } catch { return ''; }
}

// 账号的模型权限清单：个人账号优先用「获取模型权限」的探测文件，号池号用自己目录里的；authoritative=false 时调用方不拦。
function permittedModels(session, dir, { dataDir, fsModule = fs } = {}) {
  const pool = require('./codeagent-pool');
  try {
    const personal = !(session && session.codeagentPoolAccount);
    const known = pool.accountModels(dir, fsModule, personal && dataDir ? pool.personalModelsFile(dataDir) : null);
    return { models: (known.models || []).slice(), authoritative: !!known.authoritative };
  } catch { return { models: [], authoritative: false }; }
}

// ---------------------------------------------------------------- Hub 自己的写入登记
// Hub 改这份文件前登记一下（目录、写后的值、来源），看护发现变化时据此认出是 Hub 写的。
const hubWrites = [];
// logged=true：调用方自己会记这一行日志，看护看到时只更新「最近一次变化」，不重复记。
function noteHubWrite(dir, model, source, { now = Date.now(), logged = false, session = '' } = {}) {
  hubWrites.push({ dir, model: model == null ? '' : String(model), source: String(source || 'hub'), at: now, logged: !!logged, session });
  while (hubWrites.length > 50) hubWrites.shift();
}
function hubWriteFor(dir, model, now = Date.now()) {
  for (let i = hubWrites.length - 1; i >= 0; i -= 1) {
    const w = hubWrites[i];
    if (now - w.at > HUB_WRITE_WINDOW_MS) continue;
    if (w.model === String(model || '') && sameDir(w.dir, dir)) return w;
  }
  return null;
}

// 前后 LAUNCH_WINDOW_MS 内启动的 CodeAgent 会话（读 codeagent-model.log 里的 launch 行）。
function launchesNear(dataDir, at, { fsModule = fs } = {}) {
  let text = '';
  try {
    const file = path.join(logsDir(dataDir), 'codeagent-model.log');
    const stat = fsModule.statSync(file);
    const fd = fsModule.openSync(file, 'r');
    try {
      const size = Math.min(stat.size, 64 * 1024);
      const buffer = Buffer.alloc(size);
      fsModule.readSync(fd, buffer, 0, size, stat.size - size);
      text = buffer.toString('utf8');
    } finally { fsModule.closeSync(fd); }
  } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\S+) event=launch (.*)$/);
    if (!m) continue;
    const t = Date.parse(m[1]);
    if (!Number.isFinite(t) || Math.abs(t - at) > LAUNCH_WINDOW_MS) continue;
    const field = name => ((m[2].match(new RegExp(`(?:^| )${name}=(\\S+)`)) || [])[1] || '');
    out.push(`${field('session') || '?'}${field('account') ? '@' + field('account') : ''}${field('resume') ? '(' + field('resume') + ')' : ''}${t > at ? '+' : '-'}${Math.round(Math.abs(t - at) / 1000)}s`);
  }
  return out.slice(-6);
}

// ---------------------------------------------------------------- 落盘的最近一次变化
function readState(dataDir, fsModule = fs) {
  try { const v = JSON.parse(fsModule.readFileSync(path.join(logsDir(dataDir), STATE_FILE), 'utf8')); return v && typeof v === 'object' ? v : null; }
  catch { return null; }
}
function writeState(dataDir, state, fsModule = fs) {
  try {
    fsModule.mkdirSync(logsDir(dataDir), { recursive: true });
    const file = path.join(logsDir(dataDir), STATE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    fsModule.writeFileSync(tmp, JSON.stringify({ schema: 1, ...state }, null, 2) + '\n', 'utf8');
    try { fsModule.renameSync(tmp, file); } catch { fsModule.renameSync(tmp, file); }
  } catch { /* 记不下不影响 Hub */ }
}
// 直查用：{ at, model, before, source, session, launches }（没记录返回 null）。
function lastChange(dataDir, fsModule = fs) {
  const s = readState(dataDir, fsModule);
  return s && s.lastChange ? s.lastChange : null;
}

// 记一行默认模型变化（写前、写后、来源），并更新最近一次变化。
function recordChange(dataDir, { account = '个人', session = '', before = '', after = '', source = 'external', at = Date.now(), mtime = null, launches = [], extra = {} } = {}, { persist = true, log = true } = {}) {
  const models = require('./codeagent-models');
  if (log) models.appendModelLog(dataDir, { event: 'default-model', account, session: session || undefined, before: before || '(空)', after: after || '(空)', source,
    ...(mtime ? { mtime: new Date(mtime).toISOString() } : {}), ...(launches.length ? { near: launches.join(',') } : {}), ...extra });
  if (persist) {
    const state = readState(dataDir) || {};
    writeState(dataDir, { ...state, model: after, lastChange: { at: new Date(at).toISOString(), ...(mtime ? { mtime: new Date(mtime).toISOString() } : {}), account, before, after, source, ...(session ? { session } : {}), ...(launches.length ? { launches } : {}) } });
  }
}

function guardStamp(now) {
  const d = new Date(Number(now) + 8 * 3600000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`;
}

function pruneGuardBackups(dir, fsModule = fs) {
  try {
    const names = fsModule.readdirSync(dir).filter(n => n.startsWith(ROLLBACK_BACKUP_PREFIX)).sort();
    for (const old of names.slice(0, Math.max(0, names.length - KEEP_ROLLBACK_BACKUPS))) {
      try { fsModule.rmSync(path.join(dir, old), { force: true }); } catch { /* 清理失败不影响主流程 */ }
    }
  } catch { /* 目录不可读 */ }
}

// 外部把个人账号 settings.json 改写成「不在权威权限清单内且非自配供应商模型」时，自动回滚到写前的合法模型。
// 严格三条件 + 防循环限频 + 备份 + 原子写 + 回读核对；任一条件不满足一律不写盘。
function tryRollbackInvalidModel({
  dataDir, dir, file, invalidModel, restoreModel, at, fsModule = fs,
  rollbackTimes = [], maxInWindow = ROLLBACK_MAX_IN_WINDOW, windowMs = ROLLBACK_WINDOW_MS, minGapMs = ROLLBACK_MIN_GAP_MS,
} = {}) {
  if (process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK === '0') return { attempted: false, reason: 'disabled' };
  const bad = String(invalidModel || '').trim(), good = String(restoreModel || '').trim();
  if (!bad || !good || bad.toLowerCase() === good.toLowerCase()) return { attempted: false, reason: 'noop' };
  const permitted = permittedModels({}, dir, { dataDir, fsModule });
  if (!permitted.authoritative || !permitted.models.length) return { attempted: false, reason: 'list-not-authoritative' };
  const ws = require('./codeagent-workspace-settings');
  if (ws.isPermittedModel(bad, { models: permitted.models, authoritative: true, configDir: dir, fsModule })) {
    return { attempted: false, reason: 'after-permitted' };
  }
  if (!ws.isPermittedModel(good, { models: permitted.models, authoritative: true, configDir: dir, fsModule })) {
    return { attempted: false, reason: 'before-not-permitted' };
  }
  while (rollbackTimes.length && at - rollbackTimes[0] > windowMs) rollbackTimes.shift();
  const tooSoon = rollbackTimes.length > 0 && at - rollbackTimes[rollbackTimes.length - 1] < minGapMs;
  if (rollbackTimes.length >= maxInWindow || tooSoon) {
    try {
      require('./codeagent-models').appendModelLog(dataDir, {
        event: 'default-model-rollback-throttled', account: '个人', before: good, after: bad,
        count: rollbackTimes.length, reason: tooSoon ? 'min-gap' : 'window-cap',
      });
    } catch { /* 只是日志 */ }
    return { attempted: false, reason: 'throttled' };
  }
  let raw, parsed;
  try {
    raw = fsModule.readFileSync(file, 'utf8');
    parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { attempted: false, reason: 'bad-json' };
  } catch { return { attempted: false, reason: 'read-failed' }; }
  if (typeof parsed.model !== 'string' || parsed.model.trim() !== bad) return { attempted: false, reason: 'already-changed' };

  const backup = ROLLBACK_BACKUP_PREFIX + guardStamp(at);
  try { fsModule.writeFileSync(path.join(dir, backup), raw, 'utf8'); }
  catch (error) { return { attempted: true, ok: false, reason: 'backup-failed', error: error.message || String(error) }; }
  const next = { ...parsed, model: good };
  const source = 'guard:invalid-model-rollback';
  noteHubWrite(dir, good, source, { now: at, logged: true });
  const tmp = `${file}.hub-guard-${process.pid}-${at}.tmp`;
  try {
    fsModule.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    require('./claude-project-trust').renameWithRetrySync(tmp, file, { fsImpl: fsModule });
  } catch (error) {
    try { fsModule.unlinkSync(tmp); } catch { /* 临时文件已不在 */ }
    return { attempted: true, ok: false, reason: 'write-failed', error: error.message || String(error) };
  }
  const verified = readModel(file, fsModule);
  if (verified.unreadable || verified.model !== good) {
    return { attempted: true, ok: false, reason: 'verify-failed', actual: verified.model };
  }
  rollbackTimes.push(at);
  pruneGuardBackups(dir, fsModule);
  recordChange(dataDir, {
    account: '个人', before: bad, after: good, source, at,
    extra: { revertedExternal: bad, backup },
  });
  return { attempted: true, ok: true, restoredTo: good, backup };
}

// ---------------------------------------------------------------- 看护个人账号的 settings.json
// 轮询文件的修改时间（fs.watchFile，默认 3 秒一次，不占事件循环）；Hub 启动时先和上次记下的值比一次（Hub 没在跑时被改的也能看到）。
function watchPersonal({
  dataDir, dir, intervalMs = 3000, autoRollback = true,
  rollbackMinGapMs = ROLLBACK_MIN_GAP_MS, rollbackWindowMs = ROLLBACK_WINDOW_MS, rollbackMaxInWindow = ROLLBACK_MAX_IN_WINDOW,
  fsModule = fs, now = () => Date.now(),
} = {}) {
  if (!dataDir || !dir) return { stop() {}, check() {} };
  const file = path.join(dir, 'settings.json');
  const parseAt = value => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const stateKey = s => (s && s.lastChange ? `${parseAt(s.lastChange.at)}|${s.lastChange.source || ''}|${s.model || ''}` : '');
  const rollbackTimes = [];
  let known = readModel(file, fsModule);
  const state = readState(dataDir, fsModule);
  let lastSyncedPersistedAt = parseAt(state && state.lastChange && state.lastChange.at);
  let lastSyncedPersistedKey = stateKey(state);
  if (state && typeof state.model === 'string' && known.exists && !known.unreadable && state.model !== known.model) {
    let mtime = null; try { mtime = fsModule.statSync(file).mtimeMs; } catch { mtime = null; }
    const at = now();
    // 刚由 Hub 自己写回的（如启动时补写回卡片后台终端改掉的默认模型，core/codeagent-terminal-model-restore.js）：记成 Hub 来源、不回滚。
    const hub = hubWriteFor(dir, known.model, at);
    recordChange(dataDir, { before: state.model, after: known.model, source: hub ? hub.source : 'external-while-hub-not-watching', mtime, at });
    if (autoRollback && !hub) {
      const rb = tryRollbackInvalidModel({
        dataDir, dir, file, invalidModel: known.model, restoreModel: state.model, at, fsModule,
        rollbackTimes, maxInWindow: rollbackMaxInWindow, windowMs: rollbackWindowMs, minGapMs: rollbackMinGapMs,
      });
      if (rb.ok) known = { exists: true, model: rb.restoredTo };
    }
    lastSyncedPersistedAt = Math.max(lastSyncedPersistedAt, at);
    lastSyncedPersistedKey = stateKey(readState(dataDir, fsModule));
  } else if (!state || typeof state.model !== 'string') {
    writeState(dataDir, { ...(state || {}), model: known.model });
  }
  const check = () => {
    // 若 Hub 自己（如远程 set-personal-model）在两次轮询间隙刚改过并落盘，先同步基线，避免错过紧随其后的快速外部覆盖。
    const persisted = readState(dataDir, fsModule);
    const persistedAt = parseAt(persisted && persisted.lastChange && persisted.lastChange.at);
    const persistedKey = stateKey(persisted);
    if (persisted && typeof persisted.model === 'string' && persisted.model !== known.model
        && persistedAt >= lastSyncedPersistedAt && persistedKey !== lastSyncedPersistedKey
        && persisted.lastChange && persisted.lastChange.source && !String(persisted.lastChange.source).startsWith('external')) {
      known = { exists: true, model: persisted.model };
      lastSyncedPersistedAt = persistedAt;
      lastSyncedPersistedKey = persistedKey;
    }
    const current = readModel(file, fsModule);
    if (current.unreadable || current.model === known.model) return;
    let mtime = null; try { mtime = fsModule.statSync(file).mtimeMs; } catch { mtime = null; }
    const at = now();
    const hub = hubWriteFor(dir, current.model, at);
    recordChange(dataDir, { before: known.model, after: current.model, source: hub ? hub.source : 'external', mtime, at, session: hub ? hub.session : '',
      launches: hub ? [] : launchesNear(dataDir, mtime || at, { fsModule }) }, { log: !(hub && hub.logged) });
    lastSyncedPersistedAt = Math.max(lastSyncedPersistedAt, at);
    lastSyncedPersistedKey = `${at}|${hub ? hub.source : 'external'}|${current.model}`;
    if (!hub && autoRollback) {
      const rb = tryRollbackInvalidModel({
        dataDir, dir, file, invalidModel: current.model, restoreModel: known.model, at, fsModule,
        rollbackTimes, maxInWindow: rollbackMaxInWindow, windowMs: rollbackWindowMs, minGapMs: rollbackMinGapMs,
      });
      if (rb.ok) {
        known = { exists: true, model: rb.restoredTo };
        lastSyncedPersistedKey = `${at}|guard:invalid-model-rollback|${rb.restoredTo}`;
        return;
      }
    }
    known = current;
  };
  const listener = () => { try { check(); } catch { /* 看护失败不影响 Hub */ } };
  try { fsModule.watchFile(file, { interval: intervalMs, persistent: false }, listener); } catch { /* 不支持就只在启动时比一次 */ }
  return { stop() { try { fsModule.unwatchFile(file, listener); } catch {} }, check };
}

module.exports = { accountOf, sessionConfigDir, permittedModels, noteHubWrite, hubWriteFor, launchesNear, recordChange, lastChange, readState, watchPersonal, tryRollbackInvalidModel, sameDir, STATE_FILE, ROLLBACK_BACKUP_PREFIX };
