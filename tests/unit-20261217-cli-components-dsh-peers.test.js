'use strict';
// DSH 0.3 坏包（2026-12-16）：legacy-peer-deps 装出来的运行环境缺必需 peer（dsh-app-boot 要 cordis-plugin-group），
// 旧打包脚本只查两个入口文件、拦不住。missingPeers 按 Node 解析规则逐包核对必需 peer（optional 的不算）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { missingPeers, missingPeerSpecs } = require('../scripts/build-cli-components.js');

function tree(t) {
  const nm = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peers-')), 'node_modules');
  t.after(() => fs.rmSync(path.dirname(nm), { recursive: true, force: true }));
  const pkg = (rel, json) => { fs.mkdirSync(path.join(nm, rel), { recursive: true }); fs.writeFileSync(path.join(nm, rel, 'package.json'), JSON.stringify(json)); };
  return { nm, pkg };
}

test('缺必需 peer 会报出来，并给出补装用的版本范围', t => {
  const { nm, pkg } = tree(t);
  pkg('@deepseek-ai/dsh-app-boot', { name: '@deepseek-ai/dsh-app-boot', peerDependencies: { '@deepseek-ai/cordis-plugin-group': '~1.2.1', 'opt-peer': '*' }, peerDependenciesMeta: { 'opt-peer': { optional: true } } });
  assert.deepEqual(missingPeers(nm), ['@deepseek-ai/dsh-app-boot 要 @deepseek-ai/cordis-plugin-group']);
  assert.deepEqual(missingPeerSpecs(nm), { '@deepseek-ai/cordis-plugin-group': '~1.2.1' });
});

test('peer 在上层 node_modules 或嵌套位置都算找得到', t => {
  const { nm, pkg } = tree(t);
  pkg('@deepseek-ai/cordis-plugin-group', { name: '@deepseek-ai/cordis-plugin-group' });
  pkg('@deepseek-ai/dsh-app-boot', { name: '@deepseek-ai/dsh-app-boot', peerDependencies: { '@deepseek-ai/cordis-plugin-group': '~1.2.1' } });
  pkg('a/node_modules/b', { name: 'b', peerDependencies: { c: '1' } });
  pkg('a', { name: 'a' });
  pkg('a/node_modules/c', { name: 'c' });
  assert.deepEqual(missingPeers(nm), []);
});
