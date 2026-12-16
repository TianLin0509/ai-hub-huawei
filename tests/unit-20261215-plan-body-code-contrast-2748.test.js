'use strict';
// 计划审阅框（ExitPlanMode）里的代码块在浅色主题下也要浅底深字，深色主题保持原样 (#2748)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const styles = path.join(__dirname, '..', 'renderer', 'styles');
const light = fs.readFileSync(path.join(styles, 'light-surfaces.css'), 'utf8');
const card = fs.readFileSync(path.join(styles, 'card-view.css'), 'utf8');
const LIGHT_ROOT = ":root:is([data-theme='codex'],[data-theme='claude'],[data-theme='hub'],[data-theme='slate'])";

function rules(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) out.push({ sel: m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] });
  return out;
}
function scopeOf(sel, tail) {
  // 取 ":root:is(...) :is(A,B) <tail>" 里的 A、B
  const m = sel.match(/^:root:is\([^)]*\)\s+:is\(([^)]*)\)\s+(.+)$/);
  if (!m || m[2].trim() !== tail) return null;
  return m[1].split(',').map(s => s.trim());
}

test('浅色主题代码块浅底规则覆盖计划审阅框', () => {
  const hit = rules(light).filter(r => r.sel.startsWith(LIGHT_ROOT) && scopeOf(r.sel, 'pre')
    && /background:\s*var\(--surface-sunken\)\s*!important/.test(r.body) && /color:\s*var\(--fg-default\)/.test(r.body));
  assert.equal(hit.length, 1, '应有一条浅色主题 pre 浅底规则');
  const scope = scopeOf(hit[0].sel, 'pre');
  for (const s of ['.turn-body', '.mr-gc-md', '.turn-perm-plan-body']) assert.ok(scope.includes(s), `浅底规则缺少 ${s}`);
});

test('浅色主题语法着色也覆盖计划审阅框', () => {
  const tokenRules = rules(light).filter(r => r.sel.startsWith(LIGHT_ROOT) && /\.token/.test(r.sel));
  assert.ok(tokenRules.length >= 7);
  for (const r of tokenRules) {
    if (!/:is\(\.turn-body/.test(r.sel)) continue;
    assert.match(r.sel, /\.turn-perm-plan-body/, `语法色规则未覆盖计划框：${r.sel}`);
  }
  const codeRule = rules(light).find(r => r.sel.startsWith(LIGHT_ROOT) && scopeOf(r.sel, 'pre code'));
  assert.ok(codeRule && scopeOf(codeRule.sel, 'pre code').includes('.turn-perm-plan-body'), 'pre code 规则未覆盖计划框');
});

test('深色主题代码块规则不变', () => {
  const dark = rules(card).find(r => r.sel === '.code-block-wrap pre');
  assert.ok(dark, '缺少 .code-block-wrap pre');
  assert.match(dark.body, /background:\s*var\(--machine-bg\)\s*!important/);
  // 浅色覆盖只挂在四个浅色主题上，深色主题不受影响
  for (const r of rules(light)) {
    if (/turn-perm-plan-body/.test(r.sel)) assert.ok(r.sel.startsWith(LIGHT_ROOT), `计划框规则漏了浅色主题前缀：${r.sel}`);
  }
});
