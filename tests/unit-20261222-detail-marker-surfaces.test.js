'use strict';
// 长回答里的分界标记 <!-- hub:detail --> 只给会话卡片用。凡是把回复原文显示、播报或转述出去的地方都不能露出它。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const MARK = '<!-- hub:detail -->';
const REPLY = `结论：两个模块都已接通。\n\n${MARK}\n\n| 模块 | 状态 |\n|---|---|\n| 导出 | 正常 |`;
const CLEAN = '结论：两个模块都已接通。\n\n| 模块 | 状态 |\n|---|---|\n| 导出 | 正常 |';
const none = (value, where) => assert.doesNotMatch(typeof value === 'string' ? value : JSON.stringify(value), /hub:detail/, where);

test('后台读到的最终回复（hub 命令、盯会话、公司助理、同事分身共用）不带标记，代码里的示例保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-marker-'));
  try {
    const id = '11111111-2222-4333-8444-555555555555', file = path.join(dir, id + '.jsonl');
    const row = (uuid, text) => JSON.stringify({ type: 'assistant', uuid, sessionId: id, timestamp: '2026-12-22T05:00:00.000Z',
      message: { id: 'msg_' + uuid, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    const sample = '写法示例：\n\n```\n' + MARK + '\n```';
    fs.writeFileSync(file, row('a1', REPLY) + '\n' + row('a2', sample) + '\n');
    const { LiveHistory } = require('../core/hub-assistant/live-history');
    const meta = { id: 'hub-1', kind: 'claude', ccSessionId: id, transcriptPath: file };
    const out = new LiveHistory().read(meta);
    assert.equal(out.available, true, JSON.stringify(out));
    assert.deepEqual(out.records.map(r => r.text), [CLEAN, sample]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const native = { readTranscript: () => [{ role: 'assistant', stopReason: 'completed', text: REPLY }] };
  const { read } = require('../core/feature-agent-finals');
  assert.equal(read({ id: 'x', kind: 'codeagent' }, { getNativeSession: () => native }, null)[0].text, CLEAN);
});

test('桌面小卡、桌宠气泡不带标记', async () => {
  const { normalizeDesktopNotificationPayload } = require('../main/desktop-notification-controller');
  none(normalizeDesktopNotificationPayload({ sessionId: 's', title: 't', body: REPLY }).body, '桌面小卡');
  const { SpeechQueue } = require('../core/hub-pet/state');
  const queue = new SpeechQueue();
  queue.push({ id: 'n1', kind: 'answer', title: '助理答好了', text: REPLY, notify: true });
  none(queue.pending.concat(queue.current || [], queue.dots), '桌宠');
  assert.ok(JSON.stringify(queue.pending.concat(queue.current || [], queue.dots)).includes('两个模块都已接通'));
});

test('手机上的会话卡片和助理回答不带标记；用户自己发的原样保留', async () => {
  const { cardOf } = require('../core/hub-phone/session-chat');
  assert.equal(cardOf({ id: '1', role: 'assistant', text: REPLY }).text, CLEAN);
  assert.equal(cardOf({ id: '2', role: 'user', text: REPLY }).text, REPLY);
  const { PhoneChannel } = require('../core/hub-phone/channel');
  const sent = [];
  await PhoneChannel.prototype.reply.call({ imageRoots: [], renderHtml: null, emit: (id, value) => sent.push(value) }, 'a', REPLY);
  assert.equal(sent[0].text, CLEAN);
});

test('搜索结果和给别的会话引用的聊天记录不带标记', () => {
  const { docsFromTurns } = require('../core/session-search-sources');
  const docs = docsFromTurns([{ id: 'u', role: 'user', text: '进展如何' }, { id: 'a', role: 'assistant', text: REPLY }], '标题', 'claude');
  assert.equal(docs.find(d => d.scope === 'assistant').text, CLEAN);
  const { renderTranscriptMarkdown } = require('../core/session-transcript-md');
  none(renderTranscriptMarkdown({ session: { title: 't' }, docs: [{ scope: 'assistant', text: REPLY, ordinal: 1 }] }), '聊天记录 md');
});

test('群聊、助理页、分身页共用的 Markdown 渲染不显示标记，其他原始 HTML 仍原样显示', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const block = src.match(/\nmarked\.use\(\{\n  renderer: \{\n    html\(token\) \{[\s\S]*?\n\}\);\n/);
  assert.ok(block, '找到全局 Markdown 配置');
  const { Marked } = require('marked');
  const md = new Marked();
  new Function('marked', block[0])(md);
  none(md.parse(REPLY), '群聊气泡');
  assert.match(md.parse(REPLY), /<table>/);
  assert.match(md.parse('```\n' + MARK + '\n```'), /hub:detail/, '代码里的示例照常显示');
  assert.match(md.parse('<div>x</div>'), /&lt;div&gt;/);
});

test('复制最近回答的接口不带标记，没有回答时仍返回空', async () => {
  const handlers = {};
  const texts = { a: REPLY, b: null };
  require('../main/ipc/transcript-handlers').registerTranscriptIpc({ handle: (name, fn) => { handlers[name] = fn; } },
    { sessionManager: { on() {}, getSession: () => null }, transcriptTap: { getLastAssistantText: id => texts[id] } });
  assert.equal(await handlers['get-last-assistant-text'](null, 'a'), CLEAN);
  assert.equal(await handlers['get-last-assistant-text'](null, 'b'), null);
});
