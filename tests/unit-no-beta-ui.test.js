'use strict';
// 防回归单测（2026-12-25）：全产品用户可见界面文字、侧栏结构、样式、英文词条与帮助索引不再出现 Beta 标志。
// 说明：不拦截内部统计 onboarding:beta、协议参数 ?beta=true 与依赖版本号；若以后新功能重新加上可见 Beta 标，本单测立即失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const IS_PUBLIC_TREE = !fs.existsSync(path.join(ROOT, 'tools', 'public-edition', 'public-target.json'));
const MEMBER_ONLY = new Set([
  'renderer/styles/qingzhou-page.css',
  'renderer/qingzhou-page.js',
  'tools/help-manual/build-help-manual.js',
  'tools/help-manual/guide.md',
  'tools/help-manual/current-faq.json',
]);
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readIfPresent = rel => {
  const full = path.join(ROOT, rel);
  if (IS_PUBLIC_TREE && MEMBER_ONLY.has(rel) && !fs.existsSync(full)) return null;
  return fs.readFileSync(full, 'utf8');
};

function stripJsComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

test('1. HTML 入口与界面语言选项不含用户可见 Beta 标志（旧代码会失败）', () => {
  const html = read('renderer/index.html');
  assert.doesNotMatch(html, /class="rail-beta"/, '左栏按钮不再挂 .rail-beta 角标');
  assert.doesNotMatch(html, /aria-label="[^"]*\bBeta\b/i, '按钮无障碍名不再带 Beta');
  assert.doesNotMatch(html, /title="[^"]*\bBeta\b/i, '按钮悬停说明不再带 Beta');
  assert.doesNotMatch(html, />English\s*\(Beta\)</i, '界面语言选项不再写 English (Beta)');
  assert.match(html, /<option value="en">English<\/option>/);
});

test('2. 三个侧栏模块与样式不含 Beta 蓝框、Beta 标题和 Beta 禁拖规则（旧代码会失败）', () => {
  const betaGroupSrc = stripJsComments(read('renderer/rail-beta-group.js'));
  assert.doesNotMatch(betaGroupSrc, /textContent\s*=\s*['"]Beta['"]/, 'rail-beta-group 不再渲染 Beta 框顶标签');

  const navOrderSrc = stripJsComments(read('renderer/navigation-order.js'));
  assert.doesNotMatch(navOrderSrc, /Beta\s*入口/, 'navigation-order 不再排除原 Beta 入口');

  const layoutSrc = stripJsComments(read('renderer/hub-layout.js'));
  assert.doesNotMatch(layoutSrc, /section\(\s*['"]Beta['"]/, '「更多」弹层不再单独分 Beta 组');
  assert.match(layoutSrc, /onboarding:beta/, '内部统计 onboarding:beta 保持不动');

  const catsSrc = stripJsComments(read('renderer/rail-categories.js'));
  assert.doesNotMatch(catsSrc, /el\(\s*['"]small['"]\s*,\s*['"]['"]\s*,\s*['"]Beta['"]\s*\)/, '6 大类页签不再挂 Beta 小字');

  for (const cssRel of [
    'renderer/styles/hw-shell.css',
    'renderer/styles/hw-float.css',
    'renderer/styles/editor-workspace.css',
    'renderer/styles/onboarding.css',
    'renderer/styles/avatar-page.css',
    'renderer/styles/community-page.css',
    'renderer/styles/welink-blackboard-page.css',
    'renderer/styles/qingzhou-page.css',
    'renderer/styles/teammates-page.css',
    'renderer/styles/weclaw-page.css',
    'renderer/styles/skill-plaza.css',
  ]) {
    const raw = readIfPresent(cssRel);
    if (raw === null) continue;
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /\.(?:rail-beta|rail-beta-label|rail-beta-member|avx-beta|cmy-beta|wbb-beta|qzp-beta|tmx-beta|wcx-beta|spz-beta)\b/, `${cssRel} 不应再保留 Beta 视觉样式`);
  }
});

test('3. 各功能页、导览、帮助手册源与英文词条不含用户可见 Beta 文案（旧代码会失败）', () => {
  const pages = [
    'renderer/community-page.js',
    'renderer/qingzhou-page.js',
    'renderer/avatar-page.js',
    'renderer/teammates-page.js',
    'renderer/weclaw-page.js',
    'renderer/welink-blackboard-page.js',
    'renderer/company-assistant-page.js',
    'renderer/feature-guide.js',
  ];
  for (const rel of pages) {
    const raw = readIfPresent(rel);
    if (raw === null) continue;
    const code = stripJsComments(raw);
    assert.doesNotMatch(code, /\bbeta\b/i, `${rel} 用户可见文案与 DOM 中不应再出现 Beta`);
  }

  for (const rel of ['tools/help-manual/build-help-manual.js', 'tools/help-manual/guide.md', 'tools/help-manual/current-faq.json']) {
    const raw = readIfPresent(rel);
    if (raw === null) continue;
    const text = stripJsComments(raw);
    assert.doesNotMatch(text, /\bbeta\b/i, `${rel} 不应再出现 Beta`);
  }

  const featureIndex = read('core/help-ask/feature-index.json');
  assert.doesNotMatch(featureIndex, /\bbeta\b/i, 'core/help-ask/feature-index.json 不应再出现 Beta');

  // 补验生成后的帮助手册问答正文零 Beta 漏网（P0-5 回归）
  for (const rel of ['core/help-ask/manual-public.md', 'core/help-ask/manual-member.md']) {
    const full = path.join(ROOT, rel);
    if (IS_PUBLIC_TREE && rel.endsWith('manual-member.md') && !fs.existsSync(full)) continue;
    const manual = fs.readFileSync(full, 'utf8');
    // 仅放行第 5 节历史变更记录中的旧记录（如存在）；正文第 1–4 节（含第 4 节问答正文）严禁出现 Beta
    const beforeHistory = manual.split(/\r?\n## 5\./)[0];
    assert.doesNotMatch(beforeHistory, /\bbeta\b/i, `${rel} 现行章节与问答正文不应再出现 Beta`);
  }

  // 补验 406 新增故障提示与公司模型回退文案不含公开禁词（P0-5 回归）
  const errCardSrc = stripJsComments(read('renderer/hub-error-card.js'));
  const switchBlock = /if \(act === 'known:switch-claude-proxy'\) \{[\s\S]*?return settled\('已切到 Claude Code（公司模型）'\);\s*\}/.exec(errCardSrc)?.[0] || '';
  assert.ok(switchBlock, '应找到 known:switch-claude-proxy 处理分支');
  assert.doesNotMatch(switchBlock, /\u901a\u9053/, 'known:switch-claude-proxy 故障提示不应出现公开禁词');

  const apiSetSrc = stripJsComments(read('renderer/company-api-settings.js'));
  const fallbackBlock = /const fallbackNext =[\s\S]*?状态待确认/.exec(apiSetSrc)?.[0] || '';
  assert.ok(fallbackBlock, '应找到 company-api-settings 回退文案区块');
  assert.doesNotMatch(fallbackBlock, /\u901a\u9053/, 'company-api-settings 回退与状态标题不应出现公开禁词');

  const serverSrc = stripJsComments(read('core/company-proxy/server.mjs'));
  const workerExitBlock = /startup\.code = 'SIGNER_INIT_FAILED';[\s\S]*?log\('upstream not ready: SIGNER_INIT_FAILED'\);/.exec(serverSrc)?.[0] || '';
  assert.ok(workerExitBlock, '应找到 SIGNER_INIT_FAILED 提示区块');
  assert.doesNotMatch(workerExitBlock, /\u901a\u9053/, 'server.mjs 签名组件退出提示不应出现公开禁词');

  const localesDir = path.join(ROOT, 'core', 'i18n', 'locales', 'en');
  for (const file of fs.readdirSync(localesDir).filter(f => f.endsWith('.json'))) {
    const data = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));
    for (const [k, v] of Object.entries(data)) {
      if (k.startsWith('//')) continue;
      assert.doesNotMatch(String(v), /\bbeta\b/i, `core/i18n/locales/en/${file} 的译文 "${k}" -> "${v}" 不应含 Beta`);
    }
  }
});

test('4. 反馈模板改名后仍与旧标题兼容去重（【分身反馈】与【分身 Beta 反馈】标题一致）', () => {
  const issueCore = require('../core/hub-feedback-issue');
  const tNew = issueCore.buildIssueTitle({ description: '【分身反馈】\n遇到的问题或建议：草稿生成偏慢' });
  const tOld = issueCore.buildIssueTitle({ description: '【分身 Beta 反馈】\n遇到的问题或建议：草稿生成偏慢' });
  assert.equal(tNew, tOld, '新旧模板生成的去重标题必须一致');
  assert.doesNotMatch(tNew, /Beta/i);
});

test('5. 原 Beta 入口作为普通入口排序：老用户已有排序不乱，未排过的原 Beta 入口首次落在原末尾位置', () => {
  const { normalizeNavigationOrder } = require('../renderer/navigation-order');
  const oldSaved = ['btn-home', 'btn-company-meeting', 'btn-company-assistant', 'btn-company-forum', 'btn-rail-group-rules'];
  const available = [
    'btn-home',
    'btn-avatar',
    'btn-teammates',
    'btn-weclaw',
    'btn-qingzhou',
    'btn-company-assistant',
    'btn-company-meeting',
    'btn-company-forum',
    'btn-community',
    'btn-welink-blackboard',
    'btn-rail-group-rules',
  ];
  const merged = normalizeNavigationOrder(oldSaved, available);
  assert.deepEqual(merged.slice(0, oldSaved.length), oldSaved, '老用户排过的顺序完全保留');
  assert.deepEqual(
    merged.slice(oldSaved.length),
    ['btn-avatar', 'btn-teammates', 'btn-weclaw', 'btn-community', 'btn-welink-blackboard', 'btn-qingzhou'],
    '原 Beta 入口首次落在末尾原位置'
  );
  // 一旦用户主动把社区挪到前面并保存，再次启动必须遵守用户的新顺序
  const moved = ['btn-home', 'btn-community', ...oldSaved.slice(1), 'btn-avatar', 'btn-teammates', 'btn-weclaw', 'btn-welink-blackboard', 'btn-qingzhou'];
  assert.deepEqual(normalizeNavigationOrder(moved, available), moved, '用户拖排原 Beta 入口后保持自定义顺序');
});
