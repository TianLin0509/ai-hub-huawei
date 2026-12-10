'use strict';
// 页面脚本按需加载（按需降开销 包5#3，2026-12-10）。
//
// 群聊（meeting-room.js 约 530 KB）、公式（katex 约 270 KB）这类大脚本原来随主界面一起解析，没用到也占启动时间和内存。
// 现在第一次用到时才插 <script> 加载；同一个脚本只加载一次，并发调用共用同一个 Promise；失败（读不到、超时、
// 加载了却没初始化）就撤掉这个标签、下次调用重新加载。界面上的「正在加载 / 没加载出来 + 重试」用 createLoadNotice。

function createScriptLoader({ doc = globalThis.document, src, ready, timeoutMs = 30000, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id) }) {
  let pending = null;
  let attempts = 0;
  const readyValue = () => { try { return ready(); } catch { return null; } };
  function load() {
    const now = readyValue();
    if (now) return Promise.resolve(now);
    if (pending) return pending;
    attempts += 1;
    pending = new Promise((resolve, reject) => {
      const el = doc.createElement('script');
      el.src = src;
      el.async = false;
      if (el.dataset) el.dataset.lazyScript = src;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        if (error) {
          pending = null;
          try { el.remove(); } catch {}
          reject(error);
        } else resolve(value);
      };
      const timer = setTimer(() => finish(new Error('加载超时')), timeoutMs);
      el.onload = () => {
        const value = readyValue();
        if (value) finish(null, value); else finish(new Error('脚本加载了但没有初始化'));
      };
      el.onerror = () => finish(new Error('读取脚本文件失败'));
      (doc.body || doc.head || doc.documentElement).appendChild(el);
    });
    return pending;
  }
  return { load, loaded: () => !!readyValue(), loading: () => !!pending && !readyValue(), attempts: () => attempts };
}

// 加载提示：立刻出现「正在加载…（已用 N 秒）」，成功自动消失；失败换成一句原因 + 「重试」「关闭」。
function createLoadNotice({ doc = globalThis.document, text, setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = id => clearInterval(id) }) {
  let box = null, ticker = null, started = 0;
  function ensureBox() {
    if (box && box.isConnected) return box;
    box = doc.createElement('div');
    box.className = 'lazy-load-notice';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    doc.body.appendChild(box);
    return box;
  }
  function stopTicker() { if (ticker != null) { clearTimer(ticker); ticker = null; } }
  function paintLoading() {
    const secs = Math.floor((Date.now() - started) / 1000);
    const label = box.querySelector('.lazy-load-text');
    if (label) label.textContent = secs >= 2 ? `${text}（已用 ${secs} 秒）` : text;
  }
  function show() {
    const el = ensureBox();
    el.dataset.state = 'loading';
    el.innerHTML = '<span class="lazy-load-spin" aria-hidden="true"></span><span class="lazy-load-text"></span>';
    started = Date.now();
    paintLoading();
    stopTicker();
    ticker = setTimer(paintLoading, 1000);
  }
  function done() {
    stopTicker();
    if (box) { try { box.remove(); } catch {} box = null; }
  }
  function fail(message, onRetry) {
    stopTicker();
    const el = ensureBox();
    el.dataset.state = 'error';
    el.setAttribute('role', 'alert');
    el.innerHTML = '<span class="lazy-load-text"></span><button type="button" class="lazy-load-retry">重试</button><button type="button" class="lazy-load-close" aria-label="关闭">关闭</button>';
    el.querySelector('.lazy-load-text').textContent = message;
    el.querySelector('.lazy-load-retry').addEventListener('click', () => { done(); if (typeof onRetry === 'function') onRetry(); });
    el.querySelector('.lazy-load-close').addEventListener('click', done);
  }
  return { show, done, fail, element: () => box };
}

// 公式：只有内容里真有公式分隔符（$$、\[、\(）才加载 katex；加载完由真正的 renderMathInElement 接手。
// 先放一个同名占位函数，已经拿着 window.renderMathInElement 引用的调用方不用改。
// 占位函数没就绪时只负责「开始加载」，不假装渲染过：调用方用 isReady() 判断要不要记「已渲染」（卡片流式更新时
// 离屏新卡会被丢掉，只有在屏的卡才算数）。加载完成后在 window 上派发 'hub-lazy-math-ready'，各处据此把页面上
// 还没渲染的公式补渲染一遍。
const MATH_HINT = /\$\$|\\\[|\\\(|(^|[^\\])\$[^$\s][^$]*\$/;
const MATH_READY_EVENT = 'hub-lazy-math-ready';
function installLazyMath({ doc = globalThis.document, win = globalThis.window, base = 'vendor/katex/', makeLoader = createScriptLoader } = {}) {
  if (!win) return null;
  let real = typeof win.renderMathInElement === 'function' ? win.renderMathInElement : null;
  let pending = null;
  const katexLoader = makeLoader({ doc, src: `${base}katex.min.js`, ready: () => win.katex });
  const autoLoader = makeLoader({ doc, src: `${base}contrib/auto-render.min.js`, ready: () => (win.renderMathInElement !== stub && typeof win.renderMathInElement === 'function' ? win.renderMathInElement : null) });
  function ensure() {
    if (real) return Promise.resolve(real);
    if (pending) return pending;
    pending = (async () => {
      await katexLoader.load();
      real = await autoLoader.load();
      try { win.dispatchEvent?.(new (win.CustomEvent || globalThis.CustomEvent)(MATH_READY_EVENT)); } catch (error) { console.warn('[lazy-math] 通知补渲染失败：', error && error.message); }
      return real;
    })().catch(error => { pending = null; throw error; });
    return pending;
  }
  // 只开始加载、不绑元素（离屏节点、要缓存结果的调用方用）；失败只记一笔，下次再遇到公式重新加载。
  function request() {
    if (real) return;
    ensure().catch(error => console.warn('[lazy-math] 公式组件没加载出来，公式先按原文显示：', error && error.message));
  }
  function stub(el, options) {
    if (real) return real(el, options);
    if (!el || !MATH_HINT.test(String(el.textContent || ''))) return undefined;
    ensure().then(fn => {
      if (el.isConnected === false) return;
      try { fn(el, options); } catch (error) { console.warn('[lazy-math] 公式渲染失败：', error && error.message); }
    }).catch(error => console.warn('[lazy-math] 公式组件没加载出来，公式先按原文显示：', error && error.message));
    return undefined;
  }
  const hasMath = text => MATH_HINT.test(String(text || ''));
  stub.__hubLazyMath = true;
  stub.isReady = () => !!real;
  stub.request = request;
  stub.hasMath = hasMath;
  if (!real) win.renderMathInElement = stub;
  return { ensure, request, loaded: () => !!real, stub, hasMath };
}

// 调用方用：fn 是占位函数且还没就绪 → true（这时不要记「已渲染」，也不要缓存渲染结果）。
function mathPending(fn) {
  return !!(fn && fn.__hubLazyMath && typeof fn.isReady === 'function' && !fn.isReady());
}

// 一个按需加载的页面模块（如群聊页）：并发调用共用同一次加载；提示条全局只有一张，后来的请求只更新「重试」要做的事；
// 加载成功先 seed（补初始数据）再算就绪；失败给一句原因 + 重试，之后再调用会重新加载。
function createLazyModule({ load, seed = () => {}, makeNotice = null, failText = error => (error && error.message) || '未知原因' }) {
  let inflight = null, value = null, seeded = false, notice = null, retry = null, wantNotice = false, failedNotice = null;
  // 上一次失败留下的报错条：之后再打开（换个群也算）时先收起，加载成功也收起，不让旧报错挂在界面上。
  const clearFailed = () => { if (failedNotice) { try { failedNotice.done(); } catch {} failedNotice = null; } };
  const ready = () => seeded && !!value;
  function ensure({ notice: withNotice = false, onRetry = null } = {}) {
    if (ready()) return Promise.resolve(value);
    if (onRetry) retry = onRetry;
    if (withNotice) {
      wantNotice = true;
      clearFailed();
      if (!notice && makeNotice) { notice = makeNotice(); notice.show(); }
    }
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const loaded = await load();
        if (!seeded) { seed(loaded); seeded = true; }
        value = loaded;
        clearFailed();
        if (notice) notice.done();
        notice = null; retry = null; wantNotice = false;
        return loaded;
      } catch (error) {
        const shown = notice || (wantNotice && makeNotice ? makeNotice() : null);
        const again = retry;
        notice = null; retry = null; wantNotice = false;
        clearFailed();
        if (shown) { failedNotice = shown; shown.fail(failText(error), () => { if (failedNotice === shown) failedNotice = null; if (again) again(); else void ensure({ notice: true }).catch(() => {}); }); }
        throw error;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }
  return { ensure, ready, loading: () => !!inflight, value: () => value };
}

module.exports = { createScriptLoader, createLoadNotice, createLazyModule, installLazyMath, mathPending, MATH_HINT, MATH_READY_EVENT };
