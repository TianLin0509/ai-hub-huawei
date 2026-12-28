'use strict';
// 仅在有真实、脱敏的公司目录缓存时使用。固定等距样本，不读取安装地址，不下载，不输出内部名称。
const { assetKind, validAgcId } = require('../../core/skill-plaza/scenes');
const { parseQuery, score, textOf } = require('../../core/skill-plaza/discovery');
const { filterItems, projectCard, canInstall } = require('../../renderer/skill-plaza-page');
const { buildItems } = require('../../renderer/skill-catalog');
const assert = require('node:assert/strict');

module.exports = async function check({ service, request, cache, official, out }) {
  out.stage = 'official-list';
  const plazaList = await service.list();
  const enabled = new Set(['cloud']);
  const merged = buildItems({ plazaList, cloudItems: official.items.concat(cache) });
  const cards = merged.map(row => projectCard(row, enabled, '')).filter(Boolean);
  const byId = new Map();
  for (const card of cards) {
    card.searchText = textOf(card);
    for (const id of card.mergedIds || [card.id]) byId.set(id, card);
  }
  const ids = new Set(), ready = new Map(), blocked = new Map();
  const coverage = out.coverage = { entries: 0, mapped: 0, selfMatches: 0, invalidAction: 0, aliasAction: 0, hidden: 0, tools: 0 };
  // 只保留未命中、首项不同和同名合并的原因，不写入内部编号、名称或说明。
  const explain = (why, row, card) => {
    const q = parseQuery(row.name), name = row.name.toLowerCase();
    const flags = {
      source: !!q.source, kind: !!q.kind, remoteConflict: q.conflict, merged: card?.id !== row.id,
      exactDisplay: card?.displayName?.toLowerCase() === name, exactName: card?.name.toLowerCase() === name,
      version: name.includes('@'), space: /\s/.test(name), under: name.includes('_'), dot: name.includes('.'),
      stem: /^(?:weclaw-|dsh-)/.test(name), normalization: q.original !== name, identifier: validAgcId(row.cloudId),
      path: /[\\/:]/.test(name), email: /[\w.-]+@[\w-]+\.[\w.-]+/.test(name),
      symbols: /[^a-z0-9._-]/.test(name), nonascii: /[^\x00-\x7f]/.test(name), overlong: name.length > 100,
      anotherKind: card && assetKind(card) !== 'skill',
      exactAfterSeparator: card?.name.toLowerCase().replace(/[\s_]+/g, '-') === name.replace(/[\s_]+/g, '-'),
      titleMatch: card?.friendlyTitle?.toLowerCase() === name,
    };
    if ((coverage.why ||= []).length < 12) coverage.why.push([why, name.length, ...Object.keys(flags).filter(k => flags[k])]);
  };
  for (const item of official.items) {
    if (assetKind(item) !== 'skill') continue;
    const key = String(item.cloudId || item.name).toLowerCase();
    ids.add(key);
    const card = byId.get(item.id);
    const allowed = validAgcId(item.cloudId) && canInstall(item, plazaList.targets, 'codeagent');
    (allowed ? ready : blocked).set(key, item);
    coverage.entries++;
    if (!card) continue;
    coverage.mapped++;
    if (score(card, parseQuery(item.name))) coverage.selfMatches++; else explain('unmatched', item, card);
    const action = canInstall(card, plazaList.targets, 'codeagent');
    if (action && !allowed) {
      if (card.id === item.id) coverage.invalidAction++;
      else { coverage.aliasAction++; explain('combined', item, card); }
    }
    if (!action && allowed) coverage.hidden++;
  }
  coverage.tools = plazaList.targets.filter(t => t.present).length;
  Object.assign(coverage, { unique: ids.size, allowed: ready.size, blocked: blocked.size });
  const all = [...ready.keys()].sort();
  assert(all.length >= 256);
  const chosen = Array.from({ length: 256 }, (_, i) => ready.get(all[Math.floor(i * (all.length - 1) / 255)]));
  assert.equal(new Set(chosen.map(row => row.id)).size, 256);
  const run = async (rows, allowed) => {
    const stats = out[allowed ? 'valid' : 'invalid'] = { total: rows.length, page: 0, top: 0, exact: 0, ticket: 0, rejected: 0, unexpected: 0, missed: [] };
    const times = [];
    for (const [i, row] of rows.entries()) {
      const hits = filterItems(cards, { query: row.name });
      const ui = hits.findIndex(x => x.id === row.id || x.mergedIds?.includes(row.id));
      if (ui >= 0) stats.page++;
      if (!ui) stats.top++; else explain('not-first', row, hits[0]);
      if (allowed && process.argv.includes('--query-shapes')) continue;
      let reply;
      const t = performance.now();
      try { reply = await request('find', '--query', row.name, '--source', 'cloud', '--target', 'codeagent'); }
      catch { stats.rejected++; explain('rejected', row, byId.get(row.id)); continue; }
      times.push(Math.round(performance.now() - t));
      const exact = reply.results.findIndex(r => r.source === 'cloud' && r.name === row.name && r.kind === 'skill');
      if (exact >= 0) stats.exact++;
      if (reply.results[exact]?.ticket) stats.ticket++;
      if (reply.results.some(r => r.ticket && (!validAgcId(r.name) || r.kind !== 'skill' || r.source !== 'cloud'))) stats.unexpected++;
      if ((ui < 0 || exact < 0 || allowed !== !!reply.results[exact]?.ticket) && stats.missed.length < 12)
        stats.missed.push([i, ui, exact, row.name.length, Number(byId.get(row.id)?.id === row.id)]);
    }
    times.sort((a, b) => a - b);
    stats.p50 = times[Math.ceil(times.length * .5) - 1];
    stats.p95 = times[Math.ceil(times.length * .95) - 1];
    return stats;
  };
  out.stage = 'official-query';
  const positive = await run(chosen, true);
  const negative = await run([...blocked.values()], false);
  out.stage = 'official-verify';
  assert.equal(coverage.invalidAction + coverage.aliasAction + coverage.hidden, 0);
  assert.equal(coverage.mapped, coverage.entries);
  assert.equal(coverage.selfMatches, coverage.entries);
  assert.equal(positive.page, positive.total);
  assert.equal(positive.top, positive.total);
  assert.equal(negative.page, negative.total);
  assert.equal(negative.exact + negative.rejected, negative.total);
  if (!process.argv.includes('--query-shapes')) {
    assert.equal(positive.exact, positive.total);
    assert.equal(positive.ticket, positive.total);
  }
  assert.equal(positive.unexpected + negative.unexpected + negative.ticket, 0);
  out.stage = 'done';
};
