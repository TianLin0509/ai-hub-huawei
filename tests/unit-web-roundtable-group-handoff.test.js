'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWebSessions } = require('../main/web-sessions');
const { createWebRoundtable } = require('../main/web-page-agent');
const { sanitizeForExternalWeb, buildWebChatHandoff, formatSecurityNotice } = require('../core/web-chat-handoff');
const { createTurnCardRenderer } = require('../renderer/turn-card-renderer');

function createHarness(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-wrt-group-'));
  const views = [];
  class FakeView {
    constructor(options) {
      this.options = options;
      this.visible = false;
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      views.push(this);
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        isLoading: () => false,
        close() {},
        focus() {},
        getURL: () => this.url || 'https://example.com/',
        loadURL: async url => { this.url = url; },
        reload() {},
        setWindowOpenHandler() {},
        executeJavaScript: async () => ({ generating: false, challenge: false, url: this.url }),
        executeJavaScriptInIsolatedWorld: async () => ({ ok: true, baseline: { count: 0 }, url: this.url }),
      });
    }
    setBackgroundColor() {}
    setVisible(v) { this.visible = !!v; }
    getVisible() { return this.visible; }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
  }
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    getContentSize: () => [1440, 900],
    webContents: { getZoomFactor: () => 1 },
    contentView: {
      children: [],
      addChildView(v) { if (!this.children.includes(v)) this.children.push(v); },
      removeChildView(v) { this.children = this.children.filter(x => x !== v); },
    },
  };
  const partitions = new Map();
  const web = createWebSessions({
    dataDir,
    getWindow: () => win,
    WebContentsView: FakeView,
    session: {
      fromPartition(p) {
        if (!partitions.has(p)) {
          partitions.set(p, {
            getUserAgent: () => 'Mozilla/5.0 Chrome/144.0.0.0 Electron/41.2.0',
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          });
        }
        return partitions.get(p);
      },
    },
    shell: { openExternal: async () => {} },
    logger: { log() {}, warn() {} },
  });
  const roundtable = createWebRoundtable({
    dataDir,
    web,
    logger: { log() {}, warn() {} },
  });
  t.after(() => {
    roundtable.dispose();
    web.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, web, roundtable, views, partitions };
}

test('圆桌群聊一步创建：按网站列表自动创建下属成员 AI 网页并维护归属关系，关闭圆桌联动清理', t => {
  const { web, roundtable } = createHarness(t);
  const created = roundtable.create({ sites: ['deepseek', 'chatgpt', 'gemini'], captainSite: 'deepseek', title: '调度方案会诊' });
  assert.ok(created.tableId.startsWith('wrt-'));
  const table = created.tables.find(x => x.id === created.tableId);
  assert.equal(table.title, '调度方案会诊');
  assert.equal(table.members.length, 3);
  assert.deepEqual(table.memberInfo.map(m => m.site), ['deepseek', 'chatgpt', 'gemini']);

  // 每个下属网页都带 roundtableId，供左侧栏按父子树收拢
  const webItems = web.state().items;
  assert.equal(webItems.length, 3);
  for (const item of webItems) {
    assert.equal(item.roundtableId, created.tableId);
  }
  const dsItem = webItems.find(i => i.site === 'deepseek');
  assert.equal(table.captain, dsItem.id);

  // 编辑成员：替换 gemini 为 kimi → 新增 kimi 下属网页，移除并关闭原专属 gemini 网页
  const updated = roundtable.update({ tableId: created.tableId, sites: ['deepseek', 'chatgpt', 'kimi'], captainSite: 'chatgpt' });
  const nextTable = updated.tables[0];
  assert.deepEqual(nextTable.memberInfo.map(m => m.site), ['deepseek', 'chatgpt', 'kimi']);
  const gptItem = web.state().items.find(i => i.site === 'chatgpt');
  assert.equal(nextTable.captain, gptItem.id);
  assert.equal(web.state().items.some(i => i.site === 'gemini'), false);

  // 关闭圆桌群聊并清理下属网页
  roundtable.remove({ tableId: created.tableId, closeMembers: true });
  assert.equal(roundtable.state().tables.length, 0);
  assert.equal(web.state().items.length, 0);
});

test('双栏分屏槽位：primary 与 secondary 可同时展示并独立定位与隐藏，单账号标识干净无主副干扰', t => {
  const { web, views } = createHarness(t);
  assert.deepEqual(web.state().identities, { main: '默认' });
  const a = web.create({ site: 'deepseek' });
  const b = web.create({ site: 'kimi' });

  web.show({ id: a.id, slot: 'primary', bounds: { x: 240, y: 40, width: 580, height: 760 } });
  web.show({ id: b.id, slot: 'secondary', bounds: { x: 830, y: 40, width: 580, height: 760 } });

  assert.equal(views.length, 2);
  assert.equal(views[0].getVisible(), true);
  assert.equal(views[1].getVisible(), true);
  assert.deepEqual(views[0].getBounds(), { x: 240, y: 40, width: 580, height: 760 });
  assert.deepEqual(views[1].getBounds(), { x: 830, y: 40, width: 580, height: 760 });

  // 收起右分屏不影响左屏网页
  web.hide('secondary');
  assert.equal(views[0].getVisible(), true);
  assert.equal(views[1].getVisible(), false);
});

test('圆桌自定义预设提示词与预览接口正常工作，界面不出现「发到会话」按钮', () => {
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'web-roundtable-ui.js'), 'utf8');
  const launchSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'web-sessions-ui.js'), 'utf8');
  assert.doesNotMatch(uiSrc, /to-session|发到会话|整轮发到会话/, '按要求去掉发到会话按钮，只保留复制');
  assert.match(uiSrc, /复制全文/);
  for (const [id, name] of [['read', '清透阅读'], ['side', '并排对照'], ['chat', '群聊'], ['list', '左名册右正文']]) assert.ok(uiSrc.includes(`['${id}', '${name}'`), `缺界面 ${name}`);
  assert.match(uiSrc, /view = 'side'/, '默认并排对照');
  assert.doesNotMatch(launchSrc, /data-ws-identity/, '启动中心不再出现主/副双号切换');
  assert.match(launchSrc, /data-ws-create-rt/, '启动中心支持一步创建圆桌群聊');
});

test('去网页深聊：拼装免传文件纯文字、基础替换密钥/内网地址/工号路径，并附带代码和姓名不脱敏的安全提示', () => {
  const winUserDir = ['C:', 'Users', 'l00' + '123456', 'project', 'scheduler.py'].join('\\');
  const winPubDir = ['C:', 'Users', 'Public', 'demo.txt'].join('\\');
  const fakeSk = ['sk', 'proj', 'abcdef1234567890xyz'].join('-');
  const fakeBearer = 'Bearer ' + 'eyJhbGciOiJIUzI1Ni' + 'IsInR5cCI6IkpXVCJ9';
  const corpHost = ['api', 'open' + 'x', 'hua' + 'wei', 'com'].join('.');
  const sampleUser = `帮我看下 ${winUserDir} 连 http://10.125.34.89:8080、7.218.56.12、example.internal 和 ${corpHost} 超时的问题，工号 00654321`;
  const sampleAssistant = [
    `原因在于请求头带了硬编码令牌 \`Authorization: ${fakeBearer}\` 和 JSON 配置 \`{"apiKey": "${fakeSk}", "accessToken": "tok_9876543210abcdef"}\`，`,
    `同时日志路径 \`/home/w30065432/logs/trace.log\` 在 192.168.1.20 与 rnd-gitlab.inner 上未落盘，但公共目录 ${winPubDir} 与日期 20261207 正常。`,
  ].join('\n');

  const res = buildWebChatHandoff({ userText: sampleUser, assistantText: sampleAssistant });
  assert.equal(res.ok, true);
  assert.ok(res.count >= 10, `应命中多处脱敏，实际 ${res.count}`);
  assert.doesNotMatch(res.text, /123456|65432|00654321|10\.125\.34\.89|7\.218\.56\.12|192\.168\.1\.20|example\.internal|rnd-gitlab\.inner|eyJhbGciOi|abcdef123456|tok_9876543210/);
  assert.ok(!res.text.includes(corpHost));
  assert.match(res.text, /20261207/, '正常日期 20261207 不误当成 8 位工号');
  assert.ok(res.text.includes(['C:', 'Users', '<USER>', 'project', 'scheduler.py'].join('\\')));
  assert.match(res.text, /<INTERNAL_IP>:8080/);
  assert.match(res.text, /<INTERNAL_HOST>/);
  assert.match(res.text, /Bearer <REDACTED_TOKEN>/);
  assert.match(res.text, /"apiKey":\s*"<REDACTED_(?:KEY|SECRET)>"/);
  assert.match(res.text, /"accessToken":\s*"<REDACTED_SECRET>"/);
  assert.match(res.text, /工号 <STAFF_ID>/);
  assert.ok(res.text.includes(winPubDir), '公共路径不误伤');
  assert.match(res.text, /【背景问题】/);
  assert.match(res.text, /【当前方案 \/ 本地 Agent 回答】/);
  assert.match(res.notice, /代码.*姓名.*不.*脱敏/);

  // 多选多轮拼装
  const multi = buildWebChatHandoff({
    entries: [
      { role: 'user', text: '第一问：为什么 HARQ 重传率高？' },
      { role: 'assistant', text: '初步排查是外环调整步长偏激进。' },
    ],
  });
  assert.equal(multi.ok, true);
  assert.match(multi.text, /【第 1 段 · 提问】/);
  assert.match(multi.text, /【第 2 段 · 当前方案 \/ 回答】/);
  assert.match(formatSecurityNotice({ count: 0 }), /代码.*姓名.*不.*脱敏/);
  assert.equal(sanitizeForExternalWeb('普通算法公式 SINR = P / (I + N)').count, 0);
});

test('卡片渲染：开启 enableWebHandoff 时助手卡片出现「去网页深聊 ↗」按钮，用户卡与默认快照模式不出现', () => {
  const node = () => ({ addEventListener() {}, removeEventListener() {}, appendChild() {}, append() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} }, style: {}, dataset: {}, querySelectorAll: () => [], querySelector: () => null });
  const doc = { addEventListener() {}, removeEventListener() {}, createElement: node, body: node() };
  const rOn = createTurnCardRenderer({
    document: doc, window: {}, root: node(), container: node(),
    enableWebHandoff: true,
    escapeHtml: s => String(s ?? ''),
    formatAbsoluteTime: () => '12:00',
    normalizeMarkdownPathBreaks: v => v,
    marked: { parse: v => v },
    DOMPurify: { sanitize: v => v },
  });
  const assistantHtml = rOn.renderTurnCard({ id: 'a1', role: 'assistant', text: '方案如下', ts: 1000 }, {});
  const userHtml = rOn.renderTurnCard({ id: 'u1', role: 'user', text: '我的问题', ts: 900 }, {});
  assert.match(assistantHtml, /data-action="to-web-chat"[^>]*>去网页深聊 ↗<\/button>/);
  assert.doesNotMatch(userHtml, /data-action="to-web-chat"/);
  rOn.dispose();
});

test('回归保护：删除圆桌只关闭 ownedMembers，用户原有网页会话保留不被误关', t => {
  const { web, roundtable } = createHarness(t);
  const preChatgpt = web.create({ site: 'chatgpt' });
  const preDeepseek = web.create({ site: 'deepseek' });

  // 1) 绑定用户原有的网页会话建圆桌：删除圆桌时原有网页必须全部保留
  const r1 = roundtable.create({ members: [preChatgpt.id, preDeepseek.id], title: '绑定原有网页' });
  roundtable.remove({ tableId: r1.tableId, closeMembers: true });
  assert.equal(web.state().items.some(i => i.id === preChatgpt.id), true, '原有 ChatGPT 网页不应被删圆桌关闭');
  assert.equal(web.state().items.some(i => i.id === preDeepseek.id), true, '原有 DeepSeek 网页不应被删圆桌关闭');

  // 2) 混合场景：圆桌新建的 ownedMembers 在删除时清理，混入的原有网页保留
  const r2 = roundtable.create({ sites: ['deepseek', 'kimi'], title: '新建圆桌' });
  const ownedIds = roundtable.state().tables[0].ownedMembers.slice();
  assert.equal(ownedIds.length, 2);
  roundtable.update({ tableId: r2.tableId, members: [ownedIds[0], preChatgpt.id] });
  roundtable.remove({ tableId: r2.tableId, closeMembers: true });
  assert.equal(web.state().items.some(i => i.id === ownedIds[0]), false, 'ownedMembers 应随圆桌关闭');
  assert.equal(web.state().items.some(i => i.id === preChatgpt.id), true, '混入的用户原有网页仍应保留');
});

test('回归保护：旧分区 Cookie 迁移支持主/副号、在首次 loadURL 前完成且持久化标记重启不重迁', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-cookie-mig-'));
  const events = [];
  const cookieBanks = new Map([
    ['persist:aiweb-chatgpt-main', [{ name: 'sid_main', value: 'old_v1', domain: '.chatgpt.com', path: '/', secure: true }]],
    ['persist:aiweb-gemini-alt', [{ name: 'sid_alt', value: 'alt_v1', domain: '.google.com', path: '/', secure: true }]],
    ['persist:aiweb-shared', []],
    ['persist:aiweb-shared-alt', []],
  ]);
  const makeSession = () => ({
    fromPartition(p) {
      if (!cookieBanks.has(p)) cookieBanks.set(p, []);
      const bank = cookieBanks.get(p);
      return {
        getUserAgent: () => 'Mozilla/5.0 Chrome/144.0.0.0',
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        cookies: {
          get: async () => bank.slice(),
          set: async c => {
            events.push(`set:${p}:${c.name}=${c.value}`);
            const idx = bank.findIndex(x => x.name === c.name);
            if (idx >= 0) bank[idx] = { ...c, domain: new URL(c.url).hostname };
            else bank.push({ ...c, domain: new URL(c.url).hostname });
          },
          flushStore: async () => { events.push(`flush:${p}`); },
        },
      };
    },
  });
  class View {
    constructor() {
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false, isLoading: () => false, close() {}, focus() {},
        getURL: () => this.url || '',
        loadURL: async u => { events.push(`load:${u}`); this.url = u; },
        setWindowOpenHandler() {},
        executeJavaScript: async () => ({ generating: false, challenge: false, url: this.url }),
      });
    }
    setBackgroundColor() {} setVisible() {} setBounds() {} getVisible() { return true; } getBounds() { return {}; }
  }
  const win = { isDestroyed: () => false, isFocused: () => true, getContentSize: () => [1200, 800], webContents: { getZoomFactor: () => 1 }, contentView: { children: [], addChildView() {}, removeChildView() {} } };

  const web1 = createWebSessions({ dataDir, getWindow: () => win, WebContentsView: View, session: makeSession(), shell: { openExternal: async () => {} }, logger: { log() {}, warn() {} } });
  const c1 = web1.create({ site: 'chatgpt', identity: 'main' });
  const gAlt = web1.create({ site: 'gemini', identity: 'alt' });
  web1.show({ id: c1.id });
  web1.show({ id: gAlt.id, slot: 'secondary', bounds: { x: 600, y: 0, width: 600, height: 800 } });
  await new Promise(r => setTimeout(r, 30));

  // 验证先写完 Cookie 并 flush，再触发 loadURL
  const setIdx = events.findIndex(e => e.startsWith('set:persist:aiweb-shared:sid_main=old_v1'));
  const loadIdx = events.findIndex(e => e.startsWith('load:https://chatgpt.com/'));
  assert.ok(setIdx >= 0 && loadIdx > setIdx, `应在首次 loadURL 前完成旧 Cookie 迁移: ${events.join(' -> ')}`);
  assert.ok(events.some(e => e.startsWith('set:persist:aiweb-shared-alt:sid_alt=alt_v1')), '副号 alt 也应迁移');
  assert.equal(fs.existsSync(path.join(dataDir, 'web-cookie-migrated.json')), true, '迁移标记必须落盘');

  // 模拟用户在共享分区更新了新登录值 new_v2，重启 Hub 后旧分区的 old_v1 绝不能再次覆盖
  cookieBanks.set('persist:aiweb-shared', [{ name: 'sid_main', value: 'new_v2', domain: 'chatgpt.com', path: '/', secure: true }]);
  web1.dispose();
  events.length = 0;

  const web2 = createWebSessions({ dataDir, getWindow: () => win, WebContentsView: View, session: makeSession(), shell: { openExternal: async () => {} }, logger: { log() {}, warn() {} } });
  web2.show({ id: c1.id });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(events.some(e => e.includes('old_v1')), false, '重启后不得再次迁移旧 Cookie 覆盖新登录');
  assert.equal(cookieBanks.get('persist:aiweb-shared')[0].value, 'new_v2');
  web2.dispose();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('回归保护：停靠默认关闭且不自动编译、提供界面开关、停靠保留并恢复 item.url 原对话地址', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-dock-url-'));
  let prepareCalls = 0;
  const openCalls = [];
  let urlHook = null;
  const fakeCreateDock = ({ onUrl }) => {
    urlHook = onUrl;
    return {
      prepare: async () => { prepareCalls++; return true; },
      importCookiesToProfile: async () => ({ imported: 1, profileKey: 'edge-main' }),
      open: async (id, opts) => { openCalls.push({ id, ...opts }); return { browserKey: 'edge', browserName: 'Edge', browserExe: 'C:\\Edge\\msedge.exe', title: '无线调度讨论 - ChatGPT', foreground: true }; },
      place: () => true,
      placeOffscreen: () => true,
      hide: () => {},
      activate: () => {},
      close: () => {},
      dispose: () => {},
    };
  };
  class View {
    constructor() {
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false, isLoading: () => false, close() {}, focus() {},
        getURL: () => this.url || 'https://chatgpt.com/', loadURL: async u => { this.url = u; }, setWindowOpenHandler() {},
      });
    }
    setBackgroundColor() {} setVisible() {} setBounds() {} getVisible() { return true; } getBounds() { return {}; }
  }
  const win = { isDestroyed: () => false, isFocused: () => true, getContentSize: () => [1200, 800], webContents: { getZoomFactor: () => 1 }, contentView: { children: [], addChildView() {}, removeChildView() {} } };
  const web = createWebSessions({
    dataDir, getWindow: () => win, WebContentsView: View, createDock: fakeCreateDock, env: {},
    session: { fromPartition: () => ({ getUserAgent: () => '', setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    shell: { openExternal: async () => {} }, logger: { log() {}, warn() {} },
  });

  // 1) 默认关闭停靠（保留内嵌页回答完成提醒与旧登录），且不触发 prepare 编译
  assert.equal(web.state().dockAvailable, true);
  assert.equal(web.state().dockEnabled, false);
  const item = web.create({ site: 'chatgpt' });
  assert.equal(item.engine, 'embed');
  assert.equal(prepareCalls, 0);

  // 2) 开启停靠并模拟停留在具体对话 URL → 休眠关闭 → 重新唤醒打开 → 必须打开原对话 item.url 而非首页
  web.setDockPreference({ id: item.id, enabled: true });
  web.show({ id: item.id, bounds: { x: 200, y: 40, width: 900, height: 700 } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(openCalls.length, 1);
  urlHook(item.id, 'https://chatgpt.com/c/6789abcd-conv');
  web.suspend(item.id);

  web.show({ id: item.id, bounds: { x: 200, y: 40, width: 900, height: 700 } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(openCalls.length, 2);
  assert.equal(openCalls[1].url, 'https://chatgpt.com/c/6789abcd-conv', '重开停靠会话应回到原对话 URL 而非首页');

  // 3) 静态契约检查：sidebar-v3 存储键恢复、圆桌底部控制区限高、界面带停靠开关与右屏休眠提示
  const sidebarSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'sidebar-v3.js'), 'utf8');
  assert.match(sidebarSrc, /WEB_COLLAPSED_KEY\s*=\s*'hubSidebarWebCollapsed'/);
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'web-sessions.css'), 'utf8');
  assert.match(cssSrc, /\.wrt-composer\s*\{[^}]*max-height:\s*45%/);
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'web-sessions-ui.js'), 'utf8');
  assert.match(uiSrc, /data-ws-dock-pref/);
  assert.match(uiSrc, /ws-dormant-placeholder/);

  web.dispose();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('准备阶段失败后端口已关：圆桌 YZ_PREPARE 报错或 pageFor 导航报错时均归还调试端口租约', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-cdp-lease-fail-'));
  let activeDebugPorts = [];
  let failLoadUrl = false;
  let releaseCalls = 0;

  const fakeCreateDock = () => ({
    open: async () => ({ browserKey: 'chrome', browserName: 'Chrome', browserExe: 'C:\\Chrome\\chrome.exe', title: 'ChatGPT', foreground: false }),
    place: () => true,
    placeOffscreen: () => true,
    hide: () => {},
    activate: () => {},
    close: () => {},
    dispose: () => { activeDebugPorts = []; },
    cdpPageFor: async (_id, { siteUrl }) => {
      activeDebugPorts = [19444];
      let released = false;
      return {
        isDestroyed: () => false,
        isLoading: () => false,
        getURL: () => siteUrl,
        loadURL: async nextUrl => {
          if (failLoadUrl) throw new Error('ERR_CONNECTION_TIMED_OUT: ' + nextUrl);
        },
        executeJavaScriptInIsolatedWorld: async (_world, scripts) => {
          const code = Array.isArray(scripts) ? scripts.map(s => s.code).join('\n') : String(scripts);
          if (code.includes('typeof __hubLiteShim')) return true;
          if (code.includes('YZ_PREPARE')) return { ok: false, error: '网页未登录，找不到提问输入框', notSent: true };
          return { ok: true };
        },
        release: () => {
          if (!released) {
            released = true;
            releaseCalls++;
            activeDebugPorts = [];
          }
        },
      };
    },
  });

  class View {
    constructor() {
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false, isLoading: () => false, close() {}, focus() {},
        getURL: () => 'https://chat.deepseek.com/',
        loadURL: async () => {},
        setWindowOpenHandler() {},
        executeJavaScriptInIsolatedWorld: async (_world, scripts) => {
          const code = Array.isArray(scripts) ? scripts.map(s => s.code).join('\n') : String(scripts);
          if (code.includes('typeof __hubLiteShim')) return true;
          if (code.includes('YZ_PREPARE')) return { ok: false, error: '未登录', notSent: true };
          return { ok: true };
        },
      });
    }
    setBackgroundColor() {} setVisible() {} setBounds() {} getVisible() { return true; } getBounds() { return {}; }
  }
  const win = { isDestroyed: () => false, isFocused: () => true, getContentSize: () => [1200, 800], webContents: { getZoomFactor: () => 1 }, contentView: { children: [], addChildView() {}, removeChildView() {} } };

  const web = createWebSessions({
    dataDir, getWindow: () => win, WebContentsView: View, createDock: fakeCreateDock, env: {},
    session: { fromPartition: () => ({ getUserAgent: () => '', setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    shell: { openExternal: async () => {} }, logger: { log() {}, warn() {} },
  });
  const roundtable = createWebRoundtable({ dataDir, web, logger: { log() {}, warn() {} } });

  try {
    // 1) pageFor 在 fresh:true 触发 wc.loadURL 抛错时：必须归还租约、关闭临时端口
    const gpt = web.create({ site: 'chatgpt', engine: 'dock' });
    const ds = web.create({ site: 'deepseek' });
    failLoadUrl = true;
    await assert.rejects(web.pageFor(gpt.id, { fresh: true }), /ERR_CONNECTION_TIMED_OUT/);
    assert.equal(releaseCalls, 1, 'pageFor 内部 loadURL 失败必须立即调用 wc.release()');
    assert.deepEqual(activeDebugPorts, [], 'pageFor 失败后临时调试端口应已关闭');

    // 2) dispatch 在拿到 wc 后 YZ_PREPARE 报错（尚未写入 watching Map）：必须归还租约、关闭临时端口
    failLoadUrl = false;
    const rt = roundtable.create({ members: [gpt.id, ds.id], title: '失败归还端口测试' });
    roundtable.ask({ tableId: rt.tableId, kind: 'ask', text: '测试准备阶段失败' });
    for (let i = 0; i < 40; i++) {
      const jobs = roundtable.state().tables[0].rounds[0].jobs;
      if (jobs.every(j => j.status === 'error')) break;
      await new Promise(r => setTimeout(r, 25));
    }
    const gptJob = roundtable.state().tables[0].rounds[0].jobs.find(j => j.member === gpt.id);
    assert.equal(gptJob.status, 'error');
    assert.match(gptJob.error, /未登录/);
    assert.equal(releaseCalls, 2, 'dispatch 在 YZ_PREPARE 失败时必须调用 wc.release()');
    assert.deepEqual(activeDebugPorts, [], 'YZ_PREPARE 失败后临时调试端口必须已关闭');
  } finally {
    roundtable.dispose();
    web.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('去网页深聊：纯 8 位数字（日期、金额、编号）保持原样，只把字母前缀或标明账号的串当工号', () => {
  const letterId = 'x' + '00' + '765432';
  const longLetterId = 'k' + '87654321';
  const text = [
    '排期定在 20261207，上线窗口 20260230 前后；',        // 日期（含非法日期也不动）
    '本季度预算 12500000 元，单价 99999999.50 元；',      // 金额
    '工单号 #45678912、订单编号 31415926、批次 88886666；', // 编号
    `提单人 ${letterId}，备份账号 ${longLetterId}，`,       // 字母前缀工号
    '工号：00' + '112233，账号 3' + '0998877，user_id=4' + '4556677；', // 上下文标明的纯数字账号
    '版本 v20261207 不是工号。',
  ].join('\n');
  const { text: out, hits } = sanitizeForExternalWeb(text);
  for (const keep of ['20261207', '20260230', '12500000', '99999999.50', '#45678912', '31415926', '88886666', 'v20261207']) {
    assert.ok(out.includes(keep), `${keep} 应保持原样`);
  }
  for (const gone of [letterId, longLetterId, '00112233', '30998877', '44556677']) {
    assert.ok(!out.includes(gone), `${gone} 应被替换`);
  }
  assert.match(out, /工号：<STAFF_ID>/);
  assert.match(out, /账号 <STAFF_ID>/);
  assert.match(out, /user_id=<STAFF_ID>/);
  assert.equal(hits.pathsOrIds, 5);
});

// 审查对照表（2026-12-07 m70）：每一行一条用例。id 用拼接写，源码里不出现成形的工号串。
const ID8 = '00' + '512345';
const REDACT_ROWS = [
  ['姓名 + 空格 + 8 位工号', `请找 张三 ${ID8} 确认`],
  ['姓名紧跟 8 位工号', `张三${ID8}`],
  ['工号是', `工号是${ID8}`],
  ['工号为', `工号为 ${ID8}`],
  ['工号(…)', `工号(${ID8})`],
  ['工号（…）全角括号', `工号（${ID8}）`],
  ['ID: …', `ID: ${ID8}`],
  ['id=…', `id=${ID8}`],
  ['工号：…', `工号：${ID8}`],
  ['W3账号 …', `W3账号 ${ID8}`],
  ['user_id=…', `user_id=${ID8}`],
  ['字母工号 l', `l${ID8}`],
  ['字母工号 L', `L${ID8}`],
  ['姓名 + 字母工号', `张三l${ID8}`],
  ['括号里的字母工号', `(l${ID8})`],
  ['@字母工号', `@l${ID8}`],
  ['字母工号@邮箱', `l${ID8}@example.com`],
  ['v + 00 开头工号', `v${ID8}`],
  ['外包账号 lwx', 'lwx' + '1234567'],
  ['外包账号 wx', 'wx' + '1234567'],
  ['外包账号 swx', 'swx' + '123456'],
  ['文件名里的工号 _log', `l${ID8}_log`],
  ['以 00 开头的裸 8 位数字', `单子转给 ${ID8} 处理`],
];
for (const [name, input] of REDACT_ROWS) {
  test(`去网页深聊对照表·替换：${name}`, () => {
    const { text, hits } = sanitizeForExternalWeb(input);
    assert.ok(!/512345|1234567|123456/.test(text), `${input} → ${text}`);
    assert.match(text, /<STAFF_ID>/);
    assert.ok(hits.pathsOrIds >= 1);
  });
}
const KEEP_ROWS = [
  ['v 开头的版本号', 'v' + '12345678'],
  ['日期', '20261207'],
  ['日期（带上下文）', '排期定在 20261207'],
  ['金额', '金额 12345678'],
  ['金额（带单位）', '预算 12500000 元'],
  ['编号', '订单编号 31415926'],
  ['人名后跟日期', '张三 20261207 交材料'],
];
for (const [name, input] of KEEP_ROWS) {
  test(`去网页深聊对照表·不动：${name}`, () => {
    const { text, hits } = sanitizeForExternalWeb(input);
    assert.equal(text, input);
    assert.equal(hits.pathsOrIds, 0);
  });
}

// 复核对照（2026-12-08 m70 复核回执）：姓名带停用字、姓名与号码间有标点、前面有「为」，都要替换；
// 无线讨论里的小区号、计数、提交号片段不能被改成工号。id 用拼接写。
const ID30 = '300' + '12345';
const REVIEW_REDACT = [
  ['姓名本身带停用字（金晶）', `金晶 ${ID30}`, ID30],
  ['三字姓名带停用字（李明月）', `李明月 ${ID30}`, ID30],
  ['姓名、号码', `王五、${ID30}`, ID30],
  ['姓名：号码', `王五：${ID30}`, ID30],
  ['姓名:号码', `王五:${ID30}`, ID30],
  ['姓名（号码）', `王五（${ID30}）`, ID30],
  ['姓名(号码)', `王五(${ID30})`, ID30],
  ['负责人为某某 号码', `负责人为李四 ${ID30}`, ID30],
  ['姓名 + 外包账号', '张三 wx' + '1234567', '1234567'],
  ['ID是', `ID是${'00' + '512345'}`, '512345'],
  ['00 开头独立出现', `转给 ${'00' + '512345'}。`, '512345'],
];
for (const [name, input, secret] of REVIEW_REDACT) {
  test(`去网页深聊复核·替换：${name}`, () => {
    const { text } = sanitizeForExternalWeb(input);
    assert.ok(!text.includes(secret), `${input} → ${text}`);
    assert.match(text, /<STAFF_ID>/);
  });
}
test('去网页深聊复核：替换时保留姓名和分隔符', () => {
  assert.equal(sanitizeForExternalWeb(`王五（${ID30}）`).text, '王五（<STAFF_ID>）');
  assert.equal(sanitizeForExternalWeb(`负责人为李四 ${ID30}`).text, '负责人为李四 <STAFF_ID>');
  assert.equal(sanitizeForExternalWeb(`金晶 ${ID30}`).text, '金晶 <STAFF_ID>');
});
const REVIEW_KEEP = [
  ['日期紧跟', '日期20261207'],
  ['截至日期', '截至 20260101'],
  ['金额', '金额 12345678'],
  ['共计', '共计 12345678'],
  ['合计', '合计 12345678'],
  ['订单号', `订单号 ${ID30}`],
  ['预算', '预算 30000000'],
  ['小数', 'size 1.00123456'],
  ['小区号', '小区 12345678'],
  ['拉取计数', '拉取 12345678'],
  ['发货计数', '发货 12345678'],
  ['包含…条', '包含 12345678 条'],
  ['后跟计量字', '一共 12345678 条记录'],
  ['提交号片段', '提交 9f00123456ab 已合入'],
  ['提交号片段（大写）', 'SHA 9F00123456AB'],
];
for (const [name, input] of REVIEW_KEEP) {
  test(`去网页深聊复核·不动：${name}`, () => {
    const { text, hits } = sanitizeForExternalWeb(input);
    assert.equal(text, input);
    assert.equal(hits.pathsOrIds, 0);
  });
}

// P2 小修（2026-12-08）：姓名与 8 位工号之间用中文逗号、英文逗号、斜杠分隔也要替换；同样分隔下的日期、金额、小区号、计数不动。
const SEP_REDACT = [
  ['姓名，号码', `张三，${ID30}`, `张三，<STAFF_ID>`],
  ['姓名,号码', `张三,${ID30}`, `张三,<STAFF_ID>`],
  ['姓名 / 号码', `张三 / ${ID30}`, `张三 / <STAFF_ID>`],
  ['姓名/号码', `张三/${ID30}`, `张三/<STAFF_ID>`],
  ['姓名／号码（全角斜杠）', `张三／${ID30}`, `张三／<STAFF_ID>`],
];
for (const [name, input, expected] of SEP_REDACT) {
  test(`去网页深聊分隔符·替换：${name}`, () => {
    const { text, hits } = sanitizeForExternalWeb(input);
    assert.equal(text, expected);
    assert.equal(hits.pathsOrIds, 1);
  });
}
const SEP_KEEP = [
  ['日期，', '排期，20261207'],
  ['人名，日期', '张三，20261207 交材料'],
  ['人名 / 日期', '张三 / 20261207'],
  ['金额，', '金额，12345678'],
  ['预算,', '预算,30000000'],
  ['小区号 /', '小区 / 12345678'],
  ['计数，后跟计量字', '张三，12345678 条'],
  ['拉取，计数', '拉取，12345678'],
];
for (const [name, input] of SEP_KEEP) {
  test(`去网页深聊分隔符·不动：${name}`, () => {
    const { text, hits } = sanitizeForExternalWeb(input);
    assert.equal(text, input);
    assert.equal(hits.pathsOrIds, 0);
  });
}
