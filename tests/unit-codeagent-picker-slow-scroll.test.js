'use strict';
// 2026-11-29 黄区 156（全新数据目录、PPT 素材助理首问）：模型菜单只画出 2 行（共 3 个），按一次下键后 1.5 秒画面没变，
// 就判「菜单里没有 DeepSeek-V4.1-Flash-1017」，其实它在第 3 行。菜单标了总数、还没走完时，画面没变要再等一拍再下结论。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function pickerVm() {
  const file = path.join(__dirname, '..', 'core', 'codeagent-model-picker.js'), localRequire = createRequire(file);
  const state = { clock: 1000 };
  const FakeDate = class extends Date { static now() { return state.clock; } };
  const context = vm.createContext({ module: { exports: {} }, process, Buffer, Date: FakeDate,
    setTimeout: (fn, ms) => { state.clock += ms || 0; fn(); return 0; }, clearTimeout: () => {}, require: localRequire });
  new vm.Script(fs.readFileSync(file, 'utf8') + '\nmodule.exports.findOffscreenTarget = findOffscreenTarget;', { filename: file }).runInContext(context);
  return { api: context.module.exports, state };
}

const frame = (rows, cursor) => ['   Select model', '   3 models',
  ...rows.map((label, i) => `   ${i === cursor ? '❯' : ' '}  ${label}`), '   Navigate ↑↓  Select enter  Back esc'];
const TOP = frame(['1. GLM-5.2-WX-Auto', '2. GLM-5.3-CodeAgent-Auto'], 0);
const MID = frame(['1. GLM-5.2-WX-Auto', '2. GLM-5.3-CodeAgent-Auto'], 1);
const LAST = frame(['2. GLM-5.3-CodeAgent-Auto', '3. DeepSeek-V4.1-Flash-1017'], 1);

async function run(redrawDelayMs) {
  const { api, state } = pickerVm();
  let shown = TOP, pending = null;
  const screen = { lines: async () => {
    if (pending && state.clock >= pending.at) { shown = pending.frame; pending = null; }
    return shown;
  } };
  const manager = { writeToSession: (_sid, key) => {
    if (key !== '\x1b[B') return;
    const next = shown === TOP ? MID : LAST;
    pending = { frame: next, at: state.clock + (next === MID ? redrawDelayMs : 0) };
  } };
  const logs = [];
  const picker = api.parsePicker(TOP, { allowNoCursor: true });
  assert.equal(picker.total, 3, '夹具前提：菜单标了总数 3');
  assert.equal(picker.incompleteReason, 'scroll-truncated');
  const found = await api.findOffscreenTarget({ picker, screen, manager, sid: 's', label: 'DeepSeek-V4.1-Flash-1017', log: row => logs.push(row) });
  return { found, logs };
}

test('slow redraw after Down (2.5 s) does not end the scroll early: target on row 3 is found', async () => {
  const { found, logs } = await run(2500);
  assert.equal(found.target >= 0, true, JSON.stringify(logs));
  assert.equal(found.picker.rows[found.target].label, 'DeepSeek-V4.1-Flash-1017');
});

test('normal redraw still finds it', async () => {
  const { found } = await run(100);
  assert.equal(found.picker.rows[found.target].label, 'DeepSeek-V4.1-Flash-1017');
});

test('a menu that never moves still ends with not-found (no endless wait)', async () => {
  const { found, logs } = await run(Infinity);
  assert.equal(found.target, -1);
  assert.ok(logs.some(row => row.event === 'switch-scroll' && row.result === 'not-found'));
});
