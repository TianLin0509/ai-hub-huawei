'use strict';
// 公司版内网实时语音 · 真机冒烟（只在公司电脑上手动跑，不进自动单测）
//   node tests/smoke-voice-wenote-real.js [--edge]
// --edge：另起一个无头 Edge（临时空白资料，用完即删）当作「w3 登录中心」，本机 SPES5 免密不通时经 w3PageCookies 取单点 Cookie，
//         走的就是 main.js 里 getW3Cookies 的同一段代码。
// 真实走：本机 SPES5 免密 → WeNote 落会话 → csrfToken → 固定文档 → 语音附件 → WebSocket 欢迎帧 → 推 10 帧静音 → end:true 排空关闭。
// 只打印状态码、长度、是否成功这类摘要（< 15 KB）；不打印 Cookie、CSRF、taskId、响应正文。数据目录用临时目录，跑完删除。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const W = require('../core/voice-wenote');
const { spawn } = require('node:child_process');

// 最小的「w3 登录中心」替身：无头 Edge + CDP（只实现 withPage / on，与 main/w3-login-center.js 的接口一致）。
async function startEdgeCenter(log) {
  const exe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(f => fs.existsSync(f));
  if (!exe) throw new Error('no-edge');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wenote-edge-'));
  const child = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults', 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await new Promise(r => setTimeout(r, 100));
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const ws = new (require('ws'))(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let seq = 0; const waiting = new Map();
  ws.on('message', raw => { const m = JSON.parse(raw); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } });
  const send = (method, params = {}, ms = 15000, sessionId) => new Promise(resolve => {
    const id = ++seq; const t = setTimeout(() => { waiting.delete(id); resolve({ timeout: true }); }, ms);
    waiting.set(id, m => { clearTimeout(t); resolve(m); });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const center = {
    on() {},
    withPage: async (_opts, fn) => {
      const t = await send('Target.createTarget', { url: 'about:blank' });
      const a = await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
      const sid = a.result.sessionId;
      // 只记落点（主机首段 + 路径）与页面是否显示密码框 / xGate 字样，不记页面内容
      const trail = [];
      const page = { closed: false, send: async (m, p, ms) => {
        const r = await send(m, p, ms, sid);
        if (m === 'Runtime.evaluate') { try { const u = new URL(r?.result?.result?.value || ''); const at = u.hostname.split('.')[0] + u.pathname; if (trail[trail.length - 1] !== at) trail.push(at); } catch {} }
        return r;
      } };
      const r = await fn(page);
      const look = await send('Runtime.evaluate', { returnByValue: true, expression: `JSON.stringify({ pwd: !!document.querySelector('input[type=password]'), xgate: /xGate/i.test((document.body && document.body.innerText || '').slice(0, 3000)), len: (document.body && document.body.innerText || '').length })` }, 5000, sid);
      log.edge = { landed: r?.landed, cookieCount: (r?.cookies || []).length, ssoCookie: !!r?.ok, trail: trail.slice(0, 12), page: (() => { try { return JSON.parse(look?.result?.result?.value); } catch { return null; } })() };
      return r;
    },
  };
  const stop = async () => {
    try { await send('Browser.close', {}, 3000); } catch {}
    try { ws.close(); } catch {}
    await new Promise(r => setTimeout(r, 800));
    try { child.kill(); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  return { center, stop };
}

async function main() {
  const t0 = Date.now();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wenote-smoke-'));
  const out = { node: process.version, parentFound: !!W.parentDomain(dataDir), steps: [], spes: null, ws: { msgs: 0 } };
  const ms = () => Date.now() - t0;
  // 记每次 HTTP：方法、路径（不含查询串）、状态码、正文长度；spes-verify 失败时补记 code
  const request = async (url, opts = {}) => {
    const r = await W.httpRequest(url, opts);
    const u = new URL(url);
    const step = { at: ms(), m: opts.method || 'GET', host: u.hostname.split('.')[0], path: u.pathname, status: r.status, len: (r.body || '').length };
    if (/spes-(verify|login|info)$/.test(u.pathname)) { try { const j = JSON.parse(r.body); const res = j.result || j; step.code = res.code ?? res.statusCode ?? j.statusCode; step.bifactor = res.bifactor; step.switch = res.spesLoginSwitch; step.mode = res.spesMode; } catch {} }
    if (/getSpesInfo|getDeviceAuthInfo/.test(u.pathname)) { const p = W.parseSpesBody(r.body); step.spesOk = !!(p.key && p.content); step.version = p.version; step.pwFree = p.enablePwFree; }
    if (/csrfToken$/.test(u.pathname)) { try { const d = JSON.parse(r.body).data; step.csrfNonEmpty = typeof d === 'string' && d.length > 0; } catch { step.csrfNonEmpty = false; } }
    if (/asrAttachmentInfo$/.test(u.pathname)) { try { step.attachmentOk = typeof JSON.parse(r.body).data === 'string'; } catch { step.attachmentOk = false; } }
    out.steps.push(step);
    return r;
  };
  const spes = async args => { const r = await W.spesLogin(args); out.spes = r; return r; };
  const socketFactory = (url, opts) => {
    const ws = new (require('ws'))(url, opts);
    ws.on('open', () => { out.ws.openAt = ms(); });
    ws.on('unexpected-response', (_req, res) => { out.ws.rejected = res.statusCode; });
    ws.on('message', () => { out.ws.msgs += 1; });
    ws.on('close', code => { out.ws.closeCode = code; out.ws.closeAt = ms(); });
    return ws;
  };
  // WENOTE_SMOKE_BASE：本机演练用，把远端都指到本机假服务（不设就是真实公司站点）
  const endpoints = W.endpointsFor(W.parentDomain(dataDir), process.env.WENOTE_SMOKE_BASE || '');
  let edge = null, cookieProvider = null;
  if (process.argv.includes('--edge')) {
    try { edge = await startEdgeCenter(out); cookieProvider = () => W.w3PageCookies(edge.center, endpoints, { timeoutMs: 40000 }); }
    catch (e) { out.edgeStart = e.message; }
  }
  const session = new W.WenoteSession({ dataDir, endpoints, request, spes, socketFactory, cookieProvider });
  const events = [];
  try {
    const stream = new W.WenoteStream({ session, sampleRate: 16000, onEvent: e => events.push({ type: e.type, len: (e.text || '').length, message: e.message, via: e.via }) });
    await stream.ready;
    out.ready = { ok: true, at: ms(), taskIdReceived: !!stream.taskId };
    await stream.audio(Buffer.alloc(960 * 10)); // 10 帧静音
    out.framesSent = 10;
    out.finishSent = await stream.finish();
    await new Promise(resolve => { const iv = setInterval(() => { if (events.some(e => e.type === 'done' || e.type === 'error') || ms() > 60000) { clearInterval(iv); resolve(); } }, 50); });
    const done = events.find(e => e.type === 'done');
    out.done = done ? { at: ms(), textLen: done.len, via: done.via } : null;
    await new Promise(r => setTimeout(r, 800));
  } catch (e) {
    out.ready = { ok: false, at: ms(), error: e.message, code: e.code };
  } finally {
    session.stopKeepalive();
    if (edge) await edge.stop();
    out.events = events.filter(e => e.type !== 'partial').concat([{ type: 'partial', count: events.filter(e => e.type === 'partial').length }]);
    out.metaKeys = (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, W.META_FILE), 'utf8'))); } catch { return []; } })();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
  out.verdict = !!(out.ready?.ok && out.ready.taskIdReceived && out.done && out.steps.some(s => s.csrfNonEmpty));
  out.totalMs = ms();
  console.log(JSON.stringify(out, null, 1));
  process.exitCode = out.verdict ? 0 : 1;
}
main().catch(e => { console.log(JSON.stringify({ fatal: e.message })); process.exitCode = 2; });
