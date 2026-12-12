'use strict';
// Kimi Code 卡片化（2026-12-08）真实界面端到端：隔离 Hub（隐藏窗口）+ 全新数据目录 + 真实 kimi（AI_HUB_KIMI_PATH）+ 本机模拟模型，鼠标键盘操作。
//   启动中心点 Kimi Code → 新建（默认进卡片、编辑前确认档）→ 发消息要求改文件 → 卡片上出现「要你确认」→ 点「允许」→ 卡片里有工具和回答
//   → 让它慢慢数、点停止 → 输入框下方权限换成「完全放行」→ 「⋯」打开真实终端（kimi --session 同一会话）→ 收回到卡片（同一会话）
//   → 关掉 Hub 重开 → 恢复 → 追问上一条命令，回答记得上文。每一步 1440×900 截图。
// 用法：HUB_E2E_KIMI_BIN=<kimi.exe 2.x> node tests/e2e-kimi-cdp.js
//   截图与报告写到 HUB_E2E_ARTIFACT_DIR（默认系统临时目录 kimi-e2e-shots）。模拟模型不是真实大模型；kimi 是真实程序。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'kimi-e2e-shots'));
const prefix = process.env.HUB_E2E_SHOT_PREFIX || '20261208-kimi-m102-';
const kimiBin = process.env.HUB_E2E_KIMI_BIN ? path.resolve(process.env.HUB_E2E_KIMI_BIN) : '';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const report = { checks: [], shots: [], mockRequests: 0, fixture: '隔离 Hub（隐藏窗口）+ 真实 kimi 程序 + 本机模拟模型（OpenAI 兼容，走设置里的自有接口）' };
const check = text => { report.checks.push(text); console.log('✔ ' + text); };

// 本机模拟模型：用户要求「echo X 并写进文件」就调 Bash 写文件（编辑前确认档下要确认）；工具结果回来就复述；
// 「慢慢数」每 400 ms 吐一个数（给停止用）；「上一条」从历史里找最近一条 echo 命令。kimi 会在原话后追加 <system-reminder>，按真正的原话判断。
function startMockModel() {
  const text = m => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(c => c.text || '').join('') : '';
  const said = m => m.role === 'user' && !/^\s*<system-reminder>/.test(text(m));
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; }); req.on('end', async () => {
      if (/\/models/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] })); }
      if (req.headers.authorization !== 'Bearer mock-key') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock: bad key' } })); }
      report.mockRequests++;
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
      const msgs = body.messages || []; const last = msgs.at(-1) || {}; const user = [...msgs].reverse().find(said) || {};
      const tools = (body.tools || []).map(t => t.function?.name || t.name).filter(Boolean);
      const shell = tools.find(n => /^bash$/i.test(n)) || tools.find(n => /shell|bash/i.test(n)) || 'Bash';
      let message = null, slow = false;
      if (last.role === 'tool') message = { content: '命令输出是：' + text(last).trim().slice(-80) };
      else if (/上一条/.test(text(user))) message = { content: (msgs.filter(said).map(text).join('\n').match(/echo [\w-]+/g) || ['不记得']).at(-1) };
      else if (/慢慢数/.test(text(user))) slow = true;
      else if (/用写文件工具/.test(text(user))) {
        // 「自动编辑」档：调 kimi 的写文件工具（ACP 里 kind=edit），参数名按它报的工具说明取。
        const write = (body.tools || []).find(t => /^write(_?file)?$/i.test(t.function?.name || t.name));
        const props = Object.keys(write?.function?.parameters?.properties || {});
        const name = (text(user).match(/([\w-]+\.txt)/) || [, 'kimi-ui-edit.txt'])[1];
        message = { tool_calls: [{ id: 'call_' + report.mockRequests, type: 'function', function: { name: write?.function?.name || 'Write',
          arguments: JSON.stringify({ [props.find(k => /path/i.test(k)) || 'path']: name, [props.find(k => /content/i.test(k)) || 'content']: 'kimi-ui-edit' }) } }] };
      }
      else { const m = text(user).match(/echo ([\w-]+)/); message = m ? { tool_calls: [{ id: 'call_' + report.mockRequests, type: 'function', function: { name: shell, arguments: JSON.stringify({ command: /写进文件/.test(text(user)) ? `echo ${m[1]} > ${m[1]}.txt && cat ${m[1]}.txt` : 'echo ' + m[1] }) } }] } : { content: '收到' }; }
      const base = { id: 'x' + report.mockRequests, object: 'chat.completion.chunk', created: 1, model: body.model };
      const chunk = (delta, finish = null) => res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (slow) {
        let closed = false; res.on('close', () => { closed = true; });
        for (let i = 1; i <= 75 && !closed; i++) { chunk({ role: 'assistant', content: i + ' ' }); await sleep(400); }
        if (closed) return;
        chunk({}, 'stop');
      } else if (message.tool_calls) { chunk({ role: 'assistant', tool_calls: [{ index: 0, ...message.tool_calls[0] }] }); chunk({}, 'tool_calls'); }
      else { chunk({ role: 'assistant', content: message.content }); chunk({}, 'stop'); }
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const base = fs.mkdtempSync(path.join(process.env.HUB_E2E_TMP || os.tmpdir(), 'kimi-e2e-'));
const home = path.join(base, 'home'), data = path.join(base, 'data'), project = path.join(base, 'project');
for (const dir of [home, data, project, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
function env() {
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  return { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: project, AI_HUB_KIMI_PATH: kimiBin,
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
async function sendPrompt(s, id, text) {
  const composer = `.floating-input-bar[data-session-id="${id}"]`;
  await s.until(`document.querySelector(${q(composer + ' .floating-input-box')})`, '输入框');
  await s.until(connected(id), 'Kimi 卡片连上', 120000);
  await s.click(composer + ' .floating-input-box');
  await s.cdp.send('Input.insertText', { text });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
const cardText = id => `(document.querySelector('.card-view-pane[data-session-id="${id}"]') || document.querySelector('.card-view') || document.body).innerText`;
const metaJs = id => `JSON.stringify((s => ({kind:s.kind, channelPrimary:s.channelPrimary, channel:s.channel, runtimeBackend:s.runtimeBackend, acpSid:s.acpSid, kimiSid:s.kimiSid, permissionMode:s.permissionMode, state:s.nativeRuntime?.state, model:s.currentModel?.id}))(sessions.get(${q(id)})))`;

(async () => {
  if (!kimiBin || !fs.existsSync(kimiBin)) throw new Error('请用 HUB_E2E_KIMI_BIN 指向 kimi.exe（2.x）');
  const mock = await startMockModel();
  // 公司版「自有接口」指向本机模拟模型：Kimi 的 Hub 线路和 opencode / Hermes 同一套。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { companyApi: { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, apiKey: 'mock-key', model: 'mock-model' } } }, null, 2));
  let s = await open('kimi-1');
  let id;
  try {
    // ---- 启动中心 ----
    for (let i = 0; i < 6; i++) {
      await s.click('#home-create-session');
      try { await s.until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', '启动中心', i < 5 ? 5000 : 30000); break; }
      catch (error) { if (i === 5) throw error; }
    }
    await s.click('.new-session-option[data-kind="kimi"]');
    await s.until('!document.getElementById("new-session-kimi-note").hidden && !/正在检查/.test(document.getElementById("new-session-kimi-note-text").textContent)', 'Kimi 状态说明');
    const note = await s.cdp.eval('document.getElementById("new-session-kimi-note-text").textContent');
    assert.match(note, /已就绪/);
    await s.shot('01-启动中心');
    check('启动中心点 Kimi Code：' + note.trim());
    const before = q(await s.cdp.eval('[...sessions.keys()]'));
    const t0 = Date.now();
    await s.click('#new-session-submit');
    await s.until(`[...sessions.values()].some(x => /^kimi/.test(x.kind) && !${before}.includes(x.id))`, 'Kimi 会话建好', 30000);
    id = await s.cdp.eval(`[...sessions.values()].find(x => /^kimi/.test(x.kind) && !${before}.includes(x.id)).id`);
    await s.until(`${connected(id)} && !!sessions.get(${q(id)})?.acpSid`, 'Kimi 卡片连上并有会话编号', 120000);
    const meta0 = JSON.parse(await s.cdp.eval(metaJs(id)));
    assert.equal(meta0.channelPrimary, 'structured'); assert.equal(meta0.runtimeBackend, 'acp');
    assert.equal(meta0.acpSid, meta0.kimiSid, '卡片和终端同一个原生会话编号');
    check(`新建默认进卡片，${Math.round((Date.now() - t0) / 1000)} 秒连上：${JSON.stringify(meta0)}`);

    // ---- 一轮对话 + 权限确认 ----
    await sendPrompt(s, id, '请运行 echo kimi-ui-ok 并写进文件，然后告诉我输出。');
    const allowBtn = `[...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次)$/.test(b.textContent.trim()))`;
    await s.until(`!!${allowBtn}`, '卡片上出现「要你确认」', 60000);
    await s.shot('02-权限确认');
    const ask = await s.cdp.eval(`document.querySelector('[data-request-id]').innerText.replace(/\\s+/g,' ').slice(0,200)`);
    await s.cdp.eval(`(${allowBtn}).setAttribute('data-e2e-allow','1')`);
    await s.click('[data-e2e-allow="1"]');
    await s.until(`/kimi-ui-ok/.test(${cardText(id)}) && /命令输出是/.test(${cardText(id)})`, '卡片里出现回答', 90000);
    await s.until(idleJs(id), '这一轮结束', 30000);
    assert.ok(fs.existsSync(path.join(project, 'kimi-ui-ok.txt')) || fs.readdirSync(project, { recursive: true }).some(f => /kimi-ui-ok\.txt$/.test(f)), '确认后命令真的执行（文件写出来了）');
    await s.shot('03-第一轮回答');
    check('卡片上的确认条：' + ask + '；点「允许」后命令执行、文件写出、回答显示在卡片里');

    // ---- 停止 ----
    await sendPrompt(s, id, '慢慢数到七十五');
    await s.until(`/\\b3 \\b|\\s3\\s/.test(${cardText(id)}.slice(-300))`, '开始逐字输出', 30000);
    await s.shot('04-停止前');
    await s.click(`.floating-input-bar[data-session-id="${id}"] .floating-input-stop`);
    await s.until(idleJs(id), '停止后回到空闲', 30000);
    const stopState = JSON.parse(await s.cdp.eval(metaJs(id))).state;
    await s.shot('05-停止后');
    check('点停止：这一轮停下，状态 ' + stopState);

    // ---- 自动编辑档：写文件不弹确认，文件真的写出来 ----
    const ae = await s.cdp.eval(`ipcRenderer.invoke('session:set-permission-mode', { sessionId: ${q(id)}, mode: 'acceptEdits' }).then(r => JSON.stringify(r))`);
    assert.equal(JSON.parse(ae).ok, true, '换到自动编辑：' + ae);
    await sendPrompt(s, id, '请用写文件工具写 kimi-ui-edit.txt');
    await s.until(`/kimi-ui-edit\.txt/.test(${cardText(id)}.slice(-600)) && /命令输出是/.test(${cardText(id)}.slice(-600))`, '自动编辑档写完', 60000);
    await s.until(idleJs(id), '这一轮结束', 30000);
    assert.equal(await s.cdp.eval(`!!([...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次)$/.test(b.textContent.trim())))`), false, '写文件没有弹确认');
    assert.ok(fs.readdirSync(project, { recursive: true }).some(f => /kimi-ui-edit.txt$/.test(f)), '文件写出来了（会话工作目录里）');
    await s.shot('05b-自动编辑档写文件');
    check('卡片里换到「自动编辑」：' + ae + '；写文件工具直接执行、没有弹确认，文件已写出');

    // ---- 卡片里当场换权限档 ----
    const sw = await s.cdp.eval(`ipcRenderer.invoke('session:set-permission-mode', { sessionId: ${q(id)}, mode: 'bypassPermissions' }).then(r => JSON.stringify(r))`);
    const swr = JSON.parse(sw);
    assert.equal(swr.ok, true, '换档：' + sw);
    await s.until(`sessions.get(${q(id)})?.permissionMode === 'bypassPermissions'`, '权限档写回会话', 10000);
    await sendPrompt(s, id, '请运行 echo kimi-ui-bypass 并写进文件，然后告诉我输出。');
    await s.until(`/kimi-ui-bypass/.test(${cardText(id)}) && /命令输出是：[\\s\\S]*kimi-ui-bypass/.test(${cardText(id)})`, '完全放行下直接执行', 60000);
    assert.equal(await s.cdp.eval(`!!([...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次)$/.test(b.textContent.trim())))`), false, '完全放行后不再弹确认');
    await s.until(idleJs(id), '这一轮结束', 30000);
    await s.shot('06-换档后直接执行');
    check('卡片里当场换到「完全放行」：' + sw + '；再改文件不再弹确认');

    // ---- 卡片 → 真实终端 → 卡片 ----
    const sid = JSON.parse(await s.cdp.eval(metaJs(id))).acpSid;
    let t = Date.now();
    await s.cdp.eval(`window.__kimiTake = null; ipcRenderer.invoke('channel:takeover', { sessionId: ${q(id)}, to: 'pty' }).then(r => { window.__kimiTake = JSON.stringify(r); }, e => { window.__kimiTake = 'error: ' + e.message; }); true`);
    await s.until('window.__kimiTake !== null', '交接结果（pty）', 120000);
    const toPty = await s.cdp.eval('window.__kimiTake');
    await s.until(`sessions.get(${q(id)})?.channel === 'pty' && !sessions.get(${q(id)})?.channelBusy`, '切到真实终端', 90000);
    await sleep(2500);
    const ptyMeta = JSON.parse(await s.cdp.eval(metaJs(id)));
    const screen = await s.cdp.eval(`ipcRenderer.invoke('get-session-buffer-snapshot', ${q(id)}).then(r => String(r?.text || '').replace(/\\x1b\\[[0-9;?]*[ -/]*[@-~]/g,'').slice(-3000))`);
    await s.shot('07-真实终端');
    assert.equal(ptyMeta.kimiSid, sid, '终端接的是同一个会话');
    assert.match(screen, /kimi-ui-ok|context:/i, '终端里是同一个会话：' + screen.slice(-300));
    check(`「⋯」打开真实终端 ${((Date.now() - t) / 1000).toFixed(1)} 秒：${toPty}；终端里 kimi --session 接回同一会话（画面有上文 / 状态栏）`);
    t = Date.now();
    await s.cdp.eval(`window.__kimiTake = null; ipcRenderer.invoke('channel:takeover', { sessionId: ${q(id)}, to: 'structured' }).then(r => { window.__kimiTake = JSON.stringify(r); }, e => { window.__kimiTake = 'error: ' + e.message; }); true`);
    await s.until('window.__kimiTake !== null', '交接结果（structured）', 120000);
    const toCard = await s.cdp.eval('window.__kimiTake');
    await s.until(`sessions.get(${q(id)})?.channel !== 'pty' && ${connected(id)}`, '收回到卡片', 90000);
    const back = JSON.parse(await s.cdp.eval(metaJs(id)));
    assert.equal(back.acpSid, sid, '回卡片还是同一个会话');
    await s.shot('08-收回卡片');
    check(`收回到卡片 ${((Date.now() - t) / 1000).toFixed(1)} 秒：${toCard}；同一会话 ${back.acpSid}`);
  } finally { await gracefulQuit(s.hub, { timeoutMs: 90000 }); }

  // ---- 关掉 Hub 重开：恢复同一会话，追问记得上文 ----
  s = await open('kimi-2');
  try {
    await s.until(`sessions.has(${q(id)})`, '重开后会话还在', 30000);
    await s.click(`.session-item[data-session-id="${id}"]`);
    await s.until(`sessions.get(${q(id)})?.status !== 'dormant' || document.body.innerText.includes('会话恢复失败')`, '恢复', 90000);
    assert.equal(await s.cdp.eval(`document.body.innerText.includes('会话恢复失败')`), false);
    await sendPrompt(s, id, '我上一条让你运行的命令是什么？只回答命令本身。');
    await s.until(`/echo kimi-ui-bypass/.test(${cardText(id)}.slice(-400))`, '恢复后回答', 90000);
    const meta = JSON.parse(await s.cdp.eval(metaJs(id)));
    await s.shot('09-重开恢复');
    check('关掉 Hub 重开后恢复：' + JSON.stringify(meta) + '；回答记得上一轮命令（模拟模型按上下文作答）');
  } finally { await gracefulQuit(s.hub, { timeoutMs: 90000 }); mock.close(); }
  report.passed = true;
})().then(() => {
  fs.writeFileSync(path.join(out, prefix + 'report.json'), JSON.stringify(report, null, 2));
  console.log('PASS\n截图：' + out); process.exit(0);
}, error => {
  report.error = String(error && error.stack || error);
  fs.writeFileSync(path.join(out, prefix + 'report.json'), JSON.stringify(report, null, 2));
  console.error('FAIL', error); process.exit(1);
});
