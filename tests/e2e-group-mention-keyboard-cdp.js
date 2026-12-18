'use strict';

// Issue #16：群聊输入 @ 弹出成员列表后，能只用键盘选人。
// 隔离 Hub + 假 CLI + 休眠群聊（3 位成员）；点输入框、打字、方向键、空格、Tab、回车、Esc 都是 CDP 真实键盘输入。
// 核对：↑↓ 移动高亮、空格 / Tab / 回车 确认插入且不发送、Esc 关闭、继续打字过滤；列表关着时回车照常发送。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-gc-mention-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const ARTIFACT_DIR = process.env.HUB_E2E_ARTIFACT_DIR || path.join(TEMP_ROOT, 'artifacts');
const PREFIX = process.env.SHOT_PREFIX || '';
const MEETING_ID = 'meeting-mention-keys-e2e';
const MEMBERS = ['member-mention-a', 'member-mention-b', 'member-mention-c'];
const TITLES = ['方案组', '仿真组', '审查组'];

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}

async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await _waitMs(150);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ': ' + lastError.message : ''}`);
}

function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCliPath = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  fs.writeFileSync(fakeCliPath, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetInterval(() => {}, 60000);\n", 'utf8');
  for (const provider of ['claude', 'codex']) {
    fs.writeFileSync(path.join(FAKE_BIN_DIR, `${provider}.cmd`), `@echo off\r\n"${process.execPath}" "${fakeCliPath}" ${provider} %*\r\n`, 'utf8');
  }
  for (const dir of [WORK_DIR, CODEX_HOME, DATA_DIR, path.join(DATA_DIR, 'meetings')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    providers: {
      claude: { backend: 'subscription' },
      codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: CODEX_HOME }] },
    },
  }, null, 2), 'utf8');
  const now = Date.now();
  const claudeDir = path.join(TEMP_ROOT, 'claude-projects', 'gc-mention');
  fs.mkdirSync(claudeDir, { recursive: true });
  const sessions = MEMBERS.map((hubId, i) => {
    const sid = `8888888${i}-8888-4888-8888-88888888888${i}`;
    const file = path.join(claudeDir, `${sid}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-09-25T10:00:00Z', sessionId: sid, cwd: WORK_DIR, message: { role: 'user', content: '你好' } }) + '\n', 'utf8');
    return { schemaVersion: 1, hubId, kind: 'claude', title: TITLES[i], cwd: WORK_DIR, meetingId: MEETING_ID, ccSessionId: sid, transcriptPath: file, lastMessageTime: now - 60000, updatedAt: now - 60000 };
  });
  const meeting = {
    schemaVersion: 2, id: MEETING_ID, title: '键盘选成员', scene: 'general', mode: 'free', groupChat: true,
    groupMode: 'deliberation', workspace: WORK_DIR, workspaceLabel: '键盘选成员', createdAt: now - 60000, updatedAt: now - 60000,
    lastMessageTime: now - 60000, subSessions: MEMBERS, slotSpecs: MEMBERS.map(() => ({ kind: 'claude' })), participants: [0, 1, 2],
    _cursors: Object.fromEntries(MEMBERS.map(m => [m, 0])), _nextIdx: 0, _timeline: [],
  };
  fs.writeFileSync(path.join(DATA_DIR, 'meetings', `${MEETING_ID}.json`), JSON.stringify(meeting), 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({
    version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings: [meeting], sessions,
  }, null, 2), 'utf8');
}

async function clickSelector(client, selector) {
  // 改视口或悬停后，侧栏和标题可能还会移动。先定位鼠标，连续三次命中同一位置再按下。
  let previous, stable = 0;
  const box = await waitFor(`${selector} stable and clickable`, async () => {
    const point = await client.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || document.readyState !== 'complete' || document.fonts.status !== 'loaded') return null;
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return r.width && r.height && el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    if (!point) { previous = null; stable = 0; return null; }
    if (previous?.x !== point.x || previous?.y !== point.y) {
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      previous = point;
      stable = 0;
      return null;
    }
    return ++stable >= 3 ? point : null;
  }, 15000);
  await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

const KEYS = {
  ArrowDown: { code: 'ArrowDown', vk: 40 }, ArrowUp: { code: 'ArrowUp', vk: 38 }, Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9, text: '\t' }, Escape: { code: 'Escape', vk: 27 }, ' ': { code: 'Space', vk: 32, text: ' ' },
};
async function press(client, key) {
  const k = KEYS[key];
  const base = { key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  // 带文字的键走 keyDown（浏览器在默认行为里插入文字）；功能键走 rawKeyDown。
  await client.send('Input.dispatchKeyEvent', k.text ? { type: 'keyDown', ...base, text: k.text, unmodifiedText: k.text } : { type: 'rawKeyDown', ...base });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await _waitMs(150);
}
async function typeText(client, text) {
  for (const ch of text) {
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
  }
  await _waitMs(200);
}

const readState = client => client.eval(`(() => {
  const menu = document.getElementById('mr-gc-mention-menu');
  const open = !!menu && menu.style.display !== 'none' && !!menu.querySelector('.mr-gc-mention-item');
  const items = open ? [...menu.querySelectorAll('.mr-gc-mention-item')] : [];
  const active = items.find(b => b.classList.contains('active'));
  return { open, values: items.map(b => b.querySelector('.mr-gc-mention-value').textContent),
    active: active ? active.querySelector('.mr-gc-mention-value').textContent : null,
    activeVisible: active ? (() => { const r = active.getBoundingClientRect(), m = menu.getBoundingClientRect(); return r.top >= m.top - 1 && r.bottom <= m.bottom + 1; })() : null,
    text: readContenteditablePlainText(document.getElementById('mr-input-box')), sent: (window.__groupTurns || []).map(t => t.userInput) };
})()`);

async function clearBox(client) {
  await client.eval(`(() => { const b = document.getElementById('mr-input-box'); b.textContent = ''; b.focus(); b.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await _waitMs(150);
}

async function main() {
  writeFixtures();
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const result = { runId: RUN_ID, checks: [] };
  const ok = (label, value) => { result.checks.push((value ? 'PASS ' : 'FAIL ') + label); assert.ok(value, label); };
  const shot = async name => fs.writeFileSync(path.join(ARTIFACT_DIR, PREFIX + name), Buffer.from((await client.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  let hub = null;
  let client = null;
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'group-mention', windowMode: 'hidden',
      extraEnv: {
        [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`,
        HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0',
      },
    });
    await _waitMs(1000);
    client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('meeting in sidebar', () => client.eval(`!!document.querySelector('[data-meeting-id="${MEETING_ID}"]')`));
    // 短标题后面是成员展开键，正好可能落在整行中心。
    await clickSelector(client, `[data-meeting-id="${MEETING_ID}"] .sl-title`);
    await waitFor('group composer', () => client.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.getElementById('mr-input-box')`));
    await _waitMs(800);
    await client.eval(`(() => {
      const { ipcRenderer } = require('electron');
      window.__groupTurns = [];
      const original = ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke = (channel, payload, ...rest) => {
        if (channel === 'groupchat:turn') { window.__groupTurns.push(payload); return Promise.resolve({ ok: true, status: 'completed', turnNum: 1 }); }
        return original(channel, payload, ...rest);
      };
    })()`);
    await clickSelector(client, '#mr-input-box');

    // 1) 打 @ 弹出列表，↓ ↓ ↑ 移动高亮。
    await typeText(client, '请 @');
    let s = await readState(client);
    result.list = s.values;
    ok('打 @ 弹出成员列表：' + s.values.join(' '), s.open && s.values.length >= 4 && s.active === s.values[0]);
    await press(client, 'ArrowDown');
    s = await readState(client);
    ok('↓ 高亮移到第 2 项：' + s.active, s.active === result.list[1]);
    await press(client, 'ArrowDown');
    await press(client, 'ArrowDown');
    await press(client, 'ArrowUp');
    s = await readState(client);
    ok('↓↓↑ 后高亮在第 3 项且在可视范围内：' + s.active, s.active === result.list[2] && s.activeVisible);
    await shot('01-键盘移动高亮.png');
    // 2) 空格确认。
    await press(client, ' ');
    s = await readState(client);
    ok(`空格确认插入「${result.list[2]}」并关闭列表：${JSON.stringify(s.text)}`, !s.open && s.text === `请 ${result.list[2]} ` && s.sent.length === 0);
    // 3) 继续打字过滤 + 回车确认，不发送。
    await typeText(client, '和 @m');
    s = await readState(client);
    ok('输入 @m 只剩成员项（过滤生效）：' + s.values.join(' '), s.open && s.values.length >= 3 && s.values.every(v => /m/i.test(v)));
    await press(client, 'ArrowDown');
    const picked = (await readState(client)).active;
    await press(client, 'Enter');
    s = await readState(client);
    ok(`回车确认插入「${picked}」而不是发送：${JSON.stringify(s.text)}`, !s.open && s.text.endsWith(`和 ${picked} `) && s.sent.length === 0);
    await shot('02-回车确认插入不发送.png');
    // 4) Tab 确认。
    await typeText(client, '@');
    await press(client, 'Tab');
    s = await readState(client);
    ok('Tab 确认插入第一项：' + JSON.stringify(s.text), !s.open && s.text.endsWith(`${result.list[0]} `) && s.sent.length === 0);
    // 5) Esc 关闭，原文保留 @。
    await typeText(client, '@');
    await press(client, 'Escape');
    s = await readState(client);
    ok('Esc 关闭列表、原文不动：' + JSON.stringify(s.text), !s.open && s.text.endsWith('@') && s.sent.length === 0);
    // 返工 r1：词中间的 @（版本号、邮箱）不弹列表，按空格就是空格，原文不被改写；中文后紧跟 @ 照常弹出。
    for (const word of ['pkg@1', 'foo@a', 'user@c']) {
      await clearBox(client);
      await typeText(client, word);
      const mid = await readState(client);
      await press(client, ' ');
      s = await readState(client);
      ok(`词中 @「${word}」不弹列表、按空格保持原文：${JSON.stringify(s.text)}`, !mid.open && !s.open && s.text === word + ' ' && s.sent.length === 0);
    }
    await clearBox(client);
    await typeText(client, '请@');
    s = await readState(client);
    ok('中文后紧跟 @ 照常弹出列表', s.open && s.values.length >= 4);
    await press(client, 'Escape');
    // 6) 列表关着时回车照常发送。
    await clearBox(client);
    await typeText(client, '直接发送');
    await press(client, 'Enter');
    const turn = await waitFor('group turn dispatched by Enter', () => client.eval('window.__groupTurns && window.__groupTurns[0]'), 8000);
    ok('列表关着时回车照常发送：' + turn.userInput, turn.userInput === '直接发送');
    result.ok = true;
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    result.ok = false;
    result.error = error && error.stack || String(error);
    if (client) { try { await shot('fail.png'); } catch {} }
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(ARTIFACT_DIR, PREFIX + 'result.json'), JSON.stringify(result, null, 2), 'utf8');
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}

main();
