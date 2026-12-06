'use strict';
// 问问 Hub 面板右上角路线（5.6.241 用户反馈）：隔离真实 Electron + 模拟 CodeAgent，不访问真实模型。
// 1) 真实主进程判定：公司版、有 CodeAgent → 「⚙ 公司模型接口」，副标题不截断；
// 2) 降级态（界面层把 help-ask:state 换成降级返回）：「⚙ 已改用 CodeAgent」+「改回」，点了立刻变「改回中…」并调 feature-runtime:revert。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function main() {
  const out = path.resolve(process.env.HELP_ROUTE_OUTPUT || path.join(os.tmpdir(), 'help-route-shots'));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'help-route-gui-')), data = path.join(root, 'data'), personal = path.join(root, 'personal');
  fs.mkdirSync(personal); fs.mkdirSync(data);
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const result = { ok: false, checks: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port, windowMode: 'hidden', label: 'help-route', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      AI_HUB_CODEAGENT_COMMAND: path.resolve('tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async expr => { for (let i = 0; i < 150; i++) { const v = await c.eval(expr); if (v) return v; await sleep(200); } throw Error('等待失败：' + expr); };
    const click = async sel => {
      const xy = await wait(`(() => { const e=document.querySelector(${JSON.stringify(sel)}); if(!e||e.disabled) return null; const r=e.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2, hit=document.elementFromPoint(x,y); return r.width&&r.height&&(hit===e||e.contains(hit))?{x,y}:null; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    const shot = async name => { await sleep(400); const file = path.join(out, `20261206-help-route-${name}-1440x900.png`); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(file); };
    await wait(`!!window.__hubHelpAsk && !!window.__featureAgents && document.readyState==='complete'`);
    result.state = await c.eval(`require('electron').ipcRenderer.invoke('help-ask:state')`);
    await c.eval('window.__hubHelpAsk.open()');
    const entry = '#help-ask-panel [data-feature-agent="help"]';
    await wait(`(document.querySelector(${JSON.stringify(entry)})||{}).textContent==='⚙ 公司模型接口'`);
    const head = await c.eval(`(() => { const p=document.querySelector('#help-ask-panel .ask-ttl p'), e=document.querySelector(${JSON.stringify(entry)}); return { sub:p.textContent, cut:p.scrollWidth>p.clientWidth+1, title:e.title }; })()`);
    result.head = head;
    assert.equal(head.sub, '照说明书回答 · 只读'); assert.equal(head.cut, false, '副标题不截断');
    assert.match(head.title, /失败时改用/);
    result.checks.push('真实主进程判定：右上角「⚙ 公司模型接口」，悬停写失败时改用谁；副标题完整不截断');
    await shot('interface');
    // 降级态：界面层换掉 state 返回（主进程的 30 分钟降级标记没有对外入口），验证显示与「改回」
    await c.eval(`(() => { const ipc=require('electron').ipcRenderer, orig=ipc.invoke.bind(ipc); window.__revertCalls=[]; let down=true;
      ipc.invoke = (ch, p) => { if (ch==='help-ask:state' && down) return orig(ch,p).then(s => ({ ...s, mode:undefined, engine:'codeagent', engineLabel:'CodeAgent', route:{ label:'已改用 CodeAgent', revert:true, title:'接口刚才没答上来（本机模型代理暂时连不上），30 分钟内先用 CodeAgent；点「改回」下次先用接口' } }));
        if (ch==='feature-runtime:revert') { window.__revertCalls.push(p); down=false; return new Promise(r => setTimeout(() => r({ ok:true }), 800)); }
        return orig(ch,p); }; })()`);
    await c.eval('window.__hubHelpAsk.close(); window.__hubHelpAsk.open()');
    await wait(`(document.querySelector(${JSON.stringify(entry)})||{}).textContent==='⚙ 已改用 CodeAgent' && !!document.querySelector('#help-ask-panel [data-ha="revert"]')`);
    assert.equal(await c.eval(`(() => { const p=document.querySelector('#help-ask-panel .ask-ttl p'); return p.scrollWidth>p.clientWidth+1; })()`), false, '降级态副标题仍不截断');
    result.checks.push('降级态：「⚙ 已改用 CodeAgent」+「改回」');
    await shot('downgraded');
    await click('#help-ask-panel [data-ha="revert"]');
    assert.equal(await c.eval(`document.querySelector('#help-ask-panel [data-ha="revert"]').textContent`), '改回中…');
    result.checks.push('点「改回」立刻变「改回中…」');
    await wait(`!document.querySelector('#help-ask-panel [data-ha="revert"]') && document.querySelector(${JSON.stringify(entry)}).textContent==='⚙ 公司模型接口'`);
    assert.deepEqual(await c.eval('window.__revertCalls'), [{ feature: 'help' }]);
    result.checks.push('改回后按钮消失，右上角回到「⚙ 公司模型接口」');
    await shot('reverted');
    result.ok = true;
  } finally {
    try { c?.close(); } catch { /* 已断 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261206-help-route-result.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程还占着 */ }
  }
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error(error); process.exit(1); });
