'use strict';
// 经典 Outlook 的 COM 适配层（真机实现）。每个方法临时起一个无窗口 STA PowerShell，取完 JSON 立即退出。
// 单测用 tests/fixtures/fake-outlook.js 注入同样接口的假 Outlook，不碰真机。
// 后台无感：-WindowStyle Hidden + windowsHide:true；不用无控制台或脱离父进程的启动方式。
const { spawn } = require('node:child_process');
const { SCRIPTS } = require('./ps-scripts');

const TIMEOUTS = Object.freeze({ stores: 30000, discover: 30000, search: 60000, read: 30000, open: 30000, extract: 60000, draft: 30000, mount: 60000 });
const STDOUT_CAP = 8 * 1024 * 1024;

function parseLastJsonLine(text) {
  const lines = String(text || '').replace(/^\s+/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return JSON.parse(lines.length ? lines[lines.length - 1] : '');
}

// spawnImpl 可注入（单测断言参数与窗口隐藏）；patchScript 只给单测用：在真 PowerShell 里换上假的 Outlook 对象模型，验证脚本本身的逻辑。
function runPs(op, input = {}, { spawnImpl = spawn, timeoutMs, patchScript = null, signal = null } = {}) {
  const script = SCRIPTS[op] && (patchScript ? patchScript(SCRIPTS[op]) : SCRIPTS[op]);
  if (!script) return Promise.reject(new Error('未知的 Outlook 操作：' + op));
  if (process.platform !== 'win32' && spawnImpl === spawn) return Promise.reject(new Error('本机 Outlook 检索只支持 Windows'));
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('已取消 Outlook 查询'), { name: 'AbortError', code: 'ABORT_ERR' }));
  const limit = timeoutMs || TIMEOUTS[op] || 30000;
  return new Promise((resolve, reject) => {
    let settled = false, stdout = '';
    const onAbort = () => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish(Object.assign(new Error('已取消 Outlook 查询'), { name: 'AbortError', code: 'ABORT_ERR' }));
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      error ? reject(error) : resolve(value);
    };
    const child = spawnImpl('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HUB_OLM_INPUT: Buffer.from(JSON.stringify(input), 'utf8').toString('base64') } });
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } finish(Object.assign(new Error(`Outlook 超过 ${Math.round(limit / 1000)} 秒没有返回，可能正弹着对话框或在同步，请切到 Outlook 看一眼后重试`), { code: 'TIMEOUT' })); }, limit);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      stdout += data;
      if (stdout.length > STDOUT_CAP) { try { child.kill(); } catch { /* 已退出 */ } finish(new Error('Outlook 返回内容过大，请缩小时间段或换更具体的关键词')); }
    });
    child.stderr?.resume?.();
    child.on('error', error => finish(new Error('无法启动 PowerShell：' + error.message)));
    child.on('close', () => {
      if (settled) return;
      let result;
      try { result = parseLastJsonLine(stdout); } catch { finish(new Error('Outlook 没有返回结果（可能未安装经典版 Outlook，或 Outlook 正忙）')); return; }
      if (!result || result.ok !== true) { finish(new Error(friendlyError(result?.error))); return; }
      finish(null, result);
    });
  });
}

// Outlook 抛出的 MAPI 错误码高四位会随机器、会话变（#3052 实际报 0xD6A4011D），只有低四位可靠：按低四位认。
const MAPI_LOW = {
  '011D': 'Outlook 里可能有邮箱或归档打不开（常见于 Exchange 没连上、网络断开，或某个归档文件损坏、被占用），请确认 Outlook 右下角显示「已连接」，或先在 Outlook 里关闭打不开的归档后重试',
  '0115': '可能连不上邮箱服务器（网络断开或 Exchange 未连接），请确认 Outlook 右下角显示「已连接」后重试',
  '0111': 'Outlook 还没登录邮箱，请先手动打开 Outlook 登录一次后重试',
  '011C': 'Outlook 还没有配置邮箱账户，请先手动打开 Outlook 完成配置后重试',
  '010F': '这封邮件找不到了（可能已移动，或所在归档未挂载）',
};
function mapiCode(text) {
  for (const m of String(text).matchAll(/(?<![0-9A-F])(?:0x)?([0-9A-F]{4})([0-9A-F]{4})(?![0-9A-F])/gi)) {
    const low = m[2].toUpperCase();
    if (MAPI_LOW[low]) return { code: '0x' + (m[1] + m[2]).toUpperCase(), low };
  }
  return null;
}
function friendlyError(raw) {
  const text = String(raw || '');
  if (/80040154|Class not registered|没有注册类/i.test(text)) return '本机没有经典版 Outlook（新版 Outlook 不支持本机检索）';
  if (/80080005|RPC_E_CALL_REJECTED|8001010A|server busy|服务器正忙/i.test(text)) return 'Outlook 正忙（可能弹着对话框），请切到 Outlook 处理后重试';
  const mapi = mapiCode(text);
  if (mapi) return MAPI_LOW[mapi.low] + `（错误码 ${mapi.code}）`;
  if (/could not be found|找不到/i.test(text)) return MAPI_LOW['010F'];
  return 'Outlook 操作没有完成' + (text ? '：' + text.slice(0, 120) : '');
}

const asArray = v => (Array.isArray(v) ? v : v == null ? [] : [v]);

function createComAdapter(options = {}) {
  // 经典 Outlook COM 是单线程 STA：所有 PowerShell 调用串行排队，同一时刻最多跑 1 个。
  let tail = Promise.resolve();
  const run = (op, input, callOpts = {}) => {
    const signal = callOpts?.signal || null;
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('已取消 Outlook 查询'), { name: 'AbortError', code: 'ABORT_ERR' }));
    return new Promise((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        reject(Object.assign(new Error('已取消 Outlook 查询'), { name: 'AbortError', code: 'ABORT_ERR' }));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const task = () => {
        signal?.removeEventListener?.('abort', onAbort);
        if (done || signal?.aborted) return Promise.resolve();
        return runPs(op, input, { ...options, ...callOpts }).then(
          value => { if (!done) { done = true; resolve(value); } },
          error => { if (!done) { done = true; reject(error); } },
        );
      };
      tail = tail.then(task, task).then(() => {}, () => {});
    });
  };
  return {
    async stores(callOpts) { return asArray((await run('stores', {}, callOpts)).stores); },
    async discover(callOpts) { return asArray((await run('discover', {}, callOpts)).files); },
    async search(q, callOpts) {
      const r = await run('search', q, callOpts);
      return { items: asArray(r.items), total: Number(r.total) || 0, scanned: Number(r.scanned) || 0, folders: Number(r.folders) || 0,
        truncated: !!r.truncated, budgetTruncated: !!r.budgetTruncated, capTruncated: !!r.capTruncated, cap: Number(r.cap) || Number(q?.cap) || 2000,
        elapsedMs: Number(r.elapsedMs) || 0, stores: asArray(r.stores) };
    },
    async read(refs, maxChars, callOpts) { return asArray((await run('read', { refs, maxChars }, callOpts)).items); },
    async open(ref, callOpts) { await run('open', ref, callOpts); return true; },
    async extract(ref, dir, exts, limits = {}, callOpts) {
      const r = await run('extract', { ...ref, dir, exts, maxFileBytes: limits.maxFileBytes, maxCount: limits.maxCount, maxTotalBytes: limits.maxTotalBytes }, callOpts);
      return { saved: asArray(r.saved), skipped: asArray(r.skipped), skippedDetail: asArray(r.skippedDetail), totalBytes: Number(r.totalBytes) || 0, dir: r.dir || dir };
    },
    async draft({ subject, html }, callOpts) { await run('draft', { subject, html }, callOpts); return true; },
    async mount(paths, callOpts) { const r = await run('mount', { paths }, callOpts); return { mounted: asArray(r.mounted), failed: asArray(r.failed) }; },
  };
}

module.exports = { createComAdapter, runPs, parseLastJsonLine, friendlyError, TIMEOUTS };
