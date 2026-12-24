'use strict';
// CodeAgent 版本过旧弹窗的「一键升级」真实界面（2026-12-02 同事反馈「点完成卡住」）：
// 升级中按钮立刻变「升级中…」并显示已用时间、可「放到后台」；成功后「完成」直接关窗，不再重跑升级；失败后变「重试」。
// 升级本身用假客户端代替（不真跑 codeagent update），其余是隔离数据目录里的真实 Hub 页面。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'codeagent-upgrade-notice-shots'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const root = process.env.AI_HUB_PROD_ROOT;
const exe = root ? { executablePath: path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe') } : {};

// 假升级：start() 依次推两条进度，ms 毫秒后给终态；记下被调用的次数。
const fakeClient = (final, ms) => `(() => {
  const mod = require(['.', 'codeagent-install-client'].join('/'));  // 拼出来：在页面里按 renderer 目录解析
  const listeners = new Set();
  window.__fakeStarts = 0;
  const client = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, async start() {
    window.__fakeStarts++;
    setTimeout(() => listeners.forEach(fn => fn({ phase: 'upgrading', message: '正在升级 CodeAgent…' })), 300);
    await new Promise(r => setTimeout(r, ${ms}));
    return ${JSON.stringify(final)};
  } };
  mod.sharedClient = () => client;
  return true;
})()`;
const state = `JSON.stringify((() => { const d = document.getElementById('codeagent-version-notice'); if (!d) return { open: false, starts: window.__fakeStarts };
  const btn = v => d.querySelector('[data-cav="' + v + '"]');
  return { open: d.open, starts: window.__fakeStarts, msg: d.querySelector('[data-cav-msg]').textContent,
    buttons: [...d.querySelectorAll('.cav-foot [data-cav]')].filter(b => !b.hidden).map(b => b.dataset.cav + ':' + b.textContent + (b.disabled ? ':disabled' : '')) }; })())`;

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-notice-')), data = path.join(base, 'data'), home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'ca-notice', extraEnv: { HOME: home, USERPROFILE: home, ...(root ? { NODE_PATH: path.join(root, 'node_modules') } : {}) }, ...exe });
  try {
    const cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(150); } throw new Error('等待超时：' + what); };
    const read = async () => JSON.parse(await cdp.eval(state));
    const shot = async name => { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, name), Buffer.from((r.result || r).data, 'base64')); };
    await until('!!window.__codeagentVersionNotice', '弹窗模块加载');
    // 关闭事件晚一拍才移除旧弹窗：先等它移除再打开，否则刚打开的会被一起移除。
    const open = `(async () => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); while (document.getElementById('codeagent-version-notice')) await new Promise(r => setTimeout(r, 20)); document.getElementById('first-run-prep')?.remove(); window.__codeagentVersionNotice.show({ version: '1.2605.05.01', min: '1.2615.02.01', downloadPage: 'https://example.invalid/page' }); return true; })()`;

    // 1. 成功路径
    await cdp.eval(fakeClient({ phase: 'done', version: '1.2615.02.06', message: 'CodeAgent 升级完成 v1.2615.02.06（原来 v1.2605.05.01）。新建会话即可使用' }, 2600));
    await cdp.eval(open);
    await cdp.eval(`document.querySelector('[data-cav="upgrade"]').click(), true`);
    await sleep(120);
    let s = await read();
    console.log('点下后', JSON.stringify(s));
    assert.ok(s.buttons.includes('upgrade:升级中…:disabled'), '点下立刻变「升级中…」');
    assert.ok(s.buttons.includes('background:放到后台'), '进行中可放到后台');
    assert.ok(!s.buttons.some(b => b.startsWith('page:')), '进行中收起其他升级办法');
    await sleep(1500);
    s = await read();
    console.log('进行中', JSON.stringify(s));
    assert.match(s.msg, /正在升级 CodeAgent…（已用 \d 秒）/);
    await shot('20261202-ca-notice-1-running.png');
    await until(`document.querySelector('[data-cav="close"]')?.textContent === '完成'`, '成功后出现「完成」', 10000);
    s = await read();
    console.log('成功后', JSON.stringify(s));
    assert.deepEqual(s.buttons, ['close:完成']);
    assert.match(s.msg, /升级完成/);
    await shot('20261202-ca-notice-2-done.png');
    await cdp.eval(`document.querySelector('[data-cav="close"]').click(), true`);
    await sleep(300);
    s = await read();
    console.log('点完成后', JSON.stringify(s));
    assert.equal(s.open, false, '点「完成」关闭弹窗');
    assert.equal(s.starts, 1, '点「完成」不再重跑升级');

    // 2. 失败路径
    await cdp.eval(fakeClient({ phase: 'error', message: '连不上 CodeAgent 的升级服务器，可能是没连公司网络或被公司代理拦了。确认在公司网络后重试，或改用「打开官方下载页」' }, 800));
    await cdp.eval(open);
    await cdp.eval(`document.querySelector('[data-cav="upgrade"]').click(), true`);
    await until(`document.querySelector('[data-cav="upgrade"]')?.textContent === '重试'`, '失败后变「重试」', 10000);
    s = await read();
    console.log('失败后', JSON.stringify(s));
    assert.deepEqual(s.buttons, ['later:以后再说', 'page:打开下载页', 'upgrade:重试']);
    await shot('20261202-ca-notice-3-error.png');

    // 3. 放到后台：关窗不打断升级
    await cdp.eval(fakeClient({ phase: 'done', message: 'ok' }, 1500));
    await cdp.eval(open);
    await cdp.eval(`document.querySelector('[data-cav="upgrade"]').click(), true`);
    await sleep(200);
    await cdp.eval(`document.querySelector('[data-cav="background"]').click(), true`);
    await sleep(200);
    s = await read();
    assert.equal(s.open, false, '放到后台关掉弹窗');
    await sleep(1800);
    console.log('PASS 截图目录', out);
  } finally {
    await gracefulQuit(hub).catch(() => {});
  }
}
main().catch(error => { console.error("FAIL", error && error.stack || error, error && error.logTail || ""); process.exitCode = 1; });
