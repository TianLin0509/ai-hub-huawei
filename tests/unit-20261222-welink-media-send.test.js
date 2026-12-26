'use strict';
// 2026-12-22 WeLink 外发图片与文件（重档）单元测试：
// 覆盖 welink.js 白名单、welink-send-media.js 双来源与防篡改、分身带附件禁自动回复与部分失败续发、
// 助理待审发送卡（群风险勾选/切号拦截/审计/撤回）及手机助理仅本人专用群回传。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const welink = require('../core/company-assistant/welink');
const sendMedia = require('../core/company-assistant/welink-send-media');
const { WelinkDraftStore, AUDIT_FILE } = require('../core/company-assistant/welink-drafts');
const { PhoneChannel } = require('../core/company-assistant/phone');
const { TOOLSETS } = require('../core/company-assistant/mcp');
const TL = require('../core/company-assistant/toolloop-job');
const F = require('../core/avatar/fleet-rules');
const { FleetService } = require('../core/avatar/fleet');

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00', 'binary');
const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00, 0x00, 0x00]);

function mkTempDir(prefix = 'hub-welink-media-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('welink.js checkArgs: 严格校验 sendMedia 白名单、互斥标志与只读 --help 探针', () => {
  const dir = mkTempDir();
  try {
    const img = path.join(dir, 'ok.png');
    const doc = path.join(dir, 'doc.pdf');

    // 1) 合法私聊图片与群聊文件放行
    assert.deepEqual(
      welink.checkArgs(['im', 'send-to-user', '--receiver', 'u001', '--image', img], { sendUser: 'u001', sendMedia: { kind: 'image', path: img } }),
      ['im', 'send-to-user', '--receiver', 'u001', '--image', img]
    );
    assert.deepEqual(
      welink.checkArgs(['im', 'send-to-group', '--group-id', 'g100', '--file', doc], { sendGroup: 'g100', sendMedia: { kind: 'file', path: doc } }),
      ['im', 'send-to-group', '--group-id', 'g100', '--file', doc]
    );

    // 2) 未传 sendMedia、目标不匹配、路径不匹配、类型不匹配、相对路径、换行符、混用 --text / --atAll 一律拒绝
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--receiver', 'u001', '--image', img], { sendUser: 'u001' }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--receiver', 'u002', '--image', img], { sendUser: 'u001', sendMedia: { kind: 'image', path: img } }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--receiver', 'u001', '--image', doc], { sendUser: 'u001', sendMedia: { kind: 'image', path: img } }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--receiver', 'u001', '--file', img], { sendUser: 'u001', sendMedia: { kind: 'image', path: img } }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--receiver', 'u001', '--image', 'relative.png'], { sendUser: 'u001', sendMedia: { kind: 'image', path: 'relative.png' } }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--receiver', 'u001', '--image', img + '\n--text'], { sendUser: 'u001', sendMedia: { kind: 'image', path: img + '\n--text' } }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-group', '--group-id', 'g100', '--image', img, '--text', 'hi'], { sendGroup: 'g100', sendMedia: { kind: 'image', path: img } }), /拒绝执行/);
    assert.throws(() => welink.checkArgs(['im', 'send-to-group', '--group-id', 'g100', '--image', img, '--atAll'], { sendGroup: 'g100', sendMedia: { kind: 'image', path: img } }), /拒绝执行/);

    // 3) 能力探测仅放行严格 3 元组
    assert.deepEqual(welink.checkArgs(['im', 'send-to-user', '--help']), ['im', 'send-to-user', '--help']);
    assert.deepEqual(welink.checkArgs(['im', 'send-to-group', '--help']), ['im', 'send-to-group', '--help']);
    assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--help', '--receiver', 'u001']), /拒绝执行/);

    // 4) 动态超时 60s–180s
    assert.ok(welink.mediaSendTimeoutMs(1024) >= 60000 && welink.mediaSendTimeoutMs(1024) < 61000);
    assert.equal(welink.mediaSendTimeoutMs(10 * 1024 * 1024), 72000);
    assert.equal(welink.mediaSendTimeoutMs(0), 60000);
    assert.equal(welink.mediaSendTimeoutMs(200 * 1024 * 1024), 180000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('welink-send-media.js: 魔数识别、敏感文件拦截、双来源校验与防篡改复核', () => {
  const dir = mkTempDir();
  const outside = mkTempDir('hub-welink-out-');
  try {
    const png = path.join(dir, 'chart.png');
    const jpg = path.join(dir, 'photo.jpg');
    const gif = path.join(dir, 'anim.gif');
    const bmp = path.join(dir, 'raw.bmp');
    const fakePng = path.join(dir, 'spoof.png');
    const webp = path.join(dir, 'pic.webp');
    const empty = path.join(dir, 'empty.txt');
    const oldFile = path.join(dir, 'old.txt');
    const outFile = path.join(outside, 'outside.txt');
    const credFile = path.join(dir, '.credentials.json');
    const pemFile = path.join(dir, 'private.pem');
    const sshDir = path.join(dir, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const sshFile = path.join(sshDir, 'config.txt');

    fs.writeFileSync(png, PNG_BYTES);
    fs.writeFileSync(jpg, JPG_BYTES);
    fs.writeFileSync(gif, GIF_BYTES);
    fs.writeFileSync(bmp, BMP_BYTES);
    fs.writeFileSync(fakePng, 'not actually a png');
    fs.writeFileSync(webp, 'RIFFxxxxWEBP');
    fs.writeFileSync(empty, '');
    fs.writeFileSync(oldFile, 'old content');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(oldFile, past, past);
    fs.writeFileSync(outFile, 'outside content');
    fs.writeFileSync(credFile, '{"token":"secret"}');
    fs.writeFileSync(pemFile, ['-----BEGIN', 'PRIVATE KEY-----'].join(' '));
    fs.writeFileSync(sshFile, 'Host example');

    // 1) 四种合法图片格式
    for (const p of [png, jpg, gif, bmp]) {
      const a = sendMedia.inspectAttachment(p, { origin: 'user-picked' });
      assert.equal(a.kind, 'image');
      assert.ok(a.previewDataUrl.startsWith('data:image/'));
      assert.equal(a.canSwitchToImage, true);
    }

    // 2) 扩展名与魔数不符（伪装图片）：所有模式一律直接拒绝（auto / image / autoDowngradeLargeImage）
    assert.throws(() => sendMedia.inspectAttachment(fakePng, { origin: 'user-picked', kind: 'auto' }), /扩展名与文件内容不符/);
    assert.throws(() => sendMedia.inspectAttachment(fakePng, { origin: 'user-picked', kind: 'image' }), /扩展名与文件内容不符/);
    assert.throws(() => sendMedia.inspectAttachment(fakePng, { origin: 'user-picked', kind: 'image', autoDowngradeLargeImage: true }), /扩展名与文件内容不符/);

    // 2b) 手机模式 autoDowngradeLargeImage=true：显式 image 超 20 MB 阈值同样自动降级为 file
    const downgradedExplicit = sendMedia.inspectAttachment(png, { origin: 'user-picked', kind: 'image', imageSoftMaxBytes: 8, autoDowngradeLargeImage: true });
    assert.equal(downgradedExplicit.kind, 'file');
    assert.match(downgradedExplicit.warning, /自动切换为按文件发送/);

    // 2c) .envrc / .env-prod 全部命中敏感黑名单
    const envrc = path.join(dir, '.envrc');
    const envProd = path.join(dir, '.env-prod');
    fs.writeFileSync(envrc, 'export SECRET=1');
    fs.writeFileSync(envProd, 'KEY=1');
    assert.throws(() => sendMedia.inspectAttachment(envrc, { origin: 'user-picked' }), /禁止通过 WeLink 发送敏感凭据/);
    assert.throws(() => sendMedia.inspectAttachment(envProd, { origin: 'user-picked' }), /禁止通过 WeLink 发送敏感凭据/);

    // 3) webp：auto 按文件发，强制 image 拒绝
    const webpAuto = sendMedia.inspectAttachment(webp, { origin: 'user-picked', kind: 'auto' });
    assert.equal(webpAuto.kind, 'file');
    assert.match(webpAuto.warning, /WEBP/);
    assert.throws(() => sendMedia.inspectAttachment(webp, { origin: 'user-picked', kind: 'image' }), /仅支持 jpg/);

    // 4) 空文件拒绝
    assert.throws(() => sendMedia.inspectAttachment(empty, { origin: 'user-picked' }), /0 字节/);

    // 5) 超过软阈值（用 8 字节模拟 20 MB）：标 overImageSoftLimit 并提示改按文件发
    const bigImg = sendMedia.inspectAttachment(png, { origin: 'user-picked', kind: 'image', imageSoftMaxBytes: 8 });
    assert.equal(bigImg.kind, 'image');
    assert.equal(bigImg.overImageSoftLimit, true);
    assert.match(bigImg.warning, /建议改按文件发送/);

    // 6) 敏感文件与敏感目录一律拒绝
    for (const bad of [credFile, pemFile, sshFile]) {
      assert.throws(() => sendMedia.inspectAttachment(bad, { origin: 'user-picked' }), /禁止通过 WeLink 发送敏感凭据/);
    }

    // 7) session-generated 严格来源：只放行本次会话新生成且在允许目录内的文件
    const now = Date.now();
    const freshTxt = path.join(dir, 'report.md');
    fs.writeFileSync(freshTxt, '# 本次生成的报告');
    const okGen = sendMedia.inspectAttachment(freshTxt, { origin: 'session-generated', allowedDirs: [dir], sessionStartedAt: now - 1000 });
    assert.equal(okGen.origin, 'session-generated');
    assert.equal(okGen.originLabel, '本次会话生成');
    assert.throws(() => sendMedia.inspectAttachment(oldFile, { origin: 'session-generated', allowedDirs: [dir], sessionStartedAt: now }), /不是本次会话新生成/);
    assert.throws(() => sendMedia.inspectAttachment(outFile, { origin: 'session-generated', allowedDirs: [dir], sessionStartedAt: now - 1000 }), /只能附带本次会话工作目录内生成/);

    // 8) 发送前二次防篡改核验：文件被修改或删除必须中止
    assert.ok(sendMedia.verifyBeforeSend(okGen));
    fs.writeFileSync(freshTxt, '# 预览后被篡改的内容!');
    assert.throws(() => sendMedia.verifyBeforeSend(okGen), /预览后大小已变化|内容已被修改/);
    fs.unlinkSync(freshTxt);
    assert.throws(() => sendMedia.verifyBeforeSend(okGen), /已被删除或移动/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('sendWelinkPackage: 串行发文字+图片+文件、旧版 CLI 拦截、部分失败仅重试未发附件', async () => {
  sendMedia._clearCapabilityCache();
  const dir = mkTempDir();
  try {
    const img = path.join(dir, 'a.png');
    const doc = path.join(dir, 'b.txt');
    fs.writeFileSync(img, PNG_BYTES);
    fs.writeFileSync(doc, 'hello report');
    const a1 = sendMedia.inspectAttachment(img, { origin: 'user-picked' });
    const a2 = sendMedia.inspectAttachment(doc, { origin: 'user-picked' });

    // 1) 旧版 CLI 缺 --image/--file 直接拦下，零外发
    const oldCalls = [];
    await assert.rejects(() => sendMedia.sendWelinkPackage({
      cli: path.join(dir, 'old-cli.exe'),
      welinkRun: async args => { oldCalls.push(args); return { code: 0, stdout: 'Usage: send-to-user --receiver --text', stderr: '' }; },
      target: { group: false, id: 'u001' },
      text: '请查收',
      attachments: [a1],
    }), /不支持发图片或文件/);
    assert.equal(oldCalls.length, 1);

    // 2) 第 2 个附件失败 → 返回 partial=true，且续发时绝不重发文字和第 1 个附件
    sendMedia._clearCapabilityCache();
    const calls = [];
    let failDocOnce = true;
    const fakeRun = async (args, opts) => {
      welink.checkArgs(args, opts); // 真跑白名单校验
      calls.push({ args: [...args], hasMedia: Boolean(opts.sendMedia) });
      if (args[2] === '--help') return { code: 0, stdout: 'Flags: --receiver --text --image --file', stderr: '' };
      if (args.includes('--file') && failDocOnce) {
        failDocOnce = false;
        return { code: 1, stdout: '', stderr: 'upload timeout' };
      }
      return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'msg-' + calls.length }), stderr: '' };
    };

    const r1 = await sendMedia.sendWelinkPackage({
      cli: path.join(dir, 'new-cli.exe'),
      welinkRun: fakeRun,
      target: { group: false, id: 'u001' },
      text: '附件如下',
      attachments: [a1, a2],
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.partial, true);
    assert.equal(r1.textSent, true);
    assert.equal(r1.attachments[0].sent, true);
    assert.equal(r1.attachments[1].sent, false);

    // 续发：仅补发第 2 个附件（--file），文字与 --image 不重复调用
    const beforeResume = calls.length;
    const r2 = await sendMedia.sendWelinkPackage({
      cli: path.join(dir, 'new-cli.exe'),
      welinkRun: fakeRun,
      target: { group: false, id: 'u001' },
      text: '附件如下',
      textSent: r1.textSent,
      textMessageId: r1.textMessageId,
      attachments: r1.attachments,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.attachments.every(a => a.sent), true);
    assert.equal(r2.messageIds.length, 3);
    const resumeCalls = calls.slice(beforeResume);
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].args[4], '--file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('分身线：带附件草稿硬禁自动回复与批量发送；支持手动发图/文件、部分失败续发与多条撤回', async () => {
  sendMedia._clearCapabilityCache();
  const dir = mkTempDir();
  const dataDir = path.join(dir, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const img = path.join(dir, 'snap.png');
    const doc = path.join(dir, 'spec.txt');
    fs.writeFileSync(img, PNG_BYTES);
    fs.writeFileSync(doc, 'spec body');

    // 1) fleet-rules autoSendBlock 硬拦截带附件草稿
    const avRule = { id: 'av1', enabled: true, autoSend: { on: true, ackAt: 1000, scope: 'dm', since: 1000 } };
    const cleanItem = { state: 'ready', draft: '昨天会议纪要在文档第 3 页', group: false, conv: 'u1', confidence: 95, at: 2000 };
    assert.equal(F.autoSendBlock(avRule, cleanItem), '');
    assert.match(
      F.autoSendBlock(avRule, { ...cleanItem, attachments: [{ id: 'att_1', kind: 'image', name: 'snap.png' }] }),
      /带图片或文件附件的草稿不会自动回复/
    );

    // 2) FleetService 完整发送 + 部分失败续发 + 多消息撤回
    const sentCalls = [];
    let failFileOnce = true;
    const fakeAssistant = {
      dir: path.join(dataDir, 'company-assistant'),
      cli: () => path.join(dir, 'welink-cli.exe'),
      currentUid: () => 'me001',
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'me001' } }) },
      snapshot: () => ({ login: { ok: true, uid: 'me001' }, conversations: [], messages: {} }),
      selfAccounts: () => ['me001'],
      welink: async (args, opts = {}) => {
        welink.checkArgs(args, opts);
        if (opts.beforeRun) await opts.beforeRun();
        if (opts.sendUser || opts.sendGroup || opts.recall) assert.equal(opts.expectUid, 'me001', '写命令带上草稿所属账号');
        sentCalls.push([...args]);
        if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
        if (args[1] === 'recall-message') return { code: 0, stdout: JSON.stringify({ code: 0 }), stderr: '' };
        if (args.includes('--file') && failFileOnce) { failFileOnce = false; return { code: 1, stdout: '', stderr: 'net blip' }; }
        return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'avm-' + sentCalls.length }), stderr: '' };
      },
    };
    const svc = new FleetService({ dataDir, getAssistant: () => fakeAssistant, now: () => 5000 });
    svc.runtimeOwner = 'me001';
    const created = await svc.create({ expectedOwner: 'me001', tpl: 'draft', name: '测试分身' });
    const avId = created.createdId;
    svc.setAutoSend(avId, { on: true, ack: true, scope: 'dm' });
    svc.mutate('me001', avId, st => {
      st.items['u1:100'] = {
        id: 'u1:100', conv: 'u1', convName: '张三', group: false, account: 'u1', who: '张三',
        firstKey: '100', lastKey: '100', at: 4000, since: 4000, text: '把图和文档发我下',
        state: 'ready', draft: '发你了请查收', confidence: 92, flags: [],
      };
    });

    // 添加 1 图片 + 1 文件
    const added = svc.addAttachments(avId, 'u1:100', [img, doc], { origin: 'user-picked' });
    assert.equal(added.added.length, 2);

    // 自动回复路径硬拒
    await assert.rejects(() => svc.send(avId, 'u1:100', '发你了请查收', { auto: true }), /带图片或文件附件的草稿不会自动回复/);

    // 批量发送拒绝带附件条目
    const batchRes = await svc.finishMany('send', [{ avatarId: avId, itemId: 'u1:100' }]);
    assert.equal(batchRes.results[0].ok, false);
    assert.equal(batchRes.results[0].hasAttachments, true);

    // 首次手动发送：文字+图片成功，文件失败 → 返回 partial=true
    const partial = await svc.send(avId, 'u1:100', '发你了请查收');
    assert.equal(partial.ok, false);
    assert.equal(partial.partial, true);

    // 模拟轮询已把刚发出去的文字回流到消息缓存：续发仍不得被误判为「你已经在 WeLink 里回过这条了」
    svc.merge('u1', [{ key: '101', mine: true, at: 5001, text: '发你了请查收', sender: 'me001' }]);
    const resumed = await svc.send(avId, 'u1:100', '发你了请查收');
    assert.equal(resumed.ok, true);
    assert.equal(resumed.attachmentsSent, 2);
    assert.equal(resumed.canRecall, true);

    // 确认总共只发了 1 次 --text、1 次 --image、2 次 --file（1 失败 + 1 重试）
    const sendOnly = sentCalls.filter(a => a[1] === 'send-to-user' && a[2] !== '--help');
    assert.equal(sendOnly.filter(a => a[4] === '--text').length, 1);
    assert.equal(sendOnly.filter(a => a[4] === '--image').length, 1);
    assert.equal(sendOnly.filter(a => a[4] === '--file').length, 2);

    // 撤回会把文字 + 2 个附件对应的 3 条消息全部撤回
    await svc.recall(avId, 'u1:100');
    const recallCalls = sentCalls.filter(a => a[1] === 'recall-message');
    assert.equal(recallCalls.length, 3);
    svc.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('助理待审发送卡：绝不直发、群发须勾风险确认、切号与篡改拦截、审计日志与撤回', async () => {
  sendMedia._clearCapabilityCache();
  const dir = mkTempDir();
  const workDir = path.join(dir, 'work');
  const assistantDir = path.join(dir, 'assistant');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(assistantDir, { recursive: true });
  try {
    const genImg = path.join(workDir, 'chart.png');
    const oldDoc = path.join(workDir, 'legacy.txt');
    const pickedDoc = path.join(dir, 'user-doc.txt');
    fs.writeFileSync(genImg, PNG_BYTES);
    fs.writeFileSync(oldDoc, 'old');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(oldDoc, past, past);
    fs.writeFileSync(pickedDoc, 'picked by user');

    const storage = new Map();
    const calls = [];
    let currentUid = 'u_me';
    const fakeAssistant = {
      dir: assistantDir,
      now: () => Date.now(),
      cli: () => path.join(dir, 'welink-cli.exe'),
      currentUid: () => currentUid,
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: currentUid } }) },
      snapshot: () => ({ conversations: [{ id: 'g_proj', name: '项目群', group: true }] }),
      read: (f, def) => (storage.has(f) ? JSON.parse(storage.get(f)) : def),
      write: (f, val) => storage.set(f, JSON.stringify(val)),
      changed: () => {},
      welink: async (args, opts = {}) => {
        welink.checkArgs(args, opts);
        if (opts.beforeRun) await opts.beforeRun();
        calls.push([...args]);
        if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
        return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'dm-' + calls.length }), stderr: '' };
      },
    };
    const store = new WelinkDraftStore(fakeAssistant);

    // 1) 创建群待审草稿：新图通过、历史旧文件被拒且写明原因，零 CLI 发送
    const created = store.createDraft({
      targetType: 'group',
      targetId: 'g_proj',
      targetName: '项目群',
      text: '同步今日进展图',
      attachments: [{ path: genImg }, { path: oldDoc }],
    }, { chatId: 'chat-1', allowedDirs: [workDir], sessionStartedAt: Date.now() - 2000 });
    assert.equal(created.ok, true);
    assert.equal(created.attachmentCount, 1);
    assert.equal(created.rejectedAttachments.length, 1);
    assert.equal(calls.length, 0);

    // 2) 用户在卡片里手动添加一个本机文件
    const picked = store.addPickedAttachments(created.draftId, [pickedDoc]);
    assert.equal(picked.added.length, 1);

    // 3) 群发不勾风险确认：必须拦下且零外发
    const blocked = await store.sendDraft({ draftId: created.draftId, ackGroupRisk: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needGroupAck, true);
    assert.equal(calls.length, 0);

    // 4) 切号后点发送：必须拦下
    currentUid = 'u_other';
    await assert.rejects(() => store.sendDraft({ draftId: created.draftId, ackGroupRisk: true }), /账号已改变/);
    currentUid = 'u_me';

    // 5) 预览后文件被篡改：必须拦下且零外发
    fs.writeFileSync(pickedDoc, 'tampered!');
    await assert.rejects(() => store.sendDraft({ draftId: created.draftId, ackGroupRisk: true }), /预览后大小已变化|内容已被修改/);
    assert.equal(calls.filter(a => a[1] === 'send-to-group' && a[2] !== '--help').length, 0);

    // 重新移除并添加正常文件后勾选群风险发送 → 成功 + 审计落盘 + 撤回全部 3 条
    store.removeAttachment(created.draftId, picked.added[0].id);
    store.addPickedAttachments(created.draftId, [pickedDoc]);
    const sent = await store.sendDraft({ draftId: created.draftId, ackGroupRisk: true });
    assert.equal(sent.ok, true);
    assert.equal(sent.attachmentsSent, 2);
    assert.equal(sent.canRecall, true);

    const auditLines = fs.readFileSync(path.join(assistantDir, AUDIT_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const sendAudit = auditLines.find(x => x.op === 'draft-send' && x.ok === true);
    assert.ok(sendAudit);
    assert.equal(sendAudit.attachmentCount, 2);
    assert.equal(sendAudit.text, undefined, '审计日志绝不存正文内容');

    await store.recallDraft(created.draftId);
    assert.equal(calls.filter(a => a[1] === 'recall-message').length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('手机助理自绑群回传：仅本人群放行、含同事群硬拒、MCP 工具分组与副作用口径正确', async () => {
  sendMedia._clearCapabilityCache();
  assert.ok(TOOLSETS.desk.includes('welink_draft_send') && !TOOLSETS.desk.includes('phone_send_artifact'));
  assert.ok(TOOLSETS.phone.includes('phone_send_artifact') && !TOOLSETS.phone.includes('welink_draft_send'));
  assert.ok(!TOOLSETS.ppt.includes('welink_draft_send') && !TOOLSETS.brief.includes('phone_send_artifact'));
  assert.equal(TL.sideEffectOf('phone_send_artifact', {}), 'action');
  assert.equal(TL.sideEffectOf('welink_draft_send', {}), 'none');

  const dir = mkTempDir();
  try {
    const chart = path.join(dir, 'mobile-chart.png');
    fs.writeFileSync(chart, PNG_BYTES);

    const storage = new Map();
    const calls = [];
    let groupMembersReply = [{ account: 'u00100001', chineseName: '本人账号' }, { account: 'xiaowei_bot', chineseName: '小微助手' }];
    const fakeAssistant = {
      dir,
      now: () => Date.now(),
      cli: () => path.join(dir, 'welink-cli.exe'),
      currentUid: () => 'u00100001',
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
      snapshot: () => ({ login: { ok: true, uid: 'u00100001' } }),
      settings: () => ({ phone: { enabled: true, groupId: 'self-grp-1', transport: 'group', assistantPin: { owner: 'u00100001', groupId: 'self-grp-1', account: 'xiaowei_bot' } } }),
      read: (f, def) => (storage.has(f) ? JSON.parse(storage.get(f)) : def),
      write: (f, val) => storage.set(f, JSON.stringify(val)),
      changed: () => {},
      welink: async (args, opts = {}) => {
        welink.checkArgs(args, opts);
        calls.push([...args]);
        if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
        if (args[1] === 'query-group-member') return { code: 0, stdout: JSON.stringify({ code: 0, data: groupMembersReply }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'pm-' + calls.length }), stderr: '' };
      },
    };
    const phone = new PhoneChannel(fakeAssistant, { noTimer: true });

    // 1) 群里有同事（即便总共只有 2 人）：checkGroup.selfOnly 必须为 false，硬拒回传
    groupMembersReply = [{ account: 'u00100001', chineseName: '本人账号' }, { account: 'w00999999', chineseName: '同事甲' }];
    await assert.rejects(
      () => phone.sendMedia([{ path: chart }], '图表做好了', { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 }),
      /包含其他成员/
    );
    assert.equal(calls.filter(a => a[1] === 'send-to-group').length, 0);

    // 2) 群里只有本人 + 小微助手：允许回传文字 + 图片到本人专用群
    groupMembersReply = [{ account: 'u00100001', chineseName: '本人账号' }, { account: 'xiaowei_bot', chineseName: '小微助手' }];
    const ok = await phone.sendMedia([{ path: chart }], '图表做好了', { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 });
    assert.equal(ok.ok, true);
    assert.equal(ok.sentCount, 1);
    const sent = calls.filter(a => a[1] === 'send-to-group');
    assert.equal(sent.length, 2);
    assert.equal(sent[0][3], 'self-grp-1');
    assert.equal(sent[0][4], '--text');
    assert.equal(sent[1][3], 'self-grp-1');
    assert.equal(sent[1][4], '--image');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R1 重档审查全量回归（Codex 2 P0 + 12 P1 & Claude 2 P1）：实时群校验、严格成员解析、换号隔离、主窗口守卫、不落盘预览、不重放、增量落盘、部分撤回与仅附件续发', async () => {
  sendMedia._clearCapabilityCache();
  sendMedia._clearPreviewCache();
  const dir = mkTempDir();
  try {
    const png1 = path.join(dir, 'img1.png');
    const png2 = path.join(dir, 'img2.png');
    const txt1 = path.join(dir, 'doc1.txt');
    fs.writeFileSync(png1, PNG_BYTES);
    fs.writeFileSync(png2, Buffer.concat([PNG_BYTES, Buffer.from([1, 2, 3])]));
    fs.writeFileSync(txt1, 'doc content');

    // ---------- 1) Codex P0-1 & P0-2：手机群成员实时核验（不复用 10 分钟缓存） + 严格成员矩阵 fail-closed ----------
    {
      const storage = new Map();
      const calls = [];
      let memberResp = { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', chineseName: '本人' }, { account: 'xiaowei_bot', chineseName: '小微助手' }] }), stderr: '' };
      const fakeA = {
        dir, now: () => Date.now(), cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' } }),
        settings: () => ({ phone: { enabled: true, groupId: 'self-g', transport: 'group', assistantPin: { owner: 'u00100001', groupId: 'self-g', account: 'xiaowei_bot' } } }),
        read: (f, def) => (storage.has(f) ? JSON.parse(storage.get(f)) : def),
        write: (f, val) => storage.set(f, JSON.stringify(val)),
        changed: () => {},
        welink: async (args, opts = {}) => {
          welink.checkArgs(args, opts);
          calls.push([...args]);
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          if (args[1] === 'query-group-member') return memberResp;
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'pm-' + calls.length }), stderr: '' };
        },
      };
      const phone = new PhoneChannel(fakeA, { noTimer: true });

      // 1a) 先校验本人群成功（写入缓存）
      const cOk = await phone.checkGroup('self-g');
      assert.equal(cOk.selfOnly, true);

      // 1b) 1 分钟内拉入同事：sendMedia 不得复用缓存，必须现查并硬拒（0 次 send-to-group）
      memberResp = { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', chineseName: '本人' }, { account: 'w00988888', chineseName: '新同事' }] }), stderr: '' };
      await assert.rejects(() => phone.sendMedia([{ path: png1 }], '图', { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 }), /包含其他成员|校验未通过/);
      assert.equal(calls.filter(a => a[1] === 'send-to-group').length, 0);

      // 1c) P0-2 严格 fail-closed 矩阵：第三方 bot、姓名叫 Xiaowei 的同事工号、异常字符串元素、空成员、非 0 退出码均必须为 false
      const badResponses = [
        { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', name: '本人' }, { account: 'third_party_bot', name: '某机器人' }] }) },
        { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', name: '本人' }, { account: 'w00123456', name: 'Xiaowei Zhang' }] }) },
        { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', name: '本人' }, {}] }) },
        { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', name: '本人' }, 'w00999999'] }) },
        { code: 1, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', name: '本人' }] }) },
      ];
      for (const bad of badResponses) {
        memberResp = { stderr: '', ...bad };
        const res = await phone.checkGroup('self-g');
        assert.equal(res.selfOnly, false, '应判 selfOnly=false: ' + bad.stdout);
      }

      // 1d) P1-7：手机回传部分成功不丢明细，且工具循环超时 ≥240s
      const phoneTools = TL.buildTools({ feature: 'phone', hubTools: { invoke: async () => ({}) }, callerId: 'c1' });
      assert.equal(phoneTools.find(t => t.name === 'phone_send_artifact')?.timeoutMs, 240000);
      // 1e) P2-1：严格固定 6 元组顺序，拒绝参数换序
      assert.throws(() => welink.checkArgs(['im', 'send-to-user', '--image', png1, '--receiver', 'u001'], { sendUser: 'u001', sendMedia: { kind: 'image', path: png1 } }));
      assert.throws(() => welink.checkArgs(['im', 'send-to-group', '--file', txt1, '--group-id', 'g100'], { sendGroup: 'g100', sendMedia: { kind: 'file', path: txt1 } }));
      // 1f) P1-1：sessionOriginContext 严格取当前提问时间、排除共享数据目录 this.dir 与 userWorkDir
      const { CompanyAssistant } = require('../core/company-assistant/service');
      const fakeCa = {
        dir,
        workspace: path.join(dir, 'ws'),
        pptWorkspace: path.join(dir, 'ppt-ws'),
        pool: new Map([['s1', { toolset: 'desk', createdAt: 1000, cwd: path.join(dir, 'task-cwd') }]]),
        lanes: { desk: { job: { sessionId: 's1', chatId: 'c1', startedAt: 50000, toolset: 'desk' } } },
        deps: { getSession: () => ({ cwd: path.join(dir, 'task-cwd') }) },
        chat: () => [{ id: 'c1', askedAt: 49000 }],
        userWorkDir: () => ({ path: path.join(dir, 'unrelated-recent-session') }),
        now: () => 60000,
      };
      const originCtx = CompanyAssistant.prototype.sessionOriginContext.call(fakeCa, 's1');
      assert.equal(originCtx.sessionStartedAt, 50000, '不得回溯到预开会话的 createdAt=1000');
      assert.ok(!originCtx.allowedDirs.includes(dir), '不得整体授权共享助理数据目录 this.dir');
      assert.ok(!originCtx.allowedDirs.includes(path.join(dir, 'unrelated-recent-session')), '不得授权无关最近会话目录');
      assert.ok(originCtx.allowedDirs.includes(path.join(dir, 'task-cwd')));
      memberResp = { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: 'u00100001', chineseName: '本人' }] }), stderr: '' };
      let mediaIdx = 0;
      fakeA.welink = async (args, opts = {}) => {
        welink.checkArgs(args, opts);
        if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
        if (args[1] === 'query-group-member') return memberResp;
        if (opts.sendMedia) {
          mediaIdx += 1;
          if (mediaIdx === 2) return { code: 1, stdout: '', stderr: 'upload timeout Bearer secret_token_1234567890' };
        }
        return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'p-' + mediaIdx }), stderr: '' };
      };
      const partialRes = await phone.sendMedia([{ path: png1 }, { path: png2 }], '两张图', { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 });
      assert.equal(partialRes.ok, false);
      assert.equal(partialRes.partial, true);
      assert.equal(partialRes.sentCount, 1);
      assert.equal(partialRes.sentFiles.length, 1);
      assert.equal(partialRes.failedFiles.length, 1);
      assert.ok(!partialRes.error.includes('secret_token_1234567890'), '手机报错必须脱敏');
    }

    // ---------- 2) Codex P1-6：welink-home.runIsolated 写命令在非 0 退出码下也绝不重放 ----------
    {
      const welinkHome = require('../core/company-assistant/welink-home');
      const homeRoot = path.join(dir, 'wh-test');
      const isoDir = path.join(homeRoot, 'welink-home');
      const globDir = path.join(homeRoot, 'glob');
      fs.mkdirSync(path.join(isoDir, '.welink-cli'), { recursive: true });
      fs.mkdirSync(path.join(globDir, '.welink-cli'), { recursive: true });
      fs.writeFileSync(path.join(globDir, '.welink-cli', 'credentials.json'), JSON.stringify({ access_token: 'ok', refresh_token: 'ok', uid: 'u1', sign: 's', nonce: 'n', timestamp: 123456 }));
      let spawnCount = 0;
      const r = await welinkHome.runIsolated(
        ['im', 'send-to-user', '--receiver', 'u1', '--image', png1],
        { env: { USERPROFILE: globDir, HOME: globDir }, home: isoDir, sendUser: 'u1', sendMedia: { kind: 'image', path: png1 } },
        async () => { spawnCount += 1; return { code: 1, stdout: '', stderr: 'Token expired / auth failed' }; },
        txt => /expired|auth failed/i.test(txt)
      );
      assert.equal(r.code, 1);
      assert.equal(spawnCount, 1, '写命令退出码非 0 时也绝不可重放');
    }

    // ---------- 3) Codex P1-2 / P1-4 / P1-8 / P1-10 / P1-12 & Claude P1-2：草稿严格属主、切模式防篡改、预览不落盘、增量落盘、部分撤回、报错脱敏 ----------
    {
      let curUid = '';
      let failWriteOnce = false;
      const storeDir = path.join(dir, 'draft-r1');
      fs.mkdirSync(storeDir, { recursive: true });
      const disk = new Map();
      const calls = [];
      let failSecondMedia = true;
      let failSecondRecall = true;
      const fakeAssistant = {
        dir: storeDir,
        now: () => Date.now(),
        cli: () => path.join(dir, 'welink-cli.exe'),
        currentUid: () => curUid,
        auth: { status: () => ({ state: curUid ? 'online' : 'needs-scan', login: curUid ? { ok: true, uid: curUid } : null }) },
        snapshot: () => ({ conversations: [] }),
        read: (f, def) => (disk.has(f) ? JSON.parse(disk.get(f)) : def),
        write: (f, val) => {
          if (failWriteOnce) { failWriteOnce = false; throw new Error('EACCES simulated'); }
          disk.set(f, JSON.stringify(val));
        },
        changed: () => {},
        welink: async (args, opts = {}) => {
          welink.checkArgs(args, opts);
          calls.push([...args]);
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          if (args[1] === 'recall-message') {
            if (failSecondRecall && args[5] === 'm-2') { failSecondRecall = false; return { code: 1, stdout: '', stderr: 'timeout recall' }; }
            return { code: 0, stdout: JSON.stringify({ code: 0 }), stderr: '' };
          }
          if (opts.sendMedia && args[5] === png2 && failSecondMedia) {
            failSecondMedia = false;
            // 验证此时文字与第 1 个附件的进度已增量写盘！
            const onDiskMid = JSON.parse(disk.get('welink-drafts.json'));
            assert.equal(onDiskMid[0].sendProgress?.textSent, true, '上传附件前文字进度必须已落盘');
            assert.equal(onDiskMid[0].attachments[0].sent, true, '第 1 个附件成功后必须已增量落盘');
            return { code: 1, stdout: '', stderr: 'upload failed access_token=MY_SECRET_TOKEN_999999' };
          }
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'm-' + calls.filter(c => c[1] === 'send-to-user' && c[2] !== '--help').length }), stderr: '' };
        },
      };
      const store = new WelinkDraftStore(fakeAssistant);

      // P1-2：登录身份未知时拒绝建草稿，listClient 返回空
      assert.throws(() => store.createDraft({ targetType: 'user', targetId: 'u2', text: 'hi' }), /未确认 WeLink 登录账号/);
      assert.deepEqual(store.listClient(), []);

      // 账号 A 建草稿（带 2 张图）
      curUid = 'uA0001';
      const created = store.createDraft({ targetType: 'user', targetId: 'u2', text: '路径 C:\\new\\a', attachments: [{ path: png1 }, { path: png2 }] }, { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 });
      // Claude P1-2：磁盘 JSON 不含 previewDataUrl，而 listClient 仍带预览
      assert.ok(!disk.get('welink-drafts.json').includes('data:image/'), '磁盘 welink-drafts.json 绝不存 base64 预览');
      const clientListA = store.listClient();
      assert.equal(clientListA.length, 1);
      assert.ok(clientListA[0].attachments[0].previewDataUrl.startsWith('data:image/'), '待审草稿渲染投影须按需带预览');

      // P1-2：切账号 B 后看不到、改不了、发不了、撤回不了 A 的草稿
      curUid = 'uB0002';
      assert.deepEqual(store.listClient(), []);
      assert.throws(() => store.updateText(created.draftId, 'x'), /账号已改变/);
      await assert.rejects(() => store.sendDraft({ draftId: created.draftId }), /账号已改变/);

      // 切回账号 A：测试 P1-4（篡改文件后 toggleAttachmentKind 必须拒绝）
      curUid = 'uA0001';
      const origPng2 = fs.readFileSync(png2);
      fs.writeFileSync(png2, Buffer.concat([origPng2, Buffer.from([9])]));
      assert.throws(() => store.toggleAttachmentKind(created.draftId, clientListA[0].attachments[1].id, 'file'), /已变化|已被修改/);
      fs.writeFileSync(png2, origPng2);
      // 正常切换保留原 origin='session-generated'
      const toggled = store.toggleAttachmentKind(created.draftId, clientListA[0].attachments[1].id, 'file');
      assert.equal(toggled.attachment.origin, 'session-generated');
      store.toggleAttachmentKind(created.draftId, clientListA[0].attachments[1].id, 'image');

      // P1-8：首次写盘失败不泄漏 sending 锁
      failWriteOnce = true;
      await assert.rejects(() => store.sendDraft({ draftId: created.draftId, text: '触发写盘失败' }), /EACCES/);
      assert.equal(store.sending.has(created.draftId), false, '写盘异常后发送锁必须释放');

      // P1-8 + P1-10 + P1-12：部分发送失败 → 增量已落盘、报错脱敏、且部分发送状态已支持撤回（部分撤回失败保留剩余 ID 与 canRecall=true）
      const partSend = await store.sendDraft({ draftId: created.draftId, text: '正式发送' });
      assert.equal(partSend.ok, false);
      assert.equal(partSend.partial, true);
      assert.equal(partSend.draft.canRecall, true, '部分发送后必须允许撤回已发部分');
      assert.ok(!partSend.error.includes('MY_SECRET_TOKEN_999999'), '错误必须脱敏');
      const auditText = fs.readFileSync(path.join(storeDir, 'welink-send-audit.jsonl'), 'utf8');
      assert.ok(!auditText.includes('MY_SECRET_TOKEN_999999'), '审计日志不得记录原始令牌');

      // 部分撤回：m-1 成功、m-2 失败 → 不标 recalled，保留 m-2 且 canRecall=true；重试撤回 m-2 后变 recalled
      const partRec = await store.recallDraft(created.draftId);
      assert.equal(partRec.ok, false);
      assert.equal(partRec.partialRecall, true);
      assert.equal(partRec.remainingCount, 1);
      assert.equal(partRec.draft.canRecall, true);
      assert.notEqual(partRec.draft.status, 'recalled');
      const fullRec = await store.recallDraft(created.draftId);
      assert.equal(fullRec.ok, true);
      assert.equal(fullRec.draft.status, 'recalled');
      assert.equal(fullRec.draft.canRecall, false);
    }

    // ---------- 4) Codex P1-3：avatar-handlers MAIN_FRAME_ONLY 守卫 ----------
    {
      const { registerAvatarIpc } = require('../main/ipc/avatar-handlers');
      const registered = new Map();
      registerAvatarIpc(
        { handle: (ch, fn) => registered.set(ch, fn) },
        () => ({ send: () => ({ ok: true }), removeAttachment: () => ({ ok: true }), toggleAttachmentKind: () => ({ ok: true }), recall: () => ({ ok: true }) }),
        { fromMainWindowFrame: ev => ev?.senderFrame === 'MAIN' }
      );
      for (const ch of ['avatar:send', 'avatar:pick-attachment', 'avatar:remove-attachment', 'avatar:toggle-attachment-kind', 'avatar:open-attachment', 'avatar:recall']) {
        const denied = await registered.get(ch)({ senderFrame: 'SUB' }, {});
        assert.equal(denied.ok, false, ch + ' 必须拒绝非主窗口调用');
        assert.match(denied.error, /只有主窗口/);
      }
    }

    // ---------- 5) Claude P1-1 & Codex P1-9：分身仅附件私聊部分失败后不被误判「已回复」，且新消息到达不丢附件 ----------
    {
      const avDataDir = path.join(dir, 'av-r1');
      fs.mkdirSync(path.join(avDataDir, 'company-assistant'), { recursive: true });
      let failAtt2 = true;
      const sentCalls = [];
      const msgs = [{ key: 'k1', at: 1000, mine: false, who: '张工', account: 'z001', text: '图发我一下' }];
      const fakeSvc = {
        dir: path.join(avDataDir, 'company-assistant'), now: () => 5000, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        selfAccounts: () => ['u00100001'],
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [{ id: 'z001', group: false, name: '张工' }], messages: { z001: msgs } }),
        welink: async (args, opts = {}) => {
          welink.checkArgs(args, opts);
          if (opts.beforeRun) await opts.beforeRun();
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          sentCalls.push([...args]);
          if (opts.sendMedia && args[5] === png2 && failAtt2) { failAtt2 = false; return { code: 1, stdout: '', stderr: 'net glitch' }; }
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'am-' + sentCalls.length }), stderr: '' };
        },
      };
      const fleet = new FleetService({ dataDir: avDataDir, getAssistant: () => fakeSvc, now: () => 5000 });
      fleet.runtimeOwner = 'u00100001';
      const createdAv = await fleet.create({ expectedOwner: 'u00100001', tpl: 'draft', name: '附件续发分身' });
      const avId = createdAv.createdId;
      const av = fleet.fleet('u00100001').avatars.find(x => x.id === avId);
      fleet.mutate('u00100001', avId, st => {
        st.items['item-only-att'] = {
          id: 'item-only-att', conv: 'z001', convName: '张工', group: false, who: '张工', account: 'z001',
          firstKey: 'k1', lastKey: 'k1', at: 1000, since: 1000, text: '图发我一下', state: 'ready', draft: '', createdAt: 1000, flags: [],
        };
      });
      fleet.addAttachments(avId, 'item-only-att', [png1, png2], { origin: 'user-picked' });
      // Claude P1-2：state.json 上不存 base64 预览
      const stateRaw = fs.readFileSync(path.join(fleet.home('u00100001', avId), 'state.json'), 'utf8');
      assert.ok(!stateRaw.includes('data:image/'), '分身 state.json 不得存 base64 预览');

      // 仅附件（text=''）发送：附件 1 成功、附件 2 失败
      const r1 = await fleet.send(avId, 'item-only-att', '');
      assert.equal(r1.ok, false);
      assert.equal(r1.partial, true);

      // 模拟后台同步把刚才本人发出的附件 1 拉进了消息缓存
      msgs.push({ key: 'k2', at: 2000, mine: true, who: '我', account: 'u00100001', text: '[图片]' });
      fleet.absorb('u00100001', fleet.fleet('u00100001'), av, [{ id: 'z001', group: false, name: '张工' }], {});
      assert.equal(fleet.state('u00100001', avId).items['item-only-att'].state, 'ready', '部分发出的草稿不得被 absorb 自动关闭为 answered');

      // 重试发送：不得报「你已经在 WeLink 里回过这条了」，且只补发附件 2
      const beforeRetry = sentCalls.length;
      const r2 = await fleet.send(avId, 'item-only-att', '');
      assert.equal(r2.ok, true, '仅附件私聊续发必须成功');
      assert.equal(sentCalls.length - beforeRetry, 1, '续发只能发未发的第 2 个附件');
      assert.equal(sentCalls.at(-1)[5], png2);

      // Codex P1-9：对方追加私聊时 upsert 保留既有附件与 autoHeld
      const st = fleet.state('u00100001', avId);
      st.items['item-upsert'] = {
        id: 'item-upsert', conv: 'z001', convName: '张工', group: false, who: '张工', account: 'z001',
        firstKey: 'k10', lastKey: 'k10', at: 3000, text: '先发一份', state: 'ready', draft: '好的', createdAt: 3000,
        attachments: [sendMedia.stripPreview(sendMedia.inspectAttachment(png1, { origin: 'user-picked', withPreview: false }))],
      };
      fleet.upsert(st, { id: 'item-upsert', conv: 'z001', convName: '张工', group: false, who: '张工', account: 'z001', action: 'draft', firstKey: 'k10', lastKey: 'k11', at: 4000, text: '先发一份\n再补一句' }, {});
      assert.equal(st.items['item-upsert'].attachments?.length, 1, 'upsert 重建事项不得丢失既有附件');
      assert.ok(st.items['item-upsert'].autoHeld, 'upsert 后必须保留禁止自动回复标记');
      assert.equal(st.items['item-upsert'].lastKey, 'k11', 'upsert 应更新最新消息键');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2 窄复核 7 项 P1 + 2 项 P2 专项回归：空退出码/嵌套错误/空UID、无活跃轮次与内部目录排除、工具循环动态延寿、写盘失败即停防重发、仅附件重载不发旧稿、严格撤回与不复活、完整 Cookie 脱敏', async () => {
  const dir = mkTempDir('welink-media-r2-');
  const writeValidPng = (p) => { fs.writeFileSync(p, PNG_BYTES); return p; };
  try {
    const png1 = writeValidPng(path.join(dir, 'r2-1.png'));
    const png2 = writeValidPng(path.join(dir, 'r2-2.png'));

    // ---------- P1-1：null 退出码、顶层 code=0 内层 resultCode=500、起始 UID 为空 ----------
    assert.equal(welink.groupMembersStrict({ code: null, stdout: JSON.stringify({ code: 0, data: { members: [{ account: 'u00100001' }] } }), stderr: '' }).ok, false, 'code=null 必须 fail-closed');
    assert.equal(welink.groupMembersStrict({ code: 0, stdout: JSON.stringify({ code: 0, data: { resultCode: 500, members: [{ account: 'u00100001' }] } }), stderr: '' }).ok, false, '嵌套 resultCode=500 必须 fail-closed');
    {
      let uidNow = '';
      let sendCount = 0;
      const store = new Map();
      const fakeA = {
        dir, now: () => 1000, cli: () => path.join(dir, 'welink-cli.exe'),
        currentUid: () => uidNow,
        auth: { status: () => ({ state: uidNow ? 'online' : 'expired', login: { ok: !!uidNow, uid: uidNow } }) },
        snapshot: () => ({ login: { ok: !!uidNow, uid: uidNow } }),
        settings: () => ({ phone: { enabled: true, groupId: 'g-r2', transport: 'group' } }),
        read: (f, d) => (store.has(f) ? JSON.parse(store.get(f)) : d),
        write: (f, v) => store.set(f, JSON.stringify(v)),
        changed: () => {},
        welink: async (args, opts) => {
          if (args[1] === 'query-group-member') {
            uidNow = 'u00100001'; // 模拟入队期间恢复登录
            return { code: 0, stdout: JSON.stringify({ code: 0, data: { members: [{ account: 'u00100001' }] } }), stderr: '' };
          }
          if (opts?.sendMedia) sendCount += 1;
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };
      const phone = new PhoneChannel(fakeA, { noTimer: true });
      await assert.rejects(() => phone.sendMedia([{ path: png1 }], 'hi', { allowedDirs: [dir], sessionStartedAt: Date.now() - 5000 }), /未确认 WeLink 登录账号/);
      assert.equal(sendCount, 0, '起始 UID 为空时绝不能进入外发');
    }

    // ---------- P1-2：无活跃任务不回溯预热时间、workspace/data/today.json 被 excludedDirs 拒绝 ----------
    {
      const { CompanyAssistant } = require('../core/company-assistant/service');
      const wsDir = path.join(dir, 'ws');
      const wsDataDir = path.join(wsDir, 'data');
      fs.mkdirSync(wsDataDir, { recursive: true });
      const todayFile = path.join(wsDataDir, 'today.json');
      fs.writeFileSync(todayFile, '{"secret":"snapshot"}', 'utf8');
      const fakeAsst = Object.create(CompanyAssistant.prototype);
      fakeAsst.dir = path.join(dir, 'ca-dir');
      Object.defineProperty(fakeAsst, 'workspace', { value: wsDir, configurable: true });
      Object.defineProperty(fakeAsst, 'pptWorkspace', { value: path.join(dir, 'ppt-ws'), configurable: true });
      fakeAsst.now = () => 999999;
      fakeAsst.pool = new Map([['sess-old', { toolset: 'phone', cwd: wsDir, createdAt: 1000 }]]);
      fakeAsst.lanes = { chat: { job: null } };
      fakeAsst.deps = { getSession: () => ({ id: 'sess-old', cwd: wsDir }) };
      fakeAsst.chat = () => [];

      const idleOrigin = fakeAsst.sessionOriginContext('sess-old');
      assert.equal(idleOrigin.hasActiveTurn, false);
      assert.deepEqual(idleOrigin.allowedDirs, [], '无活跃任务时不得授权任何目录');
      assert.equal(idleOrigin.sessionStartedAt, 999999, '不得回溯预热池 createdAt=1000');

      // 活跃任务期间，workspace/data/today.json 仍必须被 excludedDirs 拦下
      fakeAsst.lanes.chat.job = { sessionId: 'sess-old', chatId: 'c1', via: 'phone', toolset: 'phone', startedAt: Date.now() - 5000 };
      const activeOrigin = fakeAsst.sessionOriginContext('sess-old');
      assert.equal(activeOrigin.hasActiveTurn, true);
      assert.throws(() => sendMedia.inspectAttachment(todayFile, {
        origin: 'session-generated',
        allowedDirs: activeOrigin.allowedDirs,
        excludedDirs: activeOrigin.excludedDirs,
        sessionStartedAt: activeOrigin.sessionStartedAt,
        withPreview: false,
      }), /内部数据目录/);
    }

    // ---------- P1-3：手机工具循环中 phone_send_artifact 动态放宽整轮截止并输出防重发超时文案 ----------
    {
      const toolLoop = require('../core/feature-runtime/tool-loop');
      const client = require('../core/feature-runtime/client');
      const tlJob = require('../core/company-assistant/toolloop-job');
      const built = tlJob.buildTools({
        feature: 'phone',
        hubTools: { invoke: async () => ({ ok: true }) },
        callerId: 'caller-r2',
      });
      const sendTool = built.find(t => t.name === 'phone_send_artifact');
      assert.equal(sendTool.extendDeadline, true);
      assert.equal(sendTool.timeoutMs, 240000);
      assert.match(sendTool.timeoutMessage(240000), /切勿直接整包重发/);

      // 真实调用 runToolLoop，验证当整轮仅剩 50ms 时，phone_send_artifact 的 extendDeadline 实际生效（不把工具压死在 50ms）
      const origRoute = client.routeFor;
      const origCall = client.call;
      let calls = 0;
      let toolFinished = false;
      try {
        client.routeFor = async () => ({ model: 'mock-m', source: 'company' });
        client.call = async () => {
          calls += 1;
          if (calls === 1) {
            await new Promise(r => setTimeout(r, 450)); // 故意消耗超过初始 600ms 整轮预算的 75%
            return { ms: 60, finish: 'tool_calls', content: '', toolCalls: [{ id: 'tc1', function: { name: 'phone_send_artifact', arguments: '{"attachments":["a.png"]}' } }] };
          }
          return { ms: 5, finish: 'stop', content: '已回传', toolCalls: [] };
        };
        const res = await toolLoop.runToolLoop({
          feature: 'phone',
          timeoutMs: 600,
          messages: [{ role: 'user', content: '发给我' }],
          tools: [{
            name: 'phone_send_artifact',
            description: 'send',
            parameters: { type: 'object', properties: {} },
            sideEffect: 'action',
            timeoutMs: 3000,
            extendDeadline: true,
            timeoutMessage: sendTool.timeoutMessage,
            run: async () => { await new Promise(r => setTimeout(r, 700)); toolFinished = true; return { ok: true }; },
          }],
        });
        assert.equal(res.ok, true, 'extendDeadline 应延长整轮剩余预算，让 700ms 上传顺利完成');
        assert.equal(toolFinished, true);
      } finally {
        client.routeFor = origRoute;
        client.call = origCall;
      }
    }

    // ---------- P1-4：写盘失败立即停止后续发送，存储恢复后仅补发未发部分（零重复） ----------
    {
      let diskBroken = false;
      let diskData = [];
      const sentOps = [];
      const fakeAsst = {
        dir, now: () => 5000, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [] }),
        read: (f, def) => (f === 'welink-drafts.json' ? JSON.parse(JSON.stringify(diskData)) : def),
        write: (f, v) => {
          if (f === 'welink-drafts.json' && diskBroken) throw new Error('ENOSPC: no space left on device');
          if (f === 'welink-drafts.json') diskData = JSON.parse(JSON.stringify(v));
        },
        changed: () => {},
        welink: async (args) => {
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          sentOps.push(args[4] + ':' + path.basename(args[5]));
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'p4-' + sentOps.length }), stderr: '' };
        },
      };
      const drafts = new WelinkDraftStore(fakeAsst);
      const created = drafts.createDraft({
        targetType: 'user', targetId: 'u00200002', targetName: '李工', text: '正文只发一次',
        attachments: [{ path: png1 }, { path: png2 }],
      }, { allowedDirs: [dir], sessionStartedAt: Date.now() - 5000 });
      diskBroken = true;
      // 正文发出后首次 onProgress 写盘即抛 ENOSPC → 必须立刻停发，绝不继续发附件 1/2
      const r1 = await drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false });
      assert.equal(r1.ok, false);
      assert.equal(r1.partial, true);
      assert.equal(r1.persistFailed, true);
      assert.equal(sentOps.length, 1, '写盘失败后必须立刻停发，不得继续发送后续附件');
      // 磁盘未恢复前禁止重试
      await assert.rejects(() => drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false }), /尚未成功写入磁盘/);
      assert.equal(sentOps.length, 1);
      // 磁盘恢复后重试：先补存进度，仅发 png1 与 png2，不重发正文！
      diskBroken = false;
      const r2 = await drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false });
      assert.equal(r2.ok, true);
      assert.deepEqual(sentOps, ['--text:正文只发一次', '--image:r2-1.png', '--image:r2-2.png'], '恢复后总外发次数必须精确为 3，绝不重复发正文');
    }

    // ---------- P1-5：分身仅附件续发重载后绝不误发用户已删除的原正文 ----------
    {
      const avDir = path.join(dir, 'av-p15');
      fs.mkdirSync(path.join(avDir, 'company-assistant'), { recursive: true });
      let failSecond = true;
      const calls = [];
      const fakeSvc = {
        dir: path.join(avDir, 'company-assistant'), now: () => 6000, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        selfAccounts: () => ['u00100001'],
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [{ id: 'z002', group: false, name: '王工' }], messages: { z002: [] } }),
        welink: async (args, opts = {}) => {
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          calls.push([args[4], path.basename(args[5])]);
          if (opts.sendMedia && args[5] === png2 && failSecond) { failSecond = false; return { code: 1, stdout: '', stderr: 'temp err' }; }
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'p5-' + calls.length }), stderr: '' };
        },
      };
      const fleet = new FleetService({ dataDir: avDir, getAssistant: () => fakeSvc, now: () => 6000 });
      fleet.runtimeOwner = 'u00100001';
      const avId = (await fleet.create({ expectedOwner: 'u00100001', tpl: 'draft', name: 'P1-5验证' })).createdId;
      fleet.mutate('u00100001', avId, st => {
        st.items['i-p15'] = {
          id: 'i-p15', conv: 'z002', convName: '王工', group: false, who: '王工', account: 'z002',
          firstKey: 'k1', lastKey: 'k1', at: 1000, since: 1000, text: '图发我', state: 'ready', draft: 'ORIGINAL_TEXT_SHOULD_NOT_SEND', createdAt: 1000, flags: [],
        };
      });
      fleet.addAttachments(avId, 'i-p15', [png1, png2], { origin: 'user-picked' });
      // 用户清空正文仅发附件，第 1 个成功第 2 个失败
      const p1 = await fleet.send(avId, 'i-p15', '');
      assert.equal(p1.partial, true);
      assert.equal(fleet.state('u00100001', avId).items['i-p15'].draft, '', '持久化草稿正文应同步清空');
      // 模拟重载后即使传入旧原稿正文，续发也不得发出 --text ORIGINAL_TEXT_SHOULD_NOT_SEND
      const p2 = await fleet.send(avId, 'i-p15', 'ORIGINAL_TEXT_SHOULD_NOT_SEND');
      assert.equal(p2.ok, true);
      assert.deepEqual(calls, [['--image', 'r2-1.png'], ['--image', 'r2-2.png'], ['--image', 'r2-2.png']], '重载续发绝不能补发用户已删除的原正文');
    }

    // ---------- P1-6：严格撤回回执（拒空stdout+stderr / success:false / error.error_code=500）且已撤回 ID 续发不复活 ----------
    {
      assert.equal(sendMedia.checkRecallReceipt({ code: 0, stdout: '', stderr: 'network error' }).ok, false);
      assert.equal(sendMedia.checkRecallReceipt({ code: 0, stdout: JSON.stringify({ success: false, message: 'expired' }), stderr: '' }).ok, false);
      assert.equal(sendMedia.checkRecallReceipt({ code: 0, stdout: JSON.stringify({ error: { error_code: 500, error_msg: 'boom' } }), stderr: '' }).ok, false);
      assert.equal(sendMedia.checkRecallReceipt({ code: 0, stdout: JSON.stringify({ code: 0 }), stderr: '' }).ok, true);

      let diskData = [];
      let failAtt2 = true;
      const fakeAsst = {
        dir, now: () => 7000, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [] }),
        read: (f, def) => (f === 'welink-drafts.json' ? JSON.parse(JSON.stringify(diskData)) : def),
        write: (f, v) => { if (f === 'welink-drafts.json') diskData = JSON.parse(JSON.stringify(v)); },
        changed: () => {},
        welink: async (args) => {
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          if (args[1] === 'recall-message') {
            if (args[5] === 'm2') return { code: 0, stdout: JSON.stringify({ error: { error_code: 500, error_msg: 'too late' } }), stderr: '' };
            return { code: 0, stdout: JSON.stringify({ code: 0 }), stderr: '' };
          }
          if (args[4] === '--text') return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'm1' }), stderr: '' };
          if (args[5] === png1) return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'm2' }), stderr: '' };
          if (args[5] === png2 && failAtt2) { failAtt2 = false; return { code: 1, stdout: '', stderr: 'fail2' }; }
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'm3' }), stderr: '' };
        },
      };
      const drafts = new WelinkDraftStore(fakeAsst);
      const created = drafts.createDraft({
        targetType: 'user', targetId: 'u00200002', targetName: '李工', text: '测试撤回不复活',
        attachments: [{ path: png1 }, { path: png2 }],
      }, { allowedDirs: [dir], sessionStartedAt: Date.now() - 5000 });
      await drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false }); // m1 + m2 成功，png2 失败
      const rec = await drafts.recallDraft(created.draftId); // m1 撤回成功，m2 因 error.error_code=500 失败
      assert.equal(rec.partialRecall, true);
      assert.deepEqual(diskData[0].messageIds, ['m2']);
      // 续发 png2 → m3，已撤回的 m1 绝不能重新回到 messageIds
      const fin = await drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false });
      assert.equal(fin.ok, true);
      assert.deepEqual(diskData[0].messageIds, ['m2', 'm3'], '已撤回的 m1 不得在续发后复活');
    }

    // ---------- P1-7：多字段 Cookie 完整脱敏（错误对象与审计日志均不泄露） ----------
    {
      const rawCookie = 'HTTP 401 failed Cookie: id=test001; session=sampleValueTwo; other=anotherValue';
      const cleaned = sendMedia.sanitizeMediaError(rawCookie, 200);
      assert.ok(!cleaned.includes('sampleValueTwo'), 'Cookie 后续 session 字段必须脱敏：' + cleaned);
      assert.ok(!cleaned.includes('anotherValue'), 'Cookie 后续 other 字段必须脱敏：' + cleaned);
      let caught = null;
      try { sendMedia.checkSendReceipt({ code: 1, stdout: '', stderr: rawCookie }); } catch (e) { caught = e; }
      assert.ok(caught && !caught.message.includes('sampleValueTwo') && !caught.raw.includes('sampleValueTwo'), 'checkSendReceipt 错误与 raw 均不得泄露 Cookie 后续段');
    }

    // ---------- Bonus P2-5 & P2-15：非主窗口拦 persona/tryout-run/tryout-rate；预览按实时文件大小防读超大替换文件 ----------
    {
      const { registerAvatarIpc } = require('../main/ipc/avatar-handlers');
      const handlers = new Map();
      registerAvatarIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, () => ({
        regeneratePersona: () => { throw new Error('should not enter'); },
        runTryout: () => { throw new Error('should not enter'); },
        rateTryout: () => { throw new Error('should not enter'); },
      }), { fromMainWindowFrame: () => false });
      for (const ch of ['avatar:persona', 'avatar:tryout-run', 'avatar:tryout-rate']) {
        const res = await handlers.get(ch)({}, { avatarId: 'a1' });
        assert.equal(res.ok, false, `${ch} 必须被主窗口守卫拦截`);
        assert.match(res.error, /主窗口/);
      }

      sendMedia._clearPreviewCache();
      const swapImg = path.join(dir, 'swap-5mb.png');
      writeValidPng(swapImg);
      const att = sendMedia.inspectAttachment(swapImg, { origin: 'user-picked', withPreview: false });
      // 替换为 5 MB 文件（超过 4 MB 预览上限）
      fs.writeFileSync(swapImg, Buffer.alloc(5 * 1024 * 1024, 0x41));
      const preview = sendMedia.buildPreviewDataUrl(swapImg, '.png', att.size, fs, 'swap-test-key');
      assert.equal(preview, '', '实时文件大小超过 4 MB 时不得读取并生成 base64 预览');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 极窄复核 6 项 P1 精确复现回归：非空error/深层嵌套、默认父子目录布局、分身删附件+草稿读失败防重发、首附件失败即落盘空正文、JSON格式Cookie脱敏', async () => {
  const dir = mkTempDir('welink-media-r3-');
  const writeValidPng = (p) => { fs.writeFileSync(p, PNG_BYTES); return p; };
  try {
    const png1 = writeValidPng(path.join(dir, 'r3-1.png'));
    const png2 = writeValidPng(path.join(dir, 'r3-2.png'));

    // ---------- P1-1 & P1-6：error:{reason}, error:true, error:{success:false}, error:{ok:false}, 第4层嵌套 success:false 一律拒绝 ----------
    for (const payload of [
      { code: 0, error: { reason: 'denied' }, data: { members: [{ account: 'u00100001' }] } },
      { code: 0, error: true, data: { members: [{ account: 'u00100001' }] } },
      { code: 0, error: { success: false }, data: { members: [{ account: 'u00100001' }] } },
      { code: 0, error: { ok: false }, data: { members: [{ account: 'u00100001' }] } },
      { code: 0, error: { code: 0, success: false }, data: { members: [{ account: 'u00100001' }] } },
      { code: 0, data: { result: { body: { payload: { success: false } } }, members: [{ account: 'u00100001' }] } },
    ]) {
      assert.equal(welink.groupMembersStrict({ code: 0, stdout: JSON.stringify(payload), stderr: '' }).ok, false, '非空 error 或深层失败必须 fail-closed');
      assert.equal(sendMedia.checkRecallReceipt({ code: 0, stdout: JSON.stringify(payload), stderr: '' }).ok, false, '撤回回执同样必须拒绝非空 error 与深层失败');
    }

    // ---------- P1-2：默认父子目录布局（workspace = this.dir/workspace）放行正常成品、仍拒 raw-*.json 与 workspace/data/today.json ----------
    {
      const { CompanyAssistant } = require('../core/company-assistant/service');
      const caDir = path.join(dir, 'company-assistant');
      const wsDir = path.join(caDir, 'workspace');
      const wsDataDir = path.join(wsDir, 'data');
      fs.mkdirSync(wsDataDir, { recursive: true });
      const rawSnap = path.join(caDir, 'raw-2026-12-22.json');
      const todayFile = path.join(wsDataDir, 'today.json');
      const reportFile = path.join(wsDir, 'report.pdf');
      fs.writeFileSync(rawSnap, '{"x":1}', 'utf8');
      fs.writeFileSync(todayFile, '{"x":2}', 'utf8');
      fs.writeFileSync(reportFile, '%PDF-1.4 report content', 'utf8');

      const fakeAsst = Object.create(CompanyAssistant.prototype);
      fakeAsst.dir = caDir;
      Object.defineProperty(fakeAsst, 'workspace', { value: wsDir, configurable: true });
      Object.defineProperty(fakeAsst, 'pptWorkspace', { value: path.join(caDir, 'ppt-workspace'), configurable: true });
      fakeAsst.now = () => Date.now();
      fakeAsst.pool = new Map([['sess-def', { toolset: 'phone', cwd: wsDir, createdAt: 1000 }]]);
      fakeAsst.lanes = { chat: { job: { sessionId: 'sess-def', chatId: 'c1', via: 'phone', toolset: 'phone', startedAt: Date.now() - 5000 } } };
      fakeAsst.deps = { getSession: () => ({ id: 'sess-def', cwd: wsDir }) };
      fakeAsst.chat = () => [];

      const origin = fakeAsst.sessionOriginContext('sess-def');
      const okAtt = sendMedia.inspectAttachment(reportFile, {
        origin: 'session-generated',
        allowedDirs: origin.allowedDirs,
        excludedDirs: origin.excludedDirs,
        sessionStartedAt: origin.sessionStartedAt,
        withPreview: false,
      });
      assert.equal(okAtt.name, 'report.pdf', '默认布局下 workspace/report.pdf 必须放行');
      assert.throws(() => sendMedia.inspectAttachment(todayFile, {
        origin: 'session-generated',
        allowedDirs: origin.allowedDirs,
        excludedDirs: origin.excludedDirs,
        sessionStartedAt: origin.sessionStartedAt,
        withPreview: false,
      }), /内部数据目录/, '默认布局下 workspace/data/today.json 仍必须拒绝');
      assert.throws(() => sendMedia.inspectAttachment(rawSnap, {
        origin: 'session-generated',
        allowedDirs: origin.allowedDirs,
        excludedDirs: origin.excludedDirs,
        sessionStartedAt: origin.sessionStartedAt,
        withPreview: false,
      }), /本次会话工作目录/, 'this.dir 顶层 raw-*.json 仍必须拒绝');
    }

    // ---------- P1-4(A)：分身写盘失败后，存储恢复并删除全部未发附件，再发送绝不重发正文 ----------
    {
      const avDir = path.join(dir, 'av-p14');
      fs.mkdirSync(path.join(avDir, 'company-assistant'), { recursive: true });
      const sentCalls = [];
      let failDisk = false;
      const fakeSvc = {
        dir: path.join(avDir, 'company-assistant'), now: () => 8000, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        selfAccounts: () => ['u00100001'],
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [{ id: 'z003', group: false, name: '赵工' }], messages: { z003: [] } }),
        welink: async (args) => {
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          sentCalls.push(args[4] + ':' + path.basename(args[5]));
          if (args[4] === '--text') failDisk = true;
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'av14-' + sentCalls.length }), stderr: '' };
        },
      };
      const fleet = new FleetService({ dataDir: avDir, getAssistant: () => fakeSvc, now: () => 8000, noTimer: true });
      fleet.runtimeOwner = 'u00100001';
      const avId = (await fleet.create({ expectedOwner: 'u00100001', tpl: 'draft', name: 'P1-4删附件验证' })).createdId;
      fleet.mutate('u00100001', avId, st => {
        st.items['i-p14'] = {
          id: 'i-p14', conv: 'z003', convName: '赵工', group: false, who: '赵工', account: 'z003',
          firstKey: 'k1', lastKey: 'k1', at: 1000, since: 1000, text: '发我', state: 'ready', draft: 'OLD_BODY', createdAt: 1000, flags: [],
        };
      });
      fleet.addAttachments(avId, 'i-p14', [png1, png2], { origin: 'user-picked' });
      const [att1, att2] = fleet.state('u00100001', avId).items['i-p14'].attachments;
      const origSaveState = fleet.saveState.bind(fleet);
      fleet.saveState = (...args) => {
        if (failDisk) throw new Error('ENOSPC');
        return origSaveState(...args);
      };
      // 正文发出后首次 onProgress 写盘失败 → 立刻停发
      const r1 = await fleet.send(avId, 'i-p14', 'OLD_BODY');
      assert.equal(r1.persistFailed, true);
      assert.deepEqual(sentCalls, ['--text:OLD_BODY']);
      // 磁盘恢复后移除两个未发附件，再点发送 → 绝不重发正文，也不复活已删附件
      failDisk = false;
      fleet.removeAttachment(avId, 'i-p14', att1.id);
      fleet.removeAttachment(avId, 'i-p14', att2.id);
      const r2 = await fleet.send(avId, 'i-p14', 'OLD_BODY');
      assert.equal(r2.ok, true);
      assert.deepEqual(sentCalls, ['--text:OLD_BODY'], '删除全部未发附件后绝不能重发已发正文');
    }

    // ---------- P1-4(B)：待审草稿发送期间存储暂时不可读（read 返回 []），恢复后仅补发附件不重发正文 ----------
    {
      let unreadable = false;
      let diskData = [];
      const sentOps = [];
      const fakeAsst = {
        dir, now: () => 8500, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [] }),
        read: (f, def) => {
          if (f === 'welink-drafts.json') return unreadable ? def : JSON.parse(JSON.stringify(diskData));
          return def;
        },
        write: (f, v) => {
          if (f === 'welink-drafts.json' && unreadable) throw new Error('EIO');
          if (f === 'welink-drafts.json') diskData = JSON.parse(JSON.stringify(v));
        },
        changed: () => {},
        welink: async (args) => {
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          sentOps.push(args[4] + ':' + path.basename(args[5]));
          if (args[4] === '--text') unreadable = true; // 正文刚发完存储变为不可读
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'rd-' + sentOps.length }), stderr: '' };
        },
      };
      const drafts = new WelinkDraftStore(fakeAsst);
      const created = drafts.createDraft({
        targetType: 'user', targetId: 'u00200002', targetName: '李工', text: 'READ_GLITCH_TEXT',
        attachments: [{ path: png1 }, { path: png2 }],
      }, { allowedDirs: [dir], sessionStartedAt: Date.now() - 5000 });
      const r1 = await drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false });
      assert.equal(r1.persistFailed, true);
      assert.deepEqual(sentOps, ['--text:READ_GLITCH_TEXT'], '读失败时必须立即停发并保留内存进度');
      // 恢复可读后重试：只补发两个附件，不重发正文
      unreadable = false;
      const r2 = await drafts.sendDraft({ draftId: created.draftId, ackGroupRisk: false });
      assert.equal(r2.ok, true);
      assert.deepEqual(sentOps, ['--text:READ_GLITCH_TEXT', '--image:r3-1.png', '--image:r3-2.png']);
    }

    // ---------- P1-5：分身清空正文发仅附件，首个附件即失败时草稿正文已落盘为空，重载重试不发旧稿 ----------
    {
      const avDir = path.join(dir, 'av-p15-firstfail');
      fs.mkdirSync(path.join(avDir, 'company-assistant'), { recursive: true });
      let failFirst = true;
      const calls = [];
      const fakeSvc = {
        dir: path.join(avDir, 'company-assistant'), now: () => 9000, cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => 'u00100001',
        selfAccounts: () => ['u00100001'],
        auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u00100001' } }) },
        snapshot: () => ({ login: { ok: true, uid: 'u00100001' }, conversations: [{ id: 'z004', group: false, name: '孙工' }], messages: { z004: [] } }),
        welink: async (args, opts = {}) => {
          if (args[2] === '--help') return { code: 0, stdout: '--receiver --group-id --text --image --file', stderr: '' };
          calls.push([args[4], path.basename(args[5])]);
          if (opts.sendMedia && args[5] === png1 && failFirst) { failFirst = false; return { code: 1, stdout: '', stderr: 'first fail' }; }
          return { code: 0, stdout: JSON.stringify({ code: 0, msgId: 'ff-' + calls.length }), stderr: '' };
        },
      };
      const fleet = new FleetService({ dataDir: avDir, getAssistant: () => fakeSvc, now: () => 9000 });
      fleet.runtimeOwner = 'u00100001';
      const avId = (await fleet.create({ expectedOwner: 'u00100001', tpl: 'draft', name: 'P1-5首附件失败验证' })).createdId;
      fleet.mutate('u00100001', avId, st => {
        st.items['i-ff'] = {
          id: 'i-ff', conv: 'z004', convName: '孙工', group: false, who: '孙工', account: 'z004',
          firstKey: 'k1', lastKey: 'k1', at: 1000, since: 1000, text: '图发我', state: 'ready', draft: 'OLD_MUST_NOT_SEND', createdAt: 1000, flags: [],
        };
      });
      fleet.addAttachments(avId, 'i-ff', [png1, png2], { origin: 'user-picked' });
      await assert.rejects(() => fleet.send(avId, 'i-ff', ''), /first fail/);
      // 验证磁盘草稿已清空（模拟页面重载后重新读取磁盘草稿）
      const reloadedDraft = fleet.state('u00100001', avId).items['i-ff'].draft;
      assert.equal(reloadedDraft, '', '首个附件即失败时磁盘草稿也必须已更新为空串');
      const r2 = await fleet.send(avId, 'i-ff', reloadedDraft);
      assert.equal(r2.ok, true);
      assert.ok(!calls.some(c => c[0] === '--text'), '重载后重试绝不能发出旧原稿正文');
    }

    // ---------- P1-7：JSON 字符串、JSON 数组（含 ]）与普通请求头（含 ]）形态的 Cookie / Set-Cookie 均完全脱敏 ----------
    for (const rawInput of [
      '{"Cookie":"id=test001; session=sampleValueTwo"}',
      '{"Set-Cookie":["id=test001; session=sampleValueTwo"]}',
      '{"Set-Cookie":["id=[abc]","session=sampleValueTwo"]}',
      'Cookie: id=[abc]; session=sampleValueTwo',
      'HTTP 401\nCookie: id=[abc]; session=sampleValueTwo\nRetry-After: 5',
    ]) {
      let caught = null;
      try { sendMedia.checkSendReceipt({ code: 1, stdout: '', stderr: rawInput }); } catch (e) { caught = e; }
      assert.ok(caught);
      assert.ok(!caught.message.includes('sampleValueTwo'), `err.message 泄露 Cookie：${caught.message}`);
      assert.ok(!caught.raw.includes('sampleValueTwo'), `err.raw 泄露 Cookie：${caught.raw}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2026-12-22 黄区实测回归：手机群轮询不把 Hub 自己回传的图片当成本人发来的，本人真发的图片照常提示；发给自己有白话说明', async () => {
  sendMedia._clearCapabilityCache();
  const dir = mkTempDir();
  try {
    const chart = path.join(dir, 'chart.png');
    fs.writeFileSync(chart, PNG_BYTES);
    const me = 'u00100001', storage = new Map(), history = [], hints = [];
    let nextId = 7300000000000000000n, onUpload = null, withId = true;
    const push = (contentType, content) => {
      nextId += 7n;
      history.push({ msgId: String(nextId), sender: me, content, contentType, serverSendTime: Date.now() });
      return String(nextId);
    };
    const assistant = {
      dir, now: () => Date.now(), cli: () => path.join(dir, 'welink-cli.exe'), currentUid: () => me,
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: me } }) },
      snapshot: () => ({ login: { ok: true, uid: me } }),
      settings: () => ({ phone: { enabled: true, groupId: 'self-g', transport: 'group', since: Date.now() - 60000 } }),
      read: (f, def) => (storage.has(f) ? JSON.parse(storage.get(f)) : def),
      write: (f, val) => storage.set(f, JSON.stringify(val)),
      changed: () => {},
      ask: () => { throw new Error('不应触发提问'); },
      welink: async (args) => {
        if (args[2] === '--help') return { code: 0, stdout: '--text --image --file', stderr: '' };
        if (args[1] === 'query-group-member') return { code: 0, stdout: JSON.stringify({ code: 0, data: [{ account: me, chineseName: '本人账号' }] }), stderr: '' };
        if (args[1] === 'query-history-message') {
          const after = args.includes('--message-id') ? BigInt(args[args.indexOf('--message-id') + 1]) : 0n;
          return { code: 0, stdout: JSON.stringify({ respData: { chatInfo: history.filter(m => BigInt(m.msgId) > after) }, resultCode: '0' }), stderr: '' };
        }
        const media = args.includes('--image');
        if (!media && /只看得懂文字/.test(args[args.indexOf('--text') + 1])) hints.push(1);
        const id = push(media ? 'IMAGE_MSG' : 'TEXT_MSG', media ? '/:um_begin{chart.png|Img}/:um_end' : args[args.indexOf('--text') + 1]);
        if (media && onUpload) await onUpload();
        return { code: 0, stdout: JSON.stringify(media && !withId ? { code: 0 } : { code: 0, msgId: id }), stderr: '' };
      },
    };
    const phone = new PhoneChannel(assistant, { noTimer: true });
    const poll = async () => { phone.lastPollStartAt = 0; await phone.poll(); await phone.outbox; };
    const send = () => phone.sendMedia([{ path: chart }], '', { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 });
    push('TEXT_MSG', '【助理】起点');
    await poll();

    // 1) 回传完成后的下一轮轮询
    assert.equal((await send()).ok, true);
    await poll();
    assert.equal(hints.length, 0, '回传成功后不得对自己发的图片回「只看得懂文字」');

    // 2) 服务端已收到、回执还没回来时正好轮询
    onUpload = async () => { phone.lastPollStartAt = 0; await phone.poll(); };
    assert.equal((await send()).ok, true);
    onUpload = null;
    await poll();
    assert.equal(hints.length, 0, '上传途中轮询到自己的图片也不得提示');

    // 3) 回执没带消息编号
    withId = false;
    assert.equal((await send()).ok, true);
    await poll();
    assert.equal(hints.length, 0, '回执缺编号时也不得提示');
    withId = true;

    // 3b) 发送途中同步抛错：上传计数必须归零，否则以后本人发图永远没有提示
    const realCli = assistant.cli;
    assistant.cli = () => { throw new Error('cli 路径读取失败'); };
    await assert.rejects(send, /cli 路径读取失败/);
    assistant.cli = realCli;
    assert.equal(phone.mediaSending, 0);

    // 4) 之后本人在手机上真的发来图片：原有提示不能丢
    phone.mediaQuietUntil = 0;
    push('IMAGE_MSG', '/:um_begin{photo.jpg|Img}/:um_end');
    await poll();
    assert.equal(hints.length, 1, '本人真发的图片仍要提示一次');

    // 5) 真机原文：WeLink 拒绝私聊发给自己
    assert.throws(() => sendMedia.checkSendReceipt({ code: 1, stdout: '', stderr: 'illegal param. not allow to send messages to self' }), /不能私聊发给自己/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('手机群助手确认：本人点过才放行；同事、外包、第三人、换助手、换群、换号、旁路写入一律拒发，页面与回传同一判定', async () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const { assistantAccountKind } = require('../core/company-assistant/phone');
  for (const a of ['w00123456', '00123456', 'wx1234567', 'lwx1234567', 'WX_1234567', 'x00123456_ext', 'ext-0012345', 'zhangsa12345', 'svc_8812345678', 'ｗ00123456', 'wx1234567a', 'w00123456ext', 'partner_00123456', 'acme\\w00123456', 'wangxiaoming00123456', 'zhang.san00123456', '']) assert.equal(assistantAccountKind(a), 'employee', a);
  for (const a of ['zhangsan', 'zhang.san', 'bot_12345678901234']) assert.equal(assistantAccountKind(a), 'unsure', a);
  for (const a of ['xiaowei_bot', 'WeAssistant']) assert.equal(assistantAccountKind(a), 'bot', a);

  sendMedia._clearCapabilityCache();
  const dir = mkTempDir();
  try {
    const png = path.join(dir, 'a.png'); fs.writeFileSync(png, PNG_BYTES);
    const files = {}, sent = []; let uid = 'u00100001', members = [];
    const a = {
      dir, now: () => Date.now(), cli: () => 'x', currentUid: () => uid, changed() {}, tools: null,
      auth: { status: () => ({ state: 'online', login: { ok: true, uid } }) }, snapshot: () => ({ login: { ok: true, uid } }),
      read: (f, d) => (files[f] ? JSON.parse(files[f]) : d), write: (f, v) => { files[f] = JSON.stringify(v); },
      settings() { return this.read('settings.json', {}); },
      setPhoneAssistantPin: CompanyAssistant.prototype.setPhoneAssistantPin, setSettings: CompanyAssistant.prototype.setSettings,
      welink: async args => {
        if (args[2] === '--help') return { code: 0, stdout: '--image --file', stderr: '' };
        if (args[1] === 'query-group-member') return { code: 0, stdout: JSON.stringify({ code: 0, data: members }), stderr: '' };
        if (args[1] === 'send-to-group') { sent.push(args); return { code: 0, stdout: JSON.stringify({ code: 0, msgId: String(sent.length) }), stderr: '' }; }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };
    a.write('settings.json', { phone: { enabled: true, groupId: 'g1' } });
    const phone = a.phone = new PhoneChannel(a, { noTimer: true });
    phone.sync = () => {}; phone.me = async () => uid;
    const me = { account: 'u00100001', name: '本人' }, helper = { account: 'welinkhelper', name: '' };
    const send = () => phone.sendMedia([{ path: png }], '', { allowedDirs: [dir], sessionStartedAt: Date.now() - 2000 });
    const refused = async re => { const n = sent.length; await assert.rejects(send, re); assert.equal(sent.length, n); const c = await phone.checkGroup('g1'); assert.equal(c.ok, false); assert.equal(c.ok, c.selfOnly); return c; };

    // 没确认：拒发并指路；页面拿到原样账号、空名称、形态
    members = [me, helper];
    const c0 = await refused(/这是我的小微助手/);
    assert.deepEqual([c0.assistant.account, c0.assistant.name, c0.assistant.kind, c0.assistant.confirmed], ['welinkhelper', '', 'unsure', false]);
    // 名单只给了一页：不算完整
    for (const extra of [{ total: 2 }, { hasMore: true }]) assert.equal(welink.groupMembersStrict({ code: 0, stdout: JSON.stringify({ code: 0, data: { members: [me], ...extra } }) }).ok, false);
    assert.equal(welink.groupMembersStrict({ code: 0, stdout: JSON.stringify({ code: 0, data: { members: [me], total: 1, hasMore: false } }) }).ok, true);
    // 旁路写入不认
    a.setSettings({ phone: { assistantPin: { owner: uid, groupId: 'g1', account: 'welinkhelper' } } });
    await refused(/这是我的小微助手/);
    // 显示的和现查的不一致、群没接通、同事和外包账号：不能确认
    await assert.rejects(() => phone.confirmAssistant({ groupId: 'g1', account: 'other' }), /不一样/);
    await assert.rejects(() => phone.confirmAssistant({ groupId: 'g2', account: 'welinkhelper' }), /还没接通/);
    for (const x of ['w00988888', 'wx1234567']) {
      members = [me, { account: x, name: '小微助手' }];
      await assert.rejects(() => phone.confirmAssistant({ groupId: 'g1', account: x }), /不能确认为助手/);
      await refused(/包含其他成员/);
    }
    // 本人确认后放行
    members = [me, helper];
    assert.equal((await phone.confirmAssistant({ groupId: 'g1', account: 'welinkhelper' })).ok, true);
    assert.equal((await send()).ok, true);
    assert.equal(phone.status().groupCheck.ok, true);
    assert.equal(phone.status().settings.assistantPin, undefined);
    // 普通保存不丢确认
    a.setSettings({ phone: { groupId: 'g1', pushStuck: true } });
    assert.equal((await send()).ok, true);
    // 多一个人、换一个助手
    members = [me, helper, { account: 'w00988888', name: '同事' }]; await refused(/包含其他成员/);
    members = [me, helper]; await refused(/这是我的小微助手/); // 同事退群后也要重新确认
    await phone.confirmAssistant({ groupId: 'g1', account: 'welinkhelper' });
    members = [me, { account: 'welinkhelper2', name: '小微助手' }]; await refused(/这是我的小微助手/);
    // 换登录账号：确认与旧结果都作废
    members = [me, helper]; await phone.confirmAssistant({ groupId: 'g1', account: 'welinkhelper' });
    assert.equal((await phone.checkGroup('g1')).ok, true);
    uid = 'u00200002'; members = [{ account: uid, name: '本人' }, helper];
    assert.equal(phone.status().groupCheck, null);
    await refused(/这是我的小微助手/);
    uid = 'u00100001'; members = [me, helper];
    await refused(/这是我的小微助手/); // 换号回来也要重新确认
    await phone.confirmAssistant({ groupId: 'g1', account: 'welinkhelper' });
    // 「额外属于我的账号」填成同事的号：回传仍不把同事当本人
    a.write('settings.json', { phone: { ...a.settings().phone, extraIds: ['00988888'], extraIdsOwner: uid } });
    members = [me, { account: 'w00988888', name: '同事' }]; await refused(/包含其他成员/);
    members = [me, helper]; await phone.confirmAssistant({ groupId: 'g1', account: 'welinkhelper' });
    // 登录状态未确认：先核一次；核不出来就拒，不拿缓存账号顶替
    const real = uid; uid = ''; phone.me = async () => real; a.auth.check = async () => { uid = real; };
    assert.equal((await phone.checkGroup('g1')).ok, true);
    uid = ''; a.auth.check = async () => {};
    assert.equal((await phone.checkGroup('g1')).ok, false); uid = real;
    assert.equal((await send()).ok, true); // 掉线不算成员变化，确认还在
    // 换群再换回来：要重新确认
    a.setSettings({ phone: { groupId: 'g2' } }); a.setSettings({ phone: { groupId: 'g1' } });
    await refused(/这是我的小微助手/);
    // 旧版按人数记下的「成员没问题」不再显示
    for (const old of [{ ok: true }, { ok: true, selfOnly: false }, { ok: true, selfOnly: true }]) { phone.save({ groupCheck: { groupId: 'g1', note: '旧', ...old } }); assert.equal(phone.status().groupCheck, null); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
