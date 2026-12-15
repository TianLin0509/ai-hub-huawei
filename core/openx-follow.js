'use strict';
// 一键反馈 / 用户调研「同时关注 AI HUB」（2026-12-08，只进公司版）：提交成功后，用本人内源账号顺手关注本项目。
// 接口（2026-12-08 只读探路，取自内源项目页前端 JS 原文）：
//   是否已关注：GET /openxApi/project/query/project-name/<项目名>?type=1 → data.followed（true/false）
//   关注：      GET /openxApi/project/follow/<项目 id>（Owner/管理员本来就是关注状态，页面不给他们关注按钮）
// 失败一律不抛、不弹窗，只返回一句原因，由调用方写日志；已确认关注过就记在内存里，不再重复查。

// 站点、项目名、项目 id 都从内源配置取（与检查更新同一份），这里不写死。
const CFG = (() => { try { return require('./app-update/openx-config'); } catch { return {}; } })();
const PROJECT_NAME = (() => { try { return new URL(CFG.projectPage).pathname.replace(/^\/+|\/+$/g, ''); } catch { return ''; } })();
const PROJECT_ID = Number(CFG.projectId) || 0;
const API_BASE = (() => { try { return new URL(CFG.api).origin + '/openxApi'; } catch { return ''; } })();

function stateUrl(base = API_BASE, name = PROJECT_NAME) {
  return `${String(base).replace(/\/+$/, '')}/project/query/project-name/${encodeURIComponent(name)}?type=1`;
}
function followUrl(base = API_BASE, id = PROJECT_ID) {
  return `${String(base).replace(/\/+$/, '')}/project/follow/${Number(id) || PROJECT_ID}`;
}

// getJson(url, { acquire }) → { ok:true, body } / { ok:false, noToken?, unauth?, reason }
function createOpenxFollow({ getJson, apiBase = API_BASE, projectName = PROJECT_NAME, projectId = PROJECT_ID, enabled = () => true } = {}) {
  let known = null;      // true = 已确认关注；false = 已确认没关注；null = 不知道
  let inflight = null;

  async function query({ acquire = false } = {}) {
    if (!apiBase || !projectName || !projectId) return { followed: null, reason: '内源配置里没有项目信息' };
    const r = await getJson(stateUrl(apiBase, projectName), { acquire });
    if (!r || !r.ok) return { followed: null, reason: reasonOf(r), ...(r && (r.noToken || r.unauth) ? { needLogin: true } : {}) };
    const d = r.body && r.body.data;
    if (!r.body || String(r.body.code) !== '0' || !d || typeof d.followed !== 'boolean') return { followed: null, reason: '查关注状态返回内容不对' };
    if (d.id && Number(d.id) !== Number(projectId)) return { followed: null, reason: '查到的项目不是本项目' };
    known = d.followed;
    return { followed: d.followed, reason: '' };
  }

  // local（2026-12-15，公司要求后台不调计浏览的接口）：底栏启动时只看开关和内存，不连内源；打开反馈 / 调研窗口时才真的查。
  async function state({ local = false } = {}) {
    if (!enabled()) return { enabled: false, followed: null };
    if (known === true) return { enabled: true, followed: true };
    if (local) return { enabled: true, followed: known };
    try {
      const r = await query({ acquire: false });
      return { enabled: true, followed: r.followed };
    } catch { return { enabled: true, followed: known }; }
  }

  async function run() {
    const q = await query({ acquire: true });
    if (q.followed === true) return { ok: true, action: 'already', followed: true };
    if (q.followed === null) return { ok: false, action: 'failed', followed: null, reason: q.reason, ...(q.needLogin ? { needLogin: true } : {}) };
    const f = await getJson(followUrl(apiBase, projectId), { acquire: true });
    if (!f || !f.ok) return { ok: false, action: 'failed', followed: false, reason: '关注请求失败：' + reasonOf(f), ...(f && (f.noToken || f.unauth) ? { needLogin: true } : {}) };
    if (!f.body || String(f.body.code) !== '0') {
      return { ok: false, action: 'failed', followed: false, reason: `关注接口返回 code=${f.body ? String(f.body.code) : '空'}${f.body && (f.body.msg || f.body.message) ? '（' + String(f.body.msg || f.body.message).slice(0, 60) + '）' : ''}` };
    }
    let confirmed = null;
    try { confirmed = (await query({ acquire: false })).followed; } catch { confirmed = null; }
    if (confirmed === false) return { ok: false, action: 'failed', followed: false, reason: '关注接口返回成功，但复查仍显示未关注' };
    known = true;
    return { ok: true, action: 'followed', followed: true, confirmed: confirmed === true };
  }

  function followIfNeeded() {
    if (!enabled()) return Promise.resolve({ ok: false, action: 'skipped', followed: null, reason: '这个版本不支持关注内源项目' });
    if (known === true) return Promise.resolve({ ok: true, action: 'already', followed: true });
    if (inflight) return inflight;
    inflight = run().catch(e => ({ ok: false, action: 'failed', followed: null, reason: String((e && e.message) || e).slice(0, 80) }))
      .finally(() => { inflight = null; });
    return inflight;
  }

  return { state, followIfNeeded, _known: () => known };
}

function reasonOf(r) {
  if (!r) return '没有返回';
  if (r.noToken) return '还没拿到内源登录口令' + (r.reason ? `（${String(r.reason).slice(0, 80)}）` : '');
  if (r.unauth) return '内源登录口令被拒';
  return String(r.reason || '请求失败').slice(0, 100);
}

const PROJECT_PAGE = (() => { try { const u = new URL(CFG.projectPage); return u.protocol === 'https:' ? u.href : ''; } catch { return ''; } })();

module.exports = { createOpenxFollow, stateUrl, followUrl, PROJECT_NAME, PROJECT_ID, API_BASE, PROJECT_PAGE };
