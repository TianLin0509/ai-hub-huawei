'use strict';
// pi 卡片化（2026-12-08）真实界面端到端：隔离 Hub（隐藏窗口）+ 全新数据目录 + 真实 pi（NPM_CONFIG_PREFIX 指向 pi 安装目录）+ 本机模拟模型，鼠标键盘操作。
//   启动中心点 pi（权限默认「每步确认」）→ 新建（默认进卡片）→ 发消息要跑命令 → 卡片上出现「要你确认」→ 点「允许」→ 卡片里有工具和回答
//   → 让它慢慢数、点停止 → 换到「自动改文件」写文件不弹确认 → 换到「完全放开」→ 「⋯」打开真实终端（pi --session-id 同一会话）、在终端里聊一轮
//   → 收回到卡片（终端里那一轮补进卡片）→ 关掉 Hub 重开 → 恢复 → 追问上一条命令，回答记得上文。每一步 1440×900 截图。
// 用法：HUB_E2E_PI_ROOT=<装了 @earendil-works/pi-coding-agent 的目录> node tests/e2e-pi-card-cdp.js
//   pi 自带的 deepseek provider 经隔离的 pi 配置目录（PI_CODING_AGENT_DIR/models.json）指到本机模拟模型；Hub 走「DeepSeek API」线路（钥匙 mock-key）。
//   截图与报告写到 HUB_E2E_ARTIFACT_DIR（默认系统临时目录 pi-e2e-shots）。模拟模型不是真实大模型；pi 是真实程序。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { startMock } = require('./e2e-pi-acp-real');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'pi-e2e-shots'));
const prefix = process.env.HUB_E2E_SHOT_PREFIX || '20261208-pi-m105-';
const piRoot = process.env.HUB_E2E_PI_ROOT ? path.resolve(process.env.HUB_E2E_PI_ROOT) : '';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const report = { checks: [], shots: [], fixture: '隔离 Hub（隐藏窗口）+ 真实 pi 程序 + 本机模拟模型（OpenAI 兼容，pi 的 deepseek provider 指到本机）' };
const check = text => { report.checks.push(text); console.log('✔ ' + text); };

const base = fs.mkdtempSync(path.join(process.env.HUB_E2E_TMP || os.tmpdir(), 'pi-e2e-'));
const home = path.join(base, 'home'), data = path.join(base, 'data'), project = path.join(base, 'project'), agentDir = path.join(base, 'pi-agent');
for (const dir of [home, data, project, out, agentDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
function env() {
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  return { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: project,
    NPM_CONFIG_PREFIX: piRoot, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0'), 'C:\\Program Files\\Git\\cmd'].join(';'),
    AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
    AI_HUB_CLI_COMPONENTS_SOURCES: JSON.stringify([{ id: 'none', name: '测试不装', manifest: 'http://127.0.0.1:9/hub-update/components/components.json' }]),
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '' };
}

async function open(label) {
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, windowMode: 'hidden', extraEnv: env() });
  const cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  const shot = async name => {
    await sleep(500);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, prefix + name + '.png');
    fs.writeFileSync(file, Buffer.from((image.result || image).data, 'base64'));
    report.shots.push(file);
  };
  const until = async (expr, what, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (await cdp.eval(expr)) return; } catch {} await sleep(250); }
    try { await shot('timeout-' + label + '-' + what.replace(/[^\w\u4e00-\u9fa5]+/g, '_').slice(0, 30)); } catch {}
    throw new Error(`等待超时（${label}）：` + what);
  };
  const click = async selector => {
    const point = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  await until('!!window.WorkspaceController || !!document.querySelector("#home-create-session")', '主界面就绪', 90000);
  if (await cdp.eval('!!document.querySelector("#first-run-prep .fr-go")').catch(() => false)) await cdp.eval('document.querySelector("#first-run-prep .fr-go").click()');
  return { hub, cdp, until, click, shot };
}
const q = JSON.stringify;
const connected = id => `sessions.get(${q(id)})?.nativeRuntime?.connection === 'connected'`;
const idleJs = id => `(s => s && s.nativeRuntime?.connection === 'connected' && !['running','waiting','submitting'].includes(s.nativeRuntime?.state))(sessions.get(${q(id)}))`;
async function sendPrompt(s, id, text, { terminal = false } = {}) {
  const composer = `.floating-input-bar[data-session-id="${id}"]`;
  await s.until(`document.querySelector(${q(composer + ' .floating-input-box')})`, '输入框');
  // 真实终端打开时输入框直接送进终端（状态行「真实终端已打开 · 已就绪」），卡片连接这时是关着的。
  if (!terminal) await s.until(connected(id), 'pi 连上', 120000);
  await s.click(composer + ' .floating-input-box');
  await s.cdp.send('Input.insertText', { text });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
const cardText = id => `(document.querySelector('.card-view-pane[data-session-id="${id}"]') || document.querySelector('.card-view') || document.body).innerText`;
const metaJs = id => `JSON.stringify((s => ({kind:s.kind, channelPrimary:s.channelPrimary, channel:s.channel, runtimeBackend:s.runtimeBackend, acpSid:s.acpSid, permissionMode:s.permissionMode, state:s.nativeRuntime?.state, model:s.currentModel?.id}))(sessions.get(${q(id)})))`;
const allowBtn = `[...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次)$/.test(b.textContent.trim()))`;
const listFiles = dir => fs.readdirSync(dir, { recursive: true }).map(String);

(async () => {
  if (!piRoot || !fs.existsSync(path.join(piRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'))) throw new Error('请用 HUB_E2E_PI_ROOT 指向装了 pi 的目录');
  const mock = await startMock();
  report.mock = 'pi 的 deepseek provider → ' + mock.baseUrl;
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { deepseek: { baseUrl: mock.baseUrl } } }));
  // 隔离 Hub 不许经环境变量带 DeepSeek Key（launcher 的安全约束）：按用户在设置里填 Key 的路径写进隔离数据目录的 config.json。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: { deepseek: { api_key: 'mock-key' } } }, null, 2));
  let s = await open('pi-1');
  let id;
  try {
    // ---- 启动中心 ----
    for (let i = 0; i < 6; i++) {
      await s.click('#home-create-session');
      try { await s.until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', '启动中心', i < 5 ? 5000 : 30000); break; }
      catch (error) { if (i === 5) throw error; }
    }
    await s.click('.new-session-option[data-kind="pi"]');
    await s.until('!document.getElementById("new-session-pi-note").hidden && !/正在检查/.test(document.getElementById("new-session-pi-note-text").textContent)', 'pi 状态说明');
    const note = await s.cdp.eval('document.getElementById("new-session-pi-note-text").textContent');
    assert.match(note, /已就绪/);
    await s.until('!document.getElementById("new-session-permission-field").hidden', '权限模式下拉', 10000);
    const perm = await s.cdp.eval('(e => e.options[e.selectedIndex].textContent)(document.getElementById("new-session-permission"))');
    assert.match(perm, /每步确认/);
    await s.shot('01-启动中心');
    check('启动中心点 pi：' + note.trim() + '；权限模式默认「' + perm + '」');
    const before = q(await s.cdp.eval('[...sessions.keys()]'));
    const t0 = Date.now();
    await s.click('#new-session-submit');
    await s.until(`[...sessions.values()].some(x => /^pi/.test(x.kind) && !${before}.includes(x.id))`, 'pi 会话建好', 30000);
    id = await s.cdp.eval(`[...sessions.values()].find(x => /^pi/.test(x.kind) && !${before}.includes(x.id)).id`);
    await s.until(`${connected(id)} && !!sessions.get(${q(id)})?.acpSid`, 'pi 卡片连上并有会话编号', 120000);
    const meta0 = JSON.parse(await s.cdp.eval(metaJs(id)));
    assert.equal(meta0.channelPrimary, 'structured'); assert.equal(meta0.runtimeBackend, 'acp'); assert.equal(meta0.permissionMode, 'default');
    check(`新建默认进卡片，${Math.round((Date.now() - t0) / 1000)} 秒连上：${JSON.stringify(meta0)}`);

    // ---- 一轮对话 + 权限确认 ----
    await sendPrompt(s, id, '请运行 echo pi-ui-ok');
    await s.until(`!!${allowBtn}`, '卡片上出现「要你确认」', 60000);
    await s.shot('02-权限确认');
    const ask = await s.cdp.eval(`document.querySelector('[data-request-id]').innerText.replace(/\\s+/g,' ').slice(0,200)`);
    await s.cdp.eval(`(${allowBtn}).setAttribute('data-e2e-allow','1')`);
    await s.click('[data-e2e-allow="1"]');
    await s.until(`/命令输出是：\\s*pi-ui-ok/.test(${cardText(id)})`, '卡片里出现回答', 90000);
    await s.until(idleJs(id), '这一轮结束', 30000);
    await s.shot('03-第一轮回答');
    check('卡片上的确认条：' + ask + '；点「允许」后命令执行，工具卡和回答显示在卡片里');

    // ---- 停止 ----
    await sendPrompt(s, id, '慢慢数到六十');
    await s.until(`/\\b3 \\b|\\s3\\s/.test(${cardText(id)}.slice(-300))`, '开始逐字输出', 30000);
    await s.shot('04-停止前');
    await s.click(`.floating-input-bar[data-session-id="${id}"] .floating-input-stop`);
    await s.until(idleJs(id), '停止后回到空闲', 30000);
    const stopState = JSON.parse(await s.cdp.eval(metaJs(id))).state;
    await s.shot('05-停止后');
    check('点停止：这一轮停下，状态 ' + stopState);

    // ---- 自动改文件：写文件不弹确认，文件真的写出来 ----
    const ae = await s.cdp.eval(`ipcRenderer.invoke('session:set-permission-mode', { sessionId: ${q(id)}, mode: 'acceptEdits' }).then(r => JSON.stringify(r))`);
    assert.equal(JSON.parse(ae).ok, true, '换到自动改文件：' + ae);
    await sendPrompt(s, id, '请 写文件 pi-ui-edit.txt');
    await s.until(`/Successfully wrote/.test(${cardText(id)}.slice(-600))`, '自动改文件档写完', 60000);
    await s.until(idleJs(id), '这一轮结束', 30000);
    assert.equal(await s.cdp.eval(`!!${allowBtn}`), false, '写文件没有弹确认');
    assert.ok(listFiles(project).some(f => /pi-ui-edit\.txt$/.test(f)), '文件写出来了（会话工作目录里）');
    await s.shot('06-自动改文件档写文件');
    check('卡片里当场换到「自动改文件」：' + ae + '；写文件直接执行、没有弹确认，文件已写出');

    // ---- 完全放开 ----
    const sw = await s.cdp.eval(`ipcRenderer.invoke('session:set-permission-mode', { sessionId: ${q(id)}, mode: 'bypassPermissions' }).then(r => JSON.stringify(r))`);
    assert.equal(JSON.parse(sw).ok, true, '换档：' + sw);
    await s.until(`sessions.get(${q(id)})?.permissionMode === 'bypassPermissions'`, '权限档写回会话', 10000);
    await sendPrompt(s, id, '请运行 echo pi-ui-bypass');
    await s.until(`/命令输出是：\\s*pi-ui-bypass/.test(${cardText(id)})`, '完全放开下直接执行', 60000);
    assert.equal(await s.cdp.eval(`!!${allowBtn}`), false, '完全放开后不再弹确认');
    await s.until(idleJs(id), '这一轮结束', 30000);
    await s.shot('07-换档后直接执行');
    check('卡片里当场换到「完全放开」：' + sw + '；运行命令不再弹确认');

    // ---- 卡片 → 真实终端（聊一轮）→ 卡片 ----
    const sid = JSON.parse(await s.cdp.eval(metaJs(id))).acpSid;
    let t = Date.now();
    await s.cdp.eval(`window.__piTake = null; ipcRenderer.invoke('channel:takeover', { sessionId: ${q(id)}, to: 'pty' }).then(r => { window.__piTake = JSON.stringify(r); }, e => { window.__piTake = 'error: ' + e.message; }); true`);
    await s.until('window.__piTake !== null', '交接结果（pty）', 120000);
    const toPty = await s.cdp.eval('window.__piTake');
    await s.until(`sessions.get(${q(id)})?.channel === 'pty' && !sessions.get(${q(id)})?.channelBusy`, '切到真实终端', 90000);
    await sleep(2500);
    const ptyMeta = JSON.parse(await s.cdp.eval(metaJs(id)));
    const screenJs = `ipcRenderer.invoke('get-session-buffer-snapshot', ${q(id)}).then(r => String(r?.text || '').replace(/\\x1b\\[[0-9;?]*[ -/]*[@-~]/g,'').slice(-4000))`;
    const screen = await s.cdp.eval(screenJs);
    await s.shot('08-真实终端');
    assert.equal(ptyMeta.acpSid, sid, '终端接的是同一个会话');
    assert.match(screen, /pi-ui-ok|pi-ui-bypass/, '终端里是同一个会话（画面有上文）：' + screen.slice(-300));
    check(`「⋯」打开真实终端 ${((Date.now() - t) / 1000).toFixed(1)} 秒：${toPty}；终端里 pi --session-id 接回同一会话（画面有卡片里的上文）`);
    // 看一眼真实终端的画面（输入框下方的「终端」按钮），再回到卡片视图发消息。
    const termBtn = `[...document.querySelectorAll('.floating-input-bar[data-session-id="${id}"] button')].find(b => /终端/.test(b.textContent.trim()))`;
    if (await s.cdp.eval(`!!${termBtn}`)) {
      await s.cdp.eval(`(${termBtn}).setAttribute('data-e2e-term','1')`);
      await s.click('[data-e2e-term="1"]');
      await sleep(1500);
      await s.shot('08b-真实终端画面');
      report.ptyRuntime = await s.cdp.eval(`JSON.stringify((s => ({ nativeRuntime: s.nativeRuntime, cliRuntime: s.cliRuntime, status: s.status }))(sessions.get(${q(id)})))`);
      await s.cdp.eval(`(${termBtn})?.click()`).catch(() => {});
      await sleep(800);
    }
    await sendPrompt(s, id, '请运行 echo pi-ui-term', { terminal: true });
    await s.until(`${screenJs}.then(t => /命令输出是：\\s*pi-ui-term/.test(t))`, '终端里回答', 90000);
    await s.shot('09-终端里聊一轮');
    check('在真实终端里聊一轮（完全放开档，终端里不问）：回答出现在终端');
    t = Date.now();
    await s.cdp.eval(`window.__piTake = null; ipcRenderer.invoke('channel:takeover', { sessionId: ${q(id)}, to: 'structured' }).then(r => { window.__piTake = JSON.stringify(r); }, e => { window.__piTake = 'error: ' + e.message; }); true`);
    await s.until('window.__piTake !== null', '交接结果（structured）', 120000);
    const toCard = await s.cdp.eval('window.__piTake');
    await s.until(`sessions.get(${q(id)})?.channel !== 'pty' && ${connected(id)}`, '收回到卡片', 90000);
    await s.until(`/pi-ui-term/.test(${cardText(id)}) && /pi-ui-ok/.test(${cardText(id)})`, '卡片里有终端那一轮和更早的上文', 30000);
    const back = JSON.parse(await s.cdp.eval(metaJs(id)));
    assert.equal(back.acpSid, sid, '回卡片还是同一个会话');
    await s.shot('10-收回卡片');
    check(`收回到卡片 ${((Date.now() - t) / 1000).toFixed(1)} 秒：${toCard}；同一会话 ${back.acpSid}，终端里那一轮补进卡片，前面的轮次都在`);
  } finally { await gracefulQuit(s.hub, { timeoutMs: 90000 }); }

  // ---- 关掉 Hub 重开：恢复同一会话，追问记得上文 ----
  s = await open('pi-2');
  try {
    await s.until(`sessions.has(${q(id)})`, '重开后会话还在', 30000);
    await s.click(`.session-item[data-session-id="${id}"]`);
    await s.until(`sessions.get(${q(id)})?.status !== 'dormant' || document.body.innerText.includes('会话恢复失败')`, '恢复', 90000);
    assert.equal(await s.cdp.eval(`document.body.innerText.includes('会话恢复失败')`), false);
    await sendPrompt(s, id, '我上一条让你运行的命令是什么？只回答命令本身。');
    await s.until(`/echo pi-ui-term/.test(${cardText(id)}.slice(-400))`, '恢复后回答', 90000);
    const meta = JSON.parse(await s.cdp.eval(metaJs(id)));
    await s.shot('11-重开恢复');
    check('关掉 Hub 重开后恢复：' + JSON.stringify(meta) + '；回答记得上一轮命令（模拟模型按上下文作答）');
  } finally { await gracefulQuit(s.hub, { timeoutMs: 90000 }); mock.server.close(); }
  report.mockRequests = mock.seen.requests;
  report.passed = true;
})().then(() => {
  fs.writeFileSync(path.join(out, prefix + 'report.json'), JSON.stringify(report, null, 2));
  console.log('PASS\n截图：' + out); process.exit(0);
}, error => {
  report.error = String(error && error.stack || error);
  fs.writeFileSync(path.join(out, prefix + 'report.json'), JSON.stringify(report, null, 2));
  console.error('FAIL', error); process.exit(1);
});
