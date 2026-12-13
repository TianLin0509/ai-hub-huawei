'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { conversationFiles, matchConversation, groupSearchResults, isExternal, sourceLabel, displayName, initialMode } =
  require('../renderer/file-manager-conversation');

const root = path.resolve('workspace');
const input = path.join(root, 'input', '20261212-对比报告.md');
const sibling = path.join(path.parse(root).root, 'workspace-old', '对比报告.md');
const recent = conversationFiles([
  null, { path: 'relative.txt' }, { path: input.toUpperCase(), timestamp: 1 },
  { path: input, timestamp: 3 }, { path: sibling, timestamp: 4 }, { path: input, timestamp: 2 },
]);
assert.equal(initialMode('one', recent), 'conversation');
assert.equal(initialMode('other', []), 'recent');
assert.equal(initialMode('', recent), 'tree');
assert.deepEqual(recent.map(e => e.path), [sibling, input]);
assert.equal(recent[1].mentionedAt, 3);
assert.equal(recent[1].mtimeMs, undefined);
assert.equal(isExternal(root, sibling), true);
assert.equal(isExternal(root, input), false);
assert.equal(sourceLabel(root, recent[0]), path.dirname(sibling));
assert.equal(sourceLabel(root, recent[1]), 'input');
const sameName = conversationFiles(['甲', '乙'].map(project => ({
  path: path.join(root, '20261212-long-running-experiment', project, 'output', '报告.md'),
})));
assert.equal(sourceLabel(root, sameName[0], sameName), ['…', '甲', 'output'].join(path.sep));
assert.equal(sourceLabel(root, sameName[1], sameName), ['…', '乙', 'output'].join(path.sep));
const remoteDir = conversationFiles([{ path: path.resolve('long-directory-outside-workspace', 'reports', '报告.md') }])[0];
assert.equal(sourceLabel(root, remoteDir), '目录外 · …' + path.sep + 'reports');
assert.equal(displayName(recent[1], recent), path.basename(input));
assert.equal(displayName(recent[1], [recent[1]]), '对比报告.md');
assert.equal(matchConversation(recent, 'input/2026', () => true).length, 1);
assert.equal(matchConversation(recent, '对比报告', () => false).length, 0);
const duplicate = { path: input.toUpperCase() };
const newer = { path: path.join(root, 'another', path.basename(input)), mtimeMs: Date.now() };
assert.deepEqual(groupSearchResults(recent, [duplicate, newer]), [newer]);
const many = conversationFiles(Array.from({ length: 12 }, (_, i) => ({ path: path.join(root, i+'.txt'), timestamp: i })));
assert.equal(many.length, 8);
assert.equal(many[0].mentionedAt, 11);
console.log('file manager conversation files ok');
