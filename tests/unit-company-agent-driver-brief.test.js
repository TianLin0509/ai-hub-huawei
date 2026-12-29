'use strict';

// 沿用工作台实际的“协作示例”及送达记录。只观察交给框架的文字，不发起组队或模型请求。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { HubMemoryService } = require('../core/hub-memory-service');
const { COMPACTION_MIN_PEAK } = require('../core/context-compaction');
const { TEAM_GUIDE } = require('../core/team-guide');
const { examples } = require('../renderer/coding-launch-examples');
const coding = require('../core/coding-driver').enabled() ? test : test.skip;
const ask = examples.find(e => e.key === 'team').text;

function setup(t, kind, withBase = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-brief-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = { id: 'coding-lead', kind, taskMode: 'standard', companyRoute: 'proxy',
    acpSid: 'a', ccSessionId: 'a', contextUsed: 7500 };
  const rules = withBase ? { version: 'v1', label: '项目', content: '只读梳理，不改文件。' } : null;
  const service = new HubMemoryService({ dataDir: dir, homeDir: dir,
    sessionManager: { getSession: () => s }, hubRules: { injection: () => rules } });
  const wire = (id, confirm = true, text = ask) =>
    service.withHubRules(s.id, text, s.kind, { clientSubmissionId: id }, async message => {
      if (confirm) service.confirmSend({ sessionId: s.id, text: message });
      return message;
    });
  return { s, rules, wire };
}
function full(text) {
  assert.equal(text.split(TEAM_GUIDE).length, 2, '本轮需且只需一份组队指引');
  assert.ok(text.endsWith(ask));
}

for (const kind of ['deepseek-acp', 'codex-resume']) {
  for (const hasRules of [true, false]) coding(kind + ' 已确认指引后只切换精简/标准，不重复发送组队指引，项目规则=' + hasRules, async t => {
    const { s, rules, wire } = setup(t, kind, hasRules);
    const original = await wire('one');
    full(original);
    assert.match(original, /标准模式/);
    if (rules) assert.ok(original.includes(rules.content));
    assert.equal(await wire('two'), ask);
    s.taskMode = 'lean';
    const lean = await wire('three');
    t.diagnostic(JSON.stringify({ kind, hasRules, guide: TEAM_GUIDE.length, overhead: lean.length - ask.length,
      repeat: lean.split(TEAM_GUIDE).length - 1 }));
    assert.equal(lean.includes(TEAM_GUIDE), false, '只切档时重复了整份组队指引');
    assert.match(lean, /精简模式/);
    assert.ok(lean.endsWith(ask));
    if (rules) assert.equal(lean.includes(rules.content), false);
    assert.equal(await wire('three'), lean, '原提交编号重入保留同一份内容');
    assert.equal(await wire('four'), ask);
    s.taskMode = 'standard';
    const standard = await wire('five');
    assert.equal(standard.includes(TEAM_GUIDE), false);
    assert.match(standard, /标准模式/);
    assert.ok(standard.endsWith(ask));
    if (rules) {
      rules.version = 'v2'; rules.content = '测试只看当前目录。';
      const changed = await wire('six');
      assert.ok(changed.includes(rules.content));
      full(changed);
    }
    s.acpSid = s.ccSessionId = 'b';
    full(await wire('seven'));
  });
  coding(kind + ' 未确认、用量未知、压缩后都要恢复完整指引，斜杠命令不改写', async t => {
    const { s, wire } = setup(t, kind);
    full(await wire('unconfirmed', false));
    s.taskMode = 'lean';
    full(await wire('first'));
    s.contextUsed = null;
    s.taskMode = 'standard';
    full(await wire('lost'));
    s.contextUsed = COMPACTION_MIN_PEAK;
    assert.equal(await wire('peak'), ask);
    s.contextUsed = COMPACTION_MIN_PEAK / 2 - 1;
    s.taskMode = 'lean';
    full(await wire('recovered'));
    assert.equal(await wire('next'), ask);
    assert.equal(await wire('slash', true, '/help'), '/help');
  });
}

coding('协作示例对公司与免费模型可见，个人线路和不支持复核的来源不引导', () => {
  const { available } = require('../renderer/coding-launch-examples');
  const driver = require('../core/coding-driver');
  for (const kind of ['claude','codex','deepseek-acp']) {
    for (const source of ['company','gateway','own','local']) {
      const snap = { kind, companyPick: { source } };
      assert.equal(available(snap), ['company','gateway'].includes(source));
      for (const patch of [{ permission:'plan' }, { remote: true }, { leadSid: 'lead' }, { taskMode:'native' }])
        assert.equal(available({ ...snap, ...patch }), false);
    }
    const privateSource = {kind, companyRoute:'proxy', companyUpstream:'gateway', companyPick:{source:'gateway'}, companySourceUnsupported:true};
    assert.equal(available(privateSource), false);
    assert.equal(driver.wantsGuide(privateSource), false);
    assert.equal(driver.canLead(privateSource), false);
  }
});
