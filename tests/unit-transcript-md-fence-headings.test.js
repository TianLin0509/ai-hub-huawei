'use strict';
// 会话 md 导出：代码块里的「# 注释」不转义，围栏外的行首标题照旧转义（Issue #969）。
const test = require('node:test'), assert = require('node:assert/strict');
const { quoteHeadings } = require('../core/session-transcript-md');

test('``` 围栏里的 # 注释原样保留，围栏外的标题照旧转义', () => {
  const out = quoteHeadings('安装：\n```bash\n# install deps\npip install x\n```\n# 真标题');
  assert.equal(out, '安装：\n```bash\n# install deps\npip install x\n```\n\\# 真标题');
});

test('~~~ 围栏、缩进不超过 3 格的围栏、长围栏需同字符且不短于开围栏才算关闭', () => {
  assert.equal(quoteHeadings('~~~\n# a\n~~~\n# b'), '~~~\n# a\n~~~\n\\# b');
  assert.equal(quoteHeadings('   ```py\n# a\n   ```\n# b'), '   ```py\n# a\n   ```\n\\# b');
  // ```` 开的围栏，里面的 ``` 和 ~~~ 不算关闭
  assert.equal(quoteHeadings('````\n```\n# a\n~~~\n# b\n````\n# c'), '````\n```\n# a\n~~~\n# b\n````\n\\# c');
});

test('4 格缩进不是围栏；未闭合的围栏到结尾都按代码处理', () => {
  assert.equal(quoteHeadings('    ```\n# a'), '    ```\n\\# a');
  assert.equal(quoteHeadings('```\n# a\n# b'), '```\n# a\n# b');
});

test('原有行为：普通文本里的行首标题全部转义，非标题的 # 不动', () => {
  assert.equal(quoteHeadings('# 一\n正文 # 不动\n###### 六\n#没空格'), '\\# 一\n正文 # 不动\n\\###### 六\n#没空格');
  assert.equal(quoteHeadings(''), '');
  assert.equal(quoteHeadings(null), '');
});
