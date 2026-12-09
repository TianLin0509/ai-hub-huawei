'use strict';
// CodeAgent 个人令牌临期静默续期（2026-12-09）：公司模型反代读的是本机 CodeAgent 个人账号令牌（~/.cac/.credentials.json），
// 令牌一过点，会话中途就开始报「需要登录」，要用户自己开一次 CodeAgent 才恢复。
// 做法：每 10 分钟只读一次凭据文件的元数据（登录方式、到期时间、有没有续期材料），不解密、不碰令牌本身；
// 剩余不到 30 分钟且有续期材料时，在后台无窗口起一次 CodeAgent 自带的 serve、读一下模型清单——CodeAgent 启动鉴权时
// 自己会用续期材料换新令牌并按它自己的格式（DPAPI 密文）原子写回（2026-10-25 公司实测：过期两天的号一启动就续上）。
// 续期动作交给 CodeAgent 自己做，Hub 不解密、不改写这份文件，令牌明文不经过 Hub、不进日志；
// 也不自己去调续期接口，免得续期材料轮换后把 CodeAgent 原来的登录踢掉。
// 没装或没登录 CodeAgent（凭据文件不存在）时什么都不做，零打扰。续期失败只记日志，20 分钟后再试。
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const RENEW_BEFORE_MS = 30 * 60 * 1000;
const RETRY_GAP_MS = 20 * 60 * 1000;

// 到期时间可能是毫秒或秒（不同登录方式、不同版本）：小于 1e12 按秒算。
function expiryMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

function defaultReadCredentials(configDir) {
  return require('../codeagent-pool').readCredentials(configDir);
}

function defaultConfig() {
  const c = require('../codeagent-config').resolveCodeAgentConfig(process.env);
  return { command: c.command, configDirEnv: c.configDirEnv, configDir: c.configDir };
}

// 起一次临时 serve（同一时间只有一个，用完连进程树一起结束），读模型清单触发 CodeAgent 自己的鉴权与续期。
async function defaultRenew({ config, dataDir }) {
  const serve = require('../codeagent-serve');
  if (!serve.serveEnabled(dataDir)) return { ok: false, error: 'serve 已关闭' };
  const pool = require('../codeagent-pool');
  return serve.withAccountServe({ ...config, dataDir, cwd: pool.probeCwd(dataDir), readyTimeoutMs: 20000 }, async ({ get }) => {
    const r = await get('/api/v2/config/providers', { retries: 1 });
    return r.ok ? { ok: true } : { ok: false, error: String(r.error || '读模型清单失败').slice(0, 80) };
  });
}

function createTokenKeeper({
  dataDir = '', getConfig = defaultConfig, readCredentials = defaultReadCredentials, renew = defaultRenew,
  now = Date.now, logger = console, intervalMs = CHECK_INTERVAL_MS, renewBeforeMs = RENEW_BEFORE_MS, retryGapMs = RETRY_GAP_MS,
  timers = { setInterval: (f, ms) => setInterval(f, ms), clearInterval: t => clearInterval(t), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: t => clearTimeout(t) },
} = {}) {
  let timer = null, kick = null, running = null, lastAttempt = 0, last = { state: 'idle' };

  const note = (state, extra = {}) => { last = { state, at: now(), ...extra }; return last; };
  const log = (msg) => { try { logger.info?.(`[token-keeper] ${msg}`); } catch { /* 日志失败不影响 */ } };

  async function checkOnce() {
    let config;
    try { config = getConfig(); } catch { return note('no-config'); }
    if (!config || !config.configDir) return note('no-config');
    let before;
    try { before = readCredentials(config.configDir); } catch { return note('unreadable'); }
    if (!before || !before.present) return note(before && before.reason === 'missing' ? 'absent' : 'unreadable');
    const exp = expiryMs(before.expiresAt);
    if (!exp) return note('no-expiry');
    const left = exp - now();
    if (left > renewBeforeMs) return note('ok', { leftMin: Math.floor(left / 60000) });
    const renewable = !!before.renewable || before.method === 'devuc';
    if (!renewable) return note('not-renewable', { leftMin: Math.floor(left / 60000) });
    if (lastAttempt && now() - lastAttempt < retryGapMs) return note('backoff', { leftMin: Math.floor(left / 60000) });
    lastAttempt = now();
    let r;
    try { r = await renew({ config, dataDir }); } catch (e) { r = { ok: false, error: String((e && e.message) || e).slice(0, 80) }; }
    let after = null;
    try { after = readCredentials(config.configDir); } catch { after = null; }
    const nextExp = expiryMs(after && after.expiresAt);
    if (nextExp && nextExp > exp) {
      log(`令牌已静默续期（${before.method || '未知方式'}，剩余 ${Math.floor(left / 60000)} 分钟 → ${Math.floor((nextExp - now()) / 60000)} 分钟）`);
      return note('renewed', { leftMin: Math.floor((nextExp - now()) / 60000) });
    }
    log(`令牌临期续期没成功（${(r && r.error) || '到期时间没变'}），${Math.round(retryGapMs / 60000)} 分钟后再试`);
    return note('renew-failed', { leftMin: Math.floor(left / 60000), reason: String((r && r.error) || '到期时间没变').slice(0, 80) });
  }

  // 同一时间只跑一轮。
  function check() {
    if (running) return running;
    running = checkOnce().catch(() => note('error')).finally(() => { running = null; });
    return running;
  }

  function start({ firstDelayMs = 30000 } = {}) {
    if (timer) return;
    kick = timers.setTimeout(() => { kick = null; void check(); }, firstDelayMs);
    timer = timers.setInterval(() => { void check(); }, intervalMs);
    try { kick.unref?.(); timer.unref?.(); } catch { /* 测试桩没有 unref */ }
  }
  function stop() {
    if (kick) { timers.clearTimeout(kick); kick = null; }
    if (timer) { timers.clearInterval(timer); timer = null; }
  }

  return { check, start, stop, status: () => ({ ...last }), running: () => !!timer };
}

module.exports = { createTokenKeeper, expiryMs, CHECK_INTERVAL_MS, RENEW_BEFORE_MS, RETRY_GAP_MS };
