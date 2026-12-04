'use strict';

// 卡片宽度 + 会话栏拖宽真机验收（2026-12-04）：隔离 Hub + 假 CLI，CDP 真实鼠标。
// 1440×900 与 2560×1440 各拍：默认、宽档、铺满、会话栏拖宽；再测刷新后保持、切会话保持、窗口缩小不破版。
// CARD_WIDTH_E2E_BASELINE=1：只拍默认状态（用来在改动前留底，和改后逐像素对比）。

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
const OUT = process.env.CARD_WIDTH_E2E_OUT || path.resolve(__dirname, '..', 'output', 'card-width-e2e');
const TAG = process.env.CARD_WIDTH_E2E_TAG || (BASELINE ? 'before' : 'after');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-card-width-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const S1 = 'hub-claude-width-a', S2 = 'hub-claude-width-b';
const FIXED_TIME = Date.parse('2026-11-20T06:40:00Z');
const SASH = '#session-sidebar + .hub-edge-sash';
const CARD = '.msg-overlay .turn-card:not(.user)';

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
  const file = path.join(OUT, `20261204-m2-${name}-${TAG}.png`);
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

async function groupFlow() {
  await viewport(2560, 1440);
  // 群聊记录时间固定在过去（截图稳定），侧栏可能把它收在较早分组里；这里直接走渲染器的打开入口。
  await waitFor('群聊已加载', () => c.eval(`typeof selectMeeting === 'function' && !!meetings[${JSON.stringify(MEETING_ID)}]`));
  await c.eval(`selectMeeting(${JSON.stringify(MEETING_ID)})`);
  await waitFor('群聊消息区', () => c.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.querySelector('.mr-gc-messages')`));
  await sleep(800);
  const longText = LONG.split(String.fromCharCode(10)).filter(l => l && !l.startsWith('|') && !l.startsWith('`')).join('');
  await c.eval(`(() => {
    const host = document.querySelector('.mr-gc-messages');
    const mk = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.dataset.e2eWidth = '1';
      d.innerHTML = '<div class="mr-gc-avatar"></div><div class="mr-gc-msg-body"><div class="gc-journal-text"><p></p></div></div>'; d.querySelector('p').textContent = text; return d; };
    host.append(mk('mr-gc-msg mine', ${JSON.stringify('我的长问题：' + longText)}), mk('mr-gc-msg ai', ${JSON.stringify(longText)}));
    host.scrollTop = host.scrollHeight;
  })()`);
  await settle();
  const gm = () => c.eval(`(() => { const [mine, ai] = document.querySelectorAll('.mr-gc-msg[data-e2e-width]'); const w = e => Math.round(e.getBoundingClientRect().width);
    return { ai: w(ai), mine: w(mine), mineBody: w(mine.querySelector('.mr-gc-msg-body')), host: w(document.querySelector('.mr-gc-messages')) }; })()`);
  const g0 = await gm(); result.metrics['group-standard'] = g0;
  check(g0.ai === 920, `群聊标准档：消息卡 ${g0.ai}px（与改前一致）`);
  await shot('group-standard-2560x1440');
  await pickWidth('wide');
  const g1 = await gm(); result.metrics['group-wide'] = g1;
  check(g1.ai === 1200, `群聊宽档：消息卡 920→${g1.ai}px`);
  check(g1.mineBody > 730 && g1.mineBody <= Math.ceil(g1.mine * 0.8) + 1, `群聊宽档：我的长气泡 ${g0.mineBody}→${g1.mineBody}px（不超过卡片 80%）`);
  await shot('group-wide-2560x1440');
  await pickWidth('fill');
  const g2 = await gm(); result.metrics['group-fill'] = g2;
  check(g2.ai > 1200 && g2.ai <= g2.host, `群聊铺满：消息卡 ${g2.ai}px，消息区 ${g2.host}px`);
  await shot('group-fill-2560x1440');
  await pickWidth('standard');
  check((await gm()).ai === g0.ai, '群聊切回标准与默认一致');
}

async function main() {
  writeFixtures();
  fs.mkdirSync(OUT, { recursive: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  let hub = null;
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'card-width',
      extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0', CLAUDE_CONFIG_DIR: path.join(TEMP_ROOT, 'claude'), CODEX_HOME },
    });
    await sleep(1000);
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
    await viewport(1440, 900);
    await waitFor('会话加载', () => c.eval(`typeof sessions!=='undefined' && sessions.has(${JSON.stringify(S1)}) && !!document.querySelector(${JSON.stringify(SASH)})`));
    if (GROUP) { await groupFlow(); result.passed = true; return; }
    await openSession(S1);

    for (const [w, h] of [[1440, 900], [2560, 1440]]) {
      const vp = `${w}x${h}`;
      await viewport(w, h);
      const m0 = await metrics();
      result.metrics[`default-${vp}`] = m0;
      check(m0.card > 600 && m0.hOverflow <= 0, `${vp} 默认：卡片 ${m0.card}px，无横向溢出`);
      await shot(`default-${vp}`);
      if (BASELINE) continue;

      check(await hasControl(), '「⋯ 更多操作」里有卡片宽度切换');
      // Issue #142：卡片两侧有空位时，工具栏出现就近的卡片宽度按钮；点一下轮换 标准 → 宽 → 铺满 → 标准
      const quick = () => c.eval(`(()=>{const b=document.getElementById('btn-card-width'); if(!b) return null; const r=b.getBoundingClientRect(); return {shown:!b.hidden && r.width>0, x:r.left+r.width/2, y:r.top+r.height/2, title:b.title, mode:document.documentElement.dataset.cardWidth||'standard'};})()`);
      const q0 = await quick();
      check(q0 && q0.shown && /卡片宽度：标准（点一下切到「宽」/.test(q0.title), `${vp} 卡片两侧有空位：工具栏出现卡片宽度按钮（${q0 && q0.title}）`);
      if (q0 && q0.shown) {
        await click(q0.x, q0.y); await settle();
        const q1 = await quick();
        check(q1.mode === 'wide' && /卡片宽度：宽/.test(q1.title), `${vp} 点一下切到「宽」，菜单里同步为宽：${await c.eval(`document.querySelector('#card-width-switch [data-card-width="wide"]').getAttribute('aria-pressed')`)}`);
        if (w === 1440) await shot('quick-button-wide-1440x900');
        await click(q1.x, q1.y); await settle();
        await click(q1.x, q1.y); await settle();
        check((await quick()).mode === 'standard', `${vp} 再点两下回到标准`);
      }
      if (w === 1440) {
        await clickSel('#btn-toolbar-more');
        await waitFor('更多菜单展开', () => c.eval(`!document.getElementById('toolbar-more-menu').hidden`), 5000);
        await sleep(200);
        const file = path.join(OUT, `20261204-m2-menu-${vp}-${TAG}.png`);
        const r = await c.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(r.data, 'base64')); result.shots.push(file);
        check(await c.eval(`document.querySelector('#card-width-switch [data-card-width="standard"]').getAttribute('aria-pressed')==='true'`), '首次打开默认选中「标准」');
        await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await mouse('mouseMoved', 5, 300); await mouse('mousePressed', 5, 300); await mouse('mouseReleased', 5, 300);
        await sleep(200);
      }
      await pickWidth('wide');
      const mw = await metrics();
      result.metrics[`wide-${vp}`] = mw;
      check(mw.mode === 'wide' && mw.card >= m0.card && mw.card <= 1200 && mw.hOverflow <= 0, `${vp} 宽档：卡片 ${m0.card}→${mw.card}px`);
      if (w >= 2560) check(mw.card === 1200, `${vp} 宽档卡片正好 1200px`);
      await shot(`wide-${vp}`);

      await pickWidth('fill');
      const mf = await metrics();
      result.metrics[`fill-${vp}`] = mf;
      check(mf.card >= mw.card && mf.card >= mf.overlay - 100 && mf.hOverflow <= 0, `${vp} 铺满：卡片 ${mf.card}px，卡片区 ${mf.overlay}px`);
      await shot(`fill-${vp}`);

      await pickWidth('standard');
      const ms = await metrics();
      check(ms.mode === 'standard' && ms.card === m0.card && ms.cardLeft === m0.cardLeft, `${vp} 切回标准：卡片宽度与位置和默认完全一致`);

      // 会话栏拖宽 +200
      const s = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(SASH)}); const r=e.getBoundingClientRect(); return {x:r.left,y:r.top+r.height/2}})()`);
      await drag(s.x + 1, s.y, s.x + 201);
      const md = await metrics();
      result.metrics[`sidebar-${vp}`] = md;
      check(Math.abs(md.sidebar - (m0.sidebar + 200)) <= 2 && md.hOverflow <= 0, `${vp} 会话栏拖宽：${m0.sidebar}→${md.sidebar}px，卡片仍 ${md.card}px`);
      await shot(`sidebar-${vp}`);
      const s2 = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(SASH)}); const r=e.getBoundingClientRect(); return {x:r.left,y:r.top+r.height/2}})()`);
      await dblclick(s2.x + 1, s2.y);
      check(Math.abs((await metrics()).sidebar - m0.sidebar) <= 1, `${vp} 双击边界恢复默认 ${m0.sidebar}px`);
    }

    if (!BASELINE) {
      await viewport(2560, 1440);
      // 持久化：选宽档，刷新后仍是宽档
      await pickWidth('wide');
      await c.send('Page.reload'); await sleep(600); await c.close();
      c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
      await viewport(2560, 1440);
      await waitFor('刷新后会话加载', () => c.eval(`typeof sessions!=='undefined' && sessions.has(${JSON.stringify(S1)})`));
      await openSession(S1);
      const mr = await metrics();
      check(mr.mode === 'wide' && mr.card === 1200, `刷新后保持宽档（卡片 ${mr.card}px）`);
      check(await c.eval(`document.querySelector('#card-width-switch [data-card-width="wide"]').getAttribute('aria-pressed')==='true'`), '菜单里宽档处于选中态');
      // 切会话：宽度跟着走
      await openSession(S2);
      check((await metrics()).card === 1200, '切到另一个会话仍是宽档');
      await openSession(S1);

      // 窗口缩放：2560 下把会话栏拖到上限，再缩到 1100 宽，不出横向滚动、主区不被挤没
      const s = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(SASH)}); const r=e.getBoundingClientRect(); return {x:r.left,y:r.top+r.height/2}})()`);
      await drag(s.x + 1, s.y, s.x + 2000);
      const big = await metrics();
      check(big.sidebar === 560, `2560 宽下会话栏可拖到上限 560px（实得 ${big.sidebar}）`);
      await viewport(1100, 800);
      const small = await metrics();
      result.metrics['shrink-1100x800'] = small;
      check(small.sidebar <= 460 && small.hOverflow <= 0 && small.overlay >= 400, `窗口缩到 1100 宽：会话栏让到 ${small.sidebar}px，卡片区 ${small.overlay}px，无横向溢出`);
      await shot('shrink-1100x800');
      await viewport(2560, 1440);
      check((await metrics()).sidebar === 560, '窗口放回 2560 宽，会话栏回到拖过的 560px');
      // 收尾：恢复默认，避免影响别的检查
      const s3 = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(SASH)}); const r=e.getBoundingClientRect(); return {x:r.left,y:r.top+r.height/2}})()`);
      await dblclick(s3.x + 1, s3.y);
      await pickWidth('standard');
      check(await c.eval(`!document.documentElement.hasAttribute('data-card-width')`), '选回标准后不留任何宽度标记（默认布局原样）');
    }
    result.passed = true;
  } catch (e) {
    result.error = String(e.stack || e);
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(OUT, `20261204-m2-card-width-report-${TAG}.json`), JSON.stringify(result, null, 2));
    try { await c?.close(); } catch (_) {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  }
}
main();
