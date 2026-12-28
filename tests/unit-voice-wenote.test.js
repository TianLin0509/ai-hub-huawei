'use strict';
// 公司版内网实时语音（core/voice-wenote.js，Top 4A）：本机假 HTTP + WebSocket 服务走通 SPES5 免密 → WeNote 5 步握手 → 流式出字 → 停录排空。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const W = require('../core/voice-wenote');
const voiceEngine = require('../core/voice-engine');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const FAST_DRAIN = { minMs: 60, quietMs: 40, maxMs: 600 };

// 假服务：login / 本机 SPES5 / WeNote / WS 都挂在同一个 127.0.0.1 端口下。
async function mockWenote(opts = {}) {
  const st = { sid: 'w1', calls: [], spes: [], frames: [], wsUrls: [], attachments: 0, created: [], loggedIn: false, wenoteSession: false, rejectAttachments: new Set(opts.rejectAttachments || []) };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      st.calls.push(`${req.method} ${u.pathname}`);
      const cookie = req.headers.cookie || '';
      const json = (code, v, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(v)); };
      const m = /^\/spes\/(\d+)\/(\w+)$/.exec(u.pathname);
      if (m) {
        const form = W.parseSpesBody(body);
        st.spes.push({ port: Number(m[1]), iface: m[2], version: form.version, origin: req.headers.origin, referer: req.headers.referer, sTimeStamp: form.sTimeStamp });
        if (!req.headers.origin || !req.headers.referer) { res.writeHead(403); res.end(); return; } // 实测：缺 Referer 必 403
        if ((opts.spesDown || []).includes(`${m[1]}/${form.version}`)) { res.writeHead(501); res.end(); return; }
        res.writeHead(200); res.end(`version=${form.version}&enablePwFree=w3login&key=ab+c/d==&content=x+y+z`);
        return;
      }
      switch (u.pathname) {
        case '/login1/': res.writeHead(200, { 'Set-Cookie': 'JSESSIONID=j1; Path=/' }); res.end('<html>'); return;
        case '/login1/rest/hwidcenter/spes-info':
          return json(200, { result: { spesLoginSwitch: opts.spesOff ? 'off' : 'on', spesLogoutFlg: '0', spesMode: '3', certificate: 'CERT', stimeStamp: 'T123', random: 'R9' } });
        case '/login1/rest/hwidcenter/spes-verify': {
          const b = JSON.parse(body);
          st.verifyKey = b.key; // 含 + 的密文必须原样带回
          return json(200, { result: { code: 200, spesKey: 'SK', account: 'u' } });
        }
        case '/login1/rest/hwidcenter/spes-login':
          st.loggedIn = true;
          if (opts.spesLoginBody) return json(200, opts.spesLoginBody);
          return json(200, { statusCode: 0 }, { 'Set-Cookie': ['hwsso_login=sso1; Domain=127.0.0.1; Path=/'] });
        case '/wenoteapp/ssoCallback.html':
          if (/hwsso_login=sso1/.test(cookie)) { st.wenoteSession = true; res.writeHead(302, { Location: '/wenoteapp/index.html', 'Set-Cookie': `wenote_sid=${st.sid}; Path=/` }); res.end(); return; }
          res.writeHead(200); res.end('login'); return;
        case '/wenoteapp/index.html': res.writeHead(200); res.end('ok'); return;
        case '/wenote/app/v1/csrfToken':
          if (opts.csrfDown) { res.writeHead(503); res.end(); return; }
          if (opts.rejectSession && st.wenoteSession) return json(200, { flag: 'in' });
          // 未登录时服务端也回 200 + {"flag":"in"}（假 200 陷阱）
          if (opts.csrfDelayMs && !st.delayed) { st.delayed = true; setTimeout(() => json(200, { flag: 'in' }), opts.csrfDelayMs); return; }
          return st.wenoteSession && cookie.includes(`wenote_sid=${st.sid}`) ? json(200, { data: 'CSRF-1' }) : json(200, { flag: 'in' });
        case '/wenote/app/v1/user': return json(200, { data: { orgId: 'ORG' } });
        case '/wenote/app/v1/wiki/list': return json(200, { data: opts.wikiArray ? [{ wikiId: 'WK' }] : { totalCount: 1, list: [{ id: 'WK' }] } });
        case '/wenote/app/v1/document':
          assert.equal(req.headers['x-csrf-token'], 'CSRF-1');
          st.created.push(JSON.parse(body));
          return json(200, { data: { docId: 'DOC1' } });
        default:
          if (u.pathname.startsWith('/wenote/app/v1/document/')) return json(200, { data: u.pathname.endsWith('/DOC1') ? { docId: 'DOC1' } : null });
          if (/\/wenote\/voice\/app\/v1\/document\/DOC1\/asrAttachmentInfo$/.test(u.pathname)) { st.attachments += 1; return json(200, { data: `ATT${st.attachments}` }); }
          res.writeHead(404); res.end();
      }
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://x');
    st.wsUrls.push(req.url); st.wsHeaders = req.headers;
    if (st.rejectAttachments.has(u.searchParams.get('attachmentId')) || !(req.headers.cookie || '').includes(`wenote_sid=${st.sid}`)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const say = inner => ws.send(JSON.stringify({ data: { messageBody: { text: JSON.stringify(inner) } } }));
      say({ taskId: 'TASK-7' });
      const script = opts.script || [
        ['progressive', '今天'], ['progressive', '金天天气'], ['sentence', '今天天气不错。'], ['progressive', '我们'], ['sentence', '我们开会。'],
      ];
      let n = 0;
      ws.on('message', (data, isBinary) => {
        const f = JSON.parse(data.toString());
        st.frames.push({ isBinary, ...f, bytes: f.data ? Buffer.from(f.data, 'base64').length : 0 });
        if (f.end) { setTimeout(() => say({ code: 0, data: { attributes: { msgtype: 'sentence', text: '收尾。' } } }), 20); return; }
        if (n < script.length && st.frames.length % 5 === 0) { const [msgtype, text] = script[n++]; say({ code: 0, data: { attributes: { msgtype, text } } }); }
        if (st.frames.length === 3) say({ code: 1, data: { attributes: { msgtype: 'sentence', text: '错误帧不应出现' } } });
      });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { st, base, close: () => new Promise(r => { wss.close(); server.closeAllConnections?.(); server.close(r); }) };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wenote-unit-'));
function session(base, dataDir, extra = {}) {
  return new W.WenoteSession({ dataDir, endpoints: W.endpointsFor('', base), ...extra });
}
// 48 kHz 正弦（响亮）PCM16LE
function tone48k(samples, amp = 8000) {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / 10)), i * 2);
  return b;
}

test('Cookie 根域桶：根域值覆盖同名子域旧值（避坑 1），过期 Cookie 删除', () => {
  const jar = new W.CookieJar('example.test');
  jar.store('wenote.example.test', ['hwsso=old; Path=/']);                         // 主机桶旧值
  jar.store('login.example.test', ['hwsso=new; Domain=.example.test; Path=/']);    // 根域新值
  assert.equal(jar.header('wenote.example.test'), 'hwsso=new');
  jar.store('wenote.example.test', ['sid=1']);
  assert.match(jar.header('wenote.example.test'), /sid=1/);
  assert.doesNotMatch(jar.header('login.example.test'), /sid=1/, '主机桶不外溢到兄弟子域');
  jar.store('x.example.test', ['hwsso=gone; Domain=example.test; Max-Age=0']);
  assert.doesNotMatch(jar.header('wenote.example.test'), /hwsso/);
  jar.setRoot('x_sso_token', 't');
  assert.ok(jar.has(['x_sso_token']));
  assert.equal(jar.header('other.test'), '');
});

test('SPES5 应答按首个 = 切分、不解码：Base64 里的 + / = 原样保留（避坑 4）', () => {
  const p = W.parseSpesBody('version=v3&enablePwFree=w3login&key=a+b/c==&content=x+y');
  assert.deepEqual(p, { version: 'v3', enablePwFree: 'w3login', key: 'a+b/c==', content: 'x+y' });
  assert.match(W.spesForm('v3', { certificate: 'C', stimeStamp: 'T' }), /^version=v3&certificate=C&sTimeStamp=T&cTimeStamp=&account=$/, '发给本机的是大写 T 的 sTimeStamp（避坑 2）');
  assert.deepEqual(W.SPES_ORDER[0], [18080, 'getSpesInfo', 'v3'], '首选 18080 getSpesInfo v3');
  assert.equal(W.SPES_ORDER.findIndex(x => x[1] === 'getDeviceAuthInfo') >= 3, true, 'getDeviceAuthInfo 排最后');
});

test('TLS 放行最小范围：只有本机 18080 / 63735 回环放行自签证书', () => {
  assert.equal(W.isSpesLoopback(new URL('https://localhost:18080/getSpesInfo')), true);
  assert.equal(W.isSpesLoopback(new URL('https://127.0.0.1:63735/x')), true);
  assert.equal(W.isSpesLoopback(new URL('https://localhost:8443/x')), false);
  assert.equal(W.isSpesLoopback(new URL('https://login.example.test:18080/x')), false);
});

test('地址按父域动态拼装，不写死公司域名；没有父域时不可用', () => {
  const e = W.endpointsFor('example.test');
  assert.equal(e.wenote, 'https://wenote.example.test');
  assert.equal(e.login, 'https://login.example.test');
  assert.equal(e.ws, 'wss://wenote.example.test');
  assert.equal(e.spes(18080, 'getSpesInfo'), 'https://localhost:18080/getSpesInfo');
  assert.equal(W.endpointsFor(''), null);
  assert.throws(() => new W.WenoteSession({ endpoints: null }), /公司域名/);
  // 本模块与测试里不得出现公司内网完整域名（公开版门禁规则）
  // 公开版导出会裁掉 tools/public-edition/**：规则文件在才查（与 unit-help-ask 同一写法）
  const rulesPath = path.join(__dirname, '..', 'tools', 'public-edition', 'public-rules.js');
  const rules = fs.existsSync(rulesPath) ? require(rulesPath) : null;
  if (rules) for (const f of ['core/voice-wenote.js', 'tests/unit-voice-wenote.test.js', 'core/voice-engine.js', 'main/ipc/voice-input-handlers.js', 'renderer/voice-input.js']) {
    const hits = rules.scanText(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), f).filter(h => h.severity !== 'warning');
    assert.deepEqual(hits, [], `${f} 不应命中公开版泄露规则`);
  }
});

test('重采样 48k→16k 与 960 字节分帧：块与块之间无缝，44.1k 长度正确', () => {
  const r = new W.Resampler16k(48000);
  let total = 0;
  for (let i = 0; i < 10; i++) total += r.push(new Int16Array(4096)).length; // 渲染层每块 4096 采样
  assert.equal(total, Math.floor(40960 / 3));
  const r2 = new W.Resampler16k(44100);
  let n2 = 0; for (let i = 0; i < 20; i++) n2 += r2.push(new Int16Array(4096)).length;
  assert.ok(Math.abs(n2 - 81920 * 16000 / 44100) <= 2, `44.1k → ${n2}`);
  const flat = new W.Resampler16k(48000).push(Int16Array.from({ length: 30 }, () => 1000));
  assert.deepEqual([...flat], Array(10).fill(1000), '直流电平保持');
  const up = new W.Resampler16k(8000).push(Int16Array.from([0, 100, 200, 300]));
  assert.deepEqual([...up], [0, 50, 100, 150, 200, 250], '8k 升采样线性插值');
  assert.equal(W.FRAME_BYTES, 960); assert.equal(W.FRAME_SAMPLES, 480);
});

test('近场门限：前 15 帧建底噪，之后低于底噪 +12 dB 的远场声音置零，本人说话保留', () => {
  const g = new W.NearFieldGate(12);
  const frame = amp => Int16Array.from({ length: 480 }, (_, i) => Math.round(amp * Math.sin(i / 5)));
  for (let i = 0; i < 15; i++) assert.equal(g.apply(frame(20)), true);
  const far = frame(50);       // 远场：约 +8 dB，被门限挡掉
  assert.equal(g.apply(far), false); assert.equal(far.every(v => v === 0), true);
  const near = frame(2000);    // 近场：远高于门限
  assert.equal(g.apply(near), true); assert.notEqual(near[1], 0);
});

test('端到端：假 200 识别为未登录 → SPES5 免密（双头、v3 优先）→ 落会话 → 建固定文档 → 流式 progressive 改写 / sentence 定稿 → 停录排空', async () => {
  const m = await mockWenote({ spesDown: ['18080/v3'] }); // 18080 v3 不通：应接着试 63735 v3
  const dataDir = tmp();
  try {
    const s = session(m.base, dataDir);
    const events = [];
    const stream = new W.WenoteStream({ session: s, sampleRate: 48000, onEvent: e => events.push(e), drain: FAST_DRAIN });
    await stream.ready;
    // SPES：带齐 Origin + Referer，探测序 18080 v3 → 63735 v3；sTimeStamp 来自 stimeStamp
    assert.deepEqual(m.st.spes.slice(0, 2).map(x => `${x.port}/${x.iface}/${x.version}`), ['18080/getSpesInfo/v3', '63735/getSpesInfo/v3']);
    assert.ok(m.st.spes.every(x => x.origin === m.base && x.referer === m.base + '/' && x.sTimeStamp === 'T123'));
    assert.equal(m.st.verifyKey, 'ab+c/d==', '密文里的 + 原样带回');
    // 假 200：第一次 csrfToken 回 {"flag":"in"}，没被当成已登录
    assert.equal(m.st.calls.filter(c => c === 'GET /wenote/app/v1/csrfToken').length >= 2, true);
    assert.deepEqual(m.st.created, [{ docType: '2', wikiId: 'WK', orgId: 'ORG', docTitle: W.DOC_TITLE }], 'wiki/list 分页对象形态也能取到 wikiId');
    const meta = JSON.parse(fs.readFileSync(path.join(dataDir, W.META_FILE), 'utf8'));
    assert.equal(meta.docId, 'DOC1'); assert.equal(meta.attachmentId, 'ATT1');
    assert.doesNotMatch(JSON.stringify(meta), /sso|CSRF|cookie/i, '磁盘上不落任何凭据');
    assert.match(m.st.wsUrls[0], /lang=cn&docId=DOC1&sceneCode=VIP&clientType=web&attachmentId=ATT1/);
    assert.equal(m.st.wsHeaders.origin, m.base);
    // 推 1 秒 48k 音频（12 块 × 4000 采样）
    for (let i = 0; i < 12; i++) await stream.audio(tone48k(4000));
    await sleep(150);
    assert.ok(m.st.frames.length >= 33, `frames=${m.st.frames.length}`);
    assert.ok(m.st.frames.every(f => !f.isBinary && f.taskId === 'TASK-7' && f.end === false && f.bytes === 960), '文本 JSON 帧，每帧 960 字节');
    assert.ok(await stream.finish());
    const t0 = Date.now();
    await new Promise((resolve, reject) => { const iv = setInterval(() => { if (events.some(e => e.type === 'done')) { clearInterval(iv); resolve(); } if (Date.now() - t0 > 3000) { clearInterval(iv); reject(new Error('no done')); } }, 20); });
    const last = m.st.frames[m.st.frames.length - 1];
    assert.deepEqual({ taskId: last.taskId, data: last.data, end: last.end }, { taskId: 'TASK-7', data: '', end: true });
    assert.ok(Date.now() - t0 < FAST_DRAIN.maxMs + 300);
    const partials = events.filter(e => e.type === 'partial').map(e => e.text);
    assert.ok(partials.includes('金天天气'), 'progressive 原地改写（开头可能被改）');
    assert.ok(partials.includes('今天天气不错。我们'), 'sentence 定稿后开新句');
    assert.ok(!partials.some(t => t.includes('错误帧')), 'code≠0 的帧丢弃');
    const done = events.find(e => e.type === 'done');
    assert.equal(done.text, '今天天气不错。我们开会。收尾。');
    assert.deepEqual(done.via, { wenote: 3 });
    assert.equal(events.some(e => e.type === 'error'), false);
    s.stopKeepalive();
    // 第二次说话：内存里的会话直接复用，不再走 SPES5
    const before = m.st.spes.length;
    const again = new W.WenoteStream({ session: s, sampleRate: 16000, onEvent: () => {}, drain: FAST_DRAIN });
    await again.ready; again.cancel(); s.stopKeepalive();
    assert.equal(m.st.spes.length, before);
  } finally { await m.close(); }
});

test('附件过期自愈：WS 握手被拒时重建一次附件编号再连', async () => {
  const m = await mockWenote({ rejectAttachments: ['STALE'], wikiArray: true });
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, W.META_FILE), JSON.stringify({ docId: 'DOC1', attachmentId: 'STALE' }));
  try {
    const s = session(m.base, dataDir);
    const stream = new W.WenoteStream({ session: s, sampleRate: 16000, onEvent: () => {}, drain: FAST_DRAIN });
    await stream.ready;
    assert.equal(m.st.wsUrls.length, 2);
    assert.match(m.st.wsUrls[0], /attachmentId=STALE/); assert.match(m.st.wsUrls[1], /attachmentId=ATT1/);
    assert.equal(m.st.created.length, 0, '已有文档校验通过，不重复创建');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, W.META_FILE), 'utf8')).attachmentId, 'ATT1');
    stream.cancel(); s.stopKeepalive();
  } finally { await m.close(); }
});

test('单点登录成功、语音服务仍未建立会话时，不要求用户重复登录 W3', async () => {
  const m = await mockWenote({ rejectSession: true });
  try {
    const s = session(m.base, tmp());
    const events = [];
    const stream = new W.WenoteStream({ session: s, sampleRate: 16000, onEvent: e => events.push(e) });
    await assert.rejects(stream.ready, /语音服务.*会话.*重试/);
    assert.ok(m.st.loggedIn && m.st.wenoteSession);
    assert.equal(s.csrf, '');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'error');
    assert.doesNotMatch(events[0].message, /W3|xGate/);
    assert.equal(m.st.calls.filter(c => c.endsWith('/spes-login')).length, 1);
  } finally { await m.close(); }
});

test('免密不通、也没有外部 Cookie：提示检查 W3；外部 Cookie 提供器可兜底；服务端 5xx 判网络', async () => {
  const m = await mockWenote({ spesOff: true });
  try {
    const events = [];
    const s1 = session(m.base, tmp());
    const st1 = new W.WenoteStream({ session: s1, sampleRate: 16000, onEvent: e => events.push(e) });
    await assert.rejects(st1.ready, { message: W.MESSAGES.login });
    assert.equal(events[0].type, 'error'); assert.match(events[0].message, /右上角登录 W3|xGate/);
    assert.doesNotMatch(events[0].message, /尚未登录|没有登录/);
    // 外部提供器给出单点 Cookie → 根域桶 → 落会话成功
    const s2 = session(m.base, tmp(), { cookieProvider: async () => [{ name: 'hwsso_login', value: 'sso1' }] });
    m.st.wenoteSession = false;
    const st2 = new W.WenoteStream({ session: s2, sampleRate: 16000, onEvent: () => {} });
    await st2.ready; st2.cancel(); s2.stopKeepalive();
  } finally { await m.close(); }
  const m2 = await mockWenote({ csrfDown: true });
  try {
    const s3 = session(m2.base, tmp());
    const st3 = new W.WenoteStream({ session: s3, sampleRate: 16000, onEvent: () => {} });
    await assert.rejects(st3.ready, { message: W.MESSAGES.network });
  } finally { await m2.close(); }
});

test('兜底分句：没收到 sentence 帧但隔了 1.2 秒以上，按长停顿开新句', () => {
  let t = 0;
  const events = [];
  const fake = { prepare: () => new Promise(() => {}), touch() {} };
  const s = new W.WenoteStream({ session: fake, sampleRate: 16000, onEvent: e => events.push(e), now: () => t });
  const msg = (inner) => Buffer.from(JSON.stringify({ data: { messageBody: { text: JSON.stringify(inner) } } }));
  s.receive(msg({ taskId: 'T' }));
  assert.equal(s.state, 'recording');
  s.receive(msg({ code: 0, data: { attributes: { msgtype: 'progressive', text: '第一句' } } }));
  t = 1500;
  s.receive(msg({ code: 0, data: { attributes: { msgtype: 'progressive', text: '第二句' } } }));
  assert.equal(events.at(-1).text, '第一句第二句');
  t = 1700;
  s.receive(msg({ code: 0, data: { attributes: { msgtype: 'progressive', text: '第二句改' } } }));
  assert.equal(events.at(-1).text, '第一句第二句改');
  clearTimeout(s.timer); s.cancel();
});

test('公司版路由：默认内网实时语音；显式选本地且已安装才走本地；非公司版识别方式不变', () => {
  assert.equal(voiceEngine.resolveCompanyEngine({}, false), 'wenote');
  assert.equal(voiceEngine.resolveCompanyEngine({}, true), 'wenote');
  assert.equal(voiceEngine.resolveCompanyEngine({ engine: 'local' }, false), 'wenote', '本地没装时不报错弹窗，自动用内网');
  assert.equal(voiceEngine.resolveCompanyEngine({ engine: 'local' }, true), 'local');
  assert.deepEqual(voiceEngine.COMPANY_ENGINES, ['wenote', 'local']);
  assert.deepEqual(voiceEngine.ENGINES, ['local', 'tokenplan', 'streaming'], '非公司版可选项不含 wenote');
  if (!require('../core/company-ai-policy').companyOnly()) {
    const dir = tmp();
    for (const engine of ['local', 'tokenplan', 'streaming']) assert.equal(voiceEngine.resolveEngine({ engine }, dir).engine, engine);
    assert.ok(['local', 'tokenplan', 'streaming'].includes(voiceEngine.resolveEngine({}, dir).engine));
  }
  assert.equal(voiceEngine.describeVia({ wenote: 2 }), '内网实时语音 2 段');
});

// IPC 层：同一份代码按发行版切换。公司版默认内网实时语音、开箱可点、只认两种识别方式；社区版的选项与报错保持原样。
test('IPC：公司版 voice:config / save-config / start 走内网实时语音；社区版行为不变', async () => {
  const policy = require('../core/company-ai-policy');
  const original = policy.companyOnly;
  const dataDir = tmp();
  const prevDir = process.env.CLAUDE_HUB_DATA_DIR, prevKey = process.env.DASHSCOPE_API_KEY;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir; delete process.env.DASHSCOPE_API_KEY;
  const register = company => {
    policy.companyOnly = () => company;
    const handlers = {}, created = [];
    const ipcMain = { handle: (name, fn) => { handlers[name] = fn; } };
    require('../main/ipc/voice-input-handlers').registerVoiceInputIpc(ipcMain, {
      safeStorage: { isEncryptionAvailable: () => false }, app: { on() {} }, envStartDelayMs: 1e9,
      getLocal: () => null, getSpeaker: () => null,
      createWenote: options => { created.push(options); return { ready: Promise.resolve(), cancel() {} }; },
    });
    return { handlers, created };
  };
  const sender = { id: 7, isDestroyed: () => false, send() {}, once() {}, on() {} };
  try {
    const co = register(true);
    const view = co.handlers['voice:config']({}, 'proj');
    assert.equal(view.engine, 'wenote'); assert.equal(view.keySet, true, '开箱可点');
    assert.equal(view.company, true); assert.deepEqual(view.companyEngines, ['wenote', 'local']);
    assert.match(view.model, /WeNote/); assert.equal(view.voiceprint.appliesTo, 'none');
    assert.throws(() => co.handlers['voice:save-config']({}, { region: 'beijing', engine: 'tokenplan', project: 'proj' }), /识别方式无效/);
    assert.equal(co.handlers['voice:save-config']({}, { region: 'beijing', engine: 'local', project: 'proj' }).engine, 'wenote', '本地没装：保存了也自动用内网');
    const started = await co.handlers['voice:start']({ sender }, { id: 'abcdefabcdefabcdef12', project: 'proj', sampleRate: 48000 });
    assert.equal(started.id, 'abcdefabcdefabcdef12');
    assert.equal(co.created.length, 1); assert.equal(co.created[0].sampleRate, 48000); assert.ok(co.created[0].session instanceof W.WenoteSession);
    co.created[0].session.stopKeepalive();
    const home = register(false);
    const hv = home.handlers['voice:config']({}, 'proj');
    assert.equal(hv.company, false); assert.equal(hv.companyEngines, null);
    assert.ok(voiceEngine.ENGINES.includes(hv.engine), `社区版识别方式仍在原三种之内：${hv.engine}`);
    assert.throws(() => home.handlers['voice:save-config']({}, { region: 'beijing', engine: 'wenote', project: 'proj' }), /识别方式无效/, '社区版不能选内网实时语音');
    assert.equal(home.handlers['voice:save-config']({}, { region: 'beijing', engine: 'streaming', project: 'proj' }).engine, 'streaming');
    await assert.rejects(home.handlers['voice:start']({ sender: { ...sender, id: 8 } }, { id: 'abcdefabcdefabcdef13', project: 'proj', sampleRate: 48000 }), /百炼语音 API Key/);
    assert.equal(home.created.length, 0);
  } finally {
    policy.companyOnly = original;
    if (prevDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDir;
    if (prevKey !== undefined) process.env.DASHSCOPE_API_KEY = prevKey;
  }
});

// ── 主审 m19 回归（2026-12-09）──
test('P0-1 欢迎帧紧跟握手到达：不再种超时定时器，持续录音超过 timeoutMs×1.6 仍在录', async () => {
  const m = await mockWenote();
  try {
    const s = session(m.base, tmp());
    const events = [];
    const stream = new W.WenoteStream({ session: s, sampleRate: 16000, timeoutMs: 250, onEvent: e => events.push(e), drain: FAST_DRAIN });
    await stream.ready;
    const end = Date.now() + 400;
    while (Date.now() < end) { await stream.audio(Buffer.alloc(960 * 2)); await sleep(40); }
    assert.equal(stream.state, 'recording');
    assert.equal(events.some(e => e.type === 'error'), false);
    stream.cancel(); s.stopKeepalive();
  } finally { await m.close(); }
});

test('P0-2 冷启动 3.5 秒：攒下的 3.5 秒 48k 录音连上后一次冲刷，不判积压', async () => {
  const m = await mockWenote({ csrfDelayMs: 3500 });
  try {
    const s = session(m.base, tmp());
    const events = [];
    const t0 = Date.now();
    const stream = new W.WenoteStream({ session: s, sampleRate: 48000, onEvent: e => events.push(e), drain: FAST_DRAIN });
    await stream.ready;
    assert.ok(Date.now() - t0 >= 3400, '确实经历了 3.5 秒冷启动');
    for (let i = 0; i < 41; i++) await stream.audio(tone48k(4096)); // 约 3.5 秒，渲染层每块 4096 采样
    assert.equal(stream.state, 'recording');
    assert.equal(events.some(e => e.type === 'error'), false);
    stream.cancel(); s.stopKeepalive();
  } finally { await m.close(); }
});

test('P0-2 渲染层：连接期间攒下的声音按回放补发，不计入实时积压上限', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/voice-input.js'), 'utf8');
  assert.match(src, /for \(const pcm of r\.pending\.splice\(0\)\) send\(pcm, true\);/);
  assert.match(src, /const send = \(pcm, replay = false\) => \{\r?\n\s+if \(!replay\) \{/);
});

test('P1-1 spes-login：statusText 空串 / null 不算成功；要求二次认证退回兜底；旧单点 Cookie 不能蒙混过关', async () => {
  for (const [body, reason] of [[{ statusCode: 500, statusText: '' }, 'spes-login'], [{ statusCode: 500, statusText: null }, 'spes-login'], [{ statusCode: 0, result: { bifactor: true } }, 'spes-mfa']]) {
    const m = await mockWenote({ spesLoginBody: body });
    try {
      const e = W.endpointsFor('', m.base);
      const jar = new W.CookieJar(e.cookieRoot);
      jar.setRoot('hwsso_login', 'stale-from-hours-ago');
      const r = await W.spesLogin({ endpoints: e, jar, targetUrl: `${m.base}/wenoteapp/ssoCallback.html` });
      assert.deepEqual(r, { ok: false, reason }, JSON.stringify(body));
      assert.equal(jar.has(['hwsso_login']), false, '旧单点 Cookie 已清');
    } finally { await m.close(); }
  }
  assert.deepEqual(W.parseSpesBody('key=a+b\r\n'), { key: 'a+b' }, '应答末尾换行先去掉');
});

test('P1-1 跟随跳转：不从 https 降级跳到 http', async () => {
  const seen = [];
  const request = async url => { seen.push(url); return url.startsWith('https:') ? { status: 302, headers: { location: 'http://a.example.test/x' }, body: '' } : { status: 200, headers: {}, body: '' }; };
  const s = new W.WenoteSession({ endpoints: W.endpointsFor('example.test'), request });
  await s.landSession();
  assert.equal(seen.length, 1);
  assert.ok(seen.every(u => u.startsWith('https:')));
});

test('P1-2 CSRF 缓存期内会话被踢：WS 被拒 → 附件重建也连不上 → 缓存作废、完整重登后连上', async () => {
  const m = await mockWenote();
  try {
    const s = session(m.base, tmp());
    const a = new W.WenoteStream({ session: s, sampleRate: 16000, onEvent: () => {}, drain: FAST_DRAIN });
    await a.ready; a.cancel();
    m.st.sid = 'w2'; // 服务端踢掉旧会话：旧 Cookie 的 csrfToken 回假 200，WS 401
    const events = [];
    const b = new W.WenoteStream({ session: s, sampleRate: 16000, onEvent: e => events.push(e), drain: FAST_DRAIN });
    await b.ready;
    assert.equal(b.state, 'recording');
    assert.ok(m.st.wsUrls.length >= 4, `ws 尝试次数 ${m.st.wsUrls.length}`);
    assert.equal(events.some(e => e.type === 'error'), false);
    b.cancel(); s.stopKeepalive();
  } finally { await m.close(); }
});

// ── W3 登录中心浏览器兜底（2026-12-09 绿区实测：纯 Node 调 spes-verify 被浏览器指纹拦成 -1）──
function fakeCenter(hrefs, cookies) {
  const calls = [], hooks = [];
  const center = {
    on: (ev, fn) => hooks.push([ev, fn]),
    withPage: async (opts, fn) => {
      calls.push({ opts });
      let i = 0;
      const page = {
        closed: false,
        send: async (method, params) => {
          calls.push({ method, params });
          if (method === 'Runtime.evaluate') return { result: { result: { value: hrefs[Math.min(i++, hrefs.length - 1)] } } };
          if (method === 'Network.getCookies') return { result: { cookies } };
          return { result: {} };
        },
      };
      return fn(page);
    },
  };
  return { center, calls, hooks };
}

test('w3PageCookies：从 W3 登录页进、目标指回 WeNote 回调；落回 WeNote 且已有单点 Cookie 才取；W3 退出登录时清内存会话', async () => {
  const e = W.endpointsFor('example.test');
  const cookies = [{ name: 'hwsso_login', value: 's', domain: '.example.test' }, { name: 'wsid', value: '1', domain: 'wenote.example.test' }];
  const f = fakeCenter(['https://login.example.test/login1/', 'https://login.example.test/login1/xgate', 'https://wenote.example.test/wenoteapp/ssoCallback.html'], cookies);
  const got = await W.w3PageCookies(f.center, e, { pollMs: 1, settleMs: 1 });
  assert.deepEqual(got, cookies);
  assert.equal(f.calls[0].opts.feature, 'voice-wenote');
  assert.ok(f.calls[0].opts.signal instanceof AbortSignal);
  assert.deepEqual(f.calls.find(c => c.method === 'Page.navigate').params,
    { url: 'https://login.example.test/login1/?redirect=' + encodeURIComponent('https://wenote.example.test/wenoteapp/ssoCallback.html') });
  assert.equal(f.calls.filter(c => c.method === 'Runtime.evaluate').length, 3, '还在登录页时继续等');
  assert.deepEqual(f.calls.find(c => c.method === 'Network.getCookies').params, { urls: ['https://wenote.example.test/', 'https://login.example.test/'] });
  await W.w3PageCookies(f.center, e, { pollMs: 1, settleMs: 1 });
  // 没有单点 Cookie（还没登录 W3）、页面失败、中心未启用：都返回空，由会话给出「请登录 W3」提示
  assert.deepEqual(await W.w3PageCookies(fakeCenter(['https://wenote.example.test/x'], [{ name: 'other', value: '1' }]).center, e, { pollMs: 1, timeoutMs: 3050 }), []);
  assert.deepEqual(await W.w3PageCookies({ withPage: async () => ({ ok: false, needsLogin: true }) }, e), []);
  assert.deepEqual(await W.w3PageCookies(null, e), []);
});

test('外部 Cookie 按原作用域入桶：父域进根域桶、WeNote 主机进主机桶，免密不通时靠它落会话', async () => {
  const m = await mockWenote({ spesOff: true });
  try {
    let asked = null;
    const s = session(m.base, tmp(), { cookieProvider: async opts => { asked = opts; return [{ name: 'hwsso_login', value: 'sso1', domain: '.127.0.0.1' }, { name: 'junk', value: 'x', domain: '.other.test' }]; } });
    const st = new W.WenoteStream({ session: s, sampleRate: 16000, onEvent: () => {} });
    await st.ready; st.cancel(); s.stopKeepalive();
    assert.equal(asked.endpoints, s.endpoints, '提供器拿到会话的地址');
    assert.match(s.jar.header('127.0.0.1'), /hwsso_login=sso1/);
    assert.equal(s.jar.buckets.has('other.test'), false, '外域 Cookie 不进别的桶');
    assert.doesNotMatch(s.jar.header('127.0.0.1'), /junk=/, '外域 Cookie 直接丢弃');
  } finally { await m.close(); }
});

test('main.js 接线：语音注册处把 w3 登录中心交给 w3PageCookies，只改这一处', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const call = main.slice(main.indexOf('registerVoiceInputIpc(ipcMain, {'));
  const block = call.slice(0, call.indexOf('\n});') + 4);
  assert.match(block, /getW3Cookies: async \(\{ endpoints \} = \{\}\) => \(w3LoginCenter \? require\('\.\/core\/voice-wenote'\)\.w3PageCookies\(w3LoginCenter, endpoints\) : \[\]\)/);
  assert.equal((main.match(/w3PageCookies/g) || []).length, 1);
  // 退出 w3 登录清语音内存会话：注册时就挂好，不等第一次走浏览器兜底
  assert.match(main, /w3LoginCenter\?\.on\('logout', \(\) => \{ try \{ require\('\.\/core\/voice-wenote'\)\.forgetShared\(\); \}/);
});
