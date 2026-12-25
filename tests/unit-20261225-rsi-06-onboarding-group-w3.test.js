'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-6 首启填 Key、建群去重与窗内就地安装（失败留窗提示）、W3 小屏纵向可滚', () => {
  const w3Css = fs.readFileSync(path.join(ROOT, 'renderer', 'styles', 'w3-login.css'), 'utf8');
  const panelRule = w3Css.slice(w3Css.indexOf('.w3-panel'), w3Css.indexOf('}', w3Css.indexOf('.w3-panel')) + 1);
  assert.match(panelRule, /overflow-y:\s*auto/);
  assert.doesNotMatch(panelRule, /overflow:\s*hidden;/);

  const mcmSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'meeting-create-modal.js'), 'utf8');
  const tplBlock = mcmSrc.slice(mcmSrc.indexOf('const GROUP_TEMPLATES = ['), mcmSrc.indexOf('];', mcmSrc.indexOf('const GROUP_TEMPLATES = [')) + 2);
  assert.doesNotMatch(tplBlock, /id:\s*'duo'/);
  assert.match(mcmSrc, /ipcRenderer\.invoke\('cli-tools:install',\s*\{\s*id:\s*cliId\s*\}\)/);
  assert.match(mcmSrc, /安装未完成：\$\{r\?\.error[\s\S]{0,120}?return;\s*\} finally \{/);

  const obSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'onboarding.js'), 'utf8');
  assert.match(obSrc, /require\('\.\/conn-dialog'\)\.openConnDialog/);
});
