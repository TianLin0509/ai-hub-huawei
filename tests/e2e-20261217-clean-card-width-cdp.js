'use strict';

// 清爽视图卡片宽度真机验收（2026-12-17，ROI ①）：隔离 Hub + 假 CLI，CDP 真实鼠标点顶栏「清爽」和宽度按钮。
// 1440×900：默认 720、宽、铺满、回标准；刷新后保持；切回经典不受影响；窄窗不破版。
// 旧代码上宽度按钮在清爽视图被样式藏掉、阅读栏写死 720，前两条就失败。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const BASELINE = process.env.CARD_WIDTH_E2E_BASELINE === '1';
// CARD_WIDTH_E2E_GROUP=1：只测群聊卡片（打开真实群聊页，插入两张与渲染器同结构的消息卡）。
const GROUP = process.env.CARD_WIDTH_E2E_GROUP === '1';
const MEETING_ID = 'mtg-card-width';
const OUT = process.env.CLEAN_WIDTH_E2E_OUT || path.resolve(__dirname, '..', 'output', 'clean-card-width-e2e');
const TAG = process.env.CLEAN_WIDTH_E2E_TAG || (BASELINE ? 'before' : 'after');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-clean-width-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const S1 = 'hub-claude-width-a', S2 = 'hub-claude-width-b';
const FIXED_TIME = Date.parse('2026-11-20T06:40:00Z');
const SASH = '#session-sidebar + .hub-edge-sash';
const CARD = '.msg-overlay > .turn-card:not(.user)';

const LONG = [
  '结论：这次下行吞吐下降主要来自 MCS 选择偏保守，次要原因是小包场景下 RB 利用率偏低，两者叠加后平均吞吐掉了约 18%。',
  '',
  '1. BLER 目标从 10% 收紧到 5% 以后，OLLA 的偏移量一直往下走，平均 MCS 掉了约 2 阶，频谱效率从 4.1 bit/s/Hz 降到 3.5 bit/s/Hz。',
  '2. 调度器在小包场景下优先保时延，单个 TTI 内只调度少量用户，RB 利用率只有 62%，比基线低了 21 个百分点。',
  '3. 上行 SRS 周期拉长到 80 ms 后，信道信息老化，波束赋形增益下降约 1.2 dB，边缘用户受影响最大。',
  '',
  '| 指标 | 基线 | 当前 | 变化 |',
  '| --- | --- | --- | --- |',
  '| 平均 MCS | 19.3 | 17.2 | -2.1 |',
  '| RB 利用率 | 83% | 62% | -21pp |',
  '| 小区吞吐 | 612 Mbps | 502 Mbps | -18% |',
  '',
  '```text',
  'cell=1 ue=32 bler_target=0.05 olla_step_up=0.01 olla_step_down=0.1 srs_period_ms=80 sched=latency_first rb_util=0.62',
  '```',
  '',
  '建议先把 BLER 目标恢复到 10%，再看 RB 利用率是否回升；如果仍然偏低，再单独调小包聚合门限。',
].join('\n');

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(e => e ? reject(e) : resolve(port)); });
  });
}
async function waitFor(label, fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await _waitMs(150);
  }
  throw new Error(`等待超时：${label}${last ? '：' + last.message : ''}`);
}
function writeTranscript(sid, title) {
  const dir = path.join(TEMP_ROOT, 'claude-projects', 'width-e2e');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: '2026-11-20T06:30:00Z', message: { role: 'user', content: `${title}：帮我看看这次吞吐为什么掉了` } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-11-20T06:32:00Z', message: { role: 'assistant', model: 'claude-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text: LONG }] } },
    // 第二轮：两条以上提问才出「本会话目录」（审查 r1：放宽后目录压正文）
    { type: 'user', uuid: 'u2', timestamp: '2026-11-20T06:40:00Z', message: { role: 'user', content: `${title}：那换成 4 流再看一下` } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-11-20T06:42:00Z', message: { role: 'assistant', model: 'claude-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text: '4 流下 BLER 收敛更慢，吞吐再降约 6%。' }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify({ ...r, sessionId: sid, cwd: WORK_DIR })).join('\n') + '\n', 'utf8');
  return file;
}
function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCli = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  fs.writeFileSync(fakeCli, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetTimeout(() => process.exit(0), 120);\n", 'utf8');
  for (const p of ['claude', 'codex']) fs.writeFileSync(path.join(FAKE_BIN_DIR, `${p}.cmd`), `@echo off\r\n"${process.execPath}" "${fakeCli}" ${p} %*\r\n`, 'utf8');
  for (const d of [WORK_DIR, CODEX_HOME, DATA_DIR]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    providers: { claude: { backend: 'subscription' }, codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: CODEX_HOME }] } },
  }, null, 2), 'utf8');
  const a = 'aaaaaaaa-1111-4111-8111-111111111111', b = 'bbbbbbbb-2222-4222-8222-222222222222';
  const sessions = [
    { schemaVersion: 1, hubId: S1, kind: 'claude', title: '吞吐分析 A', cwd: WORK_DIR, ccSessionId: a, transcriptPath: writeTranscript(a, 'A'), lastMessageTime: FIXED_TIME, updatedAt: FIXED_TIME },
    { schemaVersion: 1, hubId: S2, kind: 'claude', title: '吞吐分析 B', cwd: WORK_DIR, ccSessionId: b, transcriptPath: writeTranscript(b, 'B'), lastMessageTime: FIXED_TIME - 1000, updatedAt: FIXED_TIME - 1000 },
  ];
  const meetings = [];
  if (GROUP) {
    fs.mkdirSync(path.join(DATA_DIR, 'meetings'), { recursive: true });
    const meeting = { schemaVersion: 2, id: MEETING_ID, title: '宽度群聊', scene: 'general', mode: 'free', groupChat: true, groupMode: 'deliberation', workspace: WORK_DIR, workspaceLabel: '宽度', createdAt: FIXED_TIME, updatedAt: FIXED_TIME, lastMessageTime: FIXED_TIME, subSessions: [S1], slotSpecs: [{ kind: 'claude' }], participants: [0], _cursors: { [S1]: 0 }, _nextIdx: 0, _timeline: [] };
    fs.writeFileSync(path.join(DATA_DIR, 'meetings', `${MEETING_ID}.json`), JSON.stringify(meeting), 'utf8');
    sessions[0].meetingId = MEETING_ID;
    meetings.push(meeting);
  }
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, sessions, meetings, immersiveByMeeting: {} }, null, 2), 'utf8');
}

let c;
const result = { tag: TAG, checks: [], shots: [], metrics: {} };
const check = (v, label) => { assert(v, label); result.checks.push(label); console.log('PASS ' + label); };
const settle = () => c.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => r(true), 120))))');
const sleep = ms => _waitMs(ms);
async function viewport(w, h) {
  await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await sleep(400); await settle();
}
async function shot(name) {
  // 进程号每次启动都不同，拍照时藏掉它，免得改前改后对比时混进无关差异。
  await c.eval(`(()=>{const p=document.getElementById('hub-pid'); if(p) p.style.visibility='hidden';})()`);
  await c.eval(`(()=>{const a=document.activeElement; if(a && a!==document.body) a.blur();})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 300 });
  await sleep(250); await settle();
  const file = path.join(OUT, `20261217-clean-width-${name}-${TAG}.png`);
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  result.shots.push(file);
  return file;
}
const mouse = (type, x, y, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, ...extra });
async function click(x, y) { await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); await sleep(120); }
async function clickSel(sel) {
  const r = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; const b=e.getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2,w:b.width}})()`);
  assert(r && r.w > 0, `可点击：${sel}`);
  await click(r.x, r.y);
}
async function drag(x0, y, x1) {
  await mouse('mouseMoved', x0, y); await mouse('mousePressed', x0, y);
  for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', x0 + (x1 - x0) * i / 8, y, { buttons: 1 }); await sleep(16); }
  await mouse('mouseReleased', x1, y); await sleep(250);
}
async function dblclick(x, y) {
  await mouse('mouseMoved', x, y);
  await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y);
  await mouse('mousePressed', x, y, { clickCount: 2 }); await mouse('mouseReleased', x, y, { clickCount: 2 });
  await sleep(400);
}
const metrics = () => c.eval(`(()=>{
  const card=document.querySelector(${JSON.stringify(CARD)}), ov=document.querySelector('.msg-overlay'), sb=document.getElementById('session-sidebar');
  const r=card?card.getBoundingClientRect():null, o=ov?ov.getBoundingClientRect():null;
  return { card: r?Math.round(r.width):0, cardLeft: r?Math.round(r.left):0, overlay: o?Math.round(o.width):0, overlayLeft: o?Math.round(o.left):0,
    sidebar: Math.round(sb.getBoundingClientRect().width), hOverflow: document.documentElement.scrollWidth - window.innerWidth,
    mode: document.documentElement.dataset.cardWidth || 'standard' };
})()`);
// 页边：悬停最后一条提问，「发送内容」要在卡片区内且点得到；本会话目录（若显示）不能和任何卡片横向重叠。
async function edges(shotName) {
  const p = await c.eval(`(()=>{const u=[...document.querySelectorAll('#msg-overlay > .turn-card.user')]; const card=u[u.length-1]; if(!card) return null; card.scrollIntoView({block:'center'}); const b=card.getBoundingClientRect(); return {x:b.left+Math.min(160,b.width/2), y:b.top+30}})()`);
  assert(p, '有提问卡片');
  await settle(); await mouse('mouseMoved', p.x, p.y); await sleep(300);
  const e = await c.eval(`(()=>{const ov=document.getElementById('msg-overlay').getBoundingClientRect(); const u=[...document.querySelectorAll('#msg-overlay > .turn-card.user')]; const card=u[u.length-1];
    const btn=card.querySelector('.turn-compose-btn'); const br=btn.getBoundingClientRect(); const hit=document.elementFromPoint(br.left+br.width/2, br.top+br.height/2);
    const toc=document.getElementById('cp-toc'); const tr=toc&&!toc.hidden?toc.getBoundingClientRect():null;
    const over=tr?[...document.querySelectorAll('#msg-overlay > .turn-card')].some(x=>{const r=x.getBoundingClientRect(); return r.width>0 && r.right>tr.left && r.left<tr.right;}):false;
    return {hitEl: hit ? (hit.tagName + "." + String(hit.className).slice(0,40)) : null, br:[Math.round(br.left),Math.round(br.top),Math.round(br.width)], users:u.length, btnIn: br.width>0 && br.left>=ov.left && br.right<=ov.right, btnHit: !!hit && !!hit.closest("#msg-overlay > .turn-card"), btnSelf: !!hit && (hit===btn||btn.contains(hit)), toc: !!tr, tocOverlap: over};})()`);
  if (shotName) { const r = await c.send("Page.captureScreenshot", { format: "png" }); const f = path.join(OUT, `20261217-clean-width-${shotName}-${TAG}.png`); fs.writeFileSync(f, Buffer.from(r.data, "base64")); result.shots.push(f); }
  await mouse("mouseMoved", 5, 300); await sleep(150);
  return e;
}
// 真实路径（审查 r2）：从最后一条提问的正文出发，分 10 步把鼠标挪到「发送内容」，每一步按钮都还看得见，点下去弹出「发送内容」面板。
async function clickCompose() {
  const geo = await c.eval(`(()=>{const u=[...document.querySelectorAll('#msg-overlay > .turn-card.user')]; const card=u[u.length-1]; card.scrollIntoView({block:'center'});
    const t=(card.querySelector('.turn-body')||card).getBoundingClientRect(); return {x:t.left+20, y:t.top+t.height/2}})()`);
  await settle(); await mouse('mouseMoved', geo.x, geo.y); await sleep(250);
  const target = await c.eval(`(()=>{const u=[...document.querySelectorAll('#msg-overlay > .turn-card.user')]; const b=u[u.length-1].querySelector('.turn-compose-btn').getBoundingClientRect(); return {x:b.left+b.width/2, y:b.top+b.height/2}})()`);
  const lost = [];
  for (let i = 1; i <= 10; i++) {
    const x = geo.x + (target.x - geo.x) * i / 10, y = geo.y + (target.y - geo.y) * i / 10;
    await mouse('mouseMoved', x, y); await sleep(60);
    const op = await c.eval(`(()=>{const u=[...document.querySelectorAll('#msg-overlay > .turn-card.user')]; return getComputedStyle(u[u.length-1].querySelector('.turn-compose-btn')).opacity})()`);
    if (Number(op) < 0.5) lost.push(i);
  }
  await sleep(200);
  await mouse('mousePressed', target.x, target.y); await mouse('mouseReleased', target.x, target.y);
  const opened = await waitFor('发送内容面板', () => c.eval(`!!document.querySelector('.prompt-composition-dialog')`), 5000).catch(() => false);
  await c.eval(`document.querySelectorAll('.prompt-composition-dialog').forEach(d => (d.closest('.card-detail-overlay, .modal-overlay') || d).remove())`).catch(() => {});
  await mouse('mouseMoved', 5, 300); await sleep(150);
  return { lost, opened: !!opened };
}
const hasControl = () => c.eval(`!!document.querySelector('#card-width-switch [data-card-width]')`);
async function pickWidth(mode) {
  // 群聊页收起了工具栏动作区（「⋯」不显示）：设置是全局的，这里直接触发同一个按钮。
  if (!(await c.eval(`(()=>{const b=document.getElementById('btn-toolbar-more'); return !!b && b.getBoundingClientRect().width>0})()`))) {
    await c.eval(`document.querySelector('#card-width-switch [data-card-width="${mode}"]').click()`);
    await sleep(200); await settle();
    return;
  }
  await clickSel('#btn-toolbar-more');
  await waitFor('更多菜单展开', () => c.eval(`!document.getElementById('toolbar-more-menu').hidden`), 5000);
  await clickSel(`#card-width-switch [data-card-width="${mode}"]`);
  await sleep(200); await settle();
  // 收起菜单再拍照
  if (await c.eval(`!document.getElementById('toolbar-more-menu').hidden`)) await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await mouse('mouseMoved', 5, 300); await mouse('mousePressed', 5, 300); await mouse('mouseReleased', 5, 300);
  await sleep(200);
}
async function openSession(id) {
  await c.eval(`selectSession(${JSON.stringify(id)})`);
  await waitFor('回答卡片', () => c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(CARD + ' .turn-body')}); return !!b && b.textContent.includes('BLER') && !!document.querySelector('.msg-overlay') && document.querySelector('.msg-overlay').getBoundingClientRect().width>0})()`));
  await settle();
}

const quick = () => c.eval(`(()=>{const b=document.getElementById('btn-card-width'); if(!b) return null; const r=b.getBoundingClientRect(); return {shown:!b.hidden && r.width>0 && getComputedStyle(b).display!=='none', x:r.left+r.width/2, y:r.top+r.height/2, title:b.title, mode:document.documentElement.dataset.cardWidth||'standard'};})()`);
const isClean = () => c.eval(`document.documentElement.dataset.cardStyle === 'clean'`);
async function pickStyle(s) {
  await clickSel(`#cp-view-toggle [data-card-style-pick="${s}"]`);
  await waitFor(`切到${s}`, async () => (await isClean()) === (s === 'clean'), 5000);
  await sleep(400); await settle();
}

async function main() {
  writeFixtures();
  fs.mkdirSync(OUT, { recursive: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  let hub = null;
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'clean-width',
      extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0', CLAUDE_CONFIG_DIR: path.join(TEMP_ROOT, 'claude'), CODEX_HOME },
    });
    await sleep(1000);
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
    await viewport(1440, 900);
    await waitFor('会话加载', () => c.eval(`typeof sessions!=='undefined' && sessions.has(${JSON.stringify(S1)})`));
    await openSession(S1);
    const classic0 = await metrics();
    result.metrics.classic0 = classic0;

    await pickStyle('clean');
    const m0 = await metrics(); result.metrics['clean-default'] = m0;
    await shot('default-1440x900');
    check(m0.card > 700 && m0.card <= 720 && m0.hOverflow <= 0, `清爽默认：阅读栏 ${m0.card}px（默认 720 栏减滚动条，不变），卡片区 ${m0.overlay}px`);
    const e0 = await edges(); result.metrics['edges-default'] = e0;
    check(e0.users >= 2 && e0.btnIn && e0.btnHit && e0.toc && !e0.tocOverlap, `清爽默认：左页边「发送内容」点得到，右页边目录显示且不压正文（${JSON.stringify(e0)}）`);
    const q0 = await quick();
    check(q0 && q0.shown, `清爽视图顶栏出现卡片宽度按钮（${q0 && q0.title}）`);
    await click(q0.x, q0.y); await settle();
    const m1 = await metrics(); result.metrics['clean-wide'] = m1;
    await shot('wide-1440x900');
    check(m1.mode === 'wide' && m1.card > m0.card + 100 && m1.card <= 1200 && m1.hOverflow <= 0, `清爽「宽」：阅读栏 ${m0.card}→${m1.card}px`);
    const e1 = await edges('wide-hover-1440x900'); result.metrics['edges-wide'] = e1;
    const k1 = await clickCompose(); result.metrics['compose-wide'] = k1;
    check(k1.opened && !k1.lost.length, `清爽「宽」：鼠标从提问正文一路移到「发送内容」不消失（掉悬停的步：${k1.lost.join(',') || '无'}），点开发送内容面板`);
    // 分屏右侧等其他卡片层也各自按左页边判断（审查 r2）
    const extra = await c.eval(`(async()=>{const w=document.querySelector('.session-workspace'); const d=document.createElement('div'); d.className='msg-overlay'; d.id='cw-e2e-extra'; d.style.cssText='position:absolute;left:0;top:0;width:900px;height:200px'; w.appendChild(d);
      await new Promise(r=>setTimeout(r,900)); const t=d.classList.contains('cp-tight'); d.remove(); return t;})()`);
    check(extra, '另一个卡片层（如分屏右侧）放宽后也改用卡片内悬停信息');
    check(e1.btnIn && e1.btnSelf && !e1.tocOverlap, `清爽「宽」：「发送内容」在卡片区内且点得到，目录不压正文（${JSON.stringify(e1)}）`);
    const q1 = await quick();
    await click(q1.x, q1.y); await settle();
    const m2 = await metrics(); result.metrics['clean-fill'] = m2;
    await shot('fill-1440x900');
    check(m2.mode === 'fill' && m2.card >= m1.card && m2.card >= m2.overlay - 100 && m2.hOverflow <= 0, `清爽「铺满」：阅读栏 ${m2.card}px，卡片区 ${m2.overlay}px`);
    const e2 = await edges(); result.metrics['edges-fill'] = e2;
    const k2 = await clickCompose(); result.metrics['compose-fill'] = k2;
    check(k2.opened && !k2.lost.length, `清爽「铺满」：鼠标移到「发送内容」不消失（掉悬停的步：${k2.lost.join(',') || '无'}），点开发送内容面板`);
    check(e2.btnIn && e2.btnSelf && !e2.tocOverlap, `清爽「铺满」：「发送内容」在卡片区内且点得到，目录不压正文（${JSON.stringify(e2)}）`);
    await click(q1.x, q1.y); await settle();
    const m3 = await metrics();
    check(m3.mode === 'standard' && m3.card === m0.card && m3.cardLeft === m0.cardLeft, '再点回到标准：阅读栏宽度、位置与默认一致');
    check(await c.eval(`document.querySelector('#card-width-switch [data-card-width="standard"]').getAttribute('aria-pressed')==='true'`), '主题菜单里的分段按钮同步为「标准」');

    // 记住选择：选宽，刷新后清爽视图仍是宽
    await click(q1.x, q1.y); await settle();
    await c.send('Page.reload'); await sleep(600); await c.close();
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
    await viewport(1440, 900);
    await waitFor('刷新后会话加载', () => c.eval(`typeof sessions!=='undefined' && sessions.has(${JSON.stringify(S1)})`));
    await openSession(S1);
    await waitFor('刷新后仍是清爽', () => isClean(), 5000); await settle();
    const mr = await metrics();
    check(mr.mode === 'wide' && mr.card === m1.card, `刷新后记住「宽」（阅读栏 ${mr.card}px）`);
    await openSession(S2);
    check((await metrics()).card === m1.card, '切到另一个会话仍是宽');
    await openSession(S1);

    // 切回经典：经典按它自己的 880/1200 规则，标准档与改前一致
    await pickStyle('classic');
    const cw = await metrics();
    check(cw.mode === 'wide' && cw.card > classic0.card, `经典视图也是宽（${classic0.card}→${cw.card}px）`);
    const qc = await quick(); await click(qc.x, qc.y); await settle(); await click(qc.x, qc.y); await settle();
    const cs = await metrics();
    check(cs.mode === 'standard' && cs.card === classic0.card && cs.cardLeft === classic0.cardLeft, `经典切回标准：卡片 ${cs.card}px，与改前默认一致`);
    await pickStyle('clean');

    // 窄窗：不出横向滚动、顶栏不溢出；宽度按钮或在顶栏、或收进「⋯」、或因两侧没空位不出现（与经典同规则）
    await viewport(1000, 760);
    const mn = await metrics(); result.metrics['clean-narrow'] = mn;
    const narrow = await c.eval(`(()=>{const b=document.getElementById('btn-card-width'), bar=document.getElementById('app-toolbar'); return {hidden:b.hidden, collapsed:b.classList.contains('tb-collapsed'), barOverflow: bar.scrollWidth - bar.clientWidth};})()`);
    result.metrics['clean-narrow-btn'] = narrow;
    await shot('narrow-1000x760');
    check(mn.hOverflow <= 0 && mn.card <= mn.overlay && narrow.barOverflow <= 1, `1000 宽窄窗：阅读栏 ${mn.card}px，顶栏不溢出（按钮 hidden=${narrow.hidden} 收进⋯=${narrow.collapsed}）`);
    result.passed = true;
  } catch (e) {
    result.error = String(e.stack || e);
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(OUT, `20261217-clean-width-report-${TAG}.json`), JSON.stringify(result, null, 2));
    try { await c?.close(); } catch (_) {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  }
}
main();
