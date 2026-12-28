'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { skillGuideFor, installRestricted } = require('../core/skill-plaza/guide');
const { W3Reader } = require('../core/w3-reader/service');
const { htmlToText } = require('../core/w3-reader/policy');
const enabled = { target: 'company', featureEnabled: key => key === 'w3Reader' };
const disabled = { target: 'company', featureEnabled: () => false };

test('本机计划、受限工作区和只读成员仍能看到资料入口，不获得安装权限', () => {
  for (const kind of ['claude', 'claude-resume', 'codeagent', 'codeagent-resume', 'deepseek-claude']) {
    for (const item of [{ permissionMode: 'plan' }, { workspaceGuard: true }, { memberGuard: true },
      { hubTeamMember: true }, { memberReadOnly: true }, { readOnly: true }]) {
      const opts = { kind, ...item };
      assert(installRestricted(opts));
      const guide = skillGuideFor(opts, enabled);
      assert(guide && /hub w3 search/.test(guide.text) && /hub w3 read/.test(guide.text));
      assert.doesNotMatch(guide.text, /hub skill|find-skill|安装/);
      assert.equal(skillGuideFor(opts, disabled), null);
    }
  }
  for (const item of [{ purpose: 'assistant' }, { visitorAccess: true }, { autonomous: true }, { meetingId: 'group' },
    { codeagentRemote: true }, { hiddenFromSidebar: true }, { kind: 'codex', nativeCodex: true },
    { kind: 'codex', runtimeBackend: 'codex-app-server' }]) {
    assert.equal(skillGuideFor({ kind: 'codeagent', readOnly: true, ...item }, enabled), null);
  }
});

function fixture(body, via = 'weclaw') {
  const counts = { center: 0, fail: 0, succeed: 0 };
  const reader = new W3Reader({ domain: () => 'example.com', logger: { log() {} },
    weclaw: { usable: () => via === 'weclaw', fail() { counts.fail++; }, succeed() { counts.succeed++; },
      fetchPage: async () => ({ ok: true, title: '3MS', content: body }) },
    center: () => ({ withPage: (_, next) => next({}) }),
    runInEdge: async () => {
      counts.center++;
      return { ok: true, value: { text: via === 'weclaw' ? '浏览器读到的正文' : body, title: '3MS' } };
    } });
  return { counts, read: () => reader.read({ url: 'https://3ms.example.com/doc/1' }) };
}

const deep = value => '<!DOCTYPE html><html><head data-id="title"><title>3MS</title><meta charset="utf-8"></head>' +
  '<body><header></header>' + '<div>   \n'.repeat(35) + value + '</div>\n'.repeat(35) + '</body></html>';

test('员工助手完整 HTML 的标题和空白不冒充正文，加载页交给浏览器，不记为通道故障', async () => {
  const { read, counts } = fixture(deep('<span>正在加载中</span>，请稍候…'));
  const result = await read();
  assert.equal(result.via, 'center');
  assert.equal(result.text, '浏览器读到的正文');
  assert.deepEqual(counts, { center: 1, fail: 0, succeed: 0 });
  assert.equal(htmlToText('<title>站点</title><header>栏目</header>').trim(), '栏目');
});

test('明确拒绝访问时不再换入口，大段空白或站点标题不能让拒绝页变成正文', async () => {
  for (const { read, counts } of [fixture(deep('您没有权限访问该页面。')), fixture('没有权限' + '\n'.repeat(256) + '查看该文档', 'center')]) {
    const r = await read();
    assert(!r.ok && !r.text && r.code === 'no-access');
    assert.equal(counts.succeed, 0);
    assert.equal(counts.fail, 0);
  }
  const blocked = fixture(deep('Access denied'));
  assert.equal((await blocked.read()).code, 'no-access');
  assert.equal(blocked.counts.center, 0);
});

test('普通文章可以讲解加载和权限问题，标题不混进正文', async () => {
  const { read } = fixture(deep('<h1>权限排查</h1><p>页面显示 Access denied。这里说明申请权限后如何核对。</p>'));
  const r = await read();
  assert.equal(r.via, 'weclaw');
  assert.match(r.text, /^权限排查/);
  assert.doesNotMatch(r.text, /3MS/);
});
