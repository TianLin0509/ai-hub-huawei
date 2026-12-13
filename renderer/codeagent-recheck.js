'use strict';

// 建 CodeAgent 会话前重查安装（2026-12-13 体检：Hub 刚就绪就点「创建会话」，偶尔 30 秒没有任何反应）。
// 以前点下去先静静等重查返回，按钮一动不动；开局时这次重查要排在执行策略探测等后面，慢的时候十几秒，用户以为没点上。
// 现在：点下去立刻显示「检查 CodeAgent…」并禁用，超过 2 秒带上已用秒数；
// 上次查过（知道装没装）时最多等 4 秒就按上次的结果继续（装了就建，创建时还会再校验；没装就弹安装说明），从没查出过结果时最多等 20 秒，超时给一句人话和下一步。
// 结束后按钮恢复点击前的样子，后面的步骤（检查内存、读取模型…）照旧接着显示自己的进度。
const KNOWN_WAIT_MS = 4000;
const UNKNOWN_WAIT_MS = 20000;
const LABEL = '检查 CodeAgent…';

async function recheckCodeagentBeforeCreate({ setup, button = null, timers = globalThis, now = () => Date.now(),
  knownWaitMs = KNOWN_WAIT_MS, unknownWaitMs = UNKNOWN_WAIT_MS } = {}) {
  const before = button ? { html: button.innerHTML, disabled: button.disabled, idle: button.dataset.idle || '' } : null;
  const startedAt = now();
  if (button) { button.textContent = LABEL; button.disabled = true; button.dataset.idle = ''; }
  const tick = timers.setInterval(() => {
    const seconds = Math.floor((now() - startedAt) / 1000);
    if (button && seconds >= 2) button.textContent = `${LABEL} 已用 ${seconds} 秒`;
  }, 1000);
  let timer = null;
  try {
    const known = typeof setup.current?.installed === 'boolean';
    const waitMs = known ? knownWaitMs : unknownWaitMs;
    const timeout = new Promise(resolve => { timer = timers.setTimeout(() => resolve('timeout'), waitMs); });
    const outcome = await Promise.race([Promise.resolve().then(() => setup.refresh()).then(() => 'done'), timeout]);
    if (outcome === 'done') return { ok: true, timedOut: false };
    if (typeof setup.current?.installed === 'boolean') return { ok: true, timedOut: true };
    return { ok: false, timedOut: true, message: `CodeAgent 安装检测 ${Math.round(waitMs / 1000)} 秒没有结果，请稍后再点「创建会话」重试` };
  } finally {
    timers.clearInterval(tick);
    if (timer) timers.clearTimeout(timer);
    if (button && before) { button.innerHTML = before.html; button.disabled = before.disabled; button.dataset.idle = before.idle; }
  }
}

module.exports = { recheckCodeagentBeforeCreate, KNOWN_WAIT_MS, UNKNOWN_WAIT_MS, LABEL };
