'use strict';
// 旧版又把排队超过 24 小时的记账删掉了，很多同事升级时真实下载过的版本没记上、也没留下凭据。
// 规则：当前版本之前、内源上紧挨着的 10 个版本里，本机还没记过的，各补记一次；每台电脑只补这一轮。
// 只补「这台电脑已经存在之后才发布的版本」（数据目录的创建时间早于该版本的发布时间）：新装用户自然一个都不补。
// 同一版本永远只记一次（记账器按版本去重）；逐个记，某个在 Edge 里没记上就停，剩下的下次启动接着补；
// 不挤占记账器待补记队列里别的条目（队列快满就停）。
const fs = require('node:fs');
const path = require('node:path');

const COUNT = 10;   // 2026-12-01 维护人定：每人最多补 10 个版本（往前不足 10 个版本就有几个补几个）
const STATE_FILE = 'openx-history-backfill.json';
const QUEUE_ROOM = 11;     // 记账器待补记队列上限 12，留一格给正常更新
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/i;

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function parts(v) { const m = VERSION_RE.exec(String(v || '').trim()); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; }
function cmp(a, b) { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; }
const plain = v => String(v || '').trim().replace(/^v/i, '');

// 版本索引 → 当前版本之前紧挨着的 count 个版本（公开版程序包，从新到旧），每个带发布与附件编号和发布时间。
function previousReleases(pages, current, count = COUNT) {
  const cur = parts(current);
  if (!cur) return [];
  const seen = new Set(), list = [];
  for (const rec of pages.records || []) {
    if (/^member-/i.test(String(rec.version || '').trim())) continue;
    const p = parts(rec.version);
    if (!p || cmp(p, cur) >= 0) continue;
    const v = p.join('.');
    if (seen.has(v)) continue;
    const pkgs = pages.details.get(String(rec.id)) || [];
    const esc = v.replace(/\./g, '\\.');
    const pick = [new RegExp(`^AIHubHuawei-${esc}-update\\.gz$`, 'i'), new RegExp(`^AIHubHuawei-Setup-${esc}\\.exe$`, 'i'), new RegExp(`^AIHubHuawei-${esc}-win-x64\\.zip$`, 'i')]
      .map(re => pkgs.find(x => re.test(String(x.originalFileName || '')))).find(Boolean);
    if (!pick || pick.id == null) continue;
    seen.add(v);
    list.push({ p, version: v, releaseId: rec.id, releaseVersion: rec.version, packageId: pick.id, file: pick.originalFileName,
      ...(pick.urlSource != null ? { urlSource: pick.urlSource } : {}), releasedAt: Date.parse(rec.releaseTime || '') || 0 });
  }
  return list.sort((a, b) => cmp(b.p, a.p)).slice(0, count).map(({ p, ...x }) => x);
}

// 这台电脑从什么时候开始有 Hub：数据目录的创建时间（拿不到就用修改时间里最早的，再拿不到返回 0 = 不补）。
function bornAt(dataDir, fsImpl = fs) {
  try { const st = fsImpl.statSync(dataDir); return Math.min(...[st.birthtimeMs, st.ctimeMs, st.mtimeMs].filter(x => Number.isFinite(x) && x > 0)); } catch { return 0; }
}

async function backfillHistory({ version, recorder, openxSource, fetchImpl, dataDir, count = COUNT, now = Date.now, logger = console, born = undefined } = {}) {
  const current = plain(version);
  if (!current || !recorder || !dataDir || !openxSource) return { status: 'skipped', reason: '缺少参数' };
  if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) return { status: 'skipped', reason: '下载记录已关闭' };
  const file = path.join(dataDir, STATE_FILE);
  let st = readJson(file);
  if (st.done) return { status: 'skipped', reason: '本机已经补过' };
  const save = obj => { st = obj; try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); } catch { /* 下次再试 */ } };

  // 第一次：定下这一轮要补的版本（之后只按这份清单接着补，换版本也不变）。
  if (!Array.isArray(st.todo)) {
    let pages;
    try { pages = await openxSource.loadPages({ fetchImpl }); } catch (e) { return { status: 'skipped', reason: '读不到版本索引：' + ((e && e.message) || e) }; }
    const since = born === undefined ? bornAt(dataDir) : born;
    const cands = previousReleases(pages, current, count);
    if (!since || !cands.length || cands.every(x => !x.releasedAt)) { logger.info?.('[openx-history] 版本索引或本机安装时间读不全，下次启动再试'); return { status: 'skipped', reason: '信息不全，下次再试' }; }
    const picks = cands.filter(x => x.releasedAt > since);
    if (!picks.length) { save({ done: true, at: now(), from: current, status: 'nothing' }); return { status: 'skipped', reason: '新装用户：没有装上之后发布的旧版本' }; }
    save({ done: false, at: now(), from: current, todo: picks, results: [] });
  }

  const projectName = typeof openxSource.projectName === 'function' ? openxSource.projectName() : '';
  const results = Array.isArray(st.results) ? st.results.slice() : [];
  const todo = st.todo.slice();
  while (todo.length) {
    if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) break;   // 退出中或用户关了记账：剩下的留着下次补
    const x = todo[0];
    if (typeof recorder.statusFor === 'function' && (recorder.statusFor(x.version) || {}).status === 'recorded') { results.push({ version: x.version, status: 'already' }); todo.shift(); continue; }
    const diag = typeof recorder.diagnostics === 'function' ? recorder.diagnostics() : null;
    if (diag && Number(diag.pendingCount) >= QUEUE_ROOM) break;   // 队列快满：先让别的补完，下次启动再来
    const { releasedAt, ...target } = x;
    let r;
    try { r = await recorder.record({ ...target, projectName, kind: 'history-backfill' }); } catch (e) { r = { status: 'failed' }; }
    if (r && r.status === 'skipped') break;   // 记账器没接（Hub 正在退出、开关关了）：这一条和后面的都留着
    todo.shift();
    results.push({ version: x.version, status: (r && r.status) || 'unknown' });
    save({ ...st, todo, results });
    // 在 Edge 里没记上（多半是内源登录不上）：这条已在记账器队列里等重试，剩下的下次启动再补，不连开浏览器。
    if (r && r.status !== 'recorded' && r.ranEdge) break;
  }
  const finished = !todo.length;
  save({ ...st, done: finished, todo, results, ...(finished ? { finishedAt: now() } : {}) });
  logger.info?.(`[openx-history] 从 ${current} 往前补记：${results.map(r => r.version + ':' + r.status).join(', ')}${finished ? '' : `（还剩 ${todo.length} 个下次补）`}`);
  return { status: finished ? 'finished' : 'partial', results, left: todo.length };
}

// 检查更新界面的致谢：这台电脑补回了几次（补完后 14 天内显示）。
function thanksCount(dataDir, now = Date.now) {
  const st = readJson(path.join(dataDir, STATE_FILE));
  const n = (Array.isArray(st.results) ? st.results : []).filter(r => r && r.status === 'recorded').length;
  const at = Number(st.finishedAt || st.at) || 0;
  return n > 0 && now() - at < 14 * 24 * 60 * 60 * 1000 ? n : 0;
}

module.exports = { backfillHistory, previousReleases, bornAt, thanksCount, COUNT, STATE_FILE };
