'use strict';
// 网页圆桌「交给 CodeAgent」（core/web-roundtable/codeagent-handoff.js，2026-12-13）：
// 材料拼装（多成员、跳过的成员、讨论轮与追问轮、不截断）、超长写成文件（文件名带日期、圆桌标识与随机短标识，独占创建不覆盖，只留最近 50 份）、
// 按钮状态流转（交给 CodeAgent → 正在打开… → 回到原样；失败停在一句原因 + 重试；进行中不重复执行），以及界面接线。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildMaterial, prepareHandoff, newSessionOptions, createHandoffRunner, buttonView, INLINE_LIMIT, KEEP_FILES, DIR_NAME, LABELS, LOCAL_ONLY_NOTE } = require('../core/web-roundtable/codeagent-handoff');

const ROOT = path.resolve(__dirname, '..');
const NAMES = { a: 'DeepSeek', b: 'ChatGPT', c: 'Kimi' };
const memberName = id => NAMES[id] || id;
function makeTable() {
  return {
    id: 'wrt-test1', title: '调度增益',
    rounds: [{
      id: 'r1', kind: 'ask', kindName: '同题提问', prompt: '如何评估 MIMO 调度的增益？',
      jobs: [
        { id: 'j1', member: 'a', status: 'done', statusText: '已完成', text: '## 结论\n\nDeepSeek 的完整回答' },
        { id: 'j2', member: 'b', status: 'done', statusText: '已完成', text: 'ChatGPT 的完整回答\n\n- 要点一\n- 要点二\n' },
        { id: 'j3', member: 'c', status: 'skipped', statusText: '已跳过', text: '' },
      ],
    }],
  };
}
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('材料：第一行说明来源，接着原问题和各成员完整回答（成员名作小标题），跳过的成员不放正文、末尾列出', () => {
  const table = makeTable();
  const m = buildMaterial({ table, round: table.rounds[0], memberName });
  const lines = m.text.split('\n');
  assert.equal(lines[0], '以下是网页圆桌「调度增益」第 1 轮的讨论材料，供参考：');
  assert.ok(m.text.includes('本轮方式：同题提问'));
  assert.ok(m.text.includes('## 原问题\n\n如何评估 MIMO 调度的增益？'));
  assert.ok(m.text.includes('## DeepSeek\n\n## 结论\n\nDeepSeek 的完整回答'));
  assert.ok(m.text.includes('## ChatGPT\n\nChatGPT 的完整回答\n\n- 要点一\n- 要点二'));
  assert.ok(!m.text.includes('## Kimi'));
  assert.ok(!m.text.includes('本轮提问'), '第一轮的问题就是原问题，不重复');
  assert.equal(lines.filter(Boolean).at(-1), '本轮没有完整回答：Kimi（已跳过）');
  assert.equal(m.roundNo, 1);
  assert.equal(m.answers, 2);
});

test('材料：回答按 Markdown 原文放入，不截断', () => {
  const table = makeTable();
  const long = '长回答。'.repeat(6000) + '\n\n```js\nconsole.log(1);\n```';
  table.rounds[0].jobs[0].text = long;
  const m = buildMaterial({ table, round: table.rounds[0], memberName });
  assert.ok(m.text.includes(long));
});

test('材料：讨论轮带原问题与本轮补充要求，追问轮带本轮提问；标题缺省时写「未命名圆桌」', () => {
  const table = makeTable();
  table.title = '';
  table.rounds.push({ id: 'r2', kind: 'discuss', kindName: '观点讨论 · 互挑错', prompt: '请重点看边界条件', jobs: [
    { id: 'k1', member: 'a', status: 'done', text: '互评意见 A' },
    { id: 'k2', member: 'b', status: 'error', statusText: '需要处理', text: '', error: '该网页尚未登录。' },
  ] });
  table.rounds.push({ id: 'r3', kind: 'ask', kindName: '同题提问', prompt: '再算一下 4T4R 的情况', jobs: [
    { id: 'm1', member: 'b', status: 'done', text: '4T4R 的回答' },
  ] });
  const second = buildMaterial({ table, round: table.rounds[1], memberName }).text;
  assert.ok(second.startsWith('以下是网页圆桌「未命名圆桌」第 2 轮的讨论材料，供参考：\n'));
  assert.ok(second.includes('本轮方式：观点讨论 · 互挑错'));
  assert.ok(second.includes('## 原问题\n\n如何评估 MIMO 调度的增益？'));
  assert.ok(second.includes('## 本轮补充要求\n\n请重点看边界条件'));
  assert.ok(second.includes('本轮没有完整回答：ChatGPT（需要处理）'));
  const third = buildMaterial({ table, round: table.rounds[2], memberName }).text;
  assert.ok(third.includes('第 3 轮'));
  assert.ok(third.includes('## 本轮提问\n\n再算一下 4T4R 的情况'));
});

test('材料：本轮没有完整回答、或轮次不在这场圆桌里时，给一句人话原因', () => {
  const table = makeTable();
  for (const job of table.rounds[0].jobs) { job.status = 'error'; job.text = ''; }
  assert.throws(() => buildMaterial({ table, round: table.rounds[0], memberName }), /本轮还没有完整回答，等成员答完再交给 CodeAgent/);
  assert.throws(() => buildMaterial({ table, round: { id: 'gone', jobs: [] }, memberName }), /找不到这一轮的记录/);
});

test('不长时整段材料放进输入框，不写文件', async t => {
  const dataDir = tmp(t);
  const table = makeTable();
  const r = await prepareHandoff({ table, round: table.rounds[0], memberName, dataDir });
  assert.equal(r.file, '');
  assert.equal(r.localOnly, '', '整段放进输入框：本机、远程会话都能用');
  assert.equal(r.draft, buildMaterial({ table, round: table.rounds[0], memberName }).text);
  assert.equal(fs.existsSync(path.join(dataDir, DIR_NAME)), false);
  assert.deepEqual(newSessionOptions(r), { kind: 'codeagent', handoffDraft: r.draft });
});

test('超长时写成 Markdown 文件（文件名带日期与圆桌标识），输入框只放「请先阅读 <文件>，……」', async t => {
  const dataDir = tmp(t);
  const table = makeTable();
  table.rounds[0].jobs[1].text = '很长的回答。'.repeat(Math.ceil(INLINE_LIMIT / 6) + 10);
  const material = buildMaterial({ table, round: table.rounds[0], memberName }).text;
  assert.ok(material.length > INLINE_LIMIT);
  const r = await prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, now: new Date(2026, 11, 13, 20, 30, 5), randomId: () => 'a1b2c3' });
  assert.equal(r.file, path.join(dataDir, DIR_NAME, '20261213-203005-wrt-test1-r1-a1b2c3.md'));
  assert.equal(fs.readFileSync(r.file, 'utf8'), material);
  assert.equal(r.draft, `请先阅读 ${r.file}，其中是网页圆桌「调度增益」第 1 轮的讨论材料（原问题与各成员的完整回答，共 ${material.length} 字），供参考。`);
  assert.equal(r.chars, material.length);
  // 本机文件远程 CodeAgent 读不到：这次只能交给本机会话（审查第 2 项），说明原因与替代做法
  assert.equal(r.localOnly, LOCAL_ONLY_NOTE);
  assert.match(LOCAL_ONLY_NOTE, /远程运行的 CodeAgent 读不到本机文件，这次只能在本机运行/);
  assert.deepEqual(newSessionOptions(r), { kind: 'codeagent', handoffDraft: r.draft, handoffLocalOnly: LOCAL_ONLY_NOTE });
});

test('保留规则：本功能目录只留最近 50 份（新旧两种文件名都算），别的文件不动；写不进去时说清原因', async t => {
  const dataDir = tmp(t);
  const dir = path.join(dataDir, DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  // 旧版文件名不带短标识、新版带：都按时间先后清理
  for (let i = 0; i < KEEP_FILES + 5; i += 1) {
    const name = i % 2 ? `20261201-0000${String(i).padStart(2, '0')}-wrt-old-r1.md` : `20261201-0000${String(i).padStart(2, '0')}-wrt-old-r1-0f0f0${i % 10}.md`;
    fs.writeFileSync(path.join(dir, name), 'old');
  }
  fs.writeFileSync(path.join(dir, '说明.txt'), 'keep');
  fs.writeFileSync(path.join(dir, '20261201-000000-wrt-old-r1-notes.md'), 'keep');
  const table = makeTable();
  const r = await prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, limit: 10, now: new Date(2026, 11, 13, 8, 0, 0) });
  const left = fs.readdirSync(dir).filter(name => name.endsWith('.md') && !name.endsWith('-notes.md')).sort();
  assert.equal(left.length, KEEP_FILES);
  assert.ok(left.includes(path.basename(r.file)));
  assert.ok(!left.includes('20261201-000000-wrt-old-r1-0f0f00.md'), '最旧的被清掉');
  assert.ok(!left.includes('20261201-000001-wrt-old-r1.md'), '旧版文件名同样清理');
  assert.ok(fs.existsSync(path.join(dir, '说明.txt')));
  assert.ok(fs.existsSync(path.join(dir, '20261201-000000-wrt-old-r1-notes.md')), '不是本功能起的名字不动');

  const failing = { mkdir: async () => {}, writeFile: async () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }, readdir: async () => [], unlink: async () => {} };
  await assert.rejects(prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, limit: 10, fsp: failing }), /材料较长，需要存成文件，但没能写入（磁盘空间不足）/);
});

test('同一秒重复交接同一轮：各写各的文件（随机短标识），先前草稿指向的文件内容不变（审查第 5 项）', async t => {
  const dataDir = tmp(t);
  const table = makeTable();
  table.rounds[0].jobs[1].text = '第一版回答。'.repeat(20);
  const now = new Date(2026, 11, 13, 20, 30, 5);
  const first = await prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, now, limit: 10 });
  const firstText = fs.readFileSync(first.file, 'utf8');
  table.rounds[0].jobs[1].text = '成员又补了一段。'.repeat(20);
  const second = await prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, now, limit: 10 });
  assert.notEqual(second.file, first.file);
  assert.match(path.basename(first.file), /^20261213-203005-wrt-test1-r1-[0-9a-f]{6}\.md$/);
  assert.match(path.basename(second.file), /^20261213-203005-wrt-test1-r1-[0-9a-f]{6}\.md$/);
  assert.equal(fs.readFileSync(first.file, 'utf8'), firstText, '先前的文件没被覆盖');
  assert.ok(fs.readFileSync(second.file, 'utf8').includes('成员又补了一段。'));
});

test('独占创建：短标识撞上已有文件就换一个重来，不覆盖；一直撞名说清原因', async t => {
  const dataDir = tmp(t);
  const dir = path.join(dataDir, DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  const taken = path.join(dir, '20261213-203005-wrt-test1-r1-aaaaaa.md');
  fs.writeFileSync(taken, '别的交接材料');
  const table = makeTable();
  const ids = ['aaaaaa', 'bbbbbb'];
  const r = await prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, limit: 10, now: new Date(2026, 11, 13, 20, 30, 5), randomId: () => ids.shift() });
  assert.equal(path.basename(r.file), '20261213-203005-wrt-test1-r1-bbbbbb.md');
  assert.equal(fs.readFileSync(taken, 'utf8'), '别的交接材料');
  await assert.rejects(prepareHandoff({ table, round: table.rounds[0], memberName, dataDir, limit: 10, now: new Date(2026, 11, 13, 20, 30, 5), randomId: () => 'aaaaaa' }),
    /材料较长，需要存成文件，但没能写入（EEXIST）/);
  assert.equal(fs.readFileSync(taken, 'utf8'), '别的交接材料');
});

test('按钮状态：交给 CodeAgent → 正在打开…（禁用）→ 成功回到原样；进行中再点不重复执行', async () => {
  const seen = [];
  let release, prepared = 0, opened = null;
  const gate = new Promise(resolve => { release = resolve; });
  const runner = createHandoffRunner({
    prepare: async input => { prepared += 1; return { draft: '材料 ' + input.n, file: '' }; },
    open: async p => { opened = p.draft; await gate; },
    onChange: s => seen.push({ ...s, view: buttonView(s, 'r1') }),
  });
  assert.deepEqual(buttonView(runner.state(), 'r1'), { label: LABELS.idle, disabled: false, error: '' });
  const first = runner.run('r1', { n: 1 });
  assert.deepEqual(seen[0].view, { label: '正在打开…', disabled: true, error: '' }, '点下立刻变「正在打开…」');
  assert.deepEqual(await runner.run('r1', { n: 2 }), { ok: false, busy: true });
  assert.deepEqual(await runner.run('r2', { n: 3 }), { ok: false, busy: true });
  release();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(opened, '材料 1');
  assert.equal(prepared, 1);
  assert.deepEqual(seen.map(s => s.phase), ['busy', 'idle']);
  assert.equal(buttonView(runner.state(), 'r1').label, '交给 CodeAgent');
});

test('按钮状态：失败停在一句人话原因 + 重试（只在点的那一轮），重试成功后回到原样', async () => {
  let fail = true;
  const runner = createHandoffRunner({
    prepare: async () => ({ draft: 'x', file: '' }),
    open: async () => { if (fail) throw new Error("Error invoking remote method 'x': Error: 新建会话窗口还没准备好，请稍后重试"); },
  });
  const bad = await runner.run('r1', {});
  assert.deepEqual(bad, { ok: false, error: '新建会话窗口还没准备好，请稍后重试' });
  assert.deepEqual(buttonView(runner.state(), 'r1'), { label: '重试', disabled: false, error: '新建会话窗口还没准备好，请稍后重试' });
  assert.deepEqual(buttonView(runner.state(), 'r2'), { label: '交给 CodeAgent', disabled: false, error: '' });
  fail = false;
  assert.equal((await runner.run('r1', {})).ok, true);
  assert.equal(runner.state().phase, 'idle');
});

test('接线：每轮标题行出按钮，走新建会话窗口并预选 CodeAgent、材料作为 handoffDraft；只进不出', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'renderer', 'web-roundtable-ui.js'), 'utf8');
  assert.ok(ui.includes('data-wrt="handoff-codeagent"'));
  assert.ok(ui.includes('openNewSession(codeagentHandoff.newSessionOptions(prepared))'));
  // 四种界面共用一条顶栏：平时在「更多」里，正在打开或失败时露在顶栏上，不随界面变。
  const header = ui.slice(ui.indexOf('function paintHeader(')).split('\n    }\n')[0];
  assert.match(header, /\n\s*\+ handoffItemHtml\(round, done, false\)/);
  assert.match(header, /\n\s*\+ handoffItemHtml\(round, done, true\)/);
  assert.equal((ui.match(/paintHeader\(cur, activeRound\)/g) || []).length, 1);
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8');
  assert.ok(renderer.includes("launchCenter.open('session', options)"));
  // 新建会话窗口建好会话后把点「创建」时记下的 handoffDraft 放进输入框（不发送）：沿用「改用 Claude Code 继续」的同一条路；
  // 交错创建时的归属见 tests/unit-20261213-handoff-flow.test.js（真跑控制器）。
  const controller = fs.readFileSync(path.join(ROOT, 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(controller, /window\.__hubPrefillDraft\?\.\(session\.id, ticket\.draft\)/);
  const core = fs.readFileSync(path.join(ROOT, 'core', 'web-roundtable', 'codeagent-handoff.js'), 'utf8');
  assert.doesNotMatch(core, /web-roundtable:|ipcRenderer|send-prompt/);
});
