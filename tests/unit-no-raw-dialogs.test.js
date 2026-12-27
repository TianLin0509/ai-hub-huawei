'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const base = path.resolve(__dirname, '..');

// 禁掉同步浏览器对话框、Electron 消息框。文件选择、系统通知、网页自己的交互不受影响。
// 本地形参 confirm 不是浏览器确认；只豁免现有调用的具体写法。
const injected = new Map(Object.entries({
  'executable-path.js': /await confirm\(`将用系统默认方式/,
  'groupchat-delete.js': /await confirm\(deleteMessage\(/,
  'group-distill.js': /^\s*confirm\(\{/,
  'avatar-page-s3.js': /^\s*confirm\(\{/,
  'model-source-picker.js': /(?:function confirm\(row\)|void confirm\(pending\))/,
  'meeting-trash-panel.js': /await confirm\('彻底删除后/,
  'meeting-quit-guard.js': /await confirm\(info\)/,
  'self-portrait.js': /confirm\(\{ title: '删除全部画像/,
  'sidebar-batch-actions.js': /await confirm\(lines\.join\(/,
  'sidebar-s2.js': /await confirm\(ask \+/,
}));
function violations(file, code) {
  const violations = [];
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/^[ \t]*\/\/.*$/gm, '');
  const patterns = [
    /\b(?:MessageBox(?:Ex)?[AW]?\s*(?:\]\s*::|\.|\()|(?:System\.Windows\.)?Forms\.MessageBox|Interaction(?:\]::|\.)(?:MsgBox|InputBox)|MsgBox\s+["'])/gi,
    /\b(?:window|globalThis|self|document\.defaultView)\s*(?:\??\.\s*|\s*\[\s*['"])(?:alert|confirm|prompt)\b/g,
    /\b(?:showMessageBox(?:Sync)?|showErrorBox)\b/g,
    /\{[^{};]{0,170}\b(?:alert|confirm|prompt)\b[^{};]{0,170}\}\s*=\s*(?:window|globalThis|self)\b/g,
  ];
  if (!file.startsWith('core/') && !file.startsWith('main/')) patterns.push(/(?<![\w$.])(?:alert|prompt|confirm)\s*(?:\?\.)?\s*\(/g);
  for (const pattern of patterns) {
    for (const m of stripped.matchAll(pattern)) {
      const line = stripped.slice(0, m.index).split('\n').length;
      const text = stripped.split('\n')[line-1];
      if (/^prompt\b/.test(m[0]) && /\.title\s*=\s*'[^']*prompt \(Phase [^']*';/.test(text)) continue;
      if (/^confirm\b/.test(m[0]) && injected.get(path.basename(file))?.test(text)) continue;
      violations.push(file + ':' + line + ' ' + m[0]);
    }
  }
  return violations;
}
test('业务窗口沿用 Hub 确认框，不调用系统消息框', () => {
  const found = [];
  function check(file) {
    const p = path.join(base, file);
    for (const e of fs.readdirSync(p, { withFileTypes:true })) {
      const name = file ? file + '/' + e.name : e.name;
      if (e.isDirectory() && e.name !== 'vendor' && (file || ['core','renderer','main','preload','scripts'].includes(e.name))) check(name);
      if (e.isFile() && /\.(?:[cm]?[jt]sx?|html|ps1|cs|vbs|hta)$/i.test(e.name) && !e.name.endsWith('.min.js'))
        found.push(...violations(name, fs.readFileSync(path.join(base, name), 'utf8')));
    }
  }
  check('');
  assert.deepEqual(found, [], '请用 await confirmHubAction、showHubNotice 或主进程的 askHubDecision：\n' + found.join('\n'));
  assert.match(fs.readFileSync(path.join(base,'main.js'),'utf8'), /mainWindow = new BrowserWindow\([\s\S]{0,1300}disableDialogs:\s*true/);
});
test('截图中的直接调用、全局别名、跨行及 Electron 消息框都会被拦', () => {
  for (const bad of ['if (!window.confirm(tip)) return;', 'alert("x")', 'self["prompt"]("x")', 'const ask = window . confirm', 'globalThis?.confirm("x")',
    'const {confirm: ask} = window;', 'dialog.showMessageBoxSync(win, opts)', 'dialog["showErrorBox"](t, s)', 'const { showMessageBox } = dialog',
    '[Windows.MessageBox]::Show($text)', 'MessageBox.Show(text);', 'if(!confirm\n("x")) return;'])
    assert.ok(violations('renderer/example.js', bad).length, bad);
  assert.deepEqual(violations('renderer/example.js', '// window.confirm(text)\nawait confirmHubAction(text); dialog.showOpenDialog({});'), []);
});
test('已有独立网页和借用网页都不会被写成将关闭', async () => {
  const { closeCopy, confirmClose } = require('../renderer/roundtable-confirm');
  const table = { title:'大家好', members:['a','b','c'], ownedMembers:[], busy:false };
  assert.deepEqual(closeCopy(table), {title:'关闭圆桌「大家好」？', body:'原有的独立网页会保留。'});
  const s = closeCopy({...table, ownedMembers:['a','b','stale'], borrowedMembers:['b'], busy:true});
  assert.match(s.body, /讨论将停止。[\s\S]*新建的 1 个网页。[\s\S]*独立网页会保留/);
  assert.equal(closeCopy({...table, ownedMembers:['a'], memberInfo:[{id:'a',exists:false}]}).body, closeCopy(table).body);
  assert.equal(await confirmClose(null), false);
  let release;
  const clicked = {...table,id:'one'};
  const hold = confirmClose(clicked,()=>({...clicked, id:'two'}),()=>new Promise(done=>{release=done;}));
  assert.equal(await confirmClose(clicked,()=>clicked,async()=>true),false);
  release(true);
  assert.equal(await hold, false);
  assert.equal(await confirmClose(clicked,()=>({...clicked,ownedMembers:['a']}),async()=>true),false);
  assert.equal(await confirmClose(clicked,()=>clicked,async()=>true),true);
});
