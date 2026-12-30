'use strict';
// 公司 HUB-H · 机器人分身界面（S3 对话主页风 + 旧版界面）真实隔离 Electron 窗口 E2E 验证（CDP，1440×900，零真实凭据）：
// 覆盖：
//   1. 新建双身份切换、零预选群、网关群+同步群合并（含 # 尾缀群 ID）、零私聊混入；
//   2. 未绑定未选群保存停用配置（不带 confirmRobotBind） -> 绑定但未连接态选群并确认机器人名称启用 -> 断开态硬阻断草稿发送；
//   3. S3 五大子页签（回复范围 / 权限护栏 / 角色与规则 / 群共享资料 / 沙盒试答）真实鼠键表单填写、切页签防丢落盘与 1440×900 零溢出；
//   4. 互审高风险护栏真窗实测：全部分身暂停态点自动回群不暗调 pause-all；关闭 autoText 护栏后单群升自动弹窗准确展示机器人名、具体群、提问范围、护栏联动、无需逐条审批与不可撤回；点取消零数据改动；点确认仅升级所点单群不扩围；
//   5. 单条审批回群不说「已送达」、禁撤回与批量发机器人稿、深色主题与新旧界面无损互切。

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { railClick, railHas } = require('./helpers/rail-nav');
const D = require('../core/company-assistant/data');

const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/avatar-robot-cdp');
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});
// 跟隔离 welink-cli-standin 的登录身份一致，保留生产代码对跨账号快照的过滤。
const ME = 'user001';
const h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function seedSnapshot(dataDir, now) {
  const snap = {
    at: now - 60000,
    day: D.dayKey(now),
    login: { ok: true, uid: ME },
    conversations: [
      { id: 'u_colleague_1', name: '李明', group: false },
      { id: 'u_boss_1', name: '王主管', group: false },
      { id: 'sync_group_2#', name: '本机同步研发群2', group: true },
      { id: 'gw_group_1#', name: '网关可见试点群1', group: true },
    ],
    messages: {
      'sync_group_2#': [{
        sourceId: 'msg:g2:1', conv: 'sync_group_2#', convName: '本机同步研发群2', key: '1',
        at: now - 10 * 60000, sender: '李明', account: 'u_colleague_1', mine: false, atMe: true,
        text: '请问本周构建规范在哪看？', contentType: 'TEXT_MSG', displayTime: '', preview: '请问本周构建规范在哪看？',
      }],
    },
    meetings: [],
    calendar: [],
    mails: [],
    errors: [],
  };
  const dir = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  const avatarRoot = path.join(dataDir, 'avatar', h16(ME));
  fs.mkdirSync(avatarRoot, { recursive: true });
  fs.writeFileSync(path.join(avatarRoot, 'settings.json'), JSON.stringify({
    roster: { people: { u_boss_1: { name: '王主管', rel: 'leader', protected: true } }, groups: {} },
  }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-avatar-robot-cdp-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  seedSnapshot(dataDir, Date.now());

  const report = {
    passed: false,
    nativeRobotBackend: false,
    checks: [],
    metrics: {},
    consoleErrors: [],
  };

  let hub = null, c = null;
  const stop = async () => {
    if (hub) { report.teardown = await gracefulQuit(hub); hub = null; }
    if (c) { await c.close(); c = null; }
  };

  const shot = async name => {
    const img = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(img.data, 'base64'));
  };

  const until = async (expr, ms = 25000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (typeof expr === 'function' ? await expr() : await c.eval(expr)) return;
      await _waitMs(100);
    }
    throw new Error('Timeout waiting for: ' + (typeof expr === 'function' ? expr.toString() : expr));
  };

  const click = async selector => {
    await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&!e.disabled&&e.getBoundingClientRect().width>0})()`);
    const pt = await c.eval(`(()=>{
      const e = document.querySelector(${JSON.stringify(selector)});
      e.scrollIntoView({ block: 'nearest' });
      let r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, t = document.elementFromPoint(x, y);
      if (t && t !== e && !e.contains(t)) {
        const w3 = t.closest?.('.w3-card'); if (w3) w3.querySelector('[data-w3c="close"]')?.click();
        const nt = t.closest?.('.hub-notice'); if (nt) nt.querySelector('.hub-notice-close')?.click();
        const dg = t.closest?.('dialog[open]'); if (dg && !e.closest('dialog[open]')) dg.close();
        r = e.getBoundingClientRect(); x = r.x + r.width / 2; y = r.y + r.height / 2;
        t = document.elementFromPoint(x, y);
      }
      const hit = !t || t === e || e.contains(t) || t.contains(e);
      return { x, y, hit, over: t ? (t.tagName + '#' + (t.id || '') + '.' + String(t.className || '')) : 'null' };
    })()`);
    assert.equal(pt.hit, true, `按钮 ${selector} 被遮挡，落点: ${pt.over}`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: pt.x, y: pt.y });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: pt.x, y: pt.y });
  };

  const fillInput = async (selector, value, pressEnter = false) => {
    await click(selector);
    await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await c.send('Input.insertText', { text: value });
    if (pressEnter) {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    } else {
      await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    }
  };

  const checkScreenMetrics = async label => {
    try { await until(`[...document.querySelectorAll('#avatar-page img')].every(i => i.complete && i.naturalWidth > 0)`, 4000); } catch {}
    const m = await c.eval(`(()=>{
      const p = document.getElementById('avatar-page');
      const r = p.getBoundingClientRect();
      const pane = p.querySelector('.s3-pane');
      const smallFonts = [];
      for (const el of p.querySelectorAll('*')) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || !el.textContent.trim()) continue;
        const fs = parseFloat(st.fontSize);
        if (fs > 0 && fs < 11.5) smallFonts.push({ tag: el.tagName, cls: String(el.className || ''), fs });
      }
      const brokenImgs = [...p.querySelectorAll('img')].filter(img => !img.complete || img.naturalWidth === 0).map(img => img.getAttribute('src'));
      return {
        pageVOver: Math.max(0, p.scrollHeight - p.clientHeight),
        pageHOver: Math.max(0, p.scrollWidth - p.clientWidth),
        paneVOver: pane ? Math.max(0, pane.scrollHeight - pane.clientHeight) : 0,
        docVOver: Math.max(0, document.documentElement.scrollHeight - innerHeight),
        smallFonts: smallFonts.length,
        brokenImgs,
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    })()`);
    report.metrics[label] = m;
    assert.ok(m.pageVOver <= 2 && m.pageHOver <= 2 && m.docVOver <= 2, `${label} 页面外层溢出: ${JSON.stringify(m)}`);
    assert.ok(m.paneVOver <= 2, `${label} 子页签超过一屏 (${m.paneVOver}px): ${JSON.stringify(m)}`);
    assert.equal(m.smallFonts, 0, `${label} 存在过小字号`);
    assert.deepEqual(m.brokenImgs, [], `${label} 存在破图`);
  };

  try {
    hub = await launchIsolatedHub({
      entryPath: repo,
      cwd: repo,
      dataDir,
      port: await freePort(),
      windowMode: 'hidden',
      label: 'avatar-robot-cdp',
      extraEnv: {
        AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
        AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'),
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'),
        CODEX_HOME: path.join(root, 'unused-codex'),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_COMPANY_ASSISTANT: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_W3_TIMER: '0',
        CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'),
        WELINK_STANDIN_ANY_GROUP: '1',
        CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
      },
    });
    c = await connectFirstPage(hub);
    await c.send('Runtime.enable');
    await c.send('Network.enable');
    await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    c.on?.('Runtime.exceptionThrown', p => report.consoleErrors.push(p?.exceptionDetails?.text || 'exception'));

    await until(`!document.querySelector('.boot-splash-layer')`, 45000);
    await until(() => railHas(c, 'btn-avatar'));
    await until("require('electron').ipcRenderer.invoke('avatar:status',{autoCheck:true}).then(s=>!!s.owner)");
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);

    // 在点开分身页前挂载契约观测与隔离测试桩（若当前分支基线尚未合入 status.robot 后端，则在真实 Hub IPC 之上补齐 status.robot 与机器人专有字段模拟，零真实外发）
    report.nativeRobotBackend = await c.eval(`(async () => {
      const { ipcRenderer } = require('electron');
      const raw = await ipcRenderer.invoke('avatar:status', { autoCheck: true });
      if (raw.owner !== ${JSON.stringify(ME)}) throw new Error('隔离 WeLink 登录身份与本机同步的群不一致');
      const contacts = await ipcRenderer.invoke('avatar:targets');
      if (!contacts.groups?.some(g => g.id === 'sync_group_2#')) throw new Error('本机同步的群未到达主进程名单');
      const hasNative = Boolean(raw && typeof raw.robot === 'object');
      const calls = [];
      const botMeta = new Map();
      const simState = {
        pausedOverride: null,
        robot: {
          bound: false,
          connected: false,
          name: '',
          reason: '尚未在助理页绑定 WeLink 机器人',
          bindingKey: '',
          groups: [
            { id: 'gw_only_group_9#', name: '网关曾见专属群9', type: 'group' },
          ],
        },
        extraItems: [],
      };
      window.__robotCdp = {
        calls,
        simState,
        setRobot(patch) { Object.assign(simState.robot, patch); ipcRenderer.emit('avatar:changed'); },
        setPaused(v) { simState.pausedOverride = v; ipcRenderer.emit('avatar:changed'); },
        pushBotItem(it) { simState.extraItems.push(it); ipcRenderer.emit('avatar:changed'); },
        clearCalls() { calls.length = 0; },
      };
      const origInvoke = ipcRenderer.invoke.bind(ipcRenderer);
      const decorate = res => {
        if (!res || typeof res !== 'object') return res;
        if (!Array.isArray(res.avatars)) return res;
        const out = {
          ...res,
          robot: { ...simState.robot },
          ...(simState.pausedOverride !== null ? { paused: simState.pausedOverride } : {}),
        };
        out.avatars = res.avatars.map(a => {
          const m = botMeta.get(a.id);
          if (!m) return a;
          return {
            ...a,
            identity: 'bot',
            enabled: m.enabled,
            botAudience: m.botAudience,
            botMembers: m.botMembers,
            bindingKey: m.bindingKey,
            ...(m.autoSend ? { autoSend: m.autoSend } : {}),
            botIssue: m.botIssue || (!simState.robot.bound ? simState.robot.reason : ''),
          };
        });
        const liveIds = new Set((out.items || []).map(i => i.id));
        out.items = [
          ...(out.items || []),
          ...simState.extraItems.filter(i => !liveIds.has(i.id)),
        ];
        return out;
      };
      ipcRenderer.invoke = async (ch, payload) => {
        if (String(ch).startsWith('avatar:')) {
          calls.push([ch, payload ? JSON.parse(JSON.stringify(payload)) : {}]);
        }
        if (ch === 'avatar:create' && payload?.identity === 'bot') {
          const forwardPayload = !raw?.robot?.bound ? { ...payload, enabled: false } : payload;
          if (!raw?.robot?.bound) {
            delete forwardPayload.confirmRobotBind;
            delete forwardPayload.expectedBindingKey;
          }
          const r = await origInvoke(ch, forwardPayload);
          if (r?.createdId) {
            botMeta.set(r.createdId, {
              enabled: payload.enabled === true,
              botAudience: payload.botAudience || 'owner',
              botMembers: Array.isArray(payload.botMembers) ? payload.botMembers : [],
              bindingKey: payload.confirmRobotBind ? (payload.expectedBindingKey || '') : '',
              autoSend: { on: false, scope: 'convs', convs: [] },
              botIssue: '',
            });
          }
          return decorate(r);
        }
        if (ch === 'avatar:update' && botMeta.has(payload?.avatarId)) {
          const m = botMeta.get(payload.avatarId);
          const p = payload.patch || {};
          if ('enabled' in p) m.enabled = p.enabled !== false;
          if ('botAudience' in p) m.botAudience = p.botAudience;
          if ('botMembers' in p) m.botMembers = p.botMembers;
          if (p.confirmRobotBind === true && p.enabled === true) {
            m.bindingKey = p.expectedBindingKey || simState.robot.bindingKey;
            m.botIssue = '';
          }
          const scopeChanged = ('targets' in p) || ('botAudience' in p) || ('botMembers' in p);
          if (scopeChanged && m.autoSend?.on) {
            m.autoSend = { ...m.autoSend, on: false };
          }
          const forwardPatch = { ...p };
          if (!raw?.robot?.bound) {
            delete forwardPatch.enabled;
            delete forwardPatch.confirmRobotBind;
            delete forwardPatch.expectedBindingKey;
          }
          const r = Object.keys(forwardPatch).length
            ? await origInvoke(ch, { ...payload, patch: forwardPatch })
            : await origInvoke('avatar:status');
          return decorate(r);
        }
        if (ch === 'avatar:auto-send' && botMeta.has(payload?.avatarId) && !raw?.robot?.bound) {
          const m = botMeta.get(payload.avatarId);
          m.autoSend = payload.on
            ? { on: true, scope: payload.scope || 'convs', convs: payload.convs || [], since: Date.now() }
            : { ...(m.autoSend || {}), on: false };
          const r = await origInvoke('avatar:status');
          return decorate(r);
        }
        if (ch === 'avatar:send' && simState.extraItems.some(x => x.id === payload?.itemId)) {
          simState.extraItems = simState.extraItems.filter(x => x.id !== payload.itemId);
          const r = await origInvoke('avatar:status');
          return { ...decorate(r), ok: true };
        }
        if (ch === 'avatar:tryout-run' && payload?.identity === 'bot') {
          return {
            ok: true,
            result: {
              id: 'cdp_try_1',
              at: Date.now(),
              question: payload.question,
              action: 'draft',
              answer: '请查阅本群置顶的《版本联调提单模板.md》第 2 节。',
              confidence: 91,
              basis: ['问答卡 · 联调提单规范'],
            },
          };
        }
        const r = await origInvoke(ch, payload);
        return String(ch).startsWith('avatar:') ? decorate(r) : r;
      };
      return hasNative;
    })()`);

    // ================= 1. 打开分身页 -> 切换「机器人分身」核验零预选、网关群+同步群合并（含 # 尾缀） =================
    await railClick(c, click, 'btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden && !!document.querySelector('#avatar-page [data-s3="init-identity"][data-val="bot"]')`);
    await click('#avatar-page [data-s3="init-identity"][data-val="bot"]');
    await until(`!!document.querySelector('#avatar-page [data-s3-bot-init]')`);
    await until(`!!document.querySelector('#avatar-page [data-s3="bot-init-toggle-group"][data-id="sync_group_2#"]')`);
    await checkScreenMetrics('01-s3-bot-create-unbound');
    await shot('01-s3-bot-create');

    const initCheck = await c.eval(`(()=>{
      const root = document.getElementById('avatar-page');
      const checkedCount = root.querySelectorAll('[data-s3-init-list] .s3-chk.on').length;
      const ids = [...root.querySelectorAll('[data-s3-init-list] [data-s3="bot-init-toggle-group"]')].map(e => e.dataset.id);
      const txt = root.textContent || '';
      return {
        checkedCount,
        hasGwGroup: ids.includes('gw_only_group_9#'),
        hasSyncGroup: ids.includes('sync_group_2#'),
        hasDmColleague: txt.includes('李明'),
        hasHint: txt.includes('将机器人拉入所选群，群成员从名单里 @它才会收到'),
        enableDisabled: root.querySelector('[data-s3="bot-create-enable"]')?.disabled === true,
      };
    })()`);
    assert.equal(initCheck.checkedCount, 0, '机器人分身新建必须零预选群');
    assert.equal(initCheck.hasGwGroup, true, '必须合并显示 status.robot.groups 中带 # 尾缀的网关群');
    assert.equal(initCheck.hasSyncGroup, true, '必须合并显示 targets.groups 中的本机同步群，不拿 robot.groups 当白名单');
    assert.equal(initCheck.hasDmColleague, false, '选群列表严禁混入私聊联系人');
    assert.equal(initCheck.hasHint, true);
    assert.equal(initCheck.enableDisabled, true);

    // ================= 2. 未绑定未选群保存停用配置 -> 绑定但未连接态选群并确认启用 -> 断开态禁发 =================
    await fillInput('#avatar-page [data-s3-in="botInitName"]', '研发共享答疑助手');
    await fillInput('#avatar-page [data-s3-in="botInitRoleBg"]', '负责研发群提测与规范FAQ答疑');
    await c.eval(`window.__robotCdp.clearCalls()`);
    await click('#avatar-page [data-s3="bot-create-disabled"]');
    await until(`!!document.querySelector('#avatar-page [data-bot-banner="disabled"]')`);
    await checkScreenMetrics('02-s3-bot-saved-disabled');

    const createPayload = await c.eval(`window.__robotCdp.calls.find(x => x[0] === 'avatar:create')?.[1] || null`);
    assert.ok(createPayload, '应调用 avatar:create');
    assert.equal(createPayload.identity, 'bot');
    assert.equal(createPayload.enabled, false);
    assert.equal('confirmRobotBind' in createPayload, false, '未启用停用配置绝不传 confirmRobotBind');
    assert.equal('expectedBindingKey' in createPayload, false);

    // 模拟用户在助理页绑定了机器人「小禾助手」，但当前处于未连接态（bound:true, connected:false）
    await c.eval(`window.__robotCdp.setRobot({ bound: true, connected: false, name: '小禾助手', reason: '网关连接休眠中', bindingKey: 'rk-cdp-001' })`);
    await click('#avatar-page [data-s3="subtab"][data-val="scope"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="toggle-target"][data-id="gw_group_1#"]')`);
    // 外层 .s3-main 也是 section。左右两列各有一份勾选，分别核对已选列表和落盘的群号。
    const selected = [];
    for (const groupId of ['gw_group_1#', 'sync_group_2#']) {
      await click(`#avatar-page [data-s3-pick-list] button.s3-chk[data-s3="toggle-target"][data-id="${groupId}"]`);
      selected.push(groupId);
      await until(`[...document.querySelectorAll('#avatar-page .s3-cc2 > section .s3-chk.on[data-s3="toggle-target"]')].map(e=>e.dataset.id).sort().join('|')===${JSON.stringify(selected.slice().sort().join('|'))}`);
      const targets = await c.eval(`require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.avatars[0].targets.map(t=>t.id).sort())`);
      assert.deepEqual(targets, selected.slice().sort(), '左侧所选群与实际保存的范围一致');
    }

    // 点击横幅「确认小禾助手并启用」（尽管 connected:false 也可启用）
    await until(`!!document.querySelector('#avatar-page [data-s3="bot-enable-open"]')`);
    await click('#avatar-page [data-s3="bot-enable-open"]');
    await until(`!!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    await click('#avatar-page [data-av="confirm-yes"]');
    await until(`!document.querySelector('#avatar-page [data-keep="confirm"]')`);

    const enableCall = await c.eval(`window.__robotCdp.calls.filter(x => x[0] === 'avatar:update').at(-1)?.[1]`);
    assert.deepEqual({ ...enableCall.patch, expectedGroupIds: [...enableCall.patch.expectedGroupIds].sort() }, {
      enabled: true,
      confirmRobotBind: true,
      expectedBindingKey: 'rk-cdp-001',
      expectedGroupIds: ['gw_group_1#', 'sync_group_2#'],
    });

    // 注入一条待审机器人草稿，验证在 connected:false 期间发送按钮被禁用且提示原因
    const botAvId = await c.eval(`require('electron').ipcRenderer.invoke('avatar:status').then(r => r.avatars[0].id)`);
    await c.eval(`window.__robotCdp.pushBotItem({
      id: 'cdp_bot_draft_1',
      avatarId: ${JSON.stringify(botAvId)},
      identity: 'bot',
      conv: 'gw_group_1#',
      convName: '网关可见试点群1',
      group: true,
      who: '李明',
      text: '@小禾助手 请问提测检查清单在哪里？',
      state: 'ready',
      action: 'draft',
      draft: '提测检查清单请看本群置顶文档第一节。',
      confidence: 89,
      basis: '群共享规范.md',
      at: Date.now() - 30000,
    })`);
    await click('#avatar-page [data-s3="subtab"][data-val="overview"]');
    await until(`!!document.querySelector('#avatar-page [data-bot-send-blocked="1"]')`);
    assert.equal(await c.eval(`document.querySelector('#avatar-page [data-av="send"]')?.disabled`), true, '断开连接时审批发送按钮必须禁用');
    await checkScreenMetrics('02b-s3-bot-disconnected-blocked');
    await shot('02-s3-bot-disconnected-send-blocked');
    report.checks.push('阶段1-2通过：双身份零预选创建、停用配置保存、断开态确认启用与禁发送验证通过');

    // ================= 3. 恢复机器人连接 -> 遍历五大子页签验证真实表单落盘与 1440×900 零溢出 =================
    await c.eval(`window.__robotCdp.setRobot({ connected: true, reason: '' })`);
    await click('#avatar-page [data-s3="subtab"][data-val="scope"]');
    await until(`!!document.querySelector('#avatar-page [data-bot-scope-audience]')`);
    await click('#avatar-page [data-s3="bot-set-audience"][data-val="selected"]');
    await until(`!!document.querySelector('#avatar-page [data-s3-in="botMemberInput"]')`);
    await fillInput('#avatar-page [data-s3-in="botMemberInput"]', '李明 u_colleague_1');
    await click('#avatar-page [data-s3="bot-add-member"]');
    await until(`!!document.querySelector('#avatar-page [data-bot-member="u_colleague_1"]')`);
    await checkScreenMetrics('03-s3-tab-scope');
    await shot('03-s3-bot-scope');

    // 权限护栏页：先关闭 autoText 护栏以供后续互审负例验证
    await click('#avatar-page [data-s3="subtab"][data-val="perm"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="perm-sw"][data-key="autoText"]')`);
    await checkScreenMetrics('04-s3-tab-perm');
    const autoTextNow = await c.eval(`document.querySelector('#avatar-page [data-s3="perm-sw"][data-key="autoText"]')?.getAttribute('aria-checked')`);
    if (autoTextNow === 'true') {
      await click('#avatar-page [data-s3="perm-sw"][data-key="autoText"]');
      await until(`document.querySelector('#avatar-page [data-s3="perm-sw"][data-key="autoText"]')?.getAttribute('aria-checked') === 'false'`);
    }

    // 角色与规则页
    await click('#avatar-page [data-s3="subtab"][data-val="custom"]');
    await until(`!!document.querySelector('#avatar-page [data-s3-in="botName"]')`);
    await checkScreenMetrics('05-s3-tab-custom');
    await fillInput('#avatar-page [data-s3-in="botName"]', '架构群共享助手');
    await click('#avatar-page [data-s3="save-persona"]');
    await until(`require('electron').ipcRenderer.invoke('avatar:status').then(s=>s.avatars[0].name==='架构群共享助手')`);

    // 群共享资料页：输入 roleBg 后不点保存直接切到试答页验证防丢自动落盘，再回来添加问答卡
    await click('#avatar-page [data-s3="subtab"][data-val="ctx"]');
    await until(`!!document.querySelector('#avatar-page [data-s3-in="roleBg"]')`);
    await checkScreenMetrics('06-s3-tab-ctx');
    await c.eval(`(()=>{
      const e = document.querySelector('#avatar-page [data-s3-in="roleBg"]');
      e.value = '负责架构评审与提测准入FAQ客观答疑';
      e.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await click('#avatar-page [data-s3="subtab"][data-val="try"]');
    await until(`!!document.querySelector('#avatar-page [data-try-ask]')`);
    await checkScreenMetrics('07-s3-tab-try');

    const flushedRoleBg = await c.eval(`require('electron').ipcRenderer.invoke('avatar:status').then(r => r.avatars[0].roleBg)`);
    assert.equal(flushedRoleBg, '负责架构评审与提测准入FAQ客观答疑', '未点保存直接切换页签应自动保存 roleBg');

    // 在试答页点示例题并存为问答卡
    await click('#avatar-page [data-s3="try-fill"]');
    await until(`!!document.querySelector('#avatar-page .s3-try-ans')`);
    await shot('05-s3-bot-try');
    await click('#avatar-page .s3-try-rate-bar [data-s3="bot-item-to-qa"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="add-qa-save"]')`);
    await click('#avatar-page [data-s3="add-qa-save"]');
    await until(`!document.querySelector('#avatar-page [data-s3="add-qa-save"]')`);
    await shot('04-s3-bot-ctx');
    report.checks.push('阶段3通过：五大配置子页签 1440×900 全部零溢出，切页签防丢、成员选择与试答转问答卡全部真实落盘');

    // ================= 4. 互审高风险护栏真窗实测（暂停态零 pause-all、确认框要素、取消零改动、单群升自动不扩围） =================
    await click('#avatar-page [data-s3="subtab"][data-val="scope"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="chat-mode"][data-id="gw_group_1#"][data-val="auto"]')`);

    // 4.1 暂停态测试：点总开关不调 pause-all、不改数据
    await c.eval(`window.__robotCdp.setPaused(true)`);
    await until(`document.getElementById('avatar-page')?.textContent.includes('数字分身已全部暂停')`);
    await click('#avatar-page [data-s3="subtab"][data-val="overview"]');
    await c.eval(`window.__robotCdp.clearCalls()`);
    await click('#avatar-page [data-s3="toggle-auto"]');
    await until(`(document.getElementById('avatar-page')?.textContent || '').includes('全部暂停状态')`);
    const pausedMutations = await c.eval(`window.__robotCdp.calls.filter(x => ['avatar:pause-all','avatar:update','avatar:auto-send'].includes(x[0]))`);
    assert.deepEqual(pausedMutations, [], '暂停态下点机器人自动回群严禁调 pause-all 或任何写操作');

    // 4.2 解除暂停，保持 autoText === false，在范围页仅点单群 gw_group_1# 的「自动回」
    await c.eval(`window.__robotCdp.setPaused(false)`);
    await until(`!document.getElementById('avatar-page')?.textContent.includes('数字分身已全部暂停')`);
    await click('#avatar-page [data-s3="subtab"][data-val="scope"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="chat-mode"][data-id="gw_group_1#"][data-val="auto"]')`);
    await c.eval(`window.__robotCdp.clearCalls()`);
    await click('#avatar-page [data-s3="chat-mode"][data-id="gw_group_1#"][data-val="auto"]');
    await until(`!!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    await shot('06-s3-bot-auto-confirm-modal');

    const modalText = await c.eval(`document.querySelector('#avatar-page [data-keep="confirm"]')?.textContent || ''`);
    assert.match(modalText, /小禾助手/, '确认弹窗须展示准确机器人名称');
    assert.match(modalText, /自动回群生效群聊（共 1 个）：网关可见试点群1/, '单群升自动弹窗只准列所点的 1 个群，禁扩围');
    assert.doesNotMatch(modalText, /本机同步研发群2/, '未点的第二个草稿群严禁被卷入');
    assert.match(modalText, /你本人及指定成员（李明）从名单 @它/, '确认弹窗须展示准确提问范围');
    assert.match(modalText, /允许机器人自动回复文字.*一并开启/, '已关护栏必须在确认弹窗中显式声明');
    assert.match(modalText, /无需你逐条审批/);
    assert.match(modalText, /不能撤回/);

    // 点取消：验证 0 次 IPC 写操作、autoText 保持 false、autoSend.on 保持 false
    await click('#avatar-page [data-av="confirm-no"]');
    await until(`!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    const cancelMutations = await c.eval(`window.__robotCdp.calls.filter(x => ['avatar:update','avatar:auto-send'].includes(x[0]))`);
    assert.deepEqual(cancelMutations, [], '点取消必须零数据改动');

    // 再次点击单群 gw_group_1# 的「自动回」并点确认：验证仅 gw_group_1# 开启自动回群
    await click('#avatar-page [data-s3="chat-mode"][data-id="gw_group_1#"][data-val="auto"]');
    await until(`!!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    await click('#avatar-page [data-av="confirm-yes"]');
    await until(`!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    const autoSendCall = await c.eval(`window.__robotCdp.calls.filter(x => x[0] === 'avatar:auto-send').at(-1)?.[1]`);
    assert.deepEqual(autoSendCall, {
      avatarId: botAvId,
      expectedOwner: ME,
      expectedBindingKey: 'rk-cdp-001',
      on: true,
      ack: true,
      scope: 'convs',
      convs: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group' }],
    });
    report.checks.push('阶段4通过：暂停态零 pause-all、风险确认五要素、点取消零改动、单群升自动零扩围真窗实测全部通过');

    // ================= 5. 单条审批回群不说已送达 + 深色主题 + 旧版界面互切 =================
    await click('#avatar-page [data-s3="subtab"][data-val="overview"]');
    await until(`!!document.querySelector('#avatar-page [data-av="send"]:not([disabled])')`);
    await click('#avatar-page [data-av="send"]');
    await until(`(document.getElementById('avatar-page')?.textContent || '').includes('已提交机器人回群请求')`);
    const afterSendText = await c.eval(`document.getElementById('avatar-page')?.textContent || ''`);
    assert.equal(afterSendText.includes('已送达'), false, '机器人审批发送严禁显示已送达');

    await c.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await _waitMs(150);
    await checkScreenMetrics('08-s3-bot-dark');
    await shot('07-s3-bot-overview-dark');

    await c.eval(`document.documentElement.removeAttribute('data-theme')`);
    await click('#avatar-page [data-s3="toggle-menu"]');
    await until(`!!document.querySelector('#avatar-page .s3-menu [data-s3="switch-legacy"]')`);
    await click('#avatar-page .s3-menu [data-s3="switch-legacy"]');
    await until(`!!document.querySelector('#avatar-page .avx-head [data-av="new-ui"]')`);
    await click(`#avatar-page [data-av="sel"][data-id=${JSON.stringify(botAvId)}]`);
    await click('#avatar-page [data-av="tab"][data-k="auto"]');
    await until(`!!document.querySelector('#avatar-page [data-auto-card]')`);
    await shot('08-legacy-bot-view');
    await click('#avatar-page .avx-head [data-av="new-ui"]');
    await until(`!!document.querySelector('#avatar-page .s3-lay')`);

    assert.equal(report.consoleErrors.length, 0, `前端运行期异常: ${JSON.stringify(report.consoleErrors)}`);
    report.checks.push('阶段5通过：单条审批文案合规（不说已送达）、深色主题零溢出、新旧版界面无损切换与 0 控制台报错通过');
    report.passed = true;
  } catch (err) {
    report.error = err.stack || String(err);
    if (c) {
      try { await shot('failed-step'); } catch {}
      try {
        report.domOnError = await c.eval(`({
          hidden: document.getElementById('avatar-page')?.hidden,
          text: (document.getElementById('avatar-page')?.textContent || '').slice(0, 600),
        })`);
      } catch {}
    }
    process.exitCode = 1;
  } finally {
    await stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    fs.writeFileSync(path.join(out, 'robot-cdp-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  }
})();
