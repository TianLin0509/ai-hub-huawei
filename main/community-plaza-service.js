'use strict';
// 社区广场 · 精选工具箱主进程服务（2026-12-04）：
// 负责加载内置+远端精选目录、安全安装/卸载 Skill（与技能广场共享台账）/规则/场景/套装、
// 本地脱敏体检与投稿草稿生成，以及与技能广场/能力目录缓存的双向联动。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadCatalog } = require('../core/community-plaza/catalog');
const {
  resolveSkillTargets,
  getInstalledState,
  installItem,
  removeItem,
} = require('../core/community-plaza/installer');
const { MAX_DIR_BYTES, readSkillDirSafe, auditFiles } = require('../core/community-plaza/redact');
const sessionScenes = require('../core/session-scenes');

function resolveSubmitUrl() {
  try {
    const cfg = require('../core/app-update/openx-config');
    const url = cfg && cfg.codehubIssue && cfg.codehubIssue.newIssueUrl ? String(cfg.codehubIssue.newIssueUrl).trim() : '';
    return /^https:\/\//i.test(url) ? url : '';
  } catch {
    return '';
  }
}

function createCommunityPlazaMain({
  dataDir,
  homeDir = os.homedir(),
  codeagentDir = null,
  isEnabled = () => true,
  getHubRulesStore = () => null,
  getSkillPlazaService = () => null,
  getCapabilityService = () => null,
  fetchImpl = null,
  openExternal = null,
  sendToRenderer = () => {},
  env = process.env,
  now = Date.now,
  logger = console,
} = {}) {
  let lastCatalog = null;

  async function currentCatalog(refresh = false) {
    const res = await loadCatalog({
      dataDir,
      isEnabled,
      fetchImpl,
      refresh: refresh === true,
      now,
      env,
    });
    lastCatalog = res;
    return res;
  }

  function targetsNow() {
    return resolveSkillTargets({ homeDir, codeagentDir, dataDir });
  }

  function installedNow(items) {
    return getInstalledState({
      catalog: items,
      dataDir,
      homeDir,
      codeagentDir,
      hubRulesStore: getHubRulesStore(),
      env,
    });
  }

  function notifySkillChanged(op, id) {
    try {
      const sp = getSkillPlazaService();
      if (sp && typeof sp.changed === 'function') sp.changed();
    } catch (e) { logger.warn?.('[community-plaza] 刷新技能广场缓存失败：', e && e.message); }
    try {
      const cap = getCapabilityService();
      if (cap) { cap.cache = null; cap.catalogGeneration = (cap.catalogGeneration || 0) + 1; }
    } catch {}
    try { sendToRenderer('skill-plaza:changed', { op, id, ok: true }); } catch {}
  }

  async function catalog({ refresh = false } = {}) {
    const cat = await currentCatalog(refresh === true);
    return {
      ok: true,
      items: cat.items,
      installed: installedNow(cat.items),
      targets: targetsNow(),
      remoteStatus: cat.remoteStatus,
      remoteCount: cat.remoteCount,
      updatedAt: cat.updatedAt,
      submitUrl: resolveSubmitUrl(),
    };
  }

  async function install({ id, targets, acknowledgeScripts } = {}, task) {
    task?.progress('正在读取精选目录', 15);
    const cat = lastCatalog || await currentCatalog(false);
    const item = cat.items.find(i => i.id === id);
    if (!item) return { ok: false, error: '找不到该精选条目，请刷新后再试' };
    try {
      task?.check();
      const res = await installItem(item, cat.items, {
        task,
        dataDir,
        homeDir,
        codeagentDir,
        hubRulesStore: getHubRulesStore(),
        targets: Array.isArray(targets) ? targets : null,
        acknowledgeScripts: acknowledgeScripts === true,
        env,
      });
      if (item.kind === 'skill' || (item.kind === 'bundle' && res.anySkill)) {
        notifySkillChanged('import', item.id);
      }
      return {
        ok: true,
        result: res,
        installed: installedNow(cat.items),
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '安装失败' };
    }
  }

  async function remove({ id } = {}) {
    const cat = lastCatalog || await currentCatalog(false);
    const item = cat.items.find(i => i.id === id);
    if (!item) return { ok: false, error: '找不到该精选条目，请刷新后再试' };
    try {
      const res = await removeItem(item, cat.items, {
        dataDir,
        homeDir,
        codeagentDir,
        hubRulesStore: getHubRulesStore(),
        env,
      });
      if (item.kind === 'skill' || (item.kind === 'bundle' && res.anySkill)) {
        notifySkillChanged('remove', item.id);
      }
      return {
        ok: true,
        result: res,
        installed: installedNow(cat.items),
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '移除失败' };
    }
  }

  async function candidates() {
    const rulesStore = getHubRulesStore();
    let mineRule = { available: false, chars: 0, kind: '' };
    try {
      const snap = rulesStore && rulesStore.snapshot();
      const txt = String((snap && snap.mine && snap.mine.text) || '').trim();
      mineRule = { available: !!txt, chars: txt.length, kind: (snap && snap.mine && (snap.mine.mode || snap.mine.kind)) || '' };
    } catch {}

    let scenes = [];
    try {
      scenes = sessionScenes.listScenes({ env, dataDir })
        .filter(s => s && s.id && s.id !== sessionScenes.DEFAULT_SCENE && s.file)
        .map(s => ({ id: s.id, label: s.label || s.id, desc: s.desc || '' }));
    } catch {}

    let skills = [];
    try {
      const cap = getCapabilityService();
      const cat = cap && typeof cap.catalog === 'function' ? await cap.catalog(false) : null;
      const seen = new Set();
      for (const r of (cat && cat.rows) || []) {
        if (!r || r.type !== 'skill') continue;
        const src = (r.sources || []).find(s => s && s.path && fs.existsSync(path.dirname(s.path)));
        if (!src) continue;
        const dir = path.dirname(src.path);
        const key = dir.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        skills.push({ name: r.displayName || r.name, dir });
      }
    } catch {}

    return { ok: true, mineRule, scenes, skills: skills.slice(0, 40) };
  }

  function auditSubmission({ source = 'text', kind = 'skill', dir = '', sceneId = '', title = '', summary = '', category = 'review', text = '' } = {}) {
    try {
      let files = [];
      let skippedSensitive = [];
      let inferredTitle = String(title || '').trim();
      if (source === 'dir') {
        const read = readSkillDirSafe(dir);
        files = read.files;
        skippedSensitive = read.skippedSensitive || [];
        if (!inferredTitle) inferredTitle = read.rootName;
      } else if (source === 'mine-rule') {
        const rulesStore = getHubRulesStore();
        const snap = rulesStore && rulesStore.snapshot();
        const raw = String((snap && snap.mine && snap.mine.text) || '').trim();
        if (!raw) return { ok: false, error: '当前「我的规则」还没有内容' };
        files = [{ rel: 'my-rule.md', content: raw }];
        kind = 'rule';
        if (!inferredTitle) inferredTitle = '我的实战规则';
      } else if (source === 'scene') {
        const sc = sessionScenes.getScene(String(sceneId || ''), { env, dataDir });
        if (!sc || !sc.file || !fs.existsSync(sc.file)) return { ok: false, error: '找不到所选的会话场景文件' };
        files = [{ rel: path.basename(sc.file), content: fs.readFileSync(sc.file, 'utf8') }];
        kind = 'scene';
        if (!inferredTitle) inferredTitle = sc.label || sc.id;
      } else {
        const raw = String(text || '').trim();
        if (!raw) return { ok: false, error: '请先输入或选择要体检的配置内容' };
        if (Buffer.byteLength(raw, 'utf8') > MAX_DIR_BYTES) return { ok: false, error: '粘贴内容超过 512 KB，请精简后再体检' };
        files = [{ rel: kind === 'skill' ? 'SKILL.md' : 'content.md', content: raw }];
      }
      const report = auditFiles(files, { kind, title: inferredTitle, summary: String(summary || '').trim(), category, skippedSensitive });
      return { ok: true, report };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '脱敏体检失败' };
    }
  }

  async function openSubmit() {
    const url = resolveSubmitUrl();
    if (!url) return { ok: false, error: '当前版本未配置内源投稿地址' };
    if (typeof openExternal !== 'function') return { ok: false, error: '无法打开系统浏览器' };
    await openExternal(url);
    return { ok: true, url };
  }

  function registerIpc(ipcMain) {
    const handle = (name, fn) => {
      ipcMain.handle('community-plaza:' + name, async (_e, req = {}) => {
        try {
          if (name === 'install') return await require('./ipc/skill-install-task').runInstall(_e.sender, req?.requestId, task => fn(req || {}, task));
          return await fn(req || {});
        }
        catch (err) { return { ok: false, error: (err && err.message) || '操作失败' }; }
      });
    };
    handle('catalog', catalog);
    handle('install', install);
    handle('remove', remove);
    handle('candidates', candidates);
    handle('audit-submission', auditSubmission);
    handle('open-submit', openSubmit);
    handle('pick-dir', async () => {
      const { dialog, BrowserWindow } = require('electron');
      const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { properties: ['openDirectory'] });
      return r.canceled || !r.filePaths[0] ? { ok: false } : { ok: true, path: r.filePaths[0] };
    });
  }

  return { catalog, install, remove, candidates, auditSubmission, openSubmit, registerIpc };
}

module.exports = { createCommunityPlazaMain };
