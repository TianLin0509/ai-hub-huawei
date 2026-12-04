'use strict';
// 「三大功能共创调研」活动页真实界面 E2E（2026-12-04）：隔离 Hub + 本地回环模拟内源 Issue 服务，按同事真实点击路径走一遍并 1440x900 截图：
//   1) 主页：原「提 issue 有奖」卡与新调研卡并排出现，主页不出纵向滚动；
//   2) 点调研卡「去提建议」→ 调研窗口一屏无纵向滚动 → 展开细则（就地展开）；
//   3) 选「数字分身」、点一个引导问题带进输入框、补一句 → 提交 → 模拟服务收到标题以【调研·分身】开头、类型 Feature → 终态「已提交 ✓」+「再提一条」；
//   4) 再提一条 → 选 PPT 提交 → 标题以【调研·PPT】开头；
//   5) 关窗口回主页 → 点原活动卡「去提 issue」→ 一键反馈窗口照常打开、活动一行仍在。
// 用法：node tests/e2e-feature-survey-cdp.js（HUB_E2E_ARTIFACT_DIR 指定截图目录）
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), '20261204-feature-survey-e2e'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function startMockCodehub() {
  const received = [];
  let nextIid = 301;
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    if (req.url === '/probe') { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"message":"Unauthorized"}'); return; }
    if (req.url === '/issues' && req.method === 'POST') {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        let body = {}; try { body = JSON.parse(raw); } catch {}
        received.push(body);
        if (mode === 'uncertain') {
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'uncertain', uncertain: true, reason: '提交请求发出后未收到确认响应（模拟超时）' }));
          return;
        }
        const iid = nextIid++;
        setTimeout(() => { // 模拟真实往返，好看到「正在…」中间态
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ iid, web_url: `https://example.invalid/innersource/issues/${iid}` }));
        }, 600);
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, received, setMode: m => { mode = m; }, close: () => new Promise(r => server.close(r)) };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-survey-e2e-'));
  const home = path.join(root, 'home'), dataDir = path.join(root, 'data');
  for (const p of [home, dataDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(p, { recursive: true });
  const mock = await startMockCodehub();
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const extraEnv = {
    USERPROFILE: home, HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    AI_HUB_OPENX_ISSUE_MOCK_URL: mock.url,
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');

  const report = { checks: [], screenshots: [], ok: false };
  let hub, cdp;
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
  const overflow = sel => cdp.eval(`(()=>{const b=document.querySelector(${JSON.stringify(sel)});return b?{scroll:b.scrollHeight,client:b.clientHeight,over:b.scrollHeight>b.clientHeight+2}:null;})()`);

  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'feature-survey', extraEnv, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!document.querySelector("#issue-reward-card") && !!document.querySelector("#feature-survey-card") && !!window.__hubFeedback', 'two activity cards');
    await sleep(800);

    // 1. 主页两张活动卡并排
    const home = await cdp.eval(`(()=>{const a=document.querySelector('#issue-reward-card').getBoundingClientRect(),b=document.querySelector('#feature-survey-card').getBoundingClientRect();
      const row=document.querySelector('#hub-activity-row');return {sameRow:Math.abs(a.top-b.top)<2, aRight:a.right, bLeft:b.left, bottom:Math.max(a.bottom,b.bottom), vh:innerHeight, inRow:row.children.length};})()`);
    assert.ok(home.sameRow && home.bLeft > home.aRight, '两张活动卡并排');
    assert.ok(home.bottom <= home.vh, '活动卡在一屏内');
    await shot('20261204-m28-01-home-two-cards.png');
    report.checks.push(`主页两张活动卡并排（底边 ${Math.round(home.bottom)}px ≤ ${home.vh}px）`);

    // 2. 打开调研窗口，展开细则
    await click('#feature-survey-card [data-fs="go"]');
    await until('document.querySelector(".fs-dialog")?.open', 'survey dialog open');
    await click('.fs-dialog .ir-rules');
    await until('!document.querySelector(".fs-dialog [data-ir-rules]").hidden', 'rules expanded');
    const rules = await cdp.eval(`document.querySelector('.fs-dialog [data-ir-rules]').textContent`);
    assert.match(rules, /Gemini Ultra/); assert.match(rules, /真实性/);
    const ov1 = await overflow('.fs-dialog .au-body');
    assert.equal(ov1.over, false, `细则展开后调研窗口仍一屏（${ov1.scroll}/${ov1.client}）`);
    await shot('20261204-m28-02-survey-rules.png');
    await click('.fs-dialog .ir-rules');
    report.checks.push('调研窗口打开；细则就地展开、窗口无纵向滚动');

    // 3. 选数字分身 → 点引导问题 → 补一句 → 提交
    await click('.fs-dialog [data-fs="submit"]');
    await until('/请先在上面选一项功能/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)', 'need feature hint');
    await click('[data-fs-pick="avatar"] .fs-q:nth-child(3)');
    await click('[data-fs="desc"]');
    await cdp.send('Input.insertText', { text: '希望分身能学会我的周报写法，每周五自动起草一版给我确认。' });
    await shot('20261204-m28-03-survey-filled.png');
    await click('.fs-dialog [data-fs="submit"]');
    await until('/正在|核对/.test(document.querySelector(".fs-dialog [data-fs=submit]").textContent)', 'busy state', 3000).catch(() => {});
    await until('/#301/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)', 'survey #301 submitted', 30000);
    assert.equal(mock.received.length, 1);
    assert.match(mock.received[0].title, /^【调研·分身】/);
    assert.deepEqual(mock.received[0].labels, ['Feature']);
    const done = await cdp.eval(`(()=>{const b=document.querySelector('.fs-dialog [data-fs=submit]');return {text:b.textContent,disabled:b.disabled,again:!!document.querySelector('[data-fs-again]'),desc:document.querySelector('.fs-dialog [data-fs=desc]').value};})()`);
    assert.deepEqual(done, { text: '已提交 ✓', disabled: true, again: true, desc: '' });
    await shot('20261204-m28-04-survey-submitted.png');
    report.checks.push(`提交成功：模拟服务收到标题「${mock.received[0].title}」，按钮停在「已提交 ✓」，给「再提一条」`);

    // 4. 再提一条（PPT）
    await click('[data-fs-again]');
    await click('[data-fs-pick="ppt"]');
    await click('[data-fs="desc"]');
    await cdp.send('Input.insertText', { text: '转可编辑后文字框常错位，希望能一键对齐。' });
    await click('.fs-dialog [data-fs="submit"]');
    await until('/#302/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)', 'survey #302 submitted', 30000);
    assert.match(mock.received[1].title, /^【调研·PPT】/);
    report.checks.push(`再提一条成功：标题「${mock.received[1].title}」`);

    // 4b. 结果待核实 → 不自动重发，给「确认没有创建，重试」→ 重试成功
    await click('[data-fs-again]');
    await click('[data-fs="desc"]');
    await cdp.send('Input.insertText', { text: '希望 PPT 支持按公司模板一键换肤。' });
    mock.setMode('uncertain');
    await click('.fs-dialog [data-fs="submit"]');
    await until('!!document.querySelector("[data-fs-force]")', 'uncertain terminal', 30000);
    const unsure = await cdp.eval(`(()=>{const b=document.querySelector('.fs-dialog [data-fs=submit]');return {text:b.textContent,disabled:b.disabled,desc:document.querySelector('.fs-dialog [data-fs=desc]').value};})()`);
    assert.equal(unsure.text, '待核实，勿重复提交'); assert.equal(unsure.disabled, true); assert.ok(unsure.desc.length > 0, '待核实时保留原文');
    await shot('20261204-m28-06-uncertain.png');
    mock.setMode('ok');
    const before = mock.received.length;
    await click('[data-fs-force]');
    await until('/#303/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)', 'force retry submitted', 30000);
    assert.equal(mock.received.length, before + 1);
    report.checks.push('结果待核实：按钮锁成「待核实，勿重复提交」、原文保留；点「确认没有创建，重试」后提交成功');

    // 5. 回到原 Issue 活动
    await click('.fs-dialog [data-fs="cancel"]');
    await until('!document.querySelector(".fs-dialog").open', 'survey closed');
    await click('#issue-reward-card [data-ir="go"]');
    await until('document.querySelector(".hub-feedback-dialog")?.open', 'feedback dialog open');
    assert.ok(await cdp.eval(`!!document.querySelector('.hub-feedback-dialog .ir-strip')`), '一键反馈里的活动一行仍在');
    await until('!document.querySelector("[data-hf=issue-submit]").hidden', 'issue mode', 20000);
    await shot('20261204-m28-05-back-to-issue-reward.png');
    report.checks.push('关闭调研窗口后点原活动卡「去提 issue」，一键反馈照常打开（活动一行仍在）');
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    if (cdp) await shot('20261204-m28-failure.png').catch(() => {});
    throw error;
  } finally {
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => e.message);
    if (cdp) await cdp.close().catch(() => {});
    await mock.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261204-m28-feature-survey-e2e.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
