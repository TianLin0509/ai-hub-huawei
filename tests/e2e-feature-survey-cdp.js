'use strict';
// 「AI HUB 用户调研」5 题版真实界面 E2E（2026-12-07）：隔离 Hub + 本地回环模拟内源 Issue 服务，按同事真实点击路径走一遍并 1440x900 截图：
//   1) 主页：原「提 issue 有奖」卡与调研卡并排，调研卡标题与副标题正确；
//   2) 点「去答题」→ 5 题一页、窗口一屏无纵向滚动 → 细则就地展开；
//   3) 填 5 题 → 提交 → 看到「提交中…」与「正在提交第 k/5 条…」→ 5 题各显示 #iid、获得抽奖资格、按钮「完成」；
//   4) 关窗再开：显示「已提交 #iid」，点「完成」不重发；
//   5) 清掉本机已提交记录模拟新一轮，模拟服务让第 3 条失败 → 终态「重试失败的 1 条」→ 点重试只发 1 条 → 5 条全部成功。
// 用法：node tests/e2e-feature-survey-cdp.js（HUB_E2E_ARTIFACT_DIR 指定截图目录）
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), '20261207-survey5-e2e'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

const ANSWERS = [
  '好用',
  '侧栏太挤',
  '希望增加团队共享的提示词库，大家可以互相复用好的写法',
  '同事推荐',
  '加油',
];

async function startMockCodehub() {
  const received = [];
  let nextIid = 301;
  let failAt = 0; // 第几个请求（从 1 数）返回失败
  let unsureAt = 0; // 第几个请求（从 1 数）模拟「发出后没收到确认」
  const server = http.createServer((req, res) => {
    if (req.url === '/probe') { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"message":"Unauthorized"}'); return; }
    if (req.url === '/issues' && req.method === 'POST') {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        let body = {}; try { body = JSON.parse(raw); } catch {}
        received.push(body);
        if (unsureAt && received.length === unsureAt) {
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'uncertain', uncertain: true, reason: '提交请求发出后未收到确认响应（模拟超时）' }));
          return;
        }
        if (failAt && received.length === failAt) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'api-error', reason: '内源接口返回 422（模拟失败）' }));
          return;
        }
        const iid = nextIid++;
        setTimeout(() => { // 模拟真实往返，好看到「正在提交第 k/5 条」中间态
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ iid, web_url: `https://example.invalid/innersource/issues/${iid}` }));
        }, 500);
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, received, failOn: n => { failAt = n; }, unsureOn: n => { unsureAt = n; }, close: () => new Promise(r => server.close(r)) };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-survey5-e2e-'));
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
    while (Date.now() < end) { try { const v = await cdp.eval(expression); if (v) return v; } catch {} await sleep(100); }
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
  const overflow = sel => cdp.eval(`(()=>{const b=document.querySelector(${JSON.stringify(sel)});if(!b)return null;const r=b.getBoundingClientRect();return {scroll:b.scrollHeight,client:b.clientHeight,over:b.scrollHeight>b.clientHeight+2,bottom:r.bottom,vh:innerHeight};})()`);
  const chips = () => cdp.eval(`[1,2,3,4,5].map(n=>document.querySelector('.fs-dialog [data-fs-chip="'+n+'"]').textContent)`);
  const btnText = () => cdp.eval(`document.querySelector('.fs-dialog [data-fs=submit]').textContent`);

  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'survey5', extraEnv, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!document.querySelector("#issue-reward-card") && !!document.querySelector("#feature-survey-card") && !!window.__hubFeedback', 'two activity cards');
    await sleep(800);
    // 隔离 Hub 没连 AI，主页会出「先连上 AI」引导行，此时活动行按设计隐藏（issue-reward.css）；这里按已连上 AI 的同事模拟，去掉引导行
    await until('!!document.getElementById("home-connect-hint")', 'connect hint', 15000).catch(() => {});
    await cdp.eval(`document.getElementById('home-connect-hint')?.remove()`);
    await until('document.querySelector("#feature-survey-card [data-fs=go]")?.getBoundingClientRect().width > 0', 'survey card visible', 10000);

    // 1. 主页卡
    const home = await cdp.eval(`(()=>{const a=document.querySelector('#issue-reward-card').getBoundingClientRect(),c=document.querySelector('#feature-survey-card'),b=c.getBoundingClientRect();
      return {sameRow:Math.abs(a.top-b.top)<2, aRight:a.right, bLeft:b.left, bottom:Math.max(a.bottom,b.bottom), vh:innerHeight, text:c.textContent, phase:c.querySelector('[data-fs=phase]').textContent, goText:c.querySelector('[data-fs=go]').textContent, goDisabled:c.querySelector('[data-fs=go]').disabled};})()`);
    assert.ok(home.sameRow && home.bLeft > home.aRight, '两张活动卡并排');
    assert.ok(home.bottom <= home.vh, '活动卡在一屏内');
    assert.match(home.text, /AI HUB 用户调研/);
    assert.match(home.text, /答 5 题抽 Gemini Ultra 家庭组车位/);
    assert.equal(home.phase, '长期开放', '活动卡徽标为长期开放');
    assert.equal(home.goText, '去答题 ›', '按钮恢复为去答题');
    assert.equal(home.goDisabled, false, '按钮可点击');
    await shot('20261207-m28-01-home-card.png');
    report.checks.push(`主页调研卡可见、与原活动卡并排（底边 ${Math.round(home.bottom)}px ≤ ${home.vh}px），标题与副标题正确`);

    // 主页活动细则只展开本卡，另一张卡不应被同一行的高度撑大。
    const cards = () => cdp.eval(`[...document.querySelectorAll('#hub-activity-row > .ir-card')].map(c => ({
      id: c.id, height: c.offsetHeight, hidden: c.querySelector('[data-ir-rules]').hidden
    }))`);
    const initial = await cards();
    for (const id of ['feature-survey-card', 'issue-reward-card']) {
      await click('#' + id + ' .ir-rules');
      const expanded = await cards();
      report.checks.push({ id, initial, expanded });
      await shot('20261218-' + id + '-expanded.png');
      assert.deepEqual(expanded.filter(c => c.id !== id), initial.filter(c => c.id !== id), '另一张活动卡高度和开合状态保持不变');
      assert.ok(expanded.some(c => c.id === id && !c.hidden && c.height > initial.find(x => x.id === id).height));
      await click('#' + id + ' .ir-rules');
      assert.deepEqual(await cards(), initial);
    }

    // 2. 打开调研窗口，5 题一页，展开细则
    await click('#feature-survey-card [data-fs="go"]');
    await until('document.querySelector(".fs-dialog")?.open', 'survey dialog open');
    assert.equal(await cdp.eval(`document.querySelectorAll('.fs-dialog [data-fs-answer]').length`), 5);
    await click('.fs-dialog .ir-rules');
    await until('!document.querySelector(".fs-dialog [data-ir-rules]").hidden', 'rules expanded');
    const rules = await cdp.eval(`document.querySelector('.fs-dialog [data-ir-rules]').textContent`);
    assert.match(rules, /长期开放，欢迎随时反馈/);
    assert.match(rules, /不限字数/);
    assert.doesNotMatch(rules, /至\s*（含当天）|；\s*开奖|15 字|NaN/);
    assert.match(rules, /上证指数/); assert.match(rules, /Gemini Ultra 家庭组车位，共 5 个/); assert.doesNotMatch(rules, /Top/);
    const ov1 = await overflow('.fs-dialog .au-body');
    const dlg1 = await overflow('.fs-dialog');
    assert.equal(ov1.over, false, `细则展开后窗口内容区不滚动（${ov1.scroll}/${ov1.client}）`);
    assert.ok(dlg1.bottom <= dlg1.vh, `窗口在一屏内（底边 ${dlg1.bottom}/${dlg1.vh}）`);
    await shot('20261207-m28-02-survey-rules.png');
    await click('.fs-dialog .ir-rules');
    report.checks.push(`调研窗口 5 题一页，细则展开后仍一屏（内容 ${ov1.scroll}/${ov1.client}px，窗口底边 ${Math.round(dlg1.bottom)}/${dlg1.vh}px）`);

    // 3. 填 5 题（含 2–4 字自由短反馈）→ 提交
    await click('.fs-dialog [data-fs-answer="1"]');
    await cdp.send('Input.insertText', { text: '挺好' });
    assert.equal(await cdp.eval(`document.querySelector('.fs-dialog [data-fs-count="1"]').textContent`), '已写 2 字 ✓', '2 字自由短反馈实时有效');
    assert.match(await cdp.eval(`document.querySelector('.fs-dialog [data-fs=eligible]').textContent`), /有效作答 1\/5/, '2 字短反馈立即计入有效作答');
    await cdp.eval(`(()=>{const e=document.querySelector('.fs-dialog [data-fs-answer="1"]');e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    // 心声勾选默认关（config.voiceEnabled=false）；隐私命中：标黄并拦下，不发任何请求
    assert.equal(await cdp.eval(`!!document.querySelector('.fs-dialog [data-fs=voice]')`), false, '心声勾选默认不显示');
    await click('.fs-dialog [data-fs-answer="2"]');
    await cdp.send('Input.insertText', { text: '有问题可以直接找我，我的工号是 z00123456，随时联系' });
    await click('.fs-dialog [data-fs="submit"]');
    await until(`/已标黄/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)`, 'risk blocked', 5000);
    const risk = await cdp.eval(`({cls:document.querySelector('.fs-dialog [data-fs-answer="2"]').classList.contains('risk'),count:document.querySelector('.fs-dialog [data-fs-count="2"]').textContent})`);
    assert.ok(risk.cls, '第 2 题标黄'); assert.match(risk.count, /工号/);
    assert.equal(mock.received.length, 0, '隐私命中时一条都不发');
    await shot('20261207-m28-08-privacy-blocked.png');
    await cdp.eval(`(()=>{const e=document.querySelector('.fs-dialog [data-fs-answer="2"]');e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    report.checks.push(`隐私命中：第 2 题写入工号后标黄（${risk.count}），点提交被拦下、模拟服务 0 条；心声勾选默认不显示`);
    for (let i = 0; i < 5; i++) {
      await click(`.fs-dialog [data-fs-answer="${i + 1}"]`);
      await cdp.send('Input.insertText', { text: ANSWERS[i] });
    }
    assert.match(await cdp.eval(`document.querySelector('.fs-dialog [data-fs=eligible]').textContent`), /有效作答 5\/5/);
    await shot('20261207-m28-03-survey-filled.png');
    await click('.fs-dialog [data-fs="submit"]');
    const busy0 = await btnText();
    await until(`/正在提交第 2\\/5 条/.test(document.querySelector(".fs-dialog [data-fs=msg]").textContent)`, 'progress 2/5', 20000);
    await shot('20261207-m28-04-submitting.png');
    await until(`document.querySelector('.fs-dialog [data-fs=submit]').textContent === '完成'`, 'all done', 60000);
    const c1 = await chips();
    assert.deepEqual(c1, ['已提交 #301', '已提交 #302', '已提交 #303', '已提交 #304', '已提交 #305']);
    assert.equal(mock.received.length, 5);
    assert.deepEqual(mock.received.map(r => r.title.slice(0, r.title.indexOf('】') + 1)), ['【调研·最好用】', '【调研·问题】', '【调研·新功能】', '【调研·渠道】', '【调研·寄语】']);
    assert.match(mock.received[2].description, /—— 来自「AI HUB 用户调研」· 第 3 题：你最希望AI HUB增加的功能或者优化的功能是哪个？ ——/);
    assert.match(await cdp.eval(`document.querySelector('.fs-dialog [data-fs=msg]').textContent`), /获得 1 次抽奖资格/);
    await shot('20261207-m28-05-submitted-5.png');
    report.checks.push(`点提交后按钮立即为「${busy0}」，进度「正在提交第 2/5 条…」可见；5 条全部成功：${c1.join('、')}；模拟服务按题序收到 5 个前缀、正文带题面标记`);

    // 4. 关窗再开：已提交不重发
    await click('.fs-dialog [data-fs="cancel"]');
    await until('!document.querySelector(".fs-dialog").open', 'closed');
    await click('#feature-survey-card [data-fs="go"]');
    await until('document.querySelector(".fs-dialog")?.open', 'reopen');
    assert.deepEqual(await chips(), c1);
    assert.equal(await btnText(), '完成');
    await click('.fs-dialog [data-fs="submit"]');
    await until('!document.querySelector(".fs-dialog").open', 'done closes');
    await sleep(500);
    assert.equal(mock.received.length, 5, '再次打开点「完成」不重发');
    report.checks.push('关窗再开显示「已提交 #301…#305」，点「完成」直接关闭，模拟服务仍只收到 5 条');

    // 5. 模拟新一轮：第 3 条失败 → 只重试 1 条
    await cdp.eval(`localStorage.removeItem(window.__featureSurvey.keys.DONE_KEY)`);
    await click('#feature-survey-card [data-fs="go"]');
    await until('document.querySelector(".fs-dialog")?.open', 'reopen 2');
    // 一键反馈服务端按正文指纹去重（同样内容短时间重发直接回原 #iid），第二轮换一份新回答
    for (let i = 0; i < 5; i++) {
      await click(`.fs-dialog [data-fs-answer="${i + 1}"]`);
      await cdp.send('Input.insertText', { text: '（第二轮补充：也希望文档更完整）' });
    }
    assert.equal(await btnText(), '提交');
    mock.failOn(8); // 第二轮的第 3 条 = 总第 8 个请求
    await click('.fs-dialog [data-fs="submit"]');
    await until(`/^重试失败的 1 条$/.test(document.querySelector('.fs-dialog [data-fs=submit]').textContent)`, 'retry 1 terminal', 60000);
    const c2 = await chips();
    assert.equal(mock.received.length, 10);
    assert.match(c2[2], /^失败/);
    assert.deepEqual([c2[0], c2[1], c2[3], c2[4]], ['已提交 #306', '已提交 #307', '已提交 #308', '已提交 #309']);
    await shot('20261207-m28-06-q3-failed.png');
    await click('.fs-dialog [data-fs="submit"]');
    await until(`document.querySelector('.fs-dialog [data-fs=submit]').textContent === '完成'`, 'retry done', 60000);
    assert.equal(mock.received.length, 11, '只重发了 1 条');
    assert.match(mock.received[10].title, /^【调研·新功能】/);
    const c3 = await chips();
    assert.equal(c3[2], '已提交 #310');
    await shot('20261207-m28-07-retry-done.png');
    report.checks.push(`第 3 条模拟失败：终态「重试失败的 1 条」（${c2[2]}），其余 4 条 #306–#309；点重试只发 1 条（第 3 题，标题【调研·新功能】），得 #310`);

    // 6. 待核实：第 1 题请求发出没收到确认 → 不显示「完成」、该题只读；关窗再开仍有「确认没有创建，重试」→ 重试成功
    await cdp.eval(`(()=>{const k=window.__featureSurvey.keys.DONE_KEY;const d=JSON.parse(localStorage.getItem(k));delete d[1];localStorage.setItem(k,JSON.stringify(d));})()`);
    await click('.fs-dialog [data-fs="cancel"]');
    await until('!document.querySelector(".fs-dialog").open', 'closed 3');
    await click('#feature-survey-card [data-fs="go"]');
    await until('document.querySelector(".fs-dialog")?.open', 'reopen 3');
    await click('.fs-dialog [data-fs-answer="1"]');
    await cdp.send('Input.insertText', { text: '（第三轮：再补一句）' });
    mock.unsureOn(mock.received.length + 1);
    await click('.fs-dialog [data-fs="submit"]');
    await until(`/^核实待确认的 1 条$/.test(document.querySelector('.fs-dialog [data-fs=submit]').textContent)`, 'uncertain terminal', 60000);
    const u1 = await cdp.eval(`({ro:document.querySelector('.fs-dialog [data-fs-answer="1"]').readOnly,force:!!document.querySelector('.fs-dialog [data-fs-force]'),chip:document.querySelector('.fs-dialog [data-fs-chip="1"]').textContent})`);
    assert.deepEqual(u1, { ro: true, force: true, chip: '待核实' });
    await click('.fs-dialog [data-fs="cancel"]');
    await until('!document.querySelector(".fs-dialog").open', 'closed 4');
    await click('#feature-survey-card [data-fs="go"]');
    await until('document.querySelector(".fs-dialog")?.open', 'reopen 4');
    assert.equal(await btnText(), '核实待确认的 1 条', '重开后不显示「完成」');
    assert.ok(await cdp.eval(`!!document.querySelector('.fs-dialog [data-fs-force]')`), '重开后仍有「确认没有创建，重试」');
    await shot('20261207-m28-09-uncertain-reopen.png');
    const n0 = mock.received.length;
    await click('.fs-dialog [data-fs-force]');
    await until(`document.querySelector('.fs-dialog [data-fs=submit]').textContent === '完成'`, 'force done', 60000);
    assert.equal(mock.received.length, n0 + 1, '只重发待核实的 1 条');
    report.checks.push(`待核实：第 1 题按钮为「核实待确认的 1 条」、该题只读；关窗再开仍显示该按钮和「确认没有创建，重试」；点重试只发 1 条，得 ${(await chips())[0]}`);
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    if (cdp) await shot('20261207-m28-failure.png').catch(() => {});
    throw error;
  } finally {
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => e.message);
    if (cdp) await cdp.close().catch(() => {});
    await mock.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261207-m28-survey5-e2e.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
