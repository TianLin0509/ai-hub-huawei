'use strict';
/* global gv, GvGate */
// 全局语音浮条：主进程说 start 就开麦录音、连识别服务；说 stop 就收尾并等最终文字，结果回报主进程去送字。
// 每一步都在浮条上显示当前状态（绝不「没有响应」）：正在听… 已 N 秒 → 识别中… 已 N 秒 → 已输入 / 原因 + 下一步按钮。
const $ = id => document.getElementById(id);
const bar = $('bar'), statusEl = $('status'), textEl = $('text'), actions = $('actions');
const btn = { retry: $('retry'), copy: $('copy'), hub: $('hub'), close: $('close') };
const cleanError = e => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const MAX_SEC = 295;
let r = null, tick = null, heldText = '';

function view(state, status, { text = '', buttons = [] } = {}) {
  bar.dataset.state = state; statusEl.textContent = status; statusEl.title = status;
  textEl.hidden = !text; textEl.textContent = text;
  for (const [name, el] of Object.entries(btn)) el.hidden = name !== 'close' && !buttons.includes(name);
  actions.hidden = !buttons.length;
  btn.retry.classList.toggle('primary', buttons.includes('retry')); btn.copy.classList.toggle('primary', buttons.includes('copy'));
}
function clock(fn) { clearInterval(tick); fn(); tick = setInterval(fn, 250); }
function stopClock() { clearInterval(tick); tick = null; }
const secs = since => Math.floor((Date.now() - since) / 1000);

async function releaseAudio(rec) {
  rec.stream?.getTracks().forEach(t => t.stop());
  try { rec.source?.disconnect(); rec.node?.disconnect(); } catch { /* 已断开 */ }
  if (rec.context && rec.context.state !== 'closed') await rec.context.close().catch(() => {});
}
function send(rec, pcm) {
  rec.queue = rec.queue.then(() => { if (!rec.ended && !rec.connectError) return gv.audio(rec.id, new Uint8Array(pcm)); })
    .catch(e => { if (rec.stopping) fail(rec, cleanError(e)); else { rec.connectError ||= cleanError(e); rec.live = false; } });
}
function fail(rec, message) {
  if (rec.ended) return;
  rec.ended = true; stopClock(); clearTimeout(rec.doneTimer); clearTimeout(rec.maxTimer);
  void releaseAudio(rec);
  void gv.cancel(rec.id).catch(() => {});
  // 录到过声音才值得「重试」；麦克风打不开、没配置识别这类一帧没录到的，只给原因
  const canRetry = rec.gate.heard() && rec.gate.recorded().length > 0;
  gv.report({ id: rec.reportId, kind: 'error', message, canRetry });
}
// 识别服务回来的事件：中间结果显示在浮条上，最终结果交给主进程送字
gv.onVoiceEvent(ev => {
  const rec = r;
  if (!rec || ev.id !== rec.id || rec.ended) return;
  if (ev.type === 'error') {
    // 还按着键时识别服务出错（连不上 / 中途断开）：不停麦，继续录到松开，整段留给「重试」
    if (!rec.stopping) { rec.connectError = ev.message || '识别失败'; rec.live = false; return; }
    fail(rec, ev.message || '识别失败'); return;
  }
  if (typeof ev.text === 'string') rec.partial = ev.text; // 计时器每 250 ms 刷新浮条时带上
  if (ev.type === 'done') {
    rec.ended = true; stopClock(); clearTimeout(rec.doneTimer);
    gv.report({ id: rec.reportId, kind: 'text', text: ev.text || '' });
  }
});

async function start(id) {
  if (r && !r.ended) { r.ended = true; void releaseAudio(r); void gv.cancel(r.id).catch(() => {}); }
  const rec = r = { id, reportId: id, queue: Promise.resolve(), pending: [], live: false, ended: false, stopping: false, started: Date.now(), lastSound: Date.now(), gate: GvGate.createGate() };
  clock(() => view('listening', rec.connectError ? `正在听… 已 ${secs(rec.started)} 秒 · 识别服务没连上，松开后可重试`
    : `正在听… 已 ${secs(rec.started)} 秒${Date.now() - rec.lastSound > 5000 ? ' · 没听到声音，请检查麦克风' : ''} · 说完松开`, { text: rec.partial || '' }));
  try {
    const config = await gv.config();
    if (rec.ended) return;
    if (!config.keySet) { fail(rec, config.company ? '本地识别未安装，请在 Hub 语音设置里改用内网实时语音' : '语音识别还没配置好，请在 Hub 输入框的麦克风上右键打开语音设置'); return; }
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
    if (rec.ended) { await releaseAudio(rec); return; }
    rec.context = new AudioContext(); await rec.context.resume();
    rec.sampleRate = rec.context.sampleRate; // 重试时沿用（蓝牙耳机 16k、部分麦克风 44.1k）
    await rec.context.audioWorklet.addModule(new URL('../voice-pcm-worklet.js', window.location.href).href);
    if (rec.ended) { await releaseAudio(rec); return; }
    rec.source = rec.context.createMediaStreamSource(rec.stream);
    rec.node = new AudioWorkletNode(rec.context, 'hub-voice-pcm', { channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1 });
    rec.node.port.onmessage = ({ data }) => {
      if (data.flushed) { rec.flushed?.(); return; }
      if (rec.ended || !data.pcm) return;
      if (data.peak > 0.02) rec.lastSound = Date.now();
      // 静音闸门：没开口前只缓存不送识别
      for (const pcm of rec.gate.push(data.pcm, data.peak)) { if (rec.connectError) continue; if (rec.live) send(rec, pcm); else rec.pending.push(pcm); }
    };
    rec.node.onprocessorerror = () => fail(rec, '麦克风音频处理失败');
    rec.source.connect(rec.node); rec.node.connect(rec.context.destination);
    // 连不上识别服务时不立刻停麦：继续录到松开，整段留给「重试」（不用再说一遍）
    rec.connecting = gv.start(rec.id, rec.context.sampleRate).then(() => true, e => { rec.connectError = cleanError(e); return false; });
    if (!await rec.connecting) return;
    if (rec.ended) { void gv.cancel(rec.id).catch(() => {}); return; }
    if (rec.connectError) return;
    rec.live = true;
    for (const pcm of rec.pending.splice(0)) send(rec, pcm);
    if (!rec.stopping) rec.maxTimer = setTimeout(() => { if (!rec.stopping) void stop(rec.id); }, MAX_SEC * 1000);
  } catch (error) {
    const message = { NotAllowedError: '麦克风权限被拒绝，请在系统隐私设置中允许访问', NotFoundError: '未找到麦克风', NotReadableError: '麦克风被占用或无法读取' }[error?.name] || cleanError(error);
    fail(rec, message);
  }
}

async function finishRecognition(rec, label) {
  if (rec.ended) return; // 已失败（错误页在显示）就不再盖掉
  clock(() => view('recognizing', `${label} 已 ${secs(rec.stopAt)} 秒`, { text: rec.partial || '' }));
  rec.doneTimer = setTimeout(() => fail(rec, '识别超时（30 秒没有结果），可点「重试」'), 30000);
  await rec.queue;
  if (!rec.ended) await gv.stop(rec.id);
}

async function stop(id) {
  const rec = r;
  if (!rec || rec.id !== id || rec.ended || rec.stopping) return;
  rec.stopping = true; rec.stopAt = Date.now(); clearTimeout(rec.maxTimer);
  try {
    if (rec.node) {
      await new Promise(resolve => { const t = setTimeout(resolve, 1500); rec.flushed = () => { clearTimeout(t); resolve(); }; rec.node.port.postMessage('flush'); });
    }
    await releaseAudio(rec);
    // 从头到尾没听到声音：不送识别，直接告诉主进程
    if (!rec.gate.heard()) { rec.ended = true; stopClock(); void gv.cancel(rec.id).catch(() => {}); gv.report({ id: rec.reportId, kind: 'silent' }); return; }
    if (rec.connectError) { fail(rec, rec.connectError); return; }
    if (!rec.live) {
      view('recognizing', '正在连接识别服务…');
      if (!await rec.connecting) { fail(rec, rec.connectError); return; }
      rec.live = true; for (const pcm of rec.pending.splice(0)) send(rec, pcm);
    }
    await finishRecognition(rec, '识别中…');
  } catch (error) { fail(rec, cleanError(error)); }
}

// 重试：用刚才录下的整段音频重新识别，不用再说一遍
async function retry(id) {
  const old = r;
  if (!old || old.reportId !== id) return;
  const rec = r = { id: crypto.randomUUID(), reportId: id, queue: Promise.resolve(), pending: [], live: true, ended: false, stopping: true, stopAt: Date.now(), partial: '',
    gate: old.gate, sampleRate: old.sampleRate || 48000 };
  try {
    view('recognizing', '重新识别中…');
    await gv.start(rec.id, rec.sampleRate);
    // 整段录音分批重放：每批约 0.35 秒的音频，批间等发完再歇 40 毫秒（约实时的 8 倍），不把网络发送缓冲一下子灌满
    const chunks = old.gate.recorded();
    for (let i = 0; i < chunks.length && !rec.ended; i++) {
      send(rec, chunks[i]);
      if (i % 4 === 3) { await rec.queue; await new Promise(res => setTimeout(res, 40)); }
    }
    await finishRecognition(rec, '重新识别中…');
  } catch (error) { fail(rec, cleanError(error)); }
}

function cancel(id) {
  const rec = r;
  if (!rec || rec.id !== id) return;
  rec.ended = true; stopClock(); clearTimeout(rec.maxTimer); clearTimeout(rec.doneTimer);
  void releaseAudio(rec); void gv.cancel(rec.id).catch(() => {});
}

gv.onCommand(msg => {
  if (msg.op === 'start') void start(msg.id);
  else if (msg.op === 'stop') void stop(msg.id);
  else if (msg.op === 'cancel') cancel(msg.id);
  else if (msg.op === 'retry') void retry(msg.id);
  else if (msg.op === 'typing') { stopClock(); view('recognizing', `正在输入 ${msg.chars} 个字…`, { text: r?.partial || '' }); }
  else if (msg.op === 'done') { stopClock(); view('done', `已输入 ${msg.chars} 个字`); }
  else if (msg.op === 'notice') { stopClock(); view('idle', msg.text); }
  else if (msg.op === 'error') { stopClock(); view('error', msg.message, { text: msg.noRetry ? '' : (r?.partial || '刚才说的话已保留，点「重试」不用再说一遍'), buttons: msg.noRetry ? ['close'] : msg.login ? ['retry', 'hub'] : ['retry'] }); }
  else if (msg.op === 'held') { stopClock(); heldText = msg.text; view('held', msg.reason, { text: msg.text, buttons: ['copy'] }); }
  else if (msg.op === 'reset') { stopClock(); heldText = ''; view('idle', ''); }
});
btn.close.onclick = () => gv.action({ op: 'dismiss' });
btn.copy.onclick = () => gv.action({ op: 'copy', text: heldText });
btn.retry.onclick = () => { btn.retry.disabled = true; setTimeout(() => { btn.retry.disabled = false; }, 800); gv.action({ op: 'retry' }); };
btn.hub.onclick = () => gv.action({ op: 'open-hub' });
