'use strict';
// #927 复现与验收（2026-12-10）：真实隐藏 Hub + 假 CodeAgent（tests/fixtures/codeagent-permission-standin）弹出授权菜单，
// 同时推一条「子任务进行中」进度。修复前：提示条盖在「允许」按钮上，按钮中心点到的是提示条；修复后：提示条让开，按钮可点，选完提示条回来。
// 用法：node tests/e2e-20261210-subagent-strip-permission-cdp.js [产物目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const out = path.resolve(process.argv[2] || 'artifacts/20261210-subagent-strip-permission');
const repo = path.resolve(__dirname, '..');
const j = JSON.stringify;
const port = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-strip927-')), data = path.join(root, 'data'), work = path.join(root, 'work'), cfg = path.join(root, 'personal');
  for (const dir of [data, work, cfg]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  const result = { passed: false, checks: [], screenshots: [] };
  const save = () => fs.writeFileSync(path.join(out, '20261210-strip927.json'), JSON.stringify(result, null, 2));
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir: data, port: await port(), windowMode: 'hidden', label: 'strip 927', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures', 'codeagent-permission-standin', 'codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: cfg, AI_HUB_CODEAGENT_CONFIG_ENV: 'FAKE_CA_CONFIG_DIR', AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      AI_HUB_CODEAGENT_SERVE: '0', FAKE_MENU_DELAY_MS: '40000', FAKE_MENU_GAP_MS: '1500', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      FAKE_INPUT_LOG: path.join(root, 'input.jsonl'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expression, name, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expression)) return; await _waitMs(200); } throw Error('timeout: ' + name); };
    const capture = async () => { for (let i = 0; ; i += 1) { try { return await c.send('Page.captureScreenshot', { format: 'png' }); } catch (e) { if (i >= 4) throw e; await _waitMs(500); } } };
    const shot = async name => { await _waitMs(300); const d = await capture(); const f = path.join(out, name + '.png'); fs.writeFileSync(f, Buffer.from(d.data, 'base64')); result.screenshots.push(f); save(); };
    await wait(`typeof ipcRenderer !== 'undefined' && typeof selectSession === 'function'`, 'renderer ready');

    const created = await c.eval(`ipcRenderer.invoke('create-session', ${j({ kind: 'codeagent', opts: { cwd: work, mcpProfile: 'none', permissionMode: 'default' } })})`);
    assert.ok(created && created.id, 'session created: ' + j(created));
    const q = j(created.id);
    await c.eval(`selectSession(${q})`);
    await c.eval(`applyViewMode('card'), true`);
    await wait(`!!document.querySelector('.floating-input-box')`, 'composer');
    // 子任务进度：直接走渲染端收进度的同一条 IPC 事件
    const push = text => c.eval(`ipcRenderer.emit('subagent-progress:changed', {}, { sessionId: ${q}, progress: { text: ${j(text)}, running: 2 } }), true`);
    // 主进程的子任务进度服务会对没有子任务的会话推一条空进度，可能盖掉夹具注入的进度：判定前在同一次求值里先重推再读，避免「提示条隐藏」是空进度造成的假通过。
    const emitJs = (sid, text) => `ipcRenderer.emit('subagent-progress:changed', {}, { sessionId: ${sid}, progress: { text: ${j(text)}, running: 2 } });`;
    const stripShownAfterPush = (sid, text) => `(() => { ${emitJs(sid, text)} const el = document.getElementById('subagent-progress-line'); return !!el && !el.hidden; })()`;
    await push('2 个子任务进行中 · 最近一步：读取 GDlMeasure.cc');
    await wait(`(() => { const el = document.getElementById('subagent-progress-line'); return el && !el.hidden; })()`, 'strip visible', 15000);
    result.checks.push('子任务提示条已出现');
    await shot('20261210-strip927-1-strip-only');

    const row = `.card-view-active .pty-choice-inline[data-mode="menu"]:not([hidden])`;
    await wait(`!!document.querySelector(${j(row)}) && document.querySelectorAll(${j(row + ' .pty-choice-option')}).length === 3`, 'inline permission row', 90000);
    await push('2 个子任务进行中 · 最近一步：写入 report.md');
    await _waitMs(1200); // 提示条每 0.5 秒复查一次
    const probe = () => c.eval(`(() => { ${emitJs(q, '2 个子任务进行中 · 最近一步：写入 report.md')}
      const strip = document.getElementById('subagent-progress-line');
      const opts = [...document.querySelectorAll(${j(row + ' .pty-choice-option')})];
      const sr = strip && !strip.hidden ? strip.getBoundingClientRect() : null;
      const hits = opts.map(b => { const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { label: b.textContent, clickable: !!top && (top === b || b.contains(top)), hitStrip: !!top && !!strip && strip.contains(top) }; });
      const rr = document.querySelector(${j(row)}).getBoundingClientRect();
      const overlap = !!sr && !(sr.right < rr.left || sr.left > rr.right || sr.bottom < rr.top || sr.top > rr.bottom);
      return { stripVisible: !!sr, strip: sr && { top: sr.top, bottom: sr.bottom, left: sr.left, right: sr.right }, row: { top: rr.top, bottom: rr.bottom, left: rr.left, right: rr.right }, overlap, hits };
    })()`);
    result.during = await probe();
    save();
    await shot('20261210-strip927-2-permission-shown');
    assert.ok(result.during.hits.every(h => h.clickable), '权限选项都能点到：' + j(result.during.hits));
    assert.equal(result.during.overlap, false, '提示条不与权限选项条重叠：' + j(result.during));
    result.checks.push('授权菜单在屏上时：三个选项按钮中心都点得到，提示条不压在选项条上');

    // 点「允许」后菜单消失，提示条回来
    const box = await c.eval(`(() => { const r = document.querySelector(${j(row + ' .pty-choice-option[data-key="1"]')}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await wait(`!document.querySelector(${j(row)})`, 'menu gone', 15000);
    await wait(stripShownAfterPush(q, '2 个子任务进行中 · 最近一步：收尾'), 'strip back', 5000);
    result.checks.push('点「允许」后授权菜单收起，子任务提示条回来');
    await shot('20261210-strip927-3-after-choice');

    // ---- 场景二（审查 P1）：CodeAgent serve 会话的一行小字授权（native-quiet-request）----
    // 同 e2e-structured-ui5b-shots-cdp.js：真 PowerShell 会话在渲染端标成 CodeAgent serve，授权请求由夹具注入 nativeRuntime。
    const ps = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'CodeAgent 授权条遮挡验收'}});return r?.id||r?.session?.id||r?.sessionId||''})()`);
    assert.ok(ps, 'powershell session created');
    const P = j(ps);
    await wait(`sessions.has(${P})`, 'ps session in map');
    const permReq = [{ id: 'ca-1', epoch: 3, method: 'session/request_permission', params: { toolCall: { title: 'bash · npm test', kind: 'execute' },
      options: [{ optionId: 'once', kind: 'allow_once', name: '允许一次' }, { optionId: 'always', kind: 'allow_always', name: '总是允许' }, { optionId: 'reject', kind: 'reject_once', name: '拒绝' }] } }];
    const runtime = reqs => ({ state: reqs.length ? 'waiting' : 'running', connection: 'connected', epoch: 3, revision: Date.now(), turnId: 'u-1', startedAt: Date.now() - 60000, requests: reqs });
    await c.eval(`Object.assign(sessions.get(${P}),{kind:'codeagent',channelPrimary:'structured',runtimeBackend:'acp',codeagentRunMode:'serve',nativeRuntime:${j(runtime([]))}})`);
    await c.eval(`selectSession(${P})`);
    await wait(`activeSessionId===${P}`, 'ps active');
    await c.eval(`applyViewMode('card'), true`);
    const pushPs = text => c.eval(`ipcRenderer.emit('subagent-progress:changed', {}, { sessionId: ${P}, progress: { text: ${j(text)}, running: 3 } }), true`);
    await pushPs('3 个子任务进行中 · 最近一步：跑单测');
    await wait(stripShownAfterPush(P, '3 个子任务进行中 · 最近一步：跑单测'), 'strip visible (codeagent)', 15000);
    await c.eval(`(()=>{const s=sessions.get(${P});s.nativeRuntime=${j(runtime(permReq))};updateFloatingBarState();})()`);
    await wait(`[...document.querySelectorAll('.native-quiet-request')].some(f => f.getClientRects().length)`, 'codeagent quiet permission visible', 15000);
    await pushPs('3 个子任务进行中 · 最近一步：写报告');
    await _waitMs(1200);
    result.codeagent = await c.eval(`(() => { ${emitJs(P, '3 个子任务进行中 · 最近一步：写报告')}
      const strip = document.getElementById('subagent-progress-line');
      const form = [...document.querySelectorAll('.native-quiet-request')].find(f => f.getClientRects().length);
      const fr = form.getBoundingClientRect(), sr = strip && !strip.hidden ? strip.getBoundingClientRect() : null;
      const btns = [...form.querySelectorAll('button')].filter(b => b.getClientRects().length).map(b => { const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { label: b.textContent.trim(), clickable: !!top && (top === b || b.contains(top)) }; });
      return { stripVisible: !!sr, overlap: !!sr && !(sr.right < fr.left || sr.left > fr.right || sr.bottom < fr.top || sr.top > fr.bottom), form: { top: fr.top, bottom: fr.bottom }, strip: sr && { top: sr.top, bottom: sr.bottom }, btns };
    })()`);
    save();
    await shot('20261210-strip927-4-codeagent-permission');
    assert.equal(result.codeagent.stripVisible, false, 'CodeAgent 授权条在屏上时提示条让开：' + j(result.codeagent));
    assert.ok(result.codeagent.btns.length && result.codeagent.btns.every(b => b.clickable), 'CodeAgent 授权按钮都点得到：' + j(result.codeagent.btns));
    result.checks.push(`CodeAgent serve 一行小字授权在屏上时：提示条让开，按钮 ${result.codeagent.btns.map(b => b.label).join(' / ')} 都点得到`);
    await c.eval(`(()=>{const s=sessions.get(${P});s.nativeRuntime=${j(runtime([]))};updateFloatingBarState();})()`);
    await wait(`![...document.querySelectorAll('.native-quiet-request')].some(f => f.getClientRects().length)`, 'quiet permission gone', 10000);
    await wait(stripShownAfterPush(P, '3 个子任务进行中 · 最近一步：收尾'), 'strip back (codeagent)', 5000);
    result.checks.push('授权请求结束、授权条收起后提示条回来');
    await shot('20261210-strip927-5-codeagent-after');

    // ---- 场景三（审查补充）：Claude 结构化会话卡片里的批准框（.turn-perm[data-request-id]）----
    // 同 e2e-structured-ui5b-shots-cdp.js：把同一个夹具会话改标成 Claude 结构化会话，挂上回合卡片，nativeRuntime 注入待批请求。
    const T0 = Date.now();
    const turnsJs = j([
      { id: 'u-1', role: 'user', text: '跑一下单测', ts: T0 - 70000, clientSubmissionId: 'sub-1', userMessageId: 'u-1' },
      { id: 'a-1', role: 'assistant', text: '先跑单测。', ts: T0 - 65000, userMessageId: 'u-1', liveStream: 'tool_use',
        toolCalls: [{ id: 't4', name: 'Bash', input: { command: 'node --test tests/unit-x.test.js' }, status: 'running', startedAt: T0 - 20000 }] },
    ]);
    const approval = [{ id: 'req-1', epoch: 3, submissionId: 'sub-1', activityId: 'u-1', method: 'claude/requestApproval',
      params: { toolName: 'Bash', toolUseId: 't4', command: 'node --test tests/unit-x.test.js' },
      raw: { tool_name: 'Bash', input: { command: 'node --test tests/unit-x.test.js', description: '跑单测' } } }];
    const mountClaude = reqs => c.eval(`(()=>{const s=sessions.get(${P});Object.assign(s,{kind:'claude',channelPrimary:'structured',runtimeBackend:'claude-stream-json',codeagentRunMode:undefined,nativeRuntime:${j(runtime([]))}});
      s.nativeRuntime=Object.assign(${j(runtime([]))},{requests:${j(reqs)},state:${j(reqs.length ? 'waiting' : 'running')}});
      const ov=document.getElementById('msg-overlay');ov.querySelectorAll('.turn-card').forEach(n=>n.remove());if(window._sessionTurns)window._sessionTurns.clear();
      ov.querySelector(':scope > .msg-overlay-placeholder')?.remove();
      for(const t of ${turnsJs})window._mountSessionTurnCard(${P},t,{kind:s.kind});
      updateFloatingBarState();if(typeof _updateStreamingIndicator==='function')_updateStreamingIndicator(${P});ov.scrollTop=1e9;return true;})()`);
    await mountClaude(approval);
    await wait(`[...document.querySelectorAll('#msg-overlay .turn-perm[data-request-id="req-1"]')].some(n => n.getClientRects().length)`, 'claude turn-perm visible', 15000);
    await _waitMs(800);
    result.claude = await c.eval(`(() => { ${emitJs(P, '2 个子任务进行中 · 最近一步：等批准')}
      const strip = document.getElementById('subagent-progress-line');
      const box = document.querySelector('#msg-overlay .turn-perm[data-request-id="req-1"]');
      const btns = [...box.querySelectorAll('button')].filter(b => b.getClientRects().length).map(b => b.textContent.trim());
      return { stripVisible: !!strip && !strip.hidden, btns }; })()`);
    save();
    await shot('20261210-strip927-6-claude-turn-perm');
    assert.equal(result.claude.stripVisible, false, 'Claude 卡内批准框在屏上时提示条让开：' + j(result.claude));
    result.checks.push(`Claude 结构化会话卡内批准框（按钮 ${result.claude.btns.join(' / ')}）在屏上时：提示条让开`);
    await mountClaude([]);
    await wait(`!document.querySelector('#msg-overlay .turn-perm[data-request-id]')`, 'claude turn-perm gone', 10000);
    await wait(stripShownAfterPush(P, '2 个子任务进行中 · 最近一步：已批准'), 'strip back (claude)', 5000);
    result.checks.push('批准请求结束、批准框移除后提示条回来');
    result.passed = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    try {
      result.diag = await c.eval(`(() => { const el = document.getElementById('subagent-progress-line');
        const sel = '.pty-attention-controls:not([hidden]), .codex-native-controls:not([hidden]) .codex-native-request, .codex-native-controls:not([hidden]) .native-quiet-request';
        return { stripHidden: el ? el.hidden : null, stripText: el ? el.textContent : null, active: activeSessionId, view: currentView,
          matches: [...document.getElementById('terminal-panel').querySelectorAll(sel)].filter(n => n.getClientRects().length).map(n => n.className + ' | ' + n.textContent.slice(0, 80)) }; })()`);
    } catch { /* 诊断失败不影响 */ }
    try { if (c) { const d = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, '20261210-strip927-fail.png'); fs.writeFileSync(f, Buffer.from(d.data, 'base64')); result.screenshots.push(f); } } catch { /* 截不到就算了 */ }
  } finally {
    save();
    try { if (c) c.close(); } catch { /* ignore */ }
    if (hub) await gracefulQuit(hub);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error, during: result.during }, null, 1));
  process.exit(result.passed ? 0 : 1);
})();
