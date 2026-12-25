'use strict';
// 内源 #3184 回归测试：问问 Hub 遇到 CLI / 配置里的「default」占位模型名时，不把「default」当具体模型发给上游；
// 自动从本机可用模型（.cac.json 账号清单、自定义供应商、公司模型目录缓存或已配好的其他路线）选用；
// 真没有可用模型时在原处提供可打开模型选择器的「选模型」入口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHelpAskEngine, manualFile } = require('../core/help-ask/engine');
const modelChoice = require('../core/help-ask/model-choice');
const { attachHelpAsk } = require('../renderer/help-ask-ui');

const CODEAGENT_HELP = '-p, --print --model --output-format --effort --tools --permission-mode --strict-mcp-config --no-session-persistence --disable-update --skip-safe-check --settings --bare';
const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'help-ask-3184-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function readPassedModel(call) {
  const args = call.args || [];
  const mAt = args.indexOf('--model');
  if (mAt >= 0) return args[mAt + 1] || '';
  const sAt = args.indexOf('--settings');
  if (sAt >= 0 && args[sAt + 1] && fs.existsSync(args[sAt + 1])) {
    try { return JSON.parse(fs.readFileSync(args[sAt + 1], 'utf8')).model || ''; } catch { return ''; }
  }
  return '';
}

test('#3184 CodeAgent settings.json 写着 "default" 且未跑过 serve 探测时，自动换用 .cac.json 里的本机可用模型作答', async t => {
  const dataDir = tmp(t);
  const personal = path.join(dataDir, '.cac');
  fs.mkdirSync(personal, { recursive: true });
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'default' }), 'utf8');
  fs.writeFileSync(path.join(dataDir, '.cac.json'), JSON.stringify({
    enterpriseModelOptionsCacheV3_5: [
      { value: 'GLM-5.3-Auto', label: 'GLM-5.3 Auto' },
      { value: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash' },
    ],
  }), 'utf8');

  const askedModels = [];
  const engine = createHelpAskEngine({
    dataDir,
    edition: 'member',
    company: true,
    env: { AI_HUB_CODEAGENT_CONFIG_DIR: personal },
    getConfig: () => ({}),
    runtime: null,
    findCommand: id => (id === 'codeagent' ? 'C:/fake/codeagent.cmd' : null),
    resolveCodeAgent: () => ({ command: 'C:/fake/codeagent.cmd', configDir: personal }),
    manualPath: () => manualFile('public'),
    runOnce: async opts => {
      if (opts.args.includes('--help')) return { code: 0, stdout: CODEAGENT_HELP };
      const passed = readPassedModel(opts) || 'default';
      askedModels.push(passed);
      if (/^default$/i.test(passed)) {
        return { code: 1, stderr: '400 模型 default 不存在或配置有误' };
      }
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: '在设置 → 会话与文件 → 回车键修改。' }) };
    },
  });

  assert.notEqual(modelChoice.defaultModel(dataDir, 'codeagent', {
    config: {},
    env: { AI_HUB_CODEAGENT_CONFIG_DIR: personal },
    resolveCodeAgent: () => ({ configDir: personal }),
  }).toLowerCase(), 'default', 'defaultModel 不能把占位词 default 当具体模型名');

  const r = await engine.ask({ question: '回车想换行在哪改？' });
  assert.equal(r.ok, true, `预期自动换到可用模型成功，实际报错：${r.error}`);
  assert.ok(!askedModels.some(m => /^default$/i.test(m)), `不应向 CLI 传递 default 模型：${JSON.stringify(askedModels)}`);
  assert.equal(r.model, 'GLM-5.3-Auto');
});

test('#3184 CLI 自身因 settings.json 里的 default 被拒时，能从公司模型目录缓存或自定义供应商自动找到可用替代模型', async t => {
  const dataDir = tmp(t);
  const personal = path.join(dataDir, 'personal');
  fs.mkdirSync(personal, { recursive: true });
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({
    model: 'default',
    enterprise: {
      providers: {
        deptProxy: { apiBaseUrl: 'http://127.0.0.1:19999/v1', mainModel: 'deepseek-v4.1-flash-1017' },
      },
    },
  }), 'utf8');

  const engine = createHelpAskEngine({
    dataDir,
    edition: 'member',
    company: true,
    env: { AI_HUB_CODEAGENT_CONFIG_DIR: personal },
    getConfig: () => ({ defaultModels: { codeagent: 'default' } }),
    runtime: null,
    findCommand: id => (id === 'codeagent' ? 'C:/fake/codeagent.cmd' : null),
    resolveCodeAgent: () => ({ command: 'C:/fake/codeagent.cmd', configDir: personal }),
    manualPath: () => manualFile('public'),
    runOnce: async opts => {
      if (opts.args.includes('--help')) return { code: 0, stdout: CODEAGENT_HELP };
      const passed = readPassedModel(opts) || 'default';
      if (/^default$/i.test(passed)) return { code: 1, stderr: 'model default is not available' };
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: `已用 ${passed} 回答` }) };
    },
  });

  const r = await engine.ask({ question: '日志在哪里看？' });
  assert.equal(r.ok, true, `预期自动换到自定义供应商模型，实际报错：${r.error}`);
  assert.equal(r.model, 'deepseek-v4.1-flash-1017');
});

test('#3184 这台电脑真没有可用模型时，报错处与未安装引导处均提供可触发的「选模型」入口', async t => {
  const dataDir = tmp(t);
  const personal = path.join(dataDir, 'personal');
  fs.mkdirSync(personal, { recursive: true });
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'default' }), 'utf8');

  const engine = createHelpAskEngine({
    dataDir,
    edition: 'member',
    company: true,
    env: { AI_HUB_CODEAGENT_CONFIG_DIR: personal },
    getConfig: () => ({}),
    runtime: null,
    findCommand: id => (id === 'codeagent' ? 'C:/fake/codeagent.cmd' : null),
    resolveCodeAgent: () => ({ command: 'C:/fake/codeagent.cmd', configDir: personal }),
    manualPath: () => manualFile('public'),
    runOnce: async opts => {
      if (opts.args.includes('--help')) return { code: 0, stdout: CODEAGENT_HELP };
      return { code: 1, stderr: 'model default is not available' };
    },
  });

  const r = await engine.ask({ question: '怎么升级？' });
  assert.equal(r.ok, false);
  assert.match(r.error, /选模型/);

  // 验证 UI 原处给出 data-feature-agent="help" 的「选模型」按钮（含无 CLI 的 setup 引导态和提问报错态）
  const makeNode = tag => {
    const n = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      hidden: false,
      disabled: false,
      value: '',
      rows: 0,
      maxLength: 2000,
      dataset: {},
      style: { setProperty() {} },
      attributes: {},
      children: [],
      listeners: {},
      classList: { add() {}, remove() {} },
      focus() {},
      setAttribute(k, v) { n.attributes[k] = String(v); },
      append(...xs) { for (const x of xs) n.children.push(typeof x === 'string' ? { textContent: x, children: [] } : x); },
      appendChild(x) { n.children.push(x); return x; },
      replaceChildren(...xs) { n.children = []; n.append(...xs); },
      addEventListener(k, fn) { (n.listeners[k] ||= []).push(fn); },
      querySelector(sel) { return n.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = cur => {
          for (const c of cur.children || []) {
            if (!c || !c.tagName) continue;
            if (sel === '[data-feature-agent="help"]' && c.dataset?.featureAgent === 'help') out.push(c);
            if (sel === '.ask-err [data-feature-agent="help"]' && cur.className === 'ask-err') {
              for (const sub of cur.querySelectorAll('[data-feature-agent="help"]')) if (!out.includes(sub)) out.push(sub);
            }
            if (sel === '[data-ha="setup"] [data-feature-agent="help"]' && cur.dataset?.ha === 'setup') {
              for (const sub of cur.querySelectorAll('[data-feature-agent="help"]')) if (!out.includes(sub)) out.push(sub);
            }
            walk(c);
          }
        };
        walk(n);
        return out;
      },
      get firstChild() { return n.children[0] || makeNode('svg'); },
    };
    return n;
  };
  const doc = {
    head: makeNode('head'),
    body: makeNode('body'),
    defaultView: { innerHeight: 800, addEventListener() {} },
    createElement: makeNode,
    createTextNode: s => ({ textContent: String(s), children: [] }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
  };
  let stateMode = 'no-cli';
  const ui = attachHelpAsk({
    document: doc,
    ipcRenderer: {
      invoke: async ch => (ch === 'help-ask:state'
        ? (stateMode === 'no-cli' ? { engine: null, engines: [] } : { engine: 'codeagent', engineLabel: 'CodeAgent', engines: [{ id: 'codeagent', available: true }] })
        : r),
    },
  });
  ui.open();
  await new Promise(res => setTimeout(res, 20));
  assert.ok(ui.panel.querySelector('[data-ha="setup"] [data-feature-agent="help"]'), '未检测到 CLI 时原处也要给「选模型」入口');

  stateMode = 'has-cli';
  ui.open();
  await new Promise(res => setTimeout(res, 20));
  await ui.submit('怎么升级？');
  const errPick = ui.panel.querySelector('.ask-err [data-feature-agent="help"]');
  assert.ok(errPick, '提问失败原处必须有「选模型」按钮');
  assert.equal(errPick.textContent, '选模型');
});

test('#3184 P1-1 回归：未跑过 serve 探测时从「选模型」下拉选中补全的 CodeAgent 模型可正常保存并在下次提问生效', async t => {
  const dataDir = tmp(t);
  const home = path.join(dataDir, 'home');
  const personal = path.join(home, '.cac');
  const fakeCmd = path.join(dataDir, 'codeagent.cmd');
  fs.mkdirSync(personal, { recursive: true });
  fs.writeFileSync(fakeCmd, '@echo off\r\nexit /b 0\r\n', 'utf8');
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'default' }), 'utf8');
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({
    enterpriseModelOptionsCacheV3_5: [
      { value: 'GLM-5.3-Auto', label: 'GLM-5.3 Auto' },
      { value: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash' },
    ],
  }), 'utf8');

  // 真实走 catalog()（不注入假 backends）：本机有 codeagent.cmd 但未跑过 serve 探测（catalog 中 codeagent.models 为空数组）
  const env = { USERPROFILE: home, HOME: home, PATH: dataDir, Path: dataDir, AI_HUB_CODEAGENT_CLI: fakeCmd, AI_HUB_CODEAGENT_CONFIG_DIR: personal };
  const opts = {
    env,
    findCommand: id => (id === 'codeagent' ? fakeCmd : null),
    resolveCodeAgent: () => ({ command: fakeCmd, configDir: personal }),
  };
  const fa = require('../core/feature-agent-choice');
  const st = fa.state(dataDir, opts);
  const helpRow = st.features.find(f => f.id === 'help');
  const caOpt = helpRow.options.find(o => o.value === 'codeagent');
  assert.equal(caOpt.available, true);
  assert.ok(caOpt.models.some(m => m.id === 'deepseek-v4.1-flash-1017'), '选模型下拉应列出补全的可用模型');

  const picked = caOpt.models.find(m => m.id === 'deepseek-v4.1-flash-1017');
  const saved = fa.setFromUi(dataDir, 'help', { backend: 'codeagent', model: picked.value }, opts);
  assert.equal(saved.selected?.kind, 'codeagent');
  assert.equal(saved.selected?.model, 'deepseek-v4.1-flash-1017');
  assert.equal(saved.warning, '');

  const askedModels = [];
  const engine = createHelpAskEngine({
    dataDir,
    edition: 'member',
    company: true,
    env,
    getConfig: () => ({}),
    runtime: null,
    findCommand: opts.findCommand,
    resolveCodeAgent: opts.resolveCodeAgent,
    manualPath: () => manualFile('public'),
    runOnce: async call => {
      if (call.args.includes('--help')) return { code: 0, stdout: CODEAGENT_HELP };
      const m = readPassedModel(call);
      askedModels.push(m);
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: `用 ${m} 答复` }) };
    },
  });
  const r = await engine.ask({ question: '怎么导出日志？' });
  assert.equal(r.ok, true, `保存所选模型后提问应成功：${r.error}`);
  assert.equal(r.model, 'deepseek-v4.1-flash-1017');
  assert.deepEqual(askedModels, ['deepseek-v4.1-flash-1017']);
});

test('#3184 P1-2 回归：非公司版 Claude 模型不可用自动换模型时，不把目录出处元数据（official-catalog）误当线路 source', async t => {
  const dataDir = tmp(t);
  const fakeClaude = path.join(dataDir, 'claude.cmd');
  fs.writeFileSync(fakeClaude, '@echo off\r\nexit /b 0\r\n', 'utf8');
  const env = { PATH: dataDir, Path: dataDir };
  const cac = require('../core/company-api-config');
  const origIsCompany = cac.isCompany;
  cac.isCompany = () => false;
  t.after(() => { cac.isCompany = origIsCompany; });

  const alt = modelChoice.alternative(dataDir, { kind: 'claude', model: 'claude-opus-4-6' }, {
    env,
    findCommand: id => (id === 'claude' ? fakeClaude : null),
    config: {},
  });
  assert.ok(alt && alt.kind === 'claude' && alt.model, '非公司版应找到 Claude 替代模型');
  assert.equal(alt.source, undefined, `非公司版替代结果不应携带目录出处 source：${JSON.stringify(alt)}`);

  const tried = [];
  const engine = createHelpAskEngine({
    dataDir,
    edition: 'public',
    company: false,
    env,
    getConfig: () => ({ defaultModels: { claude: 'claude-opus-4-6' } }),
    runtime: null,
    findCommand: id => (id === 'claude' ? fakeClaude : null),
    manualPath: () => manualFile('public'),
    runOnce: async call => {
      if (call.args.includes('--help')) return { code: 0, stdout: '-p --model --output-format --tools --permission-mode --strict-mcp-config --no-session-persistence --settings' };
      const m = readPassedModel(call);
      tried.push(m);
      if (tried.length === 1) return { code: 1, stderr: `model ${m} is not available for your account` };
      return { code: 0, stdout: `非公司版切换 ${m} 成功` };
    },
  });
  const r = await engine.ask({ question: '快捷键在哪看？' });
  assert.equal(r.ok, true, `非公司版 Claude 自动换模型应成功，实际报错：${r.error}`);
  assert.equal(tried.length, 2);
  assert.notEqual(r.model, tried[0]);
  assert.equal(r.model, tried[1]);
});
