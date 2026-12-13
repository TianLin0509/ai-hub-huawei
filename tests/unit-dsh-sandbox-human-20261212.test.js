'use strict';
// W2 C 项（2026-12-12）：DSH 卡片里工具被沙箱拦下时，工具行和「工具 N 条」摘要给人话；只认 DSH 两句固定原文，认不出不猜。
// 原文取自 326 真包绿区实测（DSH 卡片、每次询问档、往工作目录外写文件）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { toolHumanSummary, sandboxBlockKind } = require('../core/human-readable');

const DENIED = '[{type: content, content: {type: text, text: Error: [sandbox: file access denied under read-only mode] [sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]}}]';
const REJECTED = '[{type: content, content: {type: text, text: Error: the user rejected escalating this operation to "danger-full-access"; it stays denied, so stop and explain instead of working around it}}]';

test('只读档写入被拦：工具行显示「被沙箱拦下」和下一步', () => {
  const h = toolHumanSummary({ name: 'write', input: { path: 'C:/x/a.txt' }, result: DENIED, status: 'failed' });
  assert.equal(h.statusText, '被沙箱拦下');
  assert.equal(h.tone, 'bad');
  assert.equal(h.title, 'write');
  assert.match(h.lines.join(''), /允许一次/);
  assert.equal(sandboxBlockKind(DENIED), 'denied');
});

test('用户拒绝放行：显示「你没放行」，优先于只读被拦', () => {
  const h = toolHumanSummary({ name: 'write', result: DENIED + REJECTED, status: 'failed' });
  assert.equal(h.statusText, '你没放行');
  assert.equal(sandboxBlockKind(REJECTED), 'rejected');
});

test('认不出的失败不猜：普通报错、近似措辞都不当成沙箱拦截', () => {
  assert.equal(sandboxBlockKind('Error: ENOENT: no such file or directory'), '');
  assert.equal(sandboxBlockKind('sandbox error: something else'), '');
  assert.equal(sandboxBlockKind(''), '');
  assert.equal(toolHumanSummary({ name: 'write', result: 'Error: disk full', status: 'failed' }), null);
});

test('审查 W2-C P1：只认失败的工具；MCP 工具不认；主题取被拦的路径；下一步指向「自动编辑」', () => {
  assert.equal(toolHumanSummary({ name: 'Read', input: { file_path: 'core/human-readable.js' }, result: DENIED, status: 'completed' }), null, '成功读到含字样的文件不算');
  const mcp = toolHumanSummary({ name: 'mcp__hub_assistant__session_evidence', result: JSON.stringify({ text: 'the user rejected escalating this operation' }), status: 'failed' });
  assert.notEqual(mcp && mcp.statusText, '你没放行', 'MCP 工具不被沙箱人话劫持');
  const h = toolHumanSummary({ name: 'write', input: { id: 't1', type: 'acpTool', title: 'write', path: 'C:/outside/a.txt' }, result: DENIED, isError: true });
  assert.equal(h.subject, 'C:/outside/a.txt');
  assert.match(h.lines.join(''), /自动编辑/);
  assert.doesNotMatch(h.lines.join(''), /换成「编辑前确认」/);
  const cmd = toolHumanSummary({ name: 'pwsh', input: { title: 'pwsh', command: 'Set-Content x.txt hi' }, result: DENIED, status: 'failed' });
  assert.equal(cmd.subject, 'Set-Content x.txt hi');
});
