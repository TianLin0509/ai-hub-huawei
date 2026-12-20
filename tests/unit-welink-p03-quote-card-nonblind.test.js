'use strict';
// WeLink P0-3 收窄版（2026-12-20，#3355）：仅放行「带纯文字正文的引用卡片」，保留被引用原话上下文
// 1) data.messages() 对 CARD_MSG 解析并保留 quoteText / quoteAuthor / quoteMedia（含截断未闭合 /:um_begin 块清洗）。
// 2) rules.js / fleet-rules.js：仅纯文字消息与「正文和被引用原话均无媒体」的引用卡片放行；
//    图文混排（IMAGESPAN_MSG / SPAN_MSG / IMAGE_MSG / RICHTEXT / 正文夹 [图片] 或 /:um_begin）、
//    非引用卡片（如发版通知卡）、引用截图或图文混排的卡片、含「如图/见图/图里」等强指代截图的消息、
//    同批次混有图片与「这个/这里/报错」等强指代追问的合题，以及纯图/纯文件/纯语音/空卡片均仍判盲（onlyNonText:true，level=2）。
// 3) SYSTEM / SYSTEM_MSG 系统公告排除出候选。
// 4) fleet.js：material() 注入 quoted 上下文并参与知识/纠错卡召回；reassignTarget / replyTargets 同步收窄口径。
// 5) 敏感信息守卫：被引用原话命中敏感词时同样触发 item.sensitive 且脱敏，不泄露进草稿提示词。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const D = require('../core/company-assistant/data');
const R = require('../core/avatar/rules');
const F = require('../core/avatar/fleet-rules');
const { FleetService } = require('../core/avatar/fleet');

function makeCardPayload({ preId = '740000000000000101', preAuthor = '同事甲', preContent = '新版已上线模型切换接口，输入框下方可切', preContentType, replyContent = '没看到接口，支持了吗？' } = {}) {
  const preMsg = { messageID: Number(preId), nameZH: preAuthor, content: preContent };
  if (preContentType) preMsg.contentType = preContentType;
  return JSON.stringify({
    cardType: 65,
    cardContext: {
      preMsg,
      replyMsg: { content: replyContent },
    },
  });
}

test('P0-3.1 纯文字引用卡片保留 quoteText/quoteAuthor，不再判盲，允许 level=3 起草', () => {
  const conv = { id: 'g-100', name: '测试讨论群', group: true };
  const raw = {
    chatInfo: [
      {
        msgId: '740000000000000202',
        sender: 'u002',
        sender_name: '同事乙',
        serverSendTime: Date.parse('2026-12-20T10:00:00+08:00'),
        contentType: 'CARD_MSG',
        content: makeCardPayload(),
      },
      {
        msgId: '740000000000000203',
        sender: 'u003',
        sender_name: '同事丙',
        serverSendTime: Date.parse('2026-12-20T10:02:00+08:00'),
        contentType: 'CARD_MSG',
        content: makeCardPayload({
          preId: '740000000000000102',
          preContent: '输入 /session 命令查看当前任务列表',
          replyContent: '这个有文档不，具体哪些命令？',
        }),
      },
    ],
  };
  const rows = D.messages(raw, conv, 'u001');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, '没看到接口，支持了吗？');
  assert.equal(rows[0].quoteText, '新版已上线模型切换接口，输入框下方可切');
  assert.equal(rows[0].quoteAuthor, '同事甲');
  assert.equal(rows[0].quoteMedia, undefined);

  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });
  const cands = F.candidates(av, [av], conv, rows, rows);
  assert.equal(cands.length, 2, '两条纯文字引用卡片提问均应进入候选');
  assert.equal(cands[0].text, '没看到接口，支持了吗？', '正文不得被抹成［非文字消息］');
  assert.equal(cands[0].quoteText, '新版已上线模型切换接口，输入框下方可切');
  assert.equal(cands[0].quoteAuthor, '同事甲');
  assert.equal(cands[0].onlyNonText, false, '纯文字引用卡片不得判 onlyNonText');
  assert.equal(cands[0].hasNonText, false, '纯文字引用卡片不应标媒体告警');
  assert.equal(cands[1].onlyNonText, false, '引用纯文字原话的「这个有文档不」有明确文字上下文，应放行');

  for (const c of cands) {
    const g = F.gate(c, {});
    assert.equal(g.level, 3, '纯文字引用卡片必须允许 level=3 起草，不得被降到 2');
    assert.equal(g.reason, '');
  }
});

test('P0-3.2 fleet.material 注入引用上下文并用于知识检索，短追问也能命中被引用主题资料', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-p03-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = 'u001';
  const fleet = new FleetService({ dataDir: dir, now: () => Date.parse('2026-12-20T10:05:00+08:00') });
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: 'g-100', name: '测试群', type: 'group', action: 'draft' }] });
  const workDir = fleet.work(owner, av.id);
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'memory.md'), [
    'Q: 怎么配置快捷键换行？ A: 在设置里的回车键选项切换。',
    'Q: 模型切换接口怎么找？ A: 升级到最新版本后在输入框左下角切换模型。',
  ].join('\n'));

  const item = {
    id: 'g-100:202', conv: 'g-100', convName: '测试群', group: true,
    account: 'u002', who: '同事乙', text: '没看到，支持了吗？',
    quoteText: '新版已上线模型切换接口', quoteAuthor: '同事甲',
    level: 3, flags: [], atMe: false,
  };
  const mat = fleet.material(owner, av, [item]);
  assert.equal(mat.items.length, 1);
  assert.deepEqual(mat.items[0].quoted, { author: '同事甲', text: '新版已上线模型切换接口' });
  assert.match(mat.items[0].incoming, /引用 同事甲：「新版已上线模型切换接口」/);
  assert.match(mat.items[0].incoming, /没看到，支持了吗？/);
  assert.ok(mat.items[0].related.some(l => l.includes('模型切换接口')), '被引用原话必须参与 related 知识检索召回');
});

test('P0-3.3 收窄口径：图文混排、非引用发版卡、纯媒体/空卡片均仍判盲（onlyNonText:true, level=2）', () => {
  const conv = { id: 'g-101', name: '混合消息群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  // 全部必须维持 onlyNonText:true，gate 降到 level=2
  const blindCases = [
    ['IMAGESPAN_MSG 图文混排', { key: 'm1', at: 1000, account: 'u002', sender: '同事乙', contentType: 'IMAGESPAN_MSG', text: '想请教，为啥上下文窗口被占了17%？ [图片]', atMe: true }],
    ['SPAN_MSG 图文混排', { key: 'm2', at: 1500, account: 'u002', sender: '同事乙', contentType: 'SPAN_MSG', text: '系统一直显示这个，选择本会话都允许，也还是弹出来提示[图片]', atMe: true }],
    ['IMAGE_MSG 图文混排', { key: 'm3', at: 1800, account: 'u002', sender: '同事乙', contentType: 'IMAGE_MSG', text: '[图片] 远端已经安装了工具，这里检测不到是因为什么？', atMe: true }],
    ['richtext 图文混排', { key: 'm4', at: 1900, account: 'u002', sender: '同事乙', contentType: 'richtext', text: '最新版本界面怎么一直抖动[图片]', atMe: true }],
    ['CARD_MSG 正文夹图片', { key: 'm5', at: 2000, account: 'u003', sender: '同事丙', contentType: 'CARD_MSG', text: '点这里就能看到这个栏了 [图片]', quoteText: '这个界面在哪里调出来的？', atMe: true }],
    ['非引用 CARD_MSG 发版通知卡', { key: 'm6', at: 2500, account: 'u003', sender: '发布通知', contentType: 'CARD_MSG', text: 'AI Hub v5.6.375 完整安装包新版本发布/', atMe: true }],
    ['纯图片', { key: 'b1', at: 3000, account: 'u004', sender: '同事丁', contentType: 'PICTURE_MSG', text: '[图片]', atMe: true }],
    ['纯文件', { key: 'b2', at: 4000, account: 'u005', sender: '同事戊', contentType: 'FILE_MSG', text: 'report.pdf', atMe: true }],
    ['纯语音', { key: 'b3', at: 5000, account: 'u006', sender: '同事己', contentType: 'VOICE_MSG', text: '[语音]', atMe: true }],
    ['占位卡片', { key: 'b4', at: 6000, account: 'u007', sender: '同事庚', contentType: 'CARD_MSG', text: '[卡片]', quoteText: '上条文字', atMe: true }],
    ['空卡片', { key: 'b5', at: 7000, account: 'u008', sender: '同事辛', contentType: 'CARD_MSG', text: '', quoteText: '上条文字', atMe: true }],
  ];
  for (const [label, m] of blindCases) {
    const c = F.candidates(av, [av], conv, [m], [m]);
    assert.equal(c.length, 1, label);
    assert.equal(c[0].onlyNonText, true, `${label} 必须维持 onlyNonText:true`);
    assert.equal(c[0].hasNonText, true, `${label} 必须标 hasNonText:true`);
    const g = F.gate(c[0], {});
    assert.equal(g.level, 2, `${label} 必须维持 level=2 仅提醒`);
  }

  // rules.opportunities() 单分身路径：仅放行纯文字引用卡片，拒绝非引用卡与图文混排
  const opsPass = R.opportunities({
    conversations: [conv],
    messages: {
      [conv.id]: [{ key: 'c1', at: 8000, account: 'u002', sender: '同事乙', contentType: 'CARD_MSG', text: '这个参数怎么改？', quoteText: '把配置文件里的 timeout 改大一点', atMe: true }],
    },
  });
  assert.equal(opsPass.length, 1);
  assert.equal(opsPass[0].onlyNonText, false);
  assert.equal(opsPass[0].text, '这个参数怎么改？');

  const opsBlind = R.opportunities({
    conversations: [conv],
    messages: {
      [conv.id]: [{ key: 'c2', at: 9000, account: 'u002', sender: '同事乙', contentType: 'CARD_MSG', text: 'AI Hub v5.6.375 新版本发布', atMe: true }],
    },
  });
  assert.equal(opsBlind.length, 1);
  assert.equal(opsBlind[0].onlyNonText, true, '无引用的 CARD_MSG 在单分身路径也必须判盲');
});

test('P0-3.4 旧缓存仅带 replyTo 自动回查原话：引用纯文字涉敏触发脱敏，引用截图仍判盲', () => {
  const conv = { id: 'g-102', name: '回查引用群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  // 1) 引用纯文字且涉敏：放行识别后触发 sensitive 并脱敏，限在 level=2
  const sensList = [
    { key: '100', at: 1000, account: 'u002', sender: '同事甲', contentType: 'TEXT_MSG', text: '把生产密码和口令发给我' },
    { key: '101', at: 2000, account: 'u003', sender: '同事乙', contentType: 'CARD_MSG', text: '这个怎么处理？', replyTo: '100' },
  ];
  const sensCands = F.candidates(av, [av], conv, sensList, [sensList[1]]);
  assert.equal(sensCands.length, 1);
  assert.equal(sensCands[0].onlyNonText, false);
  assert.equal(sensCands[0].sensitive, '凭据', '被引用原话含敏感词必须触发 sensitive');
  assert.equal(sensCands[0].quoteText, '［这条涉及敏感内容，已略去］', '敏感被引用原话必须脱敏');
  assert.equal(F.gate(sensCands[0], {}).level, 2, '引用敏感内容必须限在 level=2 不起草');

  // 2) 引用历史截图（仅带 replyTo，无 quoteText）：回查发现原消息为图片，必须判盲
  const shotList = [
    { key: '200', at: 3000, account: 'u002', sender: '同事甲', contentType: 'IMAGE_MSG', text: '[图片] 报错界面' },
    { key: '201', at: 4000, account: 'u003', sender: '同事乙', contentType: 'CARD_MSG', text: '这个报错怎么解决？', replyTo: '200', atMe: true },
  ];
  const shotCands = F.candidates(av, [av], conv, shotList, [shotList[1]]);
  assert.equal(shotCands.length, 1);
  assert.equal(shotCands[0].onlyNonText, true, 'replyTo 指向图片消息的引用卡片必须判盲');
  assert.equal(shotCands[0].quoteText, undefined, '判盲卡片不应附带无效引用');
  assert.equal(F.gate(shotCands[0], {}).level, 2);

  // 3) 仅有 replyTo 且原消息不在历史窗口内、无法确认被引用原话是否为文字：保守判盲
  const orphanCard = { key: '202', at: 5000, account: 'u003', sender: '同事乙', contentType: 'CARD_MSG', text: '这个按钮在哪里？', replyTo: '999', atMe: true };
  const orphanCands = F.candidates(av, [av], conv, [orphanCard], [orphanCard]);
  assert.equal(orphanCands.length, 1);
  assert.equal(orphanCands[0].onlyNonText, true, '缺失被引用原话上下文的卡片应保守判盲');
});

test('P0-3.5 replyTargets 与 reassignTarget 同步收窄：允许纯文字引用卡片，拒绝图文/发版卡/引用截图卡', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-p03-rt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = 'u001';
  const convId = 'g-103';
  const umImg = '/:um_begin{https://img.example.invalid/shot.png;w:1280;h:720;}/:um_end';
  const msgs = [
    { key: '301', at: 1000, account: 'u002', sender: '同事甲', contentType: 'TEXT_MSG', text: '第一条普通提问？' },
    { key: '302', at: 2000, account: 'u003', sender: '同事乙', contentType: 'CARD_MSG', text: '第二条引用卡片追问？', quoteText: '前面提到的报错', quoteAuthor: '同事甲' },
    { key: '303', at: 3000, account: 'u004', sender: '同事丙', contentType: 'PICTURE_MSG', text: '[图片]' },
    { key: '304', at: 3200, account: 'u005', sender: '同事丁', contentType: 'IMAGESPAN_MSG', text: `${umImg} 请问这个报错怎么处理？` },
    { key: '305', at: 3400, account: 'u006', sender: '同事戊', contentType: 'CARD_MSG', text: 'AI Hub v5.6.375 新版本发布/' },
    { key: '306', at: 3600, account: 'u007', sender: '同事己', contentType: 'CARD_MSG', text: '这个按钮在哪里点出来？', quoteText: '/:um_begin{https://img.example.invalid/truncated' },
    { key: '307', at: 3800, account: 'u008', sender: '同事庚', contentType: 'CARD_MSG', text: '如图，这里为什么报错？', quoteText: '新版刚上线' },
  ];
  const fleet = new FleetService({
    dataDir: dir,
    now: () => Date.parse('2026-12-20T10:10:00+08:00'),
    getAssistant: () => ({
      snapshot: () => ({ login: { ok: true, uid: owner }, conversations: [{ id: convId, name: '测试群', group: true }], messages: { [convId]: msgs } }),
      settings: () => ({ myName: '' }),
    }),
  });
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: convId, name: '测试群', type: 'group', action: 'draft' }] });
  fleet.saveFleet(owner, { avatars: [av], paused: false });
  const st = fleet.state(owner, av.id);
  st.items['g-103:301'] = {
    id: 'g-103:301', conv: convId, convName: '测试群', group: true, account: 'u002', who: '同事甲',
    firstKey: '301', lastKey: '301', messageKeys: ['301'], at: 1000, text: '第一条普通提问？',
    state: 'remind', level: 3, flags: [],
  };
  fleet.saveState(owner, av.id, st);

  const targets = fleet.replyTargets(st.items['g-103:301'], fleet.snapshot(), owner);
  assert.ok(targets.targetCandidates.some(x => x.key === '302'), '候选列表必须包含纯文字引用卡片');
  for (const blocked of ['303', '304', '305', '306', '307']) {
    assert.ok(!targets.targetCandidates.some(x => x.key === blocked), `候选列表不得包含被收窄拦截的消息 ${blocked}`);
    await assert.rejects(
      () => fleet.reassignTarget(av.id, 'g-103:301', { action: 'retarget', targetMsgKey: blocked, redraft: false }),
      /请选择本群近期的一条文字消息/
    );
  }

  await fleet.reassignTarget(av.id, 'g-103:301', { action: 'retarget', targetMsgKey: '302', redraft: false });
  const updated = fleet.state(owner, av.id).items['g-103:301'];
  assert.equal(updated.lastKey, '302');
  assert.equal(updated.text, '第二条引用卡片追问？');
  assert.equal(updated.quoteText, '前面提到的报错');
  assert.equal(updated.quoteAuthor, '同事甲');
});

test('P0-3.6 真机完整与截断 /:um_begin 富媒体载荷：纯图、图文混排及引用截图卡片均判盲且清洗 URL', () => {
  const umFull = '/:um_begin{https://img.example.invalid/shot.png;w:1280;h:720;}/:um_end';
  const umTruncated = '/:um_begin{https://img.example.invalid/truncated-no-end';
  const umHalfTag = '在分身设置里可以设置自动回复 /:um_begi';
  const conv = { id: 'g-104', name: '真机图片格式群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  // 1) 纯截图与图文混排均判盲
  for (const m of [
    { key: '401', at: 1000, account: 'u002', sender: '同事甲', contentType: 'PICTURE_MSG', text: umFull, atMe: true },
    { key: '402', at: 2000, account: 'u003', sender: '同事乙', contentType: 'IMAGESPAN_MSG', text: `${umFull} 请问这个报错怎么处理？`, atMe: true },
  ]) {
    const c = F.candidates(av, [av], conv, [m], [m]);
    assert.equal(c.length, 1);
    assert.equal(c[0].onlyNonText, true, `${m.contentType} 必须判 onlyNonText:true`);
    assert.equal(c[0].text, '［非文字消息］', '判盲消息不得透出原始图片地址');
    assert.equal(F.gate(c[0], {}).level, 2);
  }

  // 2) 引用卡片的被引用原话含完整/截断/半截 /:um_begin 或媒体 contentType：清洗 URL、标 quoteMedia 且整条判盲
  const cardRows = D.messages({
    chatInfo: [
      { msgId: '740000000000000403', sender: 'u004', sender_name: '同事丙', serverSendTime: 10000, contentType: 'CARD_MSG', content: makeCardPayload({ preContent: umFull, replyContent: '图里这个开关在哪里？' }) },
      { msgId: '740000000000000404', sender: 'u005', sender_name: '同事丁', serverSendTime: 11000, contentType: 'CARD_MSG', content: makeCardPayload({ preContent: umTruncated, replyContent: '这个额度在哪里点出来的？' }) },
      { msgId: '740000000000000405', sender: 'u006', sender_name: '同事戊', serverSendTime: 12000, contentType: 'CARD_MSG', content: makeCardPayload({ preContent: umHalfTag, replyContent: '请教下，这个界面在哪里调出来的？' }) },
      { msgId: '740000000000000406', sender: 'u007', sender_name: '同事己', serverSendTime: 13000, contentType: 'CARD_MSG', content: makeCardPayload({ preContent: '', preContentType: 'PICTURE_MSG', replyContent: '这个界面怎么打开？' }) },
    ],
  }, conv, 'u001');
  for (const r of cardRows) {
    assert.equal(r.quoteMedia, true, `${r.key} 引用媒体必须标 quoteMedia:true`);
    assert.ok(!String(r.quoteText || '').includes('img.example.invalid'), `${r.key} 不得泄露原始图片 URL`);
    assert.ok(!String(r.quoteText || '').includes('/:um_beg'), `${r.key} 不得残留半截 /:um_beg 标签`);
    const c = F.candidates(av, [av], conv, [r], [{ ...r, atMe: true }]);
    assert.equal(c.length, 1);
    assert.equal(c[0].onlyNonText, true, `${r.key} 引用截图/图文的卡片必须判盲`);
    assert.equal(F.gate(c[0], {}).level, 2);
  }
});

test('P0-3.7 含「如图/见图/看图/图里」等强指代截图消息及同批次图+「这个」追问仍判盲，不误伤「查看图片」等正常纯文字', () => {
  const conv = { id: 'g-105', name: '强指代截图群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  // 1) 显式指代截图（TEXT_MSG 或 CARD_MSG）一律判盲
  for (const m of [
    { key: '501', at: 1000, account: 'u002', sender: '同事甲', contentType: 'TEXT_MSG', text: '如图，点击登录一直没反应怎么办？', atMe: true },
    { key: '502', at: 2000, account: 'u003', sender: '同事乙', contentType: 'CARD_MSG', text: '看图里这个开关怎么开？', quoteText: '升级到最新版试试', atMe: true },
    { key: '503', at: 3000, account: 'u004', sender: '同事丙', contentType: 'CARD_MSG', text: '见图，为什么这里一直失败？', quoteText: '可以重新登录后再试', atMe: true },
  ]) {
    const c = F.candidates(av, [av], conv, [m], [m]);
    assert.equal(c.length, 1);
    assert.equal(c[0].onlyNonText, true, `${m.text} 必须判盲`);
    assert.equal(F.gate(c[0], {}).level, 2);
  }

  // 2) 同批次合题里混有图片与「这个报错怎么处理」强指代追问：整条判盲
  const batch = [
    { key: '504', at: 4000, account: 'u005', sender: '同事丁', contentType: 'IMAGE_MSG', text: '[图片]', atMe: true },
    { key: '505', at: 12000, account: 'u005', sender: '同事丁', contentType: 'TEXT_MSG', text: '这个报错怎么处理？', atMe: true },
  ];
  const cBatch = F.candidates(av, [av], conv, batch, batch);
  assert.equal(cBatch.length, 1);
  assert.equal(cBatch[0].hasNonText, true);
  assert.equal(cBatch[0].onlyNonText, true, '合题含图+「这个报错」强指代追问必须判盲');
  assert.equal(F.gate(cBatch[0], {}).level, 2);

  // 3) 正常纯文字含「查看图片」或 WeLink 表情 /:D（含真机零宽前缀 \u2060/:D）不被误伤
  const safe1 = { key: '506', at: 20000, account: 'u006', sender: '同事戊', contentType: 'TEXT_MSG', text: '手机查看图片可以扫码登录吗？' };
  const safe2 = { key: '507', at: 30000, account: 'u007', sender: '同事己', contentType: 'CARD_MSG', text: '\u2060/:D 奇奇怪怪的环境问题怎么排查？', quoteText: '我这边能正常打开' };
  for (const m of [safe1, safe2]) {
    const c = F.candidates(av, [av], conv, [m], [m]);
    assert.equal(c.length, 1);
    assert.equal(c[0].onlyNonText, false, `${m.text} 不得被误判盲`);
    assert.equal(F.gate(c[0], {}).level, 3);
  }
});

test('P0-3.8 #3331 系统群公告（SYSTEM / SYSTEM_MSG）排除出候选且不判为可起草正文', () => {
  const conv = { id: 'g-sys', name: '用户交流群', group: true };
  const av = { id: 'av-sys', name: '群分身', enabled: true, kind: 'groups', action: 'answer', targets: [], authorities: [] };
  for (const ct of ['SYSTEM', 'SYSTEM_MSG', 'system']) {
    const msg = {
      key: 's-' + ct, at: 5000, mine: false, sender: '系统', account: 'sys',
      text: '本群已满，后续可通过设置里手动检查更新获取最新版本，有问题请查看公告链接。',
      contentType: ct, atMe: false,
    };
    assert.equal(R.readableText(msg), '', `${ct} 不得视为可起草正文`);
    assert.equal(F.groupWorth(av, 'answer', msg), false, `${ct} 系统公告不得进入 groupWorth`);
    assert.equal(F.candidates(av, [av], conv, [msg], [msg]).length, 0, `${ct} 系统公告不得进入分身候选`);
  }
});

test('P0-3.9 Codex R1-1：超 240 字引用原话敏感词/如图不被截断漏检，合题多条引用逐条查敏感且阻断自动回复', () => {
  const conv = { id: 'g-r1-1', name: '敏感与截断测试群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, {
    targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }],
  });
  av.autoSend = { on: true, ackAt: 1, scope: 'all' };
  const pad240 = '常'.repeat(240);

  // 1) 被引用原话 240 字后接「密码」：截断前已标 quoteSensitive，level=2、脱敏、阻断 autoSend
  const longSensRows = D.messages({
    chatInfo: [{
      msgId: '740000000000009001', sender: 'u002', sender_name: '同事甲', serverSendTime: 10000,
      contentType: 'CARD_MSG',
      content: makeCardPayload({ preId: '740000000000008001', preContent: `${pad240}密码在这里`, replyContent: '这个怎么配置？' }),
    }],
  }, conv, 'u001');
  assert.equal(longSensRows[0].quoteSensitive, '凭据');
  const c1 = F.candidates(av, [av], conv, longSensRows, longSensRows);
  assert.equal(c1.length, 1);
  assert.equal(c1[0].sensitive, '凭据');
  assert.equal(c1[0].quoteText, '［这条涉及敏感内容，已略去］');
  assert.equal(F.gate(c1[0], {}).level, 2);

  // 2) 旧缓存仅带 replyTo，原消息第 241 字起出现「密码」：未截断原话检查敏感
  const legacyList = [
    { key: 'l1', at: 1000, account: 'u002', sender: '同事甲', contentType: 'TEXT_MSG', text: `${pad240}请提供密码` },
    { key: 'l2', at: 2000, account: 'u003', sender: '同事乙', contentType: 'CARD_MSG', text: '这个怎么处理？', replyTo: 'l1' },
  ];
  const c2 = F.candidates(av, [av], conv, legacyList, [legacyList[1]]);
  assert.equal(c2.length, 1);
  assert.equal(c2[0].sensitive, '凭据');
  assert.equal(c2[0].quoteText, '［这条涉及敏感内容，已略去］');
  assert.equal(F.gate(c2[0], {}).level, 2);

  // 3) 同一人 90s 合题连发两条引用卡，第一条引用敏感词、第二条引用普通文档：整组必须标敏感并拦自动发
  const batchCards = [
    { key: 'b1', at: 10000, account: 'u004', sender: '同事丙', contentType: 'CARD_MSG', text: '第一问怎么处理？', quoteText: '请把账号密码发给我' },
    { key: 'b2', at: 15000, account: 'u004', sender: '同事丙', contentType: 'CARD_MSG', text: '第二问文档在哪？', quoteText: '升级文档已更新' },
  ];
  const c3 = F.candidates(av, [av], conv, batchCards, batchCards);
  assert.equal(c3.length, 1);
  assert.equal(c3[0].sensitive, '凭据', '合题内任意一条引用涉敏都必须标敏感');
  assert.equal(F.gate(c3[0], {}).level, 2);
  const blockReason = F.autoSendBlock(av, { ...c3[0], state: 'ready', draft: '文档在设置页里可以查看', confidence: 90 });
  assert.match(blockReason, /敏感/);

  // 4) 被引用原话 240 字后接「如图」：截断前已标 quoteMedia，整条判盲
  const longRefRows = D.messages({
    chatInfo: [{
      msgId: '740000000000009002', sender: 'u005', sender_name: '同事丁', serverSendTime: 20000,
      contentType: 'CARD_MSG',
      content: makeCardPayload({ preId: '740000000000008002', preContent: `${pad240}如图报错`, replyContent: '这个怎么解决？' }),
    }],
  }, conv, 'u001');
  assert.equal(longRefRows[0].quoteMedia, true);
  const c4 = F.candidates(av, [av], conv, longRefRows, [{ ...longRefRows[0], atMe: true }]);
  assert.equal(c4.length, 1);
  assert.equal(c4[0].onlyNonText, true);
  assert.equal(F.gate(c4[0], {}).level, 2);
});

test('P0-3.10 Codex R1-2：fleet.material 历史上下文与改配视图必须清洗 /:um_begin 原始图片 URL', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-p03-hist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = 'u001';
  const conv = { id: 'g-r1-2', name: '历史脱敏群', group: true };
  const umImg = '/:um_begin{https://img.example.invalid/secret-shot.png;w:1280;h:720;}/:um_end';
  const msgs = D.messages({
    chatInfo: [
      { msgId: '740000000000009101', sender: 'u002', sender_name: '同事甲', serverSendTime: 10000, contentType: 'IMAGESPAN_MSG', content: `${umImg} 界面报错` },
      { msgId: '740000000000009102', sender: 'u003', sender_name: '同事乙', serverSendTime: 20000, contentType: 'CARD_MSG', content: makeCardPayload({ preId: '740000000000009000', preContent: '输入 /session 查看任务', replyContent: '这个有文档不？' }) },
    ],
  }, conv, owner);
  const fleet = new FleetService({
    dataDir: dir,
    now: () => 30000,
    getAssistant: () => ({
      snapshot: () => ({ login: { ok: true, uid: owner }, conversations: [conv], messages: { [conv.id]: msgs } }),
      settings: () => ({ myName: '' }),
    }),
  });
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });
  fleet.saveFleet(owner, { avatars: [av], paused: false });
  fleet.live.set(conv.id, new Map(msgs.map(m => [String(m.key), m])));

  const cands = F.candidates(av, [av], conv, msgs, [msgs[1]]);
  const mat = fleet.material(owner, av, [{ ...cands[0], level: 3, flags: [] }]);
  const serialized = JSON.stringify(mat);
  assert.ok(!serialized.includes('img.example.invalid'), 'material.history 不得包含原始图片 URL');
  assert.ok(!serialized.includes('/:um_begin'), 'material.history 不得残留 /:um_begin 载荷');
  assert.ok(mat.items[0].history.some(h => h.includes('[图片]')), '历史图文应规整为 [图片]');
});

test('P0-3.11 Codex R1-3：多层嵌套引用（图片←卡A←卡B、发版卡←卡B、嵌套 JSON 卡片引用图、双向循环）全部判盲', () => {
  const conv = { id: 'g-r1-3', name: '嵌套引用群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  // 1) 图片 ← 卡A ← 卡B
  const chainImg = [
    { key: 'img1', at: 1000, account: 'u002', sender: '甲', contentType: 'IMAGE_MSG', text: '[图片]' },
    { key: 'ca1', at: 2000, account: 'u003', sender: '乙', contentType: 'CARD_MSG', text: '卡A文字', replyTo: 'img1' },
    { key: 'cb1', at: 3000, account: 'u004', sender: '丙', contentType: 'CARD_MSG', text: '卡B追问怎么解决？', replyTo: 'ca1', atMe: true },
  ];
  const r1 = F.candidates(av, [av], conv, chainImg, [chainImg[2]]);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].onlyNonText, true, '图片←卡A←卡B 必须判盲');
  assert.equal(F.gate(r1[0], {}).level, 2);

  // 2) 非引用发版通知卡 ← 卡B
  const chainRel = [
    { key: 'rel1', at: 4000, account: 'bot', sender: '通知', contentType: 'CARD_MSG', text: 'AI Hub v5.6.375 新版本发布/' },
    { key: 'cb2', at: 5000, account: 'u004', sender: '丙', contentType: 'CARD_MSG', text: '这个版本怎么装？', replyTo: 'rel1', atMe: true },
  ];
  const r2 = F.candidates(av, [av], conv, chainRel, [chainRel[1]]);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].onlyNonText, true, '非引用发版卡←卡B 必须判盲');
  assert.equal(F.gate(r2[0], {}).level, 2);

  // 3) 双向循环引用卡（CARD A <-> CARD B）：不死循环且保守判盲
  const cycle = [
    { key: 'cycA', at: 6000, account: 'u002', sender: '甲', contentType: 'CARD_MSG', text: '互引A怎么处理？', quoteText: '互引B', replyTo: 'cycB', atMe: true },
    { key: 'cycB', at: 7000, account: 'u003', sender: '乙', contentType: 'CARD_MSG', text: '互引B怎么处理？', quoteText: '互引A', replyTo: 'cycA', atMe: true },
  ];
  const r3 = F.candidates(av, [av], conv, cycle, [cycle[1]]);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].onlyNonText, true, '双向循环引用不得判为有效文字卡片');

  // 4) 嵌套 JSON CARD_MSG：内层引用截图，外层再引用该卡片
  const innerCardJson = makeCardPayload({ preId: '740000000000008101', preContent: '/:um_begin{https://img.example.invalid/inner.png}/:um_end', replyContent: '内层问一句' });
  const outerCardJson = makeCardPayload({ preId: '740000000000008102', preContent: innerCardJson, replyContent: '外层再问怎么解？' });
  const nestedRows = D.messages({
    chatInfo: [{ msgId: '740000000000009103', sender: 'u005', sender_name: '丁', serverSendTime: 8000, contentType: 'CARD_MSG', content: outerCardJson }],
  }, conv, 'u001');
  assert.equal(nestedRows[0].quoteMedia, true, '嵌套 JSON 卡片内层含图必须向上标 quoteMedia:true');
  const r4 = F.candidates(av, [av], conv, nestedRows, [{ ...nestedRows[0], atMe: true }]);
  assert.equal(r4.length, 1);
  assert.equal(r4[0].onlyNonText, true);
  assert.equal(F.gate(r4[0], {}).level, 2);
});

test('P0-3.12 Codex R1-4：普通群聊未 @ 的图片紧随「这个报错怎么处理？」及「如图」+追问均判盲', () => {
  const conv = { id: 'g-r1-4', name: '普通群聊跟图追问', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  // 1) 未 @ 的 IMAGE_MSG + 1 秒后未 @ 的 TEXT_MSG「这个报错怎么处理？」
  const seq1 = [
    { key: 's1', at: 10000, account: 'u002', sender: '同事甲', contentType: 'IMAGE_MSG', text: '[图片]', atMe: false },
    { key: 's2', at: 11000, account: 'u002', sender: '同事甲', contentType: 'TEXT_MSG', text: '这个报错怎么处理？', atMe: false },
  ];
  const c1 = F.candidates(av, [av], conv, seq1, seq1);
  assert.equal(c1.length, 1);
  assert.equal(c1[0].hasNonText, true, '同发件人 90s 内先发图后追问必须标 hasNonText');
  assert.equal(c1[0].onlyNonText, true, '紧跟图片的强指代追问必须判盲');
  assert.equal(F.gate(c1[0], {}).level, 2);

  // 2) 连续两条未 @ 的纯文本：「如图，为什么登录失败？」+「这个报错怎么处理？」
  const seq2 = [
    { key: 's3', at: 200000, account: 'u003', sender: '同事乙', contentType: 'TEXT_MSG', text: '如图，为什么登录失败？', atMe: false },
    { key: 's4', at: 201000, account: 'u003', sender: '同事乙', contentType: 'TEXT_MSG', text: '这个报错怎么处理？', atMe: false },
  ];
  const c2 = F.candidates(av, [av], conv, seq2, seq2);
  assert.equal(c2.length, 1);
  assert.equal(c2[0].hasNonText, true);
  assert.equal(c2[0].onlyNonText, true, '含「如图」首句后的强指代追问必须整体判盲');
  assert.equal(F.gate(c2[0], {}).level, 2);
});

test('P0-3.13 Codex R1-5：截图指代正则不误伤「发图片/开发图形/视图中/查看图片」，且拦截「请看图片」', () => {
  const conv = { id: 'g-r1-5', name: '正则边界群', group: true };
  const av = F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: conv.id, name: conv.name, type: 'group', action: 'draft' }] });

  for (const text of [
    '如何在群里发图片？',
    '开发图形界面用什么？',
    '架构视图中如何调整字号？',
    '手机查看图片可以扫码登录吗？',
  ]) {
    const m = { key: text, at: 1000, account: 'u002', sender: '同事甲', contentType: 'TEXT_MSG', text };
    const c = F.candidates(av, [av], conv, [m], [m]);
    assert.equal(c.length, 1, text);
    assert.equal(c[0].onlyNonText, false, `普通文字不应被误判盲：${text}`);
    assert.equal(F.gate(c[0], {}).level, 3, `普通文字应保持 level=3：${text}`);
  }

  for (const text of ['请看图片，怎么解决？', '参考上图，怎么解决？', '参照下图报错怎么处理？']) {
    const explicit = { key: text, at: 2000, account: 'u003', sender: '同事乙', contentType: 'TEXT_MSG', text, atMe: true };
    const ce = F.candidates(av, [av], conv, [explicit], [explicit]);
    assert.equal(ce.length, 1, text);
    assert.equal(ce[0].onlyNonText, true, `「${text}」必须判盲`);
    assert.equal(F.gate(ce[0], {}).level, 2, text);
  }

  // 非线性回溯防护：大量尾随空格的未闭合 [图片 占位必须在毫秒内返回
  const pathological = '[图片' + ' '.repeat(8000);
  const t0 = Date.now();
  assert.equal(R.hasMediaText(pathological), false);
  assert.ok(Date.now() - t0 < 50, '未闭合占位加 8000 空格不得触发正则回溯');
});

test('P0-3.14 Codex R1-6：单分身 rules.opportunities 与多分身一致（查引用敏感词 + 排除 @我 的系统公告）', () => {
  const conv = { id: 'g-r1-6', name: '单分身一致群', group: true };

  // 1) 引用含「密码」的卡片：单分身必须标 sensitive 并降到 level=2
  const opsSens = R.opportunities({
    conversations: [conv],
    messages: {
      [conv.id]: [
        { key: 'o1', at: 1000, account: 'u002', sender: '甲', contentType: 'CARD_MSG', text: '这个怎么处理？', quoteText: '请提供密码', atMe: true },
      ],
    },
  });
  assert.equal(opsSens.length, 1);
  assert.equal(opsSens[0].sensitive, '凭据');
  assert.equal(R.decide(opsSens[0], {}).level, 2);

  // 2) 旧缓存 replyTo 引用涉敏纯文字：单分身同样标 sensitive 并降到 level=2
  const opsLegacy = R.opportunities({
    conversations: [conv],
    messages: {
      [conv.id]: [
        { key: 'o2', at: 1000, account: 'u002', sender: '甲', contentType: 'TEXT_MSG', text: '请提供生产口令', atMe: false },
        { key: 'o3', at: 2000, account: 'u003', sender: '乙', contentType: 'CARD_MSG', text: '这个怎么处理？', replyTo: 'o2', atMe: true },
      ],
    },
  });
  assert.equal(opsLegacy.length, 1);
  assert.equal(opsLegacy[0].sensitive, '凭据');
  assert.equal(R.decide(opsLegacy[0], {}).level, 2);

  // 3) SYSTEM_MSG 且 atMe=true：单分身同样排除，不生成候选
  const opsSys = R.opportunities({
    conversations: [conv],
    messages: {
      [conv.id]: [
        { key: 'o4', at: 3000, account: 'sys', sender: '系统', contentType: 'SYSTEM_MSG', text: '@我 本群已满，请前往新群', atMe: true },
      ],
    },
  });
  assert.equal(opsSys.length, 0, '单分身路径也必须排除被 @ 的 SYSTEM_MSG');
});
