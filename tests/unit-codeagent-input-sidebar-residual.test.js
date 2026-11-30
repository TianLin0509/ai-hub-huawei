'use strict';
// 2026-11-30 会议纪要报「codeagent-input-residual」：终端够宽时 CodeAgent 在输入框右边画会话信息栏
// （「│ … │     VERSION 1.2615.02.01」）。v5.6.156 起输入区按整块读、只去掉行尾竖线，右栏文字被当成没发出去的草稿，
// Ctrl+U 清不掉，每次发送都报残留。修法：框内正文只取左右竖线之间；多行草稿逐行清；会议发送遇残留自动重试，失败显示中文。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inputSnapshot, createCodeAgentInputGuard } = require('../core/codeagent-input-guard');
const { codeAgentInputState, codeAgentBoxRow } = require('../core/pty-prompt-submit');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

const REAL = require('./fixtures/codeagent-commands-opentui.json').final;
const withInput = text => REAL.map(line => line.replace('│ > /' + ' '.repeat(text.length - 1), '│ > ' + text));

test('real 160-column frame: the session side panel to the right of the box is not a draft', () => {
  const placeholder = withInput('Anything I can assist you with?');
  assert.ok(placeholder.some(line => /│\s+VERSION\s+1\.2615/.test(line)), 'fixture still has the side panel');
  assert.equal(codeAgentInputState(placeholder, ''), 'empty');
  assert.deepEqual(inputSnapshot(placeholder), { state: 'empty', text: '' });
  const blank = withInput(' ');
  assert.equal(codeAgentInputState(blank, ''), 'empty');
  assert.deepEqual(inputSnapshot(blank), { state: 'empty', text: '' });
});

const box = (rows, side = []) => [
  '  ╭──────────────────────────────────────────╮     SESSION 9126c82a',
  ...rows.map((row, i) => {
    const width = [...row].reduce((n, ch) => n + (/[一-鿿（）：，]/.test(ch) ? 2 : 1), 0);
    return `  │ ${row}${' '.repeat(Math.max(0, 41 - width))}│${side[i] ? '     ' + side[i] : ''}`;
  }),
  '  │ Auto (Cycle shift+tab) | GLM-5.2-WX-Auto  │     Update detected',
  '  ╰──────────────────────────────────────────╯',
];


// 替身输入框：Ctrl+U 只清光标所在行（光标在末尾），退格在空行上并回上一行行尾。
function fakeEditor(initial) {
  const editor = { rows: initial.slice(), keys: [] };
  editor.write = data => {
    editor.keys.push(data);
    for (const ch of data) {
      if (ch === '\x15') editor.rows[editor.rows.length - 1] = '';
      else if (ch === '\x7f') {
        const last = editor.rows.length - 1;
        if (editor.rows[last]) editor.rows[last] = editor.rows[last].slice(0, -1);
        else if (last > 0) editor.rows.pop();
      }
    }
  };
  editor.screen = () => box(['> ' + editor.rows[0], ...editor.rows.slice(1), ''], ['954-144f5bded888', 'VERSION   1.2615.02.01']);
  return editor;
}
function guardFor(editor, extra = {}) {
  const manager = { getSession: () => ({ id: 's1', kind: 'codeagent', status: 'running' }), sessions: new Map(), writeToSession: (_sid, data) => editor.write(data), emit() {} };
  let t = 0;
  return createCodeAgentInputGuard(manager, { openScreen: async () => ({ lines: async () => editor.screen(), dispose() {} }),
    sleep: async ms => { t += ms; }, now: () => t, diagnose: () => {}, ...extra });
}



test('preserveInput (team messages) still refuses a real draft and never writes keys', async () => {
  const editor = fakeEditor(['user unsent draft', 'second line']);
  editor.write = () => { throw new Error('must not write'); };
  const result = await guardFor(editor).check('s1', { preserveInput: true });
  assert.equal(result.ok, false);
  assert.equal(result.input?.text, 'user unsent draft\nsecond line');
});

function companion(t, deps = {}) {
  const base = path.join(__dirname, '../artifacts'); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'meeting-residual-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, {
    powerSaveBlocker: false, getSession: () => ({}), meetingAsr: { status: () => ({ ready: false }), close() {} }, ...deps,
  });
  m.tools = { start: async () => {}, bind() {}, close() {} }; t.after(() => m.close()); return m;
}
const residual = { ok: false, notSent: true, code: 'codeagent-input-residual', error: 'codeagent-input-residual', message: '终端输入框未能清空' };

test('meeting send retries a leftover input automatically and goes on once it is cleared', async t => {
  let calls = 0;
  const m = companion(t, { inputResidualRetryMs: 1, sendPrompt: async () => (++calls < 3 ? residual : { ok: true }) });
  const meeting = m.create(), job = m.newJob(meeting, 'understand', 'job'); meeting.job = job; m.save(meeting);
  await m.send(meeting.id, job, '整理纪要');
  assert.equal(calls, 3);
  assert.equal(m.load(meeting.id).job.state, 'running');
});

test('meeting send gives up after 3 retries with a Chinese reason and the in-place retry button, no error code', async t => {
  let calls = 0;
  const m = companion(t, { inputResidualRetryMs: 1, sendPrompt: async () => { calls++; return residual; } });
  const meeting = m.create(), job = m.newJob(meeting, 'understand', 'job'); meeting.job = job; m.save(meeting);
  const error = await m.send(meeting.id, job, '整理纪要').catch(e => e);
  assert.equal(calls, 4);
  assert.doesNotMatch(error.message, /codeagent-input-residual/);
  m.fail(meeting.id, error);
  const stage = m.understandingStage(m.load(meeting.id));
  assert.equal(stage.stage, 'error');
  assert.match(stage.text, /输入框/);
  assert.doesNotMatch(stage.text, /[a-z]+-[a-z]+-[a-z]+/);
  assert.deepEqual(stage.ops, ['understand']);
  // 旧数据里存下的英文码，经 fail() 也换成中文。
  m.fail(meeting.id, new Error('codeagent-input-residual'));
  assert.doesNotMatch(m.load(meeting.id).error, /codeagent-input-residual/);
});

// 经真实终端仿真（@xterm/headless，和发送前读屏用的同一个）画出来的帧：中文占两列、右栏在框外。
test('frame drawn through the headless terminal: Chinese draft kept, side panel dropped', async () => {
  const { Terminal } = require('@xterm/headless');
  const draw = rows => new Promise(resolve => {
    const t = new Terminal({ cols: 160, rows: 10, allowProposedApi: true }), at = (r, c, s) => `\x1b[${r};${c}H${s}`;
    let s = at(2, 2, '╭' + '─'.repeat(98) + '╮') + at(2, 107, 'SESSION 9126c82a');
    const side = ['954-144f5bded888', 'VERSION         1.2615.02.01'];
    rows.forEach((r, i) => { s += at(3 + i, 2, '│ ' + r) + at(3 + i, 101, '│') + (side[i] ? at(3 + i, 107, side[i]) : ''); });
    s += at(3 + rows.length, 2, '│ Auto (Cycle shift+tab) | GLM-5.2-WX-Auto') + at(3 + rows.length, 101, '│') + at(4 + rows.length, 2, '╰' + '─'.repeat(98) + '╯');
    t.write(s, () => { const b = t.buffer.active; resolve(Array.from({ length: t.rows }, (_, i) => b.getLine(b.baseY + i).translateToString(true))); t.dispose(); });
  });
  assert.deepEqual(inputSnapshot(await draw(['> Anything I can assist you with?', '', ''])), { state: 'empty', text: '' });
  assert.deepEqual(inputSnapshot(await draw(['> 你是会议伴侣，读取 input-3.txt', '只输出要修改的条目 │ 竖线', ''])),
    { state: 'nonempty', text: '你是会议伴侣，读取 input-3.txt\n只输出要修改的条目 │ 竖线' });
});
