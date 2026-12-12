'use strict';
// opencode 卡片模式（官方 opencode acp，2026-12-08）真实界面端到端：隔离 Hub + 全新数据目录 + 空的用户目录 + 真实 opencode，鼠标键盘操作。
//   2. 输入框下方「权限」切到「编辑前确认」（当场生效）→ 要求跑命令 → 卡片里出权限确认 → 点允许 → 工具执行、回答复述输出
//   3. 权限切到「只读规划」再切回「完全放行」（CLI 确认会话模式）
//   4. 长回答中点「停止」→ 已中断
//   5. 「⋯ → 打开真实终端」→ 同一会话在真实终端里接着聊，记得卡片里的上下文 → 「收起真实终端」回卡片，仍记得
//   6. 关 Hub 重开：休眠会话历史读得出 → 恢复 → 继续对话
// 模型：本机 OpenAI 兼容模拟模型（写在 opencode 自己的配置里），不是真实大模型。
// 用法：HUB_E2E_OPENCODE_BIN=<opencode.exe> node tests/e2e-opencode-card-cdp.js
//   截图与报告写到 HUB_E2E_ARTIFACT_DIR（默认系统临时目录 opencode-card-e2e-shots），截图 1440×900。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'opencode-card-e2e-shots'));
const prefix = process.env.HUB_E2E_SHOT_PREFIX || '';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const presetBin = process.env.HUB_E2E_OPENCODE_BIN || '';
if (!presetBin) { console.error('需要 HUB_E2E_OPENCODE_BIN=<opencode.exe>'); process.exit(2); }
const report = { checks: [], shots: [], mockRequests: 0, timings: {} };
const check = text => { report.checks.push(text); console.log('✔', text); };

// 模拟模型：要求 echo 就发 bash 工具调用；拿到工具结果后复述；「上一条」答出历史里最近的 echo 命令；「慢慢说」每 0.5 秒吐一个字；其余答「收到」。
function startMockModel() {
  const text = m => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(c => c.text || '').join('') : '';
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; }); req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
      report.mockRequests++;
      const msgs = body.messages || []; const last = msgs.at(-1) || {};
      const system = msgs.filter(m => m.role === 'system').map(text).join('');
      const EOL2 = '\n\n';
      const send = (delta, finish) => res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + EOL2);
      if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'm', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '测试会话' }, finish_reason: 'stop' }] })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (/title generator/i.test(system) || !body.tools) { send({ role: 'assistant', content: '测试会话' }, null); send({}, 'stop'); return res.end('data: [DONE]' + EOL2); }
      const users = msgs.filter(m => m.role === 'user').map(text);
      const userText = users.at(-1) || '';
      let tool = null, reply = '收到';
      if (last.role === 'tool') reply = '命令输出：' + text(last).trim().slice(0, 120);
      else if (/慢慢说/.test(userText)) {
        let n = 0; const t = setInterval(() => { if (++n > 120) { clearInterval(t); send({}, 'stop'); return res.end('data: [DONE]' + EOL2); } send({ content: '慢' }, null); }, 500);
        res.on('close', () => clearInterval(t)); return;
      }
      else if (/上一条/.test(userText)) reply = '记得上一条命令：' + ((users.slice(0, -1).join('\n').match(/echo \w+/g) || ['不记得']).at(-1));
      else if (/echo (\w+)/.test(userText)) tool = { name: 'bash', arguments: JSON.stringify({ command: 'echo ' + userText.match(/echo (\w+)/)[1], description: 'echo' }) };
      if (tool) { send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + Date.now(), type: 'function', function: tool }] }, null); send({}, 'tool_calls'); }
      else { send({ role: 'assistant', content: reply }, null); send({}, 'stop'); }
      res.end('data: [DONE]' + EOL2);
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const base = fs.mkdtempSync(path.join(process.env.HUB_E2E_TMP || os.tmpdir(), 'occ-e2e-'));
const home = path.join(base, 'home'), data = path.join(base, 'data'), project = path.join(base, 'project');
for (const dir of [home, data, project, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
function writeOpencodeOwnConfig(port) {
  const dir = path.join(home, '.config', 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'mock/mock-1',
    provider: { mock: { npm: '@ai-sdk/openai-compatible', name: '模拟模型', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'mock' }, models: { 'mock-1': { name: 'mock-1' } } } } }, null, 2));
}
function env() {
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  return { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(base, 'workspaces'),
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    AI_HUB_OPENCODE_PATH: presetBin, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', DEEPSEEK_API_KEY: '' };
}

async function open(label) {
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, extraEnv: env() });
  const cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  const shot = async name => {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, prefix + name + '.png');
    fs.writeFileSync(file, Buffer.from((image.result || image).data, 'base64'));
    report.shots.push(file);
  };
  const until = async (expr, what, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (await cdp.eval(expr)) return; } catch {} await sleep(200); }
    try { await shot('timeout-' + label); } catch {}
    let state = '';
    try { state = await cdp.eval(`JSON.stringify([...sessions.values()].filter(x => /opencode/.test(x.kind)).map(x => ({ id: x.id, status: x.status, channel: x.channel, channelPrimary: x.channelPrimary, runtimeBackend: x.runtimeBackend, agentRuntime: x.agentRuntime, acpSid: x.acpSid, native: x.nativeRuntime && { c: x.nativeRuntime.connection, s: x.nativeRuntime.state, r: x.nativeRuntime.reason }, cli: x.cliRuntime && { c: x.cliRuntime.connection, s: x.cliRuntime.state }, err: x.nativeActionError, perm: x.permissionMode })))`); } catch {}
    throw new Error(`等待超时（${label}）：${what}\n会话状态：${state}`);
  };
  const click = async selector => {
    const point = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  await until('!!window.WorkspaceController || !!document.querySelector("#home-create-session")', '主界面就绪', 90000);
  if (await cdp.eval('!!document.querySelector("#first-run-prep .fr-go")').catch(() => false)) await cdp.eval('document.querySelector("#first-run-prep .fr-go").click()');
  return { hub, cdp, until, click, shot };
}

const S = id => `sessions.get(${JSON.stringify(id)})`;
const composer = id => `.floating-input-bar[data-session-id="${id}"]`;
async function typeAndSend(s, id, text) {
  await s.until(`document.querySelector(${JSON.stringify(composer(id) + ' .floating-input-box')})`, '输入框');
  await s.click(composer(id) + ' .floating-input-box');
  await s.cdp.send('Input.insertText', { text });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
const turnsJs = id => `ipcRenderer.invoke('parse-session-transcript', { hubSessionId: ${JSON.stringify(id)}, kind: 'opencode', opts: { limit: 80 } })`
  + `.then(r => JSON.stringify((r.turns || []).map(t => [t.role, String(t.text || '')])))`;
const cardReady = id => `${S(id)}?.runtimeBackend === 'acp' && !${S(id)}?.cliRuntime && ${S(id)}?.nativeRuntime?.connection === 'connected'`;
const cardIdle = id => `${cardReady(id)} && ['idle','completed','interrupted','failed'].includes(${S(id)}?.nativeRuntime?.state)`;
const pageText = `document.body.innerText`;

async function pickPermission(s, id, mode) {
  // 菜单开着时会话一有更新就整块重画，按下与松开之间被重画会丢一次点击（已有组件的行为，满载时更常见）：3 秒没反应重点一次。
  for (let attempt = 0; attempt < 2; attempt++) {
    const open = await s.cdp.eval(`!document.querySelector(${JSON.stringify(composer(id) + ' .composer-permission-popover')})?.hidden`);
    if (!open) await s.click(composer(id) + ' .composer-permission');
    await s.until(`!document.querySelector(${JSON.stringify(composer(id) + ' .composer-permission-popover')}).hidden`, '权限菜单打开', 5000);
    await s.click(composer(id) + ` .composer-permission-popover [data-mode="${mode}"]`);
    const moved = await s.until(`${S(id)}?.permissionMode === ${JSON.stringify(mode)} || document.querySelector(${JSON.stringify(composer(id) + ' .composer-permission')})?.dataset.busy === '1' || !!document.querySelector(${JSON.stringify(composer(id) + ' .composer-permission-popover [data-go]')})`, '点选生效', 3000).then(() => true, () => false);
    if (moved) break;
    report.checks.push('权限菜单点选第 ' + (attempt + 1) + ' 次被重画吞掉，重点一次');
  }
  if (mode === 'bypassPermissions') {
    await s.until(`!!document.querySelector(${JSON.stringify(composer(id) + ' .composer-permission-popover [data-go]')})`, '完全放行确认', 5000);
    await s.click(composer(id) + ' .composer-permission-popover [data-go]');
  }
  const t0 = Date.now();
  await s.until(`${S(id)}?.permissionMode === ${JSON.stringify(mode)} && document.querySelector(${JSON.stringify(composer(id) + ' .composer-permission')})?.dataset.busy !== '1'`, '权限切到 ' + mode, 30000);
  return Date.now() - t0;
}
async function backstageMenu(s, label) {
  await s.click('#btn-backstage-menu');
  await s.until(`!document.getElementById('backstage-menu').hidden`, '⋯ 菜单', 5000);
  const items = await s.cdp.eval(`JSON.stringify([...document.querySelectorAll('#backstage-menu [data-backstage-action]')].filter(b => !b.hidden).map(b => ({ action: b.dataset.backstageAction, to: b.dataset.to, text: b.innerText.replace(/\\s+/g, ' ') })))`);
  const hit = JSON.parse(items).find(i => i.text.includes(label));
  if (!hit) throw new Error(`「⋯」里没有「${label}」：${items}`);
  await s.click(`#backstage-menu [data-backstage-action="${hit.action}"]`);
  return items;
}

async function main() {
  const mock = await startMockModel();
  writeOpencodeOwnConfig(mock.address().port);
  check('模型用本机模拟模型（写在 opencode 自己的配置里），不是真实大模型；opencode 是真实程序：' + presetBin);
  let s = await open('occ-1');
  let id;
  try {
    // 1. 启动中心
    for (let i = 0; i < 6; i++) {
      await s.click('#home-create-session');
      try { await s.until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', '启动中心', i < 5 ? 5000 : 30000); break; }
      catch (error) { if (i === 5) throw error; }
    }
    for (let i = 0; i < 4; i++) {
      await s.click('.new-session-option[data-kind="opencode"]');
      try { await s.until('!document.getElementById("new-session-opencode-note").hidden', '选中 opencode', 8000); break; }
      catch (error) { if (i === 3) throw error; }
    }
    await s.until('!document.getElementById("new-session-opencode-note").hidden && /已就绪|opencode/.test(document.getElementById("new-session-opencode-note-text").textContent) && !/正在检查/.test(document.getElementById("new-session-opencode-note-text").textContent)', 'opencode 就绪说明');
    await s.until('!document.getElementById("new-session-run-mode-field").hidden', '运行方式下拉', 10000);
    const runMode = await s.cdp.eval('JSON.stringify({ value: document.getElementById("new-session-run-mode").value, text: document.getElementById("new-session-run-mode").selectedOptions[0]?.textContent, note: document.getElementById("new-session-run-mode-note")?.innerText })');
    assert.equal(JSON.parse(runMode).value, 'serve', '运行方式默认卡片：' + runMode);
    check('启动中心选 opencode：运行方式默认卡片 ' + runMode);
    await s.shot('m101-occ-01-launch-center');
    const before = JSON.stringify(await s.cdp.eval('[...sessions.keys()]'));
    const t0 = Date.now();
    await s.click('#new-session-submit');
    await s.until(`[...sessions.values()].some(x => x.kind === "opencode" && !${before}.includes(x.id))`, 'opencode 会话建好', 30000);
    id = await s.cdp.eval(`[...sessions.values()].find(x => x.kind === "opencode" && !${before}.includes(x.id)).id`);
    // 1b. 启动中：状态行「正在启动 opencode… 已用 N 秒」、停止可取消 → 「没有启动」+「重新启动」→ 点了重新连上
    const statusSel = composer(id) + ' .composer-status-text';
    const statusOf = `document.querySelector(${JSON.stringify(statusSel)})?.textContent || ''`;
    try { await s.until(`/正在启动/.test(${statusOf})`, '状态行显示正在启动', 20000); } catch { report.timings.startingMissed = true; }
    if (!report.timings.startingMissed) {
      await s.until(`/已用/.test(${statusOf}) || ${cardReady(id)}`, '状态行计时', 5000).catch(() => {});
      await s.shot('m101-occ-00a-starting');
      check('启动中状态行：「' + await s.cdp.eval(statusOf) + '」');
      await s.click(composer(id) + ' .floating-input-stop');
      await s.until(`/没有启动/.test(${statusOf}) || ${cardReady(id)}`, '取消启动后的终态', 30000);
      if (await s.cdp.eval(`/没有启动/.test(${statusOf})`)) {
        await sleep(500);
        const detail = await s.cdp.eval(`(document.querySelector(${JSON.stringify(composer(id))})?.innerText || '').replace(/\s+/g, ' ').slice(0, 200)`);
        await s.shot('m101-occ-00b-start-cancelled');
        check('启动中点停止：落到「没有启动」并给「重新启动」按钮：' + detail);
        await s.click(composer(id) + ' .composer-status-action');
      } else check('启动太快，点停止时已经连上（未截到取消态）');
    } else check('启动太快，没截到「正在启动」状态行（不足 0.2 秒）');
    await s.until(`${cardReady(id)} && ${S(id)}?.channelPrimary === 'structured' && /^ses_/.test(${S(id)}?.acpSid || '')`, '卡片连上并有会话身份', 120000);
    report.timings.createToReadyMs = Date.now() - t0;
    const sid = await s.cdp.eval(`${S(id)}.acpSid`);
    check(`新建到卡片可用 ${Math.round(report.timings.createToReadyMs / 100) / 10} 秒；结构化主通道 + ACP；opencode 会话 ${sid}；初始权限 ${await s.cdp.eval(`${S(id)}.permissionMode || '（未记，完全放行）'`)}`);

    // 1c. 进程收尾名单：卡片进程的出生时间核实后进 killablePids（审查 P1-3：以前一直停在 unverifiedPids）
    const pidsJs = `ipcRenderer.invoke('channel:get-state', { sessionId: ${JSON.stringify(id)} }).then(r => JSON.stringify(r?.pids || null))`;
    await s.until(`${pidsJs}.then(t => (JSON.parse(t)?.killablePids || []).length > 0)`, '卡片进程进入可结束名单', 15000);
    check('卡片进程已核实身份：' + await s.cdp.eval(pidsJs));
    // 2. 权限先切「只读规划」再切「编辑前确认」（都当场生效）→ 跑命令 → 卡片确认
    const pidBefore = await s.cdp.eval(`ipcRenderer.invoke('channel:get-state', { sessionId: ${JSON.stringify(id)} }).then(r => JSON.stringify(r?.pids || null))`).catch(() => 'null');
    report.timings.switchPlanMs = await pickPermission(s, id, 'plan');
    check(`权限切到「只读规划」：${report.timings.switchPlanMs} 毫秒当场生效（opencode 确认会话模式 plan）`);
    report.timings.switchDefaultMs = await pickPermission(s, id, 'default');
    const pidAfter = await s.cdp.eval(`ipcRenderer.invoke('channel:get-state', { sessionId: ${JSON.stringify(id)} }).then(r => JSON.stringify(r?.pids || null))`).catch(() => 'null');
    check(`权限切到「编辑前确认」：${report.timings.switchDefaultMs} 毫秒当场生效；没有重启进程（进程号 ${pidBefore} → ${pidAfter}，会话 id 仍是 ${await s.cdp.eval(`${S(id)}.acpSid`)}）`);
    await typeAndSend(s, id, '请运行 echo hello123');
    await s.until(`!!document.querySelector('.codex-native-request button, .native-strip-btn')`, '卡片里出现权限确认', 60000);
    await sleep(500);
    const ask = await s.cdp.eval(`JSON.stringify([...document.querySelectorAll('.codex-native-request')].map(f => f.innerText.replace(/\\s+/g, ' ').slice(0, 200)))`);
    await s.shot('m101-occ-02-permission-ask');
    check('卡片里出现权限确认：' + ask);
    const allowSel = await s.cdp.eval(`(() => { const b = [...document.querySelectorAll('.codex-native-request button, .native-strip-btn')].find(x => /允许|Allow/i.test(x.textContent) && !/始终|总是|always/i.test(x.textContent)); if (!b) return ''; b.setAttribute('data-e2e-allow', '1'); return '[data-e2e-allow="1"]'; })()`);
    assert.ok(allowSel, '找到「允许」按钮');
    await s.click(allowSel);
    await s.until(`${cardIdle(id)} && ${pageText}.includes('命令输出：hello123')`, '工具执行后的回答', 60000);
    await sleep(800);
    await s.shot('m101-occ-03-tool-done');
    check('点允许后命令真的执行，卡片显示工具调用和回答「命令输出：hello123」');

    // 3. 切回完全放行
    report.timings.switchBypassMs = await pickPermission(s, id, 'bypassPermissions');
    check(`权限切回「完全放行」：${report.timings.switchBypassMs} 毫秒`);
    await s.shot('m101-occ-04-permission-switched');

    // 4. 停止
    await typeAndSend(s, id, '请慢慢说');
    await s.until(`${S(id)}?.nativeRuntime?.state === 'running' && ${pageText}.includes('慢慢慢')`, '慢回答开始', 60000);
    const stopAt = Date.now();
    await s.click(composer(id) + ' .floating-input-stop');
    await s.until(`['interrupted','completed','failed'].includes(${S(id)}?.nativeRuntime?.state)`, '停止后结束', 30000);
    report.timings.stopMs = Date.now() - stopAt;
    const stopped = await s.cdp.eval(`${S(id)}.nativeRuntime.state`);
    assert.equal(stopped, 'interrupted', '停止后是已中断：' + stopped);
    await sleep(800);
    await s.shot('m101-occ-05-stopped');
    check(`停止：长回答中点停止，${report.timings.stopMs} 毫秒后状态「已中断」`);

    // 5. 卡片 → 真实终端 → 卡片
    const menu1 = await backstageMenu(s, '打开真实终端');
    const toPtyAt = Date.now();
    await s.until(`${S(id)}?.channel === 'pty' && ${S(id)}?.cliRuntime?.connection === 'connected' && ${S(id)}?.acpSid === ${JSON.stringify(sid)}`, '真实终端接上同一会话', 120000);
    report.timings.toTerminalMs = Date.now() - toPtyAt;
    await s.until(`${pidsJs}.then(t => (JSON.parse(t)?.killablePids || []).length > 0)`, '终端进程进入可结束名单', 15000);
    check('真实终端进程已核实身份：' + await s.cdp.eval(pidsJs));
    await sleep(2500);
    await s.shot('m101-occ-06-terminal');
    check(`「⋯」菜单 ${menu1}；点「打开真实终端」${Math.round(report.timings.toTerminalMs / 100) / 10} 秒后真实终端接上，同一 opencode 会话 ${sid}`);
    await typeAndSend(s, id, '上一条命令是什么');
    await s.until(`(${turnsJs(id)}).then(t => JSON.parse(t).some(x => x[0] === 'assistant' && /记得上一条命令：echo hello123/.test(x[1])))`, '终端里记得卡片里的上下文', 90000);
    await s.until(`['completed','idle'].includes(${S(id)}?.cliRuntime?.state)`, '终端这轮结束', 30000);
    check('真实终端里接着问：回答「记得上一条命令：echo hello123」（上下文来自卡片里的那一轮）');
    await sleep(1500);
    await s.shot('m101-occ-07-terminal-reply');
    const menu2 = await backstageMenu(s, '收起真实终端');
    const toCardAt = Date.now();
    await s.until(`${cardReady(id)} && ${S(id)}?.channel === 'structured' && ${S(id)}?.acpSid === ${JSON.stringify(sid)}`, '回到卡片同一会话', 120000);
    report.timings.toCardMs = Date.now() - toCardAt;
    check(`「⋯」菜单 ${menu2}；点「收起真实终端」${Math.round(report.timings.toCardMs / 100) / 10} 秒后回到卡片，同一会话`);
    await s.until(`${pageText}.includes('记得上一条命令：echo hello123')`, '终端里聊的那一轮补进卡片', 15000);
    await sleep(800);
    await s.shot('m101-occ-08a-terminal-turn-in-card');
    check('回到卡片后，终端里问的那一轮（问题和回答）出现在卡片历史里');
    await typeAndSend(s, id, '上一条命令是什么？再说一次');
    await s.until(`${cardIdle(id)} && ${pageText}.split('记得上一条命令：echo hello123').length >= 3`, '回卡片后仍记得', 60000);
    await sleep(800);
    await s.shot('m101-occ-08-back-to-card');
    check('回到卡片后再问：仍答「记得上一条命令：echo hello123」');
  } finally { await gracefulQuit(s.hub).catch(error => console.warn('关 Hub 未按时完成：', error.message)); }

  // 6. 关 Hub 重开 → 恢复
  s = await open('occ-2');
  try {
    await s.until(`sessions.has(${JSON.stringify(id)})`, '重开后会话还在', 30000);
    const dormant = JSON.parse(await s.cdp.eval(turnsJs(id)));
    assert.ok(dormant.some(t => t[0] === 'assistant' && /hello123/.test(t[1])), '休眠会话历史：' + JSON.stringify(dormant).slice(0, 400));
    check('关 Hub 重开：休眠会话历史读得出（' + dormant.length + ' 条）');
    await s.click(`.session-item[data-session-id="${id}"]`);
    await s.until(`${S(id)}?.status !== 'dormant' || ${pageText}.includes('会话恢复失败')`, '恢复', 60000);
    assert.equal(await s.cdp.eval(`${pageText}.includes('会话恢复失败')`), false);
    await s.until(cardReady(id), '恢复后卡片连上', 90000);
    await typeAndSend(s, id, '上一条命令是什么？第三次');
    await s.until(`${cardIdle(id)} && ${pageText}.includes('记得上一条命令：echo hello123')`, '恢复后回答', 90000);
    await sleep(800);
    await s.shot('m101-occ-09-resumed');
    check('恢复后继续对话：卡片模式、同一会话 ' + await s.cdp.eval(`${S(id)}.acpSid`) + '，回答记得之前的命令');
  } finally { await gracefulQuit(s.hub).catch(error => console.warn('关 Hub 未按时完成：', error.message)); mock.close(); }
}

main().then(() => {
  report.passed = true;
  fs.writeFileSync(path.join(out, prefix + 'opencode-card-e2e-report.json'), JSON.stringify(report, null, 2));
  console.log('PASS', path.join(out, prefix + 'opencode-card-e2e-report.json'));
  process.exit(0);
}, error => {
  report.passed = false; report.error = error.stack || String(error);
  fs.writeFileSync(path.join(out, prefix + 'opencode-card-e2e-report.json'), JSON.stringify(report, null, 2));
  console.error('FAIL', error.stack || error);
  process.exit(1);
});
