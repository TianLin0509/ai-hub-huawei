'use strict';

// #160 已发消息里的长引用默认收起：隔离 Hub + 假 CLI（不花额度）。
//   1) 历史里已有一条带 20 行引用的提问 → 卡片默认只露来源行 + 前 3 行，有「展开」；
//   2) 真实鼠标点「展开」→ 全文 + 「收起」；再点「收起」→ 回到收起；
//   3) 现场引用一段 20 行的回答、打字、回车发送 → 新发出的卡片同样默认收起；
//   4) 1440 宽截图。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const quote = require('../renderer/card-quote.js');

const ROOT = path.resolve(__dirname, '..');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-quote-fold-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const ARTIFACT_DIR = process.env.HUB_QUOTE_E2E_OUT || path.join(ROOT, 'output', 'playwright', 'quote-fold');
const SHOT_PREFIX = process.env.HUB_QUOTE_E2E_PREFIX || '20261205-quote-fold';
const SESSION_ID = 'hub-claude-quote-fold';
const CLAUDE_SID = '77777777-7777-4777-8777-777777777777';
const NL = String.fromCharCode(10), CRLF = String.fromCharCode(13, 10);
const ANSWER = Array.from({ length: 20 }, (_, i) => `${i + 1}. 第 ${i + 1} 条：小区 ${i + 1} 的 RB 利用率 ${50 + i}%，MCS 平均 ${10 + (i % 8)} 阶。`).join(NL);
const SENT = quote.formatQuoteBlock({ who: 'Claude', role: 'assistant', ts: Date.parse('2026-12-05T06:32:00Z') }, ANSWER) + '第 7 条为什么 MCS 偏低？';

const reservePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.unref(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(e => e ? reject(e) : resolve(port)); });
});
async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs; let last = null;
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(150); }
  throw new Error(`Timed out waiting for ${label}${last ? ': ' + last.message : ''}`);
}

function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCliPath = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  fs.writeFileSync(fakeCliPath, ["'use strict';", "process.stdout.write('[fake-cli]' + String.fromCharCode(13, 10));", 'setTimeout(() => process.exit(0), 120);', ''].join(NL), 'utf8');
  for (const provider of ['claude', 'codex']) fs.writeFileSync(path.join(FAKE_BIN_DIR, `${provider}.cmd`), `@echo off${CRLF}"${process.execPath}" "${fakeCliPath}" ${provider} %*${CRLF}`, 'utf8');
  for (const dir of [WORK_DIR, CODEX_HOME, DATA_DIR]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ providers: {
    claude: { backend: 'subscription' },
    codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: CODEX_HOME }] } } }, null, 2), 'utf8');
  const claudeDir = path.join(TEMP_ROOT, 'claude-projects', 'quote-fold');
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudePath = path.join(claudeDir, `${CLAUDE_SID}.jsonl`);
  fs.writeFileSync(claudePath, [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-05T06:30:00Z', message: { role: 'user', content: '把 20 个小区的情况列一下' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-05T06:32:00Z', message: { role: 'assistant', model: 'claude-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text: ANSWER }] } },
    { type: 'user', uuid: 'u2', timestamp: '2026-12-05T06:33:00Z', message: { role: 'user', content: SENT } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-12-05T06:34:00Z', message: { role: 'assistant', model: 'claude-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text: '第 7 条偏低是因为 BLER 目标收紧。' }] } },
  ].map(row => JSON.stringify({ ...row, sessionId: CLAUDE_SID, cwd: WORK_DIR })).join(NL) + NL, 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true,
    sessions: [{ schemaVersion: 1, hubId: SESSION_ID, kind: 'claude', title: 'Claude 长引用测试', cwd: WORK_DIR, ccSessionId: CLAUDE_SID,
      transcriptPath: claudePath, lastMessageTime: Date.now() - 60_000, updatedAt: Date.now() - 60_000 }], meetings: [], immersiveByMeeting: {} }, null, 2), 'utf8');
}

const settle = client => client.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => r(true), 80))))');
async function click(client, x, y) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await client.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
}
async function shot(client, name) {
  const file = path.join(ARTIFACT_DIR, `${SHOT_PREFIX}-${name}.png`);
  const data = await client.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(data.data, 'base64'));
  return file;
}
// 第 index 个长引用块的状态（顺带滚到屏幕中间，返回按钮坐标）
const foldState = (client, index) => client.eval(`(() => {
  const folds = [...document.querySelectorAll('.msg-overlay .turn-card.user .conversation-quote-fold')];
  const f = folds[${index}]; if (!f) return null;
  const t = f.querySelector('.conversation-quote-text'), d = f.querySelector('.conversation-quote-toggle'), b = d.querySelector('summary');
  f.scrollIntoView({ block: 'center' });
  const r = b.getBoundingClientRect();
  return { count: folds.length, collapsed: d.open ? '0' : '1', height: Math.round(t.getBoundingClientRect().height), button: b.innerText.trim(),
    x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`);

async function main() {
  writeFixtures();
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const port = await reservePort();
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const result = { runId: RUN_ID, shots: {} };
  let hub = null, client = null;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA_DIR, port, label: 'quote-fold', extraEnv: {
      [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`,
      HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0' } });
    await _waitMs(1000);
    client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('session loaded', () => client.eval(`sessions.has(${JSON.stringify(SESSION_ID)})`), 90000);
    await client.eval(`selectSession(${JSON.stringify(SESSION_ID)})`);
    await waitFor('quote fold', () => client.eval("!!document.querySelector('.msg-overlay .turn-card.user .conversation-quote-fold')"), 30000);
    await settle(client);

    // 1) 历史消息默认收起
    await foldState(client, 0); await settle(client);
    const before = await foldState(client, 0);
    result.historyCollapsed = before;
    assert.equal(before.collapsed, '1'); assert.equal(before.button, '展开');
    result.shots.collapsed = await shot(client, 'history-collapsed-1440');
    // 2) 真实鼠标点展开 / 收起
    await click(client, before.x, before.y); await settle(client);
    await foldState(client, 0); await settle(client);
    const opened = await foldState(client, 0);
    result.historyExpanded = opened;
    assert.equal(opened.collapsed, '0'); assert.equal(opened.button, '收起');
    assert.ok(opened.height > before.height * 3, `expanded much taller (${before.height} -> ${opened.height})`);
    result.shots.expanded = await shot(client, 'history-expanded-1440');
    await click(client, opened.x, opened.y); await settle(client);
    const again = await foldState(client, 0);
    result.historyRecollapsed = again;
    assert.equal(again.collapsed, '1'); assert.equal(again.button, '展开'); assert.equal(again.height, before.height);
    // 收起只靠 CSS 截断：卡片 DOM 里仍是全文
    result.domHasFullQuote = await client.eval("document.querySelector('.msg-overlay .turn-card.user .conversation-quote-text').textContent.includes('第 20 条')");
    assert.ok(result.domHasFullQuote);

    // 3) 现场引用 → 打字 → 回车发送
    await client.eval(`(() => { const c = [...document.querySelectorAll('.msg-overlay .turn-card:not(.user)')].find(x => x.textContent.includes('第 20 条') && !x.textContent.includes('引用自')); c.scrollIntoView({ block: 'center' }); c.querySelector('[data-action="quote"]').click(); })()`);
    await waitFor('quote chip', () => client.eval("document.querySelectorAll('.floating-input-box .fi-paste-chip[data-kind=\"quote\"]').length === 1"));
    await client.eval("document.querySelector('.floating-input-box').focus()");
    await client.send('Input.insertText', { text: '第 12 条再展开讲讲' });
    await settle(client);
    result.shots.chip = await shot(client, 'composer-chip-1440');
    await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await client.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', text: String.fromCharCode(13), windowsVirtualKeyCode: 13 });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor('sent card with fold', () => client.eval("[...document.querySelectorAll('.msg-overlay .turn-card.user')].some(c => c.textContent.includes('第 12 条再展开讲讲') && c.querySelector('.conversation-quote-toggle:not([open])'))"), 15000);
    await _waitMs(600); await settle(client);
    result.sentCard = await client.eval("(() => { const c = [...document.querySelectorAll('.msg-overlay .turn-card.user')].filter(c => c.textContent.includes('第 12 条再展开讲讲')).at(-1); c.scrollIntoView({ block: 'center' }); const f = c.querySelector('.conversation-quote-fold'); return { collapsed: f.querySelector('details').open ? '0' : '1', height: Math.round(f.querySelector('.conversation-quote-text').getBoundingClientRect().height), optimistic: c.dataset.optimistic || '' }; })()");
    await settle(client);
    result.shots.sent = await shot(client, 'sent-collapsed-1440');
    result.ok = true;
  } catch (error) {
    result.ok = false; result.error = error.stack || String(error);
    if (client) { try { result.shots.failure = await shot(client, 'failure'); } catch {} }
  } finally {
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    const file = path.join(ARTIFACT_DIR, `${SHOT_PREFIX}-result-${RUN_ID}.json`);
    fs.writeFileSync(file, JSON.stringify(result, null, 2), 'utf8');
    console.log(JSON.stringify({ ok: result.ok, file, error: result.error && result.error.split(NL)[0] }));
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
    if (!result.ok) process.exitCode = 1;
  }
}
main();
