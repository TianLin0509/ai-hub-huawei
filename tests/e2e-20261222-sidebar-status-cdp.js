'use strict';
// 侧栏状态与提醒端到端验收（2026-12-22）：隔离 Hub（隐藏窗口、独立数据目录、独立 CDP）+ 假 CodeAgent（零凭据、零联网）。
// 覆盖：
//   1. 假 CodeAgent 真实建会话并经 SessionStart hook 绑定原生身份；
//   2. 四种等待/故障状态（真故障红、等后台、定时、等额度）外加「等你定 / 有结论 / 过程中静音 / 自愈断网不翻红」；
//   3. 三种样式：经典（S2 经典）、清爽（S2 纸面，隐藏顶栏雷达）、普通（关闭 S2 的非 S2 经典侧栏）；
//   4. 英文界面（i18n:set-language → en）：经典与普通样式下状态槽与顶栏胶囊全部翻译且不漏中文；
//   5. 真实鼠标点击会话后，真故障红点（含假 CodeAgent 实测会话）、「等你定」与有结论蓝点均立即消失。
// 用法：node tests/e2e-20261222-sidebar-status-cdp.js [--out <目录>]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const OUT_DIR = path.resolve(arg('--out') || process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', '20261222-sidebar-status'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const HAS_CJK = /[\u3400-\u9fff]/;
function isRedRgb(str) {
  const m = /rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/.exec(String(str || ''));
  return !!m && Number(m[1]) >= 160 && Number(m[1]) > Number(m[2]) * 2 && Number(m[1]) > Number(m[3]) * 2;
}

// 注入 10 条覆盖全部侧栏状态的样例会话（保留真假 CodeAgent 实测会话 keepId 不被清掉）。
function fixtureExpr(keepId, workDir) {
  return `(() => {
    const NOW = Date.now(), MIN = 60000, HOUR = 60 * MIN;
    const keep = sessions.get(${JSON.stringify(keepId)});
    sessions.clear();
    if (keep) sessions.set(keep.id, keep);
    const cwdA = ${JSON.stringify(path.join(workDir, 'proj-alpha').replace(/\\/g, '/'))};
    const cwdB = ${JSON.stringify(path.join(workDir, 'proj-beta').replace(/\\/g, '/'))};
    const rows = [
      { id: 'mx-fault', kind: 'codeagent', cwd: cwdA, workspaceLabel: 'proj-alpha', title: 'Auth failure check', status: 'error',
        lastError: '公司模型上游返回 HTTP 401（公司服务不认这次登录）。打开 CodeAgent 重新登录一下',
        runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: NOW - 2 * MIN, completedAt: NOW - 2 * MIN,
          evidence: '公司模型上游返回 HTTP 401（公司服务不认这次登录）。打开 CodeAgent 重新登录一下' },
        lastMessageTime: NOW - 2 * MIN },
      { id: 'mx-wait', kind: 'codeagent', cwd: cwdA, workspaceLabel: 'proj-alpha', title: 'Permission approval', status: 'idle',
        attentionState: 'needs-input', needsUserInput: true, isWaiting: true, waitingReason: 'permission',
        waitingText: 'Approve script run',
        runtimeTruth: { state: 'waiting', source: 'permission', confidence: 'authoritative', observedAt: NOW - 3 * MIN, reason: '等待批准运行命令' },
        lastMessageTime: NOW - 3 * MIN },
      { id: 'mx-decide', kind: 'codeagent', cwd: cwdA, workspaceLabel: 'proj-alpha', title: 'Proposal decision', status: 'idle',
        attentionState: 'reply-ready', replyReady: true, unreadCount: 1, replyEverPinned: true, replyTier: 'decide', replyTierAt: NOW - 4 * MIN,
        replyReadyText: '两套视觉口径已整理完毕，请确认选 A 还是 B？',
        lastOutputPreview: '两套视觉口径已整理完毕，请确认选 A 还是 B？',
        runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: NOW - 4 * MIN, completedAt: NOW - 4 * MIN },
        lastMessageTime: NOW - 4 * MIN },
      { id: 'mx-result', kind: 'deepseek-acp', cwd: cwdA, workspaceLabel: 'proj-alpha', title: 'Calibration result', status: 'idle',
        attentionState: 'reply-ready', replyReady: true, unreadCount: 1, replyEverPinned: true, replyTier: 'result', replyTierAt: NOW - 6 * MIN,
        replyReadyText: '📌 已核对全部样本，校准通过。',
        lastOutputPreview: '📌 已核对全部样本，校准通过。',
        runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: NOW - 6 * MIN, completedAt: NOW - 6 * MIN },
        lastMessageTime: NOW - 6 * MIN },
      { id: 'mx-quiet', kind: 'codeagent', cwd: cwdA, workspaceLabel: 'proj-alpha', title: 'Progress check', status: 'idle',
        attentionState: 'reply-ready', replyReady: true, unreadCount: 1, replyEverPinned: true, replyTier: 'progress', replyTierAt: NOW - 8 * MIN,
        replyReadyText: '已提交第 2 批复核，后台完成后继续汇总。',
        lastOutputPreview: '已提交第 2 批复核，后台完成后继续汇总。',
        runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: NOW - 8 * MIN, completedAt: NOW - 8 * MIN },
        lastMessageTime: NOW - 8 * MIN },
      { id: 'mx-bg', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', cwd: cwdB, workspaceLabel: 'proj-beta', title: 'Background test run', status: 'idle',
        nativeRuntime: { state: 'completed', connection: 'connected',
          background: { since: NOW - 12 * MIN, tasks: [{ id: 'bg1', type: 'local_bash', description: 'npm test', startedAt: NOW - 12 * MIN }] } },
        runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: NOW - 12 * MIN, completedAt: NOW - 12 * MIN },
        lastMessageTime: NOW - 12 * MIN },
      { id: 'mx-timer', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', cwd: cwdB, workspaceLabel: 'proj-beta', title: 'Scheduled build check', status: 'idle',
        nativeRuntime: { connection: 'connected', state: 'idle',
          scheduledWakeup: { at: NOW + 25 * MIN, setAt: NOW - 5 * MIN, reason: '复查打包结果' } },
        runtimeTruth: { state: 'idle', source: 'test', confidence: 'authoritative', observedAt: NOW - 5 * MIN },
        lastMessageTime: NOW - 15 * MIN },
      { id: 'mx-quota', kind: 'claude', runtimeBackend: 'claude-stream-json', cwd: cwdB, workspaceLabel: 'proj-beta', title: 'Quota reset wait', status: 'error',
        lastError: "You've hit your 5-hour limit · resets 3:00pm (Asia/Shanghai)",
        nativeRuntime: { state: 'failed', connection: 'connected', reason: '5-hour limit',
          quotaWait: { status: 'armed', resetsAt: NOW + 42 * MIN, armedAt: NOW - 10 * MIN, windowLabel: '5 小时' } },
        runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: NOW - 10 * MIN, completedAt: NOW - 10 * MIN,
          evidence: "You've hit your 5-hour limit · resets 3:00pm (Asia/Shanghai)" },
        lastMessageTime: NOW - 10 * MIN },
      { id: 'mx-net', kind: 'deepseek-acp', cwd: cwdB, workspaceLabel: 'proj-beta', title: 'Self-heal network blip', status: 'error',
        lastError: '和模型服务的连接中途断了，可以直接再发一次',
        runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: NOW - 5 * MIN, completedAt: NOW - 5 * MIN,
          evidence: '和模型服务的连接中途断了，可以直接再发一次' },
        lastMessageTime: NOW - 5 * MIN },
      { id: 'mx-idle', kind: 'codex', cwd: cwdB, workspaceLabel: 'proj-beta', title: 'Idle cleanup', status: 'idle',
        runtimeTruth: { state: 'idle', source: 'test', confidence: 'authoritative', observedAt: NOW - 2 * HOUR },
        lastMessageTime: NOW - 2 * HOUR },
    ];
    for (const s of rows) sessions.set(s.id, { createdAt: NOW - 48 * HOUR, ...s });
    renderSessionSurfacesNow();
    document.querySelectorAll('#session-list .sidebar-folder-more').forEach(b => b.click());
    renderSessionSurfacesNow();
    return [...document.querySelectorAll('#session-list .session-item[data-session-id]')].map(e => e.dataset.sessionId);
  })()`;
}

const INSPECT_EXPR = `(() => {
  const radarEl = document.getElementById('sidebar-radar');
  const radarDisplay = radarEl ? getComputedStyle(radarEl).display : 'missing';
  const chips = [...document.querySelectorAll('#sidebar-radar [data-radar-filter]')].map(el => ({
    key: el.dataset.radarFilter,
    count: Number(el.dataset.count),
    text: el.textContent.trim(),
    clipped: el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2,
  }));
  const rows = {};
  for (const el of document.querySelectorAll('#session-list .session-item[data-session-id]')) {
    const id = el.dataset.sessionId;
    const slot = el.querySelector('.sl-time');
    const title = el.querySelector('.sl-title');
    rows[id] = {
      s2State: el.dataset.s2State || '',
      hasErrorCls: el.classList.contains('runtime-error'),
      hasUnreadCls: el.classList.contains('need-unread'),
      slotKey: slot?.dataset?.slot || '',
      slotText: slot?.textContent?.trim() || '',
      slotColor: slot ? getComputedStyle(slot).color : '',
      slotBg: slot ? getComputedStyle(slot).backgroundColor : '',
      slotOpacity: slot ? getComputedStyle(slot).opacity : '',
      titleWeight: title ? Number(getComputedStyle(title).fontWeight) || 0 : 0,
    };
  }
  const footer = {};
  for (const seg of document.querySelectorAll('.strip-ses-seg[data-ses]')) {
    footer[seg.dataset.ses] = Number(seg.querySelector('b')?.textContent?.trim() || '0');
  }
  return {
    lang: document.documentElement.getAttribute('lang') || '',
    s2On: document.documentElement.hasAttribute('data-sidebar-s2'),
    cardStyle: window.__hubCardViewStyle?.get?.() || '',
    radarDisplay,
    chips,
    rows,
    footer,
  };
})()`;

async function waitFor(fn, label, timeoutMs = 40000) {
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) { lastErr = e; }
    await sleep(200);
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

async function clickSelector(cdp, selector) {
  const pt = await waitFor(() => cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: Math.round(r.left + Math.min(r.width / 2, 48)), y: Math.round(r.top + r.height / 2) };
  })()`), `visible ${selector}`, 15000);
  await clickAt(cdp, pt, selector);
}

// 12-22 #4265：记录每次点击的时刻、坐标与点击后 activeSessionId（产品 pointerdown 对 8 像素内、500 毫秒内的第二下仍算第一个会话，防列表重排误点）
const clickLog = [];
async function clickAt(cdp, pt, label) {
  const at = Date.now();
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button: 'left', clickCount: 1, buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, button: 'left', clickCount: 1, buttons: 0 });
  await sleep(120);
  const active = await cdp.eval('typeof activeSessionId === "undefined" ? null : activeSessionId').catch(() => null);
  const prev = clickLog[clickLog.length - 1];
  const rec = { label, at, x: pt.x, y: pt.y, gapMs: prev ? at - prev.at : null, dx: prev ? Math.abs(pt.x - prev.x) : null, dy: prev ? Math.abs(pt.y - prev.y) : null, activeAfter: active };
  clickLog.push(rec);
  console.log('CLICK ' + JSON.stringify(rec));
  return rec;
}
async function gapSinceLastClick(minMs) {
  const prev = clickLog[clickLog.length - 1];
  const wait = prev ? minMs - (Date.now() - prev.at) : 0;
  if (wait > 0) await sleep(wait);
}

async function captureShot(cdp, file) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1300, y: 860 });
  await sleep(150);
  for (let i = 0; i < 3; i++) {
    try {
      await cdp.eval('document.body.style.outline=document.body.style.outline?"":"0px solid transparent";1');
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 45000 });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      return true;
    } catch (e) {
      if (i === 2) throw e;
      await sleep(500);
    }
  }
  return false;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sidebar-status-e2e-'));
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  const workDir = path.join(root, 'work');
  const personalDir = path.join(root, 'personal');
  const fakeLog = path.join(root, 'codeagent-fake.jsonl');
  for (const d of [dataDir, homeDir, workDir, personalDir]) fs.mkdirSync(d, { recursive: true });
  // 本地假 CodeAgent 夹具凭据（零真号、零联网、不读宿主机真实凭据）。
  fs.writeFileSync(path.join(workDir, '.aiwork-root'), '');
  fs.writeFileSync(path.join(personalDir, '.credentials.json'), JSON.stringify({
    idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 },
  }));
  fs.writeFileSync(path.join(personalDir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));

  const report = { checks: [], shots: [], ok: false };
  const pass = (label, cond, detail = '') => {
    assert.ok(cond, `${label}${detail ? ' — ' + detail : ''}`);
    report.checks.push({ label, ok: true, detail });
    console.log(`PASS ${label}${detail ? ' — ' + detail : ''}`);
  };

  let hub = null;
  let cdp = null;
  try {
    hub = await launchIsolatedHub({
      entryPath: REPO,
      cwd: REPO,
      dataDir,
      port: await freePort(),
      windowMode: 'hidden',
      label: 'sidebar-status-e2e',
      extraEnv: {
        CLAUDE_HUB_E2E: '1',
        CLAUDE_HUB_HOME_DIR: homeDir,
        CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0',
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_CARD_STYLE: 'classic',
        AI_HUB_WORKSPACE_ROOT: workDir,
        AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests', 'fixtures', 'codeagent-pool-fake', 'codeagent.cmd'),
        AI_HUB_CODEAGENT_CONFIG_DIR: personalDir,
        CODEAGENT_POOL_FAKE_LOG: fakeLog,
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        CODEX_HOME: path.join(root, 'codex'),
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_AUTH_TOKEN: '',
        OPENAI_API_KEY: '',
        DEEPSEEK_API_KEY: '',
        GEMINI_API_KEY: '',
        GOOGLE_API_KEY: '',
        DASHSCOPE_API_KEY: '',
        MOONSHOT_API_KEY: '',
        KIMI_API_KEY: '',
      },
    });
    cdp = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    await waitFor(() => cdp.eval('typeof sessions !== "undefined" && typeof renderSessionSurfacesNow === "function" && typeof selectSession === "function" && !!window.__hubCardViewStyle && !!document.getElementById("session-list")'), 'renderer ready', 60000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval('try{window.resizeTo(1456,939)}catch{} localStorage.setItem("hubSidebarS2","on"); localStorage.setItem("hubSidebarGroupMode","folder"); 1');
    await sleep(500);
    for (let i = 0; i < 2; i++) {
      await cdp.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 45000 }).catch(() => null);
      await sleep(350);
    }

    // 1. 假 CodeAgent 真实创建会话并完成 SessionStart hook 绑定（不借号、不联网）。
    const created = await cdp.eval(`require('electron').ipcRenderer.invoke('create-session', ${JSON.stringify({
      kind: 'codeagent', opts: { cwd: workDir, title: 'Fake CodeAgent Live', codeagentAccount: 'personal' },
    })})`);
    assert.ok(created && created.id, 'create-session must return a real session');
    const bound = await waitFor(async () => {
      const list = await cdp.eval(`require('electron').ipcRenderer.invoke('get-sessions')`);
      return list.find(s => s.id === created.id && s.ccSessionId);
    }, 'fake CodeAgent native ccSessionId binding', 90000);
    pass('假 CodeAgent 实测建会话并经 hook 绑定原生 ID', !!bound.ccSessionId, bound.id.slice(0, 8));

    // 先切到空状态或保持非选中，再注入全部状态样例。
    await cdp.eval(`activeSessionId = null; 1`);
    await cdp.eval(fixtureExpr(bound.id, workDir));
    // 底栏计数 0.5 秒内只算一次、最晚 0.6 秒后补算（session-list-renderer.js currentSessionCounts）：等它刷新再断言，固定等 0.4 秒会偶发读到旧数字。
    const injectedAt = Date.now();
    await waitFor(async () => { const f = (await cdp.eval(INSPECT_EXPR)).footer; return f.waiting === 2 && f.unread === 2; }, '底栏计数刷新', 5000).catch(() => {}); // 没等到就让下面的断言报出实际数字
    console.log('FOOTER_MS', Date.now() - injectedAt);
    await sleep(400);

    // 2. 经典风格（S2 Classic, zh-CN）校验 + 后台筛选交互
    const classic = await cdp.eval(INSPECT_EXPR);
    pass('经典风格：S2 开启且顶栏雷达可见', classic.s2On && classic.cardStyle === 'classic' && classic.radarDisplay === 'flex', classic.radarDisplay);
    const chipMap = Object.fromEntries(classic.chips.map(c => [c.key, c]));
    pass('经典风格：顶栏胶囊含「后台 1 / 等你 2 / 出错 1」',
      chipMap.bg?.count === 1 && chipMap.wait?.count === 2 && chipMap.error?.count === 1,
      JSON.stringify(classic.chips));
    pass('经典风格：五态（真故障红 / 等后台 / 定时 / 等额度 / 等你定）与自愈/静音均正确',
      classic.rows['mx-fault']?.slotKey === 'err' && classic.rows['mx-fault']?.slotText === '出错' && classic.rows['mx-fault']?.hasErrorCls && isRedRgb(classic.rows['mx-fault']?.slotColor)
      && classic.rows['mx-bg']?.slotKey === 'bg' && classic.rows['mx-bg']?.slotText === '12分'
      && classic.rows['mx-timer']?.slotKey === 'timer' && /醒$/.test(classic.rows['mx-timer']?.slotText || '')
      && classic.rows['mx-quota']?.slotKey === 'quota' && /续$/.test(classic.rows['mx-quota']?.slotText || '') && !classic.rows['mx-quota']?.hasErrorCls
      && classic.rows['mx-decide']?.slotKey === 'decide-reply' && classic.rows['mx-decide']?.slotText === '等你定' && classic.rows['mx-decide']?.titleWeight >= 700
      && classic.rows['mx-result']?.slotKey === 'unread' && classic.rows['mx-result']?.titleWeight >= 700
      && classic.rows['mx-quiet']?.slotKey === '' && !classic.rows['mx-quiet']?.hasUnreadCls
      && classic.rows['mx-net']?.slotKey === '' && !classic.rows['mx-net']?.hasErrorCls,
      JSON.stringify({
        fault: classic.rows['mx-fault']?.slotText,
        bg: classic.rows['mx-bg']?.slotText,
        timer: classic.rows['mx-timer']?.slotText,
        quota: classic.rows['mx-quota']?.slotText,
        decide: classic.rows['mx-decide']?.slotText,
      }));
    pass('经典风格：底栏计数与侧栏一致（等你 2 / 未读 2，不含过程中）',
      classic.footer.waiting === 2 && classic.footer.unread === 2, JSON.stringify(classic.footer));
    await captureShot(cdp, path.join(OUT_DIR, '20261222-e2e-classic-zh.png'));
    report.shots.push(path.join(OUT_DIR, '20261222-e2e-classic-zh.png'));

    // 点击「后台 1」真实筛选再点回全部
    await clickSelector(cdp, '#sidebar-radar [data-radar-filter="bg"]');
    await sleep(300);
    const filteredIds = await cdp.eval(`[...document.querySelectorAll('#session-list .session-item[data-session-id]')].map(e => e.dataset.sessionId)`);
    await clickSelector(cdp, '#sidebar-radar [data-radar-filter="bg"]');
    await sleep(300);
    const restoredCount = await cdp.eval(`document.querySelectorAll('#session-list .session-item[data-session-id]').length`);
    pass('经典风格：点击「后台 1」仅筛出等后台会话，再点还原全部',
      filteredIds.length === 1 && filteredIds[0] === 'mx-bg' && restoredCount >= 11,
      `filtered=${JSON.stringify(filteredIds)} restored=${restoredCount}`);

    // 3. 清爽风格（S2 Clean Paper, zh-CN）校验
    await cdp.eval(`window.__hubCardViewStyle.set('clean'); renderSessionSurfacesNow(); 1`);
    await sleep(400);
    const clean = await cdp.eval(INSPECT_EXPR);
    pass('清爽风格：顶栏雷达保持隐藏', clean.cardStyle === 'clean' && clean.radarDisplay === 'none', clean.radarDisplay);
    pass('清爽风格：五态行尾常显（opacity=1）且各有语义色，过程中静音隐藏、自愈不翻红',
      clean.rows['mx-fault']?.slotKey === 'err' && clean.rows['mx-fault']?.slotOpacity === '1' && isRedRgb(clean.rows['mx-fault']?.slotColor)
      && clean.rows['mx-bg']?.slotKey === 'bg' && clean.rows['mx-bg']?.slotOpacity === '1'
      && clean.rows['mx-timer']?.slotKey === 'timer' && clean.rows['mx-timer']?.slotOpacity === '1'
      && clean.rows['mx-quota']?.slotKey === 'quota' && clean.rows['mx-quota']?.slotOpacity === '1' && !clean.rows['mx-quota']?.hasErrorCls
      && clean.rows['mx-decide']?.slotKey === 'decide-reply' && clean.rows['mx-decide']?.slotOpacity === '1' && clean.rows['mx-decide']?.titleWeight >= 700
      && clean.rows['mx-result']?.slotKey === 'unread' && clean.rows['mx-result']?.slotOpacity === '1' && clean.rows['mx-result']?.titleWeight >= 700
      && clean.rows['mx-quiet']?.slotOpacity === '0' && clean.rows['mx-quiet']?.titleWeight < 600
      && !clean.rows['mx-net']?.hasErrorCls
      && clean.rows['mx-fault']?.slotColor !== clean.rows['mx-bg']?.slotColor
      && clean.rows['mx-bg']?.slotColor !== clean.rows['mx-timer']?.slotColor
      && clean.rows['mx-timer']?.slotColor !== clean.rows['mx-quota']?.slotColor,
      JSON.stringify({
        err: clean.rows['mx-fault']?.slotColor,
        bg: clean.rows['mx-bg']?.slotColor,
        timer: clean.rows['mx-timer']?.slotColor,
        quota: clean.rows['mx-quota']?.slotColor,
        decide: clean.rows['mx-decide']?.slotColor,
      }));
    await captureShot(cdp, path.join(OUT_DIR, '20261222-e2e-clean-zh.png'));
    report.shots.push(path.join(OUT_DIR, '20261222-e2e-clean-zh.png'));

    // 4. 英文界面（经典 S2，验证全部新状态槽与顶栏胶囊翻译无遗漏中文）
    await cdp.eval(`window.__hubCardViewStyle.set('classic'); 1`);
    await cdp.eval(`require('electron').ipcRenderer.invoke('i18n:set-language', 'en')`);
    await waitFor(() => cdp.eval('document.documentElement.getAttribute("lang") === "en"'), 'lang=en', 15000);
    await cdp.eval('renderSessionSurfacesNow(); 1');
    await sleep(400);
    const classicEn = await cdp.eval(INSPECT_EXPR);
    const enSlots = ['mx-fault', 'mx-bg', 'mx-timer', 'mx-quota', 'mx-decide'].map(id => classicEn.rows[id]?.slotText || '');
    const enChips = classicEn.chips.map(c => c.text);
    const leakedCjk = [...enSlots, ...enChips].filter(t => HAS_CJK.test(t));
    pass('英文界面（经典）：五态行尾与顶栏胶囊全部译为英文、无中文残留',
      classicEn.lang === 'en'
      && leakedCjk.length === 0
      && classicEn.chips.every(c => !c.clipped)
      && /Error/i.test(classicEn.rows['mx-fault']?.slotText || '')
      && /12m/i.test(classicEn.rows['mx-bg']?.slotText || '')
      && /\d\d:\d\d/.test(classicEn.rows['mx-timer']?.slotText || '') && !HAS_CJK.test(classicEn.rows['mx-timer']?.slotText || '')
      && /\d\d:\d\d/.test(classicEn.rows['mx-quota']?.slotText || '') && !HAS_CJK.test(classicEn.rows['mx-quota']?.slotText || '')
      && /Decide/i.test(classicEn.rows['mx-decide']?.slotText || '')
      && classicEn.chips.some(c => c.key === 'bg' && /Background/i.test(c.text)),
      `slots=${JSON.stringify(enSlots)} chips=${JSON.stringify(enChips)} leaked=${JSON.stringify(leakedCjk)}`);
    await captureShot(cdp, path.join(OUT_DIR, '20261222-e2e-classic-en.png'));
    report.shots.push(path.join(OUT_DIR, '20261222-e2e-classic-en.png'));

    // 4b. 英文界面（清爽 S2，核对五态英文与隐藏雷达）
    await cdp.eval(`window.__hubCardViewStyle.set('clean'); renderSessionSurfacesNow(); 1`);
    await sleep(300);
    const cleanEn = await cdp.eval(INSPECT_EXPR);
    const cleanEnSlots = ['mx-fault', 'mx-bg', 'mx-timer', 'mx-quota', 'mx-decide'].map(id => cleanEn.rows[id]?.slotText || '');
    pass('英文界面（清爽）：五态行尾全部译为英文、无中文残留且雷达保持隐藏',
      cleanEn.lang === 'en' && cleanEn.radarDisplay === 'none'
      && cleanEnSlots.every(t => t && !HAS_CJK.test(t))
      && /Error/i.test(cleanEn.rows['mx-fault']?.slotText || '')
      && /12m/i.test(cleanEn.rows['mx-bg']?.slotText || '')
      && /Decide/i.test(cleanEn.rows['mx-decide']?.slotText || ''),
      JSON.stringify(cleanEnSlots));
    await cdp.eval(`window.__hubCardViewStyle.set('classic'); 1`);

    // 切回中文准备验证「点开会话后红点和未读消失」
    await cdp.eval(`require('electron').ipcRenderer.invoke('i18n:set-language', 'zh-CN')`);
    await waitFor(() => cdp.eval('document.documentElement.getAttribute("lang") === "zh-CN"'), 'lang=zh-CN', 15000);
    await cdp.eval('renderSessionSurfacesNow(); 1');
    await sleep(300);

    // 5. 点开会话后红点与未读消失（用假 CodeAgent 实测会话 + 样例未读行真实鼠标点击验证）
    // 5a) 假 CodeAgent 实测会话置真故障红 → 鼠标点开 → 红点与 .runtime-error 消失
    await cdp.eval(`(() => {
      const s = sessions.get(${JSON.stringify(bound.id)});
      const now = Date.now();
      s.status = 'error';
      s.lastError = '公司模型上游返回 HTTP 401（公司服务不认这次登录）。打开 CodeAgent 重新登录一下';
      s.runtimeTruth = { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: now, completedAt: now, evidence: s.lastError };
      renderSessionSurfacesNow();
      return 1;
    })()`);
    await sleep(300);
    const beforeClickFault = await cdp.eval(INSPECT_EXPR);
    pass('点开前（假 CodeAgent 真故障）：行尾亮红「出错」且带 runtime-error',
      beforeClickFault.rows[bound.id]?.slotKey === 'err' && beforeClickFault.rows[bound.id]?.hasErrorCls);
    await clickSelector(cdp, `#session-list .session-item[data-session-id="${bound.id}"]`);
    await waitFor(() => cdp.eval(`activeSessionId === ${JSON.stringify(bound.id)}`), 'select real fault session', 10000);
    await sleep(400);
    const afterClickFault = await cdp.eval(INSPECT_EXPR);
    pass('点开后（假 CodeAgent 真故障）：红点与出错状态槽消失',
      !afterClickFault.rows[bound.id]?.hasErrorCls && afterClickFault.rows[bound.id]?.slotKey !== 'err',
      JSON.stringify(afterClickFault.rows[bound.id]));

    // 5b) 切走后再把假 CodeAgent 实测会话置「等你定」未读 → 鼠标点开 → 等你定与未读消失
    await clickSelector(cdp, '#session-list .session-item[data-session-id="mx-idle"]');
    await sleep(250);
    await cdp.eval(`(() => {
      const s = sessions.get(${JSON.stringify(bound.id)});
      const now = Date.now();
      s.status = 'idle';
      s.attentionState = 'reply-ready';
      s.replyReady = true;
      s.unreadCount = 1;
      s.replyEverPinned = true;
      s.replyTier = 'decide';
      s.replyTierAt = now;
      s.runtimeTruth = { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: now, completedAt: now };
      renderSessionSurfacesNow();
      return 1;
    })()`);
    await sleep(300);
    const beforeClickDecide = await cdp.eval(INSPECT_EXPR);
    pass('点开前（假 CodeAgent 等你定）：行尾橙字「等你定」且带 need-unread',
      beforeClickDecide.rows[bound.id]?.slotKey === 'decide-reply' && beforeClickDecide.rows[bound.id]?.hasUnreadCls);
    await clickSelector(cdp, `#session-list .session-item[data-session-id="${bound.id}"]`);
    await waitFor(() => cdp.eval(`activeSessionId === ${JSON.stringify(bound.id)}`), 'select real decide session', 10000);
    await sleep(400);
    const afterClickDecide = await cdp.eval(INSPECT_EXPR);
    pass('点开后（假 CodeAgent 等你定）：「等你定」与未读标记消失',
      !afterClickDecide.rows[bound.id]?.hasUnreadCls && afterClickDecide.rows[bound.id]?.slotKey !== 'decide-reply',
      JSON.stringify(afterClickDecide.rows[bound.id]));

    // 5c) 点开有结论蓝点会话（mx-result）→ 蓝点与加粗未读消失
    if (process.env.SIDEBAR_CLICK_CONTROL === '1') {
      // 对照：距上一下 300 毫秒、在同一坐标再点一下，预期产品防误触仍算在 bound 上
      const last = clickLog[clickLog.length - 1];
      await sleep(Math.max(0, 300 - (Date.now() - last.at)));
      const rec = await clickAt(cdp, { x: last.x, y: last.y }, 'control-300ms-same-point');
      console.log('CONTROL ' + JSON.stringify({ expectActive: bound.id, activeAfter: rec.activeAfter, gapMs: rec.gapMs, stayed: rec.activeAfter === bound.id }));
    }
    await gapSinceLastClick(700);
    await clickSelector(cdp, '#session-list .session-item[data-session-id="mx-result"]');
    await waitFor(() => cdp.eval(`activeSessionId === 'mx-result'`), 'select mx-result', 10000);
    await sleep(400);
    const afterClickResult = await cdp.eval(INSPECT_EXPR);
    pass('点开后（有结论未读）：蓝点与未读加粗消失',
      !afterClickResult.rows['mx-result']?.hasUnreadCls && afterClickResult.rows['mx-result']?.slotKey !== 'unread',
      JSON.stringify(afterClickResult.rows['mx-result']));

    // 6. 普通样式（关闭 S2：hubSidebarS2=off，原版单行时间槽与顶栏雷达）+ 英文界面验证
    await cdp.eval(`localStorage.setItem('hubSidebarS2', 'off'); location.reload(); 1`);
    await sleep(1200);
    await waitFor(() => cdp.eval('typeof sessions !== "undefined" && typeof renderSessionSurfacesNow === "function" && !document.documentElement.hasAttribute("data-sidebar-s2") && !!document.getElementById("session-list")'), 'non-S2 reload ready', 60000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval(fixtureExpr(bound.id, workDir));
    await sleep(400);
    const normalZh = await cdp.eval(INSPECT_EXPR);
    pass('普通样式（非 S2，中文）：data-sidebar-s2 关闭，五态槽（红底 ! / 等后台 / 定时 / 等额度 / 等你定）与可见雷达胶囊均正常且无文字裁切',
      !normalZh.s2On
      && normalZh.radarDisplay === 'flex'
      && normalZh.chips.length === 5
      && normalZh.chips.every(c => !c.clipped)
      && normalZh.rows['mx-fault']?.slotKey === 'err' && normalZh.rows['mx-fault']?.slotText === '!' && isRedRgb(normalZh.rows['mx-fault']?.slotBg)
      && normalZh.rows['mx-bg']?.slotKey === 'bg' && normalZh.rows['mx-bg']?.slotText === '12分'
      && normalZh.rows['mx-timer']?.slotKey === 'timer' && /醒$/.test(normalZh.rows['mx-timer']?.slotText || '')
      && normalZh.rows['mx-quota']?.slotKey === 'quota' && /续$/.test(normalZh.rows['mx-quota']?.slotText || '') && !normalZh.rows['mx-quota']?.hasErrorCls
      && normalZh.rows['mx-decide']?.slotKey === 'decide-reply' && normalZh.rows['mx-decide']?.slotText === '等你定'
      && normalZh.chips.some(c => c.key === 'bg' && c.count === 1),
      JSON.stringify({
        err: normalZh.rows['mx-fault']?.slotText,
        bg: normalZh.rows['mx-bg']?.slotText,
        timer: normalZh.rows['mx-timer']?.slotText,
        quota: normalZh.rows['mx-quota']?.slotText,
        decide: normalZh.rows['mx-decide']?.slotText,
      }));
    await captureShot(cdp, path.join(OUT_DIR, '20261222-e2e-normal-non-s2-zh.png'));
    report.shots.push(path.join(OUT_DIR, '20261222-e2e-normal-non-s2-zh.png'));

    // 普通样式切英文界面核对
    await cdp.eval(`require('electron').ipcRenderer.invoke('i18n:set-language', 'en')`);
    await waitFor(() => cdp.eval('document.documentElement.getAttribute("lang") === "en"'), 'non-S2 lang=en', 15000);
    await cdp.eval('renderSessionSurfacesNow(); 1');
    await sleep(400);
    const normalEn = await cdp.eval(INSPECT_EXPR);
    const normalEnSlots = ['mx-bg', 'mx-timer', 'mx-quota', 'mx-decide'].map(id => normalEn.rows[id]?.slotText || '');
    const normalLeaked = normalEnSlots.filter(t => HAS_CJK.test(t));
    pass('英文界面（普通非 S2）：等后台 / 定时 / 等额度 / 等你定与可见雷达胶囊全部译为英文、无中文残留',
      normalEn.lang === 'en' && normalEn.radarDisplay === 'flex' && normalLeaked.length === 0
      && normalEn.chips.length === 5 && normalEn.chips.every(c => !c.clipped && !HAS_CJK.test(c.text))
      && /12m/i.test(normalEn.rows['mx-bg']?.slotText || '')
      && /\d\d:\d\d/.test(normalEn.rows['mx-timer']?.slotText || '') && !HAS_CJK.test(normalEn.rows['mx-timer']?.slotText || '')
      && /\d\d:\d\d/.test(normalEn.rows['mx-quota']?.slotText || '') && !HAS_CJK.test(normalEn.rows['mx-quota']?.slotText || '')
      && /Decide/i.test(normalEn.rows['mx-decide']?.slotText || ''),
      JSON.stringify(normalEnSlots));

    report.ok = true;
    fs.writeFileSync(path.join(OUT_DIR, '20261222-sidebar-status-e2e.json'), JSON.stringify(report, null, 2));
    console.log(`ALL PASS (${report.checks.length}/${report.checks.length} checks)`);
  } finally {
    let quitErr = null;
    try { if (hub) await gracefulQuit(hub); } catch (e) { quitErr = e; console.error('WARN gracefulQuit failed:', e && e.message || e); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    if (quitErr && process.exitCode !== 1) process.exitCode = 1;
  }
}

main().catch(err => {
  console.error('E2E FAILED:', err && err.stack || err);
  process.exit(1);
});
