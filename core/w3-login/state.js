'use strict';
// w3 登录中心的纯逻辑（2026-12-06）：状态机、页面判定、免密（xGate）三态判定、胶囊颜色。
// 这里不碰文件、进程和网络，便于单测；落盘、起 Edge、推送事件都在 main/w3-login-center.js。
// 只记状态类别、时间和一句人话原因，绝不出现 Cookie、令牌或带参数的网址。

const STATES = ['unknown', 'checking', 'ok', 'need-login', 'logging-in', 'error'];
const XGATE = ['on', 'off', 'no-xgate', 'unknown'];
const BUSY = new Set(['checking', 'logging-in']);

// 用户看到的一句人话原因（键 → 中文）。界面按键取文案，日志只记键。
const REASONS = {
  'waiting-read': '正在等后台取数，登录排队满 15 秒会先让你登录',
  'waiting-other-read': '正在等后台查询完成，最长约 6 分钟，可取消登录',
  'waiting-write': '正在等提交完成，通常几十秒，最长约 10 分钟，请勿重复提交',
  'waiting-room': '正在等会议室等功能释放登录资料，约 1 分钟，预订不会中断',
  'waiting-close': '登录已确认，正在收尾，最多等 30 秒',
  'waiting-profile': '上一个 Edge 还在关闭，关完自动继续，最多等 30 秒',
  expired: 'w3 登录已失效',
  'not-logged-in': '还没有登录 w3',
  cancelled: '登录窗口被关闭，已取消',
  timeout: '5 分钟没完成登录，已超时',
  'login-no-progress': '1 分钟内没确认登录，请检查公司网络后重试',
  'check-timeout': '检查登录超时，稍后会再试',
  network: '公司网络不通（没连上 w3 门户）',
  'no-edge': '本机没有找到 Edge 浏览器：HUB-H 的 w3 登录要用 Microsoft Edge。安装或修复 Edge 后点「重试」；领免费模型也可以改用网页领取或部门 key',
  busy: '登录资料正被占用，稍后会再试',
  'close-incomplete': '登录资料还被上一个 Edge 占着。请稍后重试，仍被占用请点一键反馈',
  'edge-unverified': '两个后台 Edge 尚未退出，无法核实进程身份。请稍后重试，仍失败请点一键反馈',
  'profile-reset': '登录资料损坏，已重置，需要重新登录一次',
  'edge-failed': 'Edge 没能启动，稍后会再试',
  'edge-busy': '后台浏览器正被别的功能（如帖子同步）占用，这次没查成；1 分钟后会自动再查，也可稍等片刻点「重试」',
  'edge-compat': 'Edge 被设了兼容性选项（例如「以管理员身份运行」），HUB-H 打不开它。点「一键取消」清掉 Edge 的兼容性设置（只影响 Edge），然后自动重新登录',
  'low-memory': '电脑可用内存不足，暂时打不开登录用的浏览器。关掉占内存的程序后点重试。',
  'signed-out': '已退出 w3 登录，自动登录已暂停',
  'pipe-retry': 'Edge 的安全通道暂未连上，请稍后重试',
  'browser-cancelled': '已取消浏览器登录',
  'browser-failed': '默认浏览器那边没能完成登录（没打开、没带回登录或网络不通），可再点「手动登录」重试',
  'xgate-trying': '正在免密登录',
  'chain-exhausted': 'w3 暂时登不上：几种登录方式都没成功',
  'newbie-timeout': '3 分钟还没登上 w3：可以换一种方式登录，或改用部门 key / 网页领取',
  'browser-still-waiting': '还在等你在浏览器里登录',
  'browser-busy': '已有一个浏览器登录在进行中，请先在浏览器里完成或取消',
  'pipe-unsupported': 'Edge 安全通道仍未连上，请点手动登录重试，仍失败请点一键反馈',
};
function reasonText(key, { freeMB, pipeHandoff, edgeClosing, reason, pipeRetryAt, browserLoginAvailable, paused } = {}, translate = (s, value) => s.replace('{0}', value)) {
  if (pipeHandoff && key === 'pipe-unsupported') {
    if (edgeClosing) return translate('这台电脑上 HUB-H 用不了 w3 单点登录。') + translate(REASONS['close-incomplete']);
    const failed = reason === 'edge-open-failed' ? translate('没能打开 Edge，请手动打开。') : '';
    return failed + translate('这台电脑上 HUB-H 用不了 w3 单点登录。帖子、门户和考勤仍可借用 Edge 登录。请在 Edge 里登录一次 w3，再回到相应功能刷新');
  }
  if (key === 'pipe-unsupported') {
    const hint = browserLoginAvailable
      ? translate('Edge 安全通道已断开。点「手动登录」用默认浏览器登录，回到这里确认结果')
      : translate(REASONS[key]);
    if (paused || !(pipeRetryAt > Date.now())) return hint;
    const time = new Date(pipeRetryAt).toTimeString().slice(0, 8);
    return hint + translate('。HUB-H 会依次间隔 1、5、15 分钟自动再试，下次在 {0}。', time);
  }
  if (key === 'low-memory' && Number.isFinite(freeMB)) {
    return translate('电脑可用内存只剩 {0} GB，暂时打不开登录用的浏览器。关掉占内存的程序后点重试。', (freeMB / 1024).toFixed(1));
  }
  return REASONS[key] ? translate(REASONS[key]) : '';
}

const LOGIN_HOST = /^(login|sso|uniportal)\./i;

function initialStatus(persisted = {}) {
  const p = persisted && typeof persisted === 'object' ? persisted : {};
  return {
    state: 'unknown',
    paused: p.paused === true,
    logoutIncomplete: p.paused === true && p.logoutIncomplete === true,
    lastConfirmedAt: Number(p.lastConfirmedAt) || 0,
    xgate: XGATE.includes(p.xgate) && (p.xgate !== 'on' || p.xgateVerified === true) ? p.xgate : 'unknown',
    xgateAt: Number(p.xgateAt) || 0,
    // 门户/单点 Cookie 最早过期时刻（毫秒，只是时间，不含凭据；按需确认据此免开 Edge，2026-12-10）。
    ssoExpiresAt: p.paused !== true && Number.isFinite(Number(p.ssoExpiresAt)) && Number(p.ssoExpiresAt) > 0 ? Number(p.ssoExpiresAt) : 0,
    reason: p.paused === true ? 'signed-out' : '',
    busySince: 0,
  };
}

// 只把可以落盘的字段挑出来（没有任何凭据）。
function persistable(s) {
  return { paused: !!s.paused, logoutIncomplete: !!s.logoutIncomplete, lastConfirmedAt: s.lastConfirmedAt || 0,
    xgate: s.xgate, xgateAt: s.xgateAt || 0, xgateVerified: s.xgate === 'on', ssoExpiresAt: s.ssoExpiresAt || 0 };
}

// 状态机：返回新对象，不改入参。非法动作原样返回。
// 动作：{type:'start', kind:'check'|'login', at} / {type:'result', outcome:'ok'|'need-login'|'error', reason, xgate, at}
//      / {type:'logout', at} / {type:'resume'}
function reduce(s, a) {
  if (!a || typeof a !== 'object') return s;
  switch (a.type) {
    case 'start': {
      if (a.kind === 'check' && BUSY.has(s.state)) return s;
      if (a.kind === 'login' && s.state === 'logging-in') return s;
      return { ...s, state: a.kind === 'login' ? 'logging-in' : 'checking', busySince: a.at || Date.now(), reason: '', freeMB: undefined, retryAction: undefined, paused: a.kind === 'login' ? false : s.paused, logoutIncomplete: a.kind === 'login' ? false : s.logoutIncomplete };
    }
    case 'result': {
      const next = { ...s, busySince: 0, reason: a.reason || '', freeMB: a.freeMB, retryAction: a.retryAction };
      if (a.outcome === 'ok') { next.state = 'ok'; next.lastConfirmedAt = a.at || Date.now(); next.reason = ''; }
      else if (a.outcome === 'need-login') { next.state = 'need-login'; next.ssoExpiresAt = 0; if (!next.reason) next.reason = s.lastConfirmedAt ? 'expired' : 'not-logged-in'; }
      else { next.state = 'error'; if (!next.reason) next.reason = 'edge-failed'; }
      // 出错时沿用的旧结论不算新证据，不刷新时间（3 小时复查按它算，2026-12-08）。
      // xgateKept：沿用已确认的「免密开着」（这次没新证据也没反证，2026-12-09），时间仍记最后一次真确认的时刻。
      if (XGATE.includes(a.xgate)) { next.xgate = a.xgate; if (a.outcome !== 'error' && !a.xgateKept && (a.xgate !== 'unknown' || s.xgate === 'unknown')) next.xgateAt = a.at || Date.now(); }
      return next;
    }
    case 'logout':
      return { ...s, state: 'need-login', paused: true, logoutIncomplete: true, reason: 'signed-out', freeMB: undefined, retryAction: undefined, busySince: 0, lastConfirmedAt: 0, ssoExpiresAt: 0 };
    case 'resume':
      return s.paused ? { ...s, paused: false, reason: s.reason === 'signed-out' ? '' : s.reason } : s;
    default:
      return s;
  }
}

// 免密三态判定（负责人决定 ⑤，取代设计 v2 §6）。obs：{ outcome:'ok'|'need-login'|'error', xgateOk, manualInput, xgatePort:'running'|'absent'|'unknown' }。
//   on：本次登录/确认观察到登录站的 xGate 请求完成，期间没有用户输入。
//   停在密码页时，按 18080 是否可连判 off / no-xgate。
//   其余（直接复用已有会话、扫码、判断不了）判 unknown（界面显示「未确认」）。出错时保持上次结论。
//   例外（2026-12-09，用户在 280 上报「开着免密却显示未确认」）：上次已确认 on 时，复用会话这类「给不出证据」的结果保持 on；
//   只有反证才改掉它：停在密码页且 18080 可连（off）、18080 不在（登录时 no-xgate，已登录时降为 unknown）、
//   或本次登录要用户自己输入才登上（unknown）。真关掉免密的人下次会话过期时必停在密码页，会被改成 off。
function xgateVerdict(obs = {}, prev = 'unknown') {
  const port = obs.xgatePort;
  if (obs.outcome === 'error') return prev;
  if (obs.outcome === 'ok' && obs.xgateOk && !obs.manualInput) return 'on';
  if (obs.outcome === 'need-login' && port === 'absent') return 'no-xgate';
  // 登录页发了免密请求却被浏览器拦下（没到 xGate）：说明不了免密开没开，判「未确认」，不提示用户去开已经开着的免密（2026-12-08）。
  const fresh = obs.outcome === 'need-login' && !obs.xgateBlocked && port === 'running' ? 'off' : 'unknown';
  if (fresh === 'unknown' && prev === 'on' && port !== 'absent' && !(obs.outcome === 'ok' && obs.manualInput)) return 'on';
  return fresh;
}
// 这次的 on 是不是「沿用」而非新证据（沿用时不刷新免密确认时间）。
function xgateKept(obs = {}, prev = 'unknown') {
  return prev === 'on' && obs.outcome !== 'error' && xgateVerdict(obs, prev) === 'on' && !(obs.outcome === 'ok' && obs.xgateOk && !obs.manualInput);
}

// 页面判定器 v2（设计审 Codex ⑥、Antigravity P1-2/P1-3）：按采样逐次喂入，满足条件时给出结论。
// sample：{ host, pwd（可交互密码框：可见且可用）, xgateTrying（页面在「正在尝试 xGate 免密登录」）, account（门户账号接口返回了账号）,
//          textLen, netError }，t 为毫秒时间戳。
//   已登录：真门户看账号接口（account 为真即成立，任何同域正文页都不算）；只有 useAccount=false（本机假门户测试）才退回「正文 > minText 持续 okMs」；
//   未登录：可交互密码框持续 pwdMs（默认 15 秒）且不在 xGate 尝试态；登录站上没有密码框时不计时（免密跳转可能要几十秒）；
//   网络错误、或落到既非门户也非登录站的页面持续 strayMs → error/network（不误判未登录）；总预算 budgetMs → error/check-timeout。
function createPageJudge({ portalHost, useAccount = true, pwdMs = 15000, okMs = 3000, strayMs = 15000, budgetMs = 45000, minText = 50, startedAt = Date.now() } = {}) {
  let pwdSince = 0, okSince = 0, straySince = 0;
  const seen = { viaLoginHost: false };
  function feed(sample = {}, t = Date.now()) {
    const host = String(sample.host || '').toLowerCase();
    if (LOGIN_HOST.test(host)) seen.viaLoginHost = true;
    if (sample.netError) return { outcome: 'error', reason: 'network', ...seen };
    const onPortal = !!portalHost && (host === portalHost || host.endsWith('.' + portalHost));
    if (useAccount ? (onPortal && sample.account) : false) return { outcome: 'ok', reason: '', ...seen };
    if (sample.pwd && !sample.xgateTrying) {
      okSince = 0; straySince = 0;
      pwdSince = pwdSince || t;
      if (t - pwdSince >= pwdMs) return { outcome: 'need-login', reason: '', ...seen };
    } else {
      pwdSince = 0;
      if (!useAccount && onPortal && !sample.pwd && Number(sample.textLen) > minText) {
        straySince = 0;
        okSince = okSince || t;
        if (t - okSince >= okMs) return { outcome: 'ok', reason: '', ...seen };
      } else {
        okSince = 0;
        const stray = host && !onPortal && !LOGIN_HOST.test(host) && !/^(about|chrome|edge)/.test(host);
        if (stray) { straySince = straySince || t; if (t - straySince >= strayMs) return { outcome: 'error', reason: 'network', ...seen }; }
        else straySince = 0;
      }
    }
    if (t - startedAt >= budgetMs) return { outcome: 'error', reason: 'check-timeout', ...seen };
    return null;
  }
  return { feed, get seen() { return { ...seen }; } };
}

// 胶囊色调：ok 绿；busy 转圈；need-login/paused 灰；unknown/error、或没开免密且距上次确认超过 staleMs，琥珀（待确认）。
function pillTone(s, now = Date.now(), staleMs = 4 * 3600000) {
  if (!s) return 'pending';
  if (BUSY.has(s.state) && !s.bgChecking) return 'busy';
  if (s.paused) return 'off';
  if (s.state === 'need-login') return s.reason === 'expired' ? 'expired' : 'off'; // 登过又失效：琥珀；从没登过：灰（设计审 Antigravity P1-8）
  if (s.state === 'ok') {
    if (s.xgate !== 'on' && s.lastConfirmedAt && now - s.lastConfirmedAt > staleMs) return 'pending';
    return 'ok';
  }
  return 'pending';
}

// 去掉网址里的参数和片段，只留域名+路径前 40 字（防一次性登录票据进日志）。
function safeUrl(u) {
  try { const x = new URL(String(u)); return x.host + x.pathname.slice(0, 40); } catch { return ''; }
}

// 「退出 w3 登录」只在有登录可退时给（2026-12-10 用户反馈：一直提示没找到 Edge 却有退出按钮，分不清登上没有）：
// 登上过（lastConfirmedAt）、正登着（ok）、或上次退出没完成；正在登录、已退出（暂停）时不给。
function canLogout(s) {
  if (!s || s.state === 'logging-in') return false;
  if (s.logoutIncomplete) return true;
  if (s.paused) return false;
  return s.state === 'ok' || !!s.lastConfirmedAt || !!s.hasSession || !!s.parked; // parked：浏览器里登好、暂存待写入（首次也能退出撤销，复审 r2 P1-5） // hasSession：登录中心登上时写的标记还在（状态文件丢了也能退）
}
// 出错那一行：登上过的先说上次确认的时间，再说这次为什么没能确认，不让「出错」和「已登录」互相打架。
function errorDetail(s, reason, hhmm, translate = (str, ...v) => v.reduce((x, y, i) => x.replace(`{${i}}`, () => y), str)) {
  if (!s || !s.lastConfirmedAt || !reason) return reason;
  return translate('上次 {0} 已确认登录；这次没能确认：{1}', hhmm(s.lastConfirmedAt), reason);
}

module.exports = { STATES, XGATE, REASONS, reasonText, canLogout, errorDetail, initialStatus, persistable, reduce, xgateVerdict, xgateKept, createPageJudge, pillTone, safeUrl, LOGIN_HOST };
