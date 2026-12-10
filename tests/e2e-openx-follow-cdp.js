'use strict';
// 「同时关注 AI HUB」真实界面验收（2026-12-08）：隔离 Hub（后台无窗口）+ 本机回环模拟内源（Issue 提交 + 项目关注接口），1440x900 截图：
//   1) 一键反馈：勾选框默认勾选；关注接口失败 → 反馈照样成功、不弹任何关注错误，日志记 follow-failed；
//   2) 用户调研：取消勾选后提交 → 不调关注；勾选状态本机记住（再打开一键反馈仍是不勾）；
//   3) 一键反馈：重新勾上提交 → 先查、没关注才关注，关注 1 次，勾选框收起，日志 follow-ok；
//   4) 已关注：再打开调研 / 反馈窗口都不显示勾选框。
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const STATE_PATH = new URL(require('../core/openx-follow').stateUrl()).pathname + '?type=1';

const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'D:/AIWork/20261204-hubh-200-lead/shots/rsi-follow');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function startMock() {
  const st = { followed: false, followMode: 'ok', stateCalls: 0, followCalls: 0, issues: 0, nextIid: 300 };
  const server = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/probe') return json(401, { message: 'Unauthorized' });
    if (req.url === '/issues' && req.method === 'POST') {
      req.on('data', () => {}); req.on('end', () => { st.issues++; const iid = st.nextIid++; json(201, { iid, web_url: `https://example.invalid/issues/${iid}` }); });
      return;
    }
    if (req.url === STATE_PATH) { st.stateCalls++; return json(200, { code: '0', data: { id: 7938, followed: st.followed } }); }
    if (req.url === '/openxApi/project/follow/7938') {
      st.followCalls++;
      if (st.followMode === 'fail') return json(500, { code: '500', msg: 'mock down' });
      st.followed = true;
      return json(200, { code: '0', data: null });
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, st, close: () => new Promise(resolve => server.close(resolve)) };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-follow-e2e-'));
  const home = path.join(root, 'home'), dataDir = path.join(root, 'data');
  for (const p of [home, dataDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(p, { recursive: true });
  const logFile = path.join(dataDir, 'logs', 'hub-follow.log');
  const mock = await startMock();
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const extraEnv = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    CLAUDE_HUB_WELINK_CLI: path.join(root, 'no-welink-cli.js'),
    AI_HUB_OPENX_ISSUE_MOCK_URL: mock.url,
    AI_HUB_OPENX_FOLLOW_MOCK_URL: mock.url,
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');

  const report = { checks: [], screenshots: [], ok: false };
  let hub, cdp;
  const logEvents = () => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { const v = await cdp.eval(expression); if (v) return v; } catch {} await sleep(120); }
    throw Error('Timed out: ' + label);
  }
  async function untilNode(fn, label, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (fn()) return; await sleep(150); }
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
  const box = dlg => cdp.eval(`(()=>{const b=document.querySelector('${dlg} [data-hub-follow]');if(!b)return null;const r=b.getBoundingClientRect();return {hidden:b.hidden,visible:r.width>0&&r.height>0,checked:b.querySelector('input').checked,text:b.textContent.trim(),right:Math.round(r.right),bottom:Math.round(r.bottom)};})()`);
  async function openFeedback() {
    await cdp.eval('window.__hubFeedback.open()');
    await until('document.querySelector(".hub-feedback-dialog")?.open && !document.querySelector("[data-hf=issue-submit]").hidden', 'feedback issue mode', 20000);
  }
  async function submitFeedback(text, iidRe) {
    await cdp.eval(`(()=>{const d=document.querySelector('[data-hf=desc]');d.value='';d.dispatchEvent(new Event('input'));})()`);
    await click('[data-hf="desc"]');
    await cdp.send('Input.insertText', { text });
    await click('[data-hf="issue-submit"]');
    await until(`${iidRe}.test(document.querySelector("[data-hf=msg]").textContent)`, 'issue submitted', 20000);
  }

  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'follow', extraEnv, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.__hubFeedback && !!window.__featureSurvey', 'feedback + survey ready');

    // 1. 一键反馈：默认不勾选且带账号说明；主动勾选后关注接口失败不影响反馈
    mock.st.followMode = 'fail';
    await openFeedback();
    await until('!document.querySelector(".hub-feedback-dialog [data-hub-follow]").hidden', 'follow box shown');
    const b1 = await box('.hub-feedback-dialog');
    assert.equal(b1.visible, true);
    assert.equal(b1.checked, false, '默认不勾选');
    assert.match(b1.text, /同时关注 AI HUB 项目/);
    assert.match(b1.text, /会用你的内源账号关注/);
    const fit = await cdp.eval(`(()=>{const d=document.querySelector('.hub-feedback-dialog'),b=d.querySelector('.au-body'),dr=d.getBoundingClientRect();
      const out=[...d.querySelectorAll('.au-foot .au-btn, [data-hub-follow]')].filter(e=>{const r=e.getBoundingClientRect();return r.width&&(r.left<dr.left-1||r.right>dr.right+1);}).length;
      return {scroll:b.scrollHeight>b.clientHeight+2,out};})()`);
    assert.deepEqual(fit, { scroll: false, out: 0 }, '反馈窗口一屏无滚动、底栏按钮不出界');
    await shot('20261208-follow-01-feedback-default-unchecked.png');
    await click('.hub-feedback-dialog [data-hub-follow-input]');
    assert.equal((await box('.hub-feedback-dialog')).checked, true);
    await submitFeedback('希望会议伴侣支持一键导出 Word 文档，方便会后整理', '/#300/');
    await untilNode(() => logEvents().some(e => e.event === 'follow-failed'), 'follow-failed logged');
    const msg1 = await cdp.eval('document.querySelector("[data-hf=msg]").textContent');
    assert.match(msg1, /已提交到公司内源 Issue/);
    assert.doesNotMatch(msg1, /关注/, '关注失败不在界面提示');
    assert.equal(mock.st.followCalls, 1);
    await shot('20261208-follow-02-feedback-follow-failed-still-ok.png');
    report.checks.push(`一键反馈默认勾选「${b1.text}」；关注接口返回 500 时反馈仍提交成功 #300，界面无关注报错，日志记 follow-failed（${logEvents().at(-1).reason}）`);
    await cdp.eval('document.querySelector(".hub-feedback-dialog").close()');

    // 2. 用户调研：取消勾选 → 不调关注；勾选状态记住
    mock.st.followMode = 'ok';
    await cdp.eval('window.__featureSurvey.open()');
    await until('document.querySelector(".fs-dialog")?.open && !document.querySelector(".fs-dialog [data-hub-follow]").hidden', 'survey follow box shown');
    const b2 = await box('.fs-dialog');
    assert.equal(b2.checked, true);
    await click('.fs-dialog [data-hub-follow-input]');
    assert.equal((await box('.fs-dialog')).checked, false);
    await click('.fs-dialog [data-fs-answer="3"]');
    await cdp.send('Input.insertText', { text: '希望增加团队共享的提示词库，大家可以互相复用好的写法' });
    await shot('20261208-follow-03-survey-unchecked.png');
    const calls2 = mock.st.followCalls;
    await click('.fs-dialog [data-fs="submit"]');
    await until('/已提交 1 条/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)', 'survey submitted', 30000);
    await sleep(1500);
    assert.equal(mock.st.followCalls, calls2, '取消勾选不调关注');
    await shot('20261208-follow-04-survey-submitted-no-follow.png');
    report.checks.push('用户调研取消勾选后提交 1 题成功，关注接口 0 次调用');
    await cdp.eval('document.querySelector(".fs-dialog").close()');

    // 3. 一键反馈：记住了不勾 → 重新勾上 → 提交后关注 1 次，勾选框收起
    await openFeedback();
    await until('!document.querySelector(".hub-feedback-dialog [data-hub-follow]").hidden', 'follow box shown again');
    assert.equal((await box('.hub-feedback-dialog')).checked, false, '取消过的勾选本机记住');
    await click('.hub-feedback-dialog [data-hub-follow-input]');
    await submitFeedback('第二条：希望会话列表支持按项目分组', '/#302/');
    await untilNode(() => logEvents().some(e => e.event === 'follow-ok'), 'follow-ok logged');
    await until('document.querySelector(".hub-feedback-dialog [data-hub-follow]").hidden', 'box hidden after follow');
    assert.equal(mock.st.followCalls, calls2 + 1);
    assert.equal(mock.st.followed, true);
    await shot('20261208-follow-05-feedback-followed.png');
    report.checks.push(`一键反馈记住了「不勾」，重新勾上后提交 #302，先查后关注 1 次，勾选框收起；日志 ${logEvents().map(e => e.event).join(' → ')}`);
    await cdp.eval('document.querySelector(".hub-feedback-dialog").close()');

    // 4. 已关注：两个窗口都不显示勾选框
    await cdp.eval('window.__featureSurvey.open()');
    await until('document.querySelector(".fs-dialog")?.open', 'survey reopen');
    await sleep(1200);
    assert.equal((await box('.fs-dialog')).visible, false);
    await shot('20261208-follow-06-survey-already-hidden.png');
    await cdp.eval('document.querySelector(".fs-dialog").close()');
    await openFeedback();
    await sleep(1200);
    assert.equal((await box('.hub-feedback-dialog')).visible, false);
    await shot('20261208-follow-07-feedback-already-hidden.png');
    report.checks.push('已关注后再打开用户调研、一键反馈，都不显示勾选框');
    report.mock = { ...mock.st };
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    if (cdp) await shot('20261208-follow-failure.png').catch(() => {});
    throw error;
  } finally {
    report.log = logEvents();
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => e.message);
    if (cdp) await cdp.close().catch(() => {});
    await mock.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261208-follow-e2e.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
