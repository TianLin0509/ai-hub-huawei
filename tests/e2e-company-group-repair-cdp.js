'use strict';
// 实际启动定位中心、建群页和工具体检。只在独立目录提供一个缺文件的 DSH，禁止安装和下载。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const port = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const direct = process.argv.includes('--direct-group');
const result = { ok: false, entry: direct ? 'group' : 'session' };
function fixture(root) {
  const tools = path.join(root, 'tools');
  const version = '0.3.0-rc.4+tui.0.21.4';
  const dir = 'dsh/' + version;
  const pkg = path.join(tools, dir, 'node_modules/@deepseek-ai/dsh');
  fs.mkdirSync(path.join(pkg, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', bin: { dsh: 'lib/bin.js' }, engines: { node: '>=22' },
  }));
  fs.writeFileSync(path.join(pkg, 'lib/bin.js'), 'req' + "uire('./missing-module')");
  // 和组件登记表一致，核心和界面包均存在，只有启动时加载的依赖丢失。
  const tui = path.join(tools, dir, 'node_modules/@deepseek-harness-tui/dsh-tui');
  fs.mkdirSync(tui, { recursive: true });
  fs.writeFileSync(path.join(tui, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.21.4' }));
  fs.writeFileSync(path.join(tools, 'installed.json'), JSON.stringify({ schema: 1,
    tools: { dsh: { version, dir, installedAt: new Date().toISOString(), sha256: 'a'.repeat(64) } } }));
  const home = path.join(root, 'home');
  const emptySource = JSON.stringify([{ id: 'local', name: '离线', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/' }]);
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const sys = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  for (const sub of ['home', 'app', 'local', 'workspace']) fs.mkdirSync(path.join(root, sub), { recursive: true });
  return { HOME: home, USERPROFILE: home, APPDATA: path.join(root, 'app'), LOCALAPPDATA: path.join(root, 'local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspace'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CLI_TOOLS_DIR: tools,
    AI_HUB_UPDATE_SOURCES: emptySource, AI_HUB_CLI_COMPONENTS_SOURCES: emptySource, QINGZHOU_NO_OS_PROXY: '1',
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    CLAUDE_HUB_ATTENDANCE_TIMER: '0', AI_HUB_OPENX_RECORD: '0', NVM_HOME: '', NVM_SYMLINK: '',
    [pathKey]: [path.dirname(process.execPath), sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(';') };
}

async function run() {
  if (require('../core/distribution').target !== 'company') throw Error('只支持带工具体检的发行版');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-repair-'));
  const output = process.env.HUB_GROUP_TEST_SHOTS;
  let hub, c;
  const ev = expr => c.eval(expr);
  async function wait(expr, label, timeout = 30000) {
    const end = Date.now() + timeout;
    do {
      const x = await ev(expr);
      if (x) return x;
      await sleep(100);
    } while (Date.now() < end);
    result.screen = await ev(`(() => {
      const card = document.querySelector('.new-session-option[data-kind=deepseek]');
      return {
        intent: window.LaunchCenter?.getActiveIntent?.(), state: window.LaunchF1?.kindState?.('deepseek'),
        harness: card?.dataset.harness, installed: card?.dataset.installed,
        repair: !!document.querySelector('#mcm-f2-repair [data-mcm-install-kind=deepseek-acp]'),
        ready: Array.from(document.querySelectorAll('#mcm-f2-ready [data-mcm-add-kind]'), b => b.dataset.mcmAddKind),
        notice: document.querySelector('#mcm-members-missing:not([hidden]) span')?.textContent,
        dialogs: Array.from(document.querySelectorAll('dialog[open]'), el => el.id)
      };
    })()`);
    await shot('timeout');
    throw Error('等不到' + label);
  }
  async function click(selector) {
    const point = await wait(`(() => {
      const b = document.querySelector(${JSON.stringify(selector)});
      if (!b) return;
      b.scrollIntoView({block:'nearest',behavior:'instant'});
      const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      return r.width&&r.height&&b.contains(document.elementFromPoint(x,y))?{x,y}:null;
    })()`, selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await c.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    await sleep(160);
  }
  async function shot(label) {
    if (!output) return;
    const frame = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(output, '20261230-group-' + label + '.png'), Buffer.from(frame.data, 'base64'));
  }
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await port(), label: 'group-repair',
      windowMode: 'hidden', extraEnv: fixture(root),
      ...(process.env.HUB_DRIVER_TEST_ENTRY ? { entryPath: path.resolve(process.env.HUB_DRIVER_TEST_ENTRY) } : {}) });
    c = await connectFirstPage(hub, null, { commandTimeoutMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('!!window.LaunchCenter && !!window.LaunchF1 && !!window.__envCheck && !!window.openMeetingCreateModal', '启动中心', 60000);
    await ev(`(() => {
      document.querySelectorAll('dialog[open]').forEach(d => d.close());
      const ipc = require('electron').ipcRenderer, invoke = ipc.invoke.bind(ipc);
      window.__groupChecks = { installs: [], opened: [] };
      ipc.invoke = async (ch, ...args) => {
        if (ch === 'cli-tools:install' || ch === 'harness:apply-fix') {
          window.__groupChecks.installs.push(args[0].id);
          return {ok:false, error:'测试阻止安装'};
        }
        return invoke(ch, ...args);
      };
      const open = window.__envCheck.open.bind(window.__envCheck);
      window.__envCheck.open = options => { window.__groupChecks.opened.push(options.focus); return open(options); };
      window.LaunchCenter.open(${JSON.stringify(result.entry)});
      return true;
    })()`);
    const card = '.new-session-option[data-kind=deepseek]';
    result.probe = await ev("require('electron').ipcRenderer.invoke('harness:locate', {id:'dsh',fresh:true}).then(r=>r?.verdict || 'unknown')");
    const group = '#mcm-f2-repair [data-mcm-install-kind=deepseek-acp]';
    result.verdict = await wait(`(() => { const v = document.querySelector('${card}')?.dataset.harness;return ['broken','too-old'].includes(v) && v;})()`, '定位到缺失的 DSH 依赖', 60000);
    if (!direct) await click('.lc-f1-tabs [data-launch-intent=group]');
    await wait(`document.querySelector('${group}')?.innerText.includes('去处理')`, '群聊的去处理按钮');
    const notice = "document.querySelector('#mcm-members-missing:not([hidden]) span')?.textContent";
    await wait(notice + "?.includes('暂时没有可用的群聊工具')", '检测结束后提示没有可用的群聊工具');
    await click('#mcm-f2-topic');
    await c.send('Input.insertText', { text: '核对上季评审纪要，保留原稿' });
    await shot('before');
    await click(group);
    await wait('window.__groupChecks.opened.length || window.__groupChecks.installs.length', '点击响应', 8000);
    Object.assign(result, await ev('window.__groupChecks'));
    result.action = await ev(`document.querySelector('${group} .mcm-f2-install')?.innerText`);
    await shot('clicked');
    assert.deepEqual(result.installs, [], '去处理不能代用户重装');
    assert.deepEqual(result.opened, ['dsh']);
    await wait(`!!document.querySelector('#env-check-dialog[open] [data-ec-id=dsh]')?.getClientRects().length`, '体检的 DSH 行', 60000);
    result.row = true;
    await shot('diagnosis');
    for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent',
      { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await wait("!document.querySelector('#env-check-dialog[open]')", '关闭体检');
    result.draft = await ev(`window.LaunchCenter.getActiveIntent()==='group' && !!document.querySelector('#mcm-f2-topic')?.getClientRects().length && document.querySelector('#mcm-f2-topic').value==='核对上季评审纪要，保留原稿'`);
    assert.ok(result.draft, '退出体检后原群聊草稿保持可见');
    await shot('back');
    const noticeBefore = await ev(notice + " || ''");
    const member = '[data-gmd-kind="deepseek-acp"]';
    await click('[data-mcm-card="0"]');
    const detail = await wait(`(() => {
      const b = document.querySelector('${member}');
      return b?.getClientRects().length && [b.querySelector('small').textContent, b.title];
    })()`, '成员配置中的 DSH');
    await shot('member');
    // 经原有检测事件模拟修复完成，面板应自动同步，而非还显示「去处理」。
    await ev("require('electron').ipcRenderer.emit('harness:changed', {}, {id:'dsh',result:{id:'dsh',verdict:'ok',reason:'',chosen:{}}}); true");
    await wait(`!!document.querySelector('#mcm-f2-ready [data-mcm-add-kind=deepseek-acp]') && !document.querySelector('${group}')`, '恢复后可直接选用', 5000);
    result.refreshed = true;
    const noticeAfter = await ev(notice + " || ''");
    result.notice = { before: noticeBefore, after: noticeAfter };
    assert.match(noticeBefore, /暂时没有可用的群聊工具/);
    assert.match(detail[0], /去处理/);
    assert.match(detail[1], /体检/);
    assert.match(noticeAfter, /有成员的工具仍不可用/);
    await wait(`document.querySelector('${member}')?.getAttribute('aria-disabled') !== 'true' && !!document.querySelector('${member}')?.getClientRects().length`, '已打开的成员配置同步恢复', 5000);
    await click(member);
    await wait(`document.querySelector('${member}')?.getAttribute('aria-checked') === 'true'`, '当前成员可改用已恢复的 DSH', 5000);
    await shot('member-ready');
    assert.match(await ev(notice + " || ''"), /有成员的工具仍不可用/);
    await click('[data-gmd-nav="1"]');
    await wait(`document.querySelector('${member}')?.getAttribute('aria-checked') === 'false'`, '第二位成员仍需更换工具', 5000);
    await click(member);
    await wait(`document.querySelector('${member}')?.getAttribute('aria-checked') === 'true'`, '第二位成员改用已恢复的 DSH', 5000);
    await click('.gmd-done');
    await wait("document.querySelector('#mcm-members-missing')?.hidden === true", '所有成员可用后提示消失', 5000);
    result.notice.resolved = true;
    await shot('ready');
    assert.equal(await ev("document.querySelector('#mcm-f2-topic').value"), '核对上季评审纪要，保留原稿');
    result.memberUpdated = true;
    assert.deepEqual(await ev('window.__groupChecks.installs'), []);
    result.ok = true;
  } finally {
    c?.close?.();
    if (hub) await gracefulQuit(hub);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
  }
}
run().then(() => { console.log('GROUP_REPAIR', JSON.stringify(result)); }, error => {
  console.error('GROUP_REPAIR', JSON.stringify(result), error.message);
  process.exitCode = 1;
});
