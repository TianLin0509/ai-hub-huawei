'use strict';
// 一键反馈直通内源 Issue 与 WeLink 强兜底（2026-12-01）的真实界面 E2E 验收：
//   隔离 Hub + 本地回环模拟 CodeHub 服务 + 假 welink-cli，走真实点击路径并 1440x900 截图自查：
//   1) 默认进内源 Issue 模式（一屏无纵向滚动、分类胶囊、可选标题、折叠报错默认不勾、左下可切 WeLink）；
//   2) 展开公开预览（公开级脱敏 + 极简自然语言）→ 提交成功拿到 #108 → 「我的反馈」展示可点击 Issue #108 徽章；
//   3) 错误卡入口进入 → 自动选「遇到问题」并默认勾选折叠脱敏报错；
//   4) 强兜底 ①：内源返回 403 → 自动无缝回退维护人 WeLink（不丢反馈，假 welink-cli 实收消息）；
//   5) 强兜底 ②：内源返回 uncertain（结果不明）→ 绝不自动双发 WeLink，保留输入框原文并给查看列表/手动改发入口；
//   6) 手动一键切换「仅发维护人（WeLink）」与「改发内源 Issue」，输入框内容完整保留。
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { MAINTAINER_WELINK } = require('../core/hub-feedback-welink');

const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'D:/Temp/20261201-feedback-issue-e2e');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function startMockCodehub() {
  const received = [];
  let mode = 'ok'; // 'ok' | '403' | 'uncertain'
  let nextIid = 108;
  const server = http.createServer((req, res) => {
    if (req.url === '/probe') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }
    if (req.url === '/issues' && req.method === 'POST') {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        received.push({ mode, body });
        if (mode === 'ok') {
          const iid = nextIid++;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ iid, web_url: `https://example.invalid/innersource/issues/${iid}` }));
          return;
        }
        if (mode === '403') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'forbidden', reason: '当前账号暂无接口提单权限（模拟 403）' }));
          return;
        }
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'uncertain', uncertain: true, reason: '提交请求发出后未收到确认响应（模拟超时）' }));
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    setMode: m => { mode = m; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fb-issue-e2e-'));
  const home = path.join(root, 'home'), dataDir = path.join(root, 'data');
  for (const p of [home, dataDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(p, { recursive: true });
  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'codeagent-startup.log'), `${new Date().toISOString()} error {"message":"hook timeout 15000ms"}\n`);

  const callLog = path.join(root, 'welink-calls.jsonl');
  const fakeCli = path.join(root, 'welink-cli-fake.js');
  fs.writeFileSync(fakeCli, `'use strict';
const fs = require('fs'), a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(a) + '\\n');
if (a[0] === 'auth') console.log('User Token:   valid\\nUID: fixture-user');
else console.log(JSON.stringify({ code: 0, data: { msgId: '1' } }));
`);

  const mock = await startMockCodehub();
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const extraEnv = {
    USERPROFILE: home, HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    CLAUDE_HUB_WELINK_CLI: fakeCli,
    AI_HUB_OPENX_ISSUE_MOCK_URL: mock.url,
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');

  const report = { checks: [], screenshots: [], ok: false };
  let hub, cdp;
  const welinkSends = () => {
    try { return fs.readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(a => a[0] === 'im'); }
    catch { return []; }
  };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { const v = await cdp.eval(expression); if (v) return v; } catch {} await sleep(120); }
    throw Error('Timed out: ' + label);
  }
  async function click(selector) {
    const pt = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pt });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pt });
  }
  async function shot(name) {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    report.screenshots.push(file);
  }

  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'feedback-issue', extraEnv, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!document.getElementById("options-feedback") && !!window.__hubFeedback', 'feedback menu');

    // 1. 打开弹窗默认进入内源 Issue 模式
    await require('./helpers/settings-navigator').openSettingsAt(cdp, click, 'help'); await click('[data-setting-action="options-feedback"]');
    await until('document.querySelector(".hub-feedback-dialog")?.open', 'feedback dialog open');
    await until('!document.querySelector("[data-hf=issue-submit]").hidden', 'issue mode active', 20000);
    const ui1 = await cdp.eval(`(()=>{
      const d = document.querySelector('.hub-feedback-dialog');
      const q = n => d.querySelector('[data-hf="'+n+'"]');
      const b = d.querySelector('.au-body');
      return {
        to: q('to').textContent,
        issueSubmitHidden: q('issue-submit').hidden,
        wlSendHidden: q('wl-send').hidden,
        contactHidden: q('contact-wrap').hidden,
        itemsHidden: q('items-wrap').hidden,
        includeErrorsChecked: q('include-errors').checked,
        switchText: q('mode-switch').textContent,
        switchHidden: q('mode-switch').hidden,
        bodyOverflowY: b.scrollHeight > b.clientHeight + 2,
        dialogHeight: Math.round(d.getBoundingClientRect().height),
      };
    })()`);
    assert.equal(ui1.issueSubmitHidden, false);
    assert.equal(ui1.wlSendHidden, true);
    assert.equal(ui1.contactHidden, true);
    assert.equal(ui1.itemsHidden, true);
    assert.equal(ui1.includeErrorsChecked, false, '普通反馈默认不勾折叠报错');
    assert.equal(ui1.switchHidden, false);
    assert.match(ui1.switchText, /仅发维护人（WeLink）/);
    assert.equal(ui1.bodyOverflowY, false, '默认弹窗一屏内无纵向滚动');
    await shot('01-issue-mode-1440.png');
    report.checks.push(`默认进入内源 Issue 模式（高 ${ui1.dialogHeight}px，一屏无纵向滚动），左下常驻「${ui1.switchText}」`);

    // 2. 填自然语言 + 展开公开预览 + 提交成功
    await click('[data-hf-cat="feature"]');
    await click('[data-hf="desc"]');
    await cdp.send('Input.insertText', { text: '希望会议伴侣支持一键导出 Word 文档，示例工号 w00123456，本地路径 D:\\SecretProj\\doc.md' });
    await click('[data-hf="preview-toggle"]');
    await until('!document.querySelector("[data-hf=issue-preview-box]").hidden && document.querySelector("[data-hf=issue-preview-body]").textContent.length > 10', 'issue preview loaded');
    const pv = await cdp.eval(`({title:document.querySelector('[data-hf=issue-preview-title]').textContent, body:document.querySelector('[data-hf=issue-preview-body]').textContent})`);
    assert.match(pv.body, /<路径>/);
    assert.match(pv.body, /<工号>/);
    assert.doesNotMatch(pv.body, /SecretProj|w00123456|成员版|公开版|端口/);
    await shot('02-issue-preview-1440.png');
    await click('[data-hf="preview-toggle"]');
    await click('[data-hf="issue-submit"]');
    await until('/#108/.test(document.querySelector("[data-hf=msg]").textContent)', 'issue #108 submitted', 20000);
    assert.equal(mock.received.length, 1);
    assert.deepEqual(mock.received[0].body.labels, ['Feature']);
    assert.equal(welinkSends().length, 0, '内源成功不触发 WeLink');
    await shot('03-issue-submitted-1440.png');
    report.checks.push('自然语言公开预览脱敏通过；提交内源 Issue #108 成功且未误发 WeLink');

    // 2b.（Issue #115）提交后按钮停在「已提交」且不可点；点「再提一条」回到新表单，不会把「已提交」按钮当提交再发一次
    const done = await cdp.eval(`(()=>{const b=document.querySelector('[data-hf=issue-submit]');return {text:b.textContent,disabled:b.disabled,again:!!document.querySelector('[data-hf-new]')};})()`);
    assert.deepEqual(done, { text: '已提交', disabled: true, again: true });
    assert.equal(await cdp.eval(`document.querySelector('[data-hf=issue-preview-box]').hidden`), true, '发完收起上一条的公开预览');
    // 返工 r2：先改输入 → 按钮恢复、「再提一条」去掉但成功提示保留；再切一次发送方式 → 提示清掉、按钮不留灰色「已提交」
    await click('[data-hf="desc"]'); await cdp.send('Input.insertText', { text: 'x' });
    const typed = await cdp.eval(`(()=>{const b=document.querySelector('[data-hf=issue-submit]');return {text:b.textContent,disabled:b.disabled,again:!!document.querySelector('[data-hf-new]'),ok:/#108/.test(document.querySelector('[data-hf=msg]').textContent)};})()`);
    assert.deepEqual(typed, { text: '提交到内源 Issue', disabled: false, again: false, ok: true });
    await cdp.eval(`(()=>{const d=document.querySelector('[data-hf=desc]');d.value='';d.dispatchEvent(new Event('input'));})()`);
    await click('[data-hf="desc"]'); await cdp.send('Input.insertText', { text: '第二条' });
    await click('[data-hf="issue-submit"]');
    await until('/#109/.test(document.querySelector("[data-hf=msg]").textContent)', 'issue #109 submitted', 20000);
    await click('[data-hf="mode-switch"]');
    await until('!document.querySelector("[data-hf=wl-send]").hidden', 'switched to welink after submit');
    assert.equal(await cdp.eval(`document.querySelector('[data-hf=msg]').textContent`), '', '切发送方式清掉上一条的提示');
    await click('[data-hf="mode-switch"]');
    await until('!document.querySelector("[data-hf=issue-submit]").hidden', 'back to issue mode');
    assert.deepEqual(await cdp.eval(`(()=>{const b=document.querySelector('[data-hf=issue-submit]');return {text:b.textContent,disabled:b.disabled};})()`), { text: '提交到内源 Issue', disabled: false });
    // 再提一条：按钮锁住后点它回到新表单
    await click('[data-hf="desc"]'); await cdp.send('Input.insertText', { text: '第三条' });
    await click('[data-hf="issue-submit"]');
    await until('/#110/.test(document.querySelector("[data-hf=msg]").textContent)', 'issue #110 submitted', 20000);
    await click('[data-hf-new]');
    const fresh = await cdp.eval(`(()=>{const b=document.querySelector('[data-hf=issue-submit]');return {text:b.textContent,disabled:b.disabled,msg:document.querySelector('[data-hf=msg]').textContent,desc:document.querySelector('[data-hf=desc]').value,focus:document.activeElement===document.querySelector('[data-hf=desc]')};})()`);
    assert.deepEqual(fresh, { text: '提交到内源 Issue', disabled: false, msg: '', desc: '', focus: true });
    report.checks.push('提交成功后按钮显示「已提交」且不可点；点「再提一条」回到新表单（按钮、提示、输入框都复位）');

    // 2c.（Issue #73）有奖活动「细则」点一下在本窗口内展开，再点收起
    await click('.hub-feedback-dialog [data-ir="rules"]');
    const rules = await cdp.eval(`(()=>{const d=document.querySelector('.hub-feedback-dialog');const l=d.querySelector('[data-ir-rules]');const r=l.getBoundingClientRect();const dr=d.getBoundingClientRect();return {shown:!l.hidden,items:l.querySelectorAll('li').length,inside:r.top>=dr.top&&r.bottom<=dr.bottom&&r.height>0,expanded:d.querySelector('[data-ir="rules"]').getAttribute('aria-expanded')};})()`);
    assert.deepEqual(rules, { shown: true, items: 4, inside: true, expanded: 'true' });
    await shot('03b-issue-reward-rules-1440.png');
    await click('.hub-feedback-dialog [data-ir="rules"]');
    assert.equal(await cdp.eval(`document.querySelector('.hub-feedback-dialog [data-ir-rules]').hidden`), true);
    report.checks.push('一键反馈里「细则」点开在弹窗内显示 4 条规则，再点收起');

    // 3. 我的反馈显示 Issue #108 可点击徽章
    await click('[data-hf="mine"]');
    await until('/Issue #108/.test(document.querySelector("#hub-feedback-mine")?.textContent || "")', 'mine shows Issue #108', 15000);
    const hasBadgeLink = await cdp.eval('!!document.querySelector("#hub-feedback-mine [data-hfm-url]")');
    assert.equal(hasBadgeLink, true);
    await shot('04-mine-issue-badge-1440.png');
    report.checks.push('「我的反馈」正确展示可点击的 Issue #108 徽章');

    // 4. 错误卡入口进入 → 自动选「遇到问题」+ 默认勾选折叠报错；取消勾选时彻底剥离【原始报错】
    await click('[data-hfm="done"]');
    await cdp.eval(`window.__hubFeedback.open({ description: '【出错的功能区】CodeAgent 会话\\n【现象】卡片不显示回答\\n【原始报错】\\nError: ECONNREFUSED 10.22.33.44 C:\\\\Users\\\\alice\\\\Documents\\\\客户机密\\\\a.txt' })`);
    await until('document.querySelector(".hub-feedback-dialog")?.open && !document.querySelector("[data-hf=issue-submit]").hidden', 'error card open issue mode');
    const errState = await cdp.eval(`({cat:document.querySelector('.hf-cat.active')?.dataset.hfCat, checked:document.querySelector('[data-hf=include-errors]').checked})`);
    assert.equal(errState.cat, 'bug');
    assert.equal(errState.checked, true, '错误卡进入默认勾选折叠报错');
    await click('[data-hf="preview-toggle"]');
    await until('!document.querySelector("[data-hf=issue-preview-box]").hidden && /<details>/.test(document.querySelector("[data-hf=issue-preview-body]").textContent)', 'error preview with details');
    const pvErrOn = await cdp.eval('document.querySelector("[data-hf=issue-preview-body]").textContent');
    assert.match(pvErrOn, /<details>/);
    assert.doesNotMatch(pvErrOn, /10\.22\.33\.44|客户机密|alice/);
    await click('[data-hf="include-errors"]');
    await until('!/<details>|ECONNREFUSED|原始报错/.test(document.querySelector("[data-hf=issue-preview-body]").textContent)', 'unchecked strips raw error');
    await click('[data-hf="include-errors"]');
    await click('[data-hf="preview-toggle"]');
    report.checks.push('错误卡预填进入自动选「遇到问题」并默认勾选折叠脱敏报错；取消勾选后【原始报错】彻底剥离');

    // 5. 强兜底 ①：内源 403 → 自动无缝回退维护人 WeLink，并保留补提按钮快照
    mock.setMode('403');
    await click('[data-hf="issue-submit"]');
    await until('/已自动改发维护人 WeLink/.test(document.querySelector("[data-hf=msg]").textContent)', 'auto fallback welink', 25000);
    const sendsAfter403 = welinkSends();
    assert.equal(sendsAfter403.length, 1);
    assert.equal(sendsAfter403[0][3], MAINTAINER_WELINK);
    const hasSnapshotBtn = await cdp.eval('!!document.querySelector("[data-hf-issue-snapshot]")');
    assert.equal(hasSnapshotBtn, true, '回退 WeLink 后仍提供快照补提按钮');
    // #521：Issue 没真正提交成功，标题与正文留在框里；按钮写「已改发 WeLink」。
    const fbUi = await cdp.eval(`({ desc: document.querySelector("[data-hf=desc]").value, btn: document.querySelector("[data-hf=issue-submit]").textContent })`);
    assert.match(fbUi.desc, /卡片不显示回答/, '#521 改发 WeLink 后正文保留');
    assert.equal(fbUi.btn, '已改发 WeLink');
    assert.match(await cdp.eval('document.querySelector("[data-hf=msg]").textContent'), /标题和正文已保留/);
    await shot('05-auto-welink-fallback-1440.png');
    await click('[data-hf="msg"] [data-hf-new]');
    await until('document.querySelector("[data-hf=desc]").value === "" && document.querySelector("[data-hf=issue-title]").value === ""', '#521 再提一条清空');
    report.checks.push('内源返回 403 时自动无缝回退维护人 WeLink，反馈零丢失、标题正文保留（#521）且保留快照补提入口；点「再提一条」才清空');

    // 5b. 公开风险硬拦截：正文含内部词时拦截公开提交并引导改发 WeLink 私聊
    mock.setMode('ok');
    await click('[data-hf="desc"]');
    await cdp.send('Input.insertText', { text: '这个\u5185\u6d4b\u5148\u950b\u7248的弹窗位置有点偏' });
    await click('[data-hf="issue-submit"]');
    await until('/不适合公开发布/.test(document.querySelector("[data-hf=msg]").textContent)', 'public risk blocked', 15000);
    assert.equal(welinkSends().length, 1, '公开风险拦截不自动发 WeLink');
    await cdp.eval('document.querySelector("[data-hf=desc]").value = ""');
    report.checks.push('正文命中内部词时硬拦截公开提交，并提示修改或切到 WeLink 私聊');

    // 6. 强兜底 ②：内源 uncertain（结果不明）→ 不自动双发 WeLink，锁主按钮防误重提，保留原文并给查看列表/手动改发/确认重试入口
    mock.setMode('uncertain');
    await click('[data-hf="desc"]');
    await cdp.send('Input.insertText', { text: '网络抖动时提交超时，请确认是否已建单' });
    await click('[data-hf="issue-submit"]');
    await until('/未收到内源确认回执/.test(document.querySelector("[data-hf=msg]").textContent)', 'uncertain guard', 20000);
    assert.equal(welinkSends().length, 1, 'uncertain 不自动重发 WeLink');
    const uncUi = await cdp.eval(`({
      kept: document.querySelector("[data-hf=desc]").value,
      btnDisabled: document.querySelector("[data-hf=issue-submit]").disabled,
      btnText: document.querySelector("[data-hf=issue-submit]").textContent,
      hasForceBtn: !!document.querySelector("[data-hf-issue-force-retry]"),
    })`);
    assert.match(uncUi.kept, /网络抖动时提交超时/);
    assert.equal(uncUi.btnDisabled, true, 'uncertain 后主按钮必须禁用防误重提');
    assert.equal(uncUi.hasForceBtn, true, '提供显式确认后再试入口');
    await shot('06-uncertain-guard-1440.png');
    report.checks.push('结果不明（uncertain）时阻止自动重发 WeLink 并锁定主按钮防误重提，保留用户输入与显式核实入口');

    // 7. 手动切回 WeLink 模式与再切回内源 Issue 模式，不丢输入框文字
    await click('[data-hf="mode-switch"]');
    await until('!document.querySelector("[data-hf=wl-send]").hidden', 'switched to welink mode');
    assert.match(await cdp.eval('document.querySelector("[data-hf=desc]").value'), /网络抖动时提交超时/);
    assert.match(await cdp.eval('document.querySelector("[data-hf=mode-switch]").textContent'), /改发内源 Issue/);
    await shot('07-switch-welink-mode-1440.png');
    await click('[data-hf="mode-switch"]');
    await until('!document.querySelector("[data-hf=issue-submit]").hidden', 'switched back to issue mode');
    assert.match(await cdp.eval('document.querySelector("[data-hf=desc]").value'), /网络抖动时提交超时/);
    report.checks.push('手动一键在「仅发维护人（WeLink）」与「改发内源 Issue」间双向切换，输入框内容完整保留');

    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    if (cdp) await shot('failure.png').catch(() => {});
    throw error;
  } finally {
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => e.message);
    if (cdp) await cdp.close().catch(() => {});
    await mock.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261201-feedback-issue-e2e.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
