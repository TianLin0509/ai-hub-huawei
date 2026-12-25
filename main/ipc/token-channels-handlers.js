'use strict';

// 这里不触网：status 读各 provider 的缓存，refresh / checkin / claim / probe 才会真的去连。
// Key、cookie、令牌只在主进程内流转，返回给界面的只有状态、打码后的来源 id 与人话原因。
const apiSourcesLib = () => require('../../core/api-sources');
const gatewayLib = () => require('../../core/api-gateway');
const freeKey = () => require('../ascend-free-key');

// 网关 default 分组令牌另存的命名 API 源（1 倍率，扣赠送与签到额度，能调主力、生图、语音、向量模型）。
const DEFAULT_GROUP_LABEL = '免费模型 · 主力/生图（W3 领取）';
const ORIGIN_TAG = 'ascend-free';
const CHANNEL_STATES = Object.freeze(['ready', 'none', 'run', 'bad', 'unavailable', 'hidden']);
// 非对话模型按名字粗分能力，给界面挑图标用（以网关目录为准，猜不到的归 text）。
function capsOf(id) {
  const s = String(id || '').toLowerCase();
  if (/image|wanx|flux|sd-|diffusion/.test(s)) return ['image-gen'];
  if (/tts|speech|cosyvoice/.test(s)) return ['tts'];
  if (/asr|whisper|paraformer|sensevoice/.test(s)) return ['asr'];
  if (/embed|bge|rerank/.test(s)) return ['embedding'];
  if (/-vl|vision|v3\.6|glm-5\.3-flash|deepseek-v4/.test(s)) return ['text', 'vision'];
  return ['text'];
}

function companyEdition() { try { return require('../../core/distribution').target === 'company'; } catch { return false; } }
function hostOf(u) { try { return new URL(u).host.toLowerCase(); } catch { return ''; } }

// 模型网关：free 分组（0.01 倍率）+ default 分组（1 倍率）两把令牌，外加每日签到与余额。
function createAscendProvider({ dataDir, checkin: ckDep, isCompany = companyEdition }) {
  // checkin 可以是实例，也可以是「用到时才建」的取值函数（怠速零开销：没打开 Token 页、没领 key 时不建调度）。
  const ck = () => (typeof ckDep === 'function' ? ckDep() : ckDep);
  let claiming = '';
  const sources = () => { try { return apiSourcesLib().list(dataDir()); } catch { return []; } };
  // 只认来源标记（core/token-free-source.js），不按同网关地址猜：部门付费 key 也在同一网关上（审查 P0-1）。
  function split() {
    const { isFreeSource } = require('../../core/token-free-source');
    const mine = sources().filter(s => s && s.keySet && isFreeSource(s));
    const def = mine.find(s => s.label === DEFAULT_GROUP_LABEL) || null;
    const free = mine.find(s => s !== def && s.label === freeKey().FREE_SOURCE_LABEL) || mine.find(s => s !== def) || null;
    return { free, def };
  }
  function status() {
    const base = { id: 'ascend', title: '免费模型网关', fallbackFor: null, checkedAt: Date.now() };
    if (!isCompany() || !freeKey().ORIGIN) return { ...base, state: 'unavailable', code: 'not_company', message: '仅公司版可用：需连接公司内网。', balanceUsd: null, checkin: null, sources: [], models: [] };
    const { free, def } = split();
    const checkin = ck();
    const cv = checkin ? checkin.view() : null;
    const list = [];
    const models = [];
    for (const [s, group] of [[free, 'free'], [def, 'default']]) {
      if (!s) continue;
      list.push({ sourceId: s.id, group, label: s.label });
      for (const id of [...(s.enabledModels || []), ...((s.nonChatModels || []).map(x => x.id))]) if (!models.some(m => m.id === id)) models.push({ id, group, caps: capsOf(id) });
    }
    const running = claiming || (cv && cv.running);
    const state = running ? 'run' : free || def ? (cv && cv.code && cv.code !== 'checkin_disabled' && !cv.today ? 'bad' : 'ready') : 'none';
    const code = cv && !cv.today ? cv.code : '';
    // 调度器中“今天已处理”还包括网关未开放，界面只能把确实签过的标为已签到。
    const disabled = !!(cv && cv.today && cv.code === 'checkin_disabled');
    return { ...base, state, code: claiming ? '' : code || '', message: code ? (freeKey().MESSAGES[code] || '') : '',
      balanceUsd: cv ? cv.balanceUsd : null,
      checkin: cv ? { auto: cv.auto, today: cv.today && !disabled, disabled, pending: cv.pending || '', awardedUsd: cv.awardedUsd, lastDate: cv.code === 'checkin_disabled' ? '' : cv.lastDate, lastTryAt: cv.lastTryAt, balanceAt: cv.balanceAt } : null,
      balanceAt: cv ? cv.balanceAt : 0, balanceCode: cv ? cv.balanceCode || '' : '', balanceMessage: cv && cv.balanceCode ? (freeKey().MESSAGES[cv.balanceCode] || freeKey().MESSAGES.failed) : '',
      sources: list, models, hasDefaultGroup: !!def, claiming: claiming || '' };
  }
  return { id: 'ascend', status, split, setClaiming: v => { claiming = v || ''; } };
}

function registerTokenChannelsIpc(ipcMain, { dataDir = () => require('../../core/data-dir').getHubDataDir(), checkin = null, sendToRenderer = () => {},
  safeStorage = () => require('electron').safeStorage, onSourcesChanged = async () => {}, providers: extra = [], isCompany = companyEdition, freeClaimTestHook = () => null } = {}) {
  const ascend = createAscendProvider({ dataDir, checkin, isCompany });
  const ck = () => (typeof checkin === 'function' ? checkin() : checkin);
  const providers = [ascend, ...extra];
  const snapshot = () => {
    const channels = [];
    for (const p of providers) {
      try { const c = p.status(); if (c && CHANNEL_STATES.includes(c.state)) channels.push(c); }
      catch (e) { channels.push({ id: p.id, title: p.title || p.id, state: 'bad', code: 'failed', message: '状态读取出错', sources: [], models: [] }); }
    }
    return { ok: true, updatedAt: Date.now(), channels };
  };
  const changed = () => { try { sendToRenderer('token-channels:changed', snapshot()); } catch { /* 窗口不在 */ } };
  const byId = id => providers.find(p => p.id === id);

  ipcMain.handle('token-channels:status', (_e, req = {}) => {
    if (req && req.refresh) {
      const jobs = providers.filter(p => p !== ascend && typeof p.refresh === 'function').map(p => Promise.resolve().then(() => p.refresh({ force: !!req.force })));
      if (jobs.length) void Promise.allSettled(jobs).then(changed);
    }
    return snapshot();
  });

  // 刷新余额：只由用户点「刷新余额」显式触发（要开一次无头浏览器，10–40 秒）；10 分钟内读过直接回缓存并标 cached。
  // 失败给 code + 一句人话，不吞掉（审查 P2-2）。
  ipcMain.handle('token-channels:refresh-balance', async (_e, req = {}) => {
    const c = ck();
    if (!c) return { ok: false, code: 'unavailable', message: '仅公司版可用。', channels: snapshot().channels };
    const { free, def } = ascend.split();
    if (!free && !def) return { ok: false, code: 'no_key', message: '还没有领取免费模型的 key。', channels: snapshot().channels };
    const r = await c.refreshBalance({ force: !!(req && req.force) });
    changed();
    return { ...r, channels: snapshot().channels };
  });

  ipcMain.handle('token-channels:checkin', async (_e, req = {}) => {
    if ((req && req.id || 'ascend') !== 'ascend') return { ok: false, code: 'unsupported', message: '这个通道没有签到。' };
    const checkin = ck();
    if (!checkin) return { ok: false, code: 'unavailable', message: '仅公司版可用。' };
    const r = await checkin.checkinNow();
    changed();
    const { channels } = snapshot();
    const current = channels.find(c => c.id === 'ascend')?.checkin;
    const today = current?.today ?? r.today;
    if (r.code === 'checkin_disabled') {
      if (current?.today) return { ...r, ok: true, already: true, code: '', channels };
      return { ...r, ok: false, today: false, message: '模型网关今日未开放签到。', channels };
    }
    return { ...r, today, channels };
  });

  ipcMain.handle('token-channels:set-auto-checkin', async (_e, req = {}) => {
    const checkin = ck();
    if (!checkin) return { ok: false, code: 'unavailable' };
    const v = checkin.setAuto(!(req && req.enabled === false));
    changed();
    return { ok: true, enabled: v.auto };
  });

  // 一键建网关 default 分组令牌（幂等：本机同名令牌只建一把，再点取回同一把），另存成命名 API 源，不占默认线路。
  let claimDefaultInflight = null;
  ipcMain.handle('token-channels:claim-default', () => {
    if (claimDefaultInflight) return claimDefaultInflight;
    claimDefaultInflight = (async () => {
      if (!isCompany()) return { ok: false, code: 'unavailable', message: '仅公司版可用。' };
      ascend.setClaiming('default'); changed();
      try {
        const progress = p => sendToRenderer('token-channels:progress', { id: 'ascend', group: 'default', ...p });
        // 隔离测试实例不去领真 key（与 api-gateway:claim-free 同一个钩子，生产恒为 null）。
        const hook = freeClaimTestHook();
        const claimed = hook ? await hook.claim() : await freeKey().claimFreeKey({ group: 'default', onStage: progress });
        if (!claimed.ok) return { ok: false, code: claimed.code, message: claimed.message, tookMs: claimed.tookMs };
        progress({ stage: 'saving', text: '已领到 key，正在验证并保存…', elapsedMs: claimed.tookMs });
        const dir = dataDir(), gw = gatewayLib(), lib = apiSourcesLib();
        const baseURL = hook ? hook.baseURL : gw.DEFAULT_BASE_URL;
        const existing = lib.list(dir).find(s => s && s.label === DEFAULT_GROUP_LABEL);
        if (existing && existing.keySet && gw.decryptKey(gw.scope(dir, existing.id), safeStorage()) === claimed.key) {
          if (existing.origin !== ORIGIN_TAG) { try { lib.update(dir, existing.id, { origin: ORIGIN_TAG }); } catch { /* 同上 */ } }
          // 同一把 key 早退也要把顺手签到的结果入账（审查 P2-2）。
          try { const c = ck(); if (c) c.recordCheckin(claimed.checkin || null); } catch { /* 入账失败不影响领取 */ }
          return { ok: true, already: true, sourceId: existing.id, tookMs: claimed.tookMs, checkin: claimed.checkin || null };
        }
        const r = existing
          ? await gw.save(gw.scope(dir, existing.id), { baseURL, apiKey: claimed.key, label: DEFAULT_GROUP_LABEL, origin: ORIGIN_TAG }, { safeStorage: safeStorage() })
          : await lib.add(dir, { label: DEFAULT_GROUP_LABEL, baseURL, apiKey: claimed.key, origin: ORIGIN_TAG }, { safeStorage: safeStorage(), named: true });
        if (!r.ok) return { ok: false, code: r.code || 'failed', message: r.message || freeKey().MESSAGES.failed, tookMs: claimed.tookMs };
        // 挂来源标记（与启动中心 F1 约定 12-09）：origin 'ascend-free' + group 'default'，F1 据此归到免费来源。
        try { lib.update(dir, existing ? existing.id : r.id, { origin: ORIGIN_TAG }); } catch { /* 标记失败不影响使用，label 仍以「（W3 领取）」结尾 */ }
        await onSourcesChanged().catch(() => {});
        // 顺手签到的结果直接入账，不另起浏览器（审查 R2 P1-B）。
        try { const c = ck(); if (c) c.recordCheckin(claimed.checkin || null); } catch { /* 入账失败不影响领取 */ }
        return { ok: true, sourceId: existing ? existing.id : r.id, created: !!claimed.created, tookMs: claimed.tookMs, checkin: claimed.checkin || null };
      } catch (error) { return { ok: false, code: 'failed', message: error.message }; }
      finally { ascend.setClaiming(''); changed(); }
    })().then(r => ({ ...r, channels: snapshot().channels })).finally(() => { claimDefaultInflight = null; });
    return claimDefaultInflight;
  });

  ipcMain.handle('token-channels:probe', async (_e, req = {}) => {
    const p = byId(req && req.id);
    if (!p || typeof p.probe !== 'function') return { ok: false, code: 'unsupported', message: '这个通道不需要探测。', channels: snapshot().channels };
    try { const r = await p.probe({ force: !!req.force }); changed(); return { ok: true, ...r, channels: snapshot().channels }; }
    catch (error) { changed(); return { ok: false, code: 'failed', message: error.message, channels: snapshot().channels }; }
  });

  return { snapshot, changed, providers };
}

module.exports = { registerTokenChannelsIpc, createAscendProvider, capsOf, DEFAULT_GROUP_LABEL, ORIGIN_TAG, CHANNEL_STATES };
