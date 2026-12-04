'use strict';
// Issue #143：Hermes 会话能被引用——记录在 Hub 的 ACP 历史库、会话搜索不收，引用时现场读卡片写成 md；
// 还没答完一轮时如实说「还没有完成的对话」，读失败时说读取失败；其他会话照旧走会话搜索。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerSessionReferenceIpc } = require('../main/ipc/session-reference-handlers');
const { renderAcpReferenceMarkdown, hasConversation } = require('../core/acp-reference-md');

const cards = [
  { role: 'user', text: '帮我看看 #标题 这个问题', ts: Date.UTC(2026, 11, 5, 12, 0) },
  { role: 'assistant', text: '## 结论\n可以这样改', ts: Date.UTC(2026, 11, 5, 12, 1), toolCalls: [{ name: 'read_file' }] },
];

function setup({ sessions, readAcpTranscript, searchService }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-hermes-'));
  const handlers = {};
  const resolved = [];
  registerSessionReferenceIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    getSearchSnapshot: () => ({ sessions, meetings: [] }),
    getTranscriptDir: () => dir,
    getHubDataDir: () => dir,
    readAcpTranscript,
    searchService: searchService || null,
    onResolved: (file, id) => resolved.push([file, id]),
    logger: { warn() {} },
  });
  const resolve = sessionId => handlers['session-reference:resolve'](null, { sessionId });
  return { dir, resolve, resolved, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('卡片写成 md：用户 / Hermes 分段，标题行转义，工具一行摘要', () => {
  const md = renderAcpReferenceMarkdown(cards, { title: 'Hermes 试用', kindLabel: 'Hermes', hubSessionId: 'h1', cwd: 'X:/w' });
  assert.match(md, /^# Hermes 试用/);
  assert.match(md, /## 我 · /);
  assert.match(md, /## Hermes · /);
  assert.match(md, /\\## 结论/, '正文里的标题行不打乱分段');
  assert.match(md, /> 工具 · read_file/);
  assert.equal(hasConversation(cards), true);
  assert.equal(hasConversation([cards[0]]), false, '只有提问、没有回答不算');
});

test('Hermes 会话：两轮对话后能引用，不走会话搜索', async () => {
  let searched = false;
  const s = setup({
    sessions: [{ hubId: 'herm-1', kind: 'hermes', title: 'Hermes 会话', cwd: 'X:/w' }],
    readAcpTranscript: async (session, id) => { assert.equal(id, 'herm-1'); return [...cards, ...cards]; },
    searchService: { transcriptFor: async () => { searched = true; return null; } },
  });
  try {
    const r = await s.resolve('herm-1');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.path, path.join(s.dir, 'acp-herm-1.md'));
    assert.match(fs.readFileSync(r.path, 'utf8'), /可以这样改/);
    assert.equal(searched, false);
    assert.deepEqual(s.resolved, [[r.path, 'herm-1']], '交接跟人走能认出来源会话');
  } finally { s.cleanup(); }
});

test('Hermes 会话还没答完一轮 / 读失败：如实提示，不说「还没有聊天记录」', async () => {
  const empty = setup({ sessions: [{ hubId: 'herm-2', kind: 'hermes-resume' }], readAcpTranscript: async () => [cards[0]] });
  try {
    const r = await empty.resolve('herm-2');
    assert.equal(r.ok, false);
    assert.match(r.message, /Hermes 会话还没有完成的对话/);
    assert.doesNotMatch(r.message, /来源需被会话搜索支持/);
  } finally { empty.cleanup(); }
  const broken = setup({ sessions: [{ hubId: 'herm-3', kind: 'hermes' }], readAcpTranscript: async () => { throw new Error('database is locked'); } });
  try {
    const r = await broken.resolve('herm-3');
    assert.equal(r.ok, false);
    assert.match(r.message, /读取 Hermes 会话记录失败：记录库正被占用/);
  } finally { broken.cleanup(); }
});

test('休眠 Hermes 会话读不到历史库：说「读不到记录」并写原因，和「还没答完」分开', async () => {
  const noCwd = setup({ sessions: [{ hubId: 'herm-4', kind: 'hermes' }], readAcpTranscript: undefined });
  try {
    const r = await noCwd.resolve('herm-4');
    assert.equal(r.ok, false);
    assert.match(r.message, /读不到这个 Hermes 会话的记录（会话没有记下工作目录）/);
  } finally { noCwd.cleanup(); }
  const missing = setup({ sessions: [{ hubId: 'herm-5', kind: 'hermes', cwd: 'X:/w' }], readAcpTranscript: async () => null });
  try {
    const r = await missing.resolve('herm-5');
    assert.match(r.message, /读不到这个 Hermes 会话的记录（历史库里没有这个会话/);
    assert.doesNotMatch(r.message, /还没有完成的对话/);
  } finally { missing.cleanup(); }
});

test('其他会话照旧走会话搜索', async () => {
  let read = false;
  const s = setup({
    sessions: [{ hubId: 'cl-1', kind: 'claude' }],
    readAcpTranscript: async () => { read = true; return cards; },
    searchService: { transcriptFor: async () => null },
  });
  try {
    const r = await s.resolve('cl-1');
    assert.equal(r.ok, false);
    assert.match(r.message, /还没有可读取的聊天记录/);
    assert.equal(read, false);
  } finally { s.cleanup(); }
});

test('端到端（默认读法）：Hermes 会话写进 ACP 历史库后，引用读出两轮对话', async () => {
  const { AcpSession } = require('../core/acp-session');
  const s = setup({ sessions: [], readAcpTranscript: undefined });
  try {
    const cwd = path.join(s.dir, 'work');
    fs.mkdirSync(cwd);
    const live = new AcpSession({ id: 'herm-real', kind: 'hermes', cwd, profileId: 'hermes:default', storeDir: path.join(s.dir, 'acp-history'), launch: {} });
    live.threadId = 'sid-real';
    for (const [n, q, a] of [[1, '第一问', '第一答'], [2, '第二问', '第二答']]) {
      live.history.set(`t${n}`, { id: `t${n}`, status: 'completed', items: [
        { id: `t${n}:user`, type: 'userMessage', content: [{ type: 'text', text: q }] },
        { id: `a${n}`, type: 'agentMessage', text: a }] });
    }
    live.persist();
    live._historyStore?.close();
    const handlers = {};
    registerSessionReferenceIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
      getSearchSnapshot: () => ({ sessions: [{ hubId: 'herm-real', kind: 'hermes-resume', title: '两轮', cwd, acpProfileId: 'hermes:default' }], meetings: [] }),
      getTranscriptDir: () => s.dir, getHubDataDir: () => s.dir, logger: { warn() {} },
    });
    const r = await handlers['session-reference:resolve'](null, { sessionId: 'herm-real' });
    assert.equal(r.ok, true, JSON.stringify(r));
    const md = fs.readFileSync(r.path, 'utf8');
    for (const t of ['第一问', '第一答', '第二问', '第二答']) assert.match(md, new RegExp(t));
  } finally { s.cleanup(); }
});
