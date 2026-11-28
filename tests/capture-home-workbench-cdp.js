'use strict';
// 主页 v3（2026-11-28）实测与截图：隔离 Hub、隐藏窗口、无头 CDP，不连真模型、不碰生产数据。
//   1. 没连 AI（PATH 里只有一个假的 claude、没配 key）：两张卡下方一行「还没连上 AI · 去连接 ›」，点开就地粘 key，
//      保存（假网关验证）后这一行消失；
//   2. 点「新建会话」打开现有启动中心，点「新建 AI 群聊」打开群聊页；
//   3. 背景随主题换浅/深；主题菜单「主页背景」面板里换一张立即生效，重启 Hub 后保持；
//   4. noai / new / busy × codex、dark × 1440×900、1024×768 截图，加面板一张；主页不出纵向滚动、人物脸不被卡片挡。
// 用法：node tests/capture-home-workbench-cdp.js [--out <目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { startFakeAscend } = require('./helpers/fake-ascend-gateway');
const FIXTURE_KEY = 'fixture-home-workbench-key-0001';
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }];
const THEMES = ['codex', 'dark'];
const STAMP = '20261128';

function outDir() {
  const i = process.argv.indexOf('--out');
  return path.resolve(i > 0 && process.argv[i + 1] ? process.argv[i + 1] : path.join(REPO, 'artifacts', `${STAMP}-home-v3-m3`));
}

// 有会话态夹具：2 等你 + 3 运行 + 2 刚完成未读（会话侧栏里看得到）。
const FIXTURE = `(() => {
  const NOW = Date.now(), MIN = 60000;
  const waiting = at => ({ state: 'waiting', confidence: 'authoritative', source: 'hook', observedAt: at });
  const running = (startedAt, at) => ({ state: 'running', confidence: 'authoritative', source: 'hook', startedAt, observedAt: at });
  const list = [
    { id: 'fx-w1', title: 'SR 信道对齐方案评审', cwd: 'D:\\\\AIWork\\\\chan-sim', runtimeTruth: waiting(NOW - 3 * MIN), lastMessageTime: NOW - 3 * MIN },
    { id: 'fx-w2', title: 'PDCCH 盲检优化', cwd: 'D:\\\\AIWork\\\\l2-sched', runtimeTruth: waiting(NOW - 12 * MIN), lastMessageTime: NOW - 12 * MIN },
    { id: 'fx-r1', title: '回归测试与对齐报告', cwd: 'D:\\\\AIWork\\\\hub', runtimeTruth: running(NOW - 42 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-r2', title: '写周报', cwd: 'D:\\\\AIWork\\\\notes', runtimeTruth: running(NOW - 5 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-r3', title: '整理外场日志', cwd: 'D:\\\\AIWork\\\\trace', runtimeTruth: running(NOW - 90 * MIN, NOW - 2 * MIN), lastMessageTime: NOW - 2 * MIN },
    { id: 'fx-d1', title: '速率回退定界', cwd: 'D:\\\\AIWork\\\\celldt', status: 'idle', unreadCount: 1, lastMessageTime: NOW - 20 * MIN },
    { id: 'fx-d2', title: '生成 SINR 对比图', cwd: 'D:\\\\AIWork\\\\plot', status: 'idle', unreadCount: 2, lastMessageTime: NOW - 30 * MIN },
  ];
  for (const s of list) sessions.set(s.id, { kind: 'claude', status: 'running', createdAt: NOW - 3600000, ...s });
  renderSessionSurfacesNow();
  return sessions.size;
})()`;

async function main() {
  const out = outDir();
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-home-v3-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), bin = path.join(root, 'bin');
  for (const dir of [home, data, bin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  // 只放一个「装了 Claude Code」的假命令：没有 CodeAgent、没配 key，正是「还没连上 AI」的样子。
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\necho 2.1.0 (Claude Code)\r\n');
  const gw = await startFakeAscend({ key: FIXTURE_KEY });
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [bin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  const report = { root, checks: [], shots: [], scroll: {}, faceClear: {}, rendererErrors: [], startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  let hub, c;
  const launch = async label => {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label, extraEnv: env });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
  };
  const until = async (expr, label, timeout = 30000) => {
    let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
    throw Error('Timeout ' + label + (last ? ': ' + last : ''));
  };
  const mouse = async xy => { for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy }); };
  const click = async selector => mouse(await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return r.width&&r.height&&(h===e||e.contains(h))?{x,y}:null})()`, 'click ' + selector));
  const viewport = async ({ width, height }) => { await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }); await sleep(450); };
  const shot = async name => {
    await sleep(400);
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `${STAMP}-主页v3-${name}-m3.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  };
  // 主页区域纵向溢出；人物位置（按清单里的 position 横坐标）是否落在卡片右边之外。
  const measure = () => c.eval(`(()=>{const r=document.getElementById('empty-state');const layer=document.querySelector('.home-bg-layer').getBoundingClientRect();
    const pos=getComputedStyle(document.getElementById('empty-state')).getPropertyValue('--home-bg-position').trim();const fx=parseFloat(pos)||78;
    const cards=document.querySelector('.home-welcome-portals').getBoundingClientRect();
    return {overflow:Math.max(0,r.scrollHeight-r.clientHeight),faceX:Math.round(layer.left+layer.width*fx/100),cardsRight:Math.round(cards.right)}})()`);
  const launchOpen = `(()=>{const m=document.getElementById('new-session-menu');return !!m&&m.style.display!=='none'&&m.getBoundingClientRect().width>0})()`;
  const series = async state => {
    for (const theme of THEMES) {
      await c.eval(`themeController.setTheme(${JSON.stringify(theme)})`);
      for (const vp of VIEWPORTS) {
        await viewport(vp);
        const m = await measure();
        report.scroll[`${state}-${theme}-${vp.width}`] = m.overflow;
        report.faceClear[`${state}-${theme}-${vp.width}`] = m;
        await shot(`${state}-${theme}-${vp.width}x${vp.height}`);
      }
    }
    await viewport(VIEWPORTS[0]);
  };
  try {
    await launch('home-v3-m3');
    await until('typeof selectSession === "function" && !!window.LaunchCenter && typeof themeController === "object" && !!window.__homeBackground', 'renderer ready', 60000);
    await c.eval('escapeToHome()');
    await until('document.getElementById("home-create-session")?.getBoundingClientRect().width > 0', 'home visible');
    await viewport(VIEWPORTS[0]);

    // 1. 没连 AI
    await until('!!document.getElementById("home-connect-hint")', '还没连上 AI 行', 30000);
    check('没连 AI：两张卡下方出一行「还没连上 AI · 去连接 ›」，平时不带输入框', await c.eval(`(()=>{const h=document.getElementById('home-connect-hint');return /还没连上 AI/.test(h.textContent)&&/去连接/.test(h.textContent)&&!h.querySelector('.home-connect-key')})()`));
    check('主页只剩背景 + 问候 + 两张大卡：无清单、状态行、示例、体检/新版本行', await c.eval(`!document.querySelector('#home-worklist,#home-status-line,#home-starter') && !document.getElementById('env-check-hint')?.getClientRects().length && !document.getElementById('whats-new-banner')?.getClientRects().length && document.querySelectorAll('.home-entry').length===2`));
    check('默认背景是 p4，浅色主题用白天版', await c.eval(`document.getElementById('empty-state').dataset.homeBgId==='ai-p4' && /ai-p4-light\\.jpg/.test(document.getElementById('empty-state').style.getPropertyValue('--home-bg-image'))`));
    await series('noai');
    await c.eval('themeController.setTheme("codex")');
    await click('#home-connect-hint [data-home-connect="expand"]');
    check('点「去连接」就地展开粘 key 输入框', await until(`!!document.querySelector('#home-connect-hint .home-connect-key')`, 'expanded', 5000).catch(() => false));
    await shot('noai-展开粘key-codex-1440x900');

    // 2. 两张卡
    await click('#home-create-session');
    check('点「新建会话」打开现有启动中心', await until(launchOpen, 'launch center', 10000).catch(() => false));
    await c.eval('window.LaunchCenter.close()');
    await until(`!${launchOpen}`, 'launch center closed', 5000);
    await click('#home-create-group');
    check('点「新建 AI 群聊」打开启动中心群聊页', await until(`${launchOpen} && document.querySelector('[data-launch-panel="group"]')?.hidden === false`, 'group panel', 10000).catch(() => false));
    await c.eval('window.LaunchCenter.close()');
    await until(`!${launchOpen}`, 'launch center closed', 5000);

    // 粘 key → 提示行消失
    await click('#home-connect-hint .home-connect-key');
    await c.send('Input.insertText', { text: FIXTURE_KEY });
    await click('#home-connect-hint .home-connect-save');
    const gone = await until('!document.getElementById("home-connect-hint")', 'hint gone', 30000).then(() => true).catch(async () => c.eval(`document.getElementById('home-connect-hint')?.textContent || ''`));
    check('连上 AI 后「还没连上 AI」那一行消失', gone === true, gone === true ? '' : String(gone));
    await series('new');

    // 3. 背景随主题、面板换背景
    await c.eval('themeController.setTheme("dark")');
    check('切到深色主题，背景换成夜景版', await until(`/ai-p4-dark\\.jpg/.test(document.getElementById('empty-state').style.getPropertyValue('--home-bg-image'))`, 'dark bg', 5000).catch(() => false));
    await c.eval('themeController.setTheme("codex")');
    check('切回浅色主题，背景换回白天版', await until(`/ai-p4-light\\.jpg/.test(document.getElementById('empty-state').style.getPropertyValue('--home-bg-image'))`, 'light bg', 5000).catch(() => false));
    await click('#btn-theme');
    await click('#options-home-bg');
    check('主题菜单「主页背景」打开背景面板（三个页签）', await until(`(()=>{const p=document.getElementById('home-bg-panel');return p&&!p.hidden&&p.querySelectorAll('[data-hbg-tab]').length===3})()`, 'panel', 5000).catch(() => false));
    await shot('主题背景面板-codex-1440x900');
    await click('#home-bg-panel [data-hbg-tab="cn"]');
    await click('#home-bg-panel [data-hbg-pick="cn-2"]');
    check('面板里换成「月下持剑 · 淡墨」立即生效', await until(`/cn-2-light\\.jpg/.test(document.getElementById('empty-state').style.getPropertyValue('--home-bg-image'))`, 'cn-2', 5000).catch(() => false));
    await shot('主题背景面板-换中国风-codex-1440x900');
    await click('#home-bg-panel [data-hbg="close"]');

    // 4. 有会话态
    await c.eval('window.__homeBackground.select("ai-p4")');
    await c.eval(FIXTURE);
    await c.eval('escapeToHome()');
    await series('busy');
    await c.eval('window.__homeBackground.select("cn-2")');

    for (const [key, value] of Object.entries(report.scroll)) check(`主页不出纵向滚动 ${key}`, value === 0, `多出 ${value}px`);
    for (const [key, m] of Object.entries(report.faceClear)) check(`人物不被卡片挡 ${key}`, m.faceX > m.cardsRight + 40, `人物约 x=${m.faceX}，卡片右缘 x=${m.cardsRight}`);
    check('渲染进程没有未捕获异常', report.rendererErrors.length === 0, report.rendererErrors.slice(0, 3).join(' | '));

    // 5. 重启后保持
    try { await c.close(); } catch { /* closed */ }
    await gracefulQuit(hub);
    hub = null;
    await launch('home-v3-m3-restart');
    await until('!!window.__homeBackground', 'renderer ready after restart', 60000);
    check('重启 Hub 后背景选择保持（cn-2）', await until(`window.__homeBackground.current().id==='cn-2'`, 'kept', 10000).catch(async () => c.eval('JSON.stringify(window.__homeBackground.current())')) === true);
  } catch (error) {
    report.error = error.stack || String(error);
    console.error(error);
  } finally {
    fs.writeFileSync(path.join(out, `${STAMP}-主页v3-实测报告-m3.json`), JSON.stringify(report, null, 2));
    try { await c?.close?.(); } catch { /* closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    await gw.close();
  }
  const failed = report.checks.filter(x => !x.ok).length + (report.error ? 1 : 0);
  console.log(`\n${report.checks.length - report.checks.filter(x => !x.ok).length}/${report.checks.length} 通过；截图 ${report.shots.length} 张 → ${out}`);
  process.exitCode = failed ? 1 : 0;
}

main();
