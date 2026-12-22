'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cards, repos, readInner } = require('../core/skill-plaza/inner-catalog');
const { codehubIssue: site } = require('../core/app-update/openx-config');
const { buildItems } = require('../renderer/skill-catalog');

test('内源多清单按仓库和类型去重，仅信任内源项目地址', () => {
  const name = 'developer-test-agent';
  const list = [{ name }, { name }, { name, kind: 'skill' }, { name, kind: 'mcp' }];
  const rows = cards(repos[1], { url: site.repoUrl, list });
  assert.deepEqual(rows.map(x => x.kind), ['extension','skill','mcp']);
  assert.ok(rows.every(x => x.source === 'inner' && x.use === 'unavailable'));
  assert.equal(buildItems({cloudItems: rows.concat(rows)}).length, 3);
  assert.throws(() => cards(repos[1], { url: 'https://example.org/', list }));
});

test('用户未登录时不查内源索引，退出时不误报登录', async () => {
  const ac = new AbortController();
  const center = { withPage: async (_, visit) => visit({
    send: async () => { ac.abort(); return {}; }, get closed() { return ac.signal.aborted; },
  }) };
  assert.deepEqual(await readInner(center, ac.signal), { ok: false, aborted: true });
  assert.equal((await readInner({ withPage: async () => ({ ok: false, needsLogin: true }) }, new AbortController().signal)).needsLogin, true);
});
