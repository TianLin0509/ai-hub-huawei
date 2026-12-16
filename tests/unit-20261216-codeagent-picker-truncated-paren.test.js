'use strict';
// 2026-12-16 同事反馈（v5.6.343）：选「GLM-5.3-Auto(Volcano-MaaS) · W3」，终端里报「Hub 没能在 CodeAgent 模型菜单里自动选中…（菜单没对上）」。
// 真机菜单（绿区 CodeAgent 2026-12-16 实录）：模型名一栏约 22 个字符宽，超长的名字截断成「…」（DeepSeek-V4.1-Flash-1017 → DeepSeek-V4.1-Flash-1…）；
// 只有内置一组时没有分组标题。带线路（w3）去选时分组对不上，放宽规则（relaxUnique）又只认名字完全相同的行，
// 被截断的「GLM-5.3-Auto(Volcano-…」永远不算，于是判「菜单没对上」。括号本身不是原因，名字长到被截断才是：带括号的线路名几乎都超长。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const picker = require('../core/codeagent-model-picker');

const FOOTER = '   Navigate ↑ ↓ | Config ctrl+a | Default ctrl+b | Select enter | Back esc';
const WIDTH = 22; // 真机名字栏宽度
const cut = name => name.length > WIDTH ? name.slice(0, WIDTH - 1) + '…' : name;
const pad = s => (s + ' '.repeat(36)).slice(0, 36);
// 按真机画面排版：标题、搜索框、表头、每行「编号. 名字 系数 用量 负载 描述」+ 下一行 Hour 用量、底栏。
function realMenu(names, { headings = {} } = {}) {
  return cursor => {
    const lines = ['   Select model', '   ╭' + '─'.repeat(150) + '╮', '   │ ⌕ Search…' + ' '.repeat(138) + '│', '   ╰' + '─'.repeat(150) + '╯',
      '         模型名称                          Credit消耗系数  Token用量/配额            ● 负载      模型描述'];
    let groupStart = 0;
    names.forEach((name, i) => {
      if (headings[i]) { lines.push('   ' + headings[i]); groupStart = i; }
      lines.push(`   ${cursor === i + 1 ? '❯' : ' '}  ${i - groupStart + 1}. ${pad(cut(name))}0.2x            Day 1M/600M (0.5%)    ● 低负载    desc`);
      lines.push(' '.repeat(59) + 'Hour 0/200M (0%)');
    });
    lines.push(FOOTER);
    return lines;
  };
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-picker-trunc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
// 与 tests/unit-codeagent-picker-group-relax.test.js 同一套替身：真实 pickModel，屏幕按光标重画，回车即选中当前行。
async function runPick(t, menu, { modelId, provider = 'w3', rows, menuLabel = '', seed = null }) {
  let clock = 1000, cursor = 1, selected = null, closed = false;
  const file = path.join(__dirname, '../core/codeagent-model-picker.js'), localRequire = createRequire(file), writes = [];
  const screen = { lines: async () => closed ? ['❯ ', '? for shortcuts'] : menu(cursor), dispose() {} };
  const context = vm.createContext({ module: { exports: {} }, process, Buffer, screen,
    Date: class extends Date { static now() { return clock; } },
    setTimeout: fn => { clock += 400; fn(); return 1; }, clearTimeout() {},
    require: name => name === './codeagent-usage-menu' ? { readUsageMenu: async lines => ({ lines, usage: null }), parseCodeAgentUsageMenu: () => null, truncatedNameMatches: localRequire('./codeagent-usage-menu').truncatedNameMatches } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(file, 'utf8') + '\nopenSessionScreen = async () => screen;', context);
  const manager = { getSession: () => ({}), writeToSession: (_sid, key) => {
    writes.push(key);
    if (key === '\x1b[B') cursor = Math.min(rows, cursor + 1);
    if (key === '\x1b[A') cursor = Math.max(1, cursor - 1);
    if (key === '\r') { selected = cursor; closed = true; }
    if (key === '\x1b') closed = true;
  } };
  const dataDir = temp(t);
  if (seed) seed(dataDir);
  const result = await context.module.exports.pickModel({ manager, sid: 'trunc', kind: 'codeagent', modelId,
    provider, providerLabel: provider ? provider.toUpperCase() : '', menuLabel, dataDir, sendToPty: async () => ({ ok: true }) });
  return { result, selected, writes };
}

// 真机清单写法样本：内置两行 + 带括号的线路名（Volcano / Tencent / Baidu）+ 带空格的名字。
const BUILTIN = ['DeepSeek-V4.1-Flash-1017', 'GLM-5.3-CodeAgent-Auto', 'GLM-5.3-Auto(Volcano-MaaS)', 'GLM-5.2-Auto(Tencent-MaaS)', 'GLM-5.3-Auto(Baidu-MaaS)', 'Kimi K3 (Ascend Cloud)'];

test('真机菜单排版：名字超过 22 个字符就截断，没有分组标题', () => {
  const parsed = picker.parsePicker(realMenu(BUILTIN)(1), { allowNoCursor: true });
  assert.deepEqual(parsed.rows.map(r => r.label), ['DeepSeek-V4.1-Flash-1…', 'GLM-5.3-CodeAgent-Auto', 'GLM-5.3-Auto(Volcano-…', 'GLM-5.2-Auto(Tencent-…', 'GLM-5.3-Auto(Baidu-Ma…', 'Kimi K3 (Ascend Cloud)']);
  assert.equal(parsed.rows.some(r => r.group), false);
  assert.equal(parsed.incompleteReason, 'truncated-label');
});

for (const [modelId, row] of [['GLM-5.3-Auto(Volcano-MaaS)', 3], ['GLM-5.2-Auto(Tencent-MaaS)', 4], ['GLM-5.3-Auto(Baidu-MaaS)', 5], ['DeepSeek-V4.1-Flash-1017', 1]]) {
  test(`带线路 w3 选「${modelId}」：菜单里被截断成唯一一行也能选中第 ${row} 行`, async t => {
    const { result, selected } = await runPick(t, realMenu(BUILTIN), { modelId, menuLabel: modelId, rows: BUILTIN.length });
    assert.equal(result.ok, true, result.technicalReason || result.message);
    assert.equal(selected, row);
  });
}

test('不带线路选带括号的模型：照旧能选中（对照）', async t => {
  const { result, selected } = await runPick(t, realMenu(BUILTIN), { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', provider: '', rows: BUILTIN.length });
  assert.equal(result.ok, true, result.technicalReason || result.message);
  assert.equal(selected, 3);
});

test('两行截断后看起来一样（分不清）：不猜、不按回车，报匹配失败', async t => {
  const names = ['GLM-5.2-WX-Auto', 'GLM-5.3-Auto(Volcano-MaaS)', 'GLM-5.3-Auto(Volcano-MaaS-Pro)'];
  const { result, selected, writes } = await runPick(t, realMenu(names), { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', rows: names.length });
  assert.equal(result.ok, false);
  assert.equal(selected, null);
  assert.equal(writes.includes('\r'), false);
});

test('截断行带着别家「供应商/」前缀时不当成目标的同名行（无分组标题，走放宽规则）', async t => {
  const names = ['GLM-5.2-WX-Auto', 'GLM-5.3-Auto(Volcano-MaaS)', 'cannbot/GLM-5.3-Auto(Volcano-MaaS)'];
  assert.equal(picker.parsePicker(realMenu(names)(1), { allowNoCursor: true }).rows.some(r => r.group), false);
  const { result, selected } = await runPick(t, realMenu(names), { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', rows: names.length });
  assert.equal(result.ok, true, result.technicalReason || result.message);
  assert.equal(selected, 2);
});

// 账号清单（serve 读到的）里还有一个同前缀的长名字：截断后与目标一模一样，另一条可能在下一屏——不选（审查 P1）。
function seedCatalog(names) {
  return dataDir => {
    const serve = require('../core/codeagent-serve'), probe = require('../core/codeagent-model-probe');
    const parsed = serve.parseProviders({ providers: [{ id: 'w3', status: 'available', models: Object.fromEntries(names.map(n => [n, { id: n }])) }] });
    probe.writeProbed(require('../core/codeagent-pool').personalModelsFile(dataDir), { source: 'serve', models: names, details: parsed.models });
  };
}

test('清单里另有一个截断后一样的长名字（不在这一屏）：唯一可见的截断行也不选、不按回车', async t => {
  const names = ['GLM-5.2-WX-Auto', 'DeepSeek-V4.1-Flash-1017'];
  const { result, selected, writes } = await runPick(t, realMenu(names), { modelId: 'DeepSeek-V4.1-Flash-1017', rows: names.length,
    seed: seedCatalog(['GLM-5.2-WX-Auto', 'DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash-1017-CodeAgent']) });
  assert.equal(result.ok, false);
  assert.equal(selected, null);
  assert.equal(writes.includes('\r'), false);
});

test('清单里没有同前缀的别的名字：唯一截断行照常选中', async t => {
  const names = ['GLM-5.2-WX-Auto', 'GLM-5.3-Auto(Volcano-MaaS)'];
  const { result, selected } = await runPick(t, realMenu(names), { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', rows: names.length,
    seed: seedCatalog(names) });
  assert.equal(result.ok, true, result.technicalReason || result.message);
  assert.equal(selected, 2);
});

test('审查：菜单没看全（带总数提示、只露出一屏）又不知道账号完整清单：唯一可见截断行不选', async t => {
  const names = ['GLM-5.2-WX-Auto', 'GLM-5.3-Auto(Volcano-MaaS-Pro)'];
  const menu = cursor => { const lines = realMenu(names)(cursor); lines.splice(lines.length - 1, 0, '   2 of 9 models'); return lines; };
  assert.equal(picker.parsePicker(menu(1), { allowNoCursor: true }).total, 9); // 总数 9、只露出 2 行：没看全
  const { result, selected, writes } = await runPick(t, menu, { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', rows: names.length });
  assert.equal(result.ok, false);
  assert.equal(selected, null);
  assert.equal(writes.includes('\r'), false);
});

test('复审：没给线路、菜单里内置的 …-Pro 与别家前缀行都像目标：不猜、不按回车', async t => {
  const names = ['GLM-5.2-WX-Auto', 'GLM-5.3-Auto(Volcano-MaaS-Pro)', 'cannbot/GLM-5.3-Auto(Volcano-MaaS)'];
  const { result, selected, writes } = await runPick(t, realMenu(names), { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', provider: '', rows: names.length });
  assert.equal(result.ok, false);
  assert.equal(selected, null);
  assert.equal(writes.includes('\r'), false);
});

test('复审：菜单没看全、账号清单读到了但不含目标：唯一可见截断行不选', async t => {
  const names = ['GLM-5.2-WX-Auto', 'GLM-5.3-Auto(Volcano-MaaS-Pro)'];
  const menu = cursor => { const lines = realMenu(names)(cursor); lines.splice(lines.length - 1, 0, '   2 of 9 models'); return lines; };
  const { result, selected, writes } = await runPick(t, menu, { modelId: 'GLM-5.3-Auto(Volcano-MaaS)', rows: names.length,
    seed: seedCatalog(['GLM-5.2-WX-Auto', 'Qwen3.8-27B']) }); // 清单只有无关模型：单独验证「清单须含目标」
  assert.equal(result.ok, false);
  assert.equal(selected, null);
  assert.equal(writes.includes('\r'), false);
});
