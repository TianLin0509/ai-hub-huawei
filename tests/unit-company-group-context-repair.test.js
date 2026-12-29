'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildSystemPromptText } = require('../core/group-chat-orchestrator');
const companyTest = require('../core/coding-model-policy').enabled() ? test : test.skip;

companyTest('建群使用通用场景，办公和自动场景保留协作规则，不要求按代码排障格式回复', () => {
  for (const [scene, sceneHint] of [['general', ''], ['general', 'writing'], ['general', 'invest'], ['general', 'tech'], ['writing', '']]) {
    const prompt = buildSystemPromptText('复核员', scene, {
      sceneHint, env: {}, extraRules: '只核对稿件中的原始数字', kind: 'deepseek-acp',
    });
    for (const token of ['本轮', '引用会话', '不替其他成员发言或招募小队', '只读复核不改文件', '无需再发一次', '只核对稿件中的原始数字']) {
      assert.ok(prompt.includes(token), token);
    }
    assert.doesNotMatch(prompt, /编码协作|复现条件|具体位置|实际跑过的测试/, sceneHint || scene);
  }
});

companyTest('明确开发任务仍要求复现位置和实测依据，也不代队友答题或另行发消息', () => {
  for (const scene of ['dev', 'coding']) {
    const prompt = buildSystemPromptText('实现者', scene);
    assert.match(prompt, /复现条件和具体位置/);
    assert.match(prompt, /实际跑过的测试/);
    assert.match(prompt, /只读复核不改文件/);
    assert.match(prompt, /无需再发一次/);
  }
});

companyTest('自定义场景按文件中明确的工程规则判断，不猜场景名或更改原读文件指引', t => {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'group-scene-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.agents', 'scenes');
  fs.mkdirSync(dir, { recursive: true });
  const env = { CLAUDE_HUB_HOME_DIR: home };
  for (const [id, flag] of [['review', '带'], ['code-report', '不带']]) {
    fs.writeFileSync(path.join(dir, id + '.md'), `---\nid: ${id}\nlabel: ${id}\nengineering: ${flag}\n---\n按分工核对`);
    const prompt = buildSystemPromptText('核对员', 'general', { env, sceneHint: id });
    assert.equal(prompt.includes('实际跑过的测试'), flag === '带');
    const hint = require('../core/group-scene-hint').sceneHintInstruction(id, { env });
    assert.ok(hint.includes(id + '.md') && prompt.includes(hint));
  }
});

// 和启动中心的测试一样，执行面板原函数，安装与体检替换成只记调用的接口。
function groupFixture({ state = 'repair', open, result = { ok: true }, verdict = 'ok', noCenter = false } = {}) {
  const file = fs.readFileSync(path.join(__dirname, '../renderer/meeting-create-modal.js'), 'utf8');
  const body = file.slice(file.indexOf('const _installingKinds ='), file.indexOf('function _paintLeft()'));
  const calls = [], notes = [], badge = { textContent: state === 'repair' ? '去处理' : '安装' };
  const option = { dataset: { installed: '0', harness: state === 'repair' ? 'broken' : 'not-found' } };
  const win = {
    LaunchF1: { kindState: () => state },
    WorkspaceController: { installKimiFromLaunch: () => calls.push('install:kimi'), installQwenFromLaunch: () => calls.push('install:qwen') },
    __envCheck: noCenter ? undefined : { open: open || (opts => calls.push('check:' + opts.focus)) },
  };
  const ipc = { invoke: async (name, args) => {
    if (name === 'cli-tools:install') { calls.push('install:' + args.id); return result; }
    if (name !== 'harness:locate-all' && name !== 'harness:locate') throw Error('非预期请求 ' + name);
    assert.equal(args.fresh, true);
    calls.push('locate');
    if (verdict === 'reject') throw Error('工具检测失败');
    if (verdict === 'empty') return { ok: false };
    // 模拟定位中心发来的 harness:changed，和启动中心的 paintLocated 一样同步按钮数据。
    option.dataset.installed = verdict === 'ok' ? '1' : '0';
    option.dataset.harness = verdict;
    state = verdict === 'ok' ? 'ok' : verdict === 'not-found' ? 'missing' : 'repair';
    return name === 'harness:locate' ? { verdict } : { dsh: { verdict } };
  } };
  const context = {
    window: win, document: { querySelector: () => option }, _modalEl: { querySelector: () => badge },
    ipcRenderer: ipc, _note: note => notes.push(note), _paintLeft() {}, _kindAvailable: () => option.dataset.installed === '1',
    _goSessionTab: () => { throw Error('不能自动跳走'); },
    require: name => { assert.equal(name, './harness-view'); return require('../renderer/harness-view'); },
  };
  const install = new Function(...Object.keys(context), body + '\nreturn _installKind;')(...Object.values(context));
  return { install, calls, notes, badge, option };
}

for (const [kind, id] of [['deepseek-acp', 'dsh'], ['codex', 'codex'], ['claude', 'claude'], ['kimi', 'kimi']]) {
  test('建群点「去处理」只展示对应的体检结果，不调用安装 ' + kind, async () => {
    const f = groupFixture();
    await f.install(kind);
    assert.deepEqual(f.calls, ['check:' + id]);
    assert.equal(f.badge.textContent, '去处理');
    assert.equal(f.option.dataset.installed, '0');
  });
}

test('体检入口缺失或打开失败，原面板说明原因，仍不代替用户重装', async () => {
  for (const options of [{ noCenter: true }, { open: async () => { throw Error('无法打开'); } }]) {
    const f = groupFixture(options);
    await f.install('deepseek-acp');
    assert.deepEqual(f.calls, []);
    assert.match(f.notes.join(''), /体检|检查/);
  }
});

test('点击时状态刚刷新，原先的「去处理」仍只能查，不能变成安装', async () => {
  const f = groupFixture({ state: 'missing' });
  await f.install('deepseek-acp', true);
  assert.deepEqual(f.calls, ['check:dsh']);
});

test('真实未安装的工具仍可安装，定位正常后才加入可用成员，连点只发一次', async () => {
  const f = groupFixture({ state: 'missing' });
  await Promise.all([f.install('deepseek-acp'), f.install('deepseek-acp')]);
  assert.deepEqual(f.calls, ['install:dsh', 'locate']);
  assert.equal(f.option.dataset.installed, '1');
  const other = groupFixture({ state: 'missing' });
  await other.install('qwen');
  assert.deepEqual(other.calls, ['install:qwen']);
});

test('安装成功但检测失败或仍损坏时不伪装成可用，按钮遵循最新结论', async () => {
  for (const verdict of ['broken', 'too-old', 'reject', 'empty', 'not-found']) {
    const f = groupFixture({ state: 'missing', verdict });
    await f.install('deepseek-acp');
    assert.equal(f.option.dataset.installed, '0', verdict);
    assert.equal(f.badge.textContent, ['broken', 'too-old'].includes(verdict) ? '去处理' : '安装', verdict);
    assert.ok(f.notes.length, verdict);
  }
  const failed = groupFixture({ state: 'missing', result: { ok: false, error: '下载未完成' } });
  await failed.install('deepseek-acp');
  assert.deepEqual(failed.calls, ['install:dsh']);
  assert.match(failed.notes.join(''), /下载未完成/);
  assert.equal(failed.badge.textContent, '安装');
});
