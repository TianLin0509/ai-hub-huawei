'use strict';
// 2026-12-07 第 3 轮复核收口：英文界面整句不含中文、决策卡「收起」被 DOM 翻译、提问卡标题写 AI 名字、
// 准备页里开着别的对话框时 ESC 不关准备页、带候选的是否题按所选值交、计划模式断线重连不弹回、决策卡签名带原话。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const CJK = /[㐀-鿿豈-﫿]/;

test('英文界面：准备页、重启恢复、CodeAgent 安装、提问卡标题的真实组合整句翻成英文', () => {
  const i18n = require('../core/i18n');
  i18n.setLanguage('en');
  try {
    for (const text of [
      '查完了：3 项完成、1 项需要处理',
      '查完了：3 项完成、1 项需要处理、1 项提醒',
      '查完了：3 项完成、1 项需要处理、跳过 2 项',
      '查完了：3 项完成、1 项需要处理、1 项提醒、跳过 2 项',
      '准备已完成，还有 1 项提醒、跳过 2 项；可先进入 Hub，用到时再处理。',
      '已完成 3 / 9 · 已用 4 秒，已发现 1 项需要处理',
      '已完成 3 / 9 · 已用 4 秒',
      '已自动找到 CodeAgent，可以关闭说明，到 Token 页登录或直接新建会话。',
      '已恢复 3 个会话 · 1 项已续作',
      '正在恢复 3 个会话 · 已恢复 1 · 已续作 1',
      'CodeAgent 需要你的回答',
      '收起',
      '先收起成一行，稍后再处理（不替你作答，已填的内容保留）',
    ]) assert.doesNotMatch(i18n.translate(text), CJK, text + ' → ' + i18n.translate(text));
  } finally { i18n.setLanguage('zh'); }
});

test('源码按整句出文案：不再拼「、跳过 N 项」后缀，也不留空占位', () => {
  const prep = read('renderer/first-run-prep.js');
  assert.doesNotMatch(prep, /skippedText/);
  assert.match(prep, /`查完了：\$\{c\.ok\} 项完成、\$\{need\} 项需要处理、\$\{c\.warn\} 项提醒、跳过 \$\{c\.skipped\} 项`/);
  assert.match(read('renderer/hub-restart-controller.js'), /`已恢复 \$\{sessions\.length\} 个会话 · \$\{continued\} 项已续作`/);
  assert.match(read('renderer/codeagent-setup.js'), /'已自动找到 CodeAgent，可以关闭说明，到 Token 页登录或直接新建会话。'/);
});

test('决策卡「收起」不在 DOM 翻译的跳过名单里（AI 给的候选按钮照旧跳过）', () => {
  const src = read('renderer/i18n-dom.js');
  assert.match(src, /'\.codex-native-request > button:not\(\.native-card-fold\)'/);
  assert.doesNotMatch(src, /'\.codex-native-request > button',/);
});

test('建议项：提问卡标题按 AI 名字；准备页里有打开的对话框时 ESC 不关准备页；是否题下拉按值交；计划模式只在连上时清记录；签名带原话', () => {
  assert.match(read('renderer/codex-native-controls.js'), /questionTitle \|\| \(asker \|\| 'AI'\) \+ ' 需要你的回答'/);
  assert.match(read('renderer/codex-native-controls.js'), /runtime\?\.connection === 'connected' && runtime\?\.collaborationMode !== 'plan'/);
  assert.match(read('renderer/first-run-prep.js'), /if \(document\.querySelector\?\.\('dialog\[open\]'\)\) return;/);
  assert.match(read('renderer/channel-ui.js'), /\[card\.key, card\.done, card\.desc, card\.quote\]/);
  const { buildElicitationFields, readElicitationAnswer } = require('../renderer/elicitation-form');
  const node = (tag) => ({ tag, children: [], dataset: {}, value: '', checked: false, append(...c) { this.children.push(...c); }, setAttribute() {} });
  const form = node('form');
  const schema = { type: 'object', properties: { ok: { type: 'boolean', enum: [true, false] } } };
  const fields = buildElicitationFields({ form, node, schema });
  fields[0].input.value = JSON.stringify(true);
  assert.deepEqual(readElicitationAnswer(fields, schema).content, { ok: true }, '下拉选了「是」就交 true');
});
