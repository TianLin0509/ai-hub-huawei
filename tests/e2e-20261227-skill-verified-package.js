'use strict';
// 在目录所在的测试机上回放内源 API 的脱敏快照，只报告数量与断言。无登录信息、不访问网络。
// 命令经标准身份校验和主进程处理。回放只替代网页 I/O，不模拟搜索、安装器、写盘和移除。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { cards, repos } = require('../core/skill-plaza/inner-catalog');
const { codehubIssue: site } = require('../core/app-update/openx-config');
const { marketOrigin } = require('../core/skill-plaza/agentcenter-cloud');
const { DEFAULT_DOMAIN } = require('../core/company-domain');
const { createHubCliService } = require('../core/hub-cli/service');
const { handleTeamRequest } = require('../main/team/route');
const { buildRequest } = require('../scripts/hub');
const { ownedIds } = require('../core/skill-plaza/cloud-ledger');
const { filterItems } = require('../renderer/skill-plaza-page');
const { buildItems } = require('../renderer/skill-catalog');
const { textOf } = require('../core/skill-plaza/discovery');

const out = { stage: 'read', kind: 'offline-api-replay' };
function safe(ok) { assert(ok, out.stage); }
async function run() {
  const snapshot = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const official = JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[2]), 'skill-plaza-official-v1.json'), 'utf8'));
  const { collected, id, branch, folder, tree, files } = snapshot;
  if (process.argv[3]) {
    const dsh = repos.find(r => r.collections);
    const published = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
    safe(published.partial === false && published.list.length && published.list.every(x => !x.url && !x.command && !x.source));
    collected[dsh.id] = published;
  }
  const cache = [];
  const itemsByRepo = {};
  for (const repo of repos) {
    const source = collected[repo.id];
    const items = cards(repo, source);
    itemsByRepo[repo.label] = { total: items.length, skill: items.filter(r => r.kind === 'skill').length,
      ready: items.filter(r => r.packageCheck === 'ready').length, view: items.filter(r => r.use === 'unavailable').length };
    cache.push(...items);
  }
  out.source = itemsByRepo;
  const actual = cache.find(x => x.folder === folder && x.use === 'ok');
  safe(actual && files.length && official.ok && official.items.length === official.length);
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hub-skill-real-'));
  const dataDir = path.join(root, 'data'), homeDir = path.join(root, 'home');
  let cli;
  try {
    const ca = path.join(homeDir, '.cac'), cc = path.join(homeDir, '.claude');
    for (const d of [dataDir, ca, cc]) fs.mkdirSync(d, { recursive: true });
    const m = process.argv.indexOf('--managed-dsh');
    const target = m > 0 ? 'dsh' : 'claude';
    const verifyDsh = m > 0 ? require('./helpers/20261227-skill-managed-dsh').setup(
      path.resolve(process.argv[m + 1]), dataDir, homeDir, out.dsh = {}) : null;
    const origin = marketOrigin(DEFAULT_DOMAIN);
    safe(official.origin === origin);
    for (const [key, data] of [['inner', { items: cache, length: cache.length, ok: true, origin }], ['official', official]])
      fs.writeFileSync(path.join(dataDir, 'skill-plaza-' + key + '-v1.json'), JSON.stringify({ ...data, at: Date.now() }));
    const calls = [];
    const read = async (url, options) => {
      const pre = site.origin + '/api/v4/projects/' + id + '/repository/';
      safe(url.startsWith(pre) && options.credentials === 'same-origin' && options.redirect === 'manual');
      const suffix = url.slice(pre.length), ref = branch.commit.id;
      const result = suffix === 'branches/master' ? branch
        : suffix === 'tree?recursive=true&per_page=100&ref=' + ref + '&path=' + encodeURIComponent(folder) + '&page=1' ? tree.value
        : files.find(f => suffix === 'files/' + encodeURIComponent(f.file_path) + '?ref=' + ref);
      safe(result);
      calls.push(suffix.split('/')[0]);
      return new Response(JSON.stringify(result), { headers: { 'X-Total': String(tree.total), 'Content-Type': 'application/json' } });
    };
    const page = {
      send: async (method, params) => {
        if (method === 'Page.navigate') { safe(params.url === site.repoUrl); return { result: {} }; }
        safe(method === 'Runtime.evaluate');
        const value = await vm.runInNewContext(params.expression, { URL, location: new URL(site.repoUrl), fetch: read, AbortSignal },
          { timeout: 3000, contextCodeGeneration: { strings: false, wasm: false } });
        return { result: { result: { value } } };
      },
    };
    const cloud = { dataDir, now: Date.now, origin: () => origin, status: () => ({ enabled: true }),
      centerFn: () => ({ withPage: async (opt, fn) => fn(page) }) };
    const service = new SkillPlazaService({ homeDir, dataDir, cloud, findInstall: () => false, locateInstall: async () => ({}),
      log() {}, expertsReader: { listCodeAgentExperts: () => ({ items: [] }) } });
    const sid = crypto.randomUUID(), hookToken = crypto.randomUUID(), team = crypto.randomBytes(32).toString('hex');
    cli = createHubCliService({ dataDir, deps: { getSession: s => s === sid ? { id: sid, kind: 'codeagent', status: 'idle' } : null,
      skillPlaza: () => service } });
    const request = async (...argv) => {
      const req = buildRequest(['skill', ...argv]);
      const answer = await handleTeamRequest({ parsed: { token: hookToken, sessionId: sid, teamToken: team,
        action: req.action, args: req.args }, hookToken, teamTokenFor: () => team, service: cli });
      safe(answer.statusCode === 200);
      return answer.body.result;
    };
    if (process.argv.includes('--sample-official')) {
      const sample = out.sample = {};
      try {
        await require('./helpers/20261227-skill-official-coverage')({ service, request, cache, official, out: sample });
      } catch (err) {
        sample.problem = err.code || err.name;
        sample.line = String(err.stack).match(/skill-official-coverage[.]js:([0-9]+)/)?.[1];
        process.exitCode = 1;
      }
      if (!verifyDsh) { out.stage = sample.stage; return; }
    }
    if (process.argv.includes('--replay')) {
      out.stage = 'replay';
      const inspect = (id, args, answer) => {
        // 专用插件有时只在关键词或介绍末尾提到用途。区分实际命中字段，不输出说明或插件原文。
        if (answer.target !== 'dsh') return;
        const q = require('../core/skill-plaza/discovery').parseQuery(args[args.indexOf('--query') + 1]);
        if (q.kind !== 'extension') return;
        const words = q.groups.flat().filter(w => w !== 'dsh');
        const evidence = answer.results.slice(0, 3).map(r => {
          const rec = cache.find(x => x.name === r.name && x.repoName === r.origin);
          return [[r.name, r.title, r.description].join(' '), rec?.description, rec?.tags?.join(' ')]
            .map(value => words.filter(w => String(value || '').toLowerCase().includes(w)).map(w => words.indexOf(w)));
        });
        (out.pluginMatches ||= []).push([id, evidence]);
      };
      out.replay = await require('./helpers/20261227-skill-command-replay')(request, process.argv[process.argv.indexOf('--replay') + 1], inspect);
      if (process.argv.includes('--replay-only')) { out.stage = 'done'; return; }
    }
    out.stage = 'find';
    const start = performance.now();
    const hit = await request('find', '--query', actual.name, '--target', target, '--source', 'inner');
    const ticket = hit.results.find(r => r.name === actual.name && r.description === folder.slice(0, 100))?.ticket;
    safe(ticket);
    out.findMs = Math.round(performance.now() - start);
    out.stage = 'install';
    const writeAt = performance.now();
    const result = await request('install', '--ticket', ticket);
    safe(result.status === 'written' && result.entry === actual.name && result.target === target);
    out.installMs = Math.round(performance.now() - writeAt);
    out.stage = 'verify';
    const location = service.targets().find(t => t.id === target && t.present);
    safe(location);
    const dest = path.join(location.dir, actual.name);
    safe(verifyDsh ? dest === path.join(dataDir, 'skill-plaza', 'dsh', 'skills', actual.name)
      : dest === path.join(cc, 'skills', actual.name));
    safe(!fs.existsSync(path.join(ca, 'skills', actual.name)));
    let originalText;
    for (const f of files) {
      const rel = f.file_path.slice(folder.length + 1);
      const b = fs.readFileSync(path.join(dest, rel));
      const raw = Buffer.from(f.content, 'base64');
      if (verifyDsh && rel === 'SKILL.md') {
        originalText = raw.toString('utf8');
        safe(Buffer.from(originalText).equals(raw));
        if (result.dshName) {
          // 该内源实物使用无注释、无缩进的单行名称。独立确定期望字节，不能放宽到只验正文。
          const alias = actual.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          const field = /^name:[ \t]*([^\r\n]+)/m.exec(originalText);
          safe(field && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(field[1].trim().replace(/^['"]|['"]$/g, '')));
          safe(result.dshName === alias && result.message.includes(alias));
          const expected = originalText.replace(/^(name:[ \t]*)[^\r\n]+/m, '$1' + alias);
          safe(expected !== originalText && b.equals(Buffer.from(expected)));
          out.adapted = true;
          continue;
        }
      }
      safe(b.equals(raw));
    }
    out.count = files.length;
    out.bytes = files.reduce((a, f) => a + f.size, 0);
    safe(calls.length === files.length + 2);
    out.stage = 'remove';
    const keys = ownedIds(dataDir);
    safe(keys.length === 1);
    const remove = async () => {
      const removal = await service.remove({ id: keys[0] });
      safe(removal.removed.length === 1 && removal.removed[0] === target && !removal.kept && !fs.existsSync(dest) && !ownedIds(dataDir).length);
      out.cleaned = true;
    };
    if (verifyDsh) {
      out.stage = 'dsh';
      await verifyDsh(dest, remove, originalText, result.dshName);
      out.stage = 'done';
      return;
    }
    await remove();
    out.stage = 'rank';
    const batch = await service.list({ refresh: true });
    const merged = buildItems({ plazaList: batch, cloudItems: official.items.concat(cache) });
    for (const row of merged) row.searchText = textOf(row);
    out.entries = { official: official.items.length, inner: cache.length, merged: merged.length };
    const useCases = [['帮我装一个能填工时的技能', /itimes-timesheet|工时填报|timesheet/i],
      ['员工助手 会议纪要', /meeting-wenote|会议纪要/i], ['装一个能审批工时的技能', /itimes-approve|工时审批/i],
      ['给我找个写胶片的技能', /ppt|幻灯|胶片/i], ['帮我找一个能检视代码的技能', /review|检视|审查/i],
      ['代码评审', /review|评审|检视/i], ['给我找个查DTS的技能', /dts|问题单|故障单/i],
      ['帮我找个能查资料的技能', /weclaw-search|内网搜|内网检索|查资料/i],
      ['DSH 插件', /dsh/i], ['有没有汇总群消息的技能', /message-summary|消息汇总|群消息/i],
      ['会议记录', /wenote|会议纪要|会议记录/i], ['请帮我装一个写周报的技能', /周报|weekly/i]];
    out.matches = [];
    out.cli = [];
    for (const [q, matcher] of useCases) {
      const before = performance.now();
      const rows = filterItems(merged, { query: q });
      const pass = r => matcher.test([r.name, r.displayName, r.title, r.friendlyTitle, r.repoName, r.origin].join(' '));
      out.matches.push([rows.length, rows.slice(0, 5).findIndex(pass) + 1, Math.round(performance.now() - before)]);
      const when = performance.now();
      const agent = await request('find', '--query', q);
      out.cli.push([agent.matched, agent.results.slice(0, 5).findIndex(pass) + 1, agent.results.filter(r => r.ticket).length,
        Math.round(performance.now() - when)]);
    }
    if (process.argv[3]) {
      const plugins = filterItems(merged, { query: 'DSH 插件' });
      const area = filterItems(merged, { query: '绿区 DSH 插件' });
      const answer = await request('find', '--query', 'DSH 插件');
      out.dsh = { cards: plugins.length, versions: plugins.filter(x => x.version).length, green: area.length,
        returned: answer.results.length, withVersion: answer.results.filter(x => x.version).length };
      safe(plugins.length && area.length && plugins.every(p => p.kind === 'extension' && p.use === 'unavailable'));
      safe(answer.results.length && answer.results.every(r => r.note && !r.ticket && r.source === 'inner'));
      safe(area.every(r => r.zones?.includes('绿区')));
      if (process.argv.includes('--spoken')) {
        out.stage = 'spoken-plugins';
        const a = out.spoken = { lists: 0, specific: 0, tickets: 0 };
        for (const [base, phrases] of [
          ['DSH 插件', ['下载DSH的插件', 'DSH 有哪些插件', 'DSH 的插件有哪些？', '有哪些 DSH 插件', '给 DSH 找个插件', 'DSH 专用插件', 'DSH 插件列表']],
          ['DSH WeLink 插件', ['安装DSH的WeLink插件', '安装 DSH 的 WeLink 插件', '给 DSH 找个 WeLink 插件', '安装 DSH 的WeLink插件', 'DSH的 WeLink 插件', '从 DSH 下载 WeLink 插件']],
        ]) {
          const reference = new Set(filterItems(merged, { query: base }).map(r => r.id));
          const target = await request('find', '--query', base);
          safe(reference.size > 0 && target.matched > 0 && target.results.length);
          for (const query of phrases) {
            const all = filterItems(merged, { query });
            const found = await request('find', '--query', query);
            a.tickets += found.results.filter(r => r.ticket).length;
            safe(all.length === reference.size && all.every(r => reference.has(r.id) && r.use === 'unavailable'));
            safe(found.matched === target.matched && found.results.length && found.results.every(r => r.kind === 'extension' && r.source === 'inner' && !r.ticket));
            if (base === 'DSH 插件') a.lists++;
            else { a.specific++; a.count = found.matched; }
          }
        }
      }
    }

    if (process.argv.includes('--coverage')) {
      out.stage = 'inventory';
      const { canInstall, projectCard } = require('../renderer/skill-plaza-page');
      const { assetKind, validAgcId } = require('../core/skill-plaza/scenes');
      const officialTypes = { skill: 0, extension: 0, mcp: 0, cli: 0, other: 0 };
      const names = new Set(), launchable = new Set();
      for (const row of official.items) {
        const kind = assetKind(row);
        officialTypes[Object.hasOwn(officialTypes, kind) ? kind : 'other']++;
        if (kind !== 'skill') continue;
        const key = String(row.cloudId || row.name).toLowerCase();
        names.add(key);
        if (validAgcId(row.cloudId) && canInstall(row, batch.targets, 'codeagent')) launchable.add(key);
      }
      out.official = { types: officialTypes, uniqueSkill: names.size, hasAction: launchable.size };
      // 按来源进入真实的卡片合并与搜索，再经实际会话接口查同一条。只回统计和异常类型。
      const enabled = new Set(['inner']);
      const inner = merged.map(row => projectCard(row, enabled, '')).filter(Boolean);
      for (const row of inner) row.searchText = textOf(row);
      const stats = { total: cache.length, visible: inner.length, page: 0, agent: 0, first: 0, actionable: 0,
        tickets: 0, blocked: 0, wrongTicket: 0, denied: 0, missed: {} };
      out.inventory = stats;
      const skillItems = cache.filter(x => x.kind === 'skill');
      stats.folders = skillItems.filter(x => x.entryUrl && new URL(x.entryUrl).origin === new URL(x.repoUrl).origin
        && decodeURIComponent(new URL(x.entryUrl).pathname).endsWith('/tree/master/' + x.folder)).length;
      stats.reviewFolders = skillItems.filter(x => x.packageCheck === 'review' && x.entryUrl).length;
      stats.skillDirectories = skillItems.length;
      stats.viewOnlyFolders = skillItems.filter(x => x.use === 'unavailable' && x.entryUrl).length;
      safe(stats.folders === skillItems.length);
      const fail = why => { stats.missed[why] = (stats.missed[why] || 0) + 1; };
      for (const item of cache) {
        const expected = item.packageCheck === 'ready';
        const matches = filterItems(inner, { query: item.name });
        const ui = matches.findIndex(x => x.id === item.id || x.mergedIds?.includes(item.id));
        if (ui >= 0) {
          stats.page++;
          if (canInstall(matches[ui], batch.targets, 'codeagent')) stats.actionable++;
        } else fail('page-' + item.kind);
        let result;
        try { result = await request('find', '--query', item.name, '--source', 'inner', '--target', 'codeagent'); }
        catch { stats.denied++; fail('rejected-' + item.kind); continue; }
        const exact = r => r.name === item.name && r.origin === item.repoName
          && (item.kind !== 'skill' || r.description === item.folder?.slice(0, 100));
        const found = result.results.findIndex(exact);
        if (found < 0) { fail('agent-' + item.kind); continue; }
        stats.agent++;
        if (!found) stats.first++;
        if (result.results[found].ticket) { stats.tickets++; if (!expected) stats.wrongTicket++; }
        else if (!expected) stats.blocked++;
        else fail('ticket');
      }
      safe(stats.wrongTicket === 0);
      safe(stats.page === stats.total && stats.agent === stats.total && stats.denied === 0);
      safe(stats.tickets === cache.filter(x => x.packageCheck === 'ready').length);
    }
    out.stage = 'done';
  } finally {
    cli?.stop();
    if (path.dirname(root) === tmp && path.basename(root).startsWith('hub-skill-real-')) fs.rmSync(root, { recursive: true, maxRetries: 3 });
  }
}
run().catch(e => {
  out.problem = e.code || e.name;
  out.line = String(e.stack).match(/skill-(?:managed-dsh|verified-package|official-coverage)\.js:(\d+)/)?.[1];
  process.exitCode = 1;
}).finally(() => console.log(JSON.stringify(out)));
