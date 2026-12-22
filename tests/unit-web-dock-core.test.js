'use strict';
// AI 网页真浏览器停靠：main/web-dock.js 与窗口助手之间的时序（2026-11-28 合入前审查提出的几种竞态）。
// 用假的窗口助手和假的浏览器进程（只是对象），不编译、不启动任何程序、不开窗口。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createWebDock, readLatestProfileUrl } = require('../main/web-dock');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dock-core-'));
  // 助手按源码哈希取名：先放一个同名空文件，就不会去编译
  const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'tools', 'web-dock', 'WebDockHelper.cs'))).digest('hex').slice(0, 12);
  fs.mkdirSync(path.join(dir, 'web-dock', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'web-dock', 'bin', `WebDockHelper-${hash}.exe`), '');
  const chrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(chrome, '');
  const h = { helpers: [], browsers: [], sent: [], waits: [], handlers: {} };
  h.handlers.windows = () => ({ ok: true, windows: [] });
  h.handlers.waitWindow = () => h.waits.shift() || { ok: false, error: '浏览器窗口 15 秒内没有出现' };
  h.handlers.adopt = m => ({ ok: true, frame: [8, 40, 8, 8], pid: m.pid, title: '', foreground: false });
  const spawnImpl = (exe, args) => {
    if (/WebDockHelper/.test(exe)) {
      const c = new EventEmitter();
      const index = h.helpers.length;
      c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
      c.exitCode = null;
      c.kill = () => { c.exitCode = 1; c.emit('exit', 1); };
      let buf = '';
      c.stdin.setEncoding('utf8');
      c.stdin.on('data', d => {
        buf += d;
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
          h.sent.push({ ...m, helper: index });
          const fn = h.handlers[m.cmd];
          const reply = fn ? fn(m, c) : { ok: true };
          if (typeof reply === 'string') c.stdout.write(reply.replace('$RID', m.rid));
          else if (reply) c.stdout.write(JSON.stringify({ rid: m.rid, ...reply }) + '\n');
        }
      });
      // Hub 关掉助手的输入（退出）= 助手退出
      c.stdin.on('end', () => { if (c.exitCode === null) c.kill(); });
      h.helpers.push(c);
      return c;
    }
    const b = new EventEmitter();
    b.pid = 5000 + h.browsers.length; b.args = args; b.killed = false;
    b.unref = () => {};
    b.kill = () => { b.killed = true; b.emit('exit', 1); };
    h.browsers.push(b);
    if (h.onBrowserSpawn) h.onBrowserSpawn(b);
    return b;
  };
  const win = { isDestroyed: () => false, on() {}, once() {}, getContentBounds: () => ({ x: 0, y: 0, width: 1400, height: 900 }),
    getNativeWindowHandle: () => { const x = Buffer.alloc(8); x.writeBigUInt64LE(777n); return x; } };
  const events = [];
  const dock = createWebDock({ dataDir: dir, getWindow: () => win, logger: { log() {}, warn() {} },
    env: { HUB_WEB_DOCK_BROWSER: chrome, HUB_WEB_DOCK_PROFILE_ROOT: path.join(dir, 'profiles') },
    onClosed: (id, o) => events.push(['closed', id, o.reason]), onTitle: () => {}, spawnImpl });
  const sentOf = cmd => h.sent.filter(m => m.cmd === cmd);
  const helper = () => h.helpers[h.helpers.length - 1];
  // 等假助手退干净再删目录：它退出时还会写一行排障日志，先删的话日志会把目录重新建出来、留在临时目录里。
  const done = async () => {
    dock.dispose();
    for (let i = 0; i < 25 && h.helpers.some(c => c.exitCode === null); i++) await sleep(20);
    for (const c of h.helpers) if (c.exitCode === null) c.kill();   // 还没退的假助手直接结束，它的退出日志写在删目录之前
    await sleep(50);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { h, dock, events, sentOf, helper, done };
}
const found = (hwnd, pid) => ({ ok: true, hwnd, pid, title: '', ms: 300 });

test('a late close event of the replaced window does not drop the new one', async () => {
  const t = harness();
  try {
    t.h.waits.push(found('101', 5000));
    await t.dock.open('s1', { url: 'https://chatgpt.com/' });
    t.h.waits.push(found('102', 5000));
    await t.dock.open('s1', { url: 'https://chatgpt.com/' });   // 回到首页：新窗口停靠好再关旧的
    assert.deepEqual(t.sentOf('close').map(m => [m.hwnd, m.pid]), [['101', 5000]]);
    // 旧窗口的关闭事件迟到（巡查等了 1.5 秒浏览器进程才报）：不能把新窗口的登记删掉
    t.helper().stdout.write(JSON.stringify({ event: 'closed', key: 's1', hwnd: '101', pidAlive: true }) + '\n');
    await sleep(20);
    assert.equal(t.dock.has('s1'), true);
    assert.deepEqual(t.events, []);
    t.helper().stdout.write(JSON.stringify({ event: 'closed', key: 's1', hwnd: '102', pidAlive: true }) + '\n');
    await sleep(20);
    assert.equal(t.dock.has('s1'), false);
    assert.deepEqual(t.events, [['closed', 's1', 'window']]);
  } finally { await t.done(); }
});

test('a close event that arrives together with the dock reply is not lost', async () => {
  const t = harness();
  try {
    t.h.waits.push(found('201', 5000));
    // 同一批输出里：先是「停靠成功」的回复，紧跟着这个窗口的关闭事件（浏览器刚开就崩了）
    t.h.handlers.adopt = m => JSON.stringify({ rid: '$RID', ok: true, frame: [8, 40, 8, 8], pid: 5000, title: '' }).replace('"$RID"', '$RID') + '\n'
      + JSON.stringify({ event: 'closed', key: 's2', hwnd: '201', pidAlive: false, exitCode: 9, crashed: true }) + '\n';
    await t.dock.open('s2', { url: 'https://gemini.google.com/app' });
    await sleep(20);
    assert.equal(t.dock.has('s2'), false);
    assert.deepEqual(t.events, [['closed', 's2', 'browser']]);
  } finally { await t.done(); }
});

test('a slow browser is waited for instead of launching a second one', async () => {
  const t = harness();
  try {
    // 第一次等 15 秒没出窗口、启动的浏览器还在：接着等，不再开第二个
    t.h.waits.push({ ok: false, error: '浏览器窗口 15 秒内没有出现' }, found('301', 5000));
    await t.dock.open('s3', { url: 'https://chatgpt.com/' });
    assert.equal(t.h.browsers.length, 1);
    assert.equal(t.sentOf('waitWindow').length, 2);
    assert.deepEqual(t.sentOf('waitWindow')[1].pids, [5000]);
    assert.equal(t.sentOf('waitWindow')[0].hidden, false, '前台打开只认看得见的窗口');
    assert.match(t.sentOf('waitWindow')[0].exe, /chrome.exe$/);   // 助手还要核对进程确实是这个浏览器程序
    assert.equal(t.dock.has('s3'), true);
    // 再等也没出：结束自己刚启动的那个浏览器进程，不留一个过会儿冒出来的窗口
    t.h.waits.push({ ok: false, error: '浏览器窗口 15 秒内没有出现' }, { ok: false, error: '浏览器窗口 20 秒内没有出现' });
    await assert.rejects(t.dock.open('s4', { url: 'https://chatgpt.com/' }), /没有出现/);
    assert.equal(t.h.browsers.length, 2);
    assert.equal(t.h.browsers[1].killed, true);
  } finally { await t.done(); }
});

test('a failed dock closes its window, and a crashed helper is restarted to clean up', async () => {
  const t = harness();
  try {
    t.h.waits.push(found('501', 5000));
    t.h.handlers.adopt = () => ({ ok: false, error: 'Hub 窗口已经不在了' });
    await assert.rejects(t.dock.open('s5', { url: 'https://chatgpt.com/' }), /Hub 窗口已经不在了/);
    await sleep(20);
    assert.deepEqual(t.sentOf('close').map(m => [m.hwnd, m.pid]), [['501', 5000]]);

    t.h.handlers.adopt = m => ({ ok: true, frame: [8, 40, 8, 8], pid: m.pid, title: '' });
    t.h.waits.push(found('601', 5001));
    await t.dock.open('s6', { url: 'https://chatgpt.com/' });
    const first = t.h.helpers.length;
    t.helper().kill();   // 助手崩了：停靠中的窗口没人摆，还盖在 Hub 上
    assert.deepEqual(t.events, [['closed', 's6', 'helper']]);
    await sleep(600);
    assert.equal(t.h.helpers.length, first + 1, '应马上重启助手');
    const closes = t.h.sent.filter(m => m.cmd === 'close' && m.helper === first);
    // 停靠中的窗口，加上之前停靠失败、发过关窗的窗口（助手核对进程号和窗口类后才关，早没了就跳过）
    assert.deepEqual(closes.map(m => [m.hwnd, m.pid]), [['601', 5001], ['501', 5000]], '重启后按进程号核对着关掉旧窗口');
  } finally { await t.done(); }
});

test('a launcher that handed off to a running browser is waited for, a dead hand-off is retried', async () => {
  const t = harness();
  try {
    // 启动的进程马上正常退出（退出码 0 = 转交给这份资料正在运行的浏览器），浏览器还活着：接着等它开窗口，不再开第二个
    // 假助手同步回话，整个打开流程在一轮里跑完；让启动进程一挂上「退出」监听就报退出码 0，等效于「等窗口期间它已经退了」
    t.h.onBrowserSpawn = b => { const once = b.once.bind(b); b.once = (ev, fn) => { once(ev, fn); if (ev === 'exit') fn(0); return b; }; };
    t.h.handlers.profilePids = () => ({ ok: true, pids: [4000] });
    t.h.waits.push({ ok: false, error: '浏览器窗口 15 秒内没有出现' }, found('701', 4000));
    await t.dock.open('s8', { url: 'https://chatgpt.com/' });
    assert.equal(t.h.browsers.length, 1);
    assert.equal(t.dock.has('s8'), true);
    // 转交了、但这份资料已经没有活着的浏览器（转给了一个正在退出的）：等锁放开后再开一次
    t.h.handlers.profilePids = () => ({ ok: true, pids: [] });
    t.h.waits.push({ ok: false, error: '浏览器窗口 15 秒内没有出现' }, found('702', 5001));
    await t.dock.open('s9', { url: 'https://gemini.google.com/app' });
    assert.equal(t.h.browsers.length, 3);
    assert.equal(t.dock.has('s9'), true);
  } finally { await t.done(); }
});

test('a launcher that fails (profile in use) is retried at once instead of waiting out the timeout', async () => {
  const t = harness();
  try {
    // 第一个启动进程退出码 21（资料被占用）：助手那边还在等窗口（不回话），Hub 不再干等，等锁放开后再开一次
    let n = 0;
    t.h.onBrowserSpawn = b => { if (n++ > 0) return; const once = b.once.bind(b); b.once = (ev, fn) => { once(ev, fn); if (ev === 'exit') setImmediate(() => fn(21)); return b; }; };
    let waits = 0;
    t.h.handlers.waitWindow = () => (waits++ === 0 ? null : found('1001', 5001));
    const t0 = Date.now();
    await t.dock.open('s13', { url: 'https://chatgpt.com/' });
    assert.ok(Date.now() - t0 < 3000, '不等满 15 秒');
    assert.equal(t.h.browsers.length, 2);
    assert.equal(t.dock.has('s13'), true);
  } finally { await t.done(); }
});

test('closing the Hub mid-open ends the browser it just started; an early event of another session is ignored', async () => {
  const t = harness();
  try {
    t.h.handlers.waitWindow = () => null;   // 浏览器还在启动，助手一直等
    const p = t.dock.open('s10', { url: 'https://chatgpt.com/' }).catch(e => e);
    await sleep(30);
    assert.equal(t.h.browsers.length, 1);
    t.dock.dispose();
    assert.equal(t.h.browsers[0].killed, true, 'Hub 关闭时结束自己刚启动、还没开出窗口的浏览器');
    assert.match(String((await p).message), /Hub 正在关闭|停靠助手/);
  } finally { await t.done(); }
  const u = harness();
  try {
    // 别的会话的窗口关闭事件早到：句柄相同也不算这个会话的
    u.h.waits.push(found('801', 5000));
    u.h.handlers.adopt = m => JSON.stringify({ rid: '$RID', ok: true, frame: [8, 40, 8, 8], pid: 5000, title: '' }).replace('"$RID"', '$RID') + '\n'
      + JSON.stringify({ event: 'closed', key: 'other', hwnd: '801', pidAlive: true }) + '\n';
    await u.dock.open('s11', { url: 'https://chatgpt.com/' });
    await sleep(20);
    assert.equal(u.dock.has('s11'), true);
    assert.deepEqual(u.events, []);
  } finally { await u.done(); }
});

test('a window the Hub was closing is closed again after a helper crash', async () => {
  const t = harness();
  try {
    t.h.waits.push(found('901', 5000));
    await t.dock.open('s12', { url: 'https://chatgpt.com/' });
    t.dock.close('s12');   // 比如休眠；网页弹了「离开此网站？」拦下关窗
    await sleep(20);
    const first = t.h.helpers.length;
    t.helper().kill();
    await sleep(600);
    const again = t.h.sent.filter(m => m.cmd === 'close' && m.helper === first);
    assert.deepEqual(again.map(m => [m.hwnd, m.pid]), [['901', 5000]]);
  } finally { await t.done(); }
});

test('nothing is launched once the Hub is closing', async () => {
  const t = harness();
  t.dock.dispose();
  await assert.rejects(t.dock.open('s7', { url: 'https://chatgpt.com/' }), /Hub 正在关闭/);
  assert.equal(t.h.browsers.length, 0);
  await t.done();
});

test('security: normal docked browsing never passes --remote-debugging-port, and profile SNSS log preserves latest conversation URL', async () => {
  const t = harness();
  try {
    t.h.waits.push(found('1101', 5000));
    await t.dock.open('s-sec', { url: 'https://chatgpt.com/' });
    assert.equal(t.h.browsers.length, 1);
    const launchArgs = t.h.browsers[0].args || [];
    assert.equal(launchArgs.some(a => /--remote-debugging-port/.test(String(a))), false, '平时停靠绝不能开调试端口');
    assert.deepEqual(t.dock.activeDebugPorts(), []);

    // 验证 Chromium Sessions/Session_* pickle 记录解析：无需调试端口也能读出关闭前的最新对话 URL
    const profileDir = path.join(t.dock.profileRoot(), 'chrome-main');
    const sessDir = path.join(profileDir, 'Default', 'Sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    // 构造真实 SNSS cmdId=6 (UpdateTabNavigation) 记录：virtual_url 在前，末尾带重定向前的 original_request_url (/auth-callback)
    const mkSnssNavRecord = (tabId, navIndex, virtualUrl, originalReqUrl) => {
      const vBuf = Buffer.from(virtualUrl, 'utf8');
      const vPad = (4 - (vBuf.length % 4)) % 4;
      const oBuf = Buffer.from(originalReqUrl, 'utf8');
      const oPad = (4 - (oBuf.length % 4)) % 4;
      const body = Buffer.alloc(12 + vBuf.length + vPad + 4 + oBuf.length + oPad);
      let off = 0;
      body.writeInt32LE(tabId, off); off += 4;
      body.writeInt32LE(navIndex, off); off += 4;
      body.writeUInt32LE(vBuf.length, off); off += 4;
      vBuf.copy(body, off); off += vBuf.length + vPad;
      body.writeUInt32LE(oBuf.length, off); off += 4;
      oBuf.copy(body, off);
      const pickleHdr = Buffer.alloc(4);
      pickleHdr.writeUInt32LE(body.length, 0);
      const payload = Buffer.concat([Buffer.from([6]), pickleHdr, body]);
      const recLen = Buffer.alloc(2);
      recLen.writeUInt16LE(payload.length, 0);
      return Buffer.concat([recLen, payload]);
    };
    const mkSnssSelectRecord = (tabId, selIndex) => {
      const body = Buffer.alloc(8);
      body.writeInt32LE(tabId, 0);
      body.writeInt32LE(selIndex, 4);
      const pickleHdr = Buffer.alloc(4);
      pickleHdr.writeUInt32LE(body.length, 0);
      const payload = Buffer.concat([Buffer.from([7]), pickleHdr, body]);
      const recLen = Buffer.alloc(2);
      recLen.writeUInt16LE(payload.length, 0);
      return Buffer.concat([recLen, payload]);
    };
    const header = Buffer.from('SNSS\x01\x00\x00\x00', 'binary');
    const rec0 = mkSnssNavRecord(1, 0, 'https://chatgpt.com/', 'https://chatgpt.com/');
    const sel0 = mkSnssSelectRecord(1, 0);
    const rec1 = mkSnssNavRecord(1, 1, 'https://chatgpt.com/c/99887766-abcd-1234', 'https://chatgpt.com/auth-callback');
    fs.writeFileSync(path.join(sessDir, 'Session_1339990001'), Buffer.concat([header, rec0, sel0, rec1]));
    assert.equal(readLatestProfileUrl(profileDir, 'https://chatgpt.com'), 'https://chatgpt.com/c/99887766-abcd-1234');
  } finally {
    await t.done();
  }
});

test('temporary CDP lease closes debug port and removes HubDockPort after early prepare failure release', async () => {
  const http = require('http');
  const WebSocket = require('ws');
  const t = harness();
  const cdpServers = [];
  const startMockCdp = port => new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock` }));
        return;
      }
      res.writeHead(404); res.end();
    });
    const wss = new WebSocket.Server({ server: srv });
    wss.on('connection', ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw));
        let result = {};
        if (msg.method === 'Target.getTargets') result = { targetInfos: [{ targetId: 't1', type: 'page', url: 'https://chatgpt.com/', title: 'ChatGPT' }] };
        else if (msg.method === 'Target.attachToTarget') result = { sessionId: 'sess-1' };
        else if (msg.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'f1', url: 'https://chatgpt.com/' } } };
        else if (msg.method === 'Page.createIsolatedWorld') result = { executionContextId: 7 };
        ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
      });
    });
    srv.listen(port, '127.0.0.1', () => {
      cdpServers.push({ srv, wss });
      resolve();
    });
  });

  try {
    // 1) 平时停靠：不开调试端口
    t.h.waits.push(found('1201', 5000));
    await t.dock.open('s-lease', { url: 'https://chatgpt.com/' });
    assert.deepEqual(t.dock.activeDebugPorts(), []);

    // 2) 圆桌临时租用 cdpPageFor：按需重启开启 127.0.0.1 调试端口
    t.h.onBrowserSpawn = b => {
      const portArg = (b.args || []).find(a => String(a).startsWith('--remote-debugging-port='));
      if (portArg) {
        const p = Number(String(portArg).split('=')[1]);
        void startMockCdp(p);
      }
    };
    t.h.waits.push(found('1202', 5001));
    const wc = await t.dock.cdpPageFor('s-lease', { siteUrl: 'https://chatgpt.com/' });
    assert.equal(t.dock.activeDebugPorts().length, 1, '圆桌租用期间临时端口处于开启状态');
    const profileDir = path.join(t.dock.profileRoot(), 'chrome-main');
    assert.equal(fs.existsSync(path.join(profileDir, 'HubDockPort')), true);

    // 3) 模拟准备阶段出错归还租约（wc.release）：300ms 防抖后自动关闭调试端口进程并删掉端口文件
    wc.release();
    await sleep(500);
    assert.deepEqual(t.dock.activeDebugPorts(), [], '归还租约后活跃调试端口必须归零');
    assert.equal(fs.existsSync(path.join(profileDir, 'HubDockPort')), false, '归还租约后 HubDockPort 文件必须已清理');
  } finally {
    for (const { srv, wss } of cdpServers) {
      try { for (const client of wss.clients) client.terminate(); wss.close(); srv.closeAllConnections?.(); srv.close(); } catch {}
    }
    await t.done();
  }
});
