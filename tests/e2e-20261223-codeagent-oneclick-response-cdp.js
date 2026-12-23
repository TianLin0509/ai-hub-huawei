'use strict';
// #3056 复现：没装 CodeAgent、「下载」文件夹没有安装包时，点各处「一键安装」2 秒内有没有可见变化。
// 隔离 Hub（隐藏窗口、用户目录圈在测试目录里），不放任何账号凭据；不会真的安装、不弹管理员确认：
// 「打开官方下载页」在页面侧换成假函数（只记被调用过），不开真窗口。
// 用法：node tests/e2e-20261223-codeagent-oneclick-response-cdp.js [--no-download-page]
//   --no-download-page：临时把 core/codeagent-upgrade.json 的下载页清空（跑完换回），演「没有下载页地址」。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const NO_PAGE = process.argv.includes('--no-download-page');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const REPO = path.resolve(__dirname, '..');
const CFG = path.join(REPO, 'core', 'codeagent-upgrade.json');
const CFG_SRC = fs.readFileSync(CFG, 'utf8');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// 页面上「这个入口附近」所有可见文字和按钮状态的快照，用来比对点击前后有没有变化。
const SNAP = sel => `(() => { const root = ${sel}; if (!root) return null;
  const btns = [...root.querySelectorAll('button')].filter(b => b.getClientRects().length).map(b => b.textContent.trim() + (b.disabled ? '[x]' : ''));
  return { text: (root.innerText || '').replace(/\\s+/g, ' ').slice(0, 600), btns }; })()`;

(async () => {
  if (NO_PAGE) fs.writeFileSync(CFG, JSON.stringify({ ...JSON.parse(CFG_SRC), downloadPage: '' }, null, 2));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-oneclick-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const R = { noDownloadPage: NO_PAGE, entries: {} };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'ca-oneclick',
      extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0', AI_HUB_CODEAGENT_COMMAND: path.join(root, 'nope', 'codeagent.cmd') } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    const until = async (expr, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await c.eval(expr); if (v) return v; } catch {} await sleep(200); } return null; };
    await until(`typeof ipcRenderer !== 'undefined' && typeof require === 'function'`, 60000);
    // 不开真官方页：页面侧共享安装客户端的 openOfficial 换成假函数
    await c.eval(`(() => { const cl = require(['.', 'codeagent-install-client'].join('/')).sharedClient(ipcRenderer); window.__officialCalls = 0; cl.openOfficial = async () => { window.__officialCalls++; return { ok: true, stub: true }; }; return true; })()`);
    R.installState = await c.eval(`ipcRenderer.invoke('codeagent-install:state')`);

    async function probe(name, open, rootSel, clickSel) {
      const row = {};
      try {
        await c.eval(open);
        row.opened = !!await until(`!!(${rootSel}) && !!(${rootSel}).querySelector(${j(clickSel)})`, 20000);
        if (!row.opened) { row.err = '入口没出现'; return row; }
        await sleep(1500); // 让自动检测先跑完，按钮稳定
        const before = await c.eval(SNAP(rootSel));
        const t0 = Date.now();
        row.clicked = await c.eval(`(() => { const b = (${rootSel}).querySelector(${j(clickSel)}); if (!b || b.disabled) return 'disabled-or-missing:' + (b ? b.textContent.trim() : ''); b.click(); return b.textContent.trim(); })()`);
        let changedAt = null, after = null;
        while (Date.now() - t0 < 2000) {
          after = await c.eval(SNAP(rootSel));
          if (j(after) !== j(before)) { changedAt = Date.now() - t0; break; }
          await sleep(100);
        }
        await sleep(3000);
        row.before = before; row.firstChangeMs = changedAt; row.after5s = await c.eval(SNAP(rootSel));
        row.officialCalls = await c.eval('window.__officialCalls');
        try { const out = path.join(REPO, 'artifacts', '20261223-ca-oneclick'); fs.mkdirSync(out, { recursive: true });
          fs.writeFileSync(path.join(out, `20261223-${name}${NO_PAGE ? '-nopage' : ''}-after.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch {}
      } catch (e) { row.err = String(e.message || e).slice(0, 200); }
      return row;
    }

    // 1) 安装说明框（Token 页、欢迎页、头像页等都打开它）
    R.entries.guide = await probe('guide',
      `(() => { require(['.', 'codeagent-setup'].join('/')).createCodeAgentSetup({ document, ipcRenderer }).showGuide(); return true; })()`,
      `document.querySelector('#codeagent-install-guide')`, '[data-setup="install"]');
    await c.eval(`document.querySelector('#codeagent-install-guide')?.close(); true`);
    // 2) Token 页「未检测到 CodeAgent」提示条里的一键安装
    R.entries.token = await probe('token',
      `(() => { window.__hubTokenOpen && window.__hubTokenOpen('codeagent'); return true; })()`,
      `document.querySelector('#codeagent-accounts-page')`, '[data-ca="install-oneclick"]');
  } catch (e) { R.fatal = String(e.message || e).slice(0, 300); }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch {}
    if (NO_PAGE) fs.writeFileSync(CFG, CFG_SRC);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  console.log('ONECLICK_DIGEST ' + j(R));
})();
