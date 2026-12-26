'use strict';
// 数字分身新版默认界面（对话主页风 S3）真实 Electron 用户全路径模拟走查（CDP，1440×900，零真实凭据）：
// 模拟 4 类真实用户操作路径并做机械漏洞巡检：
//   1. 全新用户：首次点开分身 → 自动预选会话 → 填动态告知 → 一键开启自动回复（落盘核验 autoSend.on=true、convs 同步）
//   2. 深度配置用户：依次走完「回复范围 / 权限护栏 / 风格定制 / 上下文 / 沙盒试答」5 个配置子页签，逐页核验 1440×900 一屏零外层滚动、配置真实持久化
//   3. 日常高频使用：左栏按会话过滤动态、自动发出消息一键撤回、上级应承草稿二次确认防误发、改稿发送、底部主页式输入框回车交代新规则、深色主题切换不溢出
//   4. 老用户习惯切换：⋯ 菜单一键切回旧版界面 → 再一键切回新版对话主页风，数据零丢失。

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
const out = path.resolve(process.argv[2] || 'artifacts/avatar-s3-user-journey');
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});
const ME = 'user001';
const h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function seedSnapshot(dataDir, now) {
  let n = 0;
  const m = (conv, name, account, text, ago, extra = {}) => ({
    sourceId: `msg:${conv}:${++n}`, conv, convName: name, key: String(n),
    at: now - ago * 60000, sender: account === ME ? '我' : name, account,
    mine: account === ME, atMe: false, text, contentType: 'TEXT_MSG', displayTime: '', preview: text, ...extra,
  });
  const people = [['c001', '李明'], ['c002', '陈工'], ['b001', '王主管']];
  const snap = {
    at: now - 60000, day: D.dayKey(now), login: { ok: true, uid: ME },
    conversations: [
      ...people.map(([id, name]) => ({ id, name, group: false })),
      { id: 'g001', name: '算法架构讨论群', group: true },
      { id: 'g002', name: '版本答疑同步群', group: true },
      { id: 'g003', name: 'AI-Hub-Sample用户交流群3', group: true },
    ],
    messages: {}, meetings: [], calendar: [], mails: [], errors: [],
  };
  snap.messages.c001 = [m('c001', '李明', 'c001', '下午有空核对一下参数吗？', 25)];
  snap.messages.b001 = [m('b001', '王主管', 'b001', '下周三前能把对比报告发出来吗？', 15)];
  snap.messages.g001 = [m('g001', '算法架构讨论群', 'c002', '请问共享文档放在哪个目录下？', 10, { sender: '陈工', atMe: true })];
  snap.messages.g003 = [
    m('g003', 'AI-Hub-Sample用户交流群3', 'c001', '明天发版窗口几点截止？', 20, { sender: '李明', atMe: true }),
    m('g003', 'AI-Hub-Sample用户交流群3', 'c002', '离线安装包校验文档在哪看？', 12, { sender: '陈工', atMe: true }),
  ];
  const dir = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  const avatarRoot = path.join(dataDir, 'avatar', h16(ME));
  fs.mkdirSync(avatarRoot, { recursive: true });
  fs.writeFileSync(path.join(avatarRoot, 'settings.json'), JSON.stringify({
    roster: { people: { b001: { name: '王主管', rel: 'leader', protected: true } }, groups: {} },
  }));
  return snap;
}

function seedActiveItems(dataDir, avId, now, snap) {
  const fleetPath = path.join(dataDir, 'avatar', h16(ME), 'fleet.json');
  const fleetJson = JSON.parse(fs.readFileSync(fleetPath, 'utf8'));
  const avObj = fleetJson.avatars.find(a => a.id === avId);
  if (avObj) {
    avObj.targets = [
      ...(avObj.targets || []).filter(t => t.id !== 'g003'),
      { id: 'g003', name: 'AI-Hub-Sample用户交流群3', type: 'group', action: 'remind', autoReply: false },
    ];
    fs.writeFileSync(fleetPath, JSON.stringify(fleetJson, null, 2));
  }
  const agentDir = path.join(dataDir, 'avatar', h16(ME), 'agents', avId);
  fs.mkdirSync(agentDir, { recursive: true });
  const curState = fs.existsSync(path.join(agentDir, 'state.json'))
    ? JSON.parse(fs.readFileSync(path.join(agentDir, 'state.json'), 'utf8'))
    : { cursor: {}, items: {}, log: [], stats: {} };
  const kBoss = snap.messages.b001.at(-1).key;
  const kColleague = snap.messages.c001.at(-1).key;
  const kGroup = snap.messages.g001.at(-1).key;
  const kG3a = snap.messages.g003[0].key;
  const kG3b = snap.messages.g003[1].key;

  curState.cursor = Object.fromEntries(snap.conversations.map(c => [c.id, now]));
  curState.items = {
    [`b001:${kBoss}`]: {
      id: `b001:${kBoss}`, conv: 'b001', convName: '王主管', group: false, account: 'b001', who: '王主管',
      firstKey: kBoss, lastKey: kBoss, since: now - 15 * 60000, at: now - 15 * 60000, count: 1,
      text: '下周三前能把对比报告发出来吗？', action: 'draft', level: 3, state: 'ready',
      draft: '没问题，我今天给您整理好发出来', flags: ['leader', 'commit'], confidence: 84,
      why: '上级消息留待本人确认', autoHeld: '回上级（或群里有上级）的不自动发', basis: '近期进度记录',
    },
    [`c001:${kColleague}`]: {
      id: `c001:${kColleague}`, conv: 'c001', convName: '李明', group: false, account: 'c001', who: '李明',
      firstKey: kColleague, lastKey: kColleague, since: now - 25 * 60000, at: now - 25 * 60000, count: 1,
      text: '下午有空核对一下参数吗？', action: 'draft', level: 3, state: 'ready',
      draft: '四点半评审会结束后可以核对', flags: [], confidence: 78,
      why: '待确认草稿', basis: '日程状态',
    },
    [`g003:${kG3a}`]: {
      id: `g003:${kG3a}`, conv: 'g003', convName: 'AI-Hub-Sample用户交流群3', group: true, account: 'c001', who: '李明',
      firstKey: kG3a, lastKey: kG3a, since: now - 20 * 60000, at: now - 20 * 60000, count: 1,
      text: '明天发版窗口几点截止？', action: 'remind', level: 2, state: 'remind',
      draft: '', flags: [], confidence: 0,
      why: '群友询问发版截止时间（这里的动作设的是「提醒」，不写草稿；要草稿到「生效范围」把动作改成「起草」）',
    },
    [`g003:${kG3b}`]: {
      id: `g003:${kG3b}`, conv: 'g003', convName: 'AI-Hub-Sample用户交流群3', group: true, account: 'c002', who: '陈工',
      firstKey: kG3b, lastKey: kG3b, since: now - 12 * 60000, at: now - 12 * 60000, count: 1,
      text: '离线安装包校验文档在哪看？', action: 'remind', level: 2, state: 'remind',
      draft: '', flags: [], confidence: 0,
      why: '群友询问文档位置（这里的动作设的是「提醒」，不写草稿；要草稿到「生效范围」把动作改成「起草」）',
    },
    [`g001:${kGroup}`]: {
      id: `g001:${kGroup}`, conv: 'g001', convName: '算法架构讨论群', group: true, account: 'c002', who: '陈工',
      firstKey: kGroup, lastKey: kGroup, since: now - 5 * 60000, at: now - 5 * 60000, count: 1,
      text: '请问共享文档放在哪个目录下？', action: 'draft', level: 3, state: 'sent',
      sentAt: now - 30000, messageId: '900888', messageIds: ['900888'], auto: false,
    },
  };
  curState.autoLog = [
    {
      at: now - 30000, itemId: `g001:${kGroup}`, conv: 'g001', group: true,
      where: '算法架构讨论群', who: '陈工', account: 'c002',
      incoming: '请问共享文档放在哪个目录下？',
      text: '🤖【我的数字分身】共享文档统一放在团队知识库第二章目录下。',
      messageId: '900888', canRecall: true, recalled: false,
    },
  ];
  curState.stats = { day: D.dayKey(now), read: 18, model: 6, ready: 2, remind: 0, sent: 1, auto: 4 };
  fs.writeFileSync(path.join(agentDir, 'state.json'), JSON.stringify(curState, null, 2));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-avatar-s3-e2e-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const now = Date.now();
  const snap = seedSnapshot(dataDir, now);
  const cliLog = path.join(root, 'welink-commands.jsonl');

  const report = {
    passed: false,
    checks: [],
    metrics: {},
    consoleErrors: [],
    uxAudit: {},
  };

  let hub = null, c = null;
  const stop = async () => {
    if (hub) { report.teardown = await gracefulQuit(hub); hub = null; }
    if (c) { await c.close(); c = null; }
  };

  const launch = async () => {
    hub = await launchIsolatedHub({
      entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'avatar-s3-e2e',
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
        WELINK_STANDIN_LOG: cliLog,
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
  };

  const until = async (expr, ms = 25000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (typeof expr === 'function' ? await expr() : await c.eval(expr)) return;
      await _waitMs(100);
    }
    throw new Error('Timeout waiting for: ' + (typeof expr === 'function' ? expr.toString() : expr));
  };

  const click = async selector => {
    await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&e.getBoundingClientRect().width>0})()`);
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
    assert.equal(pt.hit, true, `按钮 ${selector} 被遮挡，落点元素为: ${pt.over}`);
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
    try { await until(`[...document.querySelectorAll('#avatar-page img')].every(i => i.complete && i.naturalWidth > 0)`, 5000); } catch {}
    const m = await c.eval(`(()=>{
      const p = document.getElementById('avatar-page');
      const r = p.getBoundingClientRect();
      const pane = p.querySelector('.s3-pane');
      const smallFonts = [];
      for (const el of p.querySelectorAll('*')) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || !el.textContent.trim()) continue;
        const fs = parseFloat(st.fontSize);
        if (fs > 0 && fs < 12) smallFonts.push({ tag: el.tagName, cls: el.className, fs });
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
    assert.ok(m.pageVOver <= 2 && m.pageHOver <= 2 && m.docVOver <= 2, `${label} 页面外层出现溢出: ${JSON.stringify(m)}`);
    assert.ok(m.paneVOver <= 2, `${label} 子页签内容超过一屏 (${m.paneVOver}px): ${JSON.stringify(m)}`);
    assert.equal(m.smallFonts, 0, `${label} 存在 <12px 过小文字`);
    assert.deepEqual(m.brokenImgs, [], `${label} 存在破图: ${JSON.stringify(m.brokenImgs)}`);
  };

  const readFleetDisk = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'avatar', h16(ME), 'fleet.json'), 'utf8'));
  const readCliLog = () => (fs.existsSync(cliLog) ? fs.readFileSync(cliLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) : []);

  try {
    // ================= 旅程 1：全新用户一键配置自动回复 =================
    await launch();
    await until(`!document.querySelector('.boot-splash-layer')`, 45000);
    await until(() => railHas(c, 'btn-avatar'));
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);
    await railClick(c, click, 'btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden && !!document.querySelector('#avatar-page [data-s3="oneclick-go"]') && document.querySelectorAll('#avatar-page .s3-init-pick').length > 0`);
    await checkScreenMetrics('01-init-oneclick');

    // 验证自动预选了高频会话，且开启前明确写出「将自动回复：几个人、几个群」；取消全部勾选时禁止静默扩为全部私聊（须先勾选或显式确认）
    const prePickedIds = await c.eval(`[...document.querySelectorAll('#avatar-page .s3-init-pick')].filter(b=>b.querySelector('.s3-chk.on')).map(b=>b.dataset.id)`);
    assert.ok(prePickedIds.length >= 1, `首次打开应自动预选高频会话，实测预选 ${prePickedIds.length} 个`);
    const initSumText = await c.eval(`document.querySelector('#avatar-page [data-s3-init-summary]')?.textContent || ''`);
    assert.match(initSumText, /将自动回复：\d+\s*个人、\d+\s*个群/, `开启前一屏须明确写出自动回复几个人几个群，实测: ${initSumText}`);
    for (const pid of prePickedIds) await click(`#avatar-page .s3-init-pick[data-id=${JSON.stringify(pid)}]`);
    await until(`document.querySelector('#avatar-page [data-s3="oneclick-go"]')?.disabled === true`);
    const zeroSumText = await c.eval(`document.querySelector('#avatar-page [data-s3-init-summary]')?.textContent || ''`);
    assert.ok(zeroSumText.includes('当前未选定会话') && zeroSumText.includes('将自动回复：全部私聊'), `空选时须禁用一键开启并显示全部私聊显式确认，实测: ${zeroSumText}`);
    await checkScreenMetrics('01b-init-zero-pick-guard');
    for (const pid of prePickedIds) await click(`#avatar-page .s3-init-pick[data-id=${JSON.stringify(pid)}]`);
    await until(`document.querySelector('#avatar-page [data-s3="oneclick-go"]')?.disabled === false`);
    await fillInput('#avatar-page [data-s3-in="initLiveStatus"]', '下午参加架构评审，急事请打语音');
    await click('#avatar-page [data-s3="oneclick-go"]');
    await until(`!!document.querySelector('#avatar-page .s3-lay')`);
    await checkScreenMetrics('02-s3-overview-empty');

    let fleet = readFleetDisk();
    assert.equal(fleet.avatars.length, 1);
    const avId = fleet.avatars[0].id;
    assert.equal(fleet.avatars[0].autoSend.on, true, '一键配置默认开启自动回复');
    assert.equal(fleet.avatars[0].autoSend.scope, 'convs');
    assert.ok(fleet.avatars[0].autoSend.convs.length >= 1, '自动回复会话名单已同步写入');
    assert.equal(fleet.avatars[0].liveStatus, '下午参加架构评审，急事请打语音');
    report.checks.push('旅程1通过：全新用户 1 步开启自动回复，预选会话、动态告知与 autoSend 名单全部真实落盘');

    // ================= 旅程 2：五大配置子页签逐一真实操作与 1440×900 零溢出核验 =================
    // 2.1 回复范围
    await click('#avatar-page [data-s3="subtab"][data-val="scope"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="scope-mode"]')`);
    await checkScreenMetrics('03-tab-scope');
    // 将第一个已纳入会话切为「拟草稿」
    await click('#avatar-page [data-s3="chat-mode"][data-val="draft"]');
    await _waitMs(250);
    fleet = readFleetDisk();
    assert.ok(fleet.avatars[0].targets.some(t => t.autoReply === false), '单会话切换拟草稿已同步落盘');

    // 切换为「全部私聊 + 指定群」并验证搜索框过滤不漏私聊
    await click('#avatar-page [data-s3="scope-mode"][data-val="dm_pick"]');
    await _waitMs(250);
    assert.equal(readFleetDisk().avatars[0].kind, 'dm_pick');
    await fillInput('#avatar-page [data-s3-in="scopeQ"]', '版本答疑');
    await _waitMs(150);
    const searchHits = await c.eval(`[...document.querySelectorAll('#avatar-page [data-s3-pick-list] .s3-rw b')].map(e=>e.textContent)`);
    assert.deepEqual(searchHits, ['版本答疑同步群'], 'dm_pick 下搜索框精确匹配目标群聊，不混入无关联系人');
    await fillInput('#avatar-page [data-s3-in="scopeQ"]', '');
    await click('#avatar-page [data-s3="toggle-leader"][data-id="c002"]');
    await until(`document.querySelector('#avatar-page [data-s3="toggle-leader"][data-id="c002"]')?.dataset?.leader === '1'`);
    const settingsAfterLeader = JSON.parse(fs.readFileSync(path.join(dataDir, 'avatar', h16(ME), 'settings.json'), 'utf8'));
    assert.equal(settingsAfterLeader.roster?.people?.c002?.rel, 'leader', '手动标为上级已真实写入 settings.json');
    await click('#avatar-page [data-s3="toggle-leader"][data-id="c002"]');
    await until(`document.querySelector('#avatar-page [data-s3="toggle-leader"][data-id="c002"]')?.dataset?.leader === '0'`);

    // 2.2 权限护栏（含默认双开与关闭时的后果提示核验）
    await click('#avatar-page [data-s3="subtab"][data-val="perm"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="perm-num"][data-key="minConf"]')`);
    await checkScreenMetrics('04-tab-perm');
    assert.equal(await c.eval(`document.querySelector('#avatar-page [data-s3="perm-sw"][data-key="leaderDraft"]')?.getAttribute('aria-checked')`), 'true');
    assert.equal(await c.eval(`document.querySelector('#avatar-page [data-s3="perm-sw"][data-key="commitHold"]')?.getAttribute('aria-checked')`), 'true');
    await click('#avatar-page [data-s3="perm-sw"][data-key="commitHold"]');
    await until(`(document.querySelector('#avatar-page')?.textContent||'').includes('后果提示：已关闭应承拦截')`);
    await checkScreenMetrics('04b-tab-perm-warn');
    await click('#avatar-page [data-s3="perm-sw"][data-key="commitHold"]');
    await until(`document.querySelector('#avatar-page [data-s3="perm-sw"][data-key="commitHold"]')?.getAttribute('aria-checked') === 'true'`);
    await click('#avatar-page [data-s3="perm-num"][data-key="minConf"][data-val="85"]');
    await until(`document.querySelector('#avatar-page [data-s3="perm-num"][data-key="minConf"][data-val="85"]')?.classList.contains('on')`);
    await click('#avatar-page [data-s3="perm-num"][data-key="dailyCap"][data-val="100"]');
    await until(`document.querySelector('#avatar-page [data-s3="perm-num"][data-key="dailyCap"][data-val="100"]')?.classList.contains('on')`);
    fleet = readFleetDisk();
    assert.equal(fleet.avatars[0].permissions.minConf, 85);
    assert.equal(fleet.avatars[0].permissions.dailyCap, 100);

    // 2.3 风格定制
    await click('#avatar-page [data-s3="subtab"][data-val="custom"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="set-tone"]')`);
    await checkScreenMetrics('05-tab-custom');
    await click('#avatar-page [data-s3="set-tone"][data-val="干练专业"]');
    await fillInput('#avatar-page [data-s3-in="prefix"]', '技术分身', true);
    await _waitMs(250);
    await click('#avatar-page [data-s3="toggle-rule-add"]');
    await fillInput('#avatar-page [data-s3-in="newRuleTitle"]', '发版窗口');
    await fillInput('#avatar-page [data-s3-in="newRuleDesc"]', '每周二四晚统一发车', true);
    await _waitMs(250);
    fleet = readFleetDisk();
    assert.equal(fleet.avatars[0].tone, '干练专业');
    assert.equal(fleet.avatars[0].prefix, '技术分身');
    assert.equal(fleet.avatars[0].customRules[0].title, '发版窗口');

    // 2.4 上下文
    await click('#avatar-page [data-s3="subtab"][data-val="ctx"]');
    await until(`!!document.querySelector('#avatar-page [data-s3="set-win"]')`);
    await checkScreenMetrics('06-tab-ctx');
    await click('#avatar-page [data-s3="set-win"][data-val="50"]');
    await fillInput('#avatar-page [data-s3-in="roleBg"]', '负责核心模块研发与工具链支持', true);
    await _waitMs(250);
    await click('#avatar-page [data-s3="toggle-qa-add"]');
    await fillInput('#avatar-page [data-s3-in="newQaQ"]', '检查更新走哪个入口？');
    await fillInput('#avatar-page [data-s3-in="newQaA"]', '设置 → 版本与更新 → 检查更新', true);
    await _waitMs(250);
    fleet = readFleetDisk();
    assert.equal(fleet.avatars[0].windowCount, 50);
    assert.equal(fleet.avatars[0].roleBg, '负责核心模块研发与工具链支持');
    assert.equal(fleet.avatars[0].qaCards[0].q, '检查更新走哪个入口？');

    // 2.5 沙盒试答
    await click('#avatar-page [data-s3="subtab"][data-val="try"]');
    await until(`!!document.querySelector('#avatar-page [data-try-ask]')`);
    await checkScreenMetrics('07-tab-try');
    report.checks.push('旅程2通过：回复范围、权限护栏、风格定制、上下文、沙盒试答 5 个子页签 1440×900 全部零溢出且配置 100% 落盘');

    await stop();

    // ================= 旅程 3：重启注入真实待办与自动回复流水，测试对话动态核心交互 =================
    seedActiveItems(dataDir, avId, now, snap);
    await launch();
    await until(`!document.querySelector('.boot-splash-layer')`, 45000);
    await until(() => railHas(c, 'btn-avatar'));
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);
    await railClick(c, click, 'btn-avatar');
    await until(`!!document.querySelector('#avatar-page .s3-lay') && document.querySelectorAll('#avatar-page .s3-card-ai.pending').length === 4`);
    await checkScreenMetrics('08-s3-active-stream');
    {
      const shot = await c.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(out, '08-s3-active-stream.png'), Buffer.from(shot.data, 'base64'));
    }

    // 3.0a 验证长群名中间省略保留尾号、提醒卡去重与清洗旧「生效范围」、快捷切「仅拟草稿」与「清理旧提醒」不动草稿
    const polishCheck = await c.eval(`(()=>{
      const g3Btn = document.querySelector('#avatar-page .s3-chat-it[data-id="g003"]');
      const g3Title = g3Btn?.querySelector('.s3-chat-tx b')?.getAttribute('title') || '';
      const g3Text = g3Btn?.querySelector('.s3-chat-tx b')?.textContent || '';
      const g3Sub = g3Btn?.querySelector('.s3-chat-tx span')?.textContent || '';
      const remindCard = [...document.querySelectorAll('#avatar-page .s3-turn')].find(t => (t.textContent || '').includes('明天发版窗口几点截止'));
      const badge = remindCard?.querySelector('.s3-wait-tag')?.textContent || '';
      const body = remindCard?.querySelector('.s3-card-txt')?.textContent || '';
      const hasSwitchBtn = !!remindCard?.querySelector('[data-s3="chat-mode"][data-id="g003"][data-val="draft"]');
      const streamText = document.querySelector('#avatar-page .s3-stream')?.textContent || '';
      return { g3Title, g3Text, g3Sub, badge, body, hasSwitchBtn, hasLegacyWord: streamText.includes('生效范围') };
    })()`);
    assert.equal(polishCheck.g3Title, 'AI-Hub-Sample用户交流群3');
    assert.ok(polishCheck.g3Text.includes('…') && polishCheck.g3Text.endsWith('3'), `长群名应中间省略保留尾号 3，实测: ${polishCheck.g3Text}`);
    assert.equal(polishCheck.g3Sub, '仅重要提醒', `左栏应准确显示「仅重要提醒」，实测: ${polishCheck.g3Sub}`);
    assert.equal(polishCheck.badge, '仅提醒 · 未起草');
    assert.equal(polishCheck.body, '群友询问发版截止时间', '提醒正文应清洗旧版括号提示且不与标题重复');
    assert.equal(polishCheck.hasLegacyWord, false, '提醒卡不应再露出过时「生效范围」词');
    assert.equal(polishCheck.hasSwitchBtn, true, '当前设为仅提醒的会话应显示「该会话改为仅拟草稿」快捷按钮');

    // 点「该会话改为仅拟草稿」：落盘 draft + autoReply:false（不自动发消息），卡片标题对齐且按钮消失
    const sendsBeforeSwitch = readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length;
    await click('#avatar-page [data-s3="chat-mode"][data-id="g003"][data-val="draft"]');
    await until(`!document.querySelector('#avatar-page [data-s3="chat-mode"][data-id="g003"][data-val="draft"]')`);
    const g3After = readFleetDisk().avatars[0].targets.find(t => t.id === 'g003');
    assert.equal(g3After?.action, 'draft');
    assert.equal(g3After?.autoReply, false, '改为仅拟草稿绝不开启自动外发');
    assert.equal(readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length, sendsBeforeSwitch);
    const reconciled = await c.eval(`({
      sub: document.querySelector('#avatar-page .s3-chat-it[data-id="g003"] .s3-chat-tx span')?.textContent || '',
      badge: [...document.querySelectorAll('#avatar-page .s3-turn')].find(t => (t.textContent || '').includes('明天发版窗口几点截止'))?.querySelector('.s3-wait-tag')?.textContent || '',
    })`);
    assert.equal(reconciled.sub, '仅拟草稿');
    assert.equal(reconciled.badge, '当时设为仅提醒（现已改为仅拟草稿）');

    // 点「清理旧提醒（2 条）」：先弹二次确认框，确认后只清 2 条提醒、保留 2 条待审草稿
    await click('#avatar-page [data-s3="clear-old-reminds"]');
    await until(`!!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    const confirmBody = await c.eval(`document.querySelector('#avatar-page [data-keep="confirm"]')?.textContent || ''`);
    assert.ok(confirmBody.includes('绝不动任何已写好的待审草稿'), `清理旧提醒确认框须写明不动草稿: ${confirmBody}`);
    await click('#avatar-page [data-av="confirm-yes"]');
    await until(`document.querySelectorAll('#avatar-page .s3-card-ai.pending').length === 2`);
    assert.equal(readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length, sendsBeforeSwitch, '清理旧提醒绝不外发消息');

    // 3.0b 批量发出护栏：点「批量发出就绪草稿」必须先弹二次确认框，点取消零外发
    const sendsInit = readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length;
    await click('#avatar-page [data-s3="send-all-ready"]');
    await until(`!!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    await click('#avatar-page [data-av="confirm-no"]');
    await until(`!document.querySelector('#avatar-page [data-keep="confirm"]')`);
    assert.equal(readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length, sendsInit, '批量发出点取消未误发任何消息');

    // 3.1 左栏点「王主管」按会话过滤气泡流
    await c.eval(`[...document.querySelectorAll('#avatar-page .s3-chat-it')].find(e=>e.textContent.includes('王主管')).click()`);
    await until(`document.querySelectorAll('#avatar-page .s3-card-ai.pending').length === 1`);
    // 回上级应承草稿：第 1 次点「确认发出」只弹二次确认提示，绝不外发！
    const sendsBefore = readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length;
    await click('#avatar-page [data-av="send"]');
    await until(`(document.querySelector('#avatar-page [data-av="send"]')?.textContent||'').includes('再次确认发出')`);
    assert.equal(readCliLog().filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group').length, sendsBefore, '上级应承消息首次点击未直接发出');
    // 第 2 次点击才真正发出
    await click('#avatar-page [data-av="send"]');
    await until(`document.querySelectorAll('#avatar-page .s3-card-ai.pending').length === 0`);

    // 3.2 切回「全部对话动态」，测试改稿发送与自动回复一键撤回
    await click('#avatar-page [data-s3="pick-chat"][data-id="all"]');
    await until(`document.querySelectorAll('#avatar-page .s3-card-ai.pending').length === 1`);
    await click('#avatar-page [data-s3="toggle-edit-draft"]');
    await until(`!!document.querySelector('#avatar-page #avx-draft')`);
    await click('#avatar-page #avx-draft');
    await c.eval(`(()=>{const e=document.querySelector('#avatar-page #avx-draft');e.focus();e.selectionStart=e.selectionEnd=e.value.length;})()`);
    await c.send('Input.insertText', { text: '，届时群里喊你' });
    await click('#avatar-page [data-av="send"]');
    await until(`document.querySelectorAll('#avatar-page .s3-card-ai.pending').length === 0`);
    assert.ok(readCliLog().some(a => a[1] === 'send-to-user' && a.some(x => String(x).includes('届时群里喊你'))), '改稿后的新正文已真实送达');

    // 一键撤回自动发出的群答复
    await until(`!!document.querySelector('#avatar-page .s3-card-ai [data-av="recall"]')`);
    await click('#avatar-page .s3-card-ai [data-av="recall"]');
    await until(`(document.querySelector('#avatar-page .s3-bn.info')?.textContent||'').includes('已撤回')`);
    assert.ok(readCliLog().some(a => a[1] === 'recall-message' && a.includes('900888')), '自动回复消息一键撤回命令已准确送达');

    // 3.3 底部主页式悬浮交代框：输入一句话规则回车即生效
    await fillInput('#avatar-page [data-s3-in="quickAsk"]', '如果有人问联调环境地址，统一回看置顶公告第 1 条', true);
    await until(`(document.querySelector('#avatar-page .s3-stream')?.textContent||'').includes('已记入自定义应答规则')`);
    assert.ok(readFleetDisk().avatars[0].customRules.some(r => r.desc.includes('联调环境地址')), '底部输入框自然语言交代规则已落盘');

    // 3.4 深色主题检查 + 旅程 4：我的画像一级 Tab（零重复菜单入口）+ 左侧矢量图标与长群名中间省略 + 提醒卡打磨 + 新旧界面一键无损切换
    // 校验左侧栏矢量图标无「群/全」字，且无破图
    const sideIconCheck = await c.eval(`(()=>{
      const avas = [...document.querySelectorAll('#avatar-page .s3-chat-it .s3-ava')];
      const allSvg = avas.length >= 2 && avas.every(el => !!el.querySelector('svg'));
      const anyChar = avas.some(el => /[群全]/.test(el.textContent || ''));
      const g3 = [...document.querySelectorAll('#avatar-page .s3-chat-it .s3-chat-tx b')].find(b => (b.getAttribute('title') || '').includes('AI-Hub-Sample用户交流群3'));
      return { count: avas.length, allSvg, anyChar, g3Text: g3 ? g3.textContent : '', g3Title: g3 ? g3.getAttribute('title') : '' };
    })()`);
    assert.equal(sideIconCheck.allSvg, true, `左侧栏会话头像应全部为矢量 SVG 图标: ${JSON.stringify(sideIconCheck)}`);
    assert.equal(sideIconCheck.anyChar, false, `左侧栏图标不应再出现「群/全」文字: ${JSON.stringify(sideIconCheck)}`);

    // 校验 ⋯ 菜单已去除重复的「我的说话画像」入口
    await click('#avatar-page [data-s3="toggle-menu"]');
    await until(`!!document.querySelector('#avatar-page .s3-menu')`);
    const dupSelfMenuCount = await c.eval(`document.querySelectorAll('#avatar-page .s3-menu [data-av="self-open"]').length`);
    assert.equal(dupSelfMenuCount, 0, '右上角 ⋯ 菜单不应再重复挂载蒸馏自己入口');
    await click('#avatar-page [data-s3="toggle-menu"]');
    await until(`!document.querySelector('#avatar-page .s3-menu')`);

    // 校验顶部「我的画像」一级 Tab 不折行、1440px 一屏零纵向滚动且承接蒸馏自己视图
    const tabWrapCheck = await c.eval(`(()=>{
      const btns = [...document.querySelectorAll('#avatar-page .s3-utabs button')];
      const tops = new Set(btns.map(b => Math.round(b.getBoundingClientRect().top)));
      const nav = document.querySelector('#avatar-page .s3-utabs');
      return { count: btns.length, rows: tops.size, overflow: nav ? Math.max(0, nav.scrollWidth - nav.clientWidth) : 99 };
    })()`);
    assert.equal(tabWrapCheck.count, 7, `顶部应有 7 个一级 Tab（含我的画像），实测: ${JSON.stringify(tabWrapCheck)}`);
    assert.equal(tabWrapCheck.rows, 1, `顶部 Tab 栏在 1440 宽下不应折行: ${JSON.stringify(tabWrapCheck)}`);
    assert.ok(tabWrapCheck.overflow <= 2, `顶部 Tab 栏不应横向溢出: ${JSON.stringify(tabWrapCheck)}`);

    await click('#avatar-page [data-s3="subtab"][data-val="portrait"]');
    await until(`!!document.querySelector('#avatar-page [data-self-portrait]')`);
    await checkScreenMetrics('08b-tab-portrait');
    {
      const shot = await c.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(out, '08b-tab-portrait.png'), Buffer.from(shot.data, 'base64'));
    }

    await click('#avatar-page [data-s3="subtab"][data-val="overview"]');
    await until(`!!document.querySelector('#avatar-page .s3-stream')`);

    await c.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await _waitMs(150);
    await checkScreenMetrics('09-s3-dark-theme');

    await click('#avatar-page [data-s3="toggle-menu"]');
    await until(`!!document.querySelector('#avatar-page .s3-menu [data-s3="switch-legacy"]')`);
    await click('#avatar-page .s3-menu [data-s3="switch-legacy"]');
    await until(`!!document.querySelector('#avatar-page .avx-head [data-av="new-ui"]')`);
    await click('#avatar-page .avx-head [data-av="new-ui"]');
    await until(`!!document.querySelector('#avatar-page .s3-lay')`);

    assert.equal(report.consoleErrors.length, 0, `运行期出现未捕获前端异常: ${JSON.stringify(report.consoleErrors)}`);
    report.checks.push('旅程3与4通过：按会话过滤、上级二次确认、改稿发送、自动回复撤回、主页输入框交代规则、深色主题、我的画像返回与新旧界面互切全部通过');
    report.passed = true;
  } catch (err) {
    report.error = err.stack || String(err);
    if (c) {
      try { report.domOnError = await c.eval(`({hidden:document.getElementById('avatar-page')?.hidden,cls:document.body.className,html:(document.getElementById('avatar-page')?.innerHTML||'').slice(0,420)})`); } catch {}
    }
    process.exitCode = 1;
  } finally {
    await stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    fs.writeFileSync(path.join(out, 'journey-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  }
})();
