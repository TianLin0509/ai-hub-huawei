'use strict';
// 专属 WeLink 助手界面验收（2026-11-13）：真实界面 + 真实主进程，WeLink 接口与网关换成本机假服务。
// 全新数据目录走一遍：手机页 → 创建我的专属助手 → 出二维码 → 假装手机确认 → 自动开启并连上网关 → 私聊一句进助理。
// 用法：node tests/e2e-company-welink-bot-cdp.js [输出目录] [--robot-ui] [--exe 安装后的程序路径 --version 预期版本]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { railClick } = require('./helpers/rail-nav');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/welink-bot-cdp');
const robotUI = process.argv.includes('--robot-ui');
const robotJourney = robotUI || process.argv.includes('--robot');
const arg = flag => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : '';
const exe = arg('--exe'), expected = String(arg('--version') || '').replace(/^v/, '');
if (process.argv.includes('--exe') && (!exe || !path.isAbsolute(exe) || !fs.statSync(exe).isFile() || !expected))
  throw new Error('正式包测试需要安装后的程序绝对路径和预期版本');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-welink-bot-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  if (robotUI) {
    const dir = path.join(dataDir, 'company-assistant');
    const day = require('../core/company-assistant/data').dayKey(Date.now());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'raw-' + day + '.json'), JSON.stringify({
      day, at: Date.now(), login: { ok: true, uid: 'user001' },
      conversations: [{ id: '902', name: '答疑群', group: true }, { id: '903', name: '其他群', group: true }],
      messages: {}, meetings: [], calendar: [], mails: [], errors: [],
    }));
  }
  const result = { passed: false, testRoot: root, checks: [], fixture: 'isolated Hub, real renderer/IPC, fake WeLink register API + gateway on 127.0.0.1' };
  // 假 WeLink：扫码接口 + 网关
  let confirm = false; const frames = [];
  let apiHits = 0;
  const api = http.createServer((req, res) => {
    apiHits += 1;
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url.endsWith('/im-register/qrcode')) return res.end(JSON.stringify({ code: '200', data: { qrcode: 'Q1', accessToken: 'T1', pcUrl: 'welink://test?q=Q1', weUrl: 'h5://test/index.html?qrcode=Q1#/createAssistant' } }));
    if (req.url.includes('/qrcode-detail/')) return res.end(JSON.stringify({ code: '200', data: confirm ? { status: 2, ak: 'AK-test', sk: 'SK-test', name: '助手' } : { status: 0 } }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: p => [...p][0] });
  await new Promise(r => wss.on('listening', r));
  let sock = null, authOk = false;
  wss.on('connection', (ws, req) => {
    sock = ws; authOk = /^auth\./.test(req.headers['sec-websocket-protocol'] || '');
    ws.on('message', raw => { const m = JSON.parse(String(raw)); frames.push(m); if (m.type === 'register') ws.send(JSON.stringify({ type: 'register_ok' })); });
  });
  let hub, c;
  const stop = async () => { if (hub) { result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: exe ? path.dirname(exe) : repo, ...(exe ? { executablePath: exe } : {}),
      dataDir, port: await freePort(), windowMode: 'hidden', label: 'welink-bot', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      ...(robotJourney ? { HUB_ROBOT_PRINT_FIXTURE: '1' } : {}),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink-commands.jsonl'),
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_WELINK_BOT_BASE: `http://127.0.0.1:${api.address().port}`, CLAUDE_HUB_WELINK_BOT_WS: `ws://127.0.0.1:${wss.address().port}/gw`,
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&!e.disabled&&e.getBoundingClientRect().width>0})()`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(r.data, 'base64')); };
    const check = (name, ok, detail = '') => { result.checks.push({ name, ok: !!ok, detail }); assert.ok(ok, name + ' ' + detail); };
    const botText = () => c.eval(`document.querySelector('[data-slot="phone-bot"]')?.innerText||''`);

    await until("!document.querySelector('.boot-splash-layer')", 45000);
    if (expected) {
      await until("!!document.getElementById('hub-version')?.textContent.trim()");
      result.version = await c.eval("document.getElementById('hub-version').textContent.trim().replace(/^v/,'')");
      check('核实界面版本 ' + expected, result.version === expected, result.version);
    }
    await railClick(c, click, 'btn-company-assistant');
    await click('[data-ca="settings"]');
    await click('.ca-tabs [data-ca="settings-tab:phone"]');
    await until(`!!document.querySelector('[data-x="bot-register"]')`);
    // 严格可选（2026-11-27）：全新用户看到的还是原来的专用群设置；私聊助理只是页底一个收起的入口，没有网络请求。
    check('全新用户：私聊助理入口默认收起', await c.eval(`!document.querySelector('.ca-bot-box').open`));
    check('全新用户：专用群设置照常显示', await c.eval(`!!document.querySelector('[data-f="phone-group"]')?.offsetParent`));
    check('全新用户：没点绑定前没碰 WeLink 接口和网关', apiHits === 0 && !frames.length, `api=${apiHits} frames=${frames.length}`);
    await shot('20261127-welink-bot-1-first.png');
    await c.eval(`document.querySelector('.ca-bot-box').open=true`);
    check('展开后看到「绑定到 WeLink」', (await botText()).includes('绑定到 WeLink'));

    if (robotJourney) {
      const invoke = (op, args = {}) => c.eval("require('electron').ipcRenderer.invoke(" + JSON.stringify('avatar:' + op) + ',' + JSON.stringify(args) + ')');
      let before = await invoke('status', { autoCheck: true });
      // 启动时助理可能已经在查登录，复用这一次核对，不要把「正在确认」当成已确认或失败。
      if (!before.owner && before.preflight?.welink?.state === 'checking') {
        await until("require('electron').ipcRenderer.invoke('avatar:status').then(s=>!!s.owner || s.preflight?.welink?.state !== 'checking')", 30000);
        before = await invoke('status');
      }
      check('假账号已在主进程确认', before.available && before.owner === 'user001', before.reason);
      await click('[data-x="bot-bind-only"]');
      await until("!!document.querySelector('.ca-bot-qr')?.src?.startsWith('data:image')");
      check('扫码前说明保留手机对话方式', (await botText()).includes('保留当前手机对话方式'));
      confirm = true;
      await until("!!document.querySelector('[data-x=bot-use]')", 30000);
      const bound = await invoke('status');
      check('只绑定没有开启手机对话和网关', bound.robot.bound && !bound.robot.connected && !frames.length);
      let made;
      if (robotUI) {
        // 从助理切到分身，全程用产品原有的主进程处理函数；不截获、改写或模拟 IPC。
        for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await railClick(c, click, 'btn-avatar');
        const pick = sel => click('#avatar-page ' + sel);
        await pick('[data-s3="init-identity"][data-val="bot"]');
        await pick('[data-s3="bot-init-toggle-group"][data-id="902"]');
        await pick('[data-s3="bot-init-audience"][data-val="all"]');
        await pick('[data-s3-in="botInitRoleBg"]');
        await c.send('Input.insertText', { text: '只答群公告' });
        check('核对机器人之前无法开启', await c.eval("document.querySelector('[data-s3=bot-create-enable]')?.disabled"));
        await pick('[data-s3="bot-init-confirm-bind"]');
        await shot('20261230-robot-ui-create.png');
        await pick('[data-s3="bot-create-enable"]');
        await until("require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.avatars.some(a=>a.identity==='bot'&&a.enabled))");
        const created = await invoke('status');
        const av = created.avatars.find(a => a.identity === 'bot');
        check('界面创建后仅该群授权、草稿待审、身份与职责落盘', av.botAudience === 'all' && av.roleBg === '只答群公告' &&
          av.targets.length === 1 && av.targets[0].id === '902' && !av.autoSend.on && !av.permissions.autoText);
        await pick('[data-s3="subtab"][data-val="ctx"]');
        await until("document.querySelector('#avatar-page [data-s3-in=roleBg]')?.value==='只答群公告'");
        await shot('20261230-robot-ui-context.png');
        await pick('[data-s3="subtab"][data-val="perm"]');
        await pick('[data-s3="perm-sw"][data-key="readDocs"]');
        await until("require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.avatars[0].permissions.readDocs===false)");
        check('群资料读取权限可单独关闭', !(await invoke('status')).avatars[0].permissions.readDocs);
        await shot('20261230-robot-ui-permission.png');
        await pick('[data-s3="subtab"][data-val="overview"]');
        made = { ...created, createdId: av.id };
      } else {
        made = await invoke('create', { identity: 'bot', expectedOwner: before.owner, expectedBindingKey: bound.robot.bindingKey,
          enabled: true, confirmRobotBind: true, name: '群内答疑', notes: '只答群公告', botAudience: 'all',
          targets: [{ id: '902', name: '答疑群', type: 'group', action: 'draft' }] });
      }
      check('创建分身，身份固定为机器人', made.ok && !!made.createdId && made.avatars.some(a => a.id === made.createdId && a.identity === 'bot'), made.error);
      await until("require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.robot.connected)", 30000);
      check('分身独立连接网关一次', authOk && frames.filter(f => f.type === 'register').length === 1);
      const chat = (gid, mid, text) => sock.send(JSON.stringify({ type: 'invoke', action: 'chat', toolSessionId: 'TS-' + gid, welinkSessionId: 'WS-' + gid,
        payload: { text, imGroupId: gid, messageId: mid, sendUserAccount: 'user002', atBot: !!gid && text.startsWith('@助手') } }));
      chat('', 'private', '个人助理不应收到'); chat('903', 'other', '@助手 其他群的内容');
      chat('902', 'ignored', '@同事 入口在哪里？'); chat('902', 'wanted', '@助手 入口在哪里？');
      await until("require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.items.length>0)", 55000);
      const drafts = await invoke('status'), item = drafts.items[0];
      check('只在原群得到一条待审草稿，尚未发送', drafts.items.length === 1 && item?.conv === '902' && item?.draft?.includes('群公告')
        && !frames.some(f => f.event?.type === 'text.done'), item?.why || drafts.lastError);
      let result1;
      if (robotUI) {
        await until("!!document.querySelector('#avatar-page [data-av=send]:not([disabled])')");
      check('草稿预览显示加粗标题，审批保留原文', item.draft.startsWith('**入口**') &&
        await c.eval("document.querySelector('#avatar-page .s3-card-txt strong')?.textContent==='入口'"));
        await shot('20261230-robot-ui-draft.png');
        await click('#avatar-page [data-av="send"]');
        await until("require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.avatars[0].stats.sent===1&&!s.items.length)");
        check('点击一条草稿审批后该条退出待审列表', (await invoke('status')).items.length === 0);
      } else result1 = await invoke('send', { avatarId: made.createdId, itemId: item.id, text: item.draft });
      await _waitMs(300);
      const replies = frames.filter(f => f.event?.type === 'text.done');
      const ext = replies[0]?.event.properties.extParameters?.businessExtParam;
      check('网关只收到一帧原群 Markdown 答复和引用', (robotUI || result1?.submitted) && replies.length === 1 && replies[0].toolSessionId === 'TS-902'
        && replies[0].event.properties.content === item.draft
        && ext?.quoteMessageId === 'wanted' && ext?.messageType === 'MARKDOWN_MSG', result1?.error);
      if (robotUI) {
        await railClick(c, click, 'btn-company-assistant');
        await click('[data-ca="settings"]');
        await click('.ca-tabs [data-ca="settings-tab:phone"]');
      }
      await click('[data-x="bot-use"]');
      await until("!!document.querySelector('[data-x=bot-group]')");
      check('开启机器人助理不重复创建连接，离线切群默认关', frames.filter(f => f.type === 'register').length === 1 &&
        await c.eval("document.querySelector('[data-f=phone-botFallback]')?.checked === false"));
      await shot('20261229-robot-assistant-connected.png');
      await click('[data-x="bot-group"]');
      await until("!!document.querySelector('[data-x=bot-use]')");
      check('切回专用群后机器人分身仍在线', (await invoke('status')).robot.connected && sock.readyState === 1);
      const log = fs.readFileSync(path.join(root, 'welink-commands.jsonl'), 'utf8');
      check('没有调用个人号代发', !/send-(?:msg|message|file|image)|"send"/i.test(log));
      result.passed = true;
      return;
    }

    await click('[data-x="bot-register"]');
    await until(`!!document.querySelector('.ca-bot-qr')?.src?.startsWith('data:image')`);
    check('出二维码和「在电脑 WeLink 里打开」', (await botText()).includes('在电脑 WeLink 里打开'));
    await shot('20261127-welink-bot-2-qr.png');

    confirm = true;
    await until(`(document.querySelector('[data-slot="phone-live"]')?.innerText||'').includes('已接通')`, 30000);
    check('确认后自动接通、网关鉴权走子协议', authOk && frames.some(f => f.type === 'register'));
    const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), 'utf8')).phone;
    check('扫码确认后设置改为私聊助理并开启', settings.enabled === true && settings.transport === 'bot', JSON.stringify(settings));
    const bin = fs.readFileSync(path.join(dataDir, 'company-assistant', 'welink-bot.bin'));
    check('凭据加密保存', !bin.toString('utf8').includes('SK-test'));
    await shot('20261127-welink-bot-3-ready.png');

    sock.send(JSON.stringify({ type: 'invoke', action: 'create_session', welinkSessionId: 'W1', payload: {} }));
    sock.send(JSON.stringify({ type: 'invoke', action: 'chat', payload: { text: '现在有哪些会话在跑？', toolSessionId: 'TS1', sendUserAccount: 'u001' } }));
    await until(`(document.querySelector('[data-slot="phone-live"]')?.innerText||'').includes('现在有哪些会话在跑')`);
    check('回了 session_created', frames.some(f => f.type === 'session_created'));
    check('私聊进了助理（最近往来里能看到）', true);
    const scroll = await c.eval(`(()=>{const e=document.querySelector('.ca-tab-body')||document.scrollingElement;let n=e;while(n&&n!==document.body){if(n.scrollHeight>n.clientHeight+4&&getComputedStyle(n).overflowY!=='visible')return{h:n.scrollHeight,c:n.clientHeight,cls:n.className};n=n.parentElement}return null})()`);
    result.scroll = scroll;
    await shot('20261127-welink-bot-4-chat.png');
    result.passed = true;
  } catch (e) { result.error = e.stack || String(e); try { result.page = await c.eval(`document.querySelector('[data-slot="phone-bot"]')?.innerText`); result.toast = await c.eval(`[...document.querySelectorAll('.toast,.hub-toast,[role=status]')].map(x=>x.innerText).join(' | ')`); const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261127-welink-bot-fail.png'), Buffer.from(r.data, 'base64')); } catch { /* */ } }
  finally {
    await stop(); api.close(); wss.close();
    fs.writeFileSync(path.join(out, '20261127-welink-bot-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks.map(x => (x.ok ? 'ok ' : 'FAIL ') + x.name), error: result.error?.split('\n')[0], scroll: result.scroll, out }));
    process.exit(result.passed ? 0 : 1);
  }
})();
