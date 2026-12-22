'use strict';
// 输入框「@ 引用文件」在 git 仓库里按 git 清单列候选：被 .gitignore 忽略的构建产物、依赖副本不出现，
// 大仓库只打 @ 时也能列全（旧版遍历目录，到条数上限只找一部分）。不是 git 仓库照旧遍历。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const fileRef = require('../core/composer-file-ref');
const { walkFiles } = require('../core/file-manager-service');

function hasGit() { try { execFileSync('git', ['--version'], { windowsHide: true, stdio: 'ignore' }); return true; } catch { return false; } }

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm4-fileref-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, text = 'x') => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  return { root, write };
}

test('git 仓库：被忽略的构建产物不进候选，已跟踪和未跟踪的文件都在', { skip: !hasGit() && 'git not installed' }, async t => {
  const { root, write } = repo(t);
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  write('.gitignore', 'dist/\n');
  write('src/channel-estimate.js'); write('dist/channel-estimate.js'); write('docs/信道估计.md');
  fileRef._gitCache.clear();
  const r = await fileRef.searchComposerFiles({ root, query: 'channel', walkFiles });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'git');
  assert.deepEqual(r.entries.map(e => e.rel), ['src/channel-estimate.js']);
  assert.equal(r.entries[0].path, path.join(root, 'src', 'channel-estimate.js'));
  const cn = await fileRef.searchComposerFiles({ root, query: '信道', walkFiles });
  assert.deepEqual(cn.entries.map(e => e.rel), ['docs/信道估计.md'], '中文文件名不被转义');
  const dir = await fileRef.searchComposerFiles({ root, query: 'src', walkFiles });
  assert.deepEqual(dir.entries.map(e => [e.rel, e.type]), [['src', 'directory'], ['src/channel-estimate.js', 'file']]);
  const recent = await fileRef.searchComposerFiles({ root, query: '', walkFiles });
  assert.ok(recent.entries.every(e => !e.rel.startsWith('dist/')));
  assert.equal(recent.timedOut, false);
});

test('git 清单里已删除的文件不给候选；git 不可用时照旧遍历目录', async t => {
  const { root, write } = repo(t);
  write('a/keep.txt'); write('a/gone.txt');
  const listGit = async () => ({ files: ['a/keep.txt', 'a/gone.txt'], truncated: false });
  fs.rmSync(path.join(root, 'a', 'gone.txt'));
  const r = await fileRef.searchComposerFiles({ root, query: '.txt', walkFiles, listGit });
  assert.deepEqual(r.entries.map(e => e.rel), ['a/keep.txt']);
  const walked = await fileRef.searchComposerFiles({ root, query: 'keep', walkFiles, listGit: async () => null });
  assert.equal(walked.source, undefined);
  assert.deepEqual(walked.entries.map(e => e.rel), ['a/keep.txt']);
});
