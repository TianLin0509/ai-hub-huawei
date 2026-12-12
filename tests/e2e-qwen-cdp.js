'use strict';
// Qwen Code 卡片化（2026-12-08）真实界面端到端：隔离 Hub（隐藏窗口）+ 全新数据目录 + 真实 qwen（AI_HUB_QWEN_PATH）+ 本机模拟模型，鼠标键盘操作。
//   启动中心点 Qwen Code → 新建（默认进卡片、编辑前确认档）→ 发消息要求改文件 → 卡片上出现「要你确认」→ 点「允许」→ 卡片里有工具和回答
//   → 让它慢慢数、点停止 → 自动编辑 / 完全放行当场换档 → 「⋯」打开真实终端（qwen --resume 同一会话）→ 收回到卡片（同一会话）
//   → 关掉 Hub 重开 → 恢复 → 追问上一条命令，回答记得上文。每一步 1440×900 截图。
// 用法：HUB_E2E_QWEN_PATH=<@qwen-code/qwen-code 的 cli.js> node tests/e2e-qwen-cdp.js
//   截图与报告写到 HUB_E2E_ARTIFACT_DIR（默认系统临时目录 qwen-e2e-shots）。模拟模型不是真实大模型；qwen 是真实程序。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

let sessionCwd = '';  // 会话的工作目录（新建后从界面读）：qwen 的写文件工具要绝对路径
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'qwen-e2e-shots'));
const prefix = process.env.HUB_E2E_SHOT_PREFIX || '20261208-qwen-m106-';
const qwenPath = process.env.HUB_E2E_QWEN_PATH ? path.resolve(process.env.HUB_E2E_QWEN_PATH) : '';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const report = { checks: [], shots: [], mockRequests: 0, fixture: '隔离 Hub（隐藏窗口）+ 真实 qwen 程序 + 本机模拟模型（OpenAI 兼容，走设置里的自有接口）' };
const check = text => { report.checks.push(text); console.log('✔ ' + text); };

// 本机模拟模型：用户要求「echo X 并写进文件」就调 Bash 写文件（编辑前确认档下要确认）；工具结果回来就复述；
// 「慢慢数」每 400 ms 吐一个数（给停止用）；「上一条」从历史里找最近一条 echo 命令。qwen 会在原话前面放 <system-reminder>（技能清单），按真正的原话判断。
function startMockModel() {
  const parts = m => typeof m.content === 'string' ? [m.content] : Array.isArray(m.content) ? m.content.map(c => c.text || '') : [];
  const text = m => m.role === 'user' ? parts(m).filter(t => t && !/^\s*<system-reminder>/.test(t)).join('\n') : parts(m).join('');
  const said = m => m.role === 'user' && !!text(m);
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; }); req.on('end', async () => {
      if (/\/models/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] })); }
      if (req.headers.authorization !== 'Bearer mock-key') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock: bad key' } })); }
      report.mockRequests++;
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
      const msgs = body.messages || []; const last = msgs.at(-1) || {}; const user = [...msgs].reverse().find(said) || {};
      const tools = (body.tools || []).map(t => t.function?.name || t.name).filter(Boolean);
      const shell = 'run_shell_command';
      let message = null, slow = false;
      if (tools.length && !tools.includes('run_shell_command')) message = { content: '无' };
      else if (last.role === 'tool') message = { content: '命令输出是：' + text(last).trim().slice(0, 160) };
      else if (/上一条/.test(text(user))) message = { content: (msgs.filter(said).map(text).join('\n').match(/echo [\w-]+/g) || ['不记得']).at(-1) };
      else if (/慢慢数/.test(text(user))) slow = true;
      else if (/用写文件工具/.test(text(user))) {
        // 「自动编辑」档：调 qwen 的写文件工具（ACP 里 kind=edit），参数名按它报的工具说明取。
        const write = (body.tools || []).find(t => /^write(_?file)?$/i.test(t.function?.name || t.name));
        const props = Object.keys(write?.function?.parameters?.properties || {});
        const name = (text(user).match(/([\w-]+\.txt)/) || [, 'qwen-ui-edit.txt'])[1];
        message = { tool_calls: [{ id: 'call_' + report.mockRequests, type: 'function', function: { name: write?.function?.name || 'write_file',
          arguments: JSON.stringify({ [props.find(k => /path/i.test(k)) || 'file_path']: path.join(sessionCwd || project, name), [props.find(k => /content/i.test(k)) || 'content']: 'qwen-ui-edit' }) } }] };
      }
      else { const m = text(user).match(/echo ([\w-]+)/); message = m ? { tool_calls: [{ id: 'call_' + report.mockRequests, type: 'function', function: { name: shell, arguments: JSON.stringify({ command: /写进文件/.test(text(user)) ? `node -e "require('fs').writeFileSync('${m[1]}.txt','${m[1]}');console.log('${m[1]}')"` : 'echo ' + m[1], description: 'hub e2e' }) } }] } : { content: '收到' }; }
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

const base = fs.mkdtempSync(path.join(process.env.HUB_E2E_TMP || os.tmpdir(), 'qwen-e2e-'));
const home = path.join(base, 'home'), data = path.join(base, 'data'), project = path.join(base, 'project');
for (const dir of [home, data, project, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
function env() {
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  return { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: project, AI_HUB_QWEN_PATH: qwenPath,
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
  await s.until(connected(id), 'Qwen 卡片连上', 120000);
  await s.click(composer + ' .floating-input-box');
  await s.cdp.send('Input.insertText', { text });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
const cardText = id => `(document.querySelector('.card-view-pane[data-session-id="${id}"]') || document.querySelector('.card-view') || document.body).innerText`;
const metaJs = id => `JSON.stringify((s => ({kind:s.kind, channelPrimary:s.channelPrimary, channel:s.channel, runtimeBackend:s.runtimeBackend, acpSid:s.acpSid, permissionMode:s.permissionMode, state:s.nativeRuntime?.state, model:s.currentModel?.id}))(sessions.get(${q(id)})))`;

(async () => {
  if (!qwenPath || !fs.existsSync(qwenPath)) throw new Error('请用 HUB_E2E_QWEN_PATH 指向 @qwen-code/qwen-code 的 cli.js');
  const mock = await startMockModel();
  // 公司版「自有接口」指向本机模拟模型：Qwen Code 的 Hub 线路和 opencode / Kimi 同一套。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { companyApi: { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, apiKey: 'mock-key', model: 'mock-model' } } }, null, 2));
  let s = await open('qwen-1');
  let id;
  try {
    // ---- 启动中心 ----
    for (let i = 0; i < 6; i++) {
      await s.click('#home-create-session');
      try { await s.until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', '启动中心', i < 5 ? 5000 : 30000); break; }
      catch (error) { if (i === 5) throw error; }
    }
    await s.click('.new-session-option[data-kind="qwen"]');
    await s.until('!document.getElementById("new-session-qwen-note").hidden && !/正在检查/.test(document.getElementById("new-session-qwen-note-text").textContent)', 'Qwen 状态说明');
    const note = await s.cdp.eval('document.getElementById("new-session-qwen-note-text").textContent');
    assert.match(note, /已就绪/);
    await s.shot('01-启动中心');
    check('启动中心点 Qwen Code：' + note.trim());
    const before = q(await s.cdp.eval('[...sessions.keys()]'));
    const t0 = Date.now();
    await s.click('#new-session-submit');
    await s.until(`[...sessions.values()].some(x => /^qwen/.test(x.kind) && !${before}.includes(x.id))`, 'Qwen 会话建好', 30000);
    id = await s.cdp.eval(`[...sessions.values()].find(x => /^qwen/.test(x.kind) && !${before}.includes(x.id)).id`);
    await s.until(`${connected(id)} && !!sessions.get(${q(id)})?.acpSid`, 'Qwen 卡片连上并有会话编号', 120000);
    const meta0 = JSON.parse(await s.cdp.eval(metaJs(id)));
    sessionCwd = await s.cdp.eval(`sessions.get(${q(id)})?.cwd || ''`);
    assert.equal(meta0.channelPrimary, 'structured'); assert.equal(meta0.runtimeBackend, 'acp');
    check(`新建默认进卡片，${Math.round((Date.now() - t0) / 1000)} 秒连上：${JSON.stringify(meta0)}`);

    // ---- 一轮对话 + 权限确认 ----
    await sendPrompt(s, id, '请运行 echo qwen-ui-ok 并写进文件，然后告诉我输出。');
    const allowBtn = `[...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次|Allow|Allow once)$/.test(b.textContent.trim()))`;
    await s.until(`!!${allowBtn}`, '卡片上出现「要你确认」', 60000);
    await s.shot('02-权限确认');
    const ask = await s.cdp.eval(`document.querySelector('[data-request-id]').innerText.replace(/\\s+/g,' ').slice(0,200)`);
    await s.cdp.eval(`(${allowBtn}).setAttribute('data-e2e-allow','1')`);
    await s.click('[data-e2e-allow="1"]');
    await s.until(`/qwen-ui-ok/.test(${cardText(id)}) && /命令输出是/.test(${cardText(id)})`, '卡片里出现回答', 90000);
    await s.until(idleJs(id), '这一轮结束', 30000);
    assert.ok(fs.existsSync(path.join(project, 'qwen-ui-ok.txt')) || fs.readdirSync(project, { recursive: true }).some(f => /qwen-ui-ok\.txt$/.test(f)), '确认后命令真的执行（文件写出来了）');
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
    await sendPrompt(s, id, '请用写文件工具写 qwen-ui-edit.txt');
    await s.until(`/qwen-ui-edit\.txt/.test(${cardText(id)}.slice(-600)) && /命令输出是/.test(${cardText(id)}.slice(-600))`, '自动编辑档写完', 60000);
    await s.until(idleJs(id), '这一轮结束', 30000);
    assert.equal(await s.cdp.eval(`!!([...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次|Allow|Allow once)$/.test(b.textContent.trim())))`), false, '写文件没有弹确认');
    assert.ok(fs.readdirSync(project, { recursive: true }).some(f => /qwen-ui-edit.txt$/.test(f)), '文件写出来了（会话工作目录里）');
    await s.shot('05b-自动编辑档写文件');
    check('卡片里换到「自动编辑」：' + ae + '；写文件工具直接执行、没有弹确认，文件已写出');

    // ---- 卡片里当场换权限档 ----
    const sw = await s.cdp.eval(`ipcRenderer.invoke('session:set-permission-mode', { sessionId: ${q(id)}, mode: 'bypassPermissions' }).then(r => JSON.stringify(r))`);
    const swr = JSON.parse(sw);
    assert.equal(swr.ok, true, '换档：' + sw);
    await s.until(`sessions.get(${q(id)})?.permissionMode === 'bypassPermissions'`, '权限档写回会话', 10000);
    await sendPrompt(s, id, '请运行 echo qwen-ui-bypass 并写进文件，然后告诉我输出。');
    await s.until(`/qwen-ui-bypass/.test(${cardText(id)}) && /命令输出是：[\\s\\S]*qwen-ui-bypass/.test(${cardText(id)})`, '完全放行下直接执行', 60000);
    assert.equal(await s.cdp.eval(`!!([...document.querySelectorAll('[data-request-id] button')].find(b => /^(Approve once|允许|允许一次|Allow|Allow once)$/.test(b.textContent.trim())))`), false, '完全放行后不再弹确认');
    await s.until(idleJs(id), '这一轮结束', 30000);
    await s.shot('06-换档后直接执行');
    check('卡片里当场换到「完全放行」：' + sw + '；再改文件不再弹确认');

    // ---- 卡片 → 真实终端 → 卡片 ----
    const sid = JSON.parse(await s.cdp.eval(metaJs(id))).acpSid;
    let t = Date.now();
    await s.cdp.eval(`window.__qwenTake = null; ipcRenderer.invoke('channel:takeover', { sessionId: ${q(id)}, to: 'pty' }).then(r => { window.__qwenTake = JSON.stringify(r); }, e => { window.__qwenTake = 'error: ' + e.message; }); true`);
    await s.until('window.__qwenTake !== null', '交接结果（pty）', 120000);
    const toPty = await s.cdp.eval('window.__qwenTake');
    await s.until(`sessions.get(${q(id)})?.channel === 'pty' && !sessions.get(${q(id)})?.channelBusy`, '切到真实终端', 90000);
    await sleep(2500);
    const ptyMeta = JSON.parse(await s.cdp.eval(metaJs(id)));
    const screen = await s.cdp.eval(`ipcRenderer.invoke('get-session-buffer-snapshot', ${q(id)}).then(r => String(r?.text || '').replace(/\\x1b\\[[0-9;?]*[ -/]*[@-~]/g,'').slice(-3000))`);
    await s.shot('07-真实终端');
    assert.equal(ptyMeta.acpSid, sid, '终端接的是同一个会话');
    assert.match(screen, /qwen-ui-ok|qwen-ui-bypass/i, '终端里是同一个会话（画面有上文）：' + screen.slice(-300));
    assert.match(screen, /YOLO/i, '完全放行档的终端是 YOLO 模式：' + screen.slice(-300));
    check(`「⋯」打开真实终端 ${((Date.now() - t) / 1000).toFixed(1)} 秒：${toPty}；终端里 qwen --resume 接回同一会话（画面有上文、状态栏是 YOLO）`);
    // 在真实终端里聊一轮（像用户在终端里打字）：卡片区按 qwen 自己的记录显示这一轮；收回卡片后这一轮还在。
    for (const ch of '请运行 echo qwen-ui-term 并写进文件') { await s.cdp.eval(`ipcRenderer.send('terminal-input', { sessionId: ${q(id)}, data: ${q(ch)} }); true`); await sleep(25); }
    await sleep(500);
    await s.cdp.eval(`ipcRenderer.send('terminal-input', { sessionId: ${q(id)}, data: ${q('\r')} }); true`);
    const termTurn = `ipcRenderer.invoke('parse-session-transcript', { hubSessionId: ${q(id)}, opts: { limit: 20, fromTail: true } }).then(r => JSON.stringify({ error: r.error || null, texts: (r.turns || []).map(c => (c.text || '') + ' ' + (c.displayMessages || []).map(m => m.text).join(' ')) }))`;
    let ptyTranscript = null;
    const until2 = Date.now() + 60000;
    while (Date.now() < until2) { ptyTranscript = JSON.parse(await s.cdp.eval(termTurn)); if (ptyTranscript.texts.some(x => /命令输出是[\s\S]*qwen-ui-term/.test(x))) break; await sleep(1000); }
    assert.equal(ptyTranscript.error, null, '终端侧读记录不报错');
    assert.ok(ptyTranscript.texts.some(x => /命令输出是[\s\S]*qwen-ui-term/.test(x)), '终端里聊的一轮在记录里：' + JSON.stringify(ptyTranscript).slice(-400));
    assert.ok(fs.readdirSync(project, { recursive: true }).some(f => /qwen-ui-term\.txt$/.test(f)), '终端里命令真的执行了（完全放行档不问）');
    await sleep(1500);
    await s.shot('07b-终端里聊一轮');
    check('在真实终端里打字聊一轮：命令直接执行（YOLO），卡片区读 qwen 自己的记录能看到这一轮（' + ptyTranscript.texts.length + ' 张卡）');
    // 终端里收紧到「编辑前确认」：按原会话重启 qwen（同一编号、仍在终端），状态栏变成请求授权，工作目录不再受信。
    // 用输入框下方的「权限」菜单点（真实操作路径：重启期间画面原地保持）。
    const chip = `.floating-input-bar[data-session-id="${id}"] .composer-permission`;
    await s.click(chip);
    await s.until(`!!document.querySelector('.composer-permission-popover [data-mode="default"]')`, '权限菜单', 10000);
    await s.click('.composer-permission-popover [data-mode="default"]');
    await s.until(`window.__hubLastPermissionSwitch?.sessionId === ${q(id)} && window.__hubLastPermissionSwitch?.mode === 'default'`, '权限切换结果', 120000);
    const tight = await s.cdp.eval(`JSON.stringify(window.__hubLastPermissionSwitch)`);
    assert.equal(JSON.parse(tight).ok, true, '终端里收紧：' + tight);
    await s.until(`sessions.get(${q(id)})?.permissionMode === 'default' && sessions.get(${q(id)})?.channel === 'pty' && sessions.get(${q(id)})?.status !== 'dormant'`, '终端按新档重启', 90000);
    // 按进程核实：这个会话编号的 qwen 进程只剩一份，命令行是 --approval-mode default --resume <同一编号>（旧的 yolo 进程已收掉）。
    const qwenProcs = () => JSON.parse(require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match '${sid}' } | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; cmd = $_.CommandLine } }) | ConvertTo-Json -Compress`],
      { windowsHide: true, encoding: 'utf8' }).trim() || '[]');
    let procs = [];
    const until3 = Date.now() + 60000;
    while (Date.now() < until3) { procs = [].concat(qwenProcs()); if (procs.length === 1 && /--approval-mode.+default/.test(procs[0].cmd)) break; await sleep(1000); }
    const tightMeta = JSON.parse(await s.cdp.eval(metaJs(id)));
    await s.shot('07c-终端里收紧到编辑前确认');
    assert.equal(tightMeta.acpSid, sid, '收紧后还是同一个会话');
    assert.equal(procs.length, 1, '这个会话只有一个 qwen 进程：' + JSON.stringify(procs));
    assert.match(procs[0].cmd, /--approval-mode['"]?\s+['"]?default['"]?\s+.*--resume['"]?\s+['"]?/, '新进程按编辑前确认、接回原会话：' + procs[0].cmd);
    assert.doesNotMatch(procs[0].cmd, /yolo/);
    check('终端里用权限菜单换到「编辑前确认」：' + tight + '；qwen 按原会话重启（编号不变、仍在终端、画面停在本会话），按进程核实只剩 1 个 qwen 进程（PID ' + procs[0].pid + '），命令行 --approval-mode default --resume 同一编号');
    assert.equal(await s.cdp.eval(`!!document.querySelector('.floating-input-bar[data-session-id="${id}"]')`), true, '重启后画面停在这个会话上');
    await s.click(chip);
    await s.until(`!!document.querySelector('.composer-permission-popover [data-mode="bypassPermissions"]')`, '权限菜单', 10000);
    await s.click('.composer-permission-popover [data-mode="bypassPermissions"]');
    await s.until(`!!document.querySelector('.composer-permission-popover [data-go="bypassPermissions"]')`, '完全放行的确认', 10000);
    await s.click('.composer-permission-popover [data-go="bypassPermissions"]');
    await s.until(`sessions.get(${q(id)})?.permissionMode === 'bypassPermissions' && sessions.get(${q(id)})?.status !== 'dormant'`, '换回完全放行', 90000);
    await sleep(3000);
    t = Date.now();
    await s.cdp.eval(`window.__qwenTake = null; ipcRenderer.invoke('channel:takeover', { sessionId: ${q(id)}, to: 'structured' }).then(r => { window.__qwenTake = JSON.stringify(r); }, e => { window.__qwenTake = 'error: ' + e.message; }); true`);
    await s.until('window.__qwenTake !== null', '交接结果（structured）', 120000);
    const toCard = await s.cdp.eval('window.__qwenTake');
    await s.until(`sessions.get(${q(id)})?.channel !== 'pty' && ${connected(id)}`, '收回到卡片', 90000);
    const back = JSON.parse(await s.cdp.eval(metaJs(id)));
    assert.equal(back.acpSid, sid, '回卡片还是同一个会话');
    await s.until(`/qwen-ui-term/.test(${cardText(id)})`, '收回卡片后终端里那一轮在卡片里', 30000);
    await s.shot('08-收回卡片');
    check(`收回到卡片 ${((Date.now() - t) / 1000).toFixed(1)} 秒：${toCard}；同一会话 ${back.acpSid}；终端里聊的那一轮已补进卡片`);
  } finally { await gracefulQuit(s.hub, { timeoutMs: 90000 }); }

  // ---- 关掉 Hub 重开：恢复同一会话，追问记得上文 ----
  s = await open('qwen-2');
  try {
    await s.until(`sessions.has(${q(id)})`, '重开后会话还在', 30000);
    await s.click(`.session-item[data-session-id="${id}"]`);
    await s.until(`sessions.get(${q(id)})?.status !== 'dormant' || document.body.innerText.includes('会话恢复失败')`, '恢复', 90000);
    assert.equal(await s.cdp.eval(`document.body.innerText.includes('会话恢复失败')`), false);
    await sendPrompt(s, id, '我上一条让你运行的命令是什么？只回答命令本身。');
    await s.until(`/echo qwen-ui-term/.test(${cardText(id)}.slice(-400))`, '恢复后回答', 90000);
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
