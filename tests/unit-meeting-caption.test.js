'use strict';
// 会议实时英译中字幕（2026-11-29）：语种判断、短句切分、识别插队、限速、超时跳过、两条翻译路线的 key 与模型、关闭后不再发请求。
// 翻译请求用假 fetch，不打真实网关；真实本机代理 + 假网关的端到端见 unit-meeting-caption-proxy.test.js。
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { MeetingCaption, isEnglish, routeFor, cleanZh, prompt } = require('../core/company-assistant/meeting-caption');
const { CaptionSplitter } = require('../renderer/meeting-caption-splitter');
const { MeetingAsr } = require('../core/company-assistant/meeting-asr');
const proxy = require('../core/company-model-proxy');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-caption-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const until = async (f, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };

// ---------- 语种 ----------
test('语种：识别标签含 en 且拉丁字母数 ≥ 2×汉字数才翻译', () => {
  assert.equal(isEnglish('Let us check the SRS configuration', '<|en|>'), true);
  assert.equal(isEnglish('我们看一下 SRS 的配置', '<|zh|>'), false, '中文标签不翻');
  assert.equal(isEnglish('今天讨论 MIMO', '<|en|>'), false, '标签是 en 但汉字多（4 字母 < 2×4 汉字）');
  assert.equal(isEnglish('好的 we go', '<|en|>'), true, '4 字母 = 2×2 汉字，刚好够');
  assert.equal(isEnglish('Hello world', '<|ja|>'), false);
  assert.equal(isEnglish('Hello world', ''), true, '旧引擎没有语种标签：只看字符比例');
  assert.equal(isEnglish('ok', '<|en|>'), false, '少于 3 个字母不翻（一声 ok）');
  assert.equal(isEnglish('', '<|en|>'), false);
});

test('译文清理：去思考块、前缀、引号，只留第一行', () => {
  assert.equal(cleanZh('<think>x</think>\n中文：「我们先看 SRS」\n多余'), '我们先看 SRS');
  assert.equal(cleanZh('"你好"'), '你好');
  assert.equal(cleanZh('\n\n'), '');
});

// ---------- 短句切分 ----------
const RATE = 16000;
const tone = s => { const n = Math.round(s * RATE), a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = 0.2 * Math.sin(i / 5); return a; };
const quiet = s => { const n = Math.round(s * RATE), a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = (i % 2 ? 1 : -1) * 0.0005; return a; };
function feed(parts) {
  const clips = [], sp = new CaptionSplitter({ rate: RATE, onClip: c => clips.push(c) });
  const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  for (let i = 0; i < all.length; i += 4096) sp.push(all.subarray(i, i + 4096), i / RATE * 1000); // 和采集回调一样每次 4096 点
  return { clips, sp };
}
test('切句：静音 0.5 秒且有效语音 ≥0.6 秒就切，句首留 0.3 秒、句尾留 0.2 秒', () => {
  const { clips } = feed([quiet(1), tone(1), quiet(0.8)]);
  assert.equal(clips.length, 1);
  const c = clips[0];
  assert.equal(c.forced, false); assert.equal(c.rate, RATE);
  assert.ok(Math.abs(c.at - 700) <= 40, `句首 ${c.at}`);
  assert.ok(Math.abs(c.end - 2200) <= 40, `句尾 ${c.end}`);
  assert.equal(c.samples.length, Math.round((c.end - c.at) / 1000 * RATE));
});
test('切句：有效语音不到 0.6 秒（咳嗽、一声嗯）不送识别；两句之间停顿够长切成两句', () => {
  assert.equal(feed([quiet(0.5), tone(0.3), quiet(1)]).clips.length, 0);
  const two = feed([quiet(0.5), tone(0.8), quiet(0.7), tone(0.9), quiet(0.7)]).clips;
  assert.equal(two.length, 2); assert.ok(two[1].at > two[0].end);
});
test('切句：一直不停顿满 10 秒强切；停止时手里的话够长就交出去', () => {
  const { clips, sp } = feed([quiet(0.3), tone(12)]);
  assert.equal(clips.length, 1); assert.equal(clips[0].forced, true);
  assert.ok(Math.abs((clips[0].end - clips[0].at) - 10000) <= 40);
  sp.flush();
  assert.equal(clips.length, 2, '剩下约 2 秒，停止时交出');
  const short = feed([quiet(0.3), tone(0.4)]); short.sp.flush(); assert.equal(short.clips.length, 0, '不够 0.6 秒的丢掉');
});

// ---------- 识别插队 ----------
function slowWorker(order, { delayMs = 30 } = {}) {
  return () => {
    const p = new EventEmitter(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough(); p.kill = () => p.emit('exit', 0);
    setImmediate(() => p.stdout.write(JSON.stringify({ event: 'ready' }) + '\n'));
    p.stdin.on('data', b => { for (const line of b.toString().split('\n').filter(Boolean)) {
      const r = JSON.parse(line); order.push(r.caption ? 'cap:' + r.file : r.file);
      setTimeout(() => p.stdout.write(JSON.stringify(r.caption ? { id: r.id, text: 'Check the SRS', lang: '<|en|>' } : { id: r.id, lang: '<|zh|>', segments: [{ start: 0, end: 1, text: '你好', lang: '<|zh|>' }] }) + '\n'), delayMs);
    } });
    return p;
  };
}
function readyAsr(t, spawnImpl) {
  const root = tmp(t), asr = new MeetingAsr(root, { pack: { version: 't1', engine: 'sensevoice', files: [] }, spawnImpl });
  fs.mkdirSync(asr.home, { recursive: true }); fs.writeFileSync(asr.readyFile, '{}');
  t.after(() => asr.close());
  return asr;
}
test('识别进程：字幕短句插到排队的转写段前面，回整段文字和语种；转写段照旧回分句', async t => {
  const order = [], asr = readyAsr(t, slowWorker(order));
  const a = asr.transcribe('a.wav', { voiceprint: true }), b = asr.transcribe('b.wav'), c = asr.transcribe('c.wav', { caption: true });
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.deepEqual(order, ['a.wav', 'cap:c.wav', 'b.wav'], 'a 已在识别，c 插到 b 前');
  assert.equal(ra[0].text, '你好'); assert.equal(rb[0].lang, '<|zh|>');
  assert.deepEqual(rc, { text: 'Check the SRS', lang: '<|en|>' });
});
test('识别进程：字幕句排队太久就丢掉、不送识别；转写段从不丢', async t => {
  const order = [], asr = readyAsr(t, slowWorker(order, { delayMs: 120 }));
  const a = asr.transcribe('a.wav');
  await assert.rejects(asr.transcribe('c.wav', { caption: true, captionWaitMs: 30 }), e => e.code === 'CAPTION_STALE');
  await a; await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(order, ['a.wav']);
});
test('识别进程：旧引擎不认 caption、回分句时拼成一段，语种留空', async t => {
  const asr = readyAsr(t, () => {
    const p = new EventEmitter(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough(); p.kill = () => p.emit('exit', 0);
    p.stdin.on('data', b => { const r = JSON.parse(b.toString()); p.stdout.write(JSON.stringify({ id: r.id, segments: [{ text: 'hello' }, { text: 'world' }] }) + '\n'); });
    return p;
  });
  assert.deepEqual(await asr.transcribe('x.wav', { caption: true }), { text: 'hello world', lang: '' });
});

// ---------- 两条路线：key 与模型 ----------
function routeData(t) {
  const dataDir = tmp(t), endpoint = { port: 18999, key: 'k'.repeat(48) };
  fs.mkdirSync(path.join(dataDir, 'company-model-proxy'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-model-proxy', 'endpoint.json'), JSON.stringify(endpoint));
  return { dataDir, endpoint };
}
const writeGateway = (dataDir, raw) => { fs.mkdirSync(path.join(dataDir, 'api-gateway'), { recursive: true }); fs.writeFileSync(path.join(dataDir, 'api-gateway', 'gateway.json'), JSON.stringify(raw)); };
test('路线：会议 AI 是部门 API 网关 → key 带 __gw；会议模型是 GLM 时快模型排前面、GLM 兜底', t => {
  const { dataDir, endpoint } = routeData(t);
  writeGateway(dataDir, { encryptedKey: 'x', models: ['glm-5.3-flash', 'deepseek-v4.1-flash', 'qwen3.8-27b'], model: 'glm-5.3-flash' });
  const r = routeFor({ harness: 'api-gateway', model: 'glm-5.3-flash', label: '部门 API key（网关）', choice: { kind: 'api-gateway', model: 'glm-5.3-flash' } }, { dataDir });
  assert.equal(r.ok, true); assert.equal(r.gateway, true);
  assert.equal(r.key, `${endpoint.key}.meeting-caption__gw`);
  assert.equal(r.key, proxy.sessionKey(endpoint, 'meeting-caption', '', { gateway: true }));
  assert.equal(r.baseURL, `http://127.0.0.1:${endpoint.port}/v1`);
  assert.deepEqual(r.models, ['qwen3.8-27b', 'deepseek-v4.1-flash', 'glm-5.3-flash'], '网关 GLM 关不掉思考，200 字上限会全耗在思考里');
  // Claude 外壳 + 全局选了网关来源，同样走网关
  const viaClaude = routeFor({ harness: 'claude', model: 'qwen3.8-27b', choice: { kind: 'claude', source: 'gateway', model: 'qwen3.8-27b' } }, { dataDir });
  assert.equal(viaClaude.gateway, true); assert.deepEqual(viaClaude.models, ['qwen3.8-27b', 'deepseek-v4.1-flash']);
});
test('路线：网关没配 key → 不开，给一行原因', t => {
  const { dataDir } = routeData(t);
  const r = routeFor({ harness: 'api-gateway', model: 'x', choice: { kind: 'api-gateway' } }, { dataDir });
  assert.equal(r.reason.includes('网关'), true);
  assert.equal(r.ok, false); assert.match(r.reason, /网关还没配置/);
});
test('路线：会议 AI 是 CodeAgent → 公司模型，key 不带 __gw，模型用会议选的公司模型', t => {
  const { dataDir, endpoint } = routeData(t);
  const ids = proxy.companyModelIds(dataDir); assert.ok(ids.length);
  const pick = ids[ids.length - 1];
  const r = routeFor({ harness: 'codeagent', model: pick, label: `CodeAgent · ${pick}` }, { dataDir });
  assert.equal(r.ok, true); assert.equal(r.gateway, false);
  assert.equal(r.key, `${endpoint.key}.meeting-caption`);
  assert.equal(r.models[0], pick);
  const auto = routeFor({ harness: 'codeagent', model: '' }, { dataDir });
  assert.equal(auto.models.at(-1), proxy.companyDefaultModel(dataDir), '账号默认模型（空）落到公司默认模型，排在快模型后兜底');
});
test('路线：公司模型路线会议模型是 GLM（非快模型）→ [deepseek-v4.1-flash*, 会议模型]；本来就是 deepseek 不变', t => {
  const { dataDir } = routeData(t);
  const ids = proxy.companyModelIds(dataDir), glm = ids.find(id => /glm/i.test(id)), ds = ids.find(id => /^deepseek-v4.1-flash/i.test(id));
  assert.ok(glm && ds, '默认公司模型目录里有 GLM 和 deepseek-v4.1-flash');
  assert.deepEqual(routeFor({ harness: 'codeagent', model: glm }, { dataDir }).models, [ds, glm]);
  assert.deepEqual(routeFor({ harness: 'claude', model: glm, via: 'company' }, { dataDir }).models, [ds, glm], 'Claude 外壳走公司模型同理');
  assert.deepEqual(routeFor({ harness: 'codeagent', model: ds }, { dataDir }).models, [ds]);
});
test('路线：会议 AI 用本机订阅或自有接口 → 不开，提示去换', t => {
  const { dataDir } = routeData(t);
  const r = routeFor({ harness: 'claude', label: 'Claude', choice: { kind: 'claude', source: 'own', model: 'x' } }, { dataDir });
  assert.equal(r.ok, false); assert.match(r.reason, /只支持部门 API 网关或公司模型/);
  assert.equal(routeFor(null, { dataDir }).ok, false);
});
test('路线：本机代理还没起（没有 endpoint）→ 不开', t => {
  const dataDir = tmp(t);
  const r = routeFor({ harness: 'codeagent', model: '' }, { dataDir });
  assert.equal(r.ok, false); assert.match(r.reason, /反代还没准备好/);
});

// ---------- 字幕服务 ----------
const enc = s => new TextEncoder().encode(s);
const sseReply = text => new Response(new ReadableStream({ start(c) {
  c.enqueue(enc('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想' } }] }) + '\n\n'));
  c.enqueue(enc('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n'));
  c.enqueue(enc('data: [DONE]\n\n')); c.close();
} }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const hang = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
const ROUTE = { ok: true, gateway: true, key: 'K.meeting-caption__gw', baseURL: 'http://127.0.0.1:1/v1', models: ['qwen3.8-27b', 'deepseek-v4.1-flash'], label: '部门 API 网关' };
function service(t, { fetchImpl, heard = { text: 'Let us check the SRS configuration', lang: '<|en|>' }, state = 'recording', ...opts } = {}) {
  const events = [], calls = [], meeting = { id: 'meet-0001', state };
  const companion = {
    a: { deps: { dataDir: tmp(t) } },
    load: () => meeting, peek: () => meeting,
    asr: { status: () => ({ ready: true }), transcribe: async (file, o) => { assert.equal(o.caption, true); assert.ok(fs.existsSync(file)); return typeof heard === 'function' ? heard() : heard; } },
    engineFor: () => ({ harness: 'api-gateway', model: 'qwen3.8-27b' }),
    glossary: { apply: s => s, read: () => ({ terms: ['SRS', 'PMI'] }) },
  };
  const wrapped = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return (fetchImpl || (() => sseReply('我们来看 SRS 配置')))(url, init); };
  const proxyCalls = [];
  const cap = new MeetingCaption(companion, { fetchImpl: wrapped, send: (ch, p) => events.push([ch, p]), route: () => ROUTE, tmpDir: tmp(t), ensureProxy: async src => { proxyCalls.push(src); }, ...opts });
  t.after(() => cap.close());
  return { cap, events, calls, meeting, proxyCalls, companion, lines: () => events.filter(e => e[0] === 'meeting-caption:line').map(e => e[1]), statuses: () => events.filter(e => e[0] === 'meeting-caption:status').map(e => e[1]) };
}
const clip = { meetingId: 'meet-0001', track: 'system', at: 1200, end: 3000, data: Buffer.from('RIFF').toString('base64') };

test('服务：开字幕 → 先推英文、再推中文；请求关思考、流式、带术语和 key', async t => {
  const s = service(t);
  assert.equal((await s.cap.set({ meetingId: 'meet-0001', enabled: true })).ok, true);
  assert.equal(s.statuses()[0].state, 'on');
  const r = await s.cap.audio(clip); assert.equal(r.ok, true); assert.ok(r.id);
  await until(() => s.lines().length === 2);
  const [en, zh] = s.lines();
  assert.deepEqual({ id: en.id, at: en.at, en: en.en, state: en.state }, { id: r.id, at: 1200, en: 'Let us check the SRS configuration', state: 'en' });
  assert.equal(zh.id, r.id); assert.equal(zh.state, 'zh'); assert.equal(zh.zh, '我们来看 SRS 配置'); assert.ok(Number.isFinite(zh.ms));
  const { url, init, body } = s.calls[0];
  assert.equal(url, 'http://127.0.0.1:1/v1/chat/completions');
  assert.equal(init.headers.authorization, 'Bearer K.meeting-caption__gw');
  assert.equal(body.model, 'qwen3.8-27b'); assert.equal(body.stream, true);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false, thinking: false });
  assert.match(body.messages[0].content, /只输出一行中文字幕/); assert.match(body.messages[0].content, /CSI-RS/);
  assert.match(body.messages[1].content, /本场术语：SRS、PMI/);
});
test('服务：带前 2 句英文做上下文', async t => {
  const said = ['First sentence here', 'Second sentence here', 'Third sentence here'];
  let i = 0; const s = service(t, { heard: () => ({ text: said[i++], lang: '<|en|>' }) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  for (let k = 0; k < 3; k++) await s.cap.audio(clip);
  await until(() => s.calls.length === 3);
  const last = s.calls[2].body.messages[1].content;
  assert.match(last, /- First sentence here\n- Second sentence here/); assert.match(last, /翻译这句：Third sentence here/);
  assert.equal(prompt('x', [], []), '翻译这句：x');
});
test('服务：中文发言不翻、不推', async t => {
  const s = service(t, { heard: { text: '我们看一下这个配置', lang: '<|zh|>' } });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.equal((await s.cap.audio(clip)).skipped, 'lang');
  assert.equal(s.lines().length, 0); assert.equal(s.calls.length, 0);
});
test('服务：翻译 6 秒超时就跳过这句的中文，下一句换备选快模型', async t => {
  let n = 0; const s = service(t, { timeoutMs: 40, fetchImpl: (u, init) => (n++ === 0 ? hang(u, init) : sseReply('好的')) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip);
  await until(() => s.lines().some(l => l.state === 'skip'));
  const skip = s.lines().find(l => l.state === 'skip'); assert.equal(skip.reason, 'timeout'); assert.ok(skip.ms >= 30);
  await s.cap.audio(clip);
  await until(() => s.lines().some(l => l.state === 'zh'));
  assert.deepEqual(s.calls.map(c => c.body.model), ['qwen3.8-27b', 'deepseek-v4.1-flash']);
});
test('服务：上游报错跳过；连续失败 3 句状态变 error，恢复后回 on', async t => {
  let fail = true; const s = service(t, { fetchImpl: () => (fail ? new Response('no', { status: 503 }) : sseReply('恢复了')) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  for (let k = 0; k < 3; k++) { await s.cap.audio(clip); await until(() => s.lines().filter(l => l.state === 'skip').length === k + 1); }
  assert.equal(s.lines().find(l => l.state === 'skip').reason, 'error');
  assert.equal(s.statuses().at(-1).state, 'error'); assert.match(s.statuses().at(-1).message, /HTTP_503/);
  fail = false; await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'zh'));
  assert.equal(s.statuses().at(-1).state, 'on');
});
test('服务：自限速每分钟 20 次，超了这句只显示英文；过了一分钟恢复', async t => {
  let now = 1_000_000; const s = service(t, { now: () => now });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  for (let k = 0; k < 21; k++) await s.cap.audio(clip);
  await until(() => s.lines().filter(l => l.state !== 'en').length === 21);
  assert.equal(s.calls.length, 20);
  assert.equal(s.lines().filter(l => l.state === 'skip' && l.reason === 'rate').length, 1);
  now += 61_000; await s.cap.audio(clip); await until(() => s.calls.length === 21);
});
test('服务：关掉后收掉在途翻译、不再推这句、也不再发新请求', async t => {
  const s = service(t, { fetchImpl: hang });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip); await until(() => s.calls.length === 1);
  assert.deepEqual(await s.cap.set({ meetingId: 'meet-0001', enabled: false }), { ok: true });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(s.lines().map(l => l.state), ['en'], '在途那句不再推 skip');
  assert.equal(s.statuses().at(-1).state, 'off');
  assert.equal((await s.cap.audio(clip)).skipped, 'off');
  assert.equal(s.calls.length, 1);
});
test('服务：会议结束（不在录制中）→ 打不开；录制中途结束 → 下一句自动关', async t => {
  const s = service(t, { state: 'ended' });
  const r = await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.equal(r.ok, false); assert.match(r.reason, /录制中/);
  const live = service(t); await live.cap.set({ meetingId: 'meet-0001', enabled: true });
  live.meeting.state = 'ended';
  assert.equal((await live.cap.audio(clip)).skipped, 'ended');
  assert.equal(live.cap.enabled('meet-0001'), false); assert.equal(live.calls.length, 0);
});
test('服务：没有可用路线时 set 回 { ok:false, reason }，不广播 status（不弹出空字幕条）', async t => {
  const s = service(t, { route: () => ({ ok: false, reason: '当前会议 AI 没有可用模型' }) });
  const r = await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.equal(r.ok, false); assert.equal(r.reason, '当前会议 AI 没有可用模型');
  assert.deepEqual(s.statuses(), [], '打不开不广播 error，否则悬浮窗被拉起又没人能关');
});
test('服务：识别排队太久跳过这句，状态提示 busy；临时 WAV 用完删掉', async t => {
  const s = service(t, { heard: () => { throw Object.assign(new Error('stale'), { code: 'CAPTION_STALE' }); } });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.equal((await s.cap.audio(clip)).skipped, 'asr');
  assert.equal(s.statuses().at(-1).state, 'busy');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(fs.readdirSync(s.cap.tmpDir), []);
});

// ---------- IPC 接线 ----------
test('IPC：meeting-caption:set / audio 注册；结束会议时自动关字幕', async t => {
  const { createMeetingHandlers } = require('../core/company-assistant/meeting-ipc');
  const offs = [];
  const m = { control: () => ({ ok: true }), caption: { set: r => ({ ok: true, got: r }), audio: r => ({ ok: true, got: r }), off: id => offs.push(id) } };
  const h = createMeetingHandlers({ meetings: m });
  assert.deepEqual(h['meeting-caption:set']({ meetingId: 'a', enabled: true }).got, { meetingId: 'a', enabled: true });
  assert.ok(h['meeting-caption:audio']);
  h['meeting-control']({ id: 'a', op: 'stop' });
  assert.deepEqual(offs, ['a']);
});
test('渲染端：toggleCaption 主进程同意才开始切句；关时先停切句再告诉主进程', async () => {
  const { MeetingCapture } = require('../renderer/meeting-capture');
  const cap = Object.create(MeetingCapture.prototype); cap.nodes = [];
  const calls = []; let allow = false;
  const call = async (name, r) => { calls.push([name, r]); return name === 'meeting-caption:set' && r.enabled ? (allow ? { ok: true } : { ok: false, reason: '不行' }) : { ok: true }; };
  assert.deepEqual(await cap.toggleCaption(call, 'm1', true), { ok: false, reason: '不行' });
  assert.equal(cap.captionSend, undefined);
  allow = true; await cap.toggleCaption(call, 'm1', true);
  assert.equal(typeof cap.captionSend, 'function');
  await cap.captionSend({ track: 'mic', at: 1, end: 2, data: 'QQ==' });
  assert.deepEqual(calls.at(-1), ['meeting-caption:audio', { meetingId: 'm1', track: 'mic', at: 1, end: 2, data: 'QQ==' }]);
  await cap.toggleCaption(call, 'm1', false);
  assert.equal(cap.captionSend, null); assert.deepEqual(calls.at(-1), ['meeting-caption:set', { meetingId: 'm1', enabled: false }]);
});

test('字幕事件经注入的 sendToRenderer 发出（悬浮窗靠它收事件）', () => {
  const { setBroadcast, MeetingCaption } = require('../core/company-assistant/meeting-caption');
  const got = [];
  setBroadcast((channel, payload) => got.push([channel, payload]));
  try { new MeetingCaption({}).status('on'); } finally { setBroadcast(null); }
  assert.deepEqual(got, [['meeting-caption:status', { state: 'on' }]]);
});

// ---------- 返工（审查 4 项必改 + 3 条建议） ----------
test('路线来源：会议页手选 / 自动推荐（没有 choice）按引擎标的 via 判，不再默认当公司模型', () => {
  const { routeSource } = require('../core/company-assistant/meeting-caption');
  assert.deepEqual(routeSource({ harness: 'claude', model: 'qwen3.8-27b', via: 'gateway' }), { ok: true, gateway: true });
  assert.deepEqual(routeSource({ harness: 'codex', model: 'GLM-5.2-WX', via: 'company' }), { ok: true, gateway: false });
  for (const via of ['own', 'api', 'local', '']) assert.equal(routeSource({ harness: 'claude', label: 'Claude Code · x', via }).ok, false, via);
  assert.deepEqual(routeSource({ harness: 'codeagent', model: '' }), { ok: true, gateway: false });
  assert.deepEqual(routeSource({ harness: 'claude', choice: { kind: 'claude', source: 'gateway' } }), { ok: true, gateway: true }, '全局选择仍按 choice.source');
});
test('会议引擎：每个模型带上真实线路 via，CodeAgent 一律公司模型；engineFor 把 via 交出来', () => {
  const engine = require('../core/company-assistant/meeting-engine');
  const list = engine.engines({ codeagent: [{ id: 'GLM-5.2-WX' }], claude: [{ id: 'qwen3.8-27b', via: 'gateway' }], codex: [{ id: 'x', via: 'own' }] });
  assert.deepEqual(list.map(e => [e.id, e.via]), [['codeagent|GLM-5.2-WX', 'company'], ['claude|qwen3.8-27b', 'gateway'], ['codex|x', 'own']]);
  assert.equal(engine.choose({ engine: 'claude|qwen3.8-27b' }, { claude: [{ id: 'qwen3.8-27b', via: 'gateway' }] }).via, 'gateway');
  assert.equal(engine.choose({}, {}).via, 'company', '什么都没有时退回 CodeAgent');
  const { MeetingCompanion } = require('../core/company-assistant/meeting');
  const fake = Object.create(MeetingCompanion.prototype);
  fake.deps = { meetingTerminals: () => ({}) }; fake.a = { deps: {} };
  fake.terminals = () => ({ codeagent: null, claude: [{ id: 'qwen3.8-27b', via: 'gateway' }], codex: null });
  assert.equal(fake.engineFor({ engine: 'claude|qwen3.8-27b' }).via, 'gateway', '会议页手选');
});
test('开字幕前按来源拉起本机反代；反代起不来就不开，给原因、不广播', async t => {
  const s = service(t);
  assert.equal((await s.cap.set({ meetingId: 'meet-0001', enabled: true })).ok, true);
  assert.deepEqual(s.proxyCalls, ['gateway']);
  const c = service(t, { ensureProxy: async () => { throw new Error('公司模型反代还没准备好'); } });
  c.companion.engineFor = () => ({ harness: 'codeagent', model: '' });
  const r = await c.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.deepEqual([r.ok, r.reason], [false, '公司模型反代还没准备好']);
  assert.equal(c.cap.enabled('meet-0001'), false); assert.deepEqual(c.statuses(), []);
});
test('等反代期间用户关了字幕：不再打开', async t => {
  let release; const s = service(t, { ensureProxy: () => new Promise(r => { release = r; }) });
  const opening = s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.set({ meetingId: 'meet-0001', enabled: false });
  release();
  assert.equal((await opening).ok, false);
  assert.equal(s.cap.enabled('meet-0001'), false);
});
test('字幕开着时反代算「有人在用」（activeCount），关掉后不算', async t => {
  const { activeCount } = require('../core/company-assistant/meeting-caption');
  const before = activeCount(), s = service(t);
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.equal(activeCount(), before + 1);
  await s.cap.set({ meetingId: 'meet-0001', enabled: false });
  assert.equal(activeCount(), before);
});
test('网关「想了太久」提示不当译文：这句跳过、下一句换备选快模型', async t => {
  let n = 0; const s = service(t, { fetchImpl: () => sseReply(n++ === 0 ? '（网关：「glm-5.3-flash」想了太久，到输出上限还没开始回答。）' : '好的') });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'skip'));
  assert.equal(s.lines().some(l => l.state === 'zh'), false);
  await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'zh'));
  assert.deepEqual(s.calls.map(c => c.body.model), ['qwen3.8-27b', 'deepseek-v4.1-flash']);
});
test('识别忙置 busy 后，下一句译成功状态回 on', async t => {
  let stale = true; const s = service(t, { heard: () => { if (stale) { stale = false; throw Object.assign(new Error('stale'), { code: 'CAPTION_STALE' }); } return { text: 'Back to normal now', lang: '<|en|>' }; } });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip); assert.equal(s.statuses().at(-1).state, 'busy');
  await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'zh'));
  assert.equal(s.statuses().at(-1).state, 'on');
});
test('暂停即收字幕：IPC 的 pause 调 off；暂停中的会议打不开', async t => {
  const { createMeetingHandlers } = require('../core/company-assistant/meeting-ipc');
  const offs = [], h = createMeetingHandlers({ meetings: { control: () => ({ ok: true }), caption: { off: id => offs.push(id) } } });
  h['meeting-control']({ id: 'a', op: 'pause' });
  assert.deepEqual(offs, ['a']);
  const s = service(t, { state: 'paused' });
  assert.equal((await s.cap.set({ meetingId: 'meet-0001', enabled: true })).ok, false);
});

// ---------- 接口化：失败只在接口内换模型，显示「字幕暂停 + 原因」，不降卡片 / 终端 ----------
test('服务：连续失败 3 句显示「字幕暂停」并列出换过的模型；下一句照常再试', async t => {
  const s = service(t, { fetchImpl: () => new Response('no', { status: 503 }) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  for (let k = 0; k < 3; k++) { await s.cap.audio(clip); await until(() => s.lines().filter(l => l.state === 'skip').length === k + 1); }
  const st = s.statuses().at(-1);
  assert.equal(st.state, 'error'); assert.match(st.message, /^字幕暂停：/); assert.match(st.message, /qwen3\.8-27b、deepseek-v4\.1-flash/);
  assert.deepEqual(s.calls.map(c => c.body.model), ['qwen3.8-27b', 'deepseek-v4.1-flash', 'qwen3.8-27b'], '只在接口内轮换备选模型');
});
test('服务：401 登录失效直接暂停，不再发请求、不换模型硬试', async t => {
  const s = service(t, { fetchImpl: () => new Response('no', { status: 401 }) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'skip'));
  assert.equal(s.lines().find(l => l.state === 'skip').reason, 'auth');
  const st = s.statuses().at(-1); assert.equal(st.state, 'paused'); assert.match(st.message, /^字幕暂停：部门 API 网关密钥失效（401）/);
  await s.cap.audio(clip); await until(() => s.lines().filter(l => l.state === 'skip').length === 2);
  assert.equal(s.lines().filter(l => l.state === 'skip')[1].reason, 'paused');
  assert.equal(s.calls.length, 1, '暂停后不再请求');
  const { pauseReason } = require('../core/company-assistant/meeting-caption');
  assert.match(pauseReason('HTTP_403'), /重新登录 CodeAgent/);
});
test('字幕条：error / paused 显示一行「字幕暂停 + 原因」，on 时收起', () => {
  const view = require('../renderer/meeting-caption/caption-view.js');
  assert.deepEqual(view.pauseLine({ state: 'on' }), { hidden: true, text: '' });
  assert.equal(view.pauseLine({ state: 'paused', message: '字幕暂停：CodeAgent 登录失效（401）' }).text, '字幕暂停：CodeAgent 登录失效（401）');
  assert.equal(view.pauseLine({ state: 'error', message: '连不上' }).text, '字幕暂停：连不上');
  assert.equal(view.statusDot({ state: 'paused', message: 'x' }).hidden, false);
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-caption', 'caption.html'), 'utf8');
  assert.match(html, /id="pause"/);
});

// 发布前审查（AG ⑤）：流里的 401 / 403 错误帧也要直停，不当普通上游错误轮换模型硬试。
const errorFrame = error => new Response(new ReadableStream({ start(c) {
  c.enqueue(enc('data: ' + JSON.stringify({ error }) + '\n\n')); c.close();
} }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
test('服务：SSE 里的 401 错误帧 → 字幕暂停、提示重新登录或检查密钥、不再请求', async t => {
  const s = service(t, { fetchImpl: () => errorFrame({ message: 'unauthorized', type: 'authentication_error', code: 401 }) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'skip'));
  assert.equal(s.lines().find(l => l.state === 'skip').reason, 'auth');
  const st = s.statuses().at(-1); assert.equal(st.state, 'paused'); assert.match(st.message, /^字幕暂停：.*(密钥|重新登录)/);
  await s.cap.audio(clip); await until(() => s.lines().filter(l => l.state === 'skip').length === 2);
  assert.equal(s.calls.length, 1, '暂停后不再请求');
});
test('服务：SSE 里按类型标的 403（无数字码）也直停；普通错误帧仍按上游错误轮换', async t => {
  const s = service(t, { fetchImpl: () => errorFrame({ message: 'no', type: 'permission_denied' }) });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  await s.cap.audio(clip); await until(() => s.statuses().at(-1).state === 'paused');
  const u = service(t, { fetchImpl: () => errorFrame({ message: 'boom', type: 'server_error' }) });
  await u.cap.set({ meetingId: 'meet-0001', enabled: true });
  await u.cap.audio(clip); await until(() => u.lines().some(l => l.state === 'skip'));
  assert.equal(u.lines().find(l => l.state === 'skip').reason, 'error');
  assert.notEqual(u.statuses().at(-1).state, 'paused');
});

// 状态行写代理实际调用的模型（2026-12-06 全新用户验收：显示名与代理日志不一致）。
test('服务：代理响应头给出实际模型与请求名不同时，状态行改写成实际模型', async t => {
  const s = service(t, { fetchImpl: () => { const r = sseReply('好的'); r.headers.set('x-company-proxy-model', 'Glm-5.3'); return r; } });
  await s.cap.set({ meetingId: 'meet-0001', enabled: true });
  assert.match(s.statuses().at(-1).message, /qwen3\.8-27b/);
  await s.cap.audio(clip); await until(() => s.lines().some(l => l.state === 'zh'));
  assert.equal(s.statuses().at(-1).state, 'on'); assert.match(s.statuses().at(-1).message, /· Glm-5\.3$/);
});
