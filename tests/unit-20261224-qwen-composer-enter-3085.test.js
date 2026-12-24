'use strict';
// #3085：千问（Qwen Code）终端会话里，从 Hub 输入框发的文字进了 qwen 的输入框，但没有按下回车，要进后台手按 Enter。
// 根因：qwen 不在「先粘贴、再单独回车」的名单（core/ai-kinds.js PASTE_SENSITIVE_KINDS）里，输入框发送走了「宿主 shell」直写，
// 一次写入「正文+\r」；Qwen Code 的 Ink 输入框（gemini-cli 一族）把同一块到达的多个字符当成粘贴，紧贴的 \r 成了换行，消息停在框里。
// 本测试走真实的 prompt-submit-handlers + 真实 group-chat-watcher 发送链路，终端另一头是按 Ink 输入框规则写的替身（绿区与本机都没装 qwen）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
// 发送拦下时会记一份启动阻塞日志：落到临时数据目录，不碰本机真实的 Hub 数据目录。
process.env.CLAUDE_HUB_DATA_DIR = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'qwen-3085-'));

const BP_START = '\x1b[200~';
const BP_END = '\x1b[201~';

// 替身：按 Ink 输入框（Qwen Code / gemini-cli 的 KeypressContext）对一次 stdin 读入的处理规则——
//   括号粘贴标记之间的内容整段进输入框（其中的 \r\n 都是换行）；
//   没有标记、但一次读入不止一个字符的块也当粘贴，块里的 \r 是换行，不是提交；
//   单独到达的 \r（一次读入只有它）才是按下回车：输入框非空就提交并清空。
function inkComposerStandIn() {
  const s = { input: '', submitted: [], pasteOpen: false, activity: 0, writes: [] };
  s.feed = chunk => {
    s.writes.push(chunk);
    s.activity += 1;
    if (!s.pasteOpen && chunk === '\r') {
      if (s.input.length) { s.submitted.push(s.input); s.input = ''; }
      return;
    }
    let rest = chunk;
    while (rest.length) {
      if (s.pasteOpen) {
        const end = rest.indexOf(BP_END);
        if (end < 0) { s.input += rest.replace(/\r\n?/g, '\n'); return; }
        s.input += rest.slice(0, end).replace(/\r\n?/g, '\n');
        s.pasteOpen = false;
        rest = rest.slice(end + BP_END.length);
        continue;
      }
      const start = rest.indexOf(BP_START);
      const plain = start < 0 ? rest : rest.slice(0, start);
      // 多字符块里的 \r：粘贴检测把它当换行（这正是 #3085 用户看到的现象）。单个 \r 已在上面处理。
      s.input += plain.replace(/\r\n?/g, '\n');
      if (start < 0) return;
      s.pasteOpen = true;
      rest = rest.slice(start + BP_START.length);
    }
  };
  return s;
}

function harness() {
  const box = inkComposerStandIn();
  const manager = new EventEmitter();
  const session = { id: 'q1', kind: 'qwen', cwd: process.cwd(), createdAt: Date.now() - 10 * 60 * 1000, channel: 'pty' };
  Object.assign(manager, {
    getSession: id => (id === 'q1' ? session : null),
    writeToSession: (_id, data) => box.feed(String(data)),
    // 画面：qwen 就绪后的输入框底栏（core/group-chat-cli-ready-detector.js 的 qwen 规则认这一行）。
    getSessionBuffer: () => box.screen || `➜ D:/work · qwen3-coder\n> ${box.input.split('\n').pop()}\n`,
    getGroupChatReady: () => true,
    setGroupChatReady() {},
    getGroupChatLastActivity: () => box.activity,
    // 规则注入：终端千问没有「已提交」回报，不能经它（每条都会重发整份规则）。记下有没有被调用。
    memoryService: {
      withHubRules: (sid, p, k, o, send) => { box.ruleCalls = (box.ruleCalls || 0) + 1; return send('<ai-hub-rules>规则</ai-hub-rules>\n\n' + p); },
      withWorkspaceRules: (sid, p, k, o, send) => { box.ruleCalls = (box.ruleCalls || 0) + 1; return send(p); },
    },
  });
  const watcher = require('../core/group-chat-watcher');
  watcher.init({ sessionManager: manager, cliReadyDetector: require('../core/group-chat-cli-ready-detector') });
  const handlers = new Map();
  const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers.js');
  const reg = registerPromptSubmitIpc({ handle: (n, fn) => handlers.set(n, fn) }, {
    sessionManager: manager, transcriptTap: new EventEmitter(), sendToRenderer() {}, logger: { warn() {}, info() {}, log() {} },
    commandTranscriptStore: { begin: () => ({ duplicate: false }), finish() {}, discard() {} },
  });
  const send = (text, n) => handlers.get('session:send-prompt')(null, { sessionId: 'q1', text, clientSubmissionId: 'c' + n, fromComposer: true });
  return { box, send, dispose: () => reg.dispose?.() };
}

test('qwen 在「先粘贴、再单独回车」名单里（以前不在，输入框发送走了宿主 shell 直写）', () => {
  const kinds = require('../core/ai-kinds');
  assert.equal(kinds.isPasteSensitive('qwen'), true);
  assert.equal(kinds.isPasteSensitive('qwen-resume'), true);
});

test('#3085 替身自检：旧写法（正文+回车一次写入）停在输入框，括号粘贴后单独回车才提交', () => {
  const old = inkComposerStandIn();
  old.feed('帮我看下这个报错\r');
  assert.deepEqual(old.submitted, [], '一次写入「正文+\\r」：回车被当成粘贴里的换行');
  assert.equal(old.input, '帮我看下这个报错\n');
  const ok = inkComposerStandIn();
  ok.feed(BP_START + '帮我看下这个报错' + BP_END);
  ok.feed('\r');
  assert.deepEqual(ok.submitted, ['帮我看下这个报错']);
});

test('#3085 输入框连发三条（短句、第二条、带换行的长文）：每条都提交，内容逐字一致，回车单独写', { timeout: 60000 }, async t => {
  const h = harness();
  t.after(h.dispose);
  const long = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行：把 core/foo.js 里第 ${i * 7} 行的空指针判断补上，并跑一遍单测。`).join('\n');
  const prompts = ['帮我看下这个报错', '再把测试跑一遍', long];
  for (let i = 0; i < prompts.length; i += 1) {
    const before = h.box.writes.length;
    const got = await h.send(prompts[i], i);
    assert.notEqual(got.mode, 'plain-shell', `第 ${i + 1} 条不能走宿主 shell 直写`);
    assert.equal(got.ok, true, `第 ${i + 1} 条发送结果：${JSON.stringify(got)}`);
    assert.equal(h.box.submitted.length, i + 1, `第 ${i + 1} 条没有提交，输入框里还剩：${JSON.stringify(h.box.input.slice(0, 80))}`);
    assert.equal(h.box.submitted[i], prompts[i], `第 ${i + 1} 条提交的内容和原文不一致`);
    const writes = h.box.writes.slice(before);
    assert.ok(writes.some(w => w.includes(BP_START)), '正文用括号粘贴包裹');
    assert.ok(writes.includes('\r'), '回车单独写一次');
    assert.ok(!writes.some(w => w !== '\r' && /\r$/.test(w) && !w.endsWith(BP_END)), '没有「正文紧贴回车」的写入');
    assert.equal(h.box.input, '', '提交后输入框是空的');
    assert.equal(got.receipt, undefined, '终端千问不建消息回执（等不到确认，会每条都报「可能没收到」）');
    assert.equal(h.box.ruleCalls || 0, 0, '终端千问不经规则注入（等不到送达确认，会每条重发整份规则）');
  }
});

test('#3085 千问启动时的目录信任 / 登录方式框算「在等选择」：首条超时照发前会拦下，不替用户回车选默认项', () => {
  const d = require('../core/group-chat-cli-ready-detector');
  assert.equal(d.isChoiceDialogVisible('qwen', 'Do you trust this folder?\n> 1. Trust folder\n  2. Don\'t trust'), true);
  assert.equal(d.isChoiceDialogVisible('qwen', 'How would you like to authenticate for this project?\n> Qwen OAuth'), true);
  assert.equal(d.isChoiceDialogVisible('qwen', 'Do you trust this folder?\n...\n➜ D:/work · qwen3-coder\n> 输入您的消息'), false, '信任框之后已经画出输入框：不算在等');
});

test('#3085 开了 10 分钟的千问终端停在目录信任 / 登录方式框：输入框发送不写终端、退回草稿（不替用户回车选默认项）', { timeout: 30000 }, async t => {
  const h = harness();
  t.after(h.dispose);
  for (const screen of ['Do you trust this folder?\n> 1. Trust folder\n  2. Don\'t trust\n', 'How would you like to authenticate for this project?\n> 1. Qwen OAuth\n']) {
    h.box.screen = screen;
    const before = h.box.writes.length;
    const got = await h.send('帮我看下这个报错', screen.length);
    assert.equal(got.notSent, true, JSON.stringify(got));
    assert.equal(h.box.writes.length, before, '终端零写入');
  }
});
