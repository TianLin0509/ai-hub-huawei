'use strict';
// #3053：官方市场（cloud）技能装了一部分后只有「仅重试未装工具」，没有卸载。
// 要求：补「移除」，只删这次由 Hub 装进去的那几处；用户自己放的同名技能不能动；分不清来源就不删并说明。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { cardAction } = require('../renderer/skill-plaza-page');

const ID = 'mr-reviewer';
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-rm-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'), data = path.join(base, 'data');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
  const claudeDir = path.join(home, '.claude', 'skills', ID), agentsDir = path.join(home, '.agents', 'skills', ID);
  const writeSkill = (dir, body) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${ID}\ndescription: x\n---\n${body}\n`); };
  // 假官方命令：照真实行为往各目标写（-f 覆盖 Claude 目录；共享目录已有同名就不覆盖、算装上）
  let failAgents = false;
  const agc = { present: () => true, install: async ({ id, targets }) => {
    const installed = [], skipped = [];
    for (const tg of targets.filter(x => x.present)) {
      const dir = path.join(tg.dir, id);
      if (tg.id === 'agents') {
        if (failAgents) { skipped.push({ target: 'agents', reason: '复制技能失败：EPERM' }); continue; }
        if (!fs.existsSync(dir)) writeSkill(dir, '官方正文');
        installed.push({ target: 'agents' });
      } else if (tg.id === 'claude') { fs.rmSync(dir, { recursive: true, force: true }); writeSkill(dir, '官方正文'); installed.push({ target: 'claude' }); }
    }
    return { ok: installed.length > 0, installed, skipped };
  } };
  const cloud = { status: () => ({ enabled: true }), overview: async () => ({ enabled: true, items: [] }), search: async () => ({ enabled: true, items: [] }) };
  // 本机已装扫描：按目录真实存在与否给出（和真实扫描一样，装上后出现本机同名卡片）
  const catalog = () => ({ rows: fs.existsSync(claudeDir) || fs.existsSync(agentsDir) ? [{ type: 'skill', name: ID, displayName: ID,
    sources: [fs.existsSync(claudeDir) && { agent: 'claude', scope: 'user', path: path.join(claudeDir, 'SKILL.md') }, fs.existsSync(agentsDir) && { agent: 'agents', scope: 'user', path: path.join(agentsDir, 'SKILL.md') }].filter(Boolean) }] : [] });
  const svc = new SkillPlazaService({ dataDir: data, homeDir: home, findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {}, inline: true, cloud, agc, catalog });
  return { svc, home, data, claudeDir, agentsDir, writeSkill, setFailAgents: v => { failAgents = v; } };
}

test('装了一部分（共享目录失败）：卡片给「移除」，只删 Hub 装进去的 Claude Code 那处', async t => {
  const s = setup(t);
  s.setFailAgents(true);
  const r = await s.svc.cloudInstall({ kind: 'skill', id: ID });
  assert.deepEqual(r.installed.map(x => x.target), ['claude']);
  assert.deepEqual(r.owned.recorded, ['claude']);
  const list = await s.svc.list({});
  const card = list.items.find(i => i.cloudRemovableId === 'cloud:skill:' + ID && i.use === 'installed');
  assert.ok(card, '本机同名卡片带上可移除标记');
  assert.equal(cardAction(card).op, 'remove');
  const out = await s.svc.remove({ id: 'cloud:skill:' + ID });
  assert.deepEqual(out.removed, ['claude']);
  assert.equal(fs.existsSync(s.claudeDir), false);
  assert.equal((await s.svc.list({})).items.some(i => i.cloudRemovableId), false, '删完记录也清掉');
});

test('共享目录里原本就有用户自己的同名技能：不认领、移除时不动它', async t => {
  const s = setup(t);
  s.writeSkill(s.agentsDir, '我自己写的同名技能');
  const r = await s.svc.cloudInstall({ kind: 'skill', id: ID });
  assert.deepEqual(r.owned.recorded, ['claude']);
  assert.deepEqual(r.owned.notOwned, ['agents']);
  const out = await s.svc.remove({ id: 'cloud:skill:' + ID });
  assert.deepEqual(out.removed, ['claude']);
  assert.match(fs.readFileSync(path.join(s.agentsDir, 'SKILL.md'), 'utf8'), /我自己写的同名技能/, '用户的同名技能原样保留');
});

test('装完后被改过或换成了自己的同名技能：不删，说明原因；跑脚本长出 __pycache__ 不算改过', async t => {
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  fs.mkdirSync(path.join(s.agentsDir, '__pycache__')); fs.writeFileSync(path.join(s.agentsDir, '__pycache__', 'x.pyc'), 'bytecode');
  s.writeSkill(s.claudeDir, '用户改过的正文');
  const out = await s.svc.remove({ id: 'cloud:skill:' + ID });
  assert.deepEqual(out.removed, ['agents']);
  assert.equal(out.kept.length, 1);
  assert.match(out.reasons[0], /内容和 Hub 安装时不一样/);
  assert.match(fs.readFileSync(path.join(s.claudeDir, 'SKILL.md'), 'utf8'), /用户改过的正文/);
  assert.equal(fs.existsSync(s.agentsDir), false);
});

test('没有安装记录（旧版本装的或用户自己放的）：不删，白话说明', async t => {
  const s = setup(t);
  s.writeSkill(s.claudeDir, '来历不明');
  await assert.rejects(() => s.svc.remove({ id: 'cloud:skill:' + ID }), /不是由当前版本的 Hub 记录安装的/);
  assert.equal(fs.existsSync(s.claudeDir), true);
  const list = await s.svc.list({});
  assert.equal(list.items.some(i => i.cloudRemovableId), false, '没有记录就不给移除按钮');
});

test('重装：上次就是 Hub 装的目标照旧认领，指纹刷新后仍能移除', async t => {
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const r2 = await s.svc.cloudInstall({ kind: 'skill', id: ID });
  assert.deepEqual(r2.owned.recorded.sort(), ['agents', 'claude']);
  const out = await s.svc.remove({ id: 'cloud:skill:' + ID });
  assert.deepEqual(out.removed.sort(), ['agents', 'claude']);
});

test('技能目录路径上有联接（junction）：不删', { skip: process.platform !== 'win32' }, async t => {
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const real = path.join(path.dirname(s.home), 'elsewhere');
  fs.renameSync(path.join(s.home, '.claude', 'skills'), real);
  fs.symlinkSync(real, path.join(s.home, '.claude', 'skills'), 'junction');
  const out = await s.svc.remove({ id: 'cloud:skill:' + ID });
  assert.ok(!out.removed.includes('claude'));
  assert.equal(fs.existsSync(path.join(real, ID, 'SKILL.md')), true, '联接另一头的内容不动');
});

test('审查 P0：装着员工助手时，官方技能的台账目录不能把本机卡片排除掉', async t => {
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const installer = require('../core/skill-plaza/installer');
  const ledger = installer.readLedger(s.data);
  ledger['weclaw:demo'] = { at: 'x', source: 'weclaw', targets: [{ target: 'claude', dir: path.join(s.home, '.claude', 'skills', 'weclaw-demo') }] };
  installer.writeLedger(s.data, ledger);
  const { OPS } = require('../core/skill-plaza/ops');
  const out = OPS.scan({ homeDir: s.home, dataDir: s.data, roots: [], targets: s.svc.targets() });
  assert.ok(out.ledgerDirs.includes('weclaw-demo'), '员工助手导入的照旧排除');
  assert.ok(!out.ledgerDirs.includes(ID), '官方技能不排除，照常以本机已装显示');
});

test('审查：读不了的目录（如没权限）不算已删，保留记录并说明', async t => {
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const realLstat = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) { if (String(p) === s.claudeDir) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return realLstat.call(this, p, ...rest); };
  try {
    const out = await s.svc.remove({ id: 'cloud:skill:' + ID });
    assert.ok(!out.removed.includes('claude'));
    assert.match(out.reasons.join(''), /读不了这个目录（EACCES）/);
  } finally { fs.lstatSync = realLstat; }
  assert.equal(fs.existsSync(s.claudeDir), true);
  assert.ok((await s.svc.list({})).items.some(i => i.cloudRemovableId), '记录还在，之后还能再试');
});

test('负责人定：装前已有用户自己的同名技能——先备份再装，告诉他备份在哪；备份失败就不装', async t => {
  const s = setup(t);
  s.writeSkill(s.claudeDir, '我自己的同名技能');
  const r = await s.svc.cloudInstall({ kind: 'skill', id: ID });
  assert.equal(r.backups.length, 1);
  assert.match(fs.readFileSync(path.join(r.backups[0].to, 'SKILL.md'), 'utf8'), /我自己的同名技能/, '用户那份原样在备份里');
  assert.ok(r.backups[0].to.startsWith(path.join(s.data, 'skill-plaza', 'backups')));
  assert.match(r.message, /已备份到/);
  assert.deepEqual(r.owned.recorded.sort(), ['agents', 'claude'], '备份后 Hub 装进去的才认领');
  // 备份失败：不装、说明原因、用户那份不动
  const s2 = setup(t);
  s2.writeSkill(s2.claudeDir, '另一个用户的同名技能');
  const realRename = fs.renameSync;
  fs.renameSync = () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; };
  try { await assert.rejects(() => s2.svc.cloudInstall({ kind: 'skill', id: ID }), /备份失败（EBUSY），为免覆盖没有安装/); }
  finally { fs.renameSync = realRename; }
  assert.match(fs.readFileSync(path.join(s2.claudeDir, 'SKILL.md'), 'utf8'), /另一个用户的同名技能/);
});

test('审查：员工助手 / 社区卡同名时不被官方移除标记劫持；卡片名与目录名大小写不同也认', async t => {
  const { cardAction: ca } = require('../renderer/skill-plaza-page');
  assert.equal(ca({ use: 'installed', source: 'local', cloudRemovableId: 'cloud:skill:x' }).op, 'remove');
  assert.equal(ca({ use: 'installed', source: 'agentcenter', cloudRemovableId: 'cloud:skill:x' }).op, 'manage', '非本机 / 官方卡不认这个标记');
  const calls = [];
  await require('../renderer/skill-catalog').removeSkill({ invoke: async (ch, p) => { calls.push(p.id); return { ok: true, data: { removed: ['claude'] } }; } },
    { id: 'weclaw:demo', source: 'weclaw', cloudRemovableId: 'cloud:skill:demo' });
  assert.deepEqual(calls, ['weclaw:demo']);
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const list = await s.svc.list({});
  assert.ok(list.items.some(i => i.source === 'local' && i.cloudRemovableId === 'cloud:skill:' + ID));
});

test('复核 P1：官方市场要先登录、一处也没装上——用户那份放回原处并告诉他', async t => {
  const s = setup(t);
  s.writeSkill(s.claudeDir, '我自己的同名技能');
  s.svc.agc.install = async () => ({ ok: false, installed: [], skipped: [{ target: 'claude', reason: '官方市场要先登录' }] });
  const r = await s.svc.cloudInstall({ kind: 'skill', id: ID });
  assert.match(fs.readFileSync(path.join(s.claudeDir, 'SKILL.md'), 'utf8'), /我自己的同名技能/, '原处恢复');
  assert.equal(r.backups[0].restored, true);
  assert.match(r.message, /已放回原处/);
});

test('复核 P1：第二处读不了时，第一处已挪走的备份挪回原处，不装', async t => {
  const s = setup(t);
  const caDir = path.join(s.home, '.cac', 'skills', ID);
  s.writeSkill(s.claudeDir, '用户 Claude 那份');
  const { backupUserCopies } = require('../core/skill-plaza/cloud-ledger');
  const targets = [{ id: 'claude', label: 'Claude Code', dir: path.join(s.home, '.claude', 'skills') }, { id: 'codeagent', label: 'CodeAgent', dir: path.join(s.home, '.cac', 'skills') }];
  const realLstat = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) { if (String(p) === caDir) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return realLstat.call(this, p, ...rest); };
  try { assert.throws(() => backupUserCopies(s.data, ID, targets), /CodeAgent 里已有同名技能，但读不了（EACCES），为免覆盖没有安装/); }
  finally { fs.lstatSync = realLstat; }
  assert.match(fs.readFileSync(path.join(s.claudeDir, 'SKILL.md'), 'utf8'), /用户 Claude 那份/, '第一处已挪回');
});

test('复核 P1：本机卡技能名和目录名不同，搜索结果卡也按官方编号认成已装、带移除', () => {
  const { withCloudResults } = require('../renderer/skill-plaza-page');
  const local = { id: 'local:different', source: 'local', name: 'different', use: 'installed', kind: 'skill', cloudRemovableId: 'cloud:skill:demo' };
  const out = withCloudResults([], [{ id: 'cloud:skill:demo', source: 'cloud', name: 'demo', use: 'ok', kind: 'skill' }], [local]);
  assert.equal(out[0].use, 'installed');
  assert.equal(out[0].cloudRemovableId, 'cloud:skill:demo');
});

test('负责人要求：安装记录没写上时，结果里告诉用户这次不能在这里移除', async t => {
  const s = setup(t);
  const installer = require('../core/skill-plaza/installer');
  const real = installer.writeLedger;
  installer.writeLedger = () => { throw new Error('写导入台账失败：EPERM'); };
  let r;
  try { r = await s.svc.cloudInstall({ kind: 'skill', id: ID }); } finally { installer.writeLedger = real; }
  assert.ok(r.installed.length > 0, '安装照常');
  assert.match(r.message, /没能记下来.*以后不能在这里一键移除/);
  const { installSkill } = require('../renderer/skill-catalog');
  const out = await installSkill({ invoke: async () => ({ ok: true, data: r }) }, { id: 'cloud:skill:' + ID, source: 'cloud', cloudKind: 'skill', cloudId: ID, name: ID, displayName: ID });
  assert.match(out.text, /以后不能在这里一键移除/, '界面结果文字里也有');
});

test('负责人抽查 1：用户改过 Hub 装的技能，再装前照样先备份，不被 -f 直接覆盖；没改过的照常重装不备份', async t => {
  const s = setup(t);
  await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const { backupUserCopies } = require('../core/skill-plaza/cloud-ledger');
  const targets = [{ id: 'claude', label: 'Claude Code', dir: path.join(s.home, '.claude', 'skills') }];
  assert.deepEqual(backupUserCopies(s.data, ID, targets), [], '没改过：是 Hub 装的，不备份');
  fs.appendFileSync(path.join(s.claudeDir, 'SKILL.md'), '\n我自己加的一段\n');
  const r = await s.svc.cloudInstall({ kind: 'skill', id: ID });
  const b = (r.backups || []).find(x => x.target === 'claude');
  assert.ok(b, '改过的那份先备份（旧代码：台账有记录就跳过，返回空）');
  assert.match(fs.readFileSync(path.join(b.to, 'SKILL.md'), 'utf8'), /我自己加的一段/);
});

test('负责人抽查 2：跨盘备份时复制成功、删原处中途失败——用备份把原处补回，并说明另一份在哪', async t => {
  const s = setup(t);
  s.writeSkill(s.claudeDir, '用户跨盘那份');
  fs.writeFileSync(path.join(s.claudeDir, 'extra.txt'), '第二个文件');
  const { backupUserCopies } = require('../core/skill-plaza/cloud-ledger');
  const targets = [{ id: 'claude', label: 'Claude Code', dir: path.join(s.home, '.claude', 'skills') }];
  const realRename = fs.renameSync, realRm = fs.rmSync;
  let failedOnce = false;
  fs.renameSync = () => { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; };
  // 删原处：先删掉一个文件再因占用失败（模拟删到一半）
  fs.rmSync = function (p, ...rest) {
    if (!failedOnce && path.resolve(String(p)) === path.resolve(s.claudeDir)) { failedOnce = true; fs.unlinkSync(path.join(s.claudeDir, 'SKILL.md')); const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
    return realRm.call(this, p, ...rest);
  };
  let err;
  try { backupUserCopies(s.data, ID, targets); } catch (e) { err = e; } finally { fs.renameSync = realRename; fs.rmSync = realRm; }
  assert.ok(err, '备份失败就不装');
  assert.match(fs.readFileSync(path.join(s.claudeDir, 'SKILL.md'), 'utf8'), /用户跨盘那份/, '原处已用备份补回（旧代码：原文件没了）');
  assert.match(err.message, /原处已补回完整，另有一份副本在 .*skill-plaza[\\/]backups/);
});

test('负责人抽查 2（同类）：官方安装抛错、用户那份放不回原处时，报错里带备份位置', async t => {
  const s = setup(t);
  s.writeSkill(s.claudeDir, '用户那份');
  s.svc.agc.install = async ({ id }) => { s.writeSkill(path.join(s.home, '.claude', 'skills', id), '半截官方内容'); throw new Error('官方命令异常退出'); };
  await assert.rejects(() => s.svc.cloudInstall({ kind: 'skill', id: ID }), err => {
    assert.match(err.message, /官方命令异常退出/);
    assert.match(err.message, /原位置已有内容，你的那份留在 .*skill-plaza[\\/]backups/, '旧代码：restoreUnused 的说明被丢掉');
    return true;
  });
});

test('核对 P1：界面结果文字带上备份的说明（放不回原处、备份没删干净），不只笼统说「已备份到」', async () => {
  const { installSkill } = require('../renderer/skill-catalog');
  const note = '原位置已有内容，你的那份留在 D:\\data\\skill-plaza\\backups\\x';
  const ipc = { invoke: async () => ({ ok: true, data: { ok: false, installed: [], skipped: [{ target: 'claude', reason: '写入失败' }], backups: [{ target: 'claude', label: 'Claude Code', to: 'D:\\data\\skill-plaza\\backups\\x', note }] } }) };
  const r = await installSkill(ipc, { id: 'cloud:skill:x', source: 'cloud', cloudKind: 'skill', cloudId: 'x', name: 'x' }, {});
  assert.ok(r.text.includes(note), r.text);
});
