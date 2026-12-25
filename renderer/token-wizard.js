'use strict';
// Token 页「一键配齐」（2026-12-09，T2 向导控制台）：5 步依次执行，每步必有终态——
// 完成、失败（原因 + 重试）或跳过（原因 + 下一步）。点下去立即进入「进行中」；页面关掉也继续跑，跑完由宿主提示。
// 只在用户点「一键配齐 / 重试」时触网；没点过不建任何定时器（怠速零开销）。数据全部来自现有 IPC：
//   api-gateway:claim-free（W3 认证 + free 令牌 + 首签）、token-channels:*（default 令牌、签到、自动签到开关）。

// 以后要接：先在 main/ipc/token-channels-handlers.js 的 providers 注册后台，再在这里加步骤。
const STEPS = Object.freeze([
  { id: 'w3', name: 'W3 身份认证', desc: '复用本机 Edge 的 W3 登录态', est: 8 },
  { id: 'key', name: '领取模型网关 API Key', desc: '创建 free 分组令牌（AI HUB-H · 机器码）', est: 15 },
  { id: 'def', name: '创建 default 分组令牌', desc: '用于主力、生图与语音模型', est: 15 },
  { id: 'ck', name: '完成首次签到', desc: '领取当日签到额度', est: 4 },
  { id: 'auto', name: '开启每日自动签到', desc: '每天早上 8 点后在后台执行', est: 1 },
]);
const TOTAL_EST = STEPS.reduce((s, x) => s + x.est, 0);

// 失败原因：现象 + 原因 + 操作（文案口吻规范），按主进程返回的 code 取；没有对应项时用主进程原文。
const REASONS = Object.freeze({
  rate_limited: '模型网关限流（请求过于频繁），约 1 分钟后重试。',
  no_sso: '未找到模型网关的 W3 登录入口，网关可能正在维护。',
  create_failed: 'W3 认证已通过，但网关未允许创建令牌。可打开网站手动创建。',
  key_failed: '令牌已创建，但未取到完整 Key。可打开网站复制后粘贴。',
  needs_login: '本机 Edge 未登录 W3。点「登录 W3 并继续」，登录后自动重试。',
  no_edge: '本机未检测到 Edge 浏览器，无法自动认证。可打开网站手动领取。',
  unreachable: '无法连接模型网关（仅限公司内网）。连接公司网络后重试。',
  cooldown: '距离上次尝试不足 1 分钟，请稍后重试。',
  checkin_disabled: '模型网关今日未开放签到。',
  pending_day: '网关还没到新的一天，稍后自动再签',
  pending_day_manual: '网关还没到新的一天，请稍后再点一次签到',
  not_company: '仅公司版可用：需连接公司内网。',
  failed: '操作未完成。可重试，或打开网站手动处理。',
});
const W3_CODES = new Set(['needs_login', 'no_edge', 'no_sso', 'unreachable', 'not_company']);
const reason = r => REASONS[r && r.code] || (r && (r.message || r.error)) || REASONS.failed;
const pendingMsg = mode => (mode === 'manual' ? REASONS.pending_day_manual : REASONS.pending_day);
const usd = v => (v == null || !Number.isFinite(Number(v)) ? '' : '$' + Number(v).toFixed(2));
// 网关额度单位：500000 = 1 美元（与 main/ascend-free-key.js 的 QUOTA_PER_USD 一致）。
const QUOTA_PER_USD = 500000;

function freshSteps() { return Object.fromEntries(STEPS.map(s => [s.id, { st: 'wait', msg: '', ms: 0, startedAt: 0, code: '' }])); }
const findChannel = (snap, id) => (snap && Array.isArray(snap.channels) ? snap.channels.find(c => c && c.id === id) : null) || null;
const hasGroup = (ch, group) => !!(ch && Array.isArray(ch.sources) && ch.sources.some(s => s && s.group === group));

// 按当前真实状态推出每一步的结论（没跑过一键配齐、或重开页面时用）；推不出的保持「待执行」。
function deriveSteps(snap) {
  const steps = freshSteps();
  const ascend = findChannel(snap, 'ascend');
  if (ascend && ascend.state === 'unavailable') {
    for (const id of ['w3', 'key', 'def', 'ck', 'auto']) Object.assign(steps[id], { st: 'skip', msg: ascend.message || REASONS.not_company, code: ascend.code || 'not_company' });
  } else if (ascend) {
    if (hasGroup(ascend, 'free')) { Object.assign(steps.w3, { st: 'ok', msg: '已认证' }); Object.assign(steps.key, { st: 'ok', msg: '已有 free 分组令牌' }); }
    if (ascend.hasDefaultGroup || hasGroup(ascend, 'default')) Object.assign(steps.def, { st: 'ok', msg: '已有 default 分组令牌' });
    const ck = ascend.checkin;
    if (ck && ck.disabled) Object.assign(steps.ck, { st: 'skip', msg: REASONS.checkin_disabled, code: 'checkin_disabled' });
    else if (ck && ck.today) Object.assign(steps.ck, { st: 'ok', msg: ck.awardedUsd != null ? '今日已签到 +' + usd(ck.awardedUsd) : '今日已签到' });
    else if (ck && ck.pending) Object.assign(steps.ck, { st: 'skip', msg: pendingMsg(ck.pending), code: 'pending_day' });
    // 后台自动签到没成：把原因写在这一步上，可就地重试。
    else if (ascend.state === 'bad' && ascend.code) Object.assign(steps.ck, { st: 'fail', msg: reason(ascend), code: ascend.code });
    if (ck && ck.auto && (hasGroup(ascend, 'free') || hasGroup(ascend, 'default'))) Object.assign(steps.auto, { st: 'ok', msg: '已开启' });
  }
  return steps;
}

function createTokenWizard({ ipcRenderer, onChange = () => {}, onTick = null, onFinish = () => {}, now = () => Date.now(), minRunMs = 400, setInterval: si = globalThis.setInterval, clearInterval: ci = globalThis.clearInterval }) {
  const state = { running: false, cur: '', startedAt: 0, finishedAt: 0, ran: false, steps: freshSteps(), progress: '', bg: false };
  let snap = null, ticker = null, queue = [];
  const emit = () => { try { onChange(view()); } catch { /* 界面已关 */ } };
  function view() {
    const steps = STEPS.map(s => ({ ...s, ...state.steps[s.id], sec: secOf(state.steps[s.id]) }));
    const done = steps.filter(s => ['ok', 'fail', 'skip'].includes(s.st)).length;
    return { running: state.running, cur: state.cur, ran: state.ran, bg: state.bg, startedAt: state.startedAt, finishedAt: state.finishedAt, progress: state.progress,
      elapsed: state.running ? Math.floor((now() - state.startedAt) / 1000) : Math.round((state.finishedAt - state.startedAt) / 1000) || 0,
      steps, done, total: STEPS.length, fails: steps.filter(s => s.st === 'fail'), skips: steps.filter(s => s.st === 'skip'),
      left: steps.filter(s => s.st === 'wait' || s.st === 'run').reduce((a, s) => a + s.est, 0) };
  }
  function secOf(s) { return s.st === 'run' ? Math.floor((now() - s.startedAt) / 1000) : Math.round((s.ms || 0) / 1000); }
  function set(id, patch) { Object.assign(state.steps[id], patch); emit(); }
  const settleNow = (id, st, msg, extra = {}) => set(id, { st, msg, ms: now() - (state.steps[id].startedAt || now()), at: now(), ...extra });
  // 每步「进行中」至少停留 minRunMs，瞬间完成的步骤也看得到转圈，不会像没点上。
  const settle = async (id, ...rest) => {
    const left = minRunMs - (now() - (state.steps[id].startedAt || 0));
    if (left > 0) await new Promise(r => setTimeout(r, left));
    settleNow(id, ...rest);
  };
  const begin = id => { state.cur = id; set(id, { st: 'run', msg: '', startedAt: now(), ms: 0, code: '' }); };
  async function status(refresh = false) {
    try { const r = await ipcRenderer.invoke('token-channels:status', refresh ? { refresh: true } : {}); if (r && Array.isArray(r.channels)) snap = r; } catch { /* 读不到沿用上一份 */ }
    return snap;
  }
  const ascend = () => findChannel(snap, 'ascend');

  // 第 1、2 步：已有 free 令牌就沿用；否则跑一趟领取（后台无头 Edge），按阶段点亮两步。
  async function stepW3AndKey() {
    const a = ascend();
    if (a && a.state === 'unavailable') { for (const id of ['w3', 'key']) { begin(id); await settle(id, 'skip', a.message || REASONS.not_company, { code: a.code }); } return; }
    if (hasGroup(a, 'free')) { begin('w3'); await settle('w3', 'ok', '已认证'); begin('key'); await settle('key', 'ok', '已有 free 分组令牌，沿用'); return; }
    begin('w3');
    const onProgress = (_e, p) => {
      if (!p) return;
      state.progress = p.text || state.progress;
      // 「checking-login」只表示开始核对登录态，还不知道登没登上：第 1 步保持进行中，等领取结果再定（审查 P1-3）。
      emit();
    };
    ipcRenderer.on('api-gateway:claim-progress', onProgress);
    let r;
    try { r = await ipcRenderer.invoke('api-gateway:claim-free', {}); }
    catch (error) { r = { ok: false, code: 'failed', error: error.message }; }
    finally { ipcRenderer.removeListener('api-gateway:claim-progress', onProgress); state.progress = ''; }
    if (r && r.ok) {
      // 领 key 时网关顺手签了到：记下结果，第 4 步直接沿用，不再起一趟无头 Edge（审查 P1-5）。
      state.claimPendingAt = r.checkin && r.checkin.notToday ? now() : 0;
      if (r.checkin && r.checkin.done && !r.checkin.notToday) state.claimCheckin = { ...r.checkin, date: new Date(now()).toDateString() };
      if (state.steps.w3.st === 'run') { settleNow('w3', 'ok', '已复用 Edge 登录态'); begin('key'); }
      await settle('key', 'ok', r.target === 'source' ? '已另存为免费模型 API 源' : '已保存为默认线路');
      return;
    }
    const code = (r && r.code) || 'failed';
    if (W3_CODES.has(code)) { await settle('w3', 'fail', reason(r), { code }); set('key', { st: 'skip', msg: '需先完成 W3 身份认证', code: 'dep' }); return; }
    if (state.steps.w3.st === 'run') settleNow('w3', 'ok', '已复用 Edge 登录态');
    if (state.steps.key.st !== 'run') begin('key');
    await settle('key', 'fail', reason(r), { code });
  }
  const keyReady = () => state.steps.key.st === 'ok' || hasGroup(ascend(), 'free');
  async function stepDefault() {
    begin('def');
    const a = ascend();
    if (a && a.state === 'unavailable') return settle('def', 'skip', a.message || REASONS.not_company, { code: a.code });
    if (a && (a.hasDefaultGroup || hasGroup(a, 'default'))) return settle('def', 'ok', '已有 default 分组令牌，沿用');
    if (!keyReady()) return settle('def', 'skip', '需先领取 API Key', { code: 'dep' });
    const onProgress = (_e, p) => { if (p && p.text) { state.progress = p.text; emit(); } };
    ipcRenderer.on('token-channels:progress', onProgress);
    let r;
    try { r = await ipcRenderer.invoke('token-channels:claim-default'); }
    catch (error) { r = { ok: false, code: 'failed', message: error.message }; }
    finally { ipcRenderer.removeListener('token-channels:progress', onProgress); state.progress = ''; }
    if (r && Array.isArray(r.channels)) snap = { ...(snap || {}), channels: r.channels };
    if (r && r.ok) return settle('def', 'ok', r.already ? '已有 default 分组令牌，沿用' : '已创建并加密保存');
    return settle('def', 'fail', reason(r), { code: (r && r.code) || 'failed' });
  }
  async function stepCheckin() {
    begin('ck');
    const a = ascend();
    if (a && a.state === 'unavailable') return settle('ck', 'skip', a.message || REASONS.not_company, { code: a.code });
    if (a && a.checkin && a.checkin.disabled) return settle('ck', 'skip', REASONS.checkin_disabled, { code: 'checkin_disabled' });
    if (a && a.checkin && a.checkin.today) return settle('ck', 'ok', a.checkin.awardedUsd != null ? '今日已签到 +' + usd(a.checkin.awardedUsd) : '今日已签到');
    const cc = state.claimCheckin;
    if (cc && cc.date === new Date(now()).toDateString()) return settle('ck', 'ok', cc.quota != null ? '领取时已签到 +' + usd(cc.quota / QUOTA_PER_USD) : '领取时已签到');
    // 领 key 时刚问过、网关还没到今天：不马上再开一趟无头 Edge，交给后台稍后再签。
    if (state.claimPendingAt && now() - state.claimPendingAt < 10 * 60_000) return settle('ck', 'skip', pendingMsg(a && a.checkin && a.checkin.pending), { code: 'pending_day' });
    if (!keyReady()) return settle('ck', 'skip', '需先领取 API Key', { code: 'dep' });
    let r;
    try { r = await ipcRenderer.invoke('token-channels:checkin', { id: 'ascend' }); }
    catch (error) { r = { ok: false, code: 'failed', message: error.message }; }
    if (r && Array.isArray(r.channels)) snap = { ...(snap || {}), channels: r.channels };
    if (r && (r.ok || r.already || r.today)) return settle('ck', 'ok', r.awardedUsd != null ? '+' + usd(r.awardedUsd) : '今日已签到');
    if (r && r.code === 'pending_day') return settle('ck', 'skip', pendingMsg(r.pending), { code: r.code });
    if (r && r.code === 'checkin_disabled') return settle('ck', 'skip', REASONS.checkin_disabled, { code: r.code });
    return settle('ck', 'fail', reason(r), { code: (r && r.code) || 'failed' });
  }
  async function stepAuto() {
    begin('auto');
    const a = ascend();
    if (a && a.state === 'unavailable') return settle('auto', 'skip', a.message || REASONS.not_company, { code: a.code });
    if (!keyReady() && !(a && hasGroup(a, 'default'))) return settle('auto', 'skip', '需先领取 API Key', { code: 'dep' });
    let r;
    try { r = await ipcRenderer.invoke('token-channels:set-auto-checkin', { enabled: true }); }
    catch (error) { r = { ok: false, code: 'failed', message: error.message }; }
    return r && r.ok ? settle('auto', 'ok', '已开启') : settle('auto', 'fail', reason(r), { code: (r && r.code) || 'failed' });
  }
  const RUNNERS = { def: stepDefault, ck: stepCheckin, auto: stepAuto };

  async function runIds(ids) {
    state.running = true; state.ran = true; state.bg = false; state.startedAt = now(); state.finishedAt = 0;
    for (const id of ids) if (state.steps[id]) Object.assign(state.steps[id], { st: 'wait', msg: '', ms: 0, code: '' });
    emit();
    // 只在执行期间每秒刷新一次已用秒数，结束即清掉。
    if (si && !ticker) ticker = si(() => { try { (onTick || onChange)(view()); } catch { /* 界面已关 */ } }, 1000);
    try {
      await status(false);
      const list = STEPS.map(s => s.id).filter(id => ids.includes(id));
      for (let i = 0; i < list.length; i++) {
        const id = list[i];
        if (state.steps[id].st !== 'wait') continue; // 第 1 步带出第 2 步时已结束
        try {
          if (id === 'w3' || id === 'key') await stepW3AndKey();
          else await RUNNERS[id]();
        } catch (error) { if (state.steps[id].st === 'run') settleNow(id, 'fail', REASONS.failed + '（' + error.message + '）', { code: 'failed' }); }
        if (id === 'key' || id === 'w3') await status(false);
      }
      await status(false);
    } finally {
      if (ticker && ci) ci(ticker);
      ticker = null; state.running = false; state.cur = ''; state.finishedAt = now();
      emit();
      try { onFinish(view()); } catch { /* 宿主没接 */ }
      const next = queue.shift();
      if (next) void runIds(next);
    }
  }
  // 一键配齐：跑全部 5 步（已完成的步骤会快速确认后沿用，不重复领取）。
  function start() { if (state.running) return false; void runIds(STEPS.map(s => s.id)); return true; }
  // 单步重试：失败的这一步，加上因它而跳过的后续步骤。
  function retry(id) {
    if (!state.steps[id]) return false;
    const ids = [id];
    if (id === 'w3' || id === 'key') ids.push('w3', 'key', ...['def', 'ck', 'auto'].filter(x => state.steps[x].code === 'dep' || state.steps[x].st === 'wait'));
    if (state.running) { queue.push([...new Set(ids)]); set(id, { st: 'wait', msg: '已加入队列，当前步骤结束后执行' }); return true; }
    void runIds([...new Set(ids)]);
    return true;
  }
  function retryFailed() {
    const ids = STEPS.map(s => s.id).filter(id => state.steps[id].st === 'fail' || state.steps[id].code === 'dep');
    if (!ids.length || state.running) return false;
    if (ids.includes('w3') || ids.includes('key')) ids.push('w3', 'key');
    void runIds([...new Set(ids)]);
    return true;
  }
  // 页面打开时按真实状态补齐结论：已完成的步骤以真实状态为准，这次会话里失败过的保留原因。
  function adopt(snapshot) {
    if (snapshot && Array.isArray(snapshot.channels)) snap = snapshot;
    if (state.running) return;
    const derived = deriveSteps(snap);
    for (const s of STEPS) {
      const mine = state.steps[s.id], real = derived[s.id];
      const oldCheckin = s.id === 'ck' && (mine.st === 'ok' || mine.code === 'checkin_disabled' || mine.code === 'pending_day') &&
        findChannel(snap, 'ascend')?.checkin && state.claimCheckin?.date !== new Date(now()).toDateString();
      if (real.st === 'ok' || !state.ran || mine.st === 'wait' || real.code === 'checkin_disabled' || real.code === 'pending_day' || oldCheckin) Object.assign(mine, { st: real.st, msg: real.msg, code: real.code, ms: mine.st === real.st ? mine.ms : 0 });
    }
  }
  function toBackground() { state.bg = true; emit(); }
  return { start, retry, retryFailed, adopt, toBackground, view, snapshot: () => snap, isRunning: () => state.running, hasTicker: () => !!ticker };
}

module.exports = { STEPS, TOTAL_EST, REASONS, createTokenWizard, deriveSteps, findChannel, hasGroup, usd };
