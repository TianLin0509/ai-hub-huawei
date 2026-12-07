'use strict';
// RSI r6 X3（#525 后续）：Token 账本「账号」表里 API 账号显示成内部编号「API·<编号>」，用户认不出是哪个账号。
// 修复：账本键保持「API·<编号>」（编号稳定，改名不拆历史），主进程 state 带 accountLabels，界面显示用户起的账号名。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { apiAccountLabels } = require('../core/token-usage/scanner');
const { TokenUsageService } = require('../core/token-usage/service');
const { tokenPageHtml } = require('../renderer/account-token-view');

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const put = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };
const ID = '3f1c2a7e-9b1d-4e55-8a0f-0123456789ab';

function hubFixture() {
  const hub = fs.mkdtempSync(path.join(os.tmpdir(), 'token-label-x3-'));
  const base = path.join(hub, 'cli-api-profiles', 'codex');
  // 两个连接版本：旧版本叫「旧名字」，新版本叫「DeepSeek 自用」；Key 是密文、不读
  put(path.join(base, ID, 'a'.repeat(64), 'connection.json'), { id: ID, kind: 'codex', label: '旧名字', encryptedApiKey: 'x' });
  const newer = path.join(base, ID, 'b'.repeat(64), 'connection.json');
  put(newer, { id: ID, kind: 'codex', label: 'DeepSeek 自用', encryptedApiKey: 'y' });
  const t = Date.now() / 1000; fs.utimesSync(newer, t + 10, t + 10);
  // 已从设置里删掉的账号：只剩连接版本目录，也认得名字
  put(path.join(base, 'gone1', 'c'.repeat(64), 'connection.json'), { id: 'gone1', kind: 'codex', label: '已删的账号' });
  return hub;
}

test('X3 apiAccountLabels：取最新连接版本的名字，设置里的当前名字优先，删掉的账号也认得', () => {
  const hub = hubFixture();
  assert.deepEqual(apiAccountLabels(hub), { ['API·' + ID]: 'DeepSeek 自用', 'API·gone1': '已删的账号' });
  fs.writeFileSync(path.join(hub, 'config.json'), '﻿' + JSON.stringify({ providers: { codex: { api_profiles: [{ id: ID, label: '改过的名字', apiKey: 'sk-secret' }] } } }));
  const labels = apiAccountLabels(hub);
  assert.equal(labels['API·' + ID], '改过的名字');
  assert.ok(!JSON.stringify(labels).includes('sk-secret'), '只带名字，不带 Key');
  assert.deepEqual(apiAccountLabels(''), {});
  fs.rmSync(hub, { recursive: true, force: true });
});

test('X3 账号表显示用户起的名字，不露「API·<编号>」；读不到名字时显示通用名', () => {
  const hub = hubFixture();
  const svc = new TokenUsageService({ dataDir: hub, homeDir: hub, runScan: async () => ({ days: {}, files: 0, errors: 0 }) });
  const today = new Date(); const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  svc.ledger.days[day] = [['codex', 'ds', 'API·' + ID, 100, 0, 0, 10], ['codex', 'ds', 'API·nolabel', 50, 0, 0, 5]];
  const state = svc.state();
  assert.equal(state.accountLabels['API·' + ID], 'DeepSeek 自用');
  const html = tokenPageHtml(state, { accountName: (_p, id) => id }, esc);
  assert.match(html, /DeepSeek 自用/);
  assert.doesNotMatch(html, /API·/, '页面上不出现内部编号');
  assert.match(html, /<td>API 账号<\/td>/);
  svc.dispose();
  fs.rmSync(hub, { recursive: true, force: true });
});
