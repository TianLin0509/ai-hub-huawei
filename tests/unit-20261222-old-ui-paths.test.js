'use strict';
// 报错和提示里的「去哪改」要指向现在真有的位置（2026-12-22）。
// 填地址和 Key、管理来源已并到「连接管理」，设置窗口由左下「设置」直接打开；旧说法（设置 → 自有 API、设置菜单 →）会让人找不到入口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

const OLD_PATHS = [
  [/设置菜单/, '左下「设置」直接打开设置窗口，没有「设置菜单」这一层'],
  [/设置」?\s*[→›>]\s*「?⚙/, '同上，不用再点一次「⚙️ 设置」'],
  [/设置」?\s*[→›>]\s*「?(?:自有 ?API|API 网关|公司模型)/, '接入改在「连接管理」：Token 页「部门 API」或启动中心左下'],
  [/[在到按]\s?「自有 ?API」|打开自有 ?API/, '同上，现在的窗口叫「连接管理」'],
  [/设置」?\s*[→›>]\s*「?资源与后台/, '低开销模式在 设置 → 性能与组件 → 运行负载'],
  [/设置」?(?:里|页)?的?\s*「(?:高级|外观与输入)」/, '设置已改为 6 类，没有这两页'],
  [/一键体检/, '按钮现在叫「测速已勾选模型」'],
];
// 不查的文件，每条写明理由。
const EXEMPT = [
  [/^core\/app-update\/release-history\.json$/, '更新日志，讲的是当时的界面'],
  [/^core\/i18n\/locales\//, '英文词典以中文原文作键，原文不出现就不会显示；现有界面文字有没有译文由 unit-i18n-coverage 查'],
  [/^core\/help-ask\/manual-/, '说明书由 build-help-manual.js 生成，unit-help-manual-ui-truth 单独查'],
];

// 逐行去注释。不用跨行的块注释正则：字符串里的 image/* 会让它吞掉后面一大段代码。
function codeLines(text) {
  let end = ''; // 正在跨行注释里时，等哪个结束符
  return text.split('\n').map(line => {
    const s = line.trimStart();
    if (end) { if (s.includes(end)) end = ''; return ''; }
    const close = s.startsWith('/*') ? '*/' : s.startsWith('<!--') ? '-->' : '';
    if (close && !s.includes(close)) { end = close; return ''; }
    if (close === '*/') return '';
    if (s.startsWith('//')) return '';
    return line.replace(/(^|[\s;{}(),])\/\/\s[^\n]*$/, '$1').replace(/<!--.*?-->/g, '');
  });
}
// 「设置 → 类 → 页 → 具体项」逐段对照设置目录：类名、页名要在 GROUPS 里，具体项要在设置界面里找得到。
// 「助理 → 设置」「Windows 设置」「PPT Doctor 的设置」不是 Hub 的设置窗口，另有自己的目录，不查。
const { GROUPS } = require('../renderer/settings-navigation.js');
const settingsText = ['renderer/settings-navigation.js', 'renderer/index.html', 'core/feature-agent-choice.js', 'core/optional-features.js',
]
  .map(f => codeLines(read(f)).join('\n')).join('\n');
function wrongSettingsPaths(line) {
  const bad = [], arrow = /^」?\s*[→›]\s*「?/;
  for (const m of line.matchAll(/设置(?=」?\s*[→›])/g)) {
    if (/(?:助理 → |Windows ?「?|PPT Doctor 的「)$/.test(line.slice(0, m.index))) continue;
    let rest = line.slice(m.index + 2);
    const next = names => { rest = rest.replace(arrow, ''); const hit = names.find(n => rest.startsWith(n)); if (hit) rest = rest.slice(hit.length); return hit; };
    const shown = line.slice(m.index, m.index + 40);
    if (/^<|^\$\{/.test(rest.replace(arrow, ''))) continue; // 按钮「继续设置 →」、拼接出来的路径
    const label = next(GROUPS.map(g => g.label));
    if (!label) { bad.push(`${shown}（没有这一类）`); continue; }
    if (!arrow.test(rest)) continue;
    if (!next(Object.values(GROUPS.find(g => g.label === label).pages))) { bad.push(`${shown}（「${label}」下没有这一页）`); continue; }
    while (arrow.test(rest)) {
      rest = rest.replace(arrow, '');
      const item = /^[^→›「」，。；（）()'"`<\\/]*/.exec(rest)[0];
      if (item.trim() && !settingsText.includes(item.trim())) bad.push(`${shown}（设置里找不到「${item.trim()}」）`);
      rest = rest.slice(item.length);
    }
  }
  return bad;
}
function sources() {
  const out = ['main.js', 'main-bootstrap.js'];
  const walk = dir => {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${f.name}`;
      if (f.isDirectory()) { if (!/^(?:node_modules|vendor|assets)$/.test(f.name)) walk(rel); }
      else if (/\.(?:[cm]?js|html|json)$/.test(f.name) && !EXEMPT.some(([re]) => re.test(rel))) out.push(rel);
    }
  };
  ['main', 'core', 'renderer'].forEach(walk);
  return out;
}

test('界面、报错和提示里不再出现旧位置', () => {
  const bad = [];
  for (const file of sources()) {
    codeLines(read(file)).forEach((line, i) => {
      for (const [re, why] of OLD_PATHS) {
        const m = re.exec(line);
        if (m) bad.push(`${file}:${i + 1} …${line.slice(Math.max(0, m.index - 20), m.index + 40).trim()}…（${why}）`);
      }
    });
  }
  assert.deepEqual(bad, []);
});

test('提到设置窗口的路径，类名、页名、具体项都对得上设置目录', () => {
  const bad = [];
  let checked = 0;
  for (const file of sources()) codeLines(read(file)).forEach((line, i) => {
    if (/设置 [→›] /.test(line)) checked++;
    for (const b of wrongSettingsPaths(line)) bad.push(`${file}:${i + 1} ${b}`);
  });
  assert.deepEqual(bad, []);
  assert.ok(checked > 50, `只查到 ${checked} 行，多半是扫描范围坏了`);
});

test('设置路径检查：错类、错页、少写层级、找不到的项都报，别家的设置不报', () => {
  for (const s of ['可在 设置 › 高级 中关闭', '「设置 → 功能使用的 Agent → 分身」', '「设置 › 功能模型 › 蒸馏自己」', '请在设置 → 可选功能中开启', '在「设置 › 桌宠」下载', '（设置 → DeepSeek）',
    '到设置 → 新建会话默认工作目录里改', '「设置 → 一键反馈」', '「设置 › 检查更新」', '「设置 → 会话与文件 → 桌宠」', '「设置 → 更新与帮助 → 版本更新 → 全员升级」']) assert.equal(wrongSettingsPaths(s).length, 1, s);
  for (const s of ['「设置 → 模型与账号 → 日常功能 → 分身」选的', '设置 → 会话与文件 → 组队与隐私 → 隐私 → 不上榜 / 纯离线模式。', '「设置 › 模型与账号 › 会议功能」里', '「助理 → 设置 → 桌宠」', '在 Windows「设置 → 系统 → 可选功能」里', '在 Windows 设置 › 应用 里', '继续设置 →</button>']) assert.deepEqual(wrongSettingsPaths(s), [], s);
});

test('检查本身认得出旧说法，也不误伤注释和「自有 API」这个名称', () => {
  const hit = s => codeLines(s).some(l => OLD_PATHS.some(([re]) => re.test(l)));
  for (const s of ["x('请到「设置 → 自有 API → API 网关」检查')", "'或到「设置 › 自有 API」'", "'也可在设置 → 自有 API 填写'", "'在「自有 API」里填的接口'", "'在设置菜单「检查更新」里装'", "'「设置 → ⚙️ 设置 → 资源与后台」'", "accept='image/*'; y('设置菜单')", "<!-- 跨行\n注释 -->\n<p>设置菜单</p>", "'设置「高级」里开了实验'", "'可在设置「外观与输入」里隐藏'", "'点「一键体检」'"]) assert.ok(hit(s), s);
  for (const s of ["// 见设置菜单", "x(); // 设置 → 自有 API", "'请选择自有 API 账号'", "'「设置 → 更新与帮助 → 版本更新」'"]) assert.ok(!hit(s), s);
});

test('新写的位置在界面里真有', () => {
  const { pathFor } = require('../renderer/settings-navigation.js');
  assert.equal(pathFor('components'), '设置 → 性能与组件 → 功能与组件');
  assert.equal(pathFor('resources'), '设置 → 性能与组件 → 运行负载');
  assert.equal(pathFor('updates'), '设置 → 更新与帮助 → 版本更新');
  assert.equal(pathFor('meeting'), '设置 → 模型与账号 → 会议功能');
  const has = (file, ...labels) => { const code = codeLines(read(file)).join('\n'); for (const l of labels) assert.ok(code.includes(l), `${file} 里找不到「${l}」`); };
  has('renderer/token-page-view.js', "name: '部门 API'", '连接管理');
  has('renderer/launch-f1-conn.js', '添加 API Key', "btn('tool-set', '设置'", '测试连接');
  has('renderer/launch-f1.js', '连接管理：');
  has('renderer/company-api-settings.js', '<strong>公司模型</strong>', '<strong>API 网关 ', '<strong>自有接口</strong>', '所在区域', '重新启动模型通道', '测速已勾选模型');
  has('renderer/api-gateway-health.js', '模型能力表', '关闭思考');
  has('renderer/api-source-models.js', '启用展示');
  has('renderer/company-assistant-page.js', "['pet', '桌宠'");
});

test('聊天记录里的旧报错和新报错归到同一类', () => {
  const { classifyError } = require('../renderer/turn-error-help.js');
  const { matchKnownIssue } = require('../core/known-issues.js');
  const match = details => matchKnownIssue({ details });
  const pairs = [
    ['API 网关还没配置好：请到「设置 → 自有 API → API 网关」粘贴 key 并保存。', 'API 网关还没配置好：请到 Token 页「部门 API」点「添加 API Key」，粘贴 key 并保存。'],
    ['网关排队太久：「m」每次等 150 秒还没开始回答（设置 → 自有 API → API 网关 → 一键体检 可以看各模型首字时间）。', '网关排队太久：「m」每次等 150 秒还没开始回答（到 Token 页「部门 API」点任一工具的「设置」，选「API 网关」后给勾选的模型测速，可以看各模型首字时间）。'],
    ['CodeAgent 账号读不到任何可用模型：可以先改用免费模型，或在「设置 → 自有 API」接部门 API 网关', 'CodeAgent 账号读不到任何可用模型：可以先改用免费模型，或到 Token 页「部门 API」接部门 API 网关'],
  ];
  for (const [before, after] of pairs) {
    const kind = s => classifyError(`API Error（这一轮没有完成）: ${s}`)?.kind;
    assert.ok(kind(before)); assert.equal(kind(after), kind(before));
    assert.equal(match(after)?.id, match(before)?.id);
  }
  assert.equal(match(pairs[2][1])?.id, 'codeagent-no-model');
});

// 真机记录里只有一次 10 秒的领取，撑不起「通常 15–40 秒」：等待时只写当前步骤和已用秒数，不写没依据的预计时长。
test('领免费模型时只写当前步骤和已用秒数，不写预计时长', () => {
  const { busyLine } = require('../renderer/api-gateway-claim.js');
  assert.equal(busyLine({ text: '正在打开模型网关…', seconds: 12 }), '正在打开模型网关…（已用 12 秒）');
  for (const f of ['api-gateway-claim', 'home-connect-hint', 'launch-f1', 'launch-f1-conn', 'token-page-view', 'token-wizard', 'weclaw-page']) {
    assert.doesNotMatch(read(`renderer/${f}.js`), /15\s*[–-]\s*40\s*秒/, f);
  }
});

// 右下角提示要小（2026-11-24 定），几秒就消失：去哪改写短一点；放不下就换行，不省略后半句。
test('轻提示：长的换行不省略；普通提示不写完整设置路径；报错提示说到连接管理的，旁边直接给按钮', () => {
  const bad = [];
  for (const f of sources().filter(x => x.startsWith('renderer/'))) read(f).split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/(?:showMessage|showToast|__hubToast)\??\.?\(\s*(['`])(.*?)\1/g)) if (/设置 → .* → /.test(m[2]) && m[2].length > 34) bad.push(`${f}:${i + 1} ${m[2]}`);
  });
  assert.deepEqual(bad, []);
  assert.doesNotMatch(/\.hub-err-toast-text \{[^}]*\}/.exec(read('renderer/styles/hub-error-card.css'))[0], /nowrap|ellipsis/);
  const fork = read('renderer/groupchat-fork-ui.js'), toast = fork.slice(fork.indexOf('function showForkToast'));
  assert.doesNotMatch(toast.slice(0, toast.indexOf('\n}')), /nowrap|ellipsis/);
  assert.match(read('renderer/hub-error-card.js'), /known\?\.action \|\| \(\/部门 API」\|连接管理\//);
});
