'use strict';
// node tests/e2e-20261227-search-late-cdp.js [iterations] [out]
// Real desktop, real local preview files, real pinned file index and real IPC.
// Only hold delivery of a completed quick result until a keyboard selection exists.
// Never launch the OS file handler, even when the old version selects a different file.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});
const j = JSON.stringify;
const keyword = '交付清单827';
async function prepare([recent, other, indexed], q) {
  const ipc = require('electron').ipcRenderer;
  const invoke = ipc.invoke.bind(ipc);
  const pins = await invoke('filelib:add-pins', { paths: [indexed] });
  if (!pins?.ok) throw new Error('local index refused pin: ' + String(pins?.error || pins?.state || 'unknown').slice(0, 135));
  await openPreviewPanel(recent, { pinned: true, preview: false });
  await openPreviewPanel(other, { pinned: true, preview: false });
  if (previewPanel.getRecentFiles().length < 2) throw new Error('two previews required');
  const state = window.__lateCheck = { indexed: 0, released: 0, blocked: 0, calls: 0, wrong: 0 };
  state.active = () => {
    const s = previewPanel.getPreviewState();
    return s?.tabs.find(tab => tab.id === s.activeTabId)?.path;
  };
  state.value = () => {
    const d = window.__unifiedSearch.state().dropdown;
    const selected = document.querySelector('#unisearch-drop .us-hit[aria-selected=true]');
    const files = d.groups.find(g => g.source === 'files')?.items || [];
    // hub-tooltip temporarily moves the native title to data-hub-tip on hover.
    return { q: d.q, selected: (selected?.title || selected?.dataset.hubTip) === recent &&
        Number(selected?.dataset.i)===d.sel, index: d.sel,
      localFirst: files[0]?.meta === recent && files[0]?.local === true,
      indexedFirst: files[0]?.action?.payload?.path === indexed && !files[0]?.local,
      count: files.length, busy: !!state.finish };
  };
  ipc.invoke = async (channel, payload, ...rest) => {
    if (channel === 'filelib:open') {
      state.blocked++;
      if (payload?.path !== recent) state.wrong++;
      return { ok: false, blocked: true, error: 'Test: desktop handler disabled' };
    }
    if (channel !== 'unisearch:query' || payload?.scope !== 'quick' || payload.q !== q) return invoke(channel, payload, ...rest);
    state.calls++;
    const response = await invoke(channel, payload, ...rest);
    const files = response?.groups?.find(g => g.source === 'files');
    if (!files?.items?.some(hit => hit.action?.payload?.path === indexed)) {
      state.error = 'no real file match: ' + (files?.status || response?.error || 'empty');
      return response;
    }
    state.indexed++;
    await new Promise(resolve => { state.finish = () => { state.released++; state.finish = null; resolve(); }; });
    return response;
  };
  return state.active() === other;
}
async function run(rounds = 12, out, mode = '', probe = null) {
  assert.ok(Number.isInteger(rounds) && rounds > 0);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-late-'));
  const files = ['当前', '备份', '归档'].map(dir => {
    const file = path.join(root, dir, keyword + '.txt');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '本地文件预览 · ' + dir + '\n');
    return file;
  });
  const stat = { rounds, selected: 0, preserved: 0, correctPreview: 0, closed: 0, cancelled: 0 };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(),
      windowMode: 'background', label: 'quick-search-order',
      ...(probe?.appRoot ? {entryPath:probe.appRoot,cwd:probe.appRoot}:{}),
      extraEnv: { CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000, commandTimeoutMs: 60000 });
    if(probe?.appRoot){
      const url=await c.eval('require("node:url").fileURLToPath(location.href)');
      assert.equal(path.relative(probe.appRoot,url),path.join('renderer','index.html'));
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    async function until(expr, label, ms = 8000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await c.eval(expr)) return;
        const problem = await c.eval('window.__lateCheck?.error');
        if (problem) throw Error(problem);
        await sleep(40);
      }
      throw Error('timeout ' + label + ' ' + j(await c.eval('window.__lateCheck?.value()')) +
        ' ' + j(await c.eval('window.__mouseLog?.snapshot()')));
    }
    const key = async (name, code) => {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await c.send('Input.dispatchKeyEvent', { type, key: name, code: name,
          windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
      }
    };
    await until('!!window.__unifiedSearch && typeof openPreviewPanel === "function"', 'ready', 40000);
    await sleep(1200);
    assert.equal(await c.eval('(' + prepare + ')(' + j(files) + ',' + j(keyword) + ')'), true);
    const pointer=mode==='pointer';
    if(pointer) {
      Object.assign(stat,{hovered:0,deliberate:0,stillKeyboard:0,stillHover:0});
      await c.eval('('+function(files){
        const id=el=>el ? [Number(el.dataset.i),files.indexOf(el.title||el.dataset.hubTip),Math.round(el.getBoundingClientRect().top),
          el.matches('.is-sel'),el.getAttribute('aria-selected')==='true'] : null;
        const info=window.__mouseLog={events:[],rows:()=>[...document.querySelectorAll('#unisearch-drop .us-hit')].map(id)};
        info.snapshot=()=>({pre:info.pre,post:info.rows(),events:info.events.slice(-7),view:[innerWidth,innerHeight,devicePixelRatio]});
        document.addEventListener('mousemove',e=>{
          const hit=e.target.closest?.('.us-hit');
          info.events.push([e.clientX,e.clientY,e.movementX,e.movementY,id(hit),e.isTrusted]);
        },true);
      }+')('+j(files)+')');
    }
    const pointTo=async file=>{
      const p=await c.eval('(()=>{const hit=[...document.querySelectorAll("#unisearch-drop .us-hit")].find(el=>(el.title||el.dataset.hubTip)==='+j(file)+');if(!hit)return null;const r=hit.getBoundingClientRect(),x=r.x+r.width*.42,y=r.y+r.height*.5;return hit.contains(document.elementFromPoint(x,y))?{x,y}:null})()');
      assert.ok(p,'actionable visible hit');
      await c.eval('window.__mouseLog.pre=['+j(p)+','+files.indexOf(file)+',window.__mouseLog.rows()]');
      await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',...p});
      await until('(el=>el?.getAttribute("aria-selected")==="true"&&(el.title||el.dataset.hubTip)==='+j(file)+')(document.querySelector("#unisearch-drop .us-hit.is-sel"))','hover selected');
    };
    for (let i = 0; i < rounds; i++) {
      if(pointer) await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:10,y:750});
      // Make the target the second most recent preview. It must still be second after each reset.
      await c.eval('openPreviewPanel(' + j(files[0]) + ',{pinned:true}).then(()=>true)');
      await sleep(22);
      await c.eval('openPreviewPanel(' + j(files[1]) + ',{pinned:true}).then(()=>true)');
      assert.equal(await c.eval('window.__unifiedSearch.open("")'), true);
      await c.send('Input.insertText', { text: keyword });
      await until('window.__lateCheck.value().busy && window.__lateCheck.value().count === 2', 'real reply held');
      const before = await c.eval('window.__lateCheck.value()');
      assert.equal(before.localFirst, false);
      if(pointer){
        await pointTo(files[i%2]);
        if(i%2)await key('ArrowDown',40);
        stat.hovered++;
      } else for (let step = 0; step < 2; step++) await key('ArrowDown', 40);
      assert.ok(await c.eval('window.__lateCheck.value().selected'), 'wrong initial target');
      stat.selected++;
      if(pointer)await c.eval('window.__mouseLog.events.length=0');
      await c.eval('window.__lateCheck.finish()');
      await until('window.__lateCheck.value().indexedFirst && window.__lateCheck.value().count === 3', 'inserted result');
      if(pointer){
        await sleep(190);
        if(!stat.moved)stat.moved=[];
        const seen=await c.eval('window.__mouseLog.snapshot()');
        stat.moved.push(seen.events.filter(e=>e[4] && !e[2] && !e[3]).length);
        if(!stat.sample && !(await c.eval('window.__lateCheck.value().selected')))stat.sample=seen;
      }
      if (await c.eval('window.__lateCheck.value().selected')) {
        stat.preserved++;
        if(pointer)stat[i%2?'stillKeyboard':'stillHover']++;
      }
      if(pointer && i%4>=2){
        // Move away first so even the old and new row sharing a pixel
        // receive a real movement, then return to the intended file.
        await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:12,y:740});
        await pointTo(files[1]);
        await pointTo(files[0]);
        stat.deliberate++;
      }
      await key('Enter', 13);
      await until('!window.__unifiedSearch.isDropOpen()', 'enter');
      stat.closed++;
      await sleep(140);
      if (await c.eval('window.__lateCheck.active()===' + j(files[0]))) stat.correctPreview++;
      if (i === 0 && out) {
        fs.mkdirSync(out, { recursive: true });
        const shot = await c.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(out, '20261227-search-after-enter.png'), Buffer.from(shot.data, 'base64'));
      }
    }
    // Escape before debounce must prevent the hidden lookup entirely.
    for (let i = 0; i < rounds; i++) {
      const calls = await c.eval('window.__lateCheck.calls');
      await c.eval('window.__unifiedSearch.open("")');
      await c.send('Input.insertText', { text: keyword });
      await key('Escape', 27);
      await sleep(155);
      if (calls === await c.eval('window.__lateCheck.calls')) stat.cancelled++;
      await c.eval('window.__lateCheck.finish?.()');
    }
    Object.assign(stat, await c.eval('(({ indexed, released, blocked, calls, wrong })=>({ indexed, released, blocked, calls, wrong }))(window.__lateCheck)'));
  } finally {
    if (c) await c.close().catch(() => {});
    try {
      if (hub) {
        const status = await gracefulQuit(hub);
        stat.exit = status?.exitCode ?? hub.exitCode?.();
        assert.equal(stat.exit, 0);
        assert.ok(!hub.reapResult?.tree?.left?.length);
      }
    } finally {
      // Preserve action counts even when closing an isolated window fails.
      if(hub){
        stat.exit ??= hub.exitCode?.();
        stat.left=(hub.reapResult?.tree?.left?.length||0)+(hub.reapResult?.tokens?.left?.length||0);
        stat.killed=hub.reapResult?.tree?.killed||0;
        stat.survived=Number(hub.isAlive());
        if(stat.exit!==0){
          const logged=(hub.log?.()||[]).join('\n');
          stat.flags=[/FATAL:/i,/Check failed/i,/uncaught exception/i,/render-process-gone/i,/crashpad/i].map(re=>Number(re.test(logged)));
        }
      }
      if (!hub?.isAlive() && path.dirname(root) === os.tmpdir() && /^search-late-[A-Za-z0-9]{6}$/.test(path.basename(root)) &&
          fs.existsSync(root) && !fs.lstatSync(root).isSymbolicLink()) {
        fs.rmSync(root, { recursive: true, maxRetries: 3, force: true });
      }
      console.log('SEARCH ' + j(stat));
      if(probe)probe.record(stat);
    }
  }
  for (const key of ['selected', 'preserved', 'correctPreview', 'closed', 'cancelled', 'indexed', 'released', 'calls']) {
    assert.equal(stat[key], rounds, key);
  }
  assert.equal(stat.blocked, 0);
  if(mode==='pointer') assert.equal(stat.deliberate,Math.floor(rounds/4)*2);
  return stat;
}
if (require.main === module) {
  run(Number(process.argv[2] || 12), process.argv[3], process.argv[4]).catch(e => { console.error(String(e.stack || e).slice(0, 1150)); process.exitCode = 1; });
}
module.exports = { run };
