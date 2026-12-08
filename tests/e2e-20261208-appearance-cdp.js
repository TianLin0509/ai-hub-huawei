'use strict';

// 设置 →「字体与大小」真机验收（2026-12-08）：隔离 Hub + 假 CLI，CDP 操作设置页真实控件。
// 1440×900 下：公司外壳与普通外观（运行时撤掉外壳标记模拟）各在 90% / 125% 拍主界面与设置页，
// 检查会话栏、导航栏、标题栏、卡片不横向溢出、不重叠；会话标题调到 11px 后同宽能显示更多字；
// 选界面字体立即生效；关掉 Hub 再开，界面大小、标题字号、字体都保持。
// 用法：node tests/e2e-20261208-appearance-cdp.js   截图目录：APPEARANCE_E2E_OUT（默认 output/appearance-e2e）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const OUT = process.env.APPEARANCE_E2E_OUT || path.resolve(__dirname, '..', 'output', 'appearance-e2e');
const PREFIX = process.env.APPEARANCE_E2E_PREFIX || '20261208-appearance';
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-appearance-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const FIXED_TIME = Date.parse('2026-12-08T06:40:00Z');
const CARD = '.msg-overlay .turn-card:not(.user)';
const TITLES = [
  '下行吞吐回退定界：BLER 目标收紧后 MCS 偏保守的影响分析',
  '小包场景 RB 利用率偏低的原因排查与调度门限建议',
  'SRS 周期拉长后波束赋形增益下降评估',
  '周报整理',
];
const SIDS = TITLES.map((_, i) => `hub-claude-appearance-${i}`);
const ANSWER = [
  '结论：吞吐下降主要来自 MCS 选择偏保守，次要原因是小包场景下 RB 利用率偏低，两者叠加后平均吞吐掉了约 18%。',
  '',
  '1. BLER 目标从 10% 收紧到 5% 以后，OLLA 的偏移量一直往下走，平均 MCS 掉了约 2 阶。',
  '2. 调度器在小包场景下优先保时延，RB 利用率只有 62%，比基线低了 21 个百分点。',
  '',
  '| 指标 | 基线 | 当前 |',
  '| --- | --- | --- |',
  '| 平均 MCS | 19.3 | 17.2 |',
  '| 小区吞吐 | 612 Mbps | 502 Mbps |',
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
function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCli = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  fs.writeFileSync(fakeCli, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetTimeout(() => process.exit(0), 120);\n", 'utf8');
  for (const p of ['claude', 'codex']) fs.writeFileSync(path.join(FAKE_BIN_DIR, `${p}.cmd`), `@echo off\r\n"${process.execPath}" "${fakeCli}" ${p} %*\r\n`, 'utf8');
  for (const d of [WORK_DIR, CODEX_HOME, DATA_DIR]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    providers: { claude: { backend: 'subscription' }, codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: CODEX_HOME }] } },
  }, null, 2), 'utf8');
  const dir = path.join(TEMP_ROOT, 'claude-projects', 'appearance-e2e');
  fs.mkdirSync(dir, { recursive: true });
  const sessions = TITLES.map((title, i) => {
    const cc = `aaaaaaaa-1111-4111-8111-11111111111${i}`;
    const file = path.join(dir, `${cc}.jsonl`);
    const rows = [
      { type: 'user', uuid: 'u1', timestamp: '2026-12-08T06:30:00Z', message: { role: 'user', content: `${title}：帮我看看` } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-12-08T06:32:00Z', message: { role: 'assistant', model: 'claude-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text: ANSWER }] } },
    ];
    fs.writeFileSync(file, rows.map(r => JSON.stringify({ ...r, sessionId: cc, cwd: WORK_DIR })).join('\n') + '\n', 'utf8');
    return { schemaVersion: 1, hubId: SIDS[i], kind: 'claude', title, cwd: WORK_DIR, ccSessionId: cc, transcriptPath: file, lastMessageTime: FIXED_TIME - i * 1000, updatedAt: FIXED_TIME - i * 1000 };
  });
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, sessions, meetings: [], immersiveByMeeting: {} }, null, 2), 'utf8');
}

let c;
const result = { checks: [], shots: [], metrics: {} };
const check = (v, label) => { assert(v, label); result.checks.push(label); console.log('PASS ' + label); };
const sleep = ms => _waitMs(ms);
const settle = () => c.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => r(true), 150))))');
async function viewport(w, h) {
  await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await sleep(400); await settle();
}
async function shot(name) {
  await c.eval(`(()=>{const p=document.getElementById('hub-pid'); if(p) p.style.visibility='hidden';})()`);
  await sleep(200); await settle();
  const file = path.join(OUT, `${PREFIX}-${name}.png`);
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  result.shots.push(file);
  return file;
}
async function openSettings() {
  await c.eval(`window.__hubOpenConfigModal()`);
  await waitFor('设置打开', () => c.eval(`!document.getElementById('config-modal').classList.contains('hidden')`), 10000);
  await c.eval(`window.__hubSettingsTabs.activate('appearance')`);
  await settle();
}
async function closeSettings() {
  await c.eval(`(()=>{const b=document.getElementById('config-close'); if(b) b.click(); else document.getElementById('config-modal').classList.add('hidden');})()`);
  await waitFor('设置关闭', () => c.eval(`document.getElementById('config-modal').classList.contains('hidden')`), 5000);
  await settle();
}
// 在设置页上用真实控件改值（滑块 input、下拉 change），和用户拖动 / 选择走同一个事件。
async function setControl(id, value, event) {
  await c.eval(`(()=>{const e=document.getElementById(${JSON.stringify(id)}); e.value=${JSON.stringify(String(value))}; e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));})()`);
  await settle();
}
async function openSession(id) {
  await c.eval(`selectSession(${JSON.stringify(id)})`);
  await waitFor('回答卡片', () => c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(CARD + ' .turn-body')}); return !!b && b.textContent.includes('BLER')})()`));
  await settle();
}
// 布局体检：各区域不横向溢出、互不重叠，会话标题单行省略且不压到右侧时间。
const layout = () => c.eval(`(()=>{
  const r = sel => { const e=document.querySelector(sel); if(!e) return null; const b=e.getBoundingClientRect(); return b.width>0&&b.height>0?{l:b.left,r:b.right,t:b.top,b:b.bottom,w:b.width,h:b.height}:null; };
  const rail=r('#scene-rail'), side=r('#session-sidebar'), bar=r('#app-toolbar'), card=r(${JSON.stringify(CARD)}), ov=r('.msg-overlay');
  const titles=[...document.querySelectorAll('#session-list .sl-title')].filter(e=>e.getBoundingClientRect().width>0);
  const titleIssues=titles.filter(t=>{const b=t.getBoundingClientRect(); const row=t.closest('.session-item').getBoundingClientRect(); const time=t.closest('.session-item').querySelector('.sl-time'); const tb=time&&time.getBoundingClientRect();
    return b.right>row.right+0.5 || b.bottom>row.bottom+0.5 || (tb&&tb.width>0&&b.right>tb.left+0.5); }).length;
  const navBad=[...document.querySelectorAll('#scene-rail button')].filter(b=>{const x=b.getBoundingClientRect(); return x.width>0 && rail && (x.right>rail.r+1.5||x.left<rail.l-1.5);});
  const navIssues=navBad.length;
  const navDetail=navBad.slice(0,6).map(b=>{const x=b.getBoundingClientRect(); const cs=getComputedStyle(b); return (b.id||b.className)+':'+Math.round(x.left)+'-'+Math.round(x.right)+' vis='+cs.visibility+' op='+cs.opacity+' clip='+!!b.closest('[hidden]');});
  const t0=titles[0];
  return { innerWidth, innerHeight, zoom: require('electron').webFrame.getZoomFactor(), hOverflow: document.documentElement.scrollWidth-innerWidth,
    rail, side, bar, card, ov, titleIssues, navIssues, navDetail, titleCount: titles.length,
    titleFont: t0?parseFloat(getComputedStyle(t0).fontSize):0, titleClient: t0?t0.clientWidth:0, titleScroll: t0?t0.scrollWidth:0,
    sideOverlapsMain: !!(side && ov && side.r > ov.l + 1), cardInside: !!(card && ov && card.l >= ov.l-1 && card.r <= ov.r+1),
    bodyFont: getComputedStyle(document.querySelector('#session-list .sl-title')||document.body).fontFamily };
})()`);
const settingsLayout = () => c.eval(`(()=>{
  const modal=document.querySelector('#config-modal .config-modal-content');
  const view=document.getElementById('config-main-view');
  const m=modal.getBoundingClientRect();
  const fields=['cfg-ui-zoom','cfg-ui-font-family','cfg-session-title-font','cfg-card-font-size','cfg-card-font-family'].map(id=>{const b=document.getElementById(id).getBoundingClientRect(); return {id,shown:b.width>0,inside:b.left>=m.left-1&&b.right<=m.right+1}});
  const bar=document.getElementById('cfg-tabs').getBoundingClientRect();
  const tabsClipped=[...document.querySelectorAll('#cfg-tabs [data-cfg-tab-btn]:not([hidden])')].filter(b=>{const x=b.getBoundingClientRect(); return x.right>bar.right+0.5||x.left<bar.left-0.5||x.bottom>bar.bottom+0.5;}).length;
  return { fields, tabsClipped, viewScroll: Math.max(...[view, view.parentElement, document.querySelector('#config-modal .config-modal-content')].map(e=>e.scrollHeight-e.clientHeight)), modalFits: m.left>=0 && m.right<=innerWidth+1 && m.top>=0 && m.bottom<=innerHeight+1,
    tab: window.__hubSettingsTabs.active, zoomValue: document.getElementById('cfg-ui-zoom-value').textContent };
})()`);

async function launch(label) {
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const hub = await launchIsolatedHub({
    dataDir: DATA_DIR, port: await reservePort(), label,
    extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0', CLAUDE_CONFIG_DIR: path.join(TEMP_ROOT, 'claude'), CODEX_HOME },
  });
  await sleep(1000);
  c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
  await viewport(1440, 900);
  await waitFor('会话加载', () => c.eval(`typeof sessions!=='undefined' && sessions.has(${JSON.stringify(SIDS[0])}) && !!document.querySelector('#session-list .sl-title')`));
  return hub;
}

async function main() {
  writeFixtures();
  fs.mkdirSync(OUT, { recursive: true });
  let hub = null;
  try {
    hub = await launch('appearance-1');
    await openSession(SIDS[0]);
    const base = await layout();
    result.metrics.default = base;
    check(Math.abs(base.zoom - 1) < 0.001, `新用户默认界面大小 100%（实测 ${base.zoom}）`);
    const hwDefaultTitle = base.titleFont;

    // 设置页：新页签、默认值、一屏。
    await openSettings();
    const s0 = await settingsLayout();
    result.metrics.settingsDefault = s0;
    check(s0.tab === 'appearance' && s0.tabsClipped === 0 && s0.fields.every(f => f.shown && f.inside), '「字体与大小」页签：界面大小、界面字体、标题字号、卡片字号与字体都在一页内');
    check(s0.viewScroll <= 0, `100% 下「字体与大小」一屏放下（多出 ${s0.viewScroll}px）`);
    const sliderTitle = await c.eval(`document.getElementById('cfg-session-title-font').value + '|' + document.getElementById('cfg-session-title-font-value').textContent + '|' + displayPresets.sessionTitleFont() + '|' + document.querySelectorAll('#session-list .sl-title').length + '|' + getComputedStyle(document.querySelector('#session-list .sl-title')).fontSize`);
    check(sliderTitle.split('|')[0] === String(hwDefaultTitle), `标题字号滑块默认等于现在的实际字号 ${hwDefaultTitle}px（${sliderTitle}）`);
    await shot('hw-settings-100');

    for (const shell of ['hw', 'public']) {
      if (shell === 'public') {
        // 公开版没有公司外壳：运行时撤掉外壳标记，界面回到普通外观（同一套 CSS 里外壳规则全部以它为前提）。
        await c.eval(`delete document.documentElement.dataset.hwShell`);
        await settle();
      }
      for (const pct of [90, 125, 150]) {
        await openSettings();
        await setControl('cfg-ui-zoom', pct, 'input');
        const s = await settingsLayout();
        result.metrics[`${shell}-settings-${pct}`] = s;
        check(s.zoomValue === `${pct}%` && s.fields.every(f => f.shown && f.inside) && s.modalFits && s.tabsClipped === 0, `${shell} ${pct}%：拖动后立即生效，设置页控件和 9 个页签都不出框`);
        await shot(`${shell}-settings-${pct}`);
        await closeSettings();
        const m = await layout();
        result.metrics[`${shell}-main-${pct}`] = m;
        check(Math.abs(m.zoom - pct / 100) < 0.001, `${shell} ${pct}%：整体缩放 ${m.zoom}`);
        check(m.hOverflow <= 0, `${shell} ${pct}%：无横向溢出（${m.hOverflow}）`);
        if (m.navIssues) await shot(`${shell}-main-${pct}-navcheck`);
        check(m.titleIssues === 0 && m.navIssues === 0, `${shell} ${pct}%：会话标题 ${m.titleCount} 行不截出行、不压时间；导航按钮不出栏`);
        check(!m.sideOverlapsMain && m.cardInside, `${shell} ${pct}%：会话栏与主区不重叠，卡片在主区内`);
        check(m.bar && m.bar.r <= m.innerWidth + 1, `${shell} ${pct}%：标题栏不出窗口`);
        await shot(`${shell}-main-${pct}`);
      }
    }
    // 回到公司外壳、100%，测会话标题字号。
    await c.eval(`document.documentElement.dataset.hwShell='1'`);
    await openSettings();
    await setControl('cfg-ui-zoom', 100, 'input');
    const before = await layout();
    await setControl('cfg-session-title-font', 11, 'input');
    await closeSettings();
    const small = await layout();
    result.metrics.titleBefore = before; result.metrics.title11 = small;
    check(small.titleFont === 11, `会话标题调到 11px 立即生效（实测 ${small.titleFont}px，原 ${before.titleFont}px）`);
    const ratio = (m) => m.titleClient / m.titleScroll;
    check(ratio(small) > ratio(before), `同一宽度显示更多字：长标题可见比例 ${(ratio(before) * 100).toFixed(0)}% → ${(ratio(small) * 100).toFixed(0)}%`);
    await shot('hw-main-title11');

    // 界面字体：选等线（没装就跳过该项），立即生效。
    await openSettings();
    const fonts = await c.eval(`[...document.getElementById('cfg-ui-font-family').options].map(o=>({v:o.value,d:o.disabled,t:o.textContent}))`);
    result.metrics.fonts = fonts;
    const pick = fonts.find(f => f.v === 'dengxian' && !f.d) || fonts.find(f => f.v === 'yahei' && !f.d);
    check(!!pick, `界面字体可选：${fonts.map(f => f.t + (f.d ? '(置灰)' : '')).join('、')}`);
    await setControl('cfg-ui-font-family', pick.v, 'change');
    await closeSettings();
    const f1 = await layout();
    check(/DengXian|YaHei/.test(f1.bodyFont), `选「${pick.t}」后会话栏字体立即变为 ${f1.bodyFont.slice(0, 40)}`);
    await openSettings();
    await setControl('cfg-ui-zoom', 110, 'input');
    await closeSettings();
    await shot('hw-main-font-110');

    // 重新加载整个界面（与重开 Hub 时一样从本机存储读回）：三项都保持。
    await c.send('Page.reload'); await sleep(800); await c.close();
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
    await viewport(1440, 900);
    await waitFor('重载后会话加载', () => c.eval(`typeof sessions!=='undefined' && sessions.has(${JSON.stringify(SIDS[0])}) && !!document.querySelector('#session-list .sl-title')`));
    await settle();
    const after = await layout();
    result.metrics.afterRestart = after;
    check(Math.abs(after.zoom - 1.1) < 0.001, `重载后界面大小保持 110%（${after.zoom}）`);
    check(after.titleFont === 11, `重载后会话标题字号保持 11px（${after.titleFont}）`);
    check(/DengXian|YaHei/.test(after.bodyFont), '重载后界面字体保持');
    // 恢复默认按钮。
    await openSettings();
    for (const k of ['zoomPercent', 'sessionTitleFontSize', 'uiFont']) await c.eval(`document.querySelector('[data-appearance-reset="${k}"]').click()`);
    await settle();
    const reset = await layout();
    check(Math.abs(reset.zoom - 1) < 0.001 && reset.titleFont === hwDefaultTitle && !(await c.eval(`document.documentElement.hasAttribute('data-ui-font')`)), `恢复默认：100%、标题 ${reset.titleFont}px、系统字体`);
    // 显示参数面板与设置页同一份数据。
    const panelZoom = await c.eval(`document.querySelector('[data-display-field="zoomPercent"]').value`);
    check(panelZoom === '100', '「显示参数」面板里的界面大小同步为 100');
    await c.eval(`(()=>{const i=document.querySelector('[data-display-field="zoomPercent"]'); i.value='115'; i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await settle();
    check(await c.eval(`document.getElementById('cfg-ui-zoom').value`) === '115', '在「显示参数」面板拖到 115%，设置页滑块同步');
    result.passed = true;
  } catch (e) {
    result.error = String(e.stack || e);
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(OUT, `${PREFIX}-report.json`), JSON.stringify(result, null, 2));
    try { await c?.close(); } catch (_) {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  }
}
main();
