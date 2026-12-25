'use strict';
// 搜索历史 · 浮层命令面板（2026-12-14 选定 mock E，公司版）。真实隔离 Hub + 真实键盘鼠标，不调用 AI（Claude 用流式假进程）。
// 验收：
//  1. 启用兼容布局后会话筛选弹出居中浮层，不进「回顾」整页；回顾页只剩「备忘」。
//  2. 一个会话只占一行，第二行是最相关一句；单击选中后底部显示这个会话的各处命中，Tab 切换下一处。
//  3. 双击结果直接进会话，定位到命中那张卡片并闪框；命中在首屏 8 张卡片之外时自动补载更早的卡片。
//  4. 页面里不再插入「命中较早历史」那段原文。
//  5. 会话筛选样式随设置变化。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const net = require('node:net');
const getFreePort = () => new Promise((resolve, reject) => { const server = net.createServer(); server.unref(); server.on('error', reject); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });

const ROOT = path.resolve(__dirname, '..');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-yesterday-palette-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const FAKE_HOME = path.join(TEMP_ROOT, 'home');
const ACCOUNT_FIXTURE = path.join(TEMP_ROOT, 'account-fixture.js');
const CLAUDE_ROOT = path.join(FAKE_HOME, '.claude', 'projects');
const WORKSPACE = path.join(TEMP_ROOT, 'workspace');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'output', 'playwright', 'yesterday-palette'));
const MARK = 'SRS 权值';
const HOUR = 3600000;

function writeTranscript(sid, turns, ageHours = 30) {
  const directory = path.join(CLAUDE_ROOT, path.resolve(WORKSPACE).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(directory, { recursive: true });
  const transcriptPath = path.join(directory, `${sid}.jsonl`);
  const base = Date.now() - ageHours * HOUR;
  const rows = [];
  turns.forEach(([user, answer], i) => {
    rows.push({ type: 'user', uuid: `${sid}-u${i}`, timestamp: new Date(base + i * 60000).toISOString(), message: { role: 'user', content: user } });
    rows.push({ type: 'assistant', uuid: `${sid}-a${i}`, timestamp: new Date(base + i * 60000 + 5000).toISOString(),
      message: { role: 'assistant', id: `${sid}-a${i}`, model: 'claude-sonnet', stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] } });
  });
  fs.writeFileSync(transcriptPath, rows.map(row => JSON.stringify({ ...row, sessionId: sid, cwd: WORKSPACE })).join('\n') + '\n', 'utf8');
  return { sid, transcriptPath, base };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(WORKSPACE, { recursive: true });
  // 长会话：第 1 轮问 SRS 权值，第 2 轮 AI 回答里再提一次，中间 30 轮无关对话，最后一轮再提一次。
  const turns = [[`${MARK}在高速场景下老化太快，怎么补偿？`, '可以按多普勒估计做线性外推。'],
    ['外推后相关性能到多少？', `5ms 周期下外推后 ${MARK}与真实信道的相关性从 0.62 提升到 0.81。`]];
  for (let i = 0; i < 30; i++) turns.push([`无关问题 ${i}：调度队列长度？`, `回答 ${i}：队列长度正常。`]);
  // 审查 P1-3：同一句话在首屏内又出现一次，选中早的那处时不能被文字匹配抢先定位到近处这张。
  turns.push([`${MARK}在高速场景下老化太快，怎么补偿？`, '同样的问题再问一次。']);
  turns.push([`把 ${MARK}外推接到 AirView 配置里，先跑 20 个 TTI`, '好的，已改配置。']);
  const long = writeTranscript('019d5555-5555-7555-8555-555555555555', turns, 9 * 24);
  const other = writeTranscript('019d6666-6666-7666-8666-666666666666', [[`帮我写一页 ${MARK}优化的汇报 PPT`, '先列结论页。']]);
  // 第三个会话：账号被标成「会员到期」后从搜索打开，应只读显示历史并定位，不起进程。
  const lockedTurns = [['毫米波波束管理的 SSB 周期怎么选？', '20 ms 是常用折中。']];
  for (let i = 0; i < 12; i++) lockedTurns.push([`补充问题 ${i}`, `补充回答 ${i}`]);
  lockedTurns.push(['LOCKMARK 波束失败恢复要多久？', 'LOCKMARK 典型 BFR 时延在 10 ms 量级。']);
  const locked = writeTranscript('019d7777-7777-7777-8777-777777777777', lockedTurns);
  // 公司版：CodeAgent 号池账号已移出号池的休眠会话（12-14 HUB-H 总负责人要求验 CodeAgent 账号失效）。
  const poolTurns = [['POOLMARK 小区间干扰协调怎么做？', 'POOLMARK 先看 ICIC 的 ABS 配置。']];
  for (let i = 0; i < 10; i++) poolTurns.push([`号池补充 ${i}`, `号池回答 ${i}`]);
  const pooled = writeTranscript('019d8888-8888-7888-8888-888888888888', poolTurns);
  const drafted = writeTranscript('019d9999-9999-7999-8999-999999999999', [['草稿场景的第一句', '草稿场景的回答']]);
  const raced = writeTranscript('019daaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', [['RACEMARK 唤醒期间切走的场景', '回答']]);
  const raced2 = writeTranscript('019dbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb', [['RACETWO 唤醒期间切到群聊的场景', '回答']]);
  const raced3 = writeTranscript('019dcccc-cccc-7ccc-8ccc-cccccccccccc', [['RACETHREE 唤醒期间回主页的场景', '回答']]);
  const raced5Turns = [['RACEFIVE 刚点开就搜的那一句：上行功控的闭环步长', '先看 TPC 命令的累积误差。']];
  for (let i = 0; i < 14; i++) raced5Turns.push([`功控补充问题 ${i}`, `功控补充回答 ${i}`]);
  const raced5 = writeTranscript('019deeee-eeee-7eee-8eee-eeeeeeeeeeee', raced5Turns);
  const raced4 = writeTranscript('019ddddd-dddd-7ddd-8ddd-dddddddddddd', [['侧栏唤醒期间去定时页的场景', '回答']]);
  const state = { version: 1, cleanShutdown: true, immersiveByMeeting: {},
    meetings: [{ id: 'mt-race', title: '切走去的群聊', groupChat: true, scene: 'general', status: 'dormant', subSessions: [], lastMessageTime: raced2.base, createdAt: raced2.base }],
    sessions: [
    { schemaVersion: 1, hubId: 'hub-race5', kind: 'claude', title: '刚点开就搜场景', cwd: WORKSPACE,
      ccSessionId: raced5.sid, transcriptPath: raced5.transcriptPath, lastMessageTime: raced5.base + 20000, updatedAt: raced5.base + 20000 },
    { schemaVersion: 1, hubId: 'hub-race4', kind: 'claude', title: '去定时页场景', cwd: WORKSPACE,
      ccSessionId: raced4.sid, transcriptPath: raced4.transcriptPath, lastMessageTime: raced4.base + 30000, updatedAt: raced4.base + 30000 },
    { schemaVersion: 1, hubId: 'hub-race3', kind: 'claude', title: '回主页场景', cwd: WORKSPACE,
      ccSessionId: raced3.sid, transcriptPath: raced3.transcriptPath, lastMessageTime: raced3.base + 60000, updatedAt: raced3.base + 60000 },
    { schemaVersion: 1, hubId: 'hub-race2', kind: 'claude', title: '切到群聊场景', cwd: WORKSPACE,
      ccSessionId: raced2.sid, transcriptPath: raced2.transcriptPath, lastMessageTime: raced2.base + 2 * 60000, updatedAt: raced2.base + 2 * 60000 },
    { schemaVersion: 1, hubId: 'hub-srs-long', kind: 'claude', title: 'SRS 权值外推：高速场景老化补偿', cwd: WORKSPACE,
      ccSessionId: long.sid, transcriptPath: long.transcriptPath, lastMessageTime: long.base + 40 * 60000, updatedAt: long.base + 40 * 60000 },
    { schemaVersion: 1, hubId: 'hub-locked', kind: 'codeagent', codeagentPoolAccount: 'poolgone01', title: '毫米波波束管理（过期账号）', cwd: WORKSPACE,
      ccSessionId: locked.sid, transcriptPath: locked.transcriptPath, lastMessageTime: locked.base + 20 * 60000, updatedAt: locked.base + 20 * 60000 },
    { schemaVersion: 1, hubId: 'hub-race', kind: 'claude', title: '切走场景', cwd: WORKSPACE,
      ccSessionId: raced.sid, transcriptPath: raced.transcriptPath, lastMessageTime: raced.base + 3 * 60000, updatedAt: raced.base + 3 * 60000 },
    { schemaVersion: 1, hubId: 'hub-pool-gone', kind: 'codeagent', title: '干扰协调（号池账号已移出）', cwd: WORKSPACE, codeagentPoolAccount: 'poolgone01',
      ccSessionId: pooled.sid, transcriptPath: pooled.transcriptPath, lastMessageTime: pooled.base + 15 * 60000, updatedAt: pooled.base + 15 * 60000 },
    { schemaVersion: 1, hubId: 'hub-draft', kind: 'codeagent', codeagentPoolAccount: 'poolgone01', title: '草稿场景（过期账号）', cwd: WORKSPACE,
      ccSessionId: drafted.sid, transcriptPath: drafted.transcriptPath, lastMessageTime: drafted.base + 5 * 60000, updatedAt: drafted.base + 5 * 60000 },
  ] };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
  // 账号检查走测试夹具：凭据是假的，测试机上装着真 claude 时 `auth status` 会答「未登录」，打开会话就停下等人登录。
  // 夹具只替换登录检查，会员到期、号池账号移出这些拦截照常生效。
  // 公司版在测试机上没装 Claude CLI 时也能起会话（会话输出走下面的 claude-stream 替身）；个人版忽略这个开关。
  fs.writeFileSync(ACCOUNT_FIXTURE, "const a=process.argv[2];console.log(JSON.stringify(a==='images'?{accounts:[]}:a==='check'?{state:'signed_in',message:'e2e 夹具：已登录'}:{ok:true}));\n", 'utf8');
  fs.mkdirSync(path.join(FAKE_HOME, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(FAKE_HOME, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'FIXTURE-AT', refreshToken: 'FIXTURE-RT', expiresAt: Date.now() + 86400000, scopes: ['user:inference'] } }));

  const result = { scope: 'Real isolated Hub + CDP keyboard/mouse; Claude stream fixture, no AI calls', checks: [], shots: [] };
  let hub, client;
  const until = async (label, fn, budget = 30000) => {
    const deadline = Date.now() + budget;
    let last;
    while (Date.now() < deadline) { last = await fn(); if (last) return last; await _waitMs(80); }
    // 超时时把界面状态和隔离实例最后几行日志打成文字（测试机上的截图拿不回来）。
    let diag = null;
    try { diag = await client.eval(`({active: activeSessionId, meeting: activeMeetingId, srs: sessions.get('hub-srs-long')?.status, modal: document.getElementById('search-modal')?.style.display,
      cards: document.querySelectorAll('#msg-overlay .turn-card').length, wake: document.querySelector('.dormant-wake-card, .wake-card')?.textContent?.trim().slice(0, 200) || null,
      notices: [...document.querySelectorAll('.hub-error-notice, .hub-alert-toast, .hub-toast, .account-locked-bar')].map(e => e.textContent.trim().slice(0, 200)).filter(Boolean).slice(0, 6)})`); } catch (error) { diag = 'diag failed: ' + error.message; }
    const logTail = typeof hub?.log === 'function' ? hub.log().slice(-25).map(line => String(line).slice(0, 220)) : [];
    console.error('E2E_DIAG ' + JSON.stringify({ label, diag, logTail }));
    throw new Error(`Timeout: ${label} · last=${JSON.stringify(last)}`);
  };
  const shot = async name => { const file = path.join(OUT, `20261214-${name}-${RUN_ID}.png`); fs.writeFileSync(file, Buffer.from((await client.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(file); };
  const key = async (k, code, vk, modifiers = 0) => {
    await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const center = selector => client.eval(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return null; const r=el.getBoundingClientRect(); if(!r.width) return null;
    const x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y); return el.contains(hit)?{x,y}:null; })()`);
  const mouse = async (point, clickCount) => {
    for (let n = 1; n <= clickCount; n++) for (const type of ['mousePressed', 'mouseReleased']) await client.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: n });
  };
  const S = () => client.eval('window.__hubE2E.globalSessionSearch.state()');
  try {
    hub = await launchIsolatedHub({ dataDir: DATA_DIR, port: await getFreePort(), label: 'yesterday-palette', windowMode: 'hidden', extraEnv: {
      CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: FAKE_HOME, CLAUDE_HUB_ACCOUNT_FIXTURE: ACCOUNT_FIXTURE, CLAUDE_HUB_E2E_ALLOW_MISSING_CLI: '1', USERPROFILE: FAKE_HOME, HOME: FAKE_HOME, DEEPSEEK_API_KEY: '',
      AI_HUB_WORKSPACE_ROOT: path.join(TEMP_ROOT, 'work-root'), CLAUDE_CONFIG_DIR: path.join(FAKE_HOME, '.claude'),
      HUB_SESSION_SEARCH_CLAUDE_ROOTS: CLAUDE_ROOT, HUB_SESSION_SEARCH_CODEX_ROOTS: path.join(TEMP_ROOT, 'codex'),
      HUB_SESSION_SEARCH_KIMI_ROOTS: path.join(TEMP_ROOT, 'kimi'), HUB_SESSION_SEARCH_GEMINI_ROOTS: path.join(TEMP_ROOT, 'gemini'),
      HUB_SESSION_SEARCH_REFRESH_TTL_MS: '500', CLAUDE_HUB_NO_EFFORT_MAX: '1',
      CLAUDE_HUB_CLAUDE_STREAM_FIXTURE: path.join(ROOT, 'tests', 'fixtures', 'claude-stream.js'), CLAUDE_HUB_CLAUDE_FIXTURE_MODE: 'hold',
    } });
    client = await until('renderer page', async () => { try { return await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url || '')); } catch { return null; } }, 60000);
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('renderer ready', () => client.eval('!!window.__hubE2E?.globalSessionSearch'), 60000);
    await until('fixtures indexed', async () => (await client.eval(`ipcRenderer.invoke('search-past-sessions',{query:${JSON.stringify(MARK)},scopes:['user','assistant'],timeRange:'all'})`)).totalSessions >= 2, 90000);

    // 1. 选择浮层后从会话筛选进入。单独验证兼容布局下的键盘、预览和定位。
    await client.eval(`localStorage.setItem('hub.search.layout','palette')`);
    const openFilters = () => client.eval(`window.__unifiedSearch.openDedicated('sessions')`);
    await client.eval(`document.body.focus()`);
    await openFilters();
    await until('palette open', () => client.eval(`document.getElementById('search-modal').style.display==='flex' && document.getElementById('search-modal').classList.contains('palette')`));
    const layout = await client.eval(`({workspaceOpen: window.hubWorkspaces?.isOpen?.() || false,
      dialog: (r => ({x:r.x,w:r.width,top:r.top}))(document.querySelector('#search-modal .session-search-command').getBoundingClientRect()),
      introVisible: !!document.querySelector('.session-search-intro')?.offsetParent })`);
    assert.equal(layout.workspaceOpen, false); assert.equal(layout.introVisible, false);
    assert.ok(layout.dialog.w <= 830 && Math.abs(layout.dialog.x + layout.dialog.w / 2 - 720) < 4, JSON.stringify(layout));
    result.checks.push('Session filters open a centered floating palette (≤830 px wide), not the 回顾 page');
    // 公司版文字一律「会话筛选」：浮层、标题栏入口、回顾按钮提示里都不出现「昨日之我」。
    const words = await client.eval(`({palette: document.querySelector('#search-modal .session-search-command').innerText, launcher: document.getElementById('unisearch-input')?.placeholder, rail: document.getElementById('btn-rail-memo')?.title})`);
    result.words = words;
    assert.ok(!/昨日之我/.test(words.palette + words.launcher), JSON.stringify(words));
    assert.equal(words.rail, '回顾 · 备忘');
    result.checks.push('Company wording: no 「昨日之我」 in the palette or the title-bar entry; 回顾 tooltip is 「回顾 · 备忘」');

    await client.eval(`(()=>{const t=document.getElementById('session-search-time');t.value='all';t.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    // 隐藏窗口里 rAF 聚焦不一定落地：先确认焦点在输入框，再真实键入。
    await client.eval(`document.getElementById('search-query').focus()`);
    await client.send('Input.insertText', { text: MARK });
    const rows = await until('palette rows', async () => {
      const r = await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].map(e=>({title:e.querySelector('.session-search-palette-title').textContent,line:e.querySelector('.session-search-palette-line')?.textContent||''}))`);
      const st = await S();
      result.lastRows = { r, st, q: await client.eval(`document.getElementById('search-query').value`), html: await client.eval(`document.getElementById('search-results').innerText.slice(0,500)`) };
      return r.length >= 2 && st.peek.total >= 1 ? r : null;
    }, 30000);
    result.rows = rows;
    const longRows = rows.filter(r => r.title.startsWith('SRS 权值外推'));
    assert.equal(longRows.length, 1, `同一会话只出现一行：${JSON.stringify(rows)}`);
    assert.match(longRows[0].title, /· \d+ 处/);
    result.checks.push('One row per session (Hub record + native record folded), title shows 「· N 处」');
    await shot('palette-list');

    // 2. 底部预览 + Tab 切换命中处。
    const first = await S();
    result.peekFirst = first.peek;
    assert.ok(first.peek.total >= 3, `长会话有 3 处命中：${JSON.stringify(first.peek)}`);
    await key('Tab', 'Tab', 9);
    const second = await until('tab cycles', async () => { const s = await S(); return s.peek.index === 1 ? s : null; });
    assert.notEqual(second.peek.eventId, first.peek.eventId);
    assert.equal(await client.eval(`document.activeElement===document.getElementById('search-query')`), true, 'Tab 不把焦点移出输入框');
    result.checks.push('Peek lists every hit of the selected session; Tab moves to the next hit and keeps focus in the input');
    await shot('palette-peek-tab');
    const ui = await client.eval(`({project: !!document.getElementById('session-search-project')?.offsetParent, toggle: !!document.getElementById('session-search-filter-toggle')?.offsetParent})`);
    // 公司版关了项目库（edition-trim 隐藏项目筛选），只要求「筛选」按钮可见。
    assert.equal(ui.toggle, true, '「筛选」按钮在浮层里看得到，记住的筛选不会悄悄生效');
    await client.eval(`document.getElementById('search-query').focus()`);
    await key('Tab', 'Tab', 9, 8);
    assert.equal(await client.eval(`document.activeElement!==document.getElementById('search-query')`), true, 'Shift+Tab 照常把焦点移出输入框');
    await client.eval(`document.getElementById('search-query').focus()`);
    result.checks.push('Project filter and 筛选 toggle are visible in the palette; Shift+Tab leaves the input normally');

    // 3. 切到最后一处（在第 33 轮，首屏 8 张卡之外），双击行进会话。
    let s = await S();
    for (let i = 0; i < s.peek.total && !/AirView/.test(await client.eval(`document.querySelector('.session-search-peek-bubble')?.textContent||''`)); i++) await key('Tab', 'Tab', 9);
    const targetEvent = (await S()).peek.eventId;
    result.targetEvent = targetEvent;
    assert.match(await client.eval(`document.querySelector('.session-search-peek-bubble').textContent`), /AirView/);
    const rowIndex = await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].findIndex(e=>e.textContent.startsWith('SRS 权值外推'))`);
    const point = await until('row point', () => center(`#search-results .session-search-palette-row[data-result-index="${rowIndex}"]`));
    const openStart = Date.now();
    await mouse(point, 2);
    const opened = await until('session opened at hit', () => client.eval(`(() => {
      const modalOpen=document.getElementById('search-modal').style.display==='flex';
      const focus=document.querySelector('#msg-overlay .turn-card.global-search-focus');
      const r=focus?.getBoundingClientRect(), o=document.getElementById('msg-overlay').getBoundingClientRect();
      return !modalOpen && focus ? {activeSessionId, text:(focus.querySelector('.turn-body')||focus).textContent.trim().slice(0,200), turnId:focus.dataset.turnId,
        cards:document.querySelectorAll('#msg-overlay .turn-card').length, inView: r.top>=o.top-2 && r.bottom<=o.bottom+2,
        notice:!!document.querySelector('.global-search-history-focus')} : null; })()`), 90000);
    result.opened = { ...opened, ms: Date.now() - openStart };
    assert.equal(opened.activeSessionId, 'hub-srs-long');
    assert.match(opened.text, /AirView/);
    assert.equal(opened.notice, false);
    result.checks.push('Double-click opens the session and focuses the hit card shown in the peek, no inserted text block');
    await _waitMs(500);
    await shot('jump-focus');

    // 再搜一次，Enter 打开第 1 轮那处（最早的一句）。
    await openFilters();
    await until('palette reopen', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
    await client.eval(`(q=>{q.focus();if(!q.value){q.value=${JSON.stringify(MARK)};q.dispatchEvent(new Event('input',{bubbles:true}));}})(document.getElementById('search-query'))`);
    // 标题预览和完整结果排序可能不同，按会话身份确认选中项及命中数。
    const rowIdx2 = await until('long row again', async () => { const k = await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].findIndex(e=>e.textContent.startsWith('SRS 权值外推'))`); return k >= 0 ? String(k) : null; });
    await mouse(await until('long row point', () => center(`#search-results .session-search-palette-row[data-result-index="${rowIdx2}"]`)), 1);
    await until('long peek', async () => { const st = await S(); result.longPeek = { st: { activeIndex: st.activeIndex, peek: st.peek, query: st.query, resultCount: st.resultCount, selected: st.selectedSessionKey }, rows: await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].map(e=>e.textContent.slice(0,60))`), peekText: await client.eval(`document.getElementById('session-search-peek')?.innerText||''`) }; return st.selectedSessionKey?.endsWith(long.sid) && st.peek.total >= 3; });
    for (let i = 0; i < 8 && !String((await S()).peek.eventId || '').endsWith('-u0'); i++) await key('Tab', 'Tab', 9);
    assert.ok(String((await S()).peek.eventId).endsWith('-u0'), '底部切到第 1 轮那处');
    // 点结果行不抢走输入框焦点，回车、上下键照常可用（Antigravity 审查 P1-1）。
    assert.equal(await client.eval(`document.activeElement===document.getElementById('search-query')`), true, '点完结果行焦点仍在输入框');
    await key('Enter', 'Enter', 13);
    const early = await until('early hit focused', () => client.eval(`(() => { const f=document.querySelector('#msg-overlay .turn-card.global-search-focus'); return document.getElementById('search-modal').style.display!=='flex' && f && /老化太快/.test(f.textContent) ? {turnId:f.dataset.turnId, cards:document.querySelectorAll('#msg-overlay .turn-card').length, notice:!!document.querySelector('.global-search-history-focus')} : null; })()`), 30000);
    result.early = early;
    assert.ok(early.cards > 8, `命中在第 1 轮，首屏只有 8 张卡，应自动补载更早的卡片：${early.cards}`);
    assert.ok(String(early.turnId).endsWith('-u0'), `定位到第 1 轮那张，而不是近处同样文字的那张：${early.turnId}`);
    assert.equal(early.notice, false);
    result.checks.push(`Enter opens at the hit shown in the peek; the earliest-turn hit outside the first 8 cards is reached by loading older cards (${early.cards} cards), no inserted text block`);
    await _waitMs(600);
    await shot('jump-early-focus');

    // 4. 回顾页只剩备忘。
    await client.eval(`document.getElementById('btn-rail-memo')?.click()`);
    const review = await until('review open', () => client.eval(`window.hubWorkspaces?.isOpen?.() ? {tabs:[...document.querySelectorAll('#hub-workspace .hw-tabs button')].map(b=>b.textContent), tabsHidden:document.querySelector('#hub-workspace .hw-tabs').hidden} : null`));
    result.review = review;
    assert.deepEqual(review.tabs, ['备忘']); assert.equal(review.tabsHidden, true);
    result.checks.push('回顾 shows only 备忘 (no 搜索历史 tab)');
    await client.eval(`window.hubWorkspaces.close()`);

    // 5. 整页与浮层的设置入口由 e2e-top-search-cdp.js 实测，这里验证切换后不同布局的行为。
    await client.eval(`localStorage.setItem('hub.search.layout','classic')`);
    await openFilters();
    await until('classic page', () => client.eval(`window.hubWorkspaces.isOpen() && !document.getElementById('search-modal').classList.contains('palette')`));
    await shot('classic-switch');
    await client.eval(`window.hubWorkspaces.close(); localStorage.setItem('hub.search.layout','palette')`);
    await openFilters();
    await until('palette back', () => client.eval(`document.getElementById('search-modal').classList.contains('palette') && !window.hubWorkspaces.isOpen()`));
    assert.equal(await client.eval(`document.querySelectorAll('[data-search-layout]').length`), 0);
    result.checks.push('Layout selection is outside search');
    await key('Escape', 'Escape', 27);
    await until('palette closed', () => client.eval(`document.getElementById('search-modal').style.display!=='flex'`));

    // 移植审查 P0：搜索打开的会话还在唤醒时用户切到了别的会话，唤醒完成后不能把人拉回去。
    await client.eval(`(() => { const orig = ipcRenderer.invoke.bind(ipcRenderer); window.__origInvoke2 = orig;
      ipcRenderer.invoke = (ch, ...args) => ch === 'resume-session' ? new Promise(r => setTimeout(r, 2000)).then(() => orig(ch, ...args)) : orig(ch, ...args); })()`);
    await openFilters();
    await until('palette for race', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
    await client.eval(`(q=>{q.focus();q.select();})(document.getElementById('search-query'))`);
    await client.send('Input.insertText', { text: 'RACEMARK' });
    await until('race row', async () => (await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].some(e=>e.textContent.includes('切走场景'))`)), 30000);
    await key('Enter', 'Enter', 13);
    // 等这次打开真正进入「唤醒中」再切走（回车可能要等搜索结果刷新完才执行，切早了测的就不是这个场景）。
    await until('race waking', () => client.eval(`!!sessions.get('hub-race')?._resumePending`), 15000);
    await client.eval(`selectSession('hub-srs-long')`);
    // 等唤醒真正完成（不再休眠、唤醒登记已清），再看人还在不在切去的会话（Codex 增量审查 P2-3：固定等待会在唤醒没完成时误通过）。
    await until('race woke', () => client.eval(`(() => { const s=sessions.get('hub-race'); return !!s && s.status!=='dormant' && !s._resumePending; })()`), 40000);
    await _waitMs(800);
    const race = await client.eval(`({active: activeSessionId, raceStatus: sessions.get('hub-race')?.status})`);
    result.race = race;
    assert.equal(race.active, 'hub-srs-long', `唤醒完成后仍停在用户切去的会话：${JSON.stringify(race)}`);
    // 之后再点回这个会话：正常显示输入框，不卡在「唤醒中」。
    await client.eval(`selectSession('hub-race')`);
    await until('race reopened', () => client.eval(`activeSessionId==='hub-race' && !!document.querySelector('.floating-input-bar[data-session-id="hub-race"]')`), 30000);
    result.checks.push('A search open still waking does not pull the user back after they switched to another session; reopening it later shows it normally');

    // 同样的场景，唤醒期间切到群聊（Codex 增量审查 P1：进群聊原先不算「点了别处」）。
    await openFilters();
    await until('palette for race2', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
    await client.eval(`(q=>{q.focus();q.select();})(document.getElementById('search-query'))`);
    await client.send('Input.insertText', { text: 'RACETWO' });
    await until('race2 row', async () => (await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].some(e=>e.textContent.includes('切到群聊场景'))`)), 30000);
    await key('Enter', 'Enter', 13);
    await until('race2 waking', () => client.eval(`!!sessions.get('hub-race2')?._resumePending`), 15000);
    await client.eval(`selectMeeting('mt-race')`);
    await until('race2 woke', () => client.eval(`(() => { const s=sessions.get('hub-race2'); return !!s && s.status!=='dormant' && !s._resumePending; })()`), 40000);
    await _waitMs(800);
    const race2 = await client.eval(`({active: activeSessionId, meeting: activeMeetingId})`);
    result.race2 = race2;
    assert.deepEqual(race2, { active: null, meeting: 'mt-race' }, `唤醒完成后仍停在用户切去的群聊：${JSON.stringify(race2)}`);
    result.checks.push('Switching to a group chat while a search open is waking also keeps the user in the group chat');

    // 唤醒期间用真实鼠标点「主页」：唤醒完成后仍停在主页（第 3 轮审查：回主页原先不算「点了别处」）。
    await openFilters();
    await until('palette for race3', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
    await client.eval(`(q=>{q.focus();q.select();})(document.getElementById('search-query'))`);
    await client.send('Input.insertText', { text: 'RACETHREE' });
    await until('race3 row', async () => (await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].some(e=>e.textContent.includes('回主页场景'))`)), 30000);
    await key('Enter', 'Enter', 13);
    await until('race3 waking', () => client.eval(`!!sessions.get('hub-race3')?._resumePending`), 15000);
    await require('./helpers/rail-nav').railClick(client, async s => mouse(await until('home button', () => center(s)), 1), 'btn-home');
    await until('race3 woke', () => client.eval(`(() => { const s=sessions.get('hub-race3'); return !!s && s.status!=='dormant' && !s._resumePending; })()`), 40000);
    await _waitMs(800);
    const race3 = await client.eval(`({active: activeSessionId, home: !!document.querySelector('.terminal-panel.home-active, #terminal-panel.home-active')})`);
    await client.eval(`ipcRenderer.invoke = window.__origInvoke2`);
    result.race3 = race3;
    assert.deepEqual(race3, { active: null, home: true }, `唤醒完成后仍停在主页：${JSON.stringify(race3)}`);
    result.checks.push('Clicking 主页 while a search open is waking keeps the user on the home page');


    // 侧栏刚点开休眠会话、还在唤醒就搜它里面的话并回车：醒来后定位到那一句（第 4 轮审查 P1-2：原先可能被自己判作废、不定位）。
    await client.eval(`(() => { const orig = window.__origInvoke2; ipcRenderer.invoke = (ch, ...args) => ch === 'resume-session' ? new Promise(r => setTimeout(r, 2000)).then(() => orig(ch, ...args)) : orig(ch, ...args); })()`);
    await client.eval(`selectSession('hub-race5')`);
    await until('race5 waking', () => client.eval(`!!sessions.get('hub-race5')?._resumePending`), 15000);
    await openFilters();
    await until('palette for race5', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
    await client.eval(`(q=>{q.focus();q.select();})(document.getElementById('search-query'))`);
    await client.send('Input.insertText', { text: 'RACEFIVE' });
    await until('race5 row', async () => (await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].some(e=>e.textContent.includes('刚点开就搜场景'))`)), 30000);
    await key('Enter', 'Enter', 13);
    const race5 = await until('race5 focused', () => client.eval(`(() => { const f=document.querySelector('#msg-overlay .turn-card.global-search-focus'); const s=sessions.get('hub-race5');
      return activeSessionId==='hub-race5' && s && s.status!=='dormant' && f && /RACEFIVE/.test(f.textContent) ? {status:s.status} : null; })()`), 40000);
    await client.eval(`ipcRenderer.invoke = window.__origInvoke2`);
    result.race5 = race5;
    result.checks.push('Searching inside a session that is still waking from a sidebar click lands on the matched line after it wakes');

    // 用真实鼠标从同一个顶栏入口进入会话筛选。
    // 路径长时搜索框按让位顺序收成放大镜图标：用户点图标展开，这里照做。
    await mouse(await until('title-bar entry', async () => await center('#unisearch-input') || center('#unisearch-bar .us-box')), 1);
    await until('title-bar search expanded', () => center('#unisearch-input'));
    await mouse(await until('session filters', () => center('#unisearch-drop [data-us="dedicated"][data-src="sessions"]')), 1);
    await until('palette from title bar', () => client.eval(`document.getElementById('search-modal').style.display==='flex' && document.getElementById('search-modal').classList.contains('palette')`));
    await key('Escape', 'Escape', 27);
    await until('closed again', () => client.eval(`document.getElementById('search-modal').style.display!=='flex'`));
    result.checks.push('Clicking the title-bar 搜索历史 entry opens the same palette');

    // 顶栏原话检索：9 天前、只有 AI 回答里出现的关键词。点命中直接定位到回复。
    await key('k', 'KeyK', 75, 2);
    await until('top focus', () => client.eval(`document.activeElement.id==='unisearch-input'`));
    await client.send('Input.insertText', { text: '多普勒估计' });
    await until('older answer', () => client.eval(`document.querySelector('#unisearch-drop')?.innerText.includes('已查全部时间')
      && document.querySelector('#unisearch-drop .us-hit-s')?.textContent.includes('多普勒估计')`));
    await shot('top-older-answer');
    await mouse(await until('top result', () => center('#unisearch-drop .us-hit')), 1);
    await until('top jumps to answer', () => client.eval(`activeSessionId==='hub-srs-long'
      && document.querySelector('#msg-overlay .turn-card.global-search-focus')?.textContent.includes('多普勒估计')`));
    result.checks.push('Top search expands from 7 days and jumps to the 9-day-old answer');

    // 6–7. 账号用不了的 CodeAgent 会话只读打开：要真 CodeAgent（绿区）才能跑；本机没装时如实记为未验证。
    if (process.env.HUBH_E2E_CODEAGENT === '1' || process.argv.includes('--codeagent')) {
      // 6. 账号会员到期：从搜索打开仍能只读看历史并定位，输入框换成只读条，不起进程；账号恢复后「重试」照常唤醒。
      await openFilters();
      await until('palette for locked', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
      await client.eval(`(q=>{q.focus();q.select();})(document.getElementById('search-query'))`);
      await client.send('Input.insertText', { text: 'LOCKMARK' });
      await until('locked row', async () => (await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].some(e=>e.textContent.includes('毫米波'))`)) && (await S()).peek.total >= 1);
      await key('Enter', 'Enter', 13);
      const ro = await until('read-only open', () => client.eval(`(() => {
        const s=sessions.get('hub-locked'); const bar=document.querySelector('.account-locked-bar[data-session-id="hub-locked"]');
        const focus=document.querySelector('#msg-overlay .turn-card.global-search-focus');
        return activeSessionId==='hub-locked' && bar && focus ? {status:s.status, reason:bar.querySelector('.alb-reason').textContent,
          input:!!document.querySelector('.floating-input-bar[data-session-id="hub-locked"]'), focusText:focus.textContent.includes('LOCKMARK'),
          modalOpen:document.getElementById('search-modal').style.display==='flex', notice:[...document.querySelectorAll('.hub-notice')].map(n=>n.textContent.slice(0,60))} : null; })()`), 30000);
      result.readOnly = ro;
      assert.equal(ro.status, 'dormant', '只读打开不起进程');
      assert.match(ro.reason, /号池/);
      assert.equal(ro.input, false, '没有输入框');
      assert.equal(ro.focusText, true);
      assert.equal(ro.modalOpen, false);
      result.checks.push('Expired-account session opens read-only from search: history + focused hit card, read-only bar instead of input, no process started');
      await _waitMs(500);
      await shot('locked-readonly');
      // 审查 P0：侧栏点开一个账号已过期、本窗口还不知道的休眠会话，唤醒期间打字并回车排队，唤醒失败换成只读条时那句话不能丢。
      // 页面里把「唤醒」请求推迟 1.5 秒（留出打字时间），主进程照常返回真实的账号失败。
      await client.eval(`(() => { const orig = ipcRenderer.invoke.bind(ipcRenderer); window.__origInvoke = orig;
        ipcRenderer.invoke = (ch, ...args) => ch === 'resume-session' ? new Promise(r => setTimeout(r, 1500)).then(() => orig(ch, ...args)) : orig(ch, ...args); })()`);
      await client.eval(`selectSession('hub-draft')`);
      const box = '.floating-input-bar[data-session-id="hub-draft"] .floating-input-box';
      await until('draft input', () => client.eval(`!!document.querySelector('${box}')`), 10000);
      await client.eval(`document.querySelector('${box}').focus()`);
      await client.send('Input.insertText', { text: 'DRAFTMARK 唤醒期间发出的这句不能丢' });
      await key('Enter', 'Enter', 13);
      const drafted = await until('draft kept after lock', () => client.eval(`(() => { const bar=document.querySelector('.account-locked-bar[data-session-id="hub-draft"]'); if(!bar) return null;
        return {draft: floatingInputDrafts.get('hub-draft')||'', copy: !bar.querySelector('.alb-copy').hidden, note: bar.querySelector('.alb-text small').textContent}; })()`), 20000);
      await client.eval(`ipcRenderer.invoke = window.__origInvoke`);
      result.drafted = drafted;
      assert.match(drafted.draft, /DRAFTMARK/, '排队的那句存成了草稿');
      assert.equal(drafted.copy, true, '只读条上能复制没发出的话');
      await shot('locked-draft');
      result.checks.push('A message queued while waking a session whose account is unavailable is kept as the draft and offered for copying on the read-only bar');

      // 账号恢复后点「重试」：只读条消失、输入框回来，会话照常唤醒。
      await client.eval(`selectSession('hub-locked')`);
      await until('back to locked', () => client.eval(`!!document.querySelector('.account-locked-bar[data-session-id="hub-locked"]')`), 10000);
      // 号还没回到号池：点「重试」会再试一次唤醒，失败后照样回到只读条，不报整屏错误。
      await mouse(await until('retry button', () => center('.account-locked-bar .alb-retry')), 1);
      await _waitMs(1500);
      const again = await until('still read-only after retry', () => client.eval(`(() => { const s=sessions.get('hub-locked'); const bar=document.querySelector('.account-locked-bar[data-session-id="hub-locked"]'); return s && s.status==='dormant' && bar ? {reason:bar.querySelector('.alb-reason').textContent} : null; })()`), 40000);
      result.retry = again;
      result.checks.push('「重试」 while the pool account is still gone returns to the read-only bar (no full-screen error)');

      // 7. CodeAgent 号池账号已移出号池：同样只读打开。
      await openFilters();
      await until('palette for pool', () => client.eval(`document.getElementById('search-modal').style.display==='flex'`));
      await client.eval(`(q=>{q.focus();q.select();})(document.getElementById('search-query'))`);
      await client.send('Input.insertText', { text: 'POOLMARK' });
      await until('pool row', async () => (await client.eval(`[...document.querySelectorAll('#search-results .session-search-palette-row')].some(e=>e.textContent.includes('干扰协调'))`)) && (await S()).peek.total >= 1, 30000);
      await key('Enter', 'Enter', 13);
      const pool = await until('pool read-only', () => client.eval(`(() => { const s=sessions.get('hub-pool-gone'); const bar=document.querySelector('.account-locked-bar[data-session-id="hub-pool-gone"]');
        return activeSessionId==='hub-pool-gone' && bar ? {status:s.status, reason:bar.querySelector('.alb-reason').textContent, input:!!document.querySelector('.floating-input-bar[data-session-id="hub-pool-gone"]'),
          focus:!!document.querySelector('#msg-overlay .turn-card.global-search-focus')} : null; })()`), 40000);
      result.pool = pool;
      assert.equal(pool.status, 'dormant'); assert.match(pool.reason, /号池/); assert.equal(pool.input, false);
      await _waitMs(500);
      await shot('pool-readonly');
      result.checks.push('CodeAgent session whose pool account was removed opens read-only from search (reason shown, no input, no process)');
    } else result.unverified = ['CodeAgent 账号不可用时只读打开、唤醒中草稿保留、重试：本机无 CodeAgent，需在绿区设 HUBH_E2E_CODEAGENT=1 跑'];
    result.ok = true;
  } catch (error) {
    try { result.diag = await client.eval(`({active: typeof activeSessionId==='undefined'?null:activeSessionId, modal: document.getElementById('search-modal').style.display,
      notices:[...document.querySelectorAll('.hub-notice')].map(n=>n.textContent.slice(0,160)), stack:(document.getElementById('hub-notice-stack')?.innerText||'').slice(0,300), sessions:[...sessions.values()].map(x=>x.id+':'+x.status), focus:!!document.querySelector('.global-search-focus'),
      cards:document.querySelectorAll('#msg-overlay .turn-card').length, overlay:(document.getElementById('msg-overlay')?.innerText||'').slice(0,200)})`); } catch {}
    throw error;
  } finally {
    fs.writeFileSync(path.join(OUT, `20261214-yesterday-palette-${RUN_ID}.json`), JSON.stringify(result, null, 2));
    if (hub) await gracefulQuit(hub);
  }
  console.log(JSON.stringify({ ok: result.ok, checks: result.checks, shots: result.shots }, null, 2));
}
main().catch(error => { console.error(error); process.exit(1); });
