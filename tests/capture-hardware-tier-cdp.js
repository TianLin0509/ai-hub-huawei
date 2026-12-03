'use strict';
// 按电脑配置分档真实界面验收（隔离 Hub、后台窗口、1440×900）：
//   A. 老用户升级（预置 state.json + 升级提示还挂着）+ AI_HUB_HW_TIER=standard：启动即自动开低开销模式，
//      右下角提示「已按本机配置（…）开启省资源模式」；设置「资源与后台」顶行显示「本机档位：标准（…）· 测试指定」、一屏放下；
//      点「恢复原样」→ 模式关、记为已表态，重开不再自动开。
//   B. 同样的老用户、不指定档位（隔离实例按高配 = 现状）：不自动开、不弹档位提示（默认行为零变化）；
//      在设置里把档位改成「标准」→ 即时生效：模式开、顶行变「标准 · 手动」、保活下拉出现。
// 截图写到 HUB_CAPTURE_DIR（默认系统临时目录），不进仓库。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function until(label, read, ms = 45000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await read().catch(() => null); if (v) return v; await wait(250); } throw Error('Timeout: ' + label); }
const outDir = process.env.HUB_CAPTURE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-tier-shots-'));

function seedUpgradeUser(data) {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ version: 1, sessions: [] }));
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ lowOverhead: false, lowOverheadHint: true, lowOverheadVersion: 1, rooms: true, searchIndex: true }));
}
async function launch(root, label, extraEnv = {}) {
  const data = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(path.join(data, 'optional-features.json'))) seedUpgradeUser(data);
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, extraEnv: {
    CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: home, HOME: home, USERPROFILE: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_FRESH_INSTALL: '1', ...extraEnv } });
  const c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
  await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('renderer ready', () => c.eval('typeof sessions!=="undefined" && !!window.__hubBackgroundFeatures && !!window.__optionalFeatures'), 60000);
  return { hub, c, data };
}
async function shot(c, name) {
  const file = path.join(outDir, `20261203-档位-${name}.png`);
  fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  console.log('  📷 ' + file);
  return file;
}
async function clickSel(c, sel) {
  const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw Error('missing '+${JSON.stringify(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
}
const readFeatures = data => JSON.parse(fs.readFileSync(path.join(data, 'optional-features.json'), 'utf8'));
async function openSettings(c) {
  await c.eval(`window.__hubBackgroundFeatures.open()`);
  await until('资源与后台页显示', () => c.eval(`(()=>{const s=document.getElementById('cfg-background-section');return !!s&&s.offsetParent!==null&&!!s.querySelector('.bg-tier')})()`));
  await wait(800);
  return c.eval(`(()=>{const s=document.getElementById('cfg-background-section');
    const box=[...document.querySelectorAll('#config-modal *')].filter(e=>e.scrollHeight>e.clientHeight+2&&['auto','scroll'].includes(getComputedStyle(e).overflowY)).map(e=>({id:e.id,cls:String(e.className),sh:e.scrollHeight,ch:e.clientHeight}));
    const sel=s.querySelector('select[data-bg="tier-pick"]');
    return {tier:s.querySelector('.bg-tier').innerText.replace(/\\s+/g,' '),mode:s.querySelector('input[data-bg="mode"]').checked,keep:!!s.querySelector('select[data-bg="keep"]'),
      pick:sel&&sel.value,locked:!!(sel&&sel.disabled),scrollers:box}})()`);
}

(async () => {
  const ok = (cond, label, detail) => { assert.ok(cond, label + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); console.log('  ✓ ' + label); };
  let run = null;
  try {
    console.log('A. 老用户升级 + 标准档（AI_HUB_HW_TIER=standard）');
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-tier-a-'));
    run = await launch(rootA, 'hw-tier-a', { AI_HUB_HW_TIER: 'standard' });
    let { c } = run;
    let stored = readFeatures(run.data);
    ok(stored.lowOverhead === true && stored.tierNotice && stored.tierNotice.tier === 'standard', '启动即按档位自动开低开销模式，并记下待提示', stored);
    ok(stored.rooms === true && stored.searchIndex === true, '自动开只开模式，不动用户开着的后台功能', stored);
    const bar = await until('右下角档位提示条', () => c.eval(`(()=>{const b=document.querySelector('.bg-hint-bar[data-bg-tier-notice]');return b?b.innerText.replace(/\\s+/g,' '):null})()`), 30000);
    ok(/已按本机配置（\d+ GB · \d+ 核）开启省资源模式/.test(bar) && /恢复原样/.test(bar), '提示条文字与「恢复原样」按钮', bar);
    await shot(c, 'A1-升级用户提示条');
    const page = await openSettings(c);
    ok(/本机档位：\s*标准（\d+ GB · \d+ 核/.test(page.tier) && /测试指定/.test(page.tier), '设置顶行显示档位与来源', page.tier);
    ok(page.mode === true && page.keep === true && page.locked === true, '模式开、保活下拉在；环境变量强制时下拉锁定', page);
    ok(page.scrollers.length === 0, '1440×900 下设置页无纵向滚动', page.scrollers);
    await shot(c, 'A2-设置顶行标准档');
    await c.eval(`document.getElementById('config-modal')?.classList.add('hidden')`);
    await clickSel(c, '.bg-hint-bar[data-bg-tier-notice] [data-bg-tier="restore"]');
    const after = await until('恢复完成', () => c.eval(`(()=>{const b=document.querySelector('.bg-hint-bar[data-bg-tier-notice]');return b&&/已恢复原样/.test(b.innerText)?b.innerText:null})()`), 10000);
    ok(true, '点「恢复原样」后提示条变为结果说明：' + after.trim());
    await shot(c, 'A3-恢复原样后');
    stored = readFeatures(run.data);
    ok(stored.lowOverhead === false && stored.lowOverheadUserSet === true && !stored.tierNotice, '恢复原样：模式关、记为已表态', stored);
    await gracefulQuit(run.hub); run = null;
    run = await launch(rootA, 'hw-tier-a2', { AI_HUB_HW_TIER: 'standard' });
    c = run.c;
    await wait(10000);
    stored = readFeatures(run.data);
    const bar2 = await c.eval(`!!document.querySelector('.bg-hint-bar[data-bg-tier-notice]')`);
    ok(stored.lowOverhead === false && !bar2, '重开后不再自动开、不再提示', { stored, bar2 });
    await gracefulQuit(run.hub); run = null;

    console.log('B. 同样的老用户，不指定档位（隔离实例按高配 = 现状）→ 设置里手动改成标准');
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-tier-b-'));
    run = await launch(rootB, 'hw-tier-b', {});
    c = run.c;
    stored = readFeatures(run.data);
    ok(stored.lowOverhead === false && stored.lowOverheadHint === true && !stored.tierNotice, '高配档：不自动开、升级提示照旧（默认行为零变化）', stored);
    const pageB = await openSettings(c);
    ok(/本机档位：\s*高配/.test(pageB.tier) && pageB.mode === false && pageB.pick === 'auto' && !pageB.locked, '顶行「高配 · 自动」，下拉可改', pageB);
    await shot(c, 'B1-高配自动');
    // 下拉改成「标准」：用真实 change 事件。
    await c.eval(`(()=>{const s=document.querySelector('select[data-bg="tier-pick"]');s.value='standard';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    const pageB2 = await until('改档生效', () => c.eval(`(()=>{const s=document.getElementById('cfg-background-section');const t=s.querySelector('.bg-tier').innerText.replace(/\\s+/g,' ');
      return /标准/.test(t)&&/手动/.test(t)&&s.querySelector('input[data-bg="mode"]').checked?{tier:t,keep:!!s.querySelector('select[data-bg="keep"]')}:null})()`), 10000);
    ok(pageB2.keep, '改成标准即时生效：顶行「标准 · 手动」、模式开、保活下拉出现', pageB2);
    stored = readFeatures(run.data);
    ok(stored.perfTier === 'standard' && stored.lowOverhead === true, '档位与模式落盘', stored);
    const lo = await c.eval(`window.__hubLowOverhead.tierPolicy()`);
    ok(lo && lo.tier === 'standard' && lo.scrollback === 3000 && lo.codeFoldLines === 30, '界面拿到标准档策略（回滚 3000、代码块 30 行折叠）', lo);
    await shot(c, 'B2-手动改成标准');
    console.log('\n截图目录：' + outDir);
  } finally {
    if (run) await gracefulQuit(run.hub).catch(() => {});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
