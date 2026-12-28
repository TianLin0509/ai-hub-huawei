'use strict';

// 会话只拿名称、用途和当前工具的安装状态。安装凭本次检索给出的短期编号，
// 不接收 URL、文件路径、命令、安装参数、会话号或另选的目标。
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { parseQuery, score, labels, matchesSource } = require('./discovery');
const scenes = require('./scenes');
const { catalog, cached } = require('./full-catalog');
const { remember } = require('./inner-catalog');
const { skillEntry } = require('./target-check');
const { targetChainProblem } = require('./installer');

const groups = new WeakMap();
const targets = new Map([['codeagent', 'codeagent'], ['claude', 'claude'], ['codex', 'agents'], ['dsh', 'dsh']]);
const allowedSources = new Set(['weclaw', 'cloud', 'agentcenter', 'inner', 'local']);
const defaults = { 'deepseek-acp': 'dsh', 'deepseek-claude': 'claude', deepseek: 'codex', pi: 'codex' };
const clean = (s, n = 100) => String(s || '').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);
const priority = { weclaw: 4, cloud: 3, agentcenter: 2, inner: 1 };
function stateFor(service) {
  let s = groups.get(service);
  if (!s) groups.set(service, s = { tickets: new Map(), busy: new Set() });
  for (const [id, record] of s.tickets) if (record.expires < Date.now()) s.tickets.delete(id);
  return s;
}

async function offlineOrLive(service, key, query, signal, old) {
  const cloud = service.cloud;
  if (!cloud?.status().enabled) return { items: [], error: '公司目录未启用' };
  if (key === 'official') {
    const live = await cloud.search({ query: query.remote, signal });
    if (!live.error || !old) return live;
    return { ...old, error: live.error, needsLogin: live.needsLogin };
  }
  const fresh = await catalog(cloud, { source: 'inner', signal, refresh: false, notify() {} });
  return !fresh.ok && old ? { ...remember(cloud, old), error: fresh.error, needsLogin: fresh.needsLogin } : fresh;
}

function reason(item, target) {
  if (item.installedIn?.includes(target)) return '已在当前工具的清单中';
  if (item.source === 'local') return '本机其他工具已装，请在技能页查看来源';
  if (item.use === 'delegate') return '需要在员工助手内使用';
  if (!['ok', 'fix', 'installed', 'unavailable'].includes(item.use)) return '请在技能页检查安装条件';
  if (item.use === 'unavailable') return clean(item.unavailableReason) || '请在原市场查看要求';
  if (scenes.assetKind(item) !== 'skill') return '这是插件或连接器，请在技能页查看其专用安装要求';
  if (item.source === 'agentcenter' && target !== 'codeagent') return '仅支持 CodeAgent';
  if (item.source === 'agentcenter' && !scenes.validAgcId(item.name)) return '请在 CodeAgent 市场核对名称';
  if (!['weclaw', 'cloud', 'inner', 'agentcenter'].includes(item.source)) return '请在技能页查看安装方式';
  if (item.source === 'cloud' && !scenes.validAgcId(item.cloudId)) return '请在原市场核对编号';
  return '';
}

async function find(service, { sid, kind, args, check, restricted }) {
  const { query: input, source: requested } = args;
  if (typeof input !== 'string' || !input.trim() || input.length > 180) throw Error('请输入简短用途或技能名');
  if (Object.keys(args).some(k => !['target', 'source', 'query', 'offset'].includes(k))) throw Error('请只提供用途、来源、目标工具和本机清单的起始位置');
  if (/https?:\/\/|[a-z]:[\\/]|[\\\r\n]|[\w.-]+@[\w-]+\.[\w.-]+|(?:password|secret|token|密码|口令)\s*[:=]/i.test(input))
    throw Error('请只填写技能名或简短用途，省去网址、路径、邮箱和敏感信息');
  const query = parseQuery(input);
  const target = args.target === undefined ? query.target || defaults[kind] || kind : args.target;
  if (query.conflict || (query.target && target !== query.target)) throw Error('安装目标不一致，请指定一个工具后再查找');
  const to = targets.get(target);
  if (target === 'dsh' && query.kind === 'extension') {
    if (query.preferred && query.preferred !== '内源仓库') throw Error('DSH 专用插件仅通过内源查询，请核对来源');
    query.dsh = true;
    query.source = 'inner';
  }
  const source = requested === undefined ? query.source || undefined : requested;
  if (!to || (source !== undefined && !allowedSources.has(source))) throw Error('安装目标或技能来源无效，请用 hub help 查看用法');
  if (query.source && query.source !== source) throw Error('用途和来源不一致，请核对指定的来源');
  if (args.offset !== undefined && (source !== 'local' || !Number.isSafeInteger(args.offset) || args.offset < 0)) {
    throw Error('只有本机已装清单能翻页，请使用上次返回的 nextOffset');
  }
  const offset = args.offset ?? 0;
  const inventory = source === 'local' && query.q === '本机已装';
  const signal = AbortSignal.timeout(210000);
  const warnings = new Set();
  const batch = await service.list();
  const dest = batch.targets.find(t => t.id === to);
  const inScope = item => matchesSource(item, source);
  let items = batch.items.filter(inScope).map(item => {
    if (!['weclaw', 'curated'].includes(item.source)) return item;
    const preset = scenes.curatedFor(item);
    return preset && preset.kind === scenes.assetKind(item) ? { ...item, friendlyTitle: preset.title } : item;
  });
  for (const [k, v] of Object.entries(batch.sources || {})) {
    if (v?.error && (!source || k === source)) warnings.add((labels[k] || '本机目录') + '未读完整');
  }
  if (source === 'weclaw' && !batch.sources?.weclaw?.present) warnings.add('未读到员工助手技能目录，请先登录员工助手并重新扫描');
  const reads = source === 'inner' ? ['inner'] : source === 'cloud' ? ['official'] : source ? [] : ['official', 'inner'];
  // 没有打开过技能页时，先按关键词查官方市场；本机或精选已经命中就不等远端全仓遍历。
  const hasMatch = () => items.some(x => score(x, query) && (x.installedIn?.includes(to) || !reason(x, to)));
  for (const key of reads) {
    const label = key === 'inner' ? '内源仓库' : '官方市场';
    let data;
    try {
      if (!service.cloud?.status?.().enabled) { warnings.add(label + '未启用'); continue; }
      const old = await cached(service.cloud, key);
      if (old && (!old.stale || !source)) data = key === 'inner' ? remember(service.cloud, old) : old;
      else if (!source && !old && hasMatch()) {
        warnings.add(label + '未缓存，可指定来源单独搜索'); continue;
      } else if (key === 'inner' && query.dsh) {
        // 查 DSH 插件不等待其余技能库。局部结果只供这次查找使用，不替换完整快照。
        const fresh = await require('./inner-catalog').readInner(service.cloud?.centerFn?.(), signal, undefined, { pluginsOnly: true });
        data = fresh?.ok || !old ? fresh : { ...old, error: fresh?.error || '插件目录未更新', needsLogin: fresh?.needsLogin };
      } else data = await offlineOrLive(service, key, query, signal, old);
    } catch { warnings.add(label + '暂不可用'); continue; }
    if (data?.needsLogin) warnings.add(label + '需在技能页登录');
    else if (data?.error || data?.aborted) warnings.add(label + '暂未同步完整');
    if (data?.stale) warnings.add(label + '使用上次同步的目录');
    items = items.concat(data?.items || []);
  }
  const selected = new Map();
  const installed = new Set(batch.items.filter(x => x.installedIn?.includes(to) && scenes.assetKind(x) === 'skill')
    .map(x => scenes.itemNameKey(x)));
  for (let i = 0; i < items.length; i++) {
    if (i && i % 1000 === 0) await new Promise(resolve => setImmediate(resolve));
    const item = items[i];
    if (!item?.id || !item.name || !inScope(item)) continue;
    const weight = score(item, query);
    if (!weight) continue;
    const known = item.installedIn?.includes(to) || (source !== 'local' && scenes.assetKind(item) === 'skill' && installed.has(scenes.itemNameKey(item)));
    const why = source === 'local' ? (known ? '当前工具已装' : '已装在本机其他工具')
      : known ? '当前工具已有同名技能，请先核对来源' : reason(item, to) || (!dest?.present ? '先在启动中心打开一次该工具' : '');
    const rank = weight + (known ? 15 : why ? -10 : 10) + (priority[item.source] || 0);
    // 排在其他工具的已装项可能是负分。仅在同一项已经有更好的结果时去重。
    const previous = selected.get(item.id);
    if (previous && previous.rank >= rank) continue;
    selected.set(item.id, { item, rank, why, known });
  }
  check();
  const cannotInstall = restricted?.();
  const state = stateFor(service);
  const sorted = [...selected.values()].sort((a, b) => b.rank - a.rank ||
    (source === 'local' ? String(a.item.id).localeCompare(String(b.item.id)) : 0));
  const results = sorted.slice(offset, offset + (inventory ? 50 : 8)).map(({ item, why, known }) => {
    const row = { name: clean(item.name, 120), title: clean(item.friendlyTitle || item.displayName || item.name),
      source: item.source === 'curated' ? 'weclaw' : item.source, origin: clean(item.repoName || labels[item.source]), kind: scenes.assetKind(item),
      description: clean(item.plainLine || item.description), installed: !!known };
    if (source === 'local') {
      row.installedIn = [...targets].filter(([, id]) => item.installedIn.includes(id)).map(([name]) => name);
      if (inventory) {
        const { name, source: origin, installed, installedIn } = row;
        return { name, source: origin, installed, installedIn };
      }
    }
    if (item.dshPlugin) {
      if (item.version) row.version = clean(item.version, 40);
      if (item.requiresDsh) row.requiresDsh = clean(item.requiresDsh, 48);
      if (item.zones?.length) row.zones = item.zones.map(v => clean(v, 12));
    }
    if (why) return { ...row, note: why };
    if (cannotInstall) return { ...row, note: '当前会话只能查询，请在技能页安装' };
    const ticket = randomBytes(16).toString('hex');
    while (state.tickets.size >= 128) state.tickets.delete(state.tickets.keys().next().value);
    state.tickets.set(ticket, { sid, kind, target, to, dir: dest.dir, id: item.id, name: item.name, source: item.source,
      cloudId: item.cloudId, expires: Date.now() + 10 * 60000 });
    return { ...row, ticket };
  });
  const next = offset + results.length;
  return { ok: true, target, matched: selected.size, results, warnings: [...warnings],
    ...(source === 'local' && next < selected.size ? { nextOffset: next } : {}) };
}

async function install(service, { sid, kind, args, check, confirmInstall }) {
  const state = stateFor(service);
  const row = state.tickets.get(args.ticket);
  if (!row || row.sid !== sid || row.kind !== kind || Object.keys(args).length !== 1)
    throw Error('请在本会话里重新查找技能，再用返回的安装编号');
  const { id, source, name, to, target, dir } = row;
  const busyKey = to + ':' + name.toLowerCase();
  if (state.busy.has(busyKey)) throw Error('这项技能正在安装，请稍后核对结果');
  state.tickets.delete(args.ticket);
  if (confirmInstall) {
    // 界面只显示本次编号绑定的真实内容，模型不提供说明、目录、路径或授权字段。
    const tool = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH', codeagent: 'CodeAgent' }[target];
    const approved = await confirmInstall({ name: clean(name, 120), source: labels[source], tool });
    if (approved !== true) return { ok: false, status: 'declined', message: '未获本次确认，未安装。请勿自动重试。' };
    check();
    if (Date.now() >= row.expires) throw Error('安装编号已过期，请重新查找');
    if (state.busy.has(busyKey)) throw Error('这项技能正在安装，请稍后核对结果');
  }
  state.busy.add(busyKey);
  const signal = AbortSignal.timeout(250000);
  const verify = () => {
    check();
    if (signal.aborted) throw Error('安装结果待确认，请在技能页重新扫描');
    if (!service.targets().some(t => t.id === to && t.present && t.dir === dir)) throw Error('安装位置已变化，请重新查找');
  };
  const task = { signal, check: verify, begin: verify, progress() {}, get cancelled() { return signal.aborted; } };
  try {
    verify();
    const fresh = await service.list({ refresh: true });
    const same = fresh.items.find(i => i.id === id);
    const existing = fresh.items.find(i => i.installedIn?.includes(to) && scenes.assetKind(i) === 'skill'
      && (i.id === id || scenes.nameKey(i.name) === scenes.nameKey(name)));
    if (existing) return { ok: true, status: 'present', name, target, message: '当前工具已有同名技能，未重复安装' };
    if (source === 'weclaw' || source === 'agentcenter') {
      if (!same || same.name !== name || same.source !== source || reason(same, to)) throw Error('来源或安装条件已变化，请重新查找');
    }
    verify();
    const response = source === 'cloud'
      ? await service.cloudInstall({ kind: 'skill', id: row.cloudId, targets: [to], setupAgc: true, onlyNew: true }, task)
      : await service.import({ id, targets: [to], acknowledgeRewrite: true, onlyNew: true }, task);
    if (response?.pending) return { ok: false, status: 'pending', name, target, message: '还在安装，请稍后在技能页核对' };
    const installed = response?.installed?.find(x => x.target === to);
    if (!installed) throw Error(response?.skipped?.[0]?.reason || response?.message || '未能确认安装结果，请到技能页检查');
    const dest = installed.dir || path.join(dir, row.cloudId || name);
    const checked = dest && path.resolve(path.dirname(dest)) === path.resolve(dir) && !targetChainProblem(fs, dir, dest) && skillEntry(fs, dest);
    if (!checked) return { ok: false, status: 'unverified', name, target, message: '安装器已返回，但未核实技能入口，请在技能页重新扫描' };
    return { ok: true, status: 'written', name, target, source, entry: path.basename(dest),
      ...(installed.dshName ? { dshName: installed.dshName } : {}),
      message: (installed.dshName ? 'DSH 副本已适配名称「' + installed.dshName + '」。' : '')
        + '已核对技能入口，请在新会话试用。尚未执行技能本身。',
      ...(response.owned?.error ? { warning: '未能保存安装记录，请勿直接移除同名文件' } : {}) };
  } catch (error) {
    // 市场错误可能含本机目录、外部命令输出等。会话只接收可操作的原因。
    const message = String(error?.message || '');
    const hint = /会话|轮次|组队成员/.test(message) ? '会话或权限已变化，请在当前会话核对安装状态'
      : /登录|授权|login|401|403/i.test(message) ? '请到技能页完成登录或检查仓库权限，再重新查找'
      : /同名|已存在/.test(message) ? '目标已有同名文件，未覆盖，请到技能页核对'
      : /脚本|特殊附件/.test(message) ? '该技能含脚本或特殊附件，请到原仓库核对安装要求'
      : /附件|超过 32 MB/.test(message) ? '附件过多或过大，请到原仓库检查安装要求'
      : /技能已移动/.test(message) ? '内源技能已移动，请刷新目录后重新查找'
      : /校验/.test(message) ? '内源文件校验未通过，请刷新目录后重新查找'
      : /可用空间/.test(message) ? '未能保存内源附件，请检查磁盘可用空间后重试'
      : /^无法写入/.test(message) ? '未能写入技能目录，请检查磁盘空间、写入权限和文件是否被占用'
      : /超时|待确认/.test(message) ? '安装结果待确认，请先在技能页重新扫描'
      : /网络|连接/.test(message) ? '公司网络暂不可用，请恢复后重试'
      : /位置|工具|来源|变化/.test(message) ? '安装位置或来源已变化，请重新查找'
      : '未能确认技能已安装，请到技能页查看并重新扫描';
    // 卡片与命令行共用这些固定提示。未知来源的原始消息一律不向卡片透传。
    throw new InstallHint(hint);
  } finally { state.busy.delete(busyKey); }
}

async function invoke(service, request) {
  if (request.action === 'skill-find') return find(service, request);
  if (request.action === 'skill-install') return install(service, request);
  throw Error('请使用 skill find 或 skill install');
}

class InstallHint extends Error {}
module.exports = { invoke, InstallHint };
