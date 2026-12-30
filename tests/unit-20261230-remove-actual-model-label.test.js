'use strict';
// 2026-12-30：彻底移除输入框旁「实际在用」UI 提示（选什么模型即展示什么模型），
// 同时保留底层 actualModel 采集落盘、切模型失败/待核对提示以及 Claude/Codex「上次回答」提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const actual = require('../core/session-actual-model');
const models = require('../core/codeagent-models');
const i18n = require('../core/i18n');

const PICKED = 'GLM-5.3-Auto';
const BACKEND = 'maas-deepseek-v4.1-flash-1017';

// 直接抽取 renderer/renderer.js 更新 .composer-actual-model 与 modelChip.title 的真实代码段执行，确保 DOM 隐藏与悬停提示逻辑与生产完全一致。
function createComposerActualModelUpdater() {
  const rendererPath = path.join(__dirname, '..', 'renderer', 'renderer.js');
  const source = fs.readFileSync(rendererPath, 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf("    const actualStatus = require('../core/session-actual-model').actualModelStatus(session);");
  const end = source.indexOf('      modelChip.disabled = false;', start);
  assert.ok(start > 0 && end > start, '应能定位 renderer.js 中 .composer-actual-model 与 modelChip.title 更新片段');
  const snippet = source.slice(start, end) + '\n    }';
  const actualModelLabel = {
    className: 'composer-actual-model',
    hidden: true,
    dataset: {},
    textContent: '',
    title: '',
  };
  const modelChipLabel = { textContent: '' };
  const modelChip = {
    title: '',
    disabled: false,
    classList: { toggle() {} },
  };
  const render = (session, { railModel = null, webRoute = null } = {}) => {
    const pickedId = session?.currentModel?.id || session?.fixedModel || '';
    const rail = {
      model: railModel || {
        visible: !!pickedId,
        id: pickedId,
        label: session?.currentModel?.displayName || pickedId,
        pending: '',
      },
    };
    const ctx = vm.createContext({
      session,
      rail,
      webRoute,
      actualModelLabel,
      modelChip,
      modelChipLabel,
      require: id => {
        if (id === '../core/session-actual-model') return actual;
        throw new Error(`unexpected require: ${id}`);
      },
    });
    vm.runInContext(snippet, ctx);
    return { actualModelLabel, modelChip, modelChipLabel };
  };
  return { actualModelLabel, modelChip, render };
}

test('CodeAgent 选 GLM-5.3-Auto 后后台回传 maas-deepseek-v4.1-flash-1017（含 terminalSwitch）：actualModelStatus 均返回空串且 .composer-actual-model 保持隐藏', () => {
  const { render } = createComposerActualModelUpdater();
  const cases = [
    {
      name: '普通 Auto 分流回传',
      session: {
        kind: 'codeagent',
        fixedModel: PICKED,
        currentModel: { id: PICKED, displayName: PICKED },
        actualModel: { id: BACKEND, launchModel: PICKED },
      },
    },
    {
      name: 'terminalSwitch: true（用户固定）',
      session: {
        kind: 'codeagent',
        fixedModel: PICKED,
        modelPinSource: 'user',
        currentModel: { id: PICKED, displayName: PICKED },
        actualModel: { id: BACKEND, launchModel: PICKED, terminalSwitch: true },
      },
    },
    {
      name: 'terminalSwitch: true 且 modelPinSource: cli',
      session: {
        kind: 'codeagent-resume',
        fixedModel: PICKED,
        modelPinSource: 'cli',
        currentModel: { id: PICKED, displayName: PICKED },
        actualModel: { id: BACKEND, launchModel: PICKED, terminalSwitch: true },
      },
    },
    {
      name: '清单外模型（未重启）与卡片模式',
      session: {
        kind: 'codeagent',
        codeagentRunMode: 'pty',
        currentModel: { id: PICKED, displayName: PICKED },
        actualModel: { id: BACKEND, launchModel: PICKED, offList: true, card: true },
      },
    },
  ];
  for (const item of cases) {
    assert.equal(actual.actualModelStatus(item.session), '', item.name);
    const { actualModelLabel: el, modelChip } = render({ ...item.session, codeagentActualModel: BACKEND });
    assert.equal(el.hidden, true, `${item.name}：.composer-actual-model 应保持 hidden=true`);
    assert.equal(el.textContent, '', `${item.name}：textContent 应为空`);
    assert.equal(el.title, '', `${item.name}：title 应为空`);
    assert.equal(modelChip.title, `${PICKED} — 点击切换模型`, `${item.name}：modelChip.title 只展示所选模型`);
    assert.ok(!modelChip.title.includes('最近一轮实际是'), `${item.name}：modelChip.title 不得出现「最近一轮实际是」`);
    assert.ok(!modelChip.title.includes('实际在用'), `${item.name}：modelChip.title 不得出现「实际在用」`);
    assert.ok(!modelChip.title.includes(BACKEND), `${item.name}：modelChip.title 不得回显后台模型名`);
  }
});

test('modelChip.title 去掉「最近一轮实际是」，同时保留号池账号与 actualStatus 片段', () => {
  const { render } = createComposerActualModelUpdater();
  const poolSession = {
    kind: 'codeagent',
    fixedModel: PICKED,
    currentModel: { id: PICKED, displayName: PICKED },
    codeagentActualModel: BACKEND,
    actualModel: { id: BACKEND, launchModel: PICKED },
    codeagentPoolAccount: 'pool-a',
    codeagentPoolLabel: '公共号A',
  };
  const { modelChip: poolChip } = render(poolSession);
  assert.equal(poolChip.title, `${PICKED} · 号池账号 公共号A — 点击切换模型`);
  assert.ok(!poolChip.title.includes('最近一轮实际是'));

  const mismatchWithPool = {
    ...poolSession,
    modelSwitchMismatch: { requested: PICKED, actual: BACKEND },
  };
  const { modelChip: mismatchChip } = render(mismatchWithPool);
  assert.equal(mismatchChip.title, `${PICKED} · 号池账号 公共号A · 模型切换没有生效，实际仍是 ${BACKEND} — 点击切换模型`);
  assert.ok(!mismatchChip.title.includes('最近一轮实际是'));

  const claudeSession = {
    kind: 'claude',
    currentModel: { id: 'claude-opus-4-6', displayName: 'claude-opus-4-6' },
    actualModel: { id: 'claude-sonnet-4-6', launchModel: 'claude-sonnet-4-6' },
  };
  const { modelChip: claudeChip } = render(claudeSession);
  assert.equal(claudeChip.title, 'claude-opus-4-6 · 上次回答：claude-sonnet-4-6 — 点击切换模型');
});

test('底层 actualModel 与 codeagentActualModel 采集和落盘不受影响', () => {
  const session = {
    id: 'keep-actual-423',
    kind: 'codeagent',
    fixedModel: PICKED,
    codeagentUserModel: PICKED,
    modelPinSource: 'user',
    currentModel: { id: PICKED, displayName: PICKED },
  };
  const r = models.observeModel(session, BACKEND, {
    at: Date.now(),
    followActual: true,
    resolveSwitch: () => '',
  });
  Object.assign(session, r?.fields);
  assert.equal(session.fixedModel, PICKED);
  assert.equal(session.currentModel.id, PICKED);
  assert.equal(session.actualModel?.id, BACKEND);
  assert.equal(session.codeagentActualModel, BACKEND);
  assert.equal(actual.actualModelStatus(session), '');
  const pin = require('../core/session-model-pin').modelPinFields(session);
  assert.equal(pin.actualModel?.id, BACKEND);
});

test('保留独立提示机制：切模型失败/待核对、重启未沿用与 Claude/Codex 上次回答均正常工作且不回落为「实际在用」', () => {
  const { render } = createComposerActualModelUpdater();

  // 1. 切模型失败（modelSwitchMismatch）
  const mismatch = {
    kind: 'codeagent',
    currentModel: { id: PICKED },
    actualModel: { id: BACKEND, launchModel: PICKED },
    modelSwitchMismatch: { requested: PICKED, actual: BACKEND },
  };
  assert.equal(actual.actualModelStatus(mismatch), `模型切换没有生效，实际仍是 ${BACKEND}`);
  let { actualModelLabel: el } = render(mismatch);
  assert.equal(el.hidden, false);
  assert.equal(el.textContent, `模型切换没有生效，实际仍是 ${BACKEND}`);

  // 2. 切模型待核对（modelSwitchUnverified）
  const unverified = {
    kind: 'codeagent',
    currentModel: { id: PICKED },
    modelSwitchUnverified: { model: PICKED, reason: '菜单里没有 GLM-5.3-Auto' },
  };
  assert.equal(actual.actualModelStatus(unverified), '已改设置，下一条回答时核对实际模型');
  ({ actualModelLabel: el } = render(unverified));
  assert.equal(el.hidden, false);
  assert.equal(el.textContent, '已改设置，下一条回答时核对实际模型 ⓘ');
  assert.match(el.title, /菜单里没有 GLM-5\.3-Auto/);

  // 3. 切模型状态撤掉后，即使 actualModel 与所选不一致，.composer-actual-model 立即恢复隐藏
  const cleared = {
    kind: 'codeagent',
    currentModel: { id: PICKED },
    actualModel: { id: BACKEND, launchModel: PICKED, terminalSwitch: true },
  };
  ({ actualModelLabel: el } = render(cleared));
  assert.equal(el.hidden, true);
  assert.equal(el.textContent, '');

  // 4. 重启后清单外模型未沿用
  const restarted = {
    kind: 'codeagent',
    currentModel: { id: PICKED },
    actualModel: { id: 'kimi-k2.5', launchModel: PICKED, offList: true, restarted: true },
  };
  assert.equal(actual.actualModelStatus(restarted), `本次用的是 ${PICKED}，上次终端里切到的 kimi-k2.5 没有沿用`);
  ({ actualModelLabel: el } = render(restarted));
  assert.equal(el.hidden, false);

  // 5. Claude / Codex 的「上次回答」提示及英文翻译不受影响，不回落成「实际在用」
  const prevLang = i18n.getLanguage();
  try {
    i18n.loadDictionaries();
    i18n.setLanguage('en');
    for (const kind of ['claude', 'claude-resume', 'codex', 'codex-resume']) {
      const s = {
        kind,
        currentModel: { id: 'claude-opus-4-6' },
        actualModel: { id: 'claude-sonnet-4-6', launchModel: 'claude-sonnet-4-6' },
      };
      const zh = actual.actualModelStatus(s);
      assert.equal(zh, '上次回答：claude-sonnet-4-6');
      assert.ok(!zh.includes('实际在用'));
      assert.equal(i18n.translate(zh), 'Last reply used claude-sonnet-4-6');
      const term = { ...s, modelPinSource: 'cli', actualModel: { ...s.actualModel, terminalSwitch: true } };
      assert.equal(actual.actualModelStatus(term), '上次回答：claude-sonnet-4-6 · 终端所选 claude-opus-4-6');
      assert.equal(i18n.translate(actual.actualModelStatus(term)), 'Last reply used claude-sonnet-4-6 · Terminal selection claude-opus-4-6');
    }
  } finally {
    i18n.setLanguage(prevLang);
  }
});

test('英文词典已清理废除的「实际在用」与「最近一轮实际是」词条', () => {
  const dict = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'i18n', 'locales', 'en', 'model-metadata.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(dict, '实际在用：{0}'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(dict, '实际在用：{0} · 终端里已切到 {1}'), false);
  assert.equal(dict['上次回答：{0}'], 'Last reply used {0}');
  assert.equal(dict['上次回答：{0} · 终端所选 {1}'], 'Last reply used {0} · Terminal selection {1}');

  const frameDict = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'i18n', 'locales', 'en', 'frame.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(frameDict, '· 最近一轮实际是 {0}'), false);
  assert.equal(frameDict['· 号池账号 {0}'], '· Pool account {0}');
  assert.equal(frameDict['{0}{1}{2} — 点击切换模型'], '{0}{1}{2} — Click to switch model');
});
