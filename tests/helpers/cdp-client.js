// tests/helpers/cdp-client.js
//
// 最小化 CDP 客户端：连一个 page target 的 webSocketDebuggerUrl，发 Runtime.evaluate
// 在 renderer 里跑任意 JS（含 ipcRenderer.invoke 调 IPC handler）。
//
// 用法：
//   const client = await connectCDP(pageWsUrl);
//   const r = await client.eval(`(async () => await ipcRenderer.invoke('get-sessions'))()`);
//   await client.close();

const WebSocket = require('ws');

function validateTimeout(value) {
  if (!Number.isInteger(value) || value <= 0 || value > 2147483647) throw new RangeError('CDP timeout must be a positive integer up to 2147483647 ms');
  return value;
}
function commandError(message, request) {
  return Object.assign(new Error(message), { method: request.method, requestId: request.id,
    elapsedMs: Date.now() - request.startedAt, timeoutMs: request.timeoutMs });
}

class CDPClient {
  constructor(ws, { commandTimeoutMs = 30000 } = {}) {
    this.commandTimeoutMs = validateTimeout(commandTimeoutMs);
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.disconnected = null;
    ws.on('close', (code, reason) => this.failPending(`socket closed (${code}): ${String(reason || '')}`));
    ws.on('error', error => this.failPending(`socket error: ${error.message || error}`));
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (['Inspector.targetCrashed', 'Inspector.detached'].includes(msg.method)) {
        this.failPending(`${msg.method}: ${msg.params?.reason || 'target unavailable'}`);
        return;
      }
      if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(commandError(`CDP ${p.method} error: ${JSON.stringify(msg.error)}`, p));
          else p.resolve(msg.result);
        }
      }
    });
  }

  failPending(reason) {
    this.disconnected = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(commandError(`CDP ${p.method} failed: ${reason}`, p));
    }
    this.pending.clear();
  }

  send(method, params = {}, { timeoutMs = this.commandTimeoutMs } = {}) {
    validateTimeout(timeoutMs);
    const id = ++this.id;
    const request = { id, method, timeoutMs, startedAt: Date.now() };
    if (this.disconnected) return Promise.reject(commandError(`CDP ${method} failed: ${this.disconnected}`, request));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(commandError(`CDP ${method} timeout`, request));
        }
      }, timeoutMs);
      this.pending.set(id, { ...request, resolve, reject, timer });
      const fail = error => {
        if (!error || !this.pending.has(id)) return;
        this.pending.delete(id); clearTimeout(timer);
        reject(commandError(`CDP ${method} send failed: ${error.message || error}`, request));
      };
      try { this.ws.send(JSON.stringify({ id, method, params }), fail); }
      catch (error) { fail(error); }
    });
  }

  // Run JS expression in renderer context. Use awaitPromise so async expressions resolve.
  async eval(expression, { awaitPromise = true, returnByValue = true, timeoutMs = this.commandTimeoutMs } = {}) {
    const request = { id: this.id + 1, method: 'Runtime.evaluate', startedAt: Date.now(), timeoutMs };
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
    }, { timeoutMs });
    if (r.exceptionDetails) {
      const e = r.exceptionDetails.exception;
      throw commandError(`Eval threw: ${e && (e.description || e.value || JSON.stringify(e))}`, request);
    }
    // CDP omits value for JS undefined; returning its descriptor makes waits truthy.
    if (r.result?.type === 'undefined') return undefined;
    return r.result && r.result.value !== undefined ? r.result.value : r.result;
  }

  async close() {
    this.failPending('client closed');
    try { this.ws.close(); } catch {}
  }
}

async function connectCDP(wsUrl, { commandTimeoutMs = 30000 } = {}) {
  validateTimeout(commandTimeoutMs);
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  const client = new CDPClient(ws, { commandTimeoutMs });
  await new Promise((resolve, reject) => {
    const request = { id: 0, method: 'connect', startedAt: Date.now(), timeoutMs: 5000 };
    const cleanup = () => { clearTimeout(timer); ws.removeListener('open', opened); ws.removeListener('error', failed); ws.removeListener('close', closed); };
    const opened = () => { cleanup(); resolve(); };
    const failed = error => { cleanup(); reject(commandError(`CDP ws connect failed: ${error.message || error}`, request)); };
    const closed = () => failed(new Error('socket closed before open'));
    const timer = setTimeout(() => { failed(new Error('timeout')); client.failPending('connection timed out'); ws.terminate?.(); }, 5000);
    ws.once('open', opened); ws.once('error', failed); ws.once('close', closed);
  });
  return client;
}

// Helper: 找到 main window 的 page target 并连上。
//   filter 可选：返回 boolean 决定是否选这个 target（给了就严格按它选，同样最多等 waitMainMs）。
//   不给 filter：优先主窗口 renderer/index.html；Hub 启动后桌宠等小窗口可能排在 CDP 页面清单第一个
//   （2026-10-17 发布分身报：连到了桌宠），主窗口一时没出现就稍等，最多等 waitMainMs 再退回第一个 page。
const isMainWindow = t => t.type === 'page' && /renderer[\\/]index\.html/i.test(String(t.url || ''));
async function listTargets(hub, timeoutMs = 5000) {
  const http = require('http');
  try {
    const response = await require('./cdp-http').requestCdpHttp(http, `${hub.cdpHttpBase}/json/list`, timeoutMs);
    const targets = JSON.parse(response.body);
    return Array.isArray(targets) ? targets : [];
  } catch { return []; }
}

// Independent browser HTTP diagnostics: never use the possibly hung renderer
// WebSocket, and bound the entire response (including partial bodies).
async function snapshotPageTargets(hub) {
  const http = require('http'), timeoutMs = 3000, startedAt = Date.now();
  const url = `${hub.cdpHttpBase}/json/list`;
  return new Promise(resolve => {
    let request, response, settled = false, statusCode = null;
    const finish = (details, destroy = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (destroy) { response?.destroy(); request?.destroy(); }
      resolve({ url, timeoutMs, elapsedMs: Date.now() - startedAt, statusCode, ...details });
    };
    const failed = (error, code) => finish({ ok: false, error: String(error.message || error), code: code || error.code || 'HTTP_ERROR' }, true);
    const timer = setTimeout(() => failed(new Error('CDP target HTTP snapshot timed out after 3000 ms'), 'HTTP_TIMEOUT'), timeoutMs);
    try {
      request = http.get(url, res => {
        response = res; statusCode = res.statusCode;
        res.on('error', error => failed(error));
        res.on('aborted', () => failed(new Error('CDP target HTTP response aborted'), 'HTTP_ABORTED'));
        if (statusCode !== 200) { failed(new Error(`CDP target HTTP status ${statusCode}`), 'HTTP_STATUS'); return; }
        let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try {
            const targets = JSON.parse(body);
            if (!Array.isArray(targets)) throw new Error('CDP target HTTP response is not an array');
            finish({ ok: true, pages: targets.filter(t => t && t.type === 'page').map(({ id, type, url }) => ({ id, type, url })) });
          } catch (error) { failed(error, 'HTTP_INVALID_JSON'); }
        });
      });
      request.on('error', error => failed(error));
    } catch (error) { failed(error); }
  });
}

async function connectFirstPage(hub, filter = null, { waitMainMs = 5000, commandTimeoutMs = 30000, useDefaultDormantMode = false } = {}) {
  validateTimeout(commandTimeoutMs);
  if (!Number.isInteger(waitMainMs) || waitMainMs < 0 || waitMainMs > 2147483647) throw new RangeError('CDP target wait must be a non-negative integer');
  const end = Date.now() + waitMainMs;
  // A zero wait skips polling, but still permits one bounded discovery request.
  let targets = await listTargets(hub, waitMainMs || 1500);
  // 给了 filter 也要等：launchIsolatedHub 只等到 /json/version 能答，CDP 端口比主窗口页面早起来；
  // 机器慢一点（绿区 12-12 两班固定复现）页面还没建出来，只看一眼就报 No matching CDP target。
  const pick = typeof filter === 'function' ? filter : isMainWindow;
  let t = null;
  while (!(t = targets.find(pick)) && Date.now() < end) {
    await new Promise(r => setTimeout(r, Math.min(250, end - Date.now())));
    if (Date.now() >= end) break;
    targets = await listTargets(hub, Math.max(1, end - Date.now()));
  }
  if (!t && typeof filter !== 'function') t = targets.find(x => x.type === 'page');
  if (!t) {
    const seen = targets.map(x => `${x.type}:${String(x.url || '').slice(-80)}`).join(' | ') || '（空）';
    throw new Error(`No matching CDP target for ${hub.label}（等了 ${waitMainMs} ms，看到：${seen}）`);
  }
  const targetSnapshot = Object.freeze({ id: t.id, type: t.type, url: t.url });
  const client = await connectCDP(t.webSocketDebuggerUrl, { commandTimeoutMs });
  client.targetSnapshot = targetSnapshot;
  // 旧用例按 ID 找休眠会话。只在隔离主窗首次设偏好，保留已有选择和归组测试的产品默认值。
  // 渲染器只在初始化时读取偏好，走菜单可同步更新当前列表，不用重载页面。
  if (hub.identityVerified && hub.isolatedDataDir && !useDefaultDormantMode && isMainWindow(t)) {
    try {
      await client.eval(`(async () => {
        if (typeof process === 'undefined' || process.env.CLAUDE_HUB_DATA_DIR !== ${JSON.stringify(hub.isolatedDataDir)}) return;
        // CDP 已报主窗 URL 时，启动过渡文档可能还没有存储权限。
        let storage;
        try { storage = localStorage; } catch { return; }
        if (storage.getItem('hubSidebarDormantMode') !== null ||
            storage.getItem('hubSidebarS2') === 'off' || storage.getItem('hubSidebarGroupMode') === 'time') return;
        const more = () => document.querySelector('[data-s2-tool="more"]');
        if (!more()) await new Promise(resolve => {
          const done = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
          const observer = new MutationObserver(() => { if (more()) done(); });
          const timer = setTimeout(done, 5000);
          observer.observe(document, { childList: true, subtree: true });
        });
        if (!more() || storage.getItem('hubSidebarDormantMode') !== null) return;
        const focus = document.activeElement;
        more().click();
        await new Promise(resolve => setTimeout(resolve, 0)); // 菜单在下一拍才绑定关闭事件
        const show = document.querySelector('#sidebar-s2-menu [data-sidebar-control="dormant-mode:show"]');
        if (show) show.click();
        else document.querySelector('#sidebar-s2-menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        focus?.focus({ preventScroll: true });
      })()`);
    } catch (error) {
      // 导航可能在预设期间切换文档。连接归调用方所有，业务断言仍按原用例执行。
      console.warn('[CDP] 跳过侧栏休眠偏好预设：', error.message);
    }
  }
  return client;
}

module.exports = { CDPClient, connectCDP, connectFirstPage, isMainWindow, snapshotPageTargets };
