'use strict';
// 群聊成员「详细配置」截图驱动（2026-12-06）。
// 隔离 Hub、全新数据目录、真实点击：新建 › 群聊 → 成员卡右下角「详细配置」→ 逐个页签截图 → 选一项权限模式保存 → 成员卡显示「已改 1 项」。
// 不建群、不发任何模型请求。1440×900 下检查弹窗里没有纵向滚动。
// 运行：node tests/e2e-member-detail-cdp.js（产物目录用 HUB_E2E_ARTIFACT_DIR 指定，默认 artifacts/20261206-member-detail-ui）
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261206-member-detail-ui');
const report = { ok: false, checks: [], screenshots: [], tabs: [] };
function freePort() {
  return new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => {
    const port = server.address().port; server.close(() => resolve(port));
  }); });
}
async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-member-detail-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fixture-bin');
  const traces = path.join(root, 'launch-traces');
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  for (const dir of [home, data, fakeBin, traces, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  // 夹具 CLI：不连任何模型，只把每次启动的完整参数记一行（看重启后有没有带上新选的权限档）。
  fs.writeFileSync(path.join(fakeBin, 'member-cli.ps1'), [
    'param([string]$Kind, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest)',
    "if ($Rest -contains '--version' -or $Rest -contains '-v') { if ($Kind -eq 'codex') { 'codex-cli 0.200.0' } else { '2.1.999 (Claude Code)' }; exit 0 }",
    '$utf8 = New-Object Text.UTF8Encoding($false)',
    "[IO.File]::AppendAllText((Join-Path $env:HUB_MEMBER_TRACE_OUT ($Kind + '.jsonl')), ((@{ args = ($Rest -join ' ') } | ConvertTo-Json -Compress) + [Environment]::NewLine), $utf8)",
    "Write-Host 'member fixture ready'",
    'while ($null -ne [Console]::In.ReadLine()) { }',
  ].join('\r\n'));
  for (const kind of ['claude', 'codex']) fs.writeFileSync(path.join(fakeBin, kind + '.cmd'),
    `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0member-cli.ps1" -Kind ${kind} %*\r\n`);
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const env = {
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'), HUB_MEMBER_TRACE_OUT: traces, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '' };
  let hub, cdp;
  const check = (name, value) => { assert.ok(value, name); report.checks.push(name); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(100); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden control');return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  const choose = (selector, value) => cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing select');
    if(![...e.options].some(o=>o.value===${JSON.stringify(value)}&&!o.disabled))throw Error('No such option');e.focus();e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  async function shot(name) {
    await sleep(250);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
    report.screenshots.push(path.join(out, name + '.png'));
  }
  const slot = i => `#meeting-create-modal .mcm-slot[data-slot="${i}"]`;
  const traceLines = kind => { try { return fs.readFileSync(path.join(traces, kind + '.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    // 只数真正的会话启动：Hub 探测 CLI 能力的 --help 不算。
    .filter(line => !/(^|\s)(--help|-h)(\s|$)/.test(line.args || '')); } catch { return []; } };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'member-detail', extraEnv: env });
    cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    await until('!!window.WorkspaceController && !!window.openMeetingCreateModal && !!window.WorkspaceController.memberLaunchFields', 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 1. 新建 › 群聊：点成员卡弹出终版成员配置（左栏选 AI，右栏模型 / 文件夹 / 运行方式 / 权限 / 插件工具，账号等在「更多设置」）。
    //    原「详细配置」二级已并进这个弹窗（B11，12-10）。
    const dlgOpen = `(()=>{const d=document.getElementById('group-member-dialog');return !!d&&!d.hidden})()`;
    const dlgClosed = `(()=>{const d=document.getElementById('group-member-dialog');return !d||d.hidden})()`;
    const escKey = async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    };
    const openMember = async i => { await click(`${slot(i)} .mcm-f2-card`); await until(dlgOpen, 'member dialog', 5000); await until(`!document.querySelector('#group-member-dialog .gmd-loading')`, 'models loaded', 30000).catch(() => {}); };
    // 权限一项：分段按钮或下拉（选项多且长时）。
    const permissionValue = () => cdp.eval(`(() => {const c=document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"]');if(!c)return null;
      return c.tagName==='SELECT'?c.value:(c.querySelector('[aria-checked="true"]')||{}).dataset?.gmdValue??null})()`);
    const setPermission = async value => {
      const isSelect = await cdp.eval(`document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"]').tagName==='SELECT'`);
      if (isSelect) await choose('#group-member-dialog [data-gmd-key="permissionMode"]', value);
      else await click(`#group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value="${value}"]`);
    };
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center');
    // 启动中心 F1 首次打开要重排一次：稍等再点页签，点早了会落在重排前的节点上。
    await sleep(1000);
    await click('.lc-f1-tabs [data-launch-intent="group"], [data-launch-intent="group"]');
    await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length >= 1`, 'group panel', 40000);
    await sleep(1500);
    await openMember(0);
    if (await cdp.eval(`document.querySelector('${slot(0)}').dataset.kind === 'claude'`)) {
      check('Claude 成员的 MCP 默认如实显示 Full（主进程实际按 full 启动）', await cdp.eval(`document.querySelector('#group-member-dialog [data-gmd-key="mcpProfile"] [aria-checked="true"]')?.dataset.gmdValue === 'full'`));
    }
    check('成员卡点开是左右栏成员配置（不再有「详细配置」二级）', await cdp.eval(`!document.querySelector('#meeting-create-modal .mcm-detail-btn') && !!document.querySelector('#group-member-dialog .gmd-left .new-session-option.selected')`));
    await shot('20261206-member-detail-01-cards-1440');

    // 2. 右栏与「更多设置」展开后，弹窗里都不出现纵向滚动。
    const kind = await cdp.eval(`document.querySelector('${slot(0)}').dataset.kind`);
    report.kind = kind;
    for (const [n, more] of [false, true].entries()) {
      if (more && await cdp.eval(`!document.querySelector('#group-member-dialog .gmd-more-btn').hidden`)) await click('#group-member-dialog .gmd-more-btn');
      await sleep(150);
      const fit = await cdp.eval(`(() => {const d=document.querySelector('#group-member-dialog .gmd-dialog');const r=d.querySelector('.gmd-right');
        return {dialog: d.getBoundingClientRect().height, viewport: innerHeight, bodyScroll: r.scrollHeight - r.clientHeight,
          fields: [...d.querySelectorAll('[data-gmd-row]')].map(f => f.dataset.gmdRow)};})()`);
      report[`fit_${more ? 'more' : 'main'}`] = fit;
      check(`${more ? '更多设置展开' : '右栏'}时弹窗里没有纵向滚动`, fit.bodyScroll <= 1 && fit.dialog <= fit.viewport);
      await shot(`20261206-member-detail-02-${n + 1}-${more ? 'more' : 'main'}-1440`);
    }

    // 3. 选一项权限模式（有这一项的 AI）：改完自动写回，成员卡显示「已改 1 项」，再打开读回同一个值。
    const hasPermission = await cdp.eval(`!!document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"] [data-gmd-value]:not(:disabled), #group-member-dialog select[data-gmd-key="permissionMode"]:not(:disabled)')`);
    if (hasPermission) {
      const pick = await cdp.eval(`(() => {const c=document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"]');
        const list=c.tagName==='SELECT'?[...c.options].map(o=>({v:o.value,d:o.disabled})):[...c.querySelectorAll('[data-gmd-value]')].map(b=>({v:b.dataset.gmdValue,d:b.disabled}));
        return (list.find(o=>o.v&&!o.d&&o.v!=='bypassPermissions')||{}).v||''})()`);
      if (pick) {
        await setPermission(pick);
        await shot('20261206-member-detail-03-picked-1440');
        await escKey();
        await until(dlgClosed, 'dialog closed');
        check('改完自动保存：成员卡显示「已改 1 项」', await cdp.eval(`/已改 1 项|1 changed/.test(document.querySelector('${slot(0)} .mcm-f2-tags').textContent)`));
        await openMember(0);
        check('再次打开读回刚才的选择', (await permissionValue()) === pick);
        await escKey();
        await until(dlgClosed, 'esc closes member dialog');
        check('Esc 只关成员配置，建群页还在', await cdp.eval(`document.getElementById('meeting-create-modal').style.display !== 'none'`));
      }
      report.permissionPicked = pick;
    }
    await shot('20261206-member-detail-04-after-save-1440');

    // 4. 建群「高级」里的回答来源，默认「直接取卡片回答」。
    await click('#mcm-advanced > summary');
    check('回答来源默认是直接取卡片回答', await cdp.eval(`document.getElementById('mcm-answer-source').value === ''`));
    await shot('20261206-member-detail-05-answer-source-1440');

    // 5. 建群（成员用夹具 CLI，不发模型请求）→ 群里成员 1 的「⚙ 详细配置」→ 改权限模式 → 保存 → 立即重启 → 新配置生效。
    //    先把上面在成员 1 上选的权限档清掉，让建群时成员按默认（完全放行）启动，重启后才看得出变化。
    await openMember(0);
    if (await cdp.eval(`!!document.querySelector('#group-member-dialog [data-gmd-key="permissionMode"]')`) && (await permissionValue()) !== '') await setPermission('');
    await escKey();
    await until(dlgClosed, 'cleared');
    for (const i of [0, 1]) {
      if (!(await cdp.eval(`!!document.querySelector('${slot(i)}')`))) continue;
      await openMember(i);
      if (await cdp.eval(`!!document.querySelector('#group-member-dialog .gmd-model option[value=""]')`)) await choose('#group-member-dialog .gmd-model', '');
      await escKey();
      await until(dlgClosed, 'model cleared');
    }
    const kind0 = await cdp.eval(`document.querySelector('${slot(0)}').dataset.kind`);
    const before0 = traceLines(kind0).length;
    await click('#meeting-create-modal .mcm-create');
    await until(`!!document.getElementById('mr-btn-add-sub')`, 'meeting room open', 60000);
    const end = Date.now() + 45000;
    while (traceLines(kind0).length <= before0 && Date.now() < end) await sleep(200);
    const firstLaunch = traceLines(kind0).at(-1)?.args || '';
    report.firstLaunchArgs = firstLaunch;
    check('建群时成员 1 按默认完全放开启动', !/--permission-mode (default|plan|acceptEdits)/.test(firstLaunch));
    await shot('20261206-member-detail-06-room-1440');
    // 「+ 成员」菜单里多了「详细配置后添加」一行，原来的一键加人保留。
    await click('#mr-btn-add-sub');
    await until(`!!document.getElementById('mr-add-sub-menu')`, 'add menu');
    check('「+ 成员」菜单有「详细配置后添加」，原一键加人仍在', await cdp.eval(`!!document.querySelector('#mr-add-sub-menu [data-add-detail]') && !!document.querySelector('#mr-add-sub-menu [data-add-kind]')`));
    await shot('20261206-member-detail-07-add-menu-1440');
    await cdp.eval(`document.getElementById('mr-add-sub-menu')?.remove(), true`);
    // 成员 1 的 ⚙
    const sid0 = await cdp.eval(`require('electron').ipcRenderer.invoke('get-meetings').then(list => list.at(-1).subSessions[0])`);
    await until(`!!document.querySelector('.composer-member-detail[data-member-detail="${sid0}"]')`, 'member gear', 20000);
    // 成员调参在输入区「AI 设置」气泡里：先展开。
    if (await cdp.eval(`!!document.querySelector('[data-group-menu="members"]') && document.querySelector('#mr-composer-menu-members')?.hidden !== false`)) await click('[data-group-menu="members"]');
    await shot('20261206-member-detail-07b-ai-settings-1440');
    // 已建好的群切换「回答来源」：「AI 设置」气泡底部，切到「写回答文件」后群聊记录里存下。
    check('「AI 设置」里有回答来源切换，默认直接取卡片回答', await cdp.eval(`document.querySelector('#mr-composer-menu-members .mr-answer-source-row select')?.value === ''`));
    await choose('#mr-composer-menu-members .mr-answer-source-row select', 'file');
    await until(`require('electron').ipcRenderer.invoke('get-meetings').then(list => list.at(-1).answerSource === 'file')`, 'answer source saved', 10000);
    check('切换后群聊记下 answerSource=file', true);
    await shot('20261206-member-detail-07c-answer-source-room-1440');
    if (await cdp.eval(`document.querySelector('#mr-composer-menu-members')?.hidden === true`)) await click('[data-group-menu="members"]');
    await click(`.composer-member-detail[data-member-detail="${sid0}"]`);
    await until(`!!document.querySelector('#member-detail-modal [data-key="permissionMode"]')`, 'edit dialog');
    if (await cdp.eval(`!!document.querySelector('#member-detail-modal .mdm-tab[data-tab="run"]')`)) await click('#member-detail-modal .mdm-tab[data-tab="run"]');
    await choose('#member-detail-modal [data-key="permissionMode"]', 'default');
    await click('#member-detail-modal .mdm-save');
    await until(`/已保存|Saved/.test(document.querySelector('#member-detail-modal .mdm-status').textContent)`, 'saved', 15000);
    check('保存后提示「重启该成员后生效」并给「立即重启」', await cdp.eval(`document.querySelector('#member-detail-modal .mdm-save').textContent.includes('立即重启') || document.querySelector('#member-detail-modal .mdm-save').textContent.includes('Restart now')`));
    const stored = await cdp.eval(`require('electron').ipcRenderer.invoke('get-meetings').then(list => list.at(-1).slotSpecs[0])`);
    report.storedSpec = stored;
    check('成员规格里记下了新选的权限档', stored?.detail?.permissionMode === 'default');
    await shot('20261206-member-detail-08-edit-saved-1440');
    const beforeRestart = traceLines(kind0).length;
    await click('#member-detail-modal .mdm-save');
    await until(`!document.querySelector('#member-detail-modal .mdm-save').disabled`, 'restart finished', 90000);
    const status = await cdp.eval(`document.querySelector('#member-detail-modal .mdm-status').textContent`);
    report.restartStatus = status;
    await shot('20261206-member-detail-09-restarted-1440');
    const end2 = Date.now() + 45000;
    while (traceLines(kind0).length <= beforeRestart && Date.now() < end2) await sleep(200);
    const relaunch = traceLines(kind0).at(-1)?.args || '';
    report.restartArgs = relaunch;
    check('立即重启后成员按新选的「每步确认」启动', /已重启|Restarted/.test(status) && /--permission-mode default/.test(relaunch));
    const mcpOf = args => (String(args).match(/claude-mcp-([a-z]+)-/) || [])[1] || '';
    report.mcpBeforeAfter = [mcpOf(firstLaunch), mcpOf(relaunch)];
    if (kind0 === 'claude') check('重启前后 MCP 档位一致（没选过的默认不被改成 none）', mcpOf(firstLaunch) && mcpOf(firstLaunch) === mcpOf(relaunch));

    // 6. 编辑态：账号与运行方式置灰（要换请移除后重新添加）。用一位 CodeAgent 成员的规格打开编辑弹窗看界面，不保存。
    await click('#member-detail-modal .mdm-cancel');
    await until(`document.getElementById('member-detail-modal').hidden`, 'closed before edit-lock view');
    await cdp.eval(`(window.__mdmEditView = window.MemberDetailModal.editMember({ id: 'view-only', subSessions: ['view-only-sid'], slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] }, 0)), true`);
    await until(`!!document.querySelector('#member-detail-modal [data-key="codeagentRunMode"]')`, 'codeagent edit dialog', 15000);
    if (await cdp.eval(`!!document.querySelector('#member-detail-modal .mdm-tab[data-tab="run"]')`)) await click('#member-detail-modal .mdm-tab[data-tab="run"]');
    const locked = await cdp.eval(`(() => { const run = document.querySelector('#member-detail-modal [data-key="codeagentRunMode"]'); const acct = document.querySelector('#member-detail-modal [data-key="codeagentAccount"]');
      const hint = run.closest('.mdm-field').querySelector('.mdm-hint')?.textContent || '';
      return { run: run.disabled, account: acct ? acct.disabled : null, hint, permission: document.querySelector('#member-detail-modal [data-key="permissionMode"]').disabled }; })()`);
    report.editLocked = locked;
    check('编辑态运行方式置灰并写明「移除后重新添加」', locked.run === true && /移除成员后重新添加|remove the member/.test(locked.hint));
    check('编辑态账号置灰（有账号选项时）', locked.account === null || locked.account === true);
    check('普通群里权限模式仍可改', locked.permission === false);
    await shot('20261206-member-detail-10-edit-locked-1440');
    if (locked.account !== null) {
      await click('#member-detail-modal .mdm-tab[data-tab="account"]');
      await shot('20261206-member-detail-11-edit-locked-account-1440');
    }
    report.ok = true;
  } catch (error) {
    report.error = error && error.stack || String(error);
    if (cdp) await shot('20261206-member-detail-failure').catch(() => {});
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(out, '20261206-member-detail-e2e.json'), JSON.stringify(report, null, 2));
    if (cdp) await cdp.close?.();
    if (hub) await gracefulQuit(hub).catch(() => {});
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, error: report.error, out }, null, 2));
  }
}
main();
