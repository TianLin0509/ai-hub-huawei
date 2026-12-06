'use strict';
// 会话栏「助理」页签改版（2026-12-06）实测与截图：隔离 Hub、隐藏窗口、无头 CDP，不碰生产数据。
//   夹具：公司助理常驻会话 + 3 个功能会话（PPT 找页、公司 AI、分身），其中 PPT 找页上次被「查看后台」跳过、记着停在后台；
//   检查：助理页签第一行是公司助理，下面列出功能会话；不再有待办、最近提问；点开功能会话 / 公司助理默认是卡片视图；
//   1440×900 下助理页签不出现纵向滚动；全新用户只有公司助理一行加白话说明；左侧栏助理页截图。
// 用法：node tests/e2e-sidebar-assistant-tab-cdp.js [--out <目录>] [--phase before|after]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const OUT = path.resolve(arg('--out', path.join(REPO, 'artifacts', '20261206-assistant-tab')));
const PHASE = arg('--phase', 'after');

const FIXTURE = `(() => {
  const NOW = Date.now(), MIN = 60000;
  const running = at => ({ state: 'running', confidence: 'authoritative', source: 'hook', startedAt: at, observedAt: NOW - MIN });
  const list = [
    { id: 'fx-resident', purpose: 'company-assistant', title: '助理问答 · 今天有什么会', status: 'idle', lastCompletedAt: NOW - 30 * MIN, lastMessageTime: NOW - 30 * MIN },
    { id: 'fx-ppt', purpose: 'company-assistant', title: 'PPT 找页 · SRS 信道估计', status: 'idle', lastCompletedAt: NOW - 50 * MIN, lastMessageTime: NOW - 50 * MIN },
    { id: 'fx-ai', purpose: 'company-ai', title: '公司 AI · 周报摘要', status: 'running', runtimeTruth: running(NOW - 3 * MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-avatar', purpose: 'avatar-agent', title: '分身 · 产品经理', status: 'idle', lastCompletedAt: NOW - 2 * 60 * MIN, lastMessageTime: NOW - 2 * 60 * MIN },
    { id: 'fx-mine', title: '我自己的会话', status: 'idle', lastMessageTime: NOW - 10 * MIN },
  ];
  for (const s of list) sessions.set(s.id, { kind: 'codeagent', createdAt: NOW - 5 * 60 * MIN, ...s });
  renderSessionSurfacesNow();
  return true;
})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-assistant-tab-'));
  const report = { phase: PHASE, root, checks: [], shots: [], rendererErrors: [], startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'assistant-tab',
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    const until = async (expr, label, timeout = 30000) => { let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); } throw Error('Timeout ' + label + (last ? ': ' + last : '')); };
    await until('!!(window.__hubSidebarV3 && document.getElementById("hub-system-footer"))', 'sidebar v3 ready', 60000);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(2500);
    const shot = async name => { await sleep(700); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.shots.push(f); };
    const tabText = () => c.eval(`(() => { const sb = document.getElementById('session-sidebar'); return [...sb.querySelectorAll('#sidebar-assistant, #session-list')].filter(e => e.getClientRects().length).map(e => e.innerText).join('\\n'); })()`);
    const noVScroll = () => c.eval(`(() => { const out = []; for (const e of document.querySelectorAll('#session-sidebar, #session-sidebar *')) { if (!e.getClientRects().length) continue; const st = getComputedStyle(e); if (/(auto|scroll)/.test(st.overflowY) && e.scrollHeight > e.clientHeight + 1) out.push((e.id || e.className) + ':' + e.scrollHeight + '/' + e.clientHeight); } return JSON.stringify(out); })()`);

    // 1) 全新用户：还没有任何功能会话
    await c.eval(`window.__hubSidebarV3.setTab('assistant')`); await sleep(1200);
    const fresh = await tabText();
    report.freshText = fresh;
    if (PHASE === 'after') {
      check('全新用户：助理页签有公司助理一行', /公司助理/.test(fresh), fresh.slice(0, 200));
      check('全新用户：白话说明功能会话会出现在这里', /其他功能走卡片或终端时，会话会出现在这里/.test(fresh), fresh.slice(0, 200));
    }
    await shot(`20261206-会话栏助理页签-${PHASE}-全新用户.png`);

    // 2) 造功能会话
    await c.eval(FIXTURE); await sleep(1200);
    await c.eval(`window.__hubSidebarV3.setTab('assistant')`); await sleep(1000);
    const text = await tabText();
    report.tabText = text;
    await shot(`20261206-会话栏助理页签-${PHASE}-有功能会话.png`);
    if (PHASE === 'after') {
      const order = await c.eval(`JSON.stringify([...document.querySelectorAll('#session-list .sidebar-bg-section [data-session-id]')].filter(e => e.getClientRects().length).map(e => e.dataset.sessionId))`);
      const ids = JSON.parse(order);
      check('第一行是公司助理会话', ids[0] === 'fx-resident', order);
      check('列出 3 个功能会话', ['fx-ppt', 'fx-ai', 'fx-avatar'].every(id => ids.includes(id)), order);
      check('普通会话不出现在助理页签', !ids.includes('fx-mine'), order);
      check('不再列待办、最近提问', !/待办|最近提问/.test(text), text.slice(0, 300));
      check('行标题是「功能名 · 简述」', /PPT 找页 · SRS 信道估计/.test(text) && /公司 AI · 周报摘要/.test(text), '');
      check('1440×900 下侧栏无纵向滚动', (await noVScroll()) === '[]', await noVScroll());
      const sessTab = await c.eval(`(() => { window.__hubSidebarV3.setTab('session'); return JSON.stringify([...document.querySelectorAll('#session-list [data-session-id]')].filter(e => e.getClientRects().length).map(e => e.dataset.sessionId)); })()`);
      check('会话页签照旧：普通会话在，功能会话不在', JSON.parse(sessTab).includes('fx-mine') && !JSON.parse(sessTab).includes('fx-ppt'), sessTab);
      await c.eval(`window.__hubSidebarV3.setTab('assistant')`); await sleep(600);
    }

    // 3) 点开功能会话：默认卡片视图。先按真实路径「查看后台」跳过去一次（这一步会记一笔停在后台），切走再点回来
    const viaBackstage = async id => {
      const r = await c.eval(`(async () => JSON.stringify(await window.__hubOpenBackstage(${JSON.stringify(id)})))()`, { awaitPromise: true }).catch(e => String(e.message));
      await sleep(1200);
      const pty = await c.eval(`!document.getElementById('terminal-panel')?.classList.contains('card-view-active')`);
      await c.eval(`document.querySelector('#session-list [data-session-id="fx-mine"]')?.click()`); await sleep(1000);
      await c.eval(`window.__hubSidebarV3.setTab('assistant')`); await sleep(500);
      return { r, pty };
    };
    report.backstageJumps = { ppt: await viaBackstage('fx-ppt'), resident: await viaBackstage('fx-resident') };
    const openAndView = async id => {
      await c.eval(`[...document.querySelectorAll('#session-list [data-session-id="${id}"]')].find(e => e.getClientRects().length)?.click()`);
      await sleep(1500);
      return c.eval(`JSON.stringify({ active: document.querySelector('#session-list [data-session-id="${id}"]')?.classList.contains('selected') || false, card: document.getElementById('terminal-panel')?.classList.contains('card-view-active') || false })`);
    };
    const ppt = JSON.parse(await openAndView('fx-ppt'));
    report.pptView = ppt;
    if (PHASE === 'after') check('点开 PPT 找页会话（上次停在后台）→ 卡片视图', ppt.card, JSON.stringify(ppt));
    const ai = JSON.parse(await openAndView('fx-ai'));
    if (PHASE === 'after') check('点开公司 AI 会话 → 卡片视图', ai.card, JSON.stringify(ai));
    const res = JSON.parse(await openAndView('fx-resident'));
    report.residentView = res;
    if (PHASE === 'after') check('点开公司助理会话（上次停在后台）→ 卡片视图', res.card, JSON.stringify(res));
    await shot(`20261206-会话栏助理页签-${PHASE}-点开助理会话.png`);

    // 4) 功能会话多到一屏放不下：分页，侧栏仍不出纵向滚动
    if (PHASE === 'after') {
      check('第一行显示成「公司助理 · 问题」', /公司助理 · 今天有什么会/.test(await tabText()));
      await c.eval(`(() => { const NOW = Date.now(); for (let i = 0; i < 16; i++) sessions.set('fx-many-' + i, { id: 'fx-many-' + i, kind: 'codeagent', purpose: 'company-ai', title: '公司 AI · 批量任务 ' + i, status: 'idle', createdAt: NOW - 9e6, lastCompletedAt: NOW - (i + 3) * 6e5, lastMessageTime: NOW - (i + 3) * 6e5 }); renderSessionSurfacesNow(); return true; })()`);
      await c.eval(`window.__hubSidebarV3.setTab('assistant')`); await sleep(1000);
      const pager = await c.eval(`document.querySelector('#session-list .sidebar-feature-pager')?.innerText || ''`);
      check('功能会话超过一屏时分页', /1 \/ 3/.test(pager), pager);
      check('分页后 1440×900 下侧栏仍无纵向滚动', (await noVScroll()) === '[]', await noVScroll());
      await shot(`20261206-会话栏助理页签-${PHASE}-分页.png`);
      await c.eval(`document.querySelector('#session-list .sidebar-feature-pager [data-feature-page="1"]').click()`); await sleep(600);
      const pager2 = await c.eval(`document.querySelector('#session-list .sidebar-feature-pager')?.innerText || ''`);
      check('点下一页立即翻到第 2 页', /2 \/ 3/.test(pager2), pager2);
    }

    // 5) 左侧栏助理页
    await c.eval(`document.getElementById('btn-company-assistant')?.click()`); await sleep(2500);
    await shot(`20261206-左侧栏助理页-${PHASE}.png`);
    if (PHASE === 'after') check('页面无脚本报错', report.rendererErrors.length === 0, report.rendererErrors.slice(0, 3).join(' | '));
  } catch (error) {
    check('脚本跑完', false, error.stack || String(error));
  } finally {
    try { c && c.ws.close(); } catch { /* closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(OUT, `20261206-助理页签-实测-${PHASE}.json`), JSON.stringify(report, null, 1));
  }
  const failed = report.checks.filter(x => !x.ok);
  console.log(`[assistant-tab] ${PHASE} ${report.checks.length - failed.length}/${report.checks.length} 通过；截图 ${report.shots.length} 张 → ${OUT}`);
  if (failed.length) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
