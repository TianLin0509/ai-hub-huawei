'use strict';
// 大厅公告两实例全链路（2026-12-17，排 357 真机验收）：真实隔离 Hub ×2，一台当收件机（只监听回环地址），一台当同事电脑。
//   2) 同事点 × 关掉 → 记已读；重启不再弹；下一次心跳把已读编号带回，收件机面板显示「已读 1 台」；
//   3) 紧急公告弹窗 Esc 关不掉、点「我已知晓」才关；收件机撤回后同事屏上的卡片自动消失；
//   4) 同事改连一台假收件机：伪造签名、篡改正文、重放旧清单都被拒，界面不弹、本地记录不变；
//   5) 纯离线（关掉社区统计）：不再发任何请求，公告接口照常返回、无报错。
// 只连回环地址上的隔离收件机，不碰生产收件机；隔离 home 下没有内源登录态，黑板发布器不会写出去。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const A = require('../core/community/announce');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const invoke = (channel, req = {}) => `require('electron').ipcRenderer.invoke(${JSON.stringify(channel)}, ${JSON.stringify(req)})`;
const RECEIVER_IP = '127.0.0.2', FAKE_IP = '127.0.0.4';
const TEST_TAG = '【联调测试】';

function passphrase() {
  if (process.env.HUBH_ANNOUNCE_PASS) { const p = process.env.HUBH_ANNOUNCE_PASS; delete process.env.HUBH_ANNOUNCE_PASS; return p; }
  const f = arg('--pass-file');
  return f && fs.existsSync(f) ? (fs.readFileSync(f, 'utf8').split(/\r?\n/)[1] || '').trim() : '';
}

function post(ip, port, p, obj, localAddress) {
  const body = JSON.stringify(obj);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: ip, port, path: p, method: 'POST', localAddress, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let text = ''; res.on('data', c => { text += c; }); res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(text) }); } catch { resolve({ status: res.statusCode, json: null }); } });
    });
    req.on('error', reject); req.end(body);
  });
}
const seedPulse = (port, n) => post(RECEIVER_IP, port, '/community/v1/pulse', { v: 1, iid: n.toString(16).padStart(32, '0'), ed: 'member', ver: '5.6.99', nick: '同事' + n, pet: 'cat', lv: 3 + n, ach: n, wxp: 50 * n, wtok: 100000 * n, streak: n, act: 1, days7: 2 }, '127.0.0.3');

async function main() {
  const pass = passphrase();
  if (!pass) { console.log('SKIP：没有管理员口令（HUBH_ANNOUNCE_PASS 或 --pass-file）'); return; }
  if (A.deriveAdminKey(pass).publicKeyB64 !== A.ADMIN_PUBLIC_KEY_B64) throw Error('口令与内置公钥不符');
  const out = path.resolve(arg('--out') || process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'announce-flow-' + Date.now()));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'announce-flow-'));
  const port = await freePort();
  const domain = new URL(require('../core/app-update/openx-config').fileSite).hostname.split('.').slice(-2).join('.');
  const hostDir = path.join(root, 'host-data'), peerDir = path.join(root, 'peer-data');
  fs.mkdirSync(hostDir); fs.mkdirSync(peerDir);
  fs.writeFileSync(path.join(hostDir, 'hub-feedback-receiver.json'), JSON.stringify({ urls: [`http://${os.hostname().split('.')[0]}.${domain}:${port}`], at: Date.now() }));
  const pointPeer = (ip, p) => fs.writeFileSync(path.join(peerDir, 'hub-feedback-receiver.json'), JSON.stringify({ urls: [`http://${ip}:${p}`], at: Date.now() }));
  pointPeer(RECEIVER_IP, port);
  const report = { checks: [], timings: {}, rendererErrors: [], ok: false };
  const check = (ok, msg) => { if (!ok) throw Error('不通过：' + msg); report.checks.push(msg); console.log('✔ ' + msg); };
  const live = new Set();

  async function start(dir, label, extra = {}) {
    const home = path.join(root, label + '-home'); fs.mkdirSync(home, { recursive: true });
    const system = path.join(process.env.SystemRoot, 'System32');
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    const extraEnv = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_FEEDBACK_RECEIVER_HOST: RECEIVER_IP,
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
      [pathKey]: [system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'), ...extra };
    for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
    const hub = await launchIsolatedHub({ dataDir: dir, port: await freePort(), windowMode: 'hidden', label, extraEnv });
    const c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(label + ': ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)); } catch { /* 不是异常 */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const pair = { hub, c, label }; live.add(pair);
    pair.quit = async () => { live.delete(pair); try { c.close(); } catch { /* 已断 */ } await gracefulQuit(hub).catch(() => {}); };
    pair.until = async (expr, what, timeout = 60000, step = 500) => {
      for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 页面还没好 */ } await sleep(step); }
      throw Error('等不到：' + what);
    };
    pair.click = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
    pair.shot = async file => { await sleep(500); fs.writeFileSync(path.join(out, file + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
    return pair;
  }
  // 收件机每个来源地址每小时只收 6 次心跳；同机两实例共用 127.0.0.1，后面几步改走「打开社区页」的榜单请求（同样带公告，每小时 30 次）。
  const pullThen = expr => `${invoke('community:get-board', { force: true })}.catch(() => null).then(() => new Promise(r => setTimeout(r, 1200))).then(() => ${expr})`;
  const fill = (sel, value) => `(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`;

  let fake = null;
  try {
    // ── 收件机 ──
    const host = await start(hostDir, 'ann-host');
    await host.until(`${invoke('feedback-receiver:status')}.then(s => s.listening)`, '收件机开始监听');
    for (let n = 1; n <= 4; n++) await seedPulse(port, n);
    // 管理员走真界面：社区 › 排行榜 › 收件机状态行「大厅公告」
    // 社区按钮由社区页脚本启动后才挂上，没打开就再点一次，直到收件机状态行出来
    await host.until(`(()=>{const pg=document.getElementById('community-page');if(!pg||pg.hidden){document.getElementById('btn-community')?.click();return false}
      if(document.querySelector('#community-page [data-cmy="announce-admin"]'))return true;document.querySelector('#community-page [data-cmy-sub="board"]')?.click();return false})()`, '收件机状态行的「大厅公告」按钮', 90000, 1000);
    check(true, '收件机本机：社区 › 排行榜底部收件机状态行有「大厅公告」按钮');
    async function openAdmin() {
      const clicked = await host.click('#community-page [data-cmy="announce-admin"]');
      try { await host.until(`!!document.querySelector('dialog.lan-dialog[open] .lan-admin')`, '管理员面板'); }
      catch (e) {
        report.adminDiag = await host.c.eval(`(()=>{const pg=document.getElementById('community-page');return JSON.stringify({clicked:${JSON.stringify(clicked)},pageHidden:pg&&pg.hidden,btn:!!document.querySelector('#community-page [data-cmy="announce-admin"]'),api:typeof window.hubLobbyAnnounce,dialogs:[...document.querySelectorAll('dialog')].map(d=>({cls:d.className,open:d.open,admin:!!d.querySelector('.lan-admin')})),line:(document.querySelector('#community-page [data-slot="line"]')||{}).textContent})})()`)
        + ' | direct=' + await host.c.eval(`(async()=>{try{await window.hubLobbyAnnounce.open()}catch(e){return 'throw '+e.message}return String(!!document.querySelector('dialog.lan-dialog[open] .lan-admin'))})()`).catch(x => x.message).catch(x => 'diag failed: ' + x.message);
        console.error('[diag] ' + report.adminDiag);
        throw e;
      }
    }
    async function publish(level, title, body, withPass) {
      await openAdmin();
      if (level === 'urgent') await host.click('dialog.lan-dialog[open] input[name="lan-level"][value="urgent"]');
      await host.c.eval(fill('dialog.lan-dialog[open] .lan-admin input.lan-input:not([type=password])', title));
      await host.c.eval(fill('dialog.lan-dialog[open] .lan-admin textarea.lan-text', body));
      const passShown = await host.c.eval(`(()=>{const p=document.querySelector('dialog.lan-dialog[open] input[type=password]');return !!p && p.closest('.lan-row').style.display!=='none'})()`);
      if (withPass) await host.c.eval(fill('dialog.lan-dialog[open] input[type=password]', pass));
      await host.click('dialog.lan-dialog[open] .lan-btn.primary');
      const msg = await host.until(`(()=>{const m=document.querySelector('dialog.lan-dialog[open] .lan-msg');return m && m.textContent && m.textContent!=='正在签名发布…' ? m.textContent : ''})()`, '发布结果');
      return { msg, passShown };
    }
    const closeAdmin = async () => { await host.click('dialog.lan-dialog[open] .lan-foot .lan-btn:not(.primary)'); await host.until(`!document.querySelector('dialog.lan-dialog[open] .lan-admin')`, '面板关闭'); };
    const hostList = () => host.c.eval(invoke('community:announce-host-list'));

    const bad = await publish('normal', TEST_TAG + '口令错不应发出', '', false);
    await host.c.eval(fill('dialog.lan-dialog[open] input[type=password]', pass + 'x'));
    await host.click('dialog.lan-dialog[open] .lan-btn.primary');
    await sleep(1500);
    const badMsg = await host.until(`(()=>{const m=document.querySelector('dialog.lan-dialog[open] .lan-msg.err');return m && m.textContent})()`, '口令错提示');
    check(bad.passShown && (await hostList()).items.length === 0, `口令为空或错误不发布（提示「${badMsg}」）`);
    await closeAdmin();

    const r1 = await publish('normal', TEST_TAG + '大厅公告联调', '这是一条联调测试公告，只发往隔离测试收件机，请忽略。', true);
    const t1 = Date.now();
    const l1 = await hostList();
    check(r1.msg === '已发布' && l1.items.length === 1 && l1.unlocked === true, '管理员输入口令发布普通公告：面板显示「已发布」、列表 1 条、30 分钟内免输口令');
    await host.shot('20261217-ann-01-host-admin');
    await closeAdmin();
    report.hostSignedBytes = Buffer.byteLength(JSON.stringify((await post(RECEIVER_IP, port, '/community/v1/pulse', { v: 1, iid: 'f'.repeat(32), ed: 'member', ver: '5.6.99', nick: '探针', pet: 'cat', lv: 1, ach: 0, wxp: 0, wtok: 0, streak: 0, act: 1, days7: 1 }, '127.0.0.5')).json.notice || ''));
    const realSigned1 = (await post(RECEIVER_IP, port, '/community/v1/pulse', { v: 1, iid: 'e'.repeat(32), ed: 'member', ver: '5.6.99', nick: '探针2', pet: 'cat', lv: 1, ach: 0, wxp: 0, wtok: 0, streak: 0, act: 1, days7: 1 }, '127.0.0.5')).json.notice;
    check(!!(realSigned1 && A.verifyBulletin(realSigned1)), '收件机心跳回复带上签名公告清单，内置公钥验签通过');

    // ── 同事（真实心跳节奏：启动后 2–6 分钟首发心跳）──
    let peer = await start(peerDir, 'ann-peer-1');
    const tPeer = Date.now();
    await peer.until(`!!document.querySelector('.lan-card')`, '同事右下角公告卡片', 9 * 60 * 1000, 2000);
    report.timings.peerStartToCardSec = Math.round((Date.now() - tPeer) / 1000);
    report.timings.publishToCardSec = Math.round((Date.now() - t1) / 1000);
    const card = await peer.c.eval(`(()=>{const c=document.querySelector('.lan-card');const r=c.getBoundingClientRect();return {title:c.querySelector('.lan-title').textContent,right:innerWidth-r.right,bottom:innerHeight-r.bottom,w:r.width}})()`);
    check(card.title === TEST_TAG + '大厅公告联调' && card.right >= 0 && card.bottom >= 0, `同事 Hub 经真实心跳收到公告（启动后 ${report.timings.peerStartToCardSec} 秒，首发心跳窗口 2–6 分钟），右下角卡片完整显示`);
    await peer.shot('20261217-ann-02-peer-card');
    await peer.click('.lan-card .lan-x');
    await peer.until(`!document.querySelector('.lan-card')`, '卡片关闭');
    const inbox1 = JSON.parse(fs.readFileSync(path.join(peerDir, 'community/announce-inbox.json'), 'utf8'));
    check(inbox1.acked.length === 1 && (await peer.c.eval(invoke('community:announce-pending'))).items.length === 0, '同事点 × 关闭：本地记下已读、待弹清单清空');
    await peer.quit();

    // ── 同事重启（加快心跳到 4 秒，验证已读回传、紧急、撤回）──
    peer = await start(peerDir, 'ann-peer-2', { AI_HUB_COMMUNITY_PULSE_MS: '4000' });
    await sleep(8000);
    check(!(await peer.c.eval(`!!document.querySelector('.lan-card, dialog.lan-dialog[open]')`)), '同事重启后已读的公告不再弹');
    await host.until(`${invoke('community:announce-host-list')}.then(r => r.items[0] && r.items[0].acks >= 1)`, '收件机已读台数', 60000);
    check(true, '已读编号随心跳带回，收件机面板显示「已读 1 台」');

    const r2 = await publish('urgent', TEST_TAG + '紧急公告联调', '联调测试，请点我已知晓。', false);
    check(r2.msg === '已发布' && !r2.passShown, '30 分钟内再发不用重输口令（口令框隐藏）');
    await closeAdmin();
    await peer.until(pullThen(`!!document.querySelector('dialog.lan-dialog[open] .lan-urgent-main')`), '同事紧急弹窗', 60000, 3000);
    for (let i = 0; i < 3; i++) {
      await peer.c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await peer.c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await sleep(300);
    }
    await sleep(800);
    check(await peer.c.eval(`!!document.querySelector('dialog.lan-dialog[open] .lan-urgent-main')`), '紧急公告弹窗连按 3 次 Esc 仍关不掉');
    await peer.shot('20261217-ann-03-peer-urgent');
    await peer.click('dialog.lan-dialog[open] .lan-btn.danger');
    await peer.until(`!document.querySelector('dialog.lan-dialog[open]')`, '紧急弹窗关闭');
    check(true, '点「我已知晓」关闭紧急弹窗');

    // 撤回：再发一条普通的，同事屏上出现后，管理员撤回 → 同事卡片自动消失
    const r3 = await publish('normal', TEST_TAG + '撤回联调', '这条会被撤回。', false);
    check(r3.msg === '已发布', '发第三条（用于撤回）');
    await peer.until(pullThen(`[...document.querySelectorAll('.lan-card .lan-title')].some(e => e.textContent.includes('撤回联调'))`), '同事看到第三条', 60000, 3000);
    // 面板里逐条点「撤回」，撤完所有测试公告
    for (let i = 0; i < 5; i++) {
      const left = (await hostList()).items.length; if (!left) break;
      if (!(await host.c.eval(`!!document.querySelector('dialog.lan-dialog[open] .lan-admin')`))) await openAdmin();
      await host.click('dialog.lan-dialog[open] .lan-item .lan-btn');
      await host.until(`${invoke('community:announce-host-list')}.then(r => r.items.length < ${left})`, '撤回生效', 15000);
    }
    await host.shot('20261217-ann-04-host-revoked');
    await closeAdmin();
    check((await hostList()).items.length === 0, '管理员在面板里撤回全部测试公告，列表为空');
    await peer.until(pullThen(`!document.querySelector('.lan-card')`), '同事屏上被撤回的卡片消失', 60000, 3000);
    check((await peer.c.eval(invoke('community:announce-pending'))).items.length === 0, '同事打开社区页（榜单请求）后，被撤回的卡片自动消失');
    await peer.quit();

    // ── 假收件机：伪造、篡改、重放 ──
    const inboxBefore = fs.readFileSync(path.join(peerDir, 'community/announce-inbox.json'), 'utf8');
    const seqBefore = JSON.parse(JSON.parse(inboxBefore).signed.p).seq;
    const rogue = crypto.generateKeyPairSync('ed25519').privateKey;
    const now = Date.now();
    const item = t => ({ id: A.newId(), level: 'urgent', title: t, body: '不应显示', at: now, exp: now + A.DAY_MS });
    const forged = A.signBulletin({ seq: now + 10, items: [item('伪造签名')] }, rogue);
    const tampered = { p: realSigned1.p.replace(JSON.stringify(TEST_TAG + '大厅公告联调'), JSON.stringify('篡改正文')).replace(/"seq":\d+/, `"seq":${now + 20}`), s: realSigned1.s };
    const replay = realSigned1; // 序号比本地已收的旧
    const variants = [forged, tampered, replay, { p: 'x', s: 'y' }, 'not-an-object'];
    let hits = 0;
    const fakePort = await freePort();
    fake = http.createServer((req, res) => {
      let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
        const notice = variants[hits % variants.length]; hits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, counted: true, board: null, boards: req.method === 'GET' ? {} : undefined, notice }));
      });
    });
    await new Promise(r => fake.listen(fakePort, FAKE_IP, r));
    pointPeer(FAKE_IP, fakePort);
    peer = await start(peerDir, 'ann-peer-3', { AI_HUB_COMMUNITY_PULSE_MS: '3000' });
    for (const end = Date.now() + 90000; hits < variants.length + 1 && Date.now() < end;) await sleep(1000);
    await sleep(2000);
    const inboxAfter = fs.readFileSync(path.join(peerDir, 'community/announce-inbox.json'), 'utf8');
    check(hits >= variants.length, `假收件机连发 ${hits} 次坏清单（伪造签名、篡改正文、重放旧序号、格式错）`);
    check(JSON.parse(JSON.parse(inboxAfter).signed.p).seq === seqBefore && !(await peer.c.eval(`!!document.querySelector('.lan-card, dialog.lan-dialog[open]')`)) && (await peer.c.eval(invoke('community:announce-pending'))).items.length === 0, '坏清单全部被拒：界面不弹、本地记录不变');

    // ── 纯离线：关掉社区统计 ──
    const off = await peer.c.eval(invoke('community:set-enabled', { enabled: false }));
    await sleep(1000);
    const h0 = hits;
    await sleep(15000);
    const pend = await peer.c.eval(invoke('community:announce-pending'));
    check(off.enabled === false && hits === h0 && pend && pend.ok === true, `纯离线：15 秒内 0 次请求（心跳周期 3 秒），公告接口照常返回、不报错`);
    await peer.c.eval(invoke('community:set-enabled', { enabled: true }));
    await peer.quit();
    check(report.rendererErrors.length === 0, '两台 Hub 全程界面无报错');
    report.ok = true;
  } finally {
    for (const pair of [...live]) await pair.quit();
    if (fake) fake.close();
    report.root = root;
    const file = path.join(out, '20261217-announce-flow-e2e.json');
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程刚退，留给系统清理 */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
