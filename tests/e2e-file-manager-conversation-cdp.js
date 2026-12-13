'use strict';

// Electron + CDP against an isolated Hub. Only the session/CLI data are fixtures.
// Usage: node tests/e2e-file-manager-conversation-cdp.js [--baseline]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const q = JSON.stringify;

function port() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  });
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-conversation-'));
  const workspace = path.join(tmp, 'shared');
  const home = path.join(tmp, 'home');
  const baseline = process.argv.includes('--baseline');
  const target = path.resolve(process.env.FM_E2E_OUTPUT || path.join(__dirname, 'artifacts', 'file-manager-conversation'));
  const out = path.join(target, (baseline ? 'before-' : 'after-') + Date.now());
  for (const folder of [workspace, home, out]) fs.mkdirSync(folder, { recursive: true });
  const external = path.join(tmp, 'reports', '对比报告.md');
  const internal = path.join(workspace, '项目乙', '对比报告.md');
  const latest = path.join(workspace, '最近日志.log');
  const other = path.join(workspace, '任务丙', '列表.csv');
  for (const [file, text] of [[external, '# Outside report'], [internal, '# Inside report'], [other, 'sample,value\n1,8'], [latest, 'Other session wrote this.']]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
  let hub, cdp;
  const report = { checks: [], success: false };
  const check = label => report.checks.push(label);
  async function until(expression, label, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await cdp.eval(expression)) return;
      await delay(100);
    }
    throw new Error('Timed out: ' + label);
  }
  async function screenshot(name) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(shot.data, 'base64'));
  }
  const sel = s => `document.querySelector(${q(s)})`;
  const toggle = '.composer-files-btn';
  const input = '#file-manager-filter';
  const row = p => `[...document.querySelectorAll('#file-manager-tree [data-fm-node]')].find(el=>el.dataset.path===${q(p)})`;
  const active = view => `!!document.querySelector('[data-fm-view="${view}"][aria-selected="true"]')`;
  async function click(expression) {
    await until(`!!(${expression})?.getClientRects().length`, expression);
    const point = await cdp.eval(`(()=>{const el=${expression};el.scrollIntoView({block:'nearest'}); const r=el.getBoundingClientRect();return {x:r.left+r.width/2, y:r.top+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...point });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    }
  }
  async function select(id) {
    await click(sel(`.session-item[data-session-id="${id}"]`));
    await until(`${sel(toggle)}?.dataset.sessionId===${q(id)} && ${sel(toggle)}.getClientRects().length>0`, 'input toolbar');
  }
  const nodes = `[...document.querySelectorAll('#file-manager-tree [data-fm-node]')]`;
  const hasPaths = files => `(()=>{const paths=${nodes}.map(el=>el.dataset.path);return paths.length===${files.length} && ${q(files)}.every(file=>paths.includes(file))})()`;
  const draft = id => `document.querySelector('.floating-input-bar[data-session-id="${id}"] .floating-input-box')?.innerText || ''`;
  async function key(key,code,keyCode,modifiers=0) {
    const event = { key, code, windowsVirtualKeyCode:keyCode, modifiers };
    for (const type of ['keyDown','keyUp']) await cdp.send('Input.dispatchKeyEvent',{ ...event, type });
  }
  async function replaceInput(selector, text) {
    await click(sel(selector));
    // Ctrl+A without input focus selects the whole page, including the composer.
    const field = await cdp.eval(`(() => {
      const el = ${sel(selector)};
      return { focused: document.activeElement === el, value: el.value };
    })()`);
    assert.ok(field.focused, 'focus after click ' + selector);
    if (field.value) await key('a','KeyA',65,2);
    if (text) await cdp.send('Input.insertText',{ text });
    else await key('Backspace','Backspace',8);
    await until(`${sel(selector)}.value===${q(text)}`, 'input ' + selector);
  }
  async function checkLinkedDirectory(file, scope) {
    const target = path.dirname(file);
    const inside = scope === 'inside';
    const expectedRoot = inside ? workspace : target;
    const located = `${active('tree')} && ${sel('#file-manager-root-path')}.textContent === ${q(expectedRoot)} && !!${row(file)}`
      + (inside ? ` && ${row(target)}?.getAttribute('aria-expanded') === 'true'` : '');
    // Folder links pass cwd alone, even when the active conversation has a stable id.
    const result = await cdp.eval(`window.FileManagerPanel.openDirectory(${q(target)},{cwd:${q(workspace)}})`);
    assert.equal(result?.ok,true,scope + ' link opens');
    await until(located,scope + ' folder revealed in tree');
    await cdp.eval('window.FileManagerPanel.syncContext(getActiveFileManagerContext())');
    assert.equal(await cdp.eval(located),true,scope + ' folder survives current-session sync');
    await screenshot('linked-' + scope);
    await click(sel('[data-fm-view="conversation"]'));
    await until(`${active('conversation')} && ${hasPaths([external,internal])}`,scope + ' link retains both current-session files');
    check(scope + ' folder link survives sync and returns to conversation');
  }
  async function checkExternalCopy() {
    // Use an untrusted DOM event: no Chromium or OS copy command is generated.
    // Capture the real verified-write IPC, direct fallback and file-list IPC before dispatch.
    const copy = await cdp.eval(`(async () => {
      const writes = [], fileCopies = [];
      const el = ${row(external)};
      const electronClipboard = require('electron').clipboard;
      const invoke = ipcRenderer.invoke, direct = directClipboard.writeText, raw = electronClipboard.writeText;
      const write = text => { writes.push(text); return {ok:true}; };
      const intercept = async function(channel,...args) {
        if (channel === 'clipboard:write-text') return write(args[0]);
        if (channel === 'file-manager:copy') { fileCopies.push(args[0].kind); return {ok:true}; }
        return invoke.call(this,channel,...args);
      };
      try {
        ipcRenderer.invoke = intercept;
        directClipboard.writeText = electronClipboard.writeText = write;
        if (ipcRenderer.invoke !== intercept || directClipboard.writeText !== write || electronClipboard.writeText !== write) {
          throw new Error('Cannot isolate copy handlers');
        }
        el.focus();
        if (document.activeElement !== el) throw new Error('Cannot focus outside result');
        const handled = !el.dispatchEvent(new KeyboardEvent('keydown',{
          key:'c', code:'KeyC', ctrlKey:true, bubbles:true, cancelable:true
        }));
        await new Promise(resolve=>setTimeout(resolve,100));
        return {handled, writes, fileCopies};
      } finally {
        ipcRenderer.invoke = invoke;
        directClipboard.writeText = direct;
        electronClipboard.writeText = raw;
      }
    })()`);
    assert.deepEqual(copy,{handled:true,writes:[external],fileCopies:[]},'Ctrl+C copies the outside path as text');
    check('outside Ctrl+C copies absolute text, no system clipboard');
  }
  async function checkPanel() {
    await until(active('conversation'), 'conversation tab');
    await until(hasPaths([internal,external]), 'only the two conversation paths');
    const details = await cdp.eval(`${nodes}.map(el=>({path:el.dataset.path, source:el.closest('.fm-conversation-row')?.querySelector('.fm-conversation-source')?.innerText}))`);
    assert.equal(details[0].path,external,'newest mention first, even if outside the working directory');
    assert.ok(details.every(d=>d.source) && details[0].source!==details[1].source,'same-name files have distinct location labels');
    check('same basename, distinct locations, latest mention first');
    report.sources = details.map(d=>d.source);
    await screenshot('conversation');
    await checkLinkedDirectory(external,'outside');
    await checkLinkedDirectory(internal,'inside');
    await checkExternalCopy();

    // Observe the IPC boundary in this disposable renderer. No provider process exists.
    await cdp.eval(`(()=>{
      window.__fmSends=[];
      for(const method of ['send','invoke']) {
        const original=ipcRenderer[method];
        ipcRenderer[method]=function(channel,...args){
          if(['session:send-prompt','terminal-input'].includes(channel)) window.__fmSends.push(channel);
          return original.call(this,channel,...args);
        };
      }
      return true;
    })()`);
    await click(`${row(external)}.closest('.fm-conversation-row').querySelector('.fm-quick-add')`);
    await until(`(${draft('fm1')}).includes(${q(external)})`,'outer file in draft');
    assert.ok(!(await cdp.eval(draft('fm1'))).includes(internal),'same-name sibling was not attached');
    await screenshot('draft');
    check('quick add uses exact absolute path');

    await click(row(internal));
    await until(`!!${sel('#preview-panel')}?.getClientRects().length`,'preview opened');
    await screenshot('preview');
    await click(sel('#preview-close'));
    await until(`!${sel('#preview-panel')}?.getClientRects().length`,'preview closed');
    check('single click preview and close');

    await replaceInput(input,'missing-needle');
    await until(hasPaths([]),'filter empties results');
    await replaceInput(input,'');
    await until(hasPaths([external,internal]),'clearing search restores conversation');
    await click(sel('[data-fm-view="search"]'));
    await until(active('search'),'workspace search tab');
    await replaceInput(input,'列表');
    await until(hasPaths([other]),'search the workspace');
    await key('ArrowDown','ArrowDown',40);
    await until(`document.activeElement?.dataset.path===${q(other)}`,'focused search result');
    await key('Enter','Enter',13,2);
    await until(`(${draft('fm1')}).includes(${q(other)})`,'focused result in draft');
    assert.ok(!(await cdp.eval(draft('fm1'))).includes(internal),'no stale selection from preview');
    assert.deepEqual(await cdp.eval('window.__fmSends'),[],'neither shortcut nor plus sends a prompt');
    check('search, clear, keyboard addition and no sends');

    await select('fm2');
    await until(active('conversation'),'same workspace, second session conversation');
    await until(hasPaths([other]),'same workspace, isolated second session');
    assert.equal((await cdp.eval(draft('fm2'))).trim(),'','second draft isolated');
    assert.equal(await cdp.eval(`${sel(input)}.value`),'','query belongs to previous session');
    check('same workspace, different session: no cross-talk');
    await select('fm3');
    await until(active('recent'),'no records opens recent');
    await until(`!!${row(latest)}`,'recent file');
    await screenshot('empty-recent');
    check('new conversation falls back to recent');
    await click(sel('[data-fm-view="tree"]'));
    await until(`${active('tree')} && !!${row(latest)}`,'directory view');
    await select('fm1');
    await until(`${active('conversation')} && ${hasPaths([external,internal])}`,'return to first session');
    await click(sel('#file-manager-root'));
    await replaceInput('.fm-root-path-input',path.dirname(internal));
    await key('Enter','Enter',13);
    await until(`${active('tree')} && !!${row(internal)}`,'explicit root menu navigation');
    await screenshot('directory');
    check('explicit root menu opens directory');
    await cdp.eval(`window.FileManagerPanel.open({cwd:${q(workspace)}})`);
    await until(`${active('tree')} && !!${row(latest)}`,'legacy caller has directory semantics');
    check('legacy cwd-only open uses tree');
  }
  try {
    const env = { CLAUDE_HUB_HOME_DIR:home, CLAUDE_HUB_E2E_FAKE_HOME:'1', AI_HUB_WORKSPACE_ROOT: workspace,
      USERPROFILE: home, HOME:home, CODEX_HOME:path.join(home,'.codex'), CLAUDE_CONFIG_DIR:path.join(home,'.claude'),
      OPENAI_API_KEY:'', DEEPSEEK_API_KEY:'', ANTHROPIC_API_KEY:'', ANTHROPIC_AUTH_TOKEN:'' };
    hub = await launchIsolatedHub({ dataDir:path.join(tmp,'data'), port:await port(), label:'file-manager-conversation', windowMode:'hidden', extraEnv:env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width:1440, height:900, deviceScaleFactor:1, mobile:false });
    await until('!!window.FileManagerPanel && typeof sessions !== "undefined" && !!ipcRenderer.listenerCount("session-created")', 'file manager loaded');
    const now = Date.now();
    for (const [id, title, files] of [['fm1','对话一',[internal, external]],['fm2','对话二',[other]],['fm3','新对话',[]]]) {
      const session = { id, title, cwd:workspace, status:'idle', kind:'claude', spawnedAt:now - 300000,
        recentArtifacts:files.map((file,index)=>({path:file,timestamp:now-1000*(2-index)})) };
      await cdp.eval(`ipcRenderer.emit('session-created',{}, {session: ${q(session)}})`);
      await until(`sessions.has(${q(id)})`, 'session fixture ' + id);
    }
    await select('fm1');
    await click(sel(toggle));
    await until(`!!${sel(input)}?.getClientRects().length`,'panel shown');
    report.entry = await cdp.eval(`(()=>{const b=${sel(toggle)},p=document.querySelector('#file-manager-panel');return {text:b.innerText,title:b.title,x:b.getBoundingClientRect().x,y:b.getBoundingClientRect().y,width:p.getBoundingClientRect().width}})()`);
    check('composer button opened file manager');
    if (baseline) {
      await until(`!!${row(latest)}`, 'old directory listing');
      report.oldPanel = await cdp.eval(`document.querySelector('#file-manager-tree').innerText.slice(0,250)`);
      await screenshot('baseline');
      check('old directory listing');
    } else {
      await checkPanel();
    }
    report.success = true;
  } catch(error) {
    report.error = error.stack;
    if (cdp) {
      try { await screenshot('failure'); } catch (e) { report.screenshotError = e.message; }
    }
    throw error;
  } finally {
    try {
      try { if (cdp) await cdp.close(); }
      finally { if (hub) report.exit=await gracefulQuit(hub, {captureDiagnostics:true}); }
    } catch (e) {
      report.success=false;
      report.teardownError=e.message;
      throw e;
    } finally {
      fs.writeFileSync(path.join(out, 'checks.json'), q(report,null,2));
      console.log(q({ out, checks:report.checks, entry:report.entry, success:report.success }));
    }
  }
}
run().catch(e=>{console.error(e.stack);process.exitCode=1;});
