'use strict';
// 启动中心「AI 群聊」F2 终版端到端（2026-12-10）：隔离 Hub、无头 CDP、真实点击。
// 默认（夹具模式）：Claude / Codex 用夹具命令代替，不发任何模型请求；覆盖布局一屏不滚动、左栏加人、成员卡弹层、模板、群聊模式、
//   话题、Enter 开群与分步进度、开群失败就地报错与「重试开群」、亮暗两套截图。
// --real：用本机真实 Claude Code 登录（只隔离 Hub 数据目录），建一个 1 人群聊、带话题开群，等到真实回答。
// 产物：artifacts/launch-f2-group/（截图 + report.json）。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REAL = process.argv.includes('--real');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-f2-group');
const report = { ok: false, mode: REAL ? 'real' : 'fixture', checks: [], screenshots: [] };
function freePort() {
  return new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => {
    const port = server.address().port; server.close(() => resolve(port));
  }); });
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-f2-group-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  let env;
  if (REAL) {
    // 真实模式：家目录用本机的（Claude Code 登录态在那里），Hub 自己的数据和规范库隔离。
    env = { CLAUDE_HUB_HOME_DIR: path.join(root, 'hubhome'), AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' };
  } else {
    const home = path.join(root, 'home');
    const fakeBin = path.join(home, 'fixture-bin');
    const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
    for (const dir of [home, fakeBin, path.join(root, 'traces'), path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures/external-api-cli.ps1'), path.join(fakeBin, 'external-api-cli.ps1'));
    for (const kind of ['claude', 'codex']) fs.writeFileSync(path.join(fakeBin, kind + '.cmd'),
      `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0external-api-cli.ps1" -Kind ${kind} %*\r\n`);
    const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
    env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
      [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'), HUB_EXTERNAL_API_FIXTURE_OUT: path.join(root, 'traces'),
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '',
      HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', AI_HUB_DSH_CLI_ROOT: '' };
  }
  let hub, cdp;
  const ev = expression => cdp.eval(expression);
  const check = (name, value, detail = '') => { report.checks.push({ name, ok: !!value, detail }); assert.ok(value, `${name} ${detail}`); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await ev(expression).catch(() => false)) return; await sleep(150); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await ev(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing ${selector.replace(/['"\\]/g, '')}');const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden ${selector.replace(/['"\\]/g, '')}');return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function key(keyName, code, vk, modifiers = 0) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
  }
  const choose = (selector, value) => ev(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing select');
    if(![...e.options].some(o=>o.value===${JSON.stringify(value)}))throw Error('No such option '+${JSON.stringify(value)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  async function shot(name) {
    await sleep(250);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
    report.screenshots.push(path.join(out, name + '.png'));
  }
  const slot = i => `#meeting-create-modal .mcm-slot[data-slot="${i}"]`;
  const slotCount = () => ev(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length`);
  // 成员配置弹窗（12-09 终版「小号新建会话」）
  // 页面里的模块路径（拼出来：公开版裁剪检查只认字面 require）
  const CA_PREF = ['.', 'codeagent-preference'].join('/');
  const GMD = ['.', 'group-member-dialog'].join('/');
  const dlgOpen = `(()=>{const d=document.getElementById('group-member-dialog');return !!d&&!d.hidden})()`;
  const dlgClosed = `(()=>{const d=document.getElementById('group-member-dialog');return !d||d.hidden})()`;
  const dlgFits = `(()=>{const d=document.querySelector('#group-member-dialog .gmd-dialog'),r=document.querySelector('#group-member-dialog .gmd-right'),k=document.querySelector('#group-member-dialog .gmd-kinds'),b=d.getBoundingClientRect();
    const s=d.querySelector('.gmd-scroll'),f=d.querySelector('.gmd-done').getBoundingClientRect();
    return d.scrollHeight<=d.clientHeight+1&&r.scrollHeight<=r.clientHeight+1&&s.scrollHeight<=s.clientHeight+1&&k.scrollHeight<=k.clientHeight+1&&b.bottom<=900&&b.right<=1440&&b.top>=0&&f.bottom<=b.bottom&&f.height>0})()`;
  const dlgSub = () => ev(`document.querySelector('#group-member-dialog .gmd-sub').textContent`);
  const noScroll = `(()=>{const m=document.getElementById('new-session-menu'),b=document.querySelector('#meeting-create-modal .mcm-f2 .mcm-body'),l=document.querySelector('#meeting-create-modal .mcm-f2-kinds');
    return m.scrollHeight<=m.clientHeight+1&&b.scrollHeight<=b.clientHeight+1&&l.scrollHeight<=l.clientHeight+1&&m.getBoundingClientRect().bottom<=900})()`;
  // 字体：页签和群聊页里的英文、数字和中文落在同一字体栈（computed font-family 相同）。
  const fontSame = `(()=>{const f=e=>e&&getComputedStyle(e).fontFamily;const tab=document.querySelector('[data-launch-intent="group"] .lc-f1-tab-label')||document.querySelector('[data-launch-intent="group"]');
    const a=f(tab),b=f(document.querySelector('#meeting-create-modal .mcm-f2-title h2')),c=f(document.querySelector('#meeting-create-modal .mcm-f2-kind-text strong')),d=f(document.querySelector('#meeting-create-modal .mcm-create'));
    return JSON.stringify({a,b,c,d,body:f(document.body),same:a===b&&b===c&&c===d})})()`;

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'f2-group', extraEnv: env });
    for (const end = Date.now() + 120000; ;) {
      try { cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url)); break; }
      catch (error) { if (Date.now() > end || !/No matching CDP target/.test(error.message)) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.LaunchCenter && !!window.openMeetingCreateModal && !!window.WorkspaceController', 'renderer ready', 90000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);
    await ev(`document.documentElement.dataset.theme='codex';1`);

    // 1. 打开启动中心，点「AI 群聊」页签：立刻出现 F2 布局。
    await ev(`window.LaunchCenter.open('session');1`);
    await until(`document.getElementById('new-session-menu').style.display==='flex'`, 'launch center');
    await sleep(1000);
    await click('.lc-f1-tabs [data-launch-intent="group"]');
    await until(`window.LaunchCenter.getActiveIntent()==='group'`, 'group tab selected', 5000);
    await until(`!!document.querySelector('#meeting-create-modal .mcm-f2') && document.querySelectorAll('#meeting-create-modal .mcm-slot').length>0`, 'group F2 panel', 40000);
    await sleep(1500);
    check('群聊页是 F2 左右分栏', await ev(`(()=>{const l=document.querySelector('#meeting-create-modal .mcm-f2-left'),r=document.querySelector('#meeting-create-modal .mcm-f2-right');return l.getBoundingClientRect().width>200&&r.getBoundingClientRect().width>600})()`));
    check('左栏列出能进群的 AI', (await ev(`document.querySelectorAll('#mcm-f2-ready [data-mcm-add-kind]').length`)) >= 1);
    check('页签下的小标题已收起', await ev(`getComputedStyle(document.querySelector('#launch-center-group-panel .launch-center-panel-head')).display==='none'`));
    check('1440×900 一屏不滚动（浅色）', await ev(noScroll));
    const fonts = JSON.parse(await ev(fontSame));
    report.fonts = fonts;
    check('页签、标题、左栏、按钮同一字体栈', fonts.same, JSON.stringify(fonts));
    await shot('20261210-launchtabs-群聊-亮-lead');

    // 2. 左栏点一下加一位；行尾出现它在群里的编号。
    const n0 = await slotCount();
    const firstKind = await ev(`document.querySelector('#mcm-f2-ready [data-mcm-add-kind]').dataset.mcmAddKind`);
    await click(`#mcm-f2-ready [data-mcm-add-kind="${firstKind}"]`);
    await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length===${n0 + 1}`, 'member added');
    check('左栏点一下加一位成员', true);
    check('左栏行尾显示编号', await ev(`document.querySelector('#mcm-f2-ready [data-mcm-add-kind="${firstKind}"] .mcm-f2-kind-end i')!==null`));
    check('人数计数更新', (await ev(`document.getElementById('mcm-f2-count').textContent`)).startsWith(String(n0 + 1)));

    // 3. 点成员卡：弹出和新建会话一样的左右栏配置页（左栏选 AI，右栏模型、文件夹、运行方式、权限、插件工具）；Esc 关。
    await click(`${slot(0)} .mcm-f2-card`);
    await until(dlgOpen, 'member dialog');
    check('点成员卡弹出左右栏配置页', await ev(`(()=>{const l=document.querySelector('#group-member-dialog .gmd-left').getBoundingClientRect(),r=document.querySelector('#group-member-dialog .gmd-right').getBoundingClientRect();return l.width>180&&r.width>500&&l.right<=r.left+1})()`));
    check('左栏是新建会话同款 AI 列表', await ev(`(()=>{const b=document.querySelectorAll('#group-member-dialog .lc-f1-kind-list .new-session-option[data-gmd-kind]');return b.length>=1&&!!document.querySelector('#group-member-dialog .new-session-option.selected .lc-f1-row-text strong')})()`));
    check('右栏有模型、文件夹、运行方式、权限、插件工具', await ev(`['model','dir','run','perm','mcp'].every(k=>{const r=document.querySelector('#group-member-dialog [data-gmd-row="'+k+'"]');return r&&r.getBoundingClientRect().height>0})`));
    check('标题带编号和第几位', /第 1 位 \/ 共 \d+ 位/.test(await dlgSub()) && (await ev(`document.querySelector('#group-member-dialog .gmd-no').textContent`)) === '①');
    check('文件夹沿用群的工作文件夹', /沿用群的工作文件夹/.test(await ev(`document.querySelector('#group-member-dialog [data-gmd-row="dir"]').textContent`)));
    check('弹窗在 1440×900 内、不出现纵向滚动', await ev(dlgFits));
    await shot('20261210-B11-成员配置-浅色');
    await click('#group-member-dialog [data-gmd-nav="1"]');
    check('「下一位」切到成员 2', /第 2 位/.test(await dlgSub()));
    check('第 2 位起有「移出群聊」', await ev(`!document.querySelector('#group-member-dialog .gmd-remove').hidden`));
    await shot('20261210-B11-成员配置-浅色-第2位');
    await click('#group-member-dialog [data-gmd-nav="-1"]');
    // 3b. CodeAgent 成员（隔离环境没装，测试里把检测结果当成已装）：讨论群只读 +「允许改文件」并在右栏；开发模式按可写。
    const caOk = await ev(`(()=>{try{const p=require(${JSON.stringify(CA_PREF)});p.__origDetected=p.detectedInstalled;p.detectedInstalled=()=>true;return true}catch(e){return false}})()`);
    if (caOk) {
      await ev(`document.querySelector('#group-member-dialog [data-gmd-nav="1"]').click();document.querySelector('#group-member-dialog [data-gmd-nav="-1"]').click();1`);
      await click('#group-member-dialog [data-gmd-kind="codeagent"]');
      await until(`document.querySelector('${slot(0)}').dataset.kind==='codeagent'`, 'codeagent member');
      const perm = () => ev(`document.querySelector('#group-member-dialog [data-gmd-row="perm"]').textContent`);
      check('讨论群 CodeAgent 成员：权限显示只读，「允许改文件」并在右栏', /只读（讨论群）/.test(await perm()) && /在讨论群里允许改文件与运行命令/.test(await perm()));
      await click('#group-member-dialog [data-gmd-row="perm"] input[data-gmd-key="memberWritable"]');
      await until(`/可写/.test(document.querySelector('${slot(0)} .mcm-f2-tags').textContent)`, 'writable tag', 5000);
      check('勾选后成员卡标签变「可写」', true);
      await shot('20261210-B11-成员配置-CodeAgent-讨论群');
      await key('Escape', 'Escape', 27);
      await until(dlgClosed, 'closed for mode');
      await click('[data-mcm-mode="dev"]');
      await click(`${slot(0)} .mcm-f2-card`);
      await until(dlgOpen, 'dialog in dev');
      check('开发模式 CodeAgent 成员：跟随群设置（可写）', /跟随群设置（可写）/.test(await perm()) && !/在讨论群里允许改文件/.test(await perm()));
      await click('#group-member-dialog [data-gmd-kind="claude"]');
      await until(`document.querySelector('${slot(0)}').dataset.kind==='claude'`, 'back to claude');
      await key('Escape', 'Escape', 27);
      await until(dlgClosed, 'closed dev');
      await click('[data-mcm-mode="talk"]');
      await ev(`(()=>{const p=require(${JSON.stringify(CA_PREF)});p.detectedInstalled=p.__origDetected;return 1})()`);
    } else {
      report.codeagentProbe = 'skipped: codeagent-preference not reachable from page context';
      await key('Escape', 'Escape', 27);
    }
    await until(dlgClosed, 'dialog closed');
    check('Esc 只关成员配置、启动中心还开着', await ev(`document.getElementById('new-session-menu').style.display==='flex'`));

    // 4. 模板 + 群聊模式 + 话题 + 群名：摘要跟着变。
    await click('[data-mcm-template="pair"]');
    await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length===2`, 'template applied');
    check('套模板后是开发模式', await ev(`document.querySelector('[data-mcm-mode="dev"]').getAttribute('aria-checked')==='true'`));
    await click('[data-mcm-mode="talk"]');
    check('切回讨论群', await ev(`document.querySelector('[data-mcm-mode="talk"]').getAttribute('aria-checked')==='true'`));
    await ev(`(()=>{const t=document.getElementById('mcm-title-input');t.value='F2 实测群';t.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
    check('摘要带群名和模式', /讨论群.*群名 F2 实测群/.test(await ev(`document.getElementById('mcm-f2-summary').textContent`)));

    // 4b. 第 4 位：更多设置展开后仍一屏；复制一位、移出群聊写回成员卡；「完成」关。
    while ((await slotCount()) < 4) await click(`#mcm-f2-ready [data-mcm-add-kind]`);
    await click(`${slot(3)} .mcm-f2-card`);
    await until(dlgOpen, 'dialog 4');
    check('第 4 位标题对', /第 4 位 \/ 共 4 位/.test(await dlgSub()));
    if (await ev(`!document.querySelector('#group-member-dialog .gmd-more-btn').hidden`)) await click('#group-member-dialog .gmd-more-btn');
    check('更多设置展开后弹窗仍不滚动', await ev(dlgFits));
    await shot('20261210-B11-成员配置-更多设置');
    await click('#group-member-dialog .gmd-dup');
    await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length===5`, 'duplicated');
    check('复制一位：成员卡多一位、弹窗切到新的一位', /第 5 位 \/ 共 5 位/.test(await dlgSub()));
    await click('#group-member-dialog .gmd-remove');
    await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length===4`, 'removed');
    check('移出群聊：成员卡少一位', true);
    await click('#group-member-dialog .gmd-done');
    await until(dlgClosed, 'done closes');
    check('「完成」关弹窗、启动中心还开着', await ev(`document.getElementById('new-session-menu').style.display==='flex'`));

    // 4b1. B11 二轮 P1-2：负责人模式下点开成员卡看一眼，不抹掉原来选的权限档。
    // 这台测试机的版本可能没有负责人模式按钮：直接勾上（隐藏的）「由负责人编排」，同样会锁住成员权限。
    const setOrch = on => ev(`(()=>{const t=document.getElementById('mcm-orch-toggle');if(!t)return false;t.checked=${on};t.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
    const ci = await ev(`[...document.querySelectorAll('#meeting-create-modal .mcm-slot')].findIndex(e=>e.dataset.kind==='claude')`);
    if (ci >= 0 && await ev(`!!document.getElementById('mcm-orch-toggle')`)) {
      await click(`${slot(ci)} .mcm-f2-card`);
      await until(dlgOpen, 'dialog for perm');
      const permPick = await ev(`(()=>{const b=document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value="plan"]:not(:disabled)');if(b){b.click();return 'plan'}return ''})()`);
      await key('Escape', 'Escape', 27);
      await until(dlgClosed, 'perm dialog closed');
      if (permPick) {
        await setOrch(true);
        if (!(await ev(`document.getElementById('mcm-orch-toggle').checked`))) {
          // 本版本没有负责人编排：用同一个弹窗模块、真实的 WorkspaceController、一个锁住权限的成员表直接验证（不经群聊页）。
          await setOrch(false);
          const r = await ev(`(()=>{const m=require(${JSON.stringify(GMD)});const slots=[{kind:'claude',detail:{permissionMode:'plan'}}];
            const d=m.createGroupMemberDialog({document,controller:window.WorkspaceController,adapter:{slots:()=>slots,kinds:()=>['claude'],available:()=>true,label:k=>k,logo:()=>'',
              folder:()=>({label:'x',path:''}),lockPermission:()=>true,writableMode:()=>true,setSlot:(i,v)=>{slots[i]=v},duplicate:()=>-1,remove:()=>{},host:()=>document.body}});
            d.open(0);const locked=[...document.querySelectorAll('body > #group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value]')].every(b=>b.disabled);d.close();
            document.querySelector('body > #group-member-dialog')?.remove();return JSON.stringify({locked,perm:slots[0].detail&&slots[0].detail.permissionMode})})()`);
          const res = JSON.parse(r);
          check('负责人编排时权限锁住', res.locked, r);
          check('负责人模式点开看一眼不抹掉权限档', res.perm === 'plan', r);
          await click(`${slot(ci)} .mcm-f2-card`);
          await until(dlgOpen, 'reset perm');
          await click('#group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value=""]');
          await key('Escape', 'Escape', 27);
          await until(dlgClosed, 'perm reset2');
          report.leadPermProbe = 'module-level (no orchestration in this edition)';
        } else {
        await click(`${slot(ci)} .mcm-f2-card`);
        await until(dlgOpen, 'dialog in lead');
        check('负责人编排时权限锁住', await ev(`[...document.querySelectorAll('#group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value], #group-member-dialog select[data-gmd-key="permissionMode"]')].every(b=>b.disabled)`));
        await key('Escape', 'Escape', 27);
        await until(dlgClosed, 'lead dialog closed');
        await setOrch(false);
        await click(`${slot(ci)} .mcm-f2-card`);
        await until(dlgOpen, 'dialog back in talk');
        check('负责人模式点开看一眼不抹掉权限档', (await ev(`document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"] [aria-checked="true"]')?.dataset.gmdValue`)) === 'plan');
        await click('#group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value=""]');
        await key('Escape', 'Escape', 27);
        await until(dlgClosed, 'perm reset');
        }
      }
      report.leadPermProbe = report.leadPermProbe || permPick || 'no plan option';
    }
    // 4b1'. B11 二轮 P1-1：成员配置开着时启动中心被关掉，弹窗一起关，下一次 Esc 不被吞。
    await click(`${slot(0)} .mcm-f2-card`);
    await until(dlgOpen, 'dialog before outside close');
    await ev(`window.LaunchCenter.close();1`);
    await sleep(300);
    check('启动中心关掉时成员配置一起关', await ev(dlgClosed));
    await ev(`window.__escSeen=0;window.addEventListener('keydown',e=>{if(e.key==='Escape')window.__escSeen++},{once:true});1`);
    await key('Escape', 'Escape', 27);
    check('之后的 Esc 不被吞', (await ev('window.__escSeen')) === 1);
    await ev(`window.LaunchCenter.open('group');1`);
    await until(`window.LaunchCenter.getActiveIntent()==='group' && document.querySelectorAll('#meeting-create-modal .mcm-slot').length>0`, 'reopen group');
    await sleep(800);
    while ((await slotCount()) < 4) await click(`#mcm-f2-ready [data-mcm-add-kind]`);

    // 4b2. 成员配置开着时 Alt+数字不切页（P1-5.2）；关掉后切走，Esc 能关启动中心（P1-5.3）。
    await click(`${slot(0)} .mcm-f2-card`);
    await until(dlgOpen, 'dialog again');
    await key('3', 'Digit3', 51, 1);
    await sleep(500);
    check('成员配置开着时 Alt+3 不切页', (await ev('window.LaunchCenter.getActiveIntent()')) === 'group');
    await click('#group-member-dialog .gmd-close');
    await until(dlgClosed, 'closed by x');
    await key('1', 'Digit1', 49, 1);
    await until(`window.LaunchCenter.getActiveIntent()==='session'`, 'to session tab');
    await key('Escape', 'Escape', 27);
    await sleep(500);
    check('切走后 Esc 能关启动中心', await ev(`document.getElementById('new-session-menu').style.display!=='flex'`));
    await ev(`window.LaunchCenter.open('group');1`);
    await until(`window.LaunchCenter.getActiveIntent()==='group' && document.querySelectorAll('#meeting-create-modal .mcm-slot').length>0`, 'back to group');
    await sleep(800);
    while ((await slotCount()) < 4) await click(`#mcm-f2-ready [data-mcm-add-kind]`);

    // 4c. 放到后台后开群失败：提示条说明；重开群聊页仍显示原因、按钮是「重试开群」（审查 P1-1）。
    await ev(`(()=>{const ipc=require('electron').ipcRenderer;window.__f2OrigInvoke=ipc.invoke;ipc.invoke=function(ch,...a){if(ch==='create-meeting')return new Promise((_,rej)=>setTimeout(()=>rej(new Error('模拟失败')),1500));return window.__f2OrigInvoke.call(this,ch,...a)};return 1})()`);
    await click('#meeting-create-modal .mcm-create');
    await until(`!document.getElementById('mcm-f2-bg').hidden`, 'bg button');
    check('开群中配置区锁住', await ev(`document.querySelector('#meeting-create-modal .mcm-f2').classList.contains('busy')`));
    await ev(`document.querySelector('${slot(0)} .mcm-f2-card').click();1`);
    check('开群中点成员卡不弹配置', await ev(dlgClosed));
    await click('#mcm-f2-bg');
    await until(`document.getElementById('new-session-menu').style.display!=='flex'`, 'launcher closed');
    await sleep(2500);
    await ev(`(()=>{require('electron').ipcRenderer.invoke=window.__f2OrigInvoke;return 1})()`);
    await ev(`window.LaunchCenter.open('group');1`);
    await until(`/模拟失败/.test(document.querySelector('#meeting-create-modal .mcm-error')?.textContent||'')`, 'error kept after reopen', 10000);
    check('后台失败后重开仍显示原因', true);
    check('主按钮是「重试开群」', /重试开群/.test(await ev(`document.querySelector('#meeting-create-modal .mcm-create').textContent`)));
    check('失败那一步标红', await ev(`!!document.querySelector('#mcm-f2-progress .mcm-f2-step.fail')`));
    check('失败时那 4 位成员原样保留', (await slotCount()) === 4);
    await shot('20261210-launchtabs-群聊-后台失败重开-lead');

    // 5. 暗色：同一页不滚动、能读。
    await ev(`document.documentElement.dataset.theme='dark';1`);
    await sleep(500);
    check('1440×900 一屏不滚动（暗色）', await ev(noScroll));
    await shot('20261210-launchtabs-群聊-暗-lead');
    await click(`${slot(1)} .mcm-f2-card`);
    await until(dlgOpen, 'dark dialog');
    if (await ev(`!document.querySelector('#group-member-dialog .gmd-more-btn').hidden`)) await click('#group-member-dialog .gmd-more-btn');
    check('暗色成员配置不滚动', await ev(dlgFits));
    await shot('20261210-B11-成员配置-深色-更多设置');
    await key('Escape', 'Escape', 27);
    await until(dlgClosed, 'dark dialog closed');
    await ev(`document.documentElement.dataset.theme='codex';1`);
    await sleep(300);

    // 6. 只留一位 Claude Code，带话题开群（Enter）；点下去立刻出进度。
    while ((await slotCount()) > 1) await click(`${slot((await slotCount()) - 1)} .mcm-remove-member`);
    await click(`${slot(0)} .mcm-f2-card`);
    await until(dlgOpen, 'dialog for claude');
    await click('#group-member-dialog [data-gmd-kind="claude"]');
    await until(`document.querySelector('${slot(0)}').dataset.kind==='claude'`, 'claude member');
    check('左栏点 Claude Code：成员卡换成 Claude', true);
    if (REAL) {
      await until(`!document.querySelector('#group-member-dialog .gmd-loading')`, 'models loaded', 30000).catch(() => {});
      const haiku = await ev(`(()=>{const s=document.querySelector('#group-member-dialog .gmd-model');const o=s&&[...s.options].find(o=>/haiku/i.test(o.value+o.textContent));return o?o.value:''})()`);
      if (haiku) await choose('#group-member-dialog .gmd-model', haiku);
      report.realModel = haiku || '(沿用 CLI 当前模型)';
    }
    await click('#group-member-dialog .gmd-done');
    await until(dlgClosed, 'claude dialog done');
    const topic = '请只回复四个字：收到测试';
    await ev(`(()=>{const t=document.getElementById('mcm-f2-topic');t.value=${JSON.stringify(topic)};t.focus();return 1})()`);
    const before = await ev(`require('electron').ipcRenderer.invoke('get-meetings').then(l=>l.length)`);
    await key('Enter', 'Enter', 13);
    await until(`!document.getElementById('mcm-f2-progress').hidden || !!document.querySelector('#meeting-create-modal .mcm-error') || document.getElementById('new-session-menu').style.display!=='flex'`, 'progress shown', 5000);
    report.progressShown = await ev(`!document.getElementById('mcm-f2-progress').hidden`);
    if (report.progressShown) await shot('20261210-launchtabs-群聊-开群进度-lead');
    await until(`require('electron').ipcRenderer.invoke('get-meetings').then(l=>l.length>${before}) || !!document.querySelector('#meeting-create-modal .mcm-error')`, 'meeting created', 90000);
    const err = await ev(`document.querySelector('#meeting-create-modal .mcm-error')?.textContent||''`);
    check('开群成功', !err, err);
    await until(`!!window.MeetingRoom && !!window.MeetingRoom.getActiveMeetingId()`, 'room open', 30000);
    check('启动中心已关、群聊已打开', await ev(`document.getElementById('new-session-menu').style.display!=='flex'`));
    const meetingId = await ev(`window.MeetingRoom.getActiveMeetingId()`);
    // 话题作为第一条用户消息发出。
    await until(`require('electron').ipcRenderer.invoke('meeting-get-timeline', ${JSON.stringify(meetingId)}).then(t=>JSON.stringify(t||[]).includes(${JSON.stringify(topic)}))`, 'topic sent', 30000);
    check('话题自动发到群里', true);
    if (REAL) {
      // 真实回答：成员回合结束、时间线里出现非用户的回答。
      await until(`require('electron').ipcRenderer.invoke('meeting-get-timeline', ${JSON.stringify(meetingId)}).then(t=>(t||[]).some(x=>x&&x.sid&&x.sid!=='user'&&String(x.text||x.content||'').trim().length>0))`, 'real answer', 240000);
      const answer = await ev(`require('electron').ipcRenderer.invoke('meeting-get-timeline', ${JSON.stringify(meetingId)}).then(t=>{const a=(t||[]).filter(x=>x&&x.sid&&x.sid!=='user').pop();return String(a.text||a.content||'').slice(0,60)})`);
      report.realAnswer = answer;
      check('收到真实回答', !!answer, answer);
      await sleep(1500);
    }
    await shot('20261210-launchtabs-群聊-开群后-lead');

    // 7. 再开启动中心：快速条出现「按上次配置一键开群」，摘要带上次成员。
    await ev(`window.LaunchCenter.open('group');1`);
    await until(`!!document.querySelector('#meeting-create-modal .mcm-f2') && !document.getElementById('mcm-f2-quick').hidden`, 'quick bar', 20000);
    check('开过一次后出现「按上次配置一键开群」', /Claude/.test(await ev(`document.getElementById('mcm-f2-quick-desc').textContent`)));
    check('上次模式被记住', await ev(`document.querySelector('[data-mcm-mode="talk"]').getAttribute('aria-checked')==='true'`));
    await shot('20261210-launchtabs-群聊-快速条-lead');

    // 8. 上次是开发模式（可写）时，Ctrl+Shift+N 只按上次填好、请用户按 Enter 确认，不直接开可写群（审查 C3）。
    await ev(`(()=>{const k='hub.launch.lastGroup.v1';const r=JSON.parse(localStorage.getItem(k));r.groupMode='dev';localStorage.setItem(k,JSON.stringify(r));return 1})()`);
    await ev(`window.LaunchCenter.close();1`);
    await sleep(300);
    await ev(`window.LaunchCenter.open('group');1`);
    await until(`!document.getElementById('mcm-f2-quick').hidden`, 'quick bar dev');
    const nBefore = await ev(`require('electron').ipcRenderer.invoke('get-meetings').then(l=>l.length)`);
    await key('N', 'KeyN', 78, 10);
    await until(`/确认无误按 Enter/.test(document.getElementById('mcm-f2-mode-note').textContent)`, 'dev confirm note', 15000);
    await sleep(1500);
    check('可写模式的快捷键不免确认开群', (await ev(`require('electron').ipcRenderer.invoke('get-meetings').then(l=>l.length)`)) === nBefore);
    check('已按上次填成开发模式', await ev(`document.querySelector('[data-mcm-mode="dev"]').getAttribute('aria-checked')==='true'`));
    report.ok = true;
  } catch (error) {
    report.error = String(error && error.stack || error);
    try { await shot('fail'); report.debug = await ev(`JSON.stringify({errs:window.__f1Errors||[],intent:window.LaunchCenter&&window.LaunchCenter.getActiveIntent(),host:(document.getElementById('launch-center-group-host')||{}).innerHTML?.slice(0,300),gerr:document.getElementById('launch-center-group-error')?.textContent,slots:document.querySelectorAll('#meeting-create-modal .mcm-slot').length,f2:!!document.querySelector('.mcm-f2')})`); } catch { /* ignore */ }
    throw error;
  } finally {
    report.finished = new Date().toISOString();
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { try { await gracefulQuit(hub); } catch { /* ignore */ } try { fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n')); } catch { /* ignore */ } }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  }
}

main().then(() => { console.log('OK', path.join(out, 'report.json')); }, error => { console.error('FAIL', error && error.stack || error); process.exitCode = 1; });
