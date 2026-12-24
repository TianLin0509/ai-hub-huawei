'use strict';
// #3115 主题、#3119「各工具用哪个来源」重启后还在不在。真实 Hub 界面操作，隔离数据、无真实凭据。
// quit：正常退出；killLate / killNow：改完 8 秒后 / 立刻强杀；second：旧 Hub 还开着时选「再开一个」；
// crashDialog：旧 Hub 主进程崩溃、错误框没关时再开一个。crashDialog 会弹系统错误框，只在绿区跑。
// 用法：node tests/e2e-20261224-settings-survive-restart-cdp.js [--case a,b] [--expect-fixed]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit, reapAfterExit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : ''; };
const ALL = ['quit', 'killLate', 'killNow', 'second', 'crashDialog'];
const cases = (arg('--case') || ALL.join(',')).split(',');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const getJson = url => new Promise((ok, no) => http.get(url, r => { let t = ''; r.on('data', c => { t += c; }); r.on('end', () => { try { ok(JSON.parse(t)); } catch (e) { no(e); } }); }).on('error', no));
async function until(fn, label, ms = 30000) { const end = Date.now() + ms; let e; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(150); } throw Error('等不到 ' + label + (e ? '：' + e.message : '')); }

async function open(root, label, extraEnv = {}, extraArgs = []) {
  const HOME = path.join(root, 'home'), APPDATA = path.join(HOME, 'AppData', 'Roaming'); fs.mkdirSync(APPDATA, { recursive: true });
  const hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label, extraArgs,
    extraEnv: { USERPROFILE: HOME, APPDATA, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), CODEX_HOME: path.join(HOME, '.codex'), ...extraEnv } });
  const cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 30000 });
  await until(() => cdp.eval('document.readyState==="complete" && !!window.__hubTokenOpen && typeof window.__companyApiOpen==="function"'), '界面就绪', 60000);
  await sleep(1000);
  return { hub, cdp };
}
const read = cdp => cdp.eval(`(async()=>{const r=await require('electron').ipcRenderer.invoke('company-api:get');const p=k=>{const x=r.providers[k];return [x.backend,x.upstream||'',x.model].join('|')};
  return {shown:document.documentElement.getAttribute('data-theme'),stored:localStorage.getItem('hub.theme'),claude:p('claude'),codex:p('codex'),dsh:p('deepseek-acp')}})()`);
const pickTheme = (cdp, id) => cdp.eval(`(()=>{document.getElementById('btn-theme').click();const b=document.querySelector('#options-theme-picker [data-theme-id="${id}"]');b.click();return document.documentElement.getAttribute('data-theme')})()`);
// 三个工具都走真实面板：连接管理 → 设置 → 公司模型 → 选最后一个模型 → 保存配置。
async function pickSources(cdp) {
  for (const kind of ['claude', 'codex', 'deepseek-acp']) {
    await cdp.eval(`window.__companyApiOpen('${kind}')`);
    await until(() => cdp.eval(`document.querySelector('#company-api-dialog [data-api-kind="${kind}"]')?.getAttribute('aria-pressed')==='true'`), kind + ' 面板');
    await cdp.eval(`document.querySelector('#company-api-dialog [data-api-mode="proxy"]').click()`);
    await until(() => cdp.eval(`!!document.querySelector('#company-api-dialog form[data-proxy-form] select[name=model]')`), kind + ' 公司模型表单');
    await cdp.eval(`(()=>{const f=document.querySelector('#company-api-dialog form[data-proxy-form]');const s=f.elements.model;s.selectedIndex=s.options.length-1;f.querySelector('[type=submit]').click()})()`);
    await until(() => cdp.eval(`/^已保存/.test(document.querySelector('#company-api-dialog form[data-proxy-form] [role=status]')?.textContent||'')`), kind + ' 已保存');
  }
}
async function kill(h) { h.hub.snapshot?.(); try { h.cdp.close(); } catch {} h.hub.child.kill('SIGKILL'); await until(() => !h.hub.isAlive(), '进程结束'); reapAfterExit(h.hub); }
async function quit(h) { try { h.cdp.close(); } catch {} await gracefulQuit(h.hub); }

async function run(name) {
  const root = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'hub-survive-' + name + '-')), live = new Set(), out = { name };
  const go = async (...a) => { const h = await open(root, ...a); live.add(h); return h; };
  const end = async (h, how) => { await how(h); live.delete(h); };
  try {
    const inspect = name === 'crashDialog' ? await freePort() : 0;
    let a = await go(name + '-1', {}, inspect ? ['--inspect=' + inspect] : []);
    out.fresh = await read(a.cdp);
    await pickSources(a.cdp); await pickTheme(a.cdp, 'claude'); out.set = await read(a.cdp);
    if (name === 'quit') await end(a, quit);
    else if (name === 'killNow') await end(a, kill);
    else await sleep(8000);
    if (name === 'killLate') await end(a, kill);
    if (name === 'second' || name === 'crashDialog') {
      if (inspect) { // 与 #3115 日志同类：主进程定时器里抛出未捕获异常
        const main = await connectCDP((await getJson(`http://127.0.0.1:${inspect}/json/list`))[0].webSocketDebuggerUrl);
        main.send('Runtime.evaluate', { expression: 'setTimeout(()=>{throw new Error("Cannot create process, error code: 267")},50);1' }).catch(() => {});
        const diag = path.join(root, 'data', 'diagnostics');
        await until(() => fs.readdirSync(diag).some(f => f.startsWith('fatal-')), '崩溃记录'); await sleep(1500);
        out.crashedStillAlive = a.hub.isAlive();
      }
      const b = await go(name + '-2', { CLAUDE_HUB_MULTI_OPEN_PROMPT: '1', CLAUDE_HUB_MULTI_OPEN_PROMPT_ANSWER: '1' });
      out.prompted = b.hub.log().some(l => l.includes('[multi-open] (测试自动作答'));
      out.secondOpen = await read(b.cdp);
      out.secondPicked = await pickTheme(b.cdp, 'slate'); await sleep(8000);
      await end(b, quit); if (a.hub.isAlive()) await end(a, inspect ? kill : quit); else live.delete(a);
    }
    const c = await go(name + '-last'); out.after = await read(c.cdp); await end(c, quit);
    const want = out.secondPicked || out.set.shown;
    out.themeKept = out.after.shown === want && (!out.secondOpen || out.secondOpen.shown === out.set.shown);
    out.sourcesKept = ['claude', 'codex', 'dsh'].every(k => out.after[k] === out.set[k] && (!out.secondOpen || out.secondOpen[k] === out.set[k]));
  } catch (e) { out.error = String(e.stack || e).slice(0, 700); }
  finally { for (const h of live) await kill(h).catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
  return out;
}
(async () => {
  const queue = [...cases], results = [];
  await Promise.all([0, 1].map(async () => { for (let n; (n = queue.shift());) { const r = await run(n); results.push(r); console.log('CASE ' + JSON.stringify(r)); } }));
  const must = process.argv.includes('--expect-fixed') ? results : results.filter(r => ['quit', 'killLate'].includes(r.name));
  const pass = results.every(r => !r.error) && must.every(r => r.themeKept && r.sourcesKept);
  console.log('SUMMARY ' + JSON.stringify({ version: require('../package.json').version, pass, rows: results.map(r => [r.name, r.error ? 'ERR' : 'ok', '主题' + (r.themeKept ? '保住' : '丢'), '来源' + (r.sourcesKept ? '保住' : '丢'), r.prompted ?? '', r.secondOpen?.shown || '']) }));
  process.exitCode = pass ? 0 : 1;
})();
