'use strict';
// 侧栏拖拽归类（2026-11-13）：把会话、群聊整行拖到目录上，或拖到「＋ 新建目录」上先建再放。
// 隔离 Hub、全新数据目录；拖拽用 CDP 的拖拽拦截走真实的 dragstart → dragover → drop，不占用真实鼠标。
// 会话用 PowerShell，不发任何模型请求。手动运行，不在 npm test 清单里。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261113-folder-drag-ui');
const report = { ok: false, checks: [], screenshots: [] };
function freePort() {
  return new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => {
    const port = server.address().port; server.close(() => resolve(port));
  }); });
}
async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-folder-drag-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  for (const dir of [home, data, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(root, 'workspaces/group')]) fs.mkdirSync(dir, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0' };
  let hub, cdp, intercepted = null;
  const check = (name, value) => { assert.ok(value, name); report.checks.push(name); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(100); }
    throw new Error('Timeout: ' + label);
  }
  const center = selector => cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing ' + ${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden ' + ${JSON.stringify(selector)});return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`);
  async function click(selector) {
    const point = await center(selector);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  // Hover can reveal inline actions and change the width of the heading.
  // Observe both hit tests, then click the actual leading chevron.
  async function clickFolder(selector) {
    const p = await center(selector);
    const hit = () => cdp.eval(`(() => {
      const button=document.querySelector(${JSON.stringify(selector)}), r=button.getBoundingClientRect();
      const el=document.elementFromPoint(${p.x},${p.y});
      return [Math.round(r.width),['toggle','archive','new-session','rename','remove'].indexOf(el?.closest('[data-folder-action]')?.dataset.folderAction)];
    })()`);
    const prior = await hit();
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:0,...p});
    await cdp.eval('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    const current = await hit();
    if (process.argv.includes('--header-center')) {
      const metrics=await cdp.eval(`(() => {
        const b=document.querySelector(${JSON.stringify(selector)}), h=b.parentElement;
        const label=b.querySelector('.sidebar-folder-name');
        const buttons=[...h.querySelectorAll('.sidebar-folder-action')];
        const measures=buttons.map(e=>{
          const r=e.getBoundingClientRect();
          return [Math.round(r.width),Math.round(r.height),e.scrollWidth-e.clientWidth,
            document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('button')===e];
        });
        return [label.scrollWidth-label.clientWidth,h.scrollWidth-h.clientWidth,measures];
      })()`);
      console.log('DRAG_CENTER',JSON.stringify([...prior,...current,...metrics]));
      check('移到目录标题中点后点到的是展开或折叠',prior[1]===0&&current[1]===0);
      check('目录名完整，四个操作都可命中',metrics[0]<=1&&metrics[1]<=1&&metrics[2].length===4&&
        metrics[2].every(([w,h,spill,ok])=>w>=20&&h>=20&&spill<=1&&ok));
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,clickCount:1,...p});
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',buttons:0,clickCount:1,...p});
      return;
    }
    const arrow = selector+' .sidebar-folder-chev';
    const q = await center(arrow);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:0,...q});
    const inside = await cdp.eval(`document.elementFromPoint(${q.x},${q.y})?.closest('button')===document.querySelector(${JSON.stringify(selector)})`);
    console.log('DRAG_HEADER',JSON.stringify([...prior,...current,inside]));
    check('鼠标实际命中折叠箭头所在的按钮',inside);
    await click(arrow);
  }
  // 按住一行拖到目标上方并停住（还没松手），返回松手用的函数。
  async function dragOver(fromSelector, toSelector) {
    const from = await center(fromSelector);
    intercepted = null;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...from });
    for (let step = 1; step <= 4 && !intercepted; step++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: from.x + step * 6, y: from.y + step * 6 });
      await sleep(80);
    }
    for (const end = Date.now() + 3000; !intercepted && Date.now() < end;) await sleep(50);
    assert.ok(intercepted, '按住这一行拖动后，浏览器开始了拖拽：' + fromSelector);
    const data = intercepted, to = await center(toSelector);
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', data, ...to });
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', data, ...to });
    return async () => {
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', data, ...to });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...to });
    };
  }
  const drag = async (from, to) => (await dragOver(from, to))();
  async function shot(name) {
    await sleep(200);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
    report.screenshots.push(name + '.png');
  }
  async function nameDialog(text) {
    await until(`!!document.querySelector('.hub-name-dialog input')`, 'name dialog');
    await cdp.eval(`document.querySelector('.hub-name-dialog input').focus()`);
    await cdp.send('Input.insertText', { text });
    await click('.hub-name-dialog button.primary');
    await until(`!document.querySelector('.hub-name-dialog')`, 'name dialog closed');
  }
  const folderOf = id => cdp.eval(`document.querySelector('#session-list [data-session-id="${id}"], #session-list [data-meeting-id="${id}"]')?.closest('.sidebar-folder')?.querySelector('.sidebar-folder-name')?.textContent || ''`);
  const row = id => `#session-list [data-session-id="${id}"], #session-list [data-meeting-id="${id}"]`;
  const folder = name => cdp.eval(`[...document.querySelectorAll('#session-list .sidebar-folder')].find(f => f.querySelector('.sidebar-folder-name')?.textContent === ${JSON.stringify(name)})?.dataset.sidebarFolder || ''`);
  const stored = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'sidebar-folders.json'), 'utf8')); } catch { return { folders: [], assignments: {} }; } };
  const locationOf = id => cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#session-list [data-session-id="${id}"]')].find(el=>el.getClientRects().length);
    const f = row?.closest('.sidebar-folder');
    const key = f?.dataset.sidebarFolder;
    const zone = !row ? 'missing' : !f ? 'bare' : ['unclassified','auto','grouped'].includes(key) ? key : 'custom';
    return { zone, source: f?.dataset.autoGroup || '', top: !!f?.classList.contains('is-unclassified') };
  })()`);
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'folder-drag', extraEnv: env });
    cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    cdp.ws.on('message', raw => { try { const msg = JSON.parse(raw.toString()); if (msg.method === 'Input.dragIntercepted') intercepted = msg.params.data; } catch { /* not a drag event */ } });
    await until(`!!document.querySelector('#session-list [data-folder-create]')`, 'sidebar ready');
    const classic = process.argv.includes('--s2-off');
    if (classic) {
      await cdp.eval(`(()=>{window.__dragReload=1;localStorage.setItem('hubSidebarS2','off');setTimeout(()=>location.reload(),60);return 1})()`);
      await until(`!window.__dragReload && !!document.querySelector('#session-list [data-folder-create]')`, 'classic sidebar');
    }
    check('侧栏布局符合本轮选择', await cdp.eval(`document.documentElement.hasAttribute('data-sidebar-s2')`) === !classic);
    const returnVisible = () => cdp.eval(`!!document.querySelector('#session-list [data-folder-return]')?.getClientRects().length`);
    // S2 Opus B（2026-12-10）：新建目录在页签行「⋯」菜单里；列表里的「新建目录」只在拖动时浮出当落点。
    const openCreate = async () => {
      if (await cdp.eval(`(() => { const e = document.querySelector('#session-list [data-folder-create]'); const r = e && e.getBoundingClientRect(); return !!(r && r.width && r.height && getComputedStyle(e).visibility !== 'hidden'); })()`)) return click('#session-list [data-folder-create]');
      await click('#session-sidebar [data-s2-tool="more"]');
      await until(`!!document.querySelector('#sidebar-s2-menu [data-sidebar-control="folder-create"]')`, 'more menu');
      await click('#sidebar-s2-menu [data-sidebar-control="folder-create"]');
    };
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Input.setInterceptDrags', { enabled: true });

    // 准备：两个 PowerShell 会话、一个空群聊（本地夹具，不启动任何 AI）、一个目录「接口项目」。
    const ids = await cdp.eval(`(async () => { const ipc = require('electron').ipcRenderer;
      const a = await ipc.invoke('create-session', 'powershell'), b = await ipc.invoke('create-session', 'powershell');
      const g = await ipc.invoke('create-meeting', { title: '拖拽测试群', workspace: ${JSON.stringify(path.join(root, 'workspaces/group'))}, slots: [] });
      return { a: a.id || a.hubId || a, b: b.id || b.hubId || b, g: g.id }; })()`);
    await until(`!!document.querySelector('#session-list [data-session-id="${ids.a}"]') && !!document.querySelector('#session-list [data-session-id="${ids.b}"]') && !!document.querySelector('#session-list [data-meeting-id="${ids.g}"]')`, 'rows rendered');
    await openCreate();
    await nameDialog('接口项目');
    await until(`[...document.querySelectorAll('#session-list .sidebar-folder-name')].some(n => n.textContent === '接口项目')`, 'folder created');
    const project = await folder('接口项目');
    const before = await locationOf(ids.b);
    console.log('DRAG_ZONE', before.zone);
    check('会话起初未手动指定目录 · ' + before.zone, (before.zone === 'unclassified' && before.top ||
      before.zone === 'auto' && !!before.source) && !('session:' + ids.b in stored().assignments));
    check('会话和群聊这一行可以拖', await cdp.eval(`['${ids.a}','${ids.b}','${ids.g}'].every(id => document.querySelector('#session-list [data-session-id="' + id + '"], #session-list [data-meeting-id="' + id + '"]').draggable)`));
    await shot('20261113-folder-drag-01-before-1440');

    // 1. 把会话拖到目录上：拖过去时目录高亮，松手后会话进了这个目录，并写进了数据文件。
    const release = await dragOver(row(ids.a), `#session-list .sidebar-folder[data-sidebar-folder="${project}"]`);
    check('从未分类拖出时没有重复的未分类区域', !(await returnVisible()));
    check('拖到目录上方时，这个目录高亮', await cdp.eval(`document.querySelector('#session-list .sidebar-folder[data-sidebar-folder="${project}"]').classList.contains('drop-target') && document.getElementById('session-list').classList.contains('folder-dragging')`));
    await shot('20261113-folder-drag-02-hover-1440');
    await release();
    await until(`document.querySelector('#session-list [data-session-id="${ids.a}"]')?.closest('.sidebar-folder')?.dataset.sidebarFolder === '${project}'`, 'session moved');
    check('松手后会话进了「接口项目」', await folderOf(ids.a) === '接口项目');
    check('松手后高亮消失', await cdp.eval(`!document.querySelector('#session-list .drop-target') && !document.getElementById('session-list').classList.contains('folder-dragging')`));
    check('归属写进了数据文件', stored().assignments['session:' + ids.a] === project);
    // 未分类不再渲染标题，打开自动归组时会显示在相应工作目录中。
    const untouched = await locationOf(ids.b);
    check('没拖的会话还在原位置 · ' + before.zone + ' → ' + untouched.zone,
      untouched.zone === before.zone && untouched.source === before.source && untouched.top === before.top
      && !('session:' + ids.b in stored().assignments));

    // 2. 群聊整行同样能拖。
    await drag(row(ids.g), `#session-list .sidebar-folder[data-sidebar-folder="${project}"]`);
    await until(`document.querySelector('#session-list [data-meeting-id="${ids.g}"]')?.closest('.sidebar-folder')?.dataset.sidebarFolder === '${project}'`, 'group moved');
    check('群聊拖进了「接口项目」', stored().assignments['meeting:' + ids.g] === project);
    await shot('20261113-folder-drag-03-moved-1440');

    // 3. 目录折叠着也能放：拖到目录标题上。
    await clickFolder(`#session-list .sidebar-folder[data-sidebar-folder="${project}"] .sidebar-folder-toggle`);
    await until(`!document.querySelector('#session-list .sidebar-folder[data-sidebar-folder="${project}"] .sidebar-folder-body')`, 'folder collapsed');
    await drag(row(ids.b), `#session-list .sidebar-folder[data-sidebar-folder="${project}"] .sidebar-folder-toggle`);
    await until(`(() => { const f = document.querySelector('#session-list .sidebar-folder[data-sidebar-folder="${project}"]'); return f?.querySelector('.sidebar-folder-count')?.textContent === '3' || f?.querySelector('.s2-fnote')?.textContent === '共 3 个'; })()`, 'collapsed folder count');
    check('拖到折叠的目录标题上也能放进去（数量变成 3）', stored().assignments['session:' + ids.b] === project);
    await clickFolder(`#session-list .sidebar-folder[data-sidebar-folder="${project}"] .sidebar-folder-toggle`);
    await until(`!!document.querySelector('#session-list [data-session-id="${ids.b}"]')`, 'folder expanded');

    // 4. 拖回「未分类」。这时「未分类」是空的、排在被拖那一行的上方：拖动开始时页面不能有任何挪位，否则浏览器会取消拖拽。
    const loose = '#session-list [data-folder-return]';
    check('未分类为空时不占行', !(await returnVisible()) && await cdp.eval(`!document.querySelector('#session-list .sidebar-folder:is([data-sidebar-folder="unclassified"],[data-sidebar-folder="auto"])')`));
    const top = await center(row(ids.b));
    const dropBack = await dragOver(row(ids.b), loose);
    const during = await center(row(ids.b));
    const dims = await cdp.eval(`(()=>{
      const t=document.querySelector('${loose}'), r=t.getBoundingClientRect(), zone=t.closest('.sidebar-folder-tools'),
        create=zone.querySelector('[data-folder-create]'), a=create.getBoundingClientRect(), list=document.getElementById('session-list');
      return [t.classList.contains('drop-target'),r.width,r.height,Math.max(0,Math.min(a.right,r.right)-Math.max(a.left,r.left))*Math.max(0,Math.min(a.bottom,r.bottom)-Math.max(a.top,r.top)),list.scrollWidth-list.clientWidth,t.scrollWidth-t.clientWidth,create.scrollWidth-create.clientWidth];
    })()`);
    console.log('DRAG_GEOMETRY',JSON.stringify([top.y-during.y,...dims]));
    check('原会话不挪位、未分类可放且高亮、新建目录不重叠或溢出', Math.abs(top.y-during.y)<=1 && dims[0] && dims[1]>=36 && dims[2]>=20 && dims.slice(3).every(x=>x<=1));
    await dropBack();
    check('松开立即收回空位', !(await returnVisible()));
    await until(`document.querySelector('#session-list [data-session-id="${ids.b}"]')?.closest('.sidebar-folder')?.dataset.sidebarFolder === '${before.zone}'`, 'back to unassigned');
    assert.deepEqual(await locationOf(ids.b), before, '拖回后出现在原区域');
    check('拖回「未分类」后归属清掉', !('session:' + ids.b in stored().assignments));
    check('同目录的其他会话和群聊仍在', stored().assignments['session:' + ids.a] === project && stored().assignments['meeting:' + ids.g] === project);

    // 5. 拖到「＋ 新建目录」上：弹出起名框，保存后新目录里就是这个会话。
    await drag(row(ids.b), '#session-list [data-folder-create]');
    await nameDialog('临时调研');
    await until(`document.querySelector('#session-list [data-session-id="${ids.b}"]')?.closest('.sidebar-folder')?.querySelector('.sidebar-folder-name')?.textContent === '临时调研'`, 'created and moved');
    check('拖到「新建目录」上：建好目录并直接放进去', stored().folders.some(f => f.name === '临时调研' && stored().assignments['session:' + ids.b] === f.id));

    // 6. 原有操作不受影响：点一下仍是打开会话；1440×900 下侧栏没有横向溢出。
    await click(`#session-list [data-session-id="${ids.a}"]`);
    await until(`document.querySelector('#session-list [data-session-id="${ids.a}"]')?.classList.contains('selected')`, 'click selects');
    check('点一下仍然是打开会话', true);
    check('侧栏没有横向溢出', await cdp.eval(`(() => { const l = document.getElementById('session-list'); return l.scrollWidth <= l.clientWidth + 1; })()`));
    await shot('20261113-folder-drag-04-final-1440');
    report.ok = true;
  } finally {
    fs.writeFileSync(path.join(out, '20261113-folder-drag-e2e.json'), JSON.stringify(report, null, 2));
    try { cdp?.close?.(); } catch { /* already closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
main().then(() => { console.log(`PASS ${report.checks.length} checks`); process.exit(0); }, error => { console.error('FAIL', error.message, '\nchecks passed:', report.checks.length); process.exit(1); });
