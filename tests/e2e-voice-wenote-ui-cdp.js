'use strict';
// 公司版内网实时语音 · 界面验收截图（1440×900，隐藏窗口，隔离数据目录）
//   node tests/e2e-voice-wenote-ui-cdp.js --out <目录>
// 真实隔离 Hub（公司版）+ Chromium 假麦克风（真实音频帧经 AudioWorklet → IPC → 重采样分帧 → WebSocket）+ 本机假 WeNote 服务。
// 截三张图：① 群聊输入框下方麦克风默认态；② 录音中边说边出字；③ 右键打开的公司版语音设置。打印 JSON 证据。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { WebSocketServer } = require('ws');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// 本机假 WeNote：免密、落会话、文档、附件、WS 流式（每 8 帧回一条识别结果）。
function startMock(ev) {
  const SCRIPT = [['progressive', '帮我'], ['progressive', '帮我看一下'], ['progressive', '帮我看一下今天的方针'], ['sentence', '帮我看一下今天的仿真结果，'],
    ['progressive', '重点'], ['progressive', '重点关注调度'], ['sentence', '重点关注调度增益和误块率。']];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      ev.http.push(`${req.method} ${u.pathname}`);
      const json = (v, h = {}) => { res.writeHead(200, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(v)); };
      const cookie = req.headers.cookie || '';
      if (/^\/spes\//.test(u.pathname)) { res.writeHead(req.headers.origin && req.headers.referer ? 200 : 403); res.end('version=v3&enablePwFree=w3login&key=k+1&content=c+2'); return; }
      switch (u.pathname) {
        case '/login1/rest/hwidcenter/spes-info': return json({ result: { spesLoginSwitch: 'on', spesLogoutFlg: '0', certificate: 'C', stimeStamp: 'T', random: 'R' } });
        case '/login1/rest/hwidcenter/spes-verify': return json({ result: { code: 200, spesKey: 'SK' } });
        case '/login1/rest/hwidcenter/spes-login': return json({ statusCode: 0 }, { 'Set-Cookie': 'hwsso_login=s; Domain=127.0.0.1; Path=/' });
        case '/wenoteapp/ssoCallback.html': res.writeHead(200, /hwsso_login/.test(cookie) ? { 'Set-Cookie': 'wsid=1; Path=/' } : {}); res.end(); return;
        // 第一次查登录态故意慢 3.5 秒：模拟内网首次登录，验证连接期间攒下的声音回放时不被判「积压」
        case '/wenote/app/v1/csrfToken': if (!ev.coldStart) { ev.coldStart = true; setTimeout(() => json({ flag: 'in' }), 3500); return; } return json(/wsid=1/.test(cookie) ? { data: 'CSRF' } : { flag: 'in' });
        case '/wenote/app/v1/user': return json({ data: { orgId: 'O' } });
        case '/wenote/app/v1/wiki/list': return json({ data: [{ wikiId: 'W' }] });
        case '/wenote/app/v1/document': return json({ data: { docId: 'D1' } });
        default:
          if (u.pathname.endsWith('/asrAttachmentInfo')) return json({ data: 'A1' });
          if (u.pathname.startsWith('/wenote/app/v1/document/')) return json({ data: { docId: 'D1' } });
          res.writeHead(200); res.end('');
      }
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
    ev.ws.push(req.url);
    const say = inner => ws.send(JSON.stringify({ data: { messageBody: { text: JSON.stringify(inner) } } }));
    say({ taskId: 'TASK-E2E' });
    let frames = 0, n = 0;
    ws.on('message', raw => {
      const f = JSON.parse(raw.toString());
      if (f.end) { ev.endFrame = true; return; }
      frames += 1; ev.frames = (ev.frames || 0) + 1; ev.frameBytes = Buffer.from(f.data, 'base64').length; ev.textFrames = typeof raw === 'object';
      if (frames % 8 === 0 && n < SCRIPT.length) { const [msgtype, text] = SCRIPT[n++]; say({ code: 0, data: { attributes: { msgtype, text } } }); }
    });
  }));
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${server.address().port}`, close: () => { wss.close(); server.closeAllConnections?.(); server.close(); } })));
}

async function run() {
  const out = path.resolve(arg('out', path.join(REPO, 'artifacts', 'voice-wenote-ui')));
  fs.mkdirSync(out, { recursive: true });
  const ev = { http: [], ws: [], rendererErrors: [] };
  const mock = await startMock(ev);
  // 本仓库就是公司版（community-edition.json 的 target 为 company）；不是公司版就不跑，免得截到社区版界面
  if (JSON.parse(fs.readFileSync(path.join(REPO, 'community-edition.json'), 'utf8')).target !== 'company') throw Error('Run in the company edition');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wenote-ui-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const d of [data, work, path.join(work, 'voice-demo'), personal, path.join(root, 'scan'), path.join(data, 'w3-login')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, 'w3-login', 'settings.json'), JSON.stringify({ enabled: false, silentCheck: false }));
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  fs.writeFileSync(path.join(personal, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'voice-ui', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  require(path.join(REPO, 'core/codeagent-model-probe')).writeProbed(path.join(personal, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
    AI_HUB_W3_TEST_XGATE: 'absent', AI_HUB_WENOTE_TEST_BASE: mock.base };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'voice-wenote-ui', extraEnv,
      extraArgs: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)); } catch {} });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, what, timeout = 40000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
      throw Error('Timeout ' + what + (last ? ': ' + last : ''));
    };
    const click = async ({ x, y }, button = 'left') => {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button, clickCount: 1, x, y });
    };
    const shot = async (name, clip) => { const file = path.join(out, name); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) })).data, 'base64')); return file; };
    await wait('typeof selectSession === "function"', 'renderer ready', 60000);
    await sleep(2000);
    // ── 单会话输入框（95% 的用户在这里）：下方老位置的麦克风 ──
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: path.join(work, 'voice-demo'), title: '语音单会话' } })})`);
    ev.session = { created: !!created?.id };
    await sleep(2500);
    await c.eval(`selectSession(${JSON.stringify(created.id)})`);
    const BAR = '#terminal-panel .floating-input-bar';
    await wait(`(()=>{const b=document.querySelector('${BAR} .voice-mic');return b&&b.getClientRects().length>0})()`, 'session composer mic');
    await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 10 });
    await sleep(1000);
    const sArea = `(()=>{const bar=document.querySelector('${BAR}');const r=bar.getBoundingClientRect();const m=bar.querySelector('.voice-mic').getBoundingClientRect();
      return {clip:{x:0,y:Math.max(0,r.y-12),width:innerWidth,height:Math.min(innerHeight,r.bottom+4)-Math.max(0,r.y-12),scale:1},mic:{x:Math.round(m.x+m.width/2),y:Math.round(m.y+m.height/2),w:Math.round(m.width),h:Math.round(m.height)},barH:Math.round(r.height),
        inputH:Math.round(bar.querySelector('[contenteditable]').getBoundingClientRect().height),
        rail:[...bar.querySelectorAll('.composer-rail > *')].filter(e=>e.getClientRects().length).map(e=>String(e.className).split(' ')[0])};})()`;
    const s0 = await c.eval(sArea);
    ev.session.idle = { mic: s0.mic, barH: s0.barH, inputH: s0.inputH, rail: s0.rail };
    ev.session.removedPresent = await c.eval(`['.prompt-polish-tools','.fa-entry','.composer-expand-editor'].filter(x=>document.querySelector('${BAR} '+x))`);
    ev.session.shotIdle = await shot('20261209-m14-voice-s1-session-idle.png', s0.clip);
    await click(s0.mic);
    await wait(`(document.querySelector('${BAR} [contenteditable]')?.innerText||'').includes('调度')`, 'session streaming text', 30000);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 300 });
    await sleep(600);
    const s1 = await c.eval(sArea);
    ev.session.live = { barH: s1.barH, inputH: s1.inputH, ...(await c.eval(`(()=>{const v=document.querySelector('${BAR} .voice-status');return {status:v?.textContent,host:v?.parentElement?.className,input:document.querySelector('${BAR} [contenteditable]').innerText}})()`)) };
    ev.session.shotLive = await shot('20261209-m14-voice-s2-session-live.png', s1.clip);
    ev.session.shotLiveFull = await shot('20261209-m14-voice-s2-session-live-full.png');
    await click(s1.mic);
    await wait(`/语音输入完成/.test(document.querySelector('${BAR} .voice-status')?.textContent||'')`, 'session done', 15000);
    ev.session.done = await c.eval(`document.querySelector('${BAR} .voice-status').textContent`);
    await sleep(3200);
    // ── 群聊输入框 ──
    const meeting = await c.eval(`(async()=>{const ipc=require('electron').ipcRenderer;const g=await ipc.invoke('create-meeting',{title:'语音输入验收',groupChat:true,workspace:${JSON.stringify(path.join(work, 'voice-demo'))},slots:[{kind:'codeagent'}]});return g&&{id:g.id};})()`);
    ev.meeting = meeting;
    await sleep(2500);
    // 像用户一样点左侧列表里的群聊
    const sel = `[data-meeting-id="${meeting.id}"]`;
    const item = await wait(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return null;const r=el.getBoundingClientRect();if(!r.width)return null;const x=r.left+r.width/2,y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);return hit===el||el.contains(hit)?{x,y}:null;})()`, 'meeting in sidebar');
    await click(item);
    await wait(`!!document.querySelector('#mr-input-row .voice-mic') && document.querySelector('#mr-input-box')?.getClientRects().length > 0`, 'meeting composer with mic');
    await c.eval(`[...document.querySelectorAll('button')].filter(b=>['知道了','稍后','关闭'].includes(b.textContent.trim())&&b.offsetParent&&!b.closest('.voice-settings')).forEach(b=>b.click())`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 10 });
    await sleep(800);
    const area = `(()=>{const row=document.querySelector('#mr-input-row');const head=document.querySelector('#mr-composer-head');const top=Math.min(row.getBoundingClientRect().top,(head||row).getBoundingClientRect().top);const r=row.getBoundingClientRect();
      const mic=document.querySelector('#mr-input-row .voice-mic').getBoundingClientRect();
      return {clip:{x:Math.max(0,r.left-16),y:Math.max(0,top-60),width:Math.min(innerWidth-Math.max(0,r.left-16),r.width+32),height:Math.min(innerHeight,r.bottom+16)-Math.max(0,top-60),scale:1},
        mic:{x:Math.round(mic.x+mic.width/2),y:Math.round(mic.y+mic.height/2),w:Math.round(mic.width),h:Math.round(mic.height)},rowH:Math.round(r.height)};})()`;
    const a0 = await c.eval(area);
    ev.idle = { mic: a0.mic, rowH: a0.rowH, title: await c.eval(`document.querySelector('#mr-input-row .voice-mic').title`) };
    ev.shot1 = await shot('20261209-m14-voice-1-mic-idle.png', a0.clip);
    ev.shot1full = await shot('20261209-m14-voice-1-mic-idle-full.png');
    // ② 点麦克风开始：真实鼠标点击
    await click(a0.mic);
    await wait(`(document.querySelector('#mr-input-box')?.innerText||'').includes('调度')`, 'streaming text in input', 30000);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 400 }); // 鼠标移开，截图不带悬停提示
    await sleep(600);
    const live = await c.eval(`(()=>({status:document.querySelector('#mr-composer-head .voice-status')?.textContent,statusHost:document.querySelector('#mr-composer-head .voice-status')?.parentElement?.id,input:document.querySelector('#mr-input-box').innerText,pressed:document.querySelector('#mr-input-row .voice-mic').getAttribute('aria-pressed'),micTitle:document.querySelector('#mr-input-row .voice-mic').title,rowH:Math.round(document.querySelector('#mr-input-row').getBoundingClientRect().height)}))()`);
    ev.live = live;
    const a1 = await c.eval(area);
    ev.shot2 = await shot('20261209-m14-voice-2-live-streaming.png', a1.clip);
    ev.shot2full = await shot('20261209-m14-voice-2-live-streaming-full.png');
    // 停止 → 排空 → 完成
    const a2 = await c.eval(area);
    await click(a2.mic);
    await wait(`/语音输入完成/.test(document.querySelector('#mr-composer-head .voice-status')?.textContent||'')`, 'done status', 15000);
    ev.done = await c.eval(`({status:document.querySelector('#mr-composer-head .voice-status')?.textContent,input:document.querySelector('#mr-input-box').innerText})`);
    ev.shot2b = await shot('20261209-m14-voice-2b-done.png', (await c.eval(area)).clip);
    await sleep(3200);
    // ③ 右键打开设置
    const a3 = await c.eval(area);
    await click(a3.mic, 'right');
    await wait(`(()=>{const s=document.querySelector('.voice-settings-dialog select');const save=[...document.querySelectorAll('.voice-settings-dialog button')].find(b=>b.textContent==='保存');return s&&s.options.length===2&&save&&!save.disabled})()`, 'settings dialog');
    await sleep(500);
    ev.settings = await c.eval(`(()=>{const d=document.querySelector('.voice-settings-dialog');const vis=e=>e.getClientRects().length>0;
      return {options:[...d.querySelector('select').options].map(o=>o.textContent+(o.disabled?'(禁用)':'')),value:d.querySelector('select').value,
        visibleLabels:[...d.querySelectorAll('label,legend')].filter(vis).map(l=>(l.firstChild?.textContent||l.textContent).trim().slice(0,24)),
        hasApiKey:[...d.querySelectorAll('input')].some(i=>i.type==='password'&&vis(i)), scroll:d.scrollHeight>d.clientHeight, height:Math.round(d.getBoundingClientRect().height),
        text:d.innerText.slice(0,600)};})()`);
    ev.shot3 = await shot('20261209-m14-voice-3-settings-company.png');
    // 切到「本地离线识别」看收放（本机未装时该项禁用，此处只读状态）
  } catch (error) {
    // 失败现场：整页截图 + 关键节点状态，便于定位
    try {
      fs.writeFileSync(path.join(out, '20261209-m14-voice-debug.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      ev.debug = await c.eval(`({mic:!!document.querySelector('.voice-mic'),row:!!document.querySelector('#mr-input-row'),box:document.querySelector('#mr-input-box')?.getClientRects().length,active:document.querySelector('.session-item.active,.active')?.className,status:document.querySelector('#mr-composer-head .voice-status')?.textContent})`);
    } catch {}
    ev.error = error.message;
    fs.writeFileSync(path.join(out, '20261209-m14-voice-ui-evidence.json'), JSON.stringify(ev, null, 1));
    throw error;
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    mock.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  ev.http = [...new Set(ev.http)];
  fs.writeFileSync(path.join(out, '20261209-m14-voice-ui-evidence.json'), JSON.stringify(ev, null, 1));
  console.log(JSON.stringify(ev, null, 1));
}
run().catch(e => { console.error(e.stack || e.message); process.exit(1); });
