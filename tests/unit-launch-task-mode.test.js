'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTaskModeSelection, mountTaskMode } = require('../renderer/launch-task-mode');
const history = require('../renderer/launch-f1-history');
const { normalizeLaunchDefaults, readLaunchDefaults, withLaunchDefaultsInJson } = require('../core/launch-defaults');

function storage() {
  const entries = new Map();
  return { getItem: k => entries.get(k), setItem: (k, v) => entries.set(k, String(v)) };
}

test('支持任务偏好的外壳首次新建为精简，暂选只留在本次打开的对应外壳', () => {
  const modes = createTaskModeSelection();
  for (const kind of ['claude', 'codex', 'codeagent', 'deepseek', 'deepseek-acp', 'pi', 'qwen', 'opencode', 'kimi', 'hermes']) assert.equal(modes.current(kind), 'lean');
  assert.equal(modes.pick('claude', 'standard'), true);
  assert.equal(modes.pick('claude', 'full'), false);
  assert.equal(modes.current('claude'), 'standard');
  assert.equal(modes.current('codeagent'), 'lean');
  assert.equal(modes.initial('claude'), 'lean');
  assert.equal(createTaskModeSelection().current('claude'), 'lean');
  for (const kind of ['powershell', 'unknown']) {
    assert.equal(modes.current(kind), undefined);
    assert.equal(modes.pick(kind, 'standard'), false);
  }
});

test('旧默认、上次调参和最近配置无任务字段时保持原样，手选优先于晚到的模型配置', () => {
  const launch = { model: 'm1', effort: 'high', mcpProfile: 'full' };
  const modes = createTaskModeSelection({
    defaults: { claude: launch }, lastTuning: { codex: launch },
    recent: [{ ...launch, kind: 'codeagent' }],
  });
  for (const kind of ['claude', 'codex', 'codeagent']) assert.equal(modes.current(kind), '');
  assert.equal(modes.current('deepseek-acp', { 'deepseek-acp': { deepseekRoute: 'api' } }), '');
  assert.equal(modes.current('deepseek-acp', {}, { 'deepseek-acp': 'previous-model' }), '');
  modes.pick('codeagent', 'standard');
  assert.equal(modes.current('codeagent', { codeagent: { taskMode: 'lean' } }), 'standard');
  assert.deepEqual(launch, { model: 'm1', effort: 'high', mcpProfile: 'full' });
});

test('旧用户单次试用不改原配置，历史轮换后仍保留；同轮显式设置的默认立即可见', () => {
  const store=storage();
  let defaults={};
  const open=recent=>createTaskModeSelection({storage:store, recent, lastTuning:{claude:{model:'old'}}, defaults:()=>defaults});
  const first=open([{kind:'codeagent',model:'old'}]);
  assert.equal(first.current('claude'),'');
  assert.equal(first.current('codeagent'),'');
  first.pick('claude','standard');
  first.pick('codeagent','lean');
  const second=open([{kind:'claude',taskMode:'standard'},{kind:'codeagent',taskMode:'lean'}]);
  assert.equal(second.current('claude'),'');
  assert.equal(second.current('codeagent'),'');
  assert.equal(second.current('codex'),'lean');
  defaults={claude:{taskMode:'standard'}};
  assert.equal(second.initial('claude'),'standard');
  const fresh=storage();
  assert.equal(createTaskModeSelection({storage:fresh}).current('claude'),'lean');
  assert.equal(createTaskModeSelection({storage:fresh,lastTuning:{claude:{model:'new'}}}).current('claude'),'lean');
});

test('快速启动和最近配置区分精简、标准、旧记录，旧记录覆盖已选的模式', () => {
  const store = storage();
  const base = { kind: 'codeagent', model: 'demo', runMode: 'serve', permission: 'plan', effort: 'high' };
  for (const taskMode of [undefined, 'lean', 'standard', 'lean']) history.add(store, { ...base, taskMode });
  const recent = history.list(store);
  assert.deepEqual(recent.map(item => item.taskMode), ['lean', 'standard', undefined]);
  assert.match(history.describe(history.last(store)), /精简/);
  assert.match(history.describe(recent[1], { full: true }), /任务模式：标准/);
  assert.match(history.chipText(recent[1]), /标准/);
  const modes = createTaskModeSelection({ defaults: { codeagent: recent[1] }, recent });
  assert.equal(modes.current('codeagent'), 'standard');
  for (const record of recent) {
    modes.restore('codeagent', record);
    assert.equal(modes.current('codeagent'), record.taskMode || '');
    assert.equal(record.permission, 'plan');
    assert.equal(record.effort, 'high');
  }
  assert.equal(modes.initial('codeagent'), 'standard');
  assert.equal(createTaskModeSelection({ recent: [recent[1]], lastTuning: { codeagent: base } }).current('codeagent'), 'lean');
});

test('只有任务模式有效时才入默认和历史，模型、思考、MCP 和速度通道独立', () => {
  const tuning = { effort: 'high', mcpProfile: 'browser', codexSpeedTier: 'fast', taskMode: 'standard' };
  const saved = withLaunchDefaultsInJson({}, 'codex', { model: 'gpt-5.5', ...tuning });
  const defaults = readLaunchDefaults({ launchDefaults: saved.launch.defaults });
  assert.deepEqual(defaults.codex, tuning);
  assert.equal(createTaskModeSelection().current('codex', defaults), 'standard');
  const store = storage();
  store.setItem(history.DEFAULTS_KEY, JSON.stringify({ codex: history.clean({ kind: 'codex', ...tuning }) }));
  assert.equal(createTaskModeSelection({ defaults: history.readDefaults(store) }).current('codex'), 'standard');
  assert.deepEqual(normalizeLaunchDefaults('deepseek-acp', { deepseekRoute: 'api', taskMode: 'lean' }), { deepseekRoute: 'api', taskMode: 'lean' });
  assert.deepEqual(normalizeLaunchDefaults('claude', { taskMode: 'unknown' }), {});
  assert.throws(() => normalizeLaunchDefaults('claude', { taskMode: 'unknown' }, { strict: true }), /taskMode/);
  assert.equal('taskMode' in history.clean({ kind: 'claude', taskMode: 'fast' }), false);
  assert.equal('taskMode' in history.clean({ kind: 'powershell', taskMode: 'lean' }), false);
});

test('模型下的按钮可切换并显示当前模式，未选时保留旧配置，启动中禁用', () => {
  const buttons = [];
  const group = { append: el => buttons.push(el), ownerDocument: { createElement: () => ({
    dataset: {}, setAttribute(k, v) { this[k] = v; }, addEventListener(k, handler) { this[k] = handler; },
  }) } };
  const note = {};
  const row = { r: {}, c: { querySelector: name => name === '.tm-actions' ? group : note } };
  const modes = createTaskModeSelection();
  const paint = mountTaskMode(row, mode => modes.pick('claude', mode));
  const selected = () => buttons.filter(b => b['aria-pressed'] === 'true').map(b => b.dataset.mode);
  paint({ taskMode: modes.current('claude') });
  assert.deepEqual(selected(), ['lean']);
  buttons[1].click({ stopPropagation() {} });
  paint({ taskMode: modes.current('claude'), submitting: true });
  assert.deepEqual(selected(), ['standard']);
  assert.ok(buttons.every(b => b.disabled));
  paint({ taskMode: '' });
  assert.deepEqual(selected(), []);
  assert.match(note.textContent, /沿用原配置/);
  paint({});
  assert.equal(row.r.hidden, true);
});
