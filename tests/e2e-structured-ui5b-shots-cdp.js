'use strict';
// 结构化会话界面 ③④ 的隔离实例截图（1440×900）：卡片实况条与静默行、三家权限（Claude 卡内批准 / CodeAgent 一行小字 /
// DSH 面板）、Claude MCP 填表、斜杠补全与三类分流、状态行只留一项。主进程三家适配器的真实事件不在这里跑：
// 用一个真 PowerShell 会话在渲染端标成结构化会话，卡片回合与 nativeRuntime 由夹具注入——验的是画法与门控，不是引擎本身。
//   node tests/e2e-structured-ui5b-shots-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/structured-ui5b-shots');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-structured-ui5b-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const p of [dataDir, work]) fs.mkdirSync(p, { recursive: true });
  const result = { passed: false, checks: [], screenshots: [], fixture: '隔离 Hub（隐藏窗口）+ 真 PowerShell 会话在渲染端标成结构化会话；回合与 nativeRuntime 由夹具注入；不登录、不调模型' };
  const record = () => fs.writeFileSync(path.join(out, '20261201-ui5b-截图结果.json'), JSON.stringify(result, null, 2));
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'structured-ui5b', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await c.eval(expr)) return; } catch { /* 页面还没好 */ } await _waitMs(150); } throw Error('timeout: ' + label); };
    const shot = async name => { await _waitMs(500); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261201-ui5b-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); result.screenshots.push(file); record(); };
    const check = text => { result.checks.push(text); record(); };
    await until(`document.readyState==='complete' && typeof channelUi==='object' && typeof window._mountSessionTurnCard==='function'`, 'renderer ready');

    // 补全清单：主进程那份按真会话（PowerShell）算不出来，这里在渲染端按夹具会话算同一份（core/composer-slash-catalog）。
    await c.eval(`(()=>{const original=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=async(ch,a)=>{
      if(ch==='composer:slash-catalog'){const s=sessions.get(a.sessionId);return require('../core/composer-slash-catalog').catalogFor(s,{homeDir:${JSON.stringify(path.join(root, 'home'))}});}
      if(ch==='claude-native:respond'||ch==='codex:native-action'){window.__responds=(window.__responds||[]).concat([[ch,a]]);return {ok:true};}
      // 主进程那边的夹具会话是 PowerShell（没有 channelPrimary），草稿判断按真结构化会话走 core/agent-runtime-mode.draftPersistable。
      if(ch==='native-draft:read'||ch==='native-draft:save'){const ok=require('../core/agent-runtime-mode').draftPersistable(sessions.get(a.sessionId));
        if(!ok)return original(ch,a);window.__drafts=window.__drafts||{};if(ch==='native-draft:read')return {ok:true,record:window.__drafts[a.sessionId]||{revision:0,text:null}};
        const cur=window.__drafts[a.sessionId]||{revision:0};window.__drafts[a.sessionId]={revision:cur.revision+1,text:a.text};return {ok:true,record:window.__drafts[a.sessionId]};}
      return original(ch,a);};})()`);

    const T = Date.now();
    const tool = (id, name, input, status, at) => ({ id, name, input, status, startedAt: at, completedAt: status === 'completed' ? at + 400 : undefined, result: status === 'completed' ? 'ok' : undefined });
    const runningTools = [
      tool('t1', 'Read', { file_path: 'D:/w/core/session-manager.js' }, 'completed', T - 60000),
      tool('t2', 'Grep', { pattern: 'channelPrimary', path: 'D:/w/renderer' }, 'completed', T - 50000),
      tool('t3', 'Edit', { file_path: 'D:/w/renderer/channel-status.js', old_string: "const head = attached ? 'A' : 'B';", new_string: "const head = 'B';" }, 'completed', T - 40000),
      tool('t4', 'Bash', { command: 'node --test tests/unit-channel-status.test.js' }, 'running', T - 20000),
    ];
    const turns = (extra = {}) => [
      { id: 'u-1', role: 'user', text: '把状态行收短，只留一项要紧的', ts: T - 70000, clientSubmissionId: 'sub-1', userMessageId: 'u-1' },
      { id: 'a-1', role: 'assistant', text: '先看状态行是怎么拼出来的，再改文案并跑单测。', ts: T - 65000, userMessageId: 'u-1', liveStream: 'tool_use', toolCalls: runningTools, ...extra },
    ];
    const runtime = (requests = [], extra = {}) => ({ state: requests.length ? 'waiting' : 'running', connection: 'connected', epoch: 3, revision: Date.now(), turnId: 'u-1', startedAt: T - 70000, requests, ...extra });

    // 夹具会话：建一个真 PowerShell 会话，在选中前标成结构化（输入框按这时的 kind 挂「/」补全）。
    const sid = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'结构化会话 · 界面验收'}});return r?.id||r?.session?.id||r?.sessionId||''})()`);
    assert.ok(sid, 'session created');
    await until(`sessions.has(${JSON.stringify(sid)})`, 'session in map');
    const S = JSON.stringify(sid);
    const fixture = async (patch, turnList) => {
      await c.eval(`(()=>{const s=sessions.get(${S});Object.assign(s,${JSON.stringify(patch)});
        const ov=document.getElementById('msg-overlay');ov.querySelectorAll('.turn-card').forEach(n=>n.remove());if(window._sessionTurns)window._sessionTurns.clear();
        ov.querySelector(':scope > .msg-overlay-placeholder')?.remove();
        for(const t of ${JSON.stringify(turnList)})window._mountSessionTurnCard(${S},t,{kind:s.kind});
        updateFloatingBarState();_updateStreamingIndicator(${S});ov.scrollTop=1e9;
        // 主进程对用户这条消息的最终结算（回执只认它）：夹具里直接派发同名事件。
        ipcRenderer.emit('channel-submission-settled',{},{sessionId:${S},clientSubmissionId:'sub-1',outcome:'delivered',result:{ok:true}});})()`);
      await _waitMs(300);
    };
    await c.eval(`Object.assign(sessions.get(${S}),{kind:'claude',channelPrimary:'structured',runtimeBackend:'claude-stream-json',nativeRuntime:${JSON.stringify(runtime())}})`);
    await c.eval(`selectSession(${S})`);
    await until(`activeSessionId===${S}`, 'session active');
    await c.eval(`applyViewMode('card')`);

    // ---------- 1. 实况条（Claude）+ 静默行 ----------
    await c.eval(`globalThis.__HUB_SILENCE_MS={quiet:400}`);
    await fixture({ kind: 'claude', runtimeBackend: 'claude-stream-json', nativeRuntime: runtime() }, turns());
    await c.eval(`_updateStreamingIndicator(${S})`); await _waitMs(600); await c.eval(`_updateStreamingIndicator(${S})`);
    const live = await c.eval(`(()=>{const card=document.querySelector('#msg-overlay .turn-card[data-turn-id="a-1"]');return{
      strip:card?.querySelector('.turn-live-line')?.textContent.replace(/\\s+/g,' ').trim()||'',files:[...(card?.querySelectorAll('.turn-file-chip')||[])].map(n=>n.textContent.trim()),
      silence:document.querySelector('#msg-overlay .live-silence-line')?.textContent||'',status:document.querySelector('.floating-input-bar .composer-status-text')?.textContent||''}})()`);
    result.live = live; record();
    assert.match(live.strip, /工作中/);
    assert.match(live.strip, /node --test/);
    assert.ok(live.files.some(f => /channel-status\.js/.test(f)), '改过的文件标签');
    assert.match(live.silence, /Claude 正在跑 node --test/);
    await shot('实况条-静默行-Claude');
    check(`实况条：「${live.strip}」；改动文件标签 ${live.files.join('、')}；静默行「${live.silence}」；状态行「${live.status}」`);
    const tidy = await c.eval(`(()=>{const r=document.querySelector('#msg-overlay .turn-card.user .turn-prompt-receipt');const e=document.querySelector('.floating-input-bar .native-draft-error');
      return{receipt:r?r.textContent:'',receiptTitle:r?r.title:'',draftError:e&&!e.hidden?e.textContent:'',welcome:!!document.querySelector('#msg-overlay .session-welcome')}})()`);
    result.tidy = tidy; record();
    assert.equal(tidy.receipt, '✓', '主进程结算送达：用户气泡小标是 ✓');
    assert.equal(tidy.draftError, '', '结构化会话草稿照常持久化，不出红字');
    assert.equal(tidy.welcome, false, '对话已开始：欢迎页不在');
    check(`回执小标「${tidy.receipt}」（悬停「${tidy.receiptTitle}」）；草稿红字无；欢迎页无`);
    await c.eval(`delete globalThis.__HUB_SILENCE_MS`);

    // ---------- 2. Claude 卡内批准 ----------
    const approval = [{ id: 'req-1', epoch: 3, submissionId: 'sub-1', activityId: 'u-1', method: 'claude/requestApproval',
      params: { toolName: 'Bash', toolUseId: 't4', command: 'node --test tests/unit-channel-status.test.js', suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' }] },
      raw: { tool_name: 'Bash', input: { command: 'node --test tests/unit-channel-status.test.js', description: '跑状态行单测' }, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' }] } }];
    await fixture({ nativeRuntime: runtime(approval) }, turns());
    const perm = await c.eval(`(()=>{const box=document.querySelector('#msg-overlay .turn-perm[data-request-id="req-1"]');const panel=[...document.querySelectorAll('.floating-input-bar form.codex-native-request')].filter(f=>f.getClientRects().length).map(f=>f.dataset.requestId);
      return{line:box?.querySelector('.turn-perm-line')?.textContent||'',buttons:[...(box?.querySelectorAll('button')||[])].map(b=>b.textContent),panel}})()`);
    result.claudePermission = perm; record();
    assert.match(perm.line, /Claude 想运行/);
    assert.deepEqual(perm.buttons, ['允许', '本会话都允许', '拒绝']);
    assert.ok(!perm.panel.includes('req-1'), '卡片里有就不在输入框旁重复');
    await shot('权限卡-Claude-卡内批准');
    await c.eval(`document.querySelector('#msg-overlay .turn-perm[data-request-id="req-1"] [data-action="perm-allow"]').click()`);
    await until(`(window.__responds||[]).some(r=>r[0]==='claude-native:respond'&&r[1].requestId==='req-1')`, 'claude respond');
    check(`Claude 卡内批准：「${perm.line}」按钮 ${perm.buttons.join(' / ')}；输入框旁不重复；点「允许」走 claude-native:respond`);

    // ---------- 3. Claude MCP 填表 ----------
    const elicitation = [{ id: 'el-1', epoch: 3, submissionId: 'sub-1', method: 'claude/elicitation', params: { serverName: 'issue-tracker', mode: 'form',
      message: '创建工单需要以下信息', requestedSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string', title: '标题' },
        priority: { type: 'string', title: '优先级', enum: ['P0', 'P1', 'P2'] }, notify: { type: 'boolean', title: '通知负责人' } } } } }];
    await fixture({ nativeRuntime: runtime(elicitation) }, turns());
    const form = await c.eval(`(()=>{const f=document.querySelector('.floating-input-bar form[data-elicitation="form"]');return f?{title:f.querySelector('strong')?.textContent||'',fields:[...f.querySelectorAll('textarea,select,input')].map(n=>n.name),buttons:[...f.querySelectorAll('button')].map(b=>b.textContent)}:null})()`);
    result.elicitation = form; record();
    assert.ok(form, '填表面板出现');
    assert.match(form.title, /「issue-tracker」需要你填写信息/);
    assert.deepEqual(form.fields, ['title', 'priority', 'notify']);
    await shot('填表-Claude-MCP');
    check(`Claude MCP 填表：「${form.title}」字段 ${form.fields.join(' / ')}，按钮 ${form.buttons.join(' / ')}`);

    // ---------- 4. CodeAgent：一行小字授权 + 来自真实终端 ----------
    const acpPermission = (id, title) => [{ id, epoch: 3, method: 'session/request_permission', params: { toolCall: { title, kind: 'execute' },
      options: [{ optionId: 'once', kind: 'allow_once', name: '允许一次' }, { optionId: 'always', kind: 'allow_always', name: '总是允许' }, { optionId: 'reject', kind: 'reject_once', name: '拒绝' }] } }];
    await fixture({ kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: runtime(acpPermission('ca-1', 'bash · npm test')) },
      turns({ origin: 'terminal', toolCalls: runningTools.slice(0, 3) }));
    const ca = await c.eval(`(()=>{const q=document.querySelector('.floating-input-bar .native-quiet-request');const card=document.querySelector('#msg-overlay .turn-card[data-turn-id="a-1"]');
      return{quiet:q?q.textContent.replace(/\\s+/g,' ').trim():'',origin:card?.querySelector('.turn-live-origin')?.textContent||'',perm:!!card?.querySelector('.turn-perm')}})()`);
    result.codeagent = ca; record();
    assert.ok(ca.quiet, 'CodeAgent 授权一行小字');
    assert.equal(ca.origin, '来自真实终端');
    await shot('权限卡-CodeAgent-一行小字-来自真实终端');
    check(`CodeAgent：授权一行小字「${ca.quiet}」；真实终端发起的回合标「${ca.origin}」`);

    // ---------- 5. DSH：ACP 授权面板 ----------
    await fixture({ kind: 'deepseek-acp', runtimeBackend: 'acp', codeagentRunMode: null, nativeRuntime: runtime(acpPermission('dsh-1', 'Bash · npm test')) }, turns());
    const dsh = await c.eval(`(()=>{const f=[...document.querySelectorAll('.floating-input-bar form.codex-native-request')].find(f=>f.dataset.requestId==='dsh-1');return f?{text:f.textContent.replace(/\\s+/g,' ').trim().slice(0,120),buttons:[...f.querySelectorAll('button')].map(b=>b.textContent)}:null})()`);
    result.dsh = dsh; record();
    assert.ok(dsh, 'DSH 授权面板');
    await shot('权限卡-DSH');
    check(`DSH 授权：「${dsh.text}」按钮 ${dsh.buttons.join(' / ')}`);

    // ---------- 6. 斜杠补全 + 三类分流（结构化 Claude） ----------
    await fixture({ kind: 'claude', runtimeBackend: 'claude-stream-json', codeagentRunMode: null,
      nativeRuntime: { ...runtime(), state: 'idle', capabilities: { commands: ['compact', 'context', 'usage', 'mcp', 'agents', 'model', 'clear', 'init'] } } },
      [turns()[0], { ...turns()[1], liveStream: null, stopReason: 'completed', toolCalls: runningTools.slice(0, 3) }]);
    const input = `document.querySelector('.floating-input-bar[data-session-id="${sid}"] .floating-input-box')`;
    await c.eval(`(()=>{const box=${input};box.focus();document.execCommand('insertText',false,'/');})()`);
    await until(`!!document.querySelector('.hub-slash-pop:not([hidden]) .hub-slash-row')`, 'slash picker');
    const pick = await c.eval(`(()=>{const rows=[...document.querySelectorAll('.hub-slash-pop .hub-slash-row')];return{count:rows.length,terminal:rows.filter(r=>r.querySelector('.hub-slash-tag.term')).map(r=>r.querySelector('.hub-slash-name').textContent.trim()).slice(0,8)}})()`);
    result.slashPicker = pick; record();
    assert.ok(pick.count > 5);
    await shot('斜杠补全-Claude');
    check(`斜杠补全：${pick.count} 项，标「终端」的有 ${pick.terminal.join(' ')}`);
    await c.eval(`(()=>{const box=${input};document.querySelector('.hub-slash-pop')?.setAttribute('hidden','');box.textContent='';})()`);
    // 卡片里办：/help 列本会话命令
    const send = async text => { await c.eval(`(()=>{const box=${input};box.focus();box.textContent=${JSON.stringify(text)};box.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})()`); await _waitMs(500); };
    await send('/help');
    const help = await c.eval(`(()=>{const p=document.querySelector('.floating-input-bar .codex-command-feedback:not([hidden])');return p?p.textContent.slice(0,160):''})()`);
    assert.match(help, /在卡片里直接用/);
    await shot('斜杠-卡片里办-help');
    // 需要终端：/status 插「需要终端」卡，原文留在输入框
    await send('/status');
    const term = await c.eval(`({cards:[...document.querySelectorAll('#msg-overlay .channel-decision')].map(d=>d.dataset.kind),input:${input}.textContent})`);
    result.slashRoutes = { help: help.slice(0, 80), terminal: term }; record();
    assert.ok(term.cards.includes('needs-terminal'));
    assert.equal(term.input, '/status');
    await shot('斜杠-需要终端');
    check(`斜杠三类：/help 在卡片里列命令；/status 插「需要终端」卡、原文留在输入框；引擎声明过的命令照发`);

    // ---------- 7. 返工复核：没发出、写权没能保存（状态行与侧栏同源） ----------
    await fixture({ kind: 'claude', runtimeBackend: 'claude-stream-json', nativeRuntime: { ...runtime(), state: 'idle' } },
      [{ ...turns()[0], clientSubmissionId: 'sub-9', text: '帮我把测试也补上' }]);
    await c.eval(`(()=>{channelUi.store.resolveNeedsTerminal(${S},'');channelUi.store.apply({sessionId:${S},channel:'structured',phase:'active'});channelUi.paintDecisions(${S});})()`);
    await c.eval(`(()=>{const box=${input};box.textContent='';ipcRenderer.emit('channel-submission-settled',{},{sessionId:${S},clientSubmissionId:'sub-9',outcome:'not-sent',result:{ok:false,error:'交接中途会话重启'}});})()`);
    await _waitMs(300);
    const notSent = await c.eval(`(()=>{const r=document.querySelector('#msg-overlay .turn-card.user .turn-prompt-receipt');const strip=document.querySelector('.floating-input-bar .composer-resend-strip:not([hidden])');
      return{receipt:r?r.textContent:'',strip:strip?strip.textContent.replace(/\\s+/g,' ').trim():'',input:${input}.textContent}})()`);
    result.notSent = notSent; record();
    assert.equal(notSent.receipt, '没发出');
    assert.equal(notSent.input, '帮我把测试也补上');
    assert.ok(notSent.strip, '输入框上方有重发条');
    await shot('返工-没发出-原文放回');
    check(`没发出：气泡小标「${notSent.receipt}」，原文放回输入框，输入框上方「${notSent.strip.slice(0, 40)}」`);
    await c.eval(`(()=>{document.querySelector('.floating-input-bar .composer-resend-strip button:last-child')?.click();${input}.textContent='';
      channelUi.store.apply({sessionId:${S},channel:'structured',phase:'fencePersistFailed',reason:'磁盘写满，写权文件没能保存'});scheduleSessionListRender();updateFloatingBarState();})()`);
    await _waitMs(500);
    const fence = await c.eval(`(()=>{const row=[...document.querySelectorAll('.session-item')].find(n=>n.dataset.sessionId===${S}||n.dataset.id===${S});
      return{status:document.querySelector('.floating-input-bar .composer-status-text')?.textContent||'',rowError:!!row?.classList.contains('runtime-error'),writable:channelTerminalWritable(${S})}})()`);
    result.fence = fence; record();
    assert.match(fence.status, /写权没能保存/);
    assert.equal(fence.writable, false);
    assert.equal(fence.rowError, true, '侧栏与状态行同源：写权没能保存时侧栏红点');
    await shot('返工-写权没能保存-状态行与侧栏');
    check(`写权没能保存：状态行「${fence.status}」，侧栏红点 ${fence.rowError}，终端不可写`);

    // 本期结构化界面的小字（回执小标、完成标、来自真实终端、排队气泡按钮）不小于 11px（HUB-H 现有最小字号档）
    const small = await c.eval(`[...document.querySelectorAll('.turn-prompt-receipt.is-compact, .turn-done-chip, .turn-live-origin, .channel-queued-action')]
      .filter(n=>n.getClientRects().length).map(n=>[n.className, parseFloat(getComputedStyle(n).fontSize)])`);
    result.smallFonts = small; record();
    assert.ok(small.length > 0, '至少量到一个小字元素');
    assert.ok(small.every(([, px]) => px >= 11), '小字不小于 11px：' + JSON.stringify(small));
    check(`小字号：${small.map(([cls, px]) => cls.split(' ')[0] + '=' + px + 'px').join('、')}`);
    result.passed = true; record();
    console.log(JSON.stringify({ passed: true, screenshots: result.screenshots.length }, null, 1));
  } catch (error) {
    result.error = String(error && error.stack || error); record();
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261201-ui5b-失败现场.png'), Buffer.from(s.data, 'base64')); } } catch { /* 截不到 */ }
    console.error(result.error);
    process.exitCode = 1;
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄未释放，留给系统临时目录清理 */ }
  }
})();
