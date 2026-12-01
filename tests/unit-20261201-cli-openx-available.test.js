'use strict';
// 2026-12-01 回归测试：
// 1. 内源模式下 sources 为空时，CLI 一键安装仍返回 available: true，安装弹窗与组件中心入口全部可见可用；
// 2. 内源 Pages 全量索引已包含目标组件/发布附件时，openx.find() 直接命中 Pages，不再多余探测匿名 401 的老接口，
//    即使本机已是最新程序版本（indexLooksStale）或目标是无纯数字版本号的其他内源项目（如 8214）；
// 3. refresh-bundled-manifests.js 刷新开场动画目录快照时走镜像 catalog-v3.json。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createCliInstaller } = require('../core/cli-tools/installer');
const view = require('../renderer/cli-install-view');
const openx = require('../core/app-update/openx-source');
const CONFIG = require('../core/app-update/openx-config');

const SITE = new URL(CONFIG.fileSite);
const FILE = new URL('openx-file/file/', 'https://file.' + SITE.hostname + '/').href;
const PAGES_7938 = CONFIG.pagesIndexUrl;
const PAGES_8214 = CONFIG.pagesIndexUrlByProject[8214];
const SLUG = new URL(CONFIG.projectPage).pathname.replace(/^\/+|\/+$/g, '');
const API = openx.DEFAULT_API;

const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json' },
});
const UNAUTH = () => jsonRes({ code: '401', message: '未认证的请求', data: null });

test('CLI installer: 内源生效且 sources 为空时 available 为 true，且各入口视图渲染一键安装按钮', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-openx-avail-'));
  try {
    const on = createCliInstaller({
      sources: [],
      env: { AI_HUB_OPENX: '1', AI_HUB_CLI_TOOLS_DIR: dir, PATH: '' },
    });
    const state = on.snapshot();
    assert.equal(state.available, true, '内源模式下即使外网 sources 为空也应可用');
    for (const kind of ['claude', 'codex', 'deepseek-acp']) {
      const html = view.installBlockHtml(kind, state);
      assert.match(html, /data-cli-action="install"/, `${kind} 应渲染一键安装按钮`);
    }
    const gitHtml = view.gitBlockHtml({ ...state, git: null });
    assert.match(gitHtml, /data-cli-action="install-git"/, '未装 Git 时应渲染一键安装 Git 按钮');

    const off = createCliInstaller({
      sources: [],
      env: { AI_HUB_OPENX: '0', AI_HUB_CLI_TOOLS_DIR: dir, PATH: '' },
    });
    assert.equal(off.snapshot().available, false, '显式关闭内源且无其他源时应不可用');
    assert.equal(view.installBlockHtml('claude', off.snapshot()), '');

    const plainNode = createCliInstaller({
      sources: [],
      env: { AI_HUB_CLI_TOOLS_DIR: dir, PATH: '' },
    });
    assert.equal(plainNode.snapshot().available, false, '纯 Node 且未开内源、无外部源时应保持不可用');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openx.find: 本机已是最新版（indexLooksStale）时查组件直接命中 Pages，零次请求 /openxApi', async () => {
  openx._reset({ pagesUrl: PAGES_7938, localVersion: '5.6.180' });
  const calls = [];
  const pagesDoc = {
    schema: 1,
    projectId: 7938,
    generatedAt: '2026-12-01T18:00:00+08:00',
    releases: [
      {
        id: 13001,
        version: 'v5.6.180',
        time: '2026-12-01T17:00:00+08:00',
        binaryPackages: [{ id: 40001, originalFileName: 'latest.json', url: `${FILE}latest.json` }],
      },
      {
        id: 11862,
        version: 'cli-claude-2.1.319',
        time: '2026-11-28T10:00:00+08:00',
        binaryPackages: [
          { id: 32775, originalFileName: 'claude-2.1.319-win32-x64.exe', url: `${FILE}claude-2.1.319-win32-x64.exe`, tag: 'Claude Code' },
        ],
      },
    ],
  };
  const fetchImpl = async url => {
    const u = String(url);
    calls.push(u);
    if (u === PAGES_7938) return jsonRes(pagesDoc);
    if (u.startsWith(API)) return UNAUTH();
    throw new Error('意外的请求：' + u);
  };
  const hit = await openx.find({
    file: 'claude-2.1.319-win32-x64.exe',
    version: '2.1.319',
    release: 'cli-claude-2.1.319',
    fetchImpl,
    env: { AI_HUB_OPENX: '1' },
  });
  assert.ok(hit, '应直接命中 Pages 中的组件附件');
  assert.equal(hit.url, `${FILE}claude-2.1.319-win32-x64.exe`);
  assert.equal(hit.releaseId, 11862);
  assert.equal(hit.packageId, 32775);
  assert.equal(hit.projectName, SLUG);
  assert.equal(calls.filter(u => u.startsWith(API)).length, 0, '命中 Pages 后不应再多余探测 /openxApi');
  assert.equal(openx.diagnostics().pages.used, true);
});

test('openx.find: 无数字程序版本号的 8214 项目可直接命中 8214 Pages，且不串用 7938 项目名', async () => {
  openx._reset({ localVersion: '5.6.180' });
  const calls = [];
  const doc8214 = {
    schema: 1,
    projectId: 8214,
    generatedAt: '2026-12-01T18:00:00+08:00',
    releases: [
      {
        id: 12496,
        version: 'ppt-doctor-materials-1.2.0',
        time: '2026-11-25T12:00:00+08:00',
        binaryPackages: [
          { id: 33501, originalFileName: 'component.zip', url: `${FILE}materials-1.2.0.zip`, tag: '团队素材包' },
        ],
      },
    ],
  };
  const fetchImpl = async url => {
    const u = String(url);
    calls.push(u);
    if (u === PAGES_8214) return jsonRes(doc8214);
    if (u.startsWith(API)) return UNAUTH();
    throw new Error('意外的请求：' + u);
  };
  const hit = await openx.find({
    file: 'component.zip',
    version: '1.2.0',
    release: 'ppt-doctor-materials-1.2.0',
    projectId: 8214,
    fetchImpl,
    env: { AI_HUB_OPENX: '1' },
  });
  assert.ok(hit, '8214 组件应直接命中 8214 Pages');
  assert.equal(hit.projectId, 8214);
  assert.equal(hit.releaseId, 12496);
  assert.equal(hit.packageId, 33501);
  assert.equal(hit.projectName, '', '其他项目不应串用默认项目名');
  assert.equal(calls.filter(u => u.startsWith(API)).length, 0, '不应请求 /openxApi');
});

test('openx.find: Pages 尚未同步目标版本时仍回落老路查找', async () => {
  openx._reset({ pagesUrl: PAGES_7938, localVersion: '5.6.180' });
  const calls = [];
  const pagesDoc = {
    schema: 1,
    projectId: 7938,
    generatedAt: '2026-12-01T18:00:00+08:00',
    releases: [
      { id: 13001, version: 'v5.6.180', time: '2026-12-01T17:00:00+08:00', binaryPackages: [] },
    ],
  };
  const fetchImpl = async url => {
    const u = String(url);
    calls.push(u);
    if (u === PAGES_7938) return jsonRes(pagesDoc);
    if (u === `${API}by_id?id=${CONFIG.indexReleaseId}`) {
      return jsonRes({ code: '0', data: { version: 'hub-index', description: `x\n${openx.INDEX_MARK}\n13099 cli-claude-2.2.0 2026-12-01T19:00:00+08:00` } });
    }
    if (u === `${API}by_id?id=13099`) {
      return jsonRes({
        code: '0',
        data: {
          version: 'cli-claude-2.2.0',
          binaryPackages: [{ id: 40999, originalFileName: 'claude-2.2.0-win32-x64.exe', url: `${FILE}claude-2.2.0-win32-x64.exe` }],
        },
      });
    }
    return UNAUTH();
  };
  const hit = await openx.find({
    file: 'claude-2.2.0-win32-x64.exe',
    version: '2.2.0',
    release: 'cli-claude-2.2.0',
    fetchImpl,
    env: { AI_HUB_OPENX: '1' },
  });
  assert.ok(hit, 'Pages 缺目标版本时应回落老路找到');
  assert.equal(hit.releaseId, 13099);
  assert.ok(calls.some(u => u.startsWith(API)), '应触发老路回退');
});

test('refresh-bundled-manifests: 开场动画目录配置了镜像路径 catalog-v3.json', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'refresh-bundled-manifests.js'), 'utf8');
  assert.match(src, /bootSplashCatalog[\s\S]*rel:\s*'hub-update\/boot-splash\/catalog-v3\.json'/, 'bootSplashCatalog 应配置 catalog-v3.json 镜像相对路径');
});
