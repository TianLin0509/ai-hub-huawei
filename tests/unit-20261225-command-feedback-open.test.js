'use strict';
// 「没确认执行」提示旁的「打开终端」按钮：有动作才显示，点了执行；下一条提示没有动作时收起。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCodexCommandFeedback } = require('../renderer/codex-command-feedback');

function fakeDoc() {
  const all = [];
  const createElement = tag => { const el = { tag, children: [], hidden: false, textContent: '', setAttribute() {}, addEventListener() {}, append(...x) { this.children.push(...x); }, classList: { toggle(name, on) { el[name] = on; } } }; all.push(el); return el; };
  return { all, createElement };
}
test('没确认执行：标题如实写，按钮点了打开终端；普通结果不显示按钮', () => {
  const doc = fakeDoc(), feedback = createCodexCommandFeedback(doc, { append() {} }); let opened = 0;
  const title = doc.all.find(x => x.tag === 'strong'), open = doc.all.find(x => x.className === 'codex-command-feedback-open');
  feedback.show('/welink', '没确认 /welink 是否执行，请到后台看一眼', false, true, { label: '打开终端', onClick: () => { opened += 1; } });
  assert.match(title.textContent, /没确认执行/); assert.doesNotMatch(title.textContent, /命令结果/);
  assert.equal(open.hidden, false); assert.equal(open.textContent, '打开终端'); open.onclick(); assert.equal(opened, 1);
  feedback.show('/about', '已在后台终端代你输入'); assert.equal(open.hidden, true); assert.equal(open.onclick, null); assert.match(title.textContent, /命令结果/);
});
test('界面接线：没确认、有草稿、没打进去三种都带按钮；没发出时收起命令列表，不盖住说明', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(source, /result\?\.unconfirmed \|\| \['terminal-draft', 'terminal-not-submitted', 'codeagent-command-not-typed'\]/);
  assert.match(source, /'codeagent-command-not-typed'\) \{ setTimeout\(\(\) => bar\._codeagentSkills\?\.close\(\), 0\); return; \}/);
  assert.match(source, /failed && \(result\?\.notSent \|\| \['lite-unknown-command'/);
});
