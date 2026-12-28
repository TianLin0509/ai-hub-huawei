'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { cards, remember, resolve, repos } = require('../core/skill-plaza/inner-catalog');
const { materialize, manifest, checkedFile, publish } = require('../core/skill-plaza/inner-install');
const { codehubIssue: site } = require('../core/app-update/openx-config');
const { BUNDLE_FILE } = require('../core/codeagent-bundled-skills');
const { removeInstalled, ownedIds } = require('../core/skill-plaza/cloud-ledger');
const { invoke } = require('../core/skill-plaza/agent');
const hash = (name, b) => crypto.createHash(name).update(b).digest('hex');
const repo = repos.find(r => r.skills);
const folder = 'skills/test/company-team';
const commit = 'a'.repeat(40);
const sample = () => fs.readFileSync(BUNDLE_FILE);
function fixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hub-skill-source-'));
  t.after(() => {
    assert.equal(path.dirname(root), tmp);
    fs.rmSync(root, { recursive: true, maxRetries: 4 });
  });
  const dataDir = path.join(root, 'data'), homeDir = path.join(root, 'home'), stage = path.join(root, 'stage');
  for (const d of [dataDir, stage, path.join(homeDir, '.cac'), path.join(homeDir, '.claude')]) fs.mkdirSync(d, { recursive: true });
  const bodies = [sample(), Buffer.from('使用说明\n')];
  const rows = ['SKILL.md', 'docs/readme.md'].map((name, i) => ({
    path: folder + '/' + name, type: 'blob', mode: '100644', id: hash('sha1', Buffer.concat([
      Buffer.from('blob ' + bodies[i].length + '\0'), bodies[i]])),
  }));
  const entries = rows.map(r => ({ ...r, rel: r.path.slice(folder.length + 1) }));
  const list = [{ name: 'company-team', kind: 'skill', folder, entries }];
  const raws = rows.map((r, i) => ({ file_path: r.path, blob_id: r.id, encoding: 'base64', content: bodies[i].toString('base64'),
    content_sha256: hash('sha256', bodies[i]), size: bodies[i].length }));
  const calls = [];
  const read = async suffix => {
    calls.push(suffix);
    const url = site.origin + '/api/v4/projects/' + repo.id + '/repository/' + suffix;
    if (suffix === 'branches/master') return { value: { commit: { id: commit } }, url };
    assert.equal(new URL(url).searchParams.get('ref'), commit);
    if (suffix.startsWith('tree?')) return { value: rows, total: rows.length, url };
    const body = raws.find(x => suffix === 'files/' + encodeURIComponent(x.file_path) + '?ref=' + commit);
    assert(body);
    return { value: body, url };
  };
  const cloud = { dataDir, origin: () => site.origin, status: () => ({ enabled: true }), now: Date.now };
  const items = cards(repo, { url: site.repoUrl, list });
  const record = remember(cloud, { ok: true, at: Date.now(), origin: site.origin, items, length: items.length });
  const ref = resolve(cloud, record.items[0].id);
  const service = new SkillPlazaService({ dataDir, homeDir, cloud, findInstall: () => false,
    locateInstall: async () => ({}), inline: true, log() {}, expertsReader: { listCodeAgentExperts: () => ({ items: [] }) } });
  const signal = new AbortController().signal;
  return { dataDir, homeDir, stage, service, cloud, record, items, list, rows, raws, entries, ref, calls, read, signal };
}

test('内源目录判别完整文档包、含脚本、旧缓存、插件、同名目录及切换来源', t => {
  const { items, cloud, list, entries, ref } = fixture(t);
  assert(items[0].use === 'ok' && items[0].packageCheck === 'ready');
  const old = { ...items[0], folder: undefined, description: folder, packageCheck: undefined, use: 'unavailable' };
  const cached = remember(cloud, { items: [old] });
  assert.equal(cached.items[0].packageCheck, 'pending');
  const a = cards(repo, { url: site.repoUrl, list: [...list,
    { ...list[0], folder: 'skills/other/company-team' },
    { ...list[0], folder: 'skills/more/company-team', entries: [...entries, { rel: 'run.py', mode: '100644', type: 'blob' }] },
    { name: 'company-team' }, { ...list[0], name: 'bad', folder: 'skills/../bad' }] });
  assert.equal(a.length, 5);
  assert(a[1].entryUrl.endsWith('/tree/master/skills/other/company-team'));
  assert(a[2].entryUrl.endsWith('/tree/master/skills/more/company-team'));
  assert.equal(a[2].repoUrl, new URL(site.repoUrl).href);
  assert(!a[4].entryUrl);
  const next = remember(cloud, { items: a });
  assert.equal(next.items.filter(x => x.use === 'ok').length, 2);
  assert.throws(() => resolve(cloud, next.items[2].id));
  assert.equal(resolve(cloud, ref.id).folder, folder);
  cloud.origin = () => '';
  assert.throws(() => resolve(cloud, ref.id));
});

test('固定提交后覆核完整文件树和每个附件，定向写盘、记录与安全移除', async t => {
  const { dataDir, service, stage, ref, read, signal, calls } = fixture(t);
  const got = await materialize(stage, ref, read, null, signal);
  assert.equal(got.count, 2);
  assert.equal(calls.length, 4);
  assert(fs.readFileSync(path.join(stage, 'SKILL.md')).equals(sample()));
  const installed = await publish(service, ref, stage, ['claude'], null, signal);
  assert.deepEqual(installed.owned.recorded, ['claude']);
  const dest = installed.installed[0].dir;
  assert.match(fs.readFileSync(path.join(dest, 'docs/readme.md'), 'utf8'), /使用说明/);
  await assert.rejects(publish(service, ref, stage, ['claude'], null, signal), /同名/);
  const key = ownedIds(dataDir)[0];
  const r = await service.remove({ id: key });
  assert.deepEqual(r, { removed: ['claude'] });
  assert(!fs.existsSync(dest));
  assert(fs.existsSync(path.join(stage, 'SKILL.md')));
  assert.deepEqual(ownedIds(dataDir), []);
});

test('自己建的同名目录、安装后改过的文件都不删，部分成功按位置确认', async t => {
  const { dataDir, homeDir, service, stage, ref, read, signal } = fixture(t);
  await materialize(stage, ref, read, null, signal);
  const mine = path.join(homeDir, '.cac/skills/company-team');
  fs.mkdirSync(mine, { recursive: true });
  fs.writeFileSync(path.join(mine, 'mine'), 'keep');
  const result = await publish(service, ref, stage, ['codeagent', 'claude'], null, signal);
  assert.deepEqual(result.installed.map(e => e.target), ['claude']);
  assert.deepEqual(result.skipped.map(e => e.target), ['codeagent']);
  const entry = path.join(result.installed[0].dir, 'SKILL.md');
  fs.appendFileSync(entry, 'user');
  assert.equal(removeInstalled(dataDir, ownedIds(dataDir)[0], service.targets()).kept.length, 1);
  assert.match(fs.readFileSync(entry, 'utf8'), /user$/);
  assert.equal(fs.readFileSync(path.join(mine, 'mine'), 'utf8'), 'keep');
});

test('拒绝目录越界、联接、大小写冲突、单文件不一致、附件缺失和中断', async t => {
  const { ref, rows, entries, raws, read, signal, service, stage } = fixture(t);
  for (const [suffix, mode] of [['../x.md'], ['a.cmd'], ['SKILL.MD'], ['nested/SKILL.md'], ['.hidden/secret.md'],
    ['NUL.txt'], ['a.md', '120000'], ['a.md', '160000']]) {
    rows.push({ ...rows[0], path: folder + '/' + suffix, mode: mode || '100644' });
    await assert.rejects(manifest(ref, read));
    rows.pop();
  }
  for (const changes of [{ size: 2 }, { content: 'AA' }, { blob_id: commit }, { content_sha256: '0'.repeat(64) }, { file_path: 'other.md' }])
    assert.throws(() => checkedFile(entries[0], { ...raws[0], ...changes }));
  await assert.rejects(manifest(ref, async suffix => ({ ...await read(suffix), total: 401 })));
  await assert.rejects(manifest(ref, async suffix => ({ ...await read(suffix), total: 3 })));
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(materialize(stage, ref, read, null, stop.signal));
  assert.equal(fs.readdirSync(stage).length, 0);
  await materialize(stage, ref, read, null, signal);
  await assert.rejects(publish(service, ref, stage, ['codeagent'], null, stop.signal), /取消/);
});

test('缓存命中后内源未登录，提示去登录，不接收绕开目录的编号', async t => {
  const { record, service, cloud, dataDir } = fixture(t);
  fs.writeFileSync(path.join(dataDir, 'skill-plaza-inner-v1.json'), JSON.stringify(record));
  cloud.centerFn = () => ({ withPage: async () => ({ ok: false, needsLogin: true }) });
  const request = { sid: 'a', kind: 'codeagent', args: { query: 'company-team', source: 'inner' }, action: 'skill-find', check() {} };
  const ticket = (await invoke(service, request)).results[0].ticket;
  assert(ticket);
  await assert.rejects(invoke(service, { ...request, action: 'skill-install', args: { ticket } }), /登录/);
  await assert.rejects(service.import({ id: 'inner:unknown:skill:fake', targets: ['codeagent'] }), /重新搜索/);
  assert.deepEqual(ownedIds(dataDir), []);
});

test('正式 DSH 市场与分享合集取并集，保留区域和版本，不带安装地址或第三方命令', async () => {
  const { readRepository } = require('../core/skill-plaza/inner-catalog');
  const vm = require('node:vm');
  const dsh = repos.find(r => r.collections);
  const root = '/api/v4/projects/' + dsh.id;
  const plug = { name: '@scope/team', title: 'Office', description: { zh: '群消息' },
    metadata: { labels: ['green', 'extra'] }, versions: [{ version: '1.0.0', publishTimestamp: 1234,
      source: { url: 'https://example.invalid/setup' }, command: 'do-not-run', engines: { dsh: '>=0.3.0' } }] };
  const deployIndex = root + '/repository/files/' + new URL(site.origin).hostname.toLowerCase().split('.').slice(-2, -1)[0] + '-all-index.json/raw?ref=deploy';
  const map = new Map([
    [root, { visibility: 'internal', default_branch: 'master', web_url: site.repoUrl }],
    [root + '/repository/tree?ref=master&per_page=100&path=collections', [{ type: 'blob', name: 'demo.json' }]],
    [root + '/repository/files/collections%2Fdemo.json/raw?ref=master', { plugins: [{ name: '@scope/team' }, { name: '@scope/helper' }] }],
    [deployIndex, { format: 1, plugins: [plug] }],
  ]);
  const call = vm.runInNewContext('(' + readRepository.toString() + ')', {
    location: { origin: site.origin },
    fetch: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.credentials, 'same-origin');
      assert(map.has(url));
      return { ok: true, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(map.get(url)) };
    },
  });
  const result = await call(site.origin, dsh);
  assert.equal(result.partial, false);
  const ready = cards(dsh, result);
  assert.equal(ready.length, 2);
  const found = ready.find(r => r.name === plug.name);
  assert.equal(found.use, 'unavailable');
  assert.match(found.unavailableReason, /DSH 网页.*「设置」.*「插件市场」.*完整名称.*区域.*版本/);
  assert.equal(found.requiresDsh, '>=0.3.0');
  assert.equal(found.version, '1.0.0');
  assert.equal(found.zones.join(''), '绿区');
  assert(!/example\.invalid|do-not-run/.test(JSON.stringify(result)));
  const title = 'innersource/examples/sample-service';
  const entry = { ...plug, title, homepage: site.origin + '/' + title, metadata: { labels: ['open'] } };
  const entries = [entry, { ...entry, name: 'wrong', homepage: 'https://example.invalid' },
    { ...entry, name: 'other', metadata: { labels: ['green'] } },
    { ...entry, name: 'parent', title: 'innersource/../other', homepage: site.origin + '/innersource/../other' }];
  map.set(deployIndex, { format: 1, plugins: entries });
  const detail = cards(dsh, await call(site.origin, dsh));
  assert.deepEqual(detail.filter(x => x.entryUrl).map(x => x.entryUrl), [entry.homepage]);
  assert(detail.every(x => x.use === 'unavailable'));
  map.delete(deployIndex);
  const partial = await call(site.origin, dsh);
  assert(partial.partial);
  assert.equal(partial.list.length, 2);
});

test('只移除所选工具的内源或市场副本，另一位置仍有指纹及安装记录', async t => {
  const { dataDir, service, stage, ref, read, signal } = fixture(t);
  await materialize(stage, ref, read, null, signal);
  const result = await publish(service, ref, stage, ['codeagent', 'claude'], null, signal);
  assert.equal(result.installed.length, 2);
  const at = name => fs.existsSync(path.join(result.installed.find(x => x.target === name).dir, 'SKILL.md'));
  const id = ownedIds(dataDir)[0];
  assert.deepEqual(await service.remove({ id, targets: ['claude'] }), { removed: ['claude'] });
  assert(at('codeagent') && !at('claude'));
  assert.deepEqual(ownedIds(dataDir), [id]);
  await assert.rejects(service.remove({ id, targets: ['claude'] }), /记录|重新扫描/);
  assert.deepEqual(await service.remove({ id, targets: ['codeagent'] }), { removed: ['codeagent'] });
  assert(!at('codeagent'));
  assert.deepEqual(ownedIds(dataDir), []);
});

test('内源登录中心会收起回调异常，登录、附件、目录变更仍要给出明确原因', async t => {
  const { record, service, cloud, dataDir } = fixture(t);
  fs.writeFileSync(path.join(dataDir, 'skill-plaza-inner-v1.json'), JSON.stringify(record));
  const request = { sid: 'a', kind: 'codeagent', args: { query: 'company-team', source: 'inner' }, action: 'skill-find', check() {} };
  for (const [reply, expected] of [[{ auth: true }, /登录/], [{ large: true }, /附件/], [{ status: 404 }, /移动|目录|来源/],
    [{ value: {} }, /校验/]]) {
    cloud.centerFn = () => ({ withPage: async (options, use) => {
      const page = { send: async (_, args) => ({ result: { result: { value: args.expression === 'location.host' ? new URL(site.repoUrl).host : reply } } }) };
      try { return await use(page); } catch { return { ok: false, error: '临时页面未能完成操作' }; }
    } });
    const id = record.items[0].id;
    await assert.rejects(service.import({ id, targets: ['codeagent'] }), expected);
    const ticket = (await invoke(service, request)).results[0].ticket;
    await assert.rejects(invoke(service, { ...request, action: 'skill-install', args: { ticket } }), expected);
    assert.deepEqual(ownedIds(dataDir), []);
  }
});

test('第二处写到暂存后收到取消，保留第一处和记录并说明第二处已取消', async t => {
  const { dataDir, service, stage, ref, read, signal } = fixture(t);
  await materialize(stage, ref, read, null, signal);
  let places = 0;
  const task = { begin() { places++; }, cancelled: false,
    check() { if (places === 2) { this.cancelled = true; throw Error('已取消'); } } };
  const res = await publish(service, ref, stage, ['codeagent', 'claude'], task, signal);
  assert.deepEqual(res.installed.map(t => t.target), ['codeagent']);
  assert.equal(res.skipped[0].target, 'claude');
  assert.match(res.skipped[0].reason, /取消/);
  assert.equal(ownedIds(dataDir).length, 1);
  assert(!fs.existsSync(path.join(service.targets().find(x => x.id === 'claude').dir, ref.name)));
});

// 对应托管 DSH 实测：两个启动入口均已挂载，目录可以写入，加载器会忽略不符合命名规则的技能。
// 这里复用随包技能正文，覆盖名称行与正文中的同名字段，现场测试另用内源实际原包。
function withDsh(f) {
  const dir = path.join(f.dataDir, 'skill-plaza', 'dsh', 'skills');
  const originals = f.service.targets();
  f.service.targets = () => [...originals.filter(x => x.id !== 'dsh'), { id: 'dsh', label: 'DSH', present: true, dir }];
  return dir;
}
const invalidTitle = 'name: "Team_Note.Test"';
const dshDoc = title => ['---', title, 'description: |', '  原技能用途', '  第二行', 'user-invocable: true', '---',
  'name: 不修改正文', sample().toString('utf8'), ''].join('\r\n');

test('内源同一包多工具安装只适配 DSH 副本的名称，保留正文、附件和其余工具，支持按位置移除', async t => {
  const f = fixture(t);
  withDsh(f);
  await materialize(f.stage, f.ref, f.read, null, f.signal);
  fs.writeFileSync(path.join(f.stage, 'SKILL.md'), dshDoc(invalidTitle));
  const r = await publish(f.service, f.ref, f.stage, ['dsh', 'claude'], null, f.signal);
  const dsh = r.installed.find(x => x.target === 'dsh');
  const other = r.installed.find(x => x.target === 'claude');
  assert(dsh && other);
  assert.equal(dsh.dshName, f.ref.name);
  assert.equal(fs.readFileSync(path.join(dsh.dir, 'SKILL.md'), 'utf8'), dshDoc('name: company-team'));
  for (const dir of [f.stage, other.dir]) assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), dshDoc(invalidTitle));
  for (const dir of [dsh.dir, other.dir]) assert.equal(fs.readFileSync(path.join(dir, 'docs/readme.md'), 'utf8'), '使用说明\n');
  assert.deepEqual(await f.service.remove({ id: ownedIds(f.dataDir)[0], targets: ['dsh'] }), { removed: ['dsh'] });
  assert(!fs.existsSync(dsh.dir) && fs.existsSync(other.dir));
});

test('兼容 DSH 的内源名称保持原样，登记失败时能撤销已转换的副本', async t => {
  const f = fixture(t);
  const dsh = withDsh(f);
  await materialize(f.stage, f.ref, f.read, null, f.signal);
  const entry = path.join(f.stage, 'SKILL.md');
  fs.writeFileSync(entry, dshDoc('name: "team-notes"'));
  const r = await publish(f.service, f.ref, f.stage, ['dsh'], null, f.signal);
  assert.equal(r.installed[0].dshName, undefined);
  assert.equal(fs.readFileSync(path.join(r.installed[0].dir, 'SKILL.md'), 'utf8'), dshDoc('name: "team-notes"'));
  await f.service.remove({ id: ownedIds(f.dataDir)[0] });
  fs.writeFileSync(entry, dshDoc(invalidTitle));
  t.mock.method(require('../core/skill-plaza/cloud-ledger'), 'recordInstall', () => { throw new Error('登记不可用'); });
  await assert.rejects(publish(f.service, f.ref, f.stage, ['dsh'], null, f.signal), /已撤回本次写入/);
  assert(!fs.existsSync(path.join(dsh, f.ref.name)));
  assert.equal(fs.readFileSync(entry, 'utf8'), dshDoc(invalidTitle));
});

test('官方市场暂存安装后展示 DSH 适配名，不误写另一个客户端，重装保留用户改动', async t => {
  const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');
  const { installedSummary } = require('../renderer/skill-plaza-page');
  const f = fixture(t);
  const dir = withDsh(f);
  const id = 'Meeting_Note.v2';
  const docs = dshDoc("name: '会议纪要'  # 已发布的原名");
  const installer = new AgcInstaller({ homeDir: f.homeDir, env: {}, findAgc: () => 'agentcenter',
    netEnv: () => ({}), compatEnv: () => ({}), nodeDir: () => '', run: async (_, args) => {
      assert(args.includes('--path') && !args.includes('-g'));
      const download = path.join(args[args.indexOf('--path') + 1], id);
      fs.mkdirSync(download);
      fs.writeFileSync(path.join(download, 'SKILL.md'), docs);
      return { code: 0, out: '', err: '' };
    } });
  const request = { kind: 'skill', id, targets: f.service.targets().filter(x => x.id === 'dsh'), onlyNew: true };
  const r = await installer.install(request);
  assert.deepEqual(r.installed, [{ target: 'dsh', dshName: 'meeting-note-v2' }]);
  assert.match(installedSummary({}, r.installed), /DSH 名称已适配为 meeting-note-v2/);
  const file = path.join(dir, id, 'SKILL.md');
  assert.equal(fs.readFileSync(file, 'utf8'), dshDoc('name: meeting-note-v2  # 已发布的原名'));
  assert(!fs.existsSync(path.join(f.homeDir, '.claude', 'skills', id)));
  fs.appendFileSync(file, '\n个人补充');
  const retry = await installer.install(request);
  assert.deepEqual(retry.installed, []);
  assert.match(retry.skipped[0].reason, /保留/);
  assert(fs.readFileSync(file, 'utf8').endsWith('个人补充'));
});

test('社区同一技能保留 Claude 的原名，只改 DSH 文件头，附带正文中的名称不动', t => {
  const { homeDir, dataDir } = fixture(t);
  const { installSkill, skillDirName } = require('../core/community-plaza/installer');
  const row = require('../core/community-plaza/catalog').BUILTIN_ITEMS.find(x => x.id === 'skill:pr-review-checklist');
  const files = row.files.map(f => f.rel === 'SKILL.md' ? { ...f, content: dshDoc(invalidTitle) } : f);
  const r = installSkill({ ...row, sha256: '', files }, { homeDir, dataDir, targets: ['dsh', 'claude'], compatEnv: {} });
  assert.equal(r.installed.length, 2);
  for (const entry of r.installed) {
    const dsh = entry.target === 'dsh';
    assert.equal(entry.dshName, dsh ? skillDirName(row.slug) : undefined);
    const expected = dshDoc(dsh ? 'name: ' + entry.dshName : invalidTitle).replace(/\r\n/g, '\n');
    assert.equal(fs.readFileSync(path.join(entry.dir, 'SKILL.md'), 'utf8'), expected);
  }
});

test('中英文混合内源目录可直达，旧缓存补链接，安装仍拒绝非标准编号和不安全目录', t => {
  const { cloud, list } = fixture(t);
  const name = 'notes-纪要';
  const folder = 'skills/办公/' + name;
  const row = { ...list[0], name, folder, description: folder };
  const [item] = cards(repo, { url: site.repoUrl, list: [row] });
  const source = new URL(site.repoUrl);
  const expected = source.origin + source.pathname.replace(/\/$/, '') + '/tree/master/' + folder.split('/').map(encodeURIComponent).join('/');
  assert.equal(item.entryUrl, expected);
  assert.equal(item.use, 'unavailable');
  assert.equal(item.packageCheck, undefined);
  const old = { ...item, entryUrl: undefined, folder: undefined };
  const blocked = { ...old, repoUrl: 'https://outside.invalid/innersource/group/project' };
  const refreshed = remember(cloud, { items: [old, blocked] });
  assert.equal(refreshed.items[0].entryUrl, expected);
  assert.equal(refreshed.items[1].entryUrl, undefined);
  assert.throws(() => resolve(cloud, item.id), /目录已变化/);
  for (const bad of ['skills/../' + name, 'other/' + name, 'skills/bad\\folder/' + name, 'skills/other/different']) {
    const [unsafe] = cards(repo, { url: site.repoUrl, list: [{ ...row, folder: bad }] });
    assert(!unsafe.entryUrl && unsafe.use === 'unavailable');
  }
});
