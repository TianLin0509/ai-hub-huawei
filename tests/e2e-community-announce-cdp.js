'use strict';
// 大厅公告真界面验收（2026-11-28；隔离数据目录、隐藏窗口，主进程是真的）：
//   2) 启动后先弹紧急弹窗，Esc 关不掉，点「我已知晓」后再出普通卡片；正文里的 HTML 只当文字显示；
//   3) 两条都确认后本地公告记录记下已读；同一数据目录重启，不再弹；
//   4) 管理员面板（IPC 用替身）能打开、排版不溢出。
// 用法：node tests/e2e-community-announce-cdp.js --out <新目录> [--pass-file <文件>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const A = require('../core/community/announce');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };

function passphrase() {
  if (process.env.HUBH_ANNOUNCE_PASS) { const p = process.env.HUBH_ANNOUNCE_PASS; delete process.env.HUBH_ANNOUNCE_PASS; return p; }
  const f = arg('--pass-file');
  return f ? (fs.readFileSync(f, 'utf8').split(/\r?\n/)[1] || '').trim() : '';
}

async function withHub(data, label, fn) {
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label, extraEnv: {
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      ...(process.env.HUB_TEST_NODE_PATH ? { NODE_PATH: process.env.HUB_TEST_NODE_PATH } : {}),
    } });
    c = await connectFirstPage(hub);
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, what, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 页面还没好 */ } await sleep(200); } throw Error('等不到：' + what); };
    return await fn({ c, wait });
  } finally {
    try { c?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}

async function run() {
  const pass = passphrase();
  if (!pass) { console.log('SKIP：没有管理员口令（HUBH_ANNOUNCE_PASS 或 --pass-file）'); return; }
  const key = A.deriveAdminKey(pass);
  if (key.publicKeyB64 !== A.ADMIN_PUBLIC_KEY_B64) throw Error('口令与内置公钥不符');
  const out = path.resolve(arg('--out') || path.join(REPO, 'artifacts', 'announce-' + Date.now()));
  fs.mkdirSync(out, { recursive: true });
  const evidence = { checks: {}, failures: [] };
  const expect = (ok, msg) => { if (!ok) evidence.failures.push(msg); };
  const data = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-announce-e2e-')), 'data');
  const t = Date.now();
  const urgent = { id: A.newId(), level: 'urgent', title: '内源规格今天上午已修改', body: '提交说明必须带需求单号，否则会被拒。\n已经失败的，补上单号后重新推送即可。', at: t - 60000, exp: t + 7 * A.DAY_MS };
  const normal = { id: A.newId(), level: 'normal', title: '新年快乐！', body: '祝大家新年顺利。<img src=x onerror="document.title=\'pwned\'"><b>粗体</b>', at: t - 120000, exp: t + 3 * A.DAY_MS };
  fs.mkdirSync(path.join(data, 'community'), { recursive: true });
  fs.writeFileSync(path.join(data, 'community', 'announce-inbox.json'), JSON.stringify({ signed: A.signBulletin({ seq: t, items: [urgent, normal] }, key.privateKey), acked: [] }));
  const shot = async (c, file) => { await sleep(500); fs.writeFileSync(path.join(out, file + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };

  await withHub(data, 'announce-1', async ({ c, wait }) => {
    await wait(`!!document.querySelector('dialog.lan-dialog[open]')`, '紧急弹窗', 40000);
    evidence.checks.urgentFirst = await c.eval(`document.querySelector('dialog.lan-dialog .lan-title').textContent`);
    expect(evidence.checks.urgentFirst === urgent.title, '先弹的不是紧急公告');
    expect(!(await c.eval(`!!document.querySelector('.lan-card')`)), '紧急弹窗时普通卡片同时出现了');
    await shot(c, '01-urgent');
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(400);
    evidence.checks.escKeepsOpen = await c.eval(`!!document.querySelector('dialog.lan-dialog[open]')`);
    expect(evidence.checks.escKeepsOpen, 'Esc 把紧急弹窗关掉了');
    await c.eval(`document.querySelector('dialog.lan-dialog .lan-btn.danger').click()`);
    await wait(`!!document.querySelector('.lan-card')`, '普通卡片');
    evidence.checks.normal = await c.eval(`(()=>{const k=document.querySelector('.lan-card');const r=k.getBoundingClientRect();return {title:k.querySelector('.lan-title').textContent,body:k.querySelector('.lan-body').textContent,imgs:k.querySelectorAll('img,b').length,docTitle:document.title,right:Math.round(innerWidth-r.right),bottom:Math.round(innerHeight-r.bottom),w:Math.round(r.width)}})()`);
    expect(evidence.checks.normal.imgs === 0 && evidence.checks.normal.body.includes('<img'), '正文里的 HTML 被当成了标记');
    expect(evidence.checks.normal.docTitle !== 'pwned', '注入的脚本执行了');
    await shot(c, '02-normal');
    await c.eval(`document.querySelector('.lan-card .lan-btn').click()`);
    await sleep(800);
    expect(!(await c.eval(`!!document.querySelector('.lan-card, dialog.lan-dialog')`)), '确认后还有公告没关');
    // 管理员面板：IPC 换替身（本实例不是收件机），只验界面。
    await c.eval(`(()=>{const { ipcRenderer } = require('electron'); const orig = ipcRenderer.invoke.bind(ipcRenderer);
      const items = [{ id: 'aaaaaa000001', level: 'urgent', title: ${JSON.stringify(urgent.title)}, acks: 37, exp: ${t + 7 * A.DAY_MS} }, { id: 'aaaaaa000002', level: 'normal', title: '新年快乐！', acks: 52, exp: ${t + 3 * A.DAY_MS} }];
      ipcRenderer.invoke = (ch, ...a) => ch === 'community:announce-host-list' ? Promise.resolve({ ok: true, items, unlocked: false }) : orig(ch, ...a);
      window.hubLobbyAnnounce.open(); return true; })()`);
    await wait(`!!document.querySelector('dialog.lan-dialog .lan-admin .lan-item')`, '管理员面板');
    evidence.checks.admin = await c.eval(`(()=>{const d=document.querySelector('dialog.lan-dialog');return {items:d.querySelectorAll('.lan-item').length,overflow:[...d.querySelectorAll('.lan-row,.lan-foot,.lan-item')].some(e=>e.scrollWidth>e.clientWidth+1),h:Math.round(d.getBoundingClientRect().height),pass:d.querySelector('input[type=password]').offsetParent!==null}})()`);
    expect(evidence.checks.admin.items === 2 && !evidence.checks.admin.overflow && evidence.checks.admin.pass, '管理员面板排版不对：' + JSON.stringify(evidence.checks.admin));
    await shot(c, '03-admin');
    // Esc 关管理员面板：节点从页面移除，且已读的公告不会因面板关闭而再弹。
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(1000);
    evidence.checks.adminClosed = await c.eval(`document.querySelectorAll('dialog.lan-dialog, .lan-card').length`);
    expect(evidence.checks.adminClosed === 0, 'Esc 关面板后还留着节点或又弹了公告');
  });
  const inbox = JSON.parse(fs.readFileSync(path.join(data, 'community', 'announce-inbox.json'), 'utf8'));
  evidence.checks.acked = inbox.acked;
  expect(inbox.acked.includes(urgent.id) && inbox.acked.includes(normal.id), '本地公告记录没记下已读');

  await withHub(data, 'announce-2', async ({ c, wait }) => {
    await wait(`!!document.getElementById('btn-community')`, '主界面');
    await sleep(11000);
    evidence.checks.noRepeat = !(await c.eval(`!!document.querySelector('.lan-card, dialog.lan-dialog[open]')`));
    expect(evidence.checks.noRepeat, '重启后已读公告又弹了');
  });

  fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
  if (evidence.failures.length) { console.error('FAIL'); process.exitCode = 1; } else console.log('PASS');
}

run().catch(e => { console.error(e); process.exitCode = 1; });
