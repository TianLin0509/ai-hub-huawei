'use strict';
// 只读安装程序自带的官方办公技能。没有个人用户技能、账号、模型调用或业务动作。
// 拿到安装票据后只写本次临时主目录，按测试工具核对 SKILL.md 并逐项移除。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { installPaths } = require('../core/weclaw-link');
const { weclawRoots } = require('../core/skill-plaza/weclaw-source');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { createHubCliService } = require('../core/hub-cli/service');
const { buildRequest } = require('../scripts/hub');

const out = { stage: 'vendor', checks: [] };
function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
async function run() {
  const exe = installPaths().find(file => fs.existsSync(file) && fs.lstatSync(file).isFile());
  assert(exe);
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hub-skill-office-'));
  const homeDir = path.join(root, 'home'), dataDir = path.join(root, 'data');
  let cli;
  try {
    const ca = path.join(homeDir, '.cac'), cc = path.join(homeDir, '.claude');
    for (const d of [ca, cc, dataDir, path.join(homeDir, '.agents')]) fs.mkdirSync(d, { recursive: true });
    const roots = weclawRoots(homeDir, exe).filter(full => full.startsWith(path.dirname(exe) + path.sep) && fs.existsSync(full));
    assert(roots.length);
    const service = new SkillPlazaService({ homeDir, dataDir, roots, findInstall: () => exe, locateInstall: async () => ({}),
      expertsReader: { listCodeAgentExperts: () => ({ items: [] }) }, log() {} });
    cli = createHubCliService({ dataDir, deps: { getSession: id => ({ id, kind: 'codeagent', status: 'idle' }), skillPlaza: () => service } });
    const command = (...args) => {
      const req = buildRequest(['skill', ...args]);
      return cli.invoke('company-test', req.action, req.args);
    };
    out.stage = 'scan';
    const at = performance.now();
    const batch = await service.list();
    const items = batch.items.filter(it => it.source === 'weclaw');
    out.scan = { ms: Math.round(performance.now() - at), roots: roots.length, items: items.length,
      direct: items.filter(i => i.use === 'ok').length, convert: items.filter(i => i.use === 'fix').length,
      delegate: items.filter(i => i.use === 'delegate').length };
    if (process.argv.includes('--spoken')) {
      out.stage = 'source-questions';
      const overview = await command('find', '--query', '员工助手');
      const minute = await command('find', '--query', '员工助手 会议纪要');
      assert(overview.matched >= items.length && minute.results[0]?.name === 'weclaw-meeting-wenote');
      const a = out.spoken = { lists: 0, minutes: 0, available: overview.matched, matches: minute.matched };
      for (const query of ['下载员工助手的skill', '员工助手有哪些技能', '员工助手的 skill 有哪些', '员工助手的技能列表', '请问员工助手都有什么技能']) {
        const v = await command('find', '--query', query);
        assert(v.matched === overview.matched && v.results.length && v.results.every(r => r.source === 'weclaw'));
        a.lists++;
      }
      for (const query of ['员工助手 会议纪要', '员工助手 的 会议纪要 技能', '从员工助手下载会议纪要 skill', '帮我从员工助手安装会议纪要', '帮我给 DSH 安装员工助手的会议纪要技能']) {
        const v = await command('find', '--query', query);
        assert(v.matched === minute.matched && v.results[0]?.name === minute.results[0].name && v.results[0].source === 'weclaw');
        assert(v.target === (query.includes('DSH') ? 'dsh' : 'codeagent'));
        a.minutes++;
      }
    }
    if (process.argv.includes('--replay')) {
      out.stage = 'replay';
      // 核实原问题的备选项数量、实际名次和是否能装。只记录已知技能的数字，不保留或输出安装编号。
      const sample = new Map([[301, 'weclaw-meeting-wenote'], [303, 'itimes-approve'], [325, 'personal-leave']]);
      const example = async (number, args, reply) => {
        if (!sample.has(number)) return;
        const index = reply.results.findIndex(it => it.name === sample.get(number));
        const item = reply.results[index];
        (out.examples ||= []).push([number, reply.matched, index + 1, !!item?.ticket, item?.note === '需要在员工助手内使用']);
        // 只接受脱敏示例中用户点名的两项和首选位置。示例编号不是原会话的安装能力。
        // 重新查到同一个原厂条目后，从当前隔离会话取一次性编号，所有路径必须在临时目录。
        const selection = process.argv.indexOf('--example-choices');
        if (selection === -1) return;
        const choices = JSON.parse(Buffer.from(process.argv[selection + 1], 'base64url').toString('utf8'));
        const picked = choices[number];
        if (!picked) return;
        const client = number === 303 ? 'claude' : 'codeagent';
        const parent = path.join(client === 'claude' ? cc : ca, 'skills');
        assert([301, 303].includes(number) && picked === index + 1 && index === 0 && reply.target === client);
        assert(item.ticket && item.source === 'weclaw' && !item.installed && !item.note);
        const source = items.find(row => row.name === item.name);
        const entry = path.join(source.path, 'SKILL.md');
        assert(roots.some(base => entry.startsWith(base + path.sep)));
        const before = digest(entry);
        const installed = await command('install', '--ticket', item.ticket);
        assert(installed.status === 'written' && installed.target === client);
        const dest = path.resolve(parent, installed.entry);
        assert(path.dirname(dest) === parent && parent.startsWith(root + path.sep));
        assert(fs.statSync(path.join(dest, 'SKILL.md')).size > 0);
        await assert.rejects(command('install', '--ticket', item.ticket), /重新查找/);
        const confirmed = (await command(...args)).results.find(row => row.name === item.name);
        assert(confirmed?.installed && !confirmed.ticket);
        const removed = await service.remove({ id: source.id, targets: [client] });
        assert(removed.removed.length === 1 && removed.removed[0].target === client);
        assert(!fs.existsSync(dest) && before === digest(entry));
        (out.verifiedChoices ||= []).push([number, picked, client]);
      };
      out.replay = await require('./helpers/20261227-skill-command-replay')(command, process.argv[process.argv.indexOf('--replay') + 1], example);
      if (process.argv.includes('--example-choices')) assert.equal(out.verifiedChoices?.length, 2);
      if (process.argv.includes('--replay-only')) { out.stage = 'done'; return; }
    }
    const scope = process.argv.includes('--multi');
    const extra = scope ? batch.targets.filter(x => x.present && ['claude', 'agents', 'dsh'].includes(x.id)) : [];
    const poolTest = process.argv.includes('--pool');
    const pool = require('../core/codeagent-pool');
    const account = poolTest ? pool.accountDir(dataDir, pool.addAccount(dataDir, { personalDir: ca })) : null;
    const backups = path.join(dataDir, 'skill-plaza', 'backups');
    if (poolTest) out.pool = { verified: 0, archived: 0, readable: 0, staleAfterRemoval: 0 };
    const inside = dir => { const rel = path.relative(root, dir); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
    if (scope) {
      assert(extra.length >= 2 && extra.every(x => inside(x.dir)));
      out.multi = { checked: {}, removedSeparately: 0, delegated: 0 };
    }
    const cases = [
      ['帮我装一个能填工时的技能', 'itimes-timesheet'], ['员工助手 会议纪要', 'weclaw-meeting-wenote'],
      ['给我装个能审批工时的技能', 'itimes-approve'], ['给我找个写胶片的技能', 'ppt'],
      ['请帮忙搜一下请假', 'personal-leave'], ['帮我装一个能查资料的技能', 'weclaw-search'],
    ];
    const original = cases.length;
    if (process.argv.includes('--all')) {
      for (const row of items) {
        if (!cases.some(([, key]) => key === row.name || key === row.directoryAlias)) cases.push([row.name, row.name]);
      }
      assert.equal(cases.length, items.length);
    }
    for (const [q, exact] of cases) {
      const detail = { name: out.checks.length < original ? exact : 'item-' + (out.checks.length + 1) };
      out.checks.push(detail);
      out.stage = 'search';
      const find = () => command('find', '--query', q, '--source', 'weclaw');
      const answer = await find();
      const item = items.find(i => i.name === exact || i.directoryAlias === exact);
      const rank = answer.results.findIndex(x => x.name === item?.name);
      detail.position = rank + 1;
      if (item?.directoryAlias === exact) {
        detail.alias = true;
        assert.equal(answer.results.filter(x => x.name === exact).length, 0);
      }
      if (item?.use === 'delegate') {
        assert(rank >= 0 && !answer.results[rank].ticket);
        for (const x of extra) {
          const result = await command('find', '--query', q, '--source', 'weclaw', '--target', x.id === 'agents' ? 'codex' : x.id);
          const row = result.results.find(y => y.name === item.name);
          assert(row && !row.ticket && row.note === '需要在员工助手内使用');
          out.multi.delegated++;
        }
      }
      if (!item || !answer.results[rank]?.ticket) {
        detail.reason = item?.use || 'absent';
        if (item?.use === 'delegate') assert.equal(answer.results[rank].note, '需要在员工助手内使用');
        continue;
      }
      const entry = path.join(item.path, 'SKILL.md');
      assert(roots.some(dir => entry.startsWith(dir + path.sep)));
      const before = digest(entry);
      out.stage = 'install';
      const start = performance.now();
      let result;
      try { result = await command('install', '--ticket', answer.results[rank].ticket); }
      catch (error) {
        detail.reason = /同名/.test(error.message) ? 'exists' : 'install';
        if (/^(?:[a-z0-9][a-z0-9-]{1,55})$/.test(item.name)) detail.entry = item.name;
        continue;
      }
      detail.ms = Math.round(performance.now() - start);
      assert(result.status === 'written' && result.target === 'codeagent');
      const dest = path.join(ca, 'skills', result.entry);
      out.stage = 'read-back';
      assert(fs.statSync(path.join(dest, 'SKILL.md')).size > 0);
      assert(!fs.existsSync(path.join(cc, 'skills', result.entry)) && !fs.existsSync(path.join(homeDir, '.agents/skills', result.entry)));
      const again = (await find()).results.find(x => x.name === item.name);
      assert(again?.installed && !again.ticket);
      // 只用本次新建的两个空配置目录，核对下一次 CodeAgent 启动前真正走的同步逻辑。
      const mirrored = poolTest ? path.join(account, 'skills', result.entry, 'SKILL.md') : null;
      const archivedBefore = new Set(poolTest && fs.existsSync(backups) ? fs.readdirSync(backups) : []);
      const sync = () => {
        assert(inside(account) && inside(mirrored));
        fs.mkdirSync(account, { recursive: true });
        const report = pool.syncSharedConfig(ca, account, fs, { routeSwitch: false });
        assert.equal(report.errors.length, 0);
      };
      if (poolTest) {
        out.stage = 'account-sync';
        sync();
        assert.equal(digest(mirrored), digest(path.join(dest, 'SKILL.md')));
        out.pool.verified++;
        detail.synced = digest(mirrored);
      }
      const live = new Map([['codeagent', dest]]);
      for (const target of extra) {
        out.stage = 'add-' + target.id;
        const name = target.id === 'agents' ? 'codex' : target.id;
        const purpose = item.name === 'weclaw-meeting-wenote' ? '帮我给 ' + name + ' 装员工助手的会议纪要技能' : q;
        const search = () => command('find', '--query', purpose, '--source', 'weclaw', '--target', name);
        const item2 = (await search()).results.find(x => x.name === item.name);
        assert(item2?.ticket && !item2.installed);
        const reply = await command('install', '--ticket', item2.ticket);
        assert(reply.status === 'written' && reply.target === name && reply.entry === result.entry);
        const dir = path.join(target.dir, reply.entry);
        assert(inside(dir) && fs.statSync(path.join(dir, 'SKILL.md')).size > 0);
        const check = (await search()).results.find(x => x.name === item.name);
        assert(check?.installed && !check.ticket);
        live.set(target.id, dir);
        out.multi.checked[name] = (out.multi.checked[name] || 0) + 1;
      }
      out.stage = 'remove';
      for (const [target, dir] of live) {
        const reply = await service.remove({ id: item.id, targets: [target], archivePool: poolTest && target === 'codeagent' });
        if (poolTest && target === 'codeagent') out.pool.archived += reply.poolCopies?.archived || 0;
        assert(reply.removed.length === 1 && reply.removed[0].target === target);
        live.delete(target);
        assert(!fs.existsSync(dir) && before === digest(entry));
        for (const left of live.values()) assert(fs.statSync(path.join(left, 'SKILL.md')).size > 0);
        if (scope) out.multi.removedSeparately++;
      }
      if (poolTest) {
        out.stage = 'account-rescan';
        sync();
        if (fs.existsSync(mirrored)) out.pool.staleAfterRemoval++;
        const folders = fs.existsSync(backups) ? fs.readdirSync(backups).filter(d => !archivedBefore.has(d)) : [];
        if (folders.length === 1) {
          const saved = path.join(backups, folders[0], result.entry, 'SKILL.md');
          assert(inside(saved));
          if (fs.existsSync(saved) && digest(saved) === detail.synced) out.pool.readable++;
        }
        delete detail.synced;
      }
      detail.verified = true;
    }
    out.stage = 'done';
    const durations = out.checks.filter(d => d.verified).map(d => d.ms).sort((a, b) => a - b);
    out.installed = durations.length;
    out.p50 = durations[Math.ceil(durations.length * 0.5) - 1];
    out.p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    out.positions = out.checks.filter(d => d.position === 1).length;
    out.delegated = out.checks.filter(d => d.reason === 'delegate').length;
    out.failures = out.checks.filter(d => d.position !== 1 || (!d.verified && d.reason !== 'delegate'));
    out.checks = out.checks.slice(0, original);
    assert.equal(out.failures.length, 0);
    if (scope) assert.equal(out.multi.removedSeparately, out.installed * (1 + extra.length));
    if (poolTest) {
      out.stage = 'account-check';
      assert.equal(out.pool.verified, out.installed);
      assert.equal(out.pool.staleAfterRemoval, 0);
      assert.equal(out.pool.archived, out.installed);
      assert.equal(out.pool.readable, out.installed);
      out.stage = 'done';
    }
  } finally {
    cli?.stop();
    if (path.dirname(root) === tmp && path.basename(root).startsWith('hub-skill-office-')) fs.rmSync(root, { recursive: true, maxRetries: 3 });
  }
}
run().catch(e => { out.error = e.code || e.name; out.line = String(e.stack).match(/skill-employee\.js:(\d+)/)?.[1]; process.exitCode = 1; })
  .finally(() => console.log(JSON.stringify(out)));
