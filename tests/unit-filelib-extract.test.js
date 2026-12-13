'use strict';

// 文件库：从各家工具调用里认出「Agent 写过哪个文件」。只看入参，不读文件内容。
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const X = require('../core/filelib-extract');

// 测试路径都是虚构的：默认把「脚本产物还在」判为真，专门的用例再换回真实判断。
X.setScriptPathProbe(() => true);

const ABS = process.platform === 'win32' ? 'D:\\Work\\proj' : '/work/proj';
const abs = (...parts) => path.join(ABS, ...parts);

test('Claude 的 Write/Edit/MultiEdit/NotebookEdit 记为写文件，TodoWrite、Read、Bash 不算', () => {
  assert.deepEqual(X.fileOpsFromCall({ name: 'Write', input: { file_path: abs('a.md'), content: 'x' } }).map(o => o.op), ['create']);
  assert.deepEqual(X.fileOpsFromCall({ name: 'Edit', input: { file_path: abs('a.md') } }).map(o => o.op), ['modify']);
  assert.equal(X.fileOpsFromCall({ name: 'MultiEdit', input: { file_path: abs('a.md'), edits: [] } }).length, 1);
  assert.equal(X.fileOpsFromCall({ name: 'NotebookEdit', input: { notebook_path: abs('n.ipynb') } }).length, 1);
  for (const name of ['TodoWrite', 'Read', 'Bash', 'Glob', 'Grep', 'WebFetch']) {
    assert.equal(X.fileOpsFromCall({ name, input: { file_path: abs('a.md'), path: abs('b') } }).length, 0, name);
  }
});

test('Codex apply_patch：原文与套了一层 JSON 的补丁都认，Add 记新建、Update 记修改、Delete 不收', () => {
  const patch = ['*** Begin Patch', '*** Add File: docs/新方案.md', '+x', '*** Update File: src/app.js', '@@', '*** Delete File: old.txt', '*** End Patch'].join('\n');
  const raw = X.fileOpsFromCall({ name: 'apply_patch', input: patch });
  assert.deepEqual(raw.map(o => [o.rawPath, o.op]), [['docs/新方案.md', 'create'], ['src/app.js', 'modify']]);
  const wrapped = X.fileOpsFromCall({ name: 'shell', input: JSON.stringify({ command: ['apply_patch', patch], workdir: ABS }) });
  assert.equal(wrapped.length, 2);
  assert.equal(wrapped[0].cwd, ABS);
  const record = { timestamp: '2026-12-11T01:00:00Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c1', input: patch } };
  const ops = X.finalizeFileOps(X.rawFileOpsFromCodexRecord(record), ABS);
  assert.deepEqual(ops.map(o => o.path), [abs('docs', '新方案.md'), abs('src', 'app.js')]);
  assert.equal(ops[0].ts, Date.parse('2026-12-11T01:00:00Z'));
});

test('Codex patch_apply_begin 与同一次调用的 apply_patch 去重', () => {
  const patch = '*** Begin Patch\n*** Update File: ' + abs('x.js') + '\n@@\n*** End Patch';
  const raw = [
    ...X.rawFileOpsFromCodexRecord({ timestamp: '2026-12-11T01:00:00Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c9', input: patch } }),
    ...X.rawFileOpsFromCodexRecord({ timestamp: '2026-12-11T01:00:01Z', type: 'event_msg', payload: { type: 'patch_apply_begin', call_id: 'c9', changes: { [abs('x.js')]: { update: { unified_diff: '' } } } } }),
  ];
  assert.equal(X.finalizeFileOps(raw, ABS).length, 1);
});

test('Kimi WriteFile 与 ACP 工具卡（kind=edit，locations 带路径）', () => {
  const kimi = X.rawFileOpsFromKimiEvent({ type: 'tool.call', id: 'k1', name: 'WriteFile', arguments: JSON.stringify({ path: abs('数据.xlsx') }) }, 1765400000, 3);
  assert.equal(X.finalizeFileOps(kimi).length, 1);
  assert.equal(X.finalizeFileOps(kimi)[0].ts, 1765400000 * 1000);
  const acp = X.rawFileOpsFromAcpItem({ kind: 'edit', title: 'Write 幻灯片.pptx', toolCallId: 't1', locations: [{ path: abs('幻灯片.pptx') }], rawInput: {}, hubCompletedAt: 5 });
  assert.equal(X.finalizeFileOps(acp)[0].path, abs('幻灯片.pptx'));
  assert.equal(X.rawFileOpsFromAcpItem({ kind: 'read', locations: [{ path: abs('a') }] }).length, 0);
  assert.equal(X.rawFileOpsFromAcpItem({ kind: 'delete', locations: [{ path: abs('a') }] }).length, 0);
});

test('相对路径按会话目录解析；没有目录的相对路径、网址、含通配符的丢弃', () => {
  const ops = X.finalizeFileOps([{ rawPath: 'src/a.js', op: 'modify', ts: 1 }, { rawPath: 'https://x.com/a.js', op: 'create', ts: 1 }, { rawPath: abs('*.js'), op: 'create', ts: 1 }], ABS);
  assert.deepEqual(ops.map(o => o.path), [abs('src', 'a.js')]);
  assert.equal(X.finalizeFileOps([{ rawPath: 'src/a.js', op: 'modify', ts: 1 }], null).length, 0);
  if (process.platform === 'win32') assert.equal(X.resolveFilePath('/d/Work/a.md', null), 'D:\\Work\\a.md');
});

test('文件类型按扩展名分组；署名是来源 + 模型家族', () => {
  assert.equal(X.fileKindForPath('a.XLSX').kind, 'sheet');
  assert.equal(X.fileKindForPath('a.pptx').kind, 'slide');
  assert.equal(X.fileKindForPath('a.md').kind, 'doc');
  assert.equal(X.fileKindForPath('a.ts').kind, 'code');
  assert.equal(X.fileKindForPath('a.html').kind, 'web');
  assert.equal(X.fileKindForPath('a.png').kind, 'image');
  assert.equal(X.fileKindForPath('Makefile').kind, 'other');
  assert.equal(X.agentLabelFor('Claude', 'claude-opus-4-5-20251101'), 'Claude Opus');
  assert.equal(X.agentLabelFor('Codex', 'gpt-5.1-codex'), 'Codex GPT-5.1');
  assert.equal(X.agentLabelFor('Kimi', null), 'Kimi');
});

test('P2-4：普通本地路径里的 %20、%2B 原样保留；只有 file:// 网址才解码', () => {
  assert.equal(X.resolveFilePath(abs('报告%20终稿.md'), null), abs('报告%20终稿.md'));
  assert.equal(X.resolveFilePath(abs('a%2Bb.txt'), null), abs('a%2Bb.txt'));
  if (process.platform === 'win32') assert.equal(X.resolveFilePath('file:///D:/Work/proj/%E6%8A%A5%E5%91%8A%20v2.md', null), abs('报告 v2.md'));
});

// ── 脚本生成的文件（2026-12-12）──────────────────────────────────────────
const WIN = process.platform === 'win32';

test('脚本生成：命令文本里的办公/图片类绝对路径收，代码类与相对路径不收', { skip: !WIN }, () => {
  const paths = X.scriptPathsFromText([
    'python D:\\Work\\gen.py --out D:\\Work\\out\\季度汇报.pptx',
    'node make.js > "D:\\Work\\out\\销售 明细 (终版).xlsx"',
    "python -c \"import pandas as pd; df.to_excel(r'D:/Work/out/表一.xlsx')\"",
    'cp ./local.png ../rel.png',
    'magick /d/Work/shots/a.png -resize 50% D:\\Work\\shots\\a-small.jpg',
    'echo D:\\Work\\notes.md D:\\Work\\script.ps1 D:\\Work\\x.json',
  ].join('\n'));
  assert.deepEqual(paths, [
    'D:\\Work\\out\\季度汇报.pptx',
    'D:\\Work\\out\\销售 明细 (终版).xlsx',
    'D:/Work/out/表一.xlsx',
    '/d/Work/shots/a.png',
    'D:\\Work\\shots\\a-small.jpg',
  ]);
});

test('脚本生成：保守正则的反例——通配符、模板占位、网址、UNC、扩展名后还跟字母的都不收', { skip: !WIN }, () => {
  const paths = X.scriptPathsFromText([
    'ls D:\\Work\\out\\*.png',
    'python gen.py --out D:\\Work\\{name}.pptx',
    'curl https://example.com/D:/a.png',
    'copy \\\\server\\share\\a.pptx D:\\Work\\b.pptx.bak',
    'echo D:\\Work\\a.pngx',
  ].join('\n'));
  assert.deepEqual(paths, []);
});

test('脚本生成：rm / del / Remove-Item / os.remove 那一段里的路径不收，同一行别的命令照收', { skip: !WIN }, () => {
  const paths = X.scriptPathsFromText([
    'rm -f D:\\Work\\old.png && python gen.py --out D:\\Work\\new.png',
    'del D:\\Work\\a.xlsx',
    'Remove-Item -Force "D:\\Work\\b.pdf"; cat D:\\Work\\keep.pdf',
    "python -c \"import os; os.remove(r'D:\\Work\\c.docx')\"",
    "removed 'D:\\Work\\d.png'",
  ].join('\n'));
  assert.deepEqual(paths, ['D:\\Work\\new.png', 'D:\\Work\\keep.pdf']);
});

test('脚本生成：Bash/PowerShell/Codex shell/ACP execute 都认，命令输出里的路径也收，记为 script', { skip: !WIN }, () => {
  const claude = X.fileOpsFromCall({ name: 'Bash', input: { command: 'python build_ppt.py' }, result: '已保存：D:\\Work\\out\\方案.pptx\n共 12 页' });
  assert.deepEqual(claude.map(o => [o.rawPath, o.op]), [['D:\\Work\\out\\方案.pptx', 'script']]);
  const ps = X.fileOpsFromCall({ name: 'PowerShell', input: { command: 'Get-Item D:\\Work\\shot.png' } });
  assert.equal(ps.length, 1);
  const codex = X.rawFileOpsFromCodexRecord({ timestamp: '2026-12-12T01:00:00Z', type: 'response_item',
    payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['powershell', '-c', 'python a.py -o D:\\Work\\r.csv'] }) } });
  assert.deepEqual(X.finalizeFileOps(codex).map(o => [o.path, o.op]), [['D:\\Work\\r.csv', 'script']]);
  const acp = X.rawFileOpsFromAcpItem({ kind: 'execute', toolCallId: 't9', rawInput: { command: 'node shot.js D:\\Work\\ui.png' }, hubCompletedAt: 7 });
  assert.deepEqual(X.finalizeFileOps(acp).map(o => o.path), ['D:\\Work\\ui.png']);
  // Grep 不是脚本：入参里有 png 也不按脚本收
  assert.equal(X.fileOpsFromCall({ name: 'Grep', input: { pattern: 'x', path: 'D:\\Work\\a.png' } }).length, 0);
});

test('脚本生成：同一来源每个文件只留最近一次；已被 Write 记过的文件不再另记脚本生成；代码类与临时目录里的不收', { skip: !WIN }, () => {
  const ops = X.finalizeFileOps([
    { rawPath: 'D:\\Work\\a.png', op: 'script', ts: 1, callId: 'x1' },
    { rawPath: 'D:\\Work\\a.png', op: 'script', ts: 5, callId: 'x2' },
    { rawPath: 'D:\\Work\\r.html', op: 'create', ts: 2, callId: 'w1' },
    { rawPath: 'D:\\Work\\r.html', op: 'script', ts: 3, callId: 'x3' },
    { rawPath: 'D:\\Work\\gen.py', op: 'script', ts: 4, callId: 'x4' },
    { rawPath: 'C:\\Users\\u\\AppData\\Local\\Temp\\hub-x\\a.pptx', op: 'script', ts: 6, callId: 'x5' },
    { rawPath: require('node:path').join(require('node:os').tmpdir(), 'shot.png'), op: 'script', ts: 7, callId: 'x6' },
  ]);
  assert.deepEqual(ops.map(o => [o.path, o.op, o.ts]), [['D:\\Work\\a.png', 'script', 5], ['D:\\Work\\r.html', 'create', 2]]);
});

test('脚本生成：transcript 行粗筛认 JSON 原文里的双反斜杠路径，没有这类路径的结果行不留', () => {
  assert.equal(X.rawMayHaveScriptPath('{"type":"tool_result","content":"saved D:\\\\Work\\\\a.pptx"}'), true);
  assert.equal(X.rawMayHaveScriptPath('{"type":"tool_result","content":"D:/Work/b.png ok"}'), true);
  assert.equal(X.rawMayHaveScriptPath('{"type":"tool_result","content":"D:\\\\Work\\\\a.js ok"}'), false);
  assert.equal(X.rawMayHaveScriptPath('{"type":"tool_result","content":"see ./a.png"}'), false);
});

test('脚本生成：建库时已不在的脚本产物不收，Write/Edit 写的照收', () => {
  X.setScriptPathProbe(p => !/gone/.test(p));
  try {
    const ops = X.finalizeFileOps([
      { rawPath: abs('keep.pptx'), op: 'script', ts: 1 },
      { rawPath: abs('gone.pptx'), op: 'script', ts: 2 },
      { rawPath: abs('gone-note.md'), op: 'create', ts: 3 },
    ], ABS);
    assert.deepEqual(ops.map(op => [path.basename(op.path), op.op]), [['keep.pptx', 'script'], ['gone-note.md', 'create']]);
  } finally {
    X.setScriptPathProbe(() => true);
  }
});

test('脚本生成：别的用户目录、回收站、系统与程序目录、系统临时目录、网络共享都不收', () => {
  const os = require('node:os');
  // 当前用户名按产品同一口径取：家目录在用户目录下取那一级名，否则取末级名（绿区等隔离 home 在用户目录深处）。
  const me = (/^[a-z]:[\\/]users[\\/]([^\\/]+)/i.exec(os.homedir()) || [])[1] || path.basename(os.homedir());
  // 用户目录前缀拼出来写，避免测试源码里出现字面的本机用户路径（公开版审计规则）。
  const U = (...parts) => ['C:', 'Users', ...parts].join('\\');
  const bad = [
    U('someone-else', 'Desktop', 'a.pptx'), U('Public', 'Pictures', 'b.png'), U('Default', 'c.png'),
    String.raw`D:\$Recycle.Bin\S-1-5-21\$R1.pptx`, String.raw`C:\Windows\Temp\d.png`, String.raw`C:\Windows\Web\e.jpg`,
    String.raw`C:\ProgramData\f.png`, String.raw`C:\Program Files\App\g.png`, String.raw`C:\Program Files (x86)\App\h.png`,
    '/tmp/i.png', '/var/tmp/j.png', String.raw`\\host\share\k.pptx`,
  ];
  for (const p of bad) assert.equal(X.isExcludedScriptPath(p), true, p);
  for (const p of [String.raw`D:\AIWork\x\方案.pptx`, U(me, 'Desktop', '报告.xlsx'), String.raw`C:\Programs\a.png`, String.raw`D:\Windows-notes\a.png`]) {
    assert.equal(X.isExcludedScriptPath(p), false, p);
  }
});

test('脚本生成：家目录被重定向到用户目录深处（如隔离测试 home）时，自己家目录里的产物照收、别人的照拒', { skip: process.platform !== 'win32' }, () => {
  const { execFileSync } = require('node:child_process');
  const U = (...parts) => path.win32.join('C:\\', 'Users', ...parts);
  const home = U('owner-a', 'green-work', 'runs', '1', 'home');
  const probe = `const X=require(${JSON.stringify(require.resolve('../core/filelib-extract'))});`
    + `console.log(JSON.stringify([X.isExcludedScriptPath(${JSON.stringify(path.win32.join(home, 'Documents', '周报.pptx'))}),`
    + `X.isExcludedScriptPath(${JSON.stringify(U('owner-a', 'Desktop', 'b.png'))}),`
    + `X.isExcludedScriptPath(${JSON.stringify(U('owner-b', 'Desktop', 'c.png'))})]))`;
  const out = execFileSync(process.execPath, ['-e', probe], { env: { ...process.env, USERPROFILE: home, HOME: home }, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(JSON.parse(out.trim()), [false, false, true]);
});

test('写文件工具的正文里恰好有补丁样式的文字：记真正写入的文件，不把正文里的模板当成新建文件（体检 1213）', () => {
  const body = 'def gen(p):\n    return f"""*** Begin Patch\n*** Add File: ${p}prepare.py\n+print(1)\n*** Add File: ${p}run.py\n*** End Patch"""\n';
  const write = X.fileOpsFromCall({ name: 'Write', input: { file_path: abs('tools', 'patchgen.py'), content: body } });
  assert.deepEqual(write.map(o => [o.rawPath, o.op]), [[abs('tools', 'patchgen.py'), 'create']]);
  const edit = X.fileOpsFromCall({ name: 'Edit', input: { file_path: abs('a.py'), old_string: 'x', new_string: '*** Update File: ${load("pdir")}check_traffic.py' } });
  assert.deepEqual(edit.map(o => [o.rawPath, o.op]), [[abs('a.py'), 'modify']]);
  const multi = X.fileOpsFromCall({ name: 'MultiEdit', input: { file_path: abs('b.py'), edits: [{ old_string: 'a', new_string: '*** Begin Patch\n*** Add File: x.py' }] } });
  assert.deepEqual(multi.map(o => o.rawPath), [abs('b.py')]);
  // 真正的 apply_patch 照旧认（原文、套 JSON 的 shell 调用）。
  const patch = '*** Begin Patch\n*** Add File: src/new.js\n+1\n*** End Patch';
  assert.deepEqual(X.fileOpsFromCall({ name: 'apply_patch', input: patch }).map(o => o.rawPath), ['src/new.js']);
  assert.deepEqual(X.fileOpsFromCall({ name: 'shell', input: JSON.stringify({ command: ['apply_patch', patch], workdir: ABS }) }).map(o => o.rawPath), ['src/new.js']);
});

test('没展开的 shell 模板不当文件名：${p}、$(pwd) 丢弃；%20、%ABC%、file:// 编码照收（体检 1213）', () => {
  for (const raw of ['${p}prepare.py', '${load("pdir")}check.py', '$(pwd)/a.md']) assert.equal(X.resolveFilePath(raw, ABS), null, raw);
  assert.ok(X.resolveFilePath(abs('a%20b.md'), null));
  // 真实文件名里可能有 %ABC%，不当变量删掉（审查 P2-2）。
  assert.equal(X.resolveFilePath(abs('%TEMP%', 'a.md'), null), abs('%TEMP%', 'a.md'));
  if (process.platform === 'win32') assert.equal(X.resolveFilePath(String.raw`D:\Work\proj\%TEMP%\a.md`, null), path.normalize(String.raw`D:\Work\proj\%TEMP%\a.md`));
  // file:// 先解码再判断：中文编码后紧跟英文（%ADabc%）不能被误判成变量（审查 P2-2）。
  if (process.platform === 'win32') assert.equal(X.resolveFilePath('file:///D:/Work/proj/%E4%B8%ADabc%20report.md', null), abs('中abc report.md'));
  const ops = X.finalizeFileOps([{ rawPath: '${p}prepare.py', op: 'create', ts: 1 }, { rawPath: 'ok.md', op: 'create', ts: 1 }], ABS);
  assert.deepEqual(ops.map(o => o.path), [abs('ok.md')]);
});

test('补丁工具把补丁放在 content 里照样认；带目标路径的写入调用才跳过正文（审查 P2-1）', () => {
  const patch = '*** Begin Patch\n*** Add File: a.py\n+1\n*** End Patch';
  assert.deepEqual(X.fileOpsFromCall({ name: 'apply_patch', input: { content: patch } }).map(o => o.rawPath), ['a.py']);
  assert.deepEqual(X.fileOpsFromCall({ name: 'apply_patch', input: { patch } }).map(o => o.rawPath), ['a.py']);
  // ACP 工具卡：带 locations 时以 locations 为准，正文里的补丁头不当新文件。
  const acp = X.fileOpsFromCall({ name: 'Write', kind: 'edit', input: { content: patch }, locations: [{ path: abs('real.py') }] });
  assert.deepEqual(acp.map(o => o.rawPath), [abs('real.py')]);
});

test('补丁工具只看工具标识：标题里的文件名带 patch 不算补丁工具（复审 P2-5）', () => {
  const body = '*** Begin Patch\n*** Add File: fixture.py\n+1\n*** End Patch';
  // ACP 工具卡标题带文件名：dispatch.js、patch-notes.md 里的 patch 不能让正文里的补丁头被当成新文件。
  for (const file of ['dispatch.js', 'patch-notes.md']) {
    const acp = X.fileOpsFromCall({ title: `Write ${file}`, kind: 'edit', input: { content: body }, locations: [{ path: abs(file) }] });
    assert.deepEqual(acp.map(o => o.rawPath), [abs(file)], file);
    const named = X.fileOpsFromCall({ name: `Write ${file}`, input: { file_path: abs(file), content: body } });
    assert.deepEqual(named.map(o => o.rawPath), [abs(file)], file);
  }
  // 真正的补丁工具（含带前缀、驼峰写法、多词标题）带着目标路径也照旧在 content 里认补丁（复审 P3-8：带目标路径才真正走到识别逻辑）。
  for (const name of ['apply_patch', 'ApplyPatch', 'mcp__fs__apply_patch', 'patch', 'Apply Patch', 'Apply patch to target.py']) {
    assert.deepEqual(X.fileOpsFromCall({ name, input: { file_path: abs('target.py'), content: body } }).map(o => o.rawPath), ['fixture.py'], name);
  }
  // ACP 多词标题 + locations：补丁涉及的文件都要记下（复审 P2-6）。
  const multi = '*** Begin Patch\n*** Add File: one.py\n+1\n*** Update File: two.py\n@@\n-x\n+y\n*** End Patch';
  const acp = X.fileOpsFromCall({ title: 'Apply Patch', kind: 'edit', input: { content: multi }, locations: [{ path: abs('one.py') }] });
  assert.deepEqual(acp.map(o => o.rawPath), ['one.py', 'two.py']);
  // 名字是空白时退回标题。
  assert.deepEqual(X.fileOpsFromCall({ name: '  ', title: 'apply_patch', input: { file_path: abs('target.py'), content: body } }).map(o => o.rawPath), ['fixture.py']);
});
