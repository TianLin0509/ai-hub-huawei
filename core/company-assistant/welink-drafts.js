'use strict';
// AI 助理「WeLink 待审发送卡」状态管理、审核发送与审计日志（2026-12-22）。
// 规则：
//   1. Agent 通过 MCP 工具 welink_draft_send 只能创建待审草稿卡，绝不直接调用 welink-cli 外发；
//   2. 真正发送只能由主窗口主页面（MAIN_FRAME_ONLY）经用户亲手点「确认发送」触发；
//   3. 群聊发送必须勾选风险确认（ackGroupRisk === true）；
//   4. 附件仅允许两类来源：本次会话工作目录新生成文件（session-generated）或用户在卡片里经系统文件框亲手挑选的文件（user-picked）；
//   5. 发送前二次核对账号未切换、文件未被篡改，按「文字 → 附件 1 → 附件 2…」串行发送，中途失败可「仅重试未发附件」不重复发送已成功部分。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const welink = require('./welink');
const welinkAccount = require('./welink-account');
const sendMedia = require('./welink-send-media');
const { cliText } = require('../avatar/rules');

const STORE_FILE = 'welink-drafts.json';
const AUDIT_FILE = 'welink-send-audit.jsonl';
const KEEP_DRAFTS = 60;
const TEXT_MAX = 2000;

const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

function cleanTargetId(v) {
  const s = String(v ?? '').trim();
  if (!s || s.length > 120 || /[\r\n\0\t]/.test(s)) return '';
  return s;
}

class WelinkDraftStore {
  constructor(assistant, deps = {}) {
    this.a = assistant;
    this.deps = deps;
    this.now = assistant.now || (() => Date.now());
    this.sending = new Set();
    this.sendStep = new Map();
    // 写盘失败时保留内存已发进度，防存储恢复后重复发送已发出内容。
    this.unpersistedProgress = new Map();
  }

  mergeActiveMessageIds(draft, extraIds = []) {
    const recalled = new Set(Array.isArray(draft?.recalledMessageIds) ? draft.recalledMessageIds.filter(Boolean) : []);
    return [...new Set([...(Array.isArray(draft?.messageIds) ? draft.messageIds : []), ...(extraIds || [])].filter(id => id && !recalled.has(id)))];
  }

  reconcileUnpersisted(draftId = '', { strict = false } = {}) {
    const ids = draftId ? (this.unpersistedProgress.has(draftId) ? [draftId] : []) : [...this.unpersistedProgress.keys()];
    if (!ids.length) return true;
    try {
      const list = this.readList();
      let changed = false;
      let missing = false;
      for (const id of ids) {
        const snap = this.unpersistedProgress.get(id);
        const idx = list.findIndex(d => d && d.id === id);
        if (idx >= 0 && snap) {
          list[idx] = { ...list[idx], ...snap };
          changed = true;
        } else if (snap) {
          // 存储暂时不可读时 readList 返回空数组，不能清掉内存进度，否则恢复后会丢进度重发。
          missing = true;
        }
      }
      if (missing) {
        if (strict) throw new Error('存储暂时不可读，未能补写上一次发送进度');
        return false;
      }
      if (changed) this.saveList(list);
      for (const id of ids) this.unpersistedProgress.delete(id);
      return true;
    } catch (e) {
      if (strict) {
        throw new Error(`上一次发送进度尚未成功写入磁盘（${sendMedia.sanitizeMediaError(e?.message || '写盘失败', 80)}），为防重复发送已禁止重试；请先清理磁盘或检查权限，并在 WeLink 中核对已发消息`);
      }
      return false;
    }
  }

  readList() {
    const raw = this.a.read(STORE_FILE, []);
    return Array.isArray(raw) ? raw : [];
  }

  saveList(list) {
    // 绝不把 base64 预览缩略图写入磁盘文件，避免 welink-drafts.json 膨胀；渲染层由内存 LRU 按需生成。
    const stripped = list.slice(-KEEP_DRAFTS).map(d => {
      if (!d || typeof d !== 'object') return d;
      if (!Array.isArray(d.attachments) || !d.attachments.some(a => a && a.previewDataUrl)) return d;
      return { ...d, attachments: d.attachments.map(sendMedia.stripPreview) };
    });
    this.a.write(STORE_FILE, stripped);
  }

  currentVerifiedUid() {
    const uid = typeof this.a.currentUid === 'function' ? String(this.a.currentUid() || '').trim() : '';
    return uid;
  }

  assertDraftOwner(draft, actionLabel = '操作') {
    const curUid = this.currentVerifiedUid();
    if (!curUid) {
      throw new Error(`当前未确认 WeLink 登录账号，无法${actionLabel}这条发送草稿，请先扫码登录 WeLink`);
    }
    if (!draft.ownerUid || !welinkAccount.same(draft.ownerUid, curUid)) {
      throw new Error(`WeLink 登录账号已改变，不能${actionLabel}旧账号名下的发送草稿`);
    }
    return curUid;
  }

  audit(entry) {
    try {
      if (!this.a.dir) return;
      fs.mkdirSync(this.a.dir, { recursive: true });
      const row = { at: this.now(), ...entry };
      fs.appendFileSync(path.join(this.a.dir, AUDIT_FILE), JSON.stringify(row) + '\n', 'utf8');
    } catch { /* 审计写盘失败不阻断已发生的发送收尾 */ }
  }

  resolveKnownTargetName(targetType, targetId, fallbackName = '') {
    const cleanFallback = short(fallbackName, 60);
    try {
      const snap = this.a.snapshot?.();
      const convs = Array.isArray(snap?.conversations) ? snap.conversations : [];
      const hit = convs.find(c => String(c.id || '') === targetId && Boolean(c.group) === (targetType === 'group'));
      if (hit?.name && hit.name !== targetId) return short(hit.name, 60);
    } catch { /* 快照不可读时沿用传入显示名 */ }
    return cleanFallback || targetId;
  }

  toClient(draft) {
    if (!draft || typeof draft !== 'object') return null;
    const liveStep = this.sendStep.get(draft.id) || null;
    const activePreview = draft.status === 'pending' || draft.status === 'partial';
    const atts = Array.isArray(draft.attachments)
      ? draft.attachments.map(a => sendMedia.toClientAttachment(a, { includePreview: activePreview, fsModule: this.deps.fsModule || fs })).filter(Boolean)
      : [];
    const remainingIds = Array.isArray(draft.messageIds) ? draft.messageIds.filter(Boolean) : [];
    return {
      id: String(draft.id || ''),
      chatId: String(draft.chatId || ''),
      targetType: draft.targetType === 'group' ? 'group' : 'user',
      targetId: String(draft.targetId || ''),
      targetName: String(draft.targetName || draft.targetId || ''),
      text: String(draft.text || ''),
      attachments: atts,
      rejectedAttachments: Array.isArray(draft.rejectedAttachments) ? draft.rejectedAttachments : [],
      status: String(draft.status || 'pending'),
      sending: this.sending.has(draft.id),
      sendStep: liveStep,
      sendProgress: draft.sendProgress ? {
        textSent: !!draft.sendProgress.textSent,
        lastError: String(draft.sendProgress.lastError || ''),
      } : null,
      groupRiskRequired: draft.targetType === 'group',
      canRecall: (draft.status === 'sent' || draft.status === 'partial') && remainingIds.length > 0,
      createdAt: Number(draft.createdAt) || 0,
      sentAt: Number(draft.sentAt) || 0,
      lastError: String(draft.lastError || ''),
    };
  }

  listClient() {
    this.reconcileUnpersisted();
    const curUid = this.currentVerifiedUid();
    if (!curUid) return [];
    return this.readList()
      .map(d => (d && this.unpersistedProgress.has(d.id) ? { ...d, ...this.unpersistedProgress.get(d.id) } : d))
      .filter(d => d && d.ownerUid && welinkAccount.same(d.ownerUid, curUid))
      .map(d => this.toClient(d))
      .filter(Boolean);
  }

  find(draftId) {
    const id = String(draftId || '').trim();
    this.reconcileUnpersisted(id);
    const list = this.readList();
    const idx = list.findIndex(d => d && d.id === id);
    if (idx < 0) throw new Error('找不到这条待审发送草稿，可能已清理或取消');
    const pending = this.unpersistedProgress.get(id);
    if (pending) list[idx] = { ...list[idx], ...pending };
    return { list, idx, draft: list[idx] };
  }

  // MCP 工具 welink_draft_send 调用：只建待审草稿，绝不外发。
  createDraft(args = {}, ctx = {}) {
    const ownerUid = this.currentVerifiedUid();
    if (!ownerUid) throw new Error('当前未确认 WeLink 登录账号，请先在助理页完成 WeLink 扫码登录后再起草发送');
    const targetType = args.targetType === 'group' ? 'group' : args.targetType === 'user' ? 'user' : '';
    if (!targetType) throw new Error('targetType 必须是 user（私聊）或 group（群聊）');
    const targetId = cleanTargetId(args.targetId);
    if (!targetId) throw new Error('缺少有效的收件人账号（targetId）或群号');
    const text = String(args.text ?? '').trim();
    if (text.length > TEXT_MAX) throw new Error(`发送正文超过 ${TEXT_MAX} 字，请精简后再起草`);

    const rawAtts = Array.isArray(args.attachments) ? args.attachments : [];
    if (rawAtts.length > sendMedia.MAX_ATTACHMENTS_PER_DRAFT) {
      throw new Error(`单条草稿最多附带 ${sendMedia.MAX_ATTACHMENTS_PER_DRAFT} 个附件`);
    }

    const attachments = [];
    const rejectedAttachments = [];
    const seen = new Set();
    const norm = p => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
    for (const item of rawAtts) {
      const p = typeof item === 'string' ? item : String(item?.path || '');
      const kind = typeof item === 'object' && item?.kind ? String(item.kind) : 'auto';
      if (!p.trim()) continue;
      try {
        const att = sendMedia.inspectAttachment(p, {
          origin: 'session-generated',
          kind,
          allowedDirs: ctx.allowedDirs || [],
          excludedDirs: ctx.excludedDirs || [],
          sessionStartedAt: ctx.sessionStartedAt || 0,
          withPreview: false,
          fsModule: this.deps.fsModule || fs,
        });
        if (seen.has(norm(att.path))) continue;
        seen.add(norm(att.path));
        attachments.push(sendMedia.stripPreview(att));
      } catch (err) {
        rejectedAttachments.push({
          name: path.basename(p.trim()) || p.trim(),
          reason: sendMedia.sanitizeMediaError(err?.message || '附件校验未通过', 140),
        });
      }
    }

    if (!text && !attachments.length) {
      const detail = rejectedAttachments.length
        ? `；被拒绝的附件：${rejectedAttachments.map(r => `${r.name}（${r.reason}）`).join('；')}`
        : '';
      throw new Error(`草稿里既没有正文也没有通过校验的附件，未能创建待审发送卡${detail}`);
    }

    const targetName = this.resolveKnownTargetName(targetType, targetId, args.targetName);
    const draft = {
      id: 'wld_' + crypto.randomUUID(),
      chatId: String(ctx.chatId || ''),
      ownerUid,
      targetType,
      targetId,
      targetName,
      text,
      attachments,
      rejectedAttachments,
      status: 'pending',
      messageIds: [],
      createdAt: this.now(),
      sentAt: 0,
      lastError: '',
    };

    const list = this.readList();
    list.push(draft);
    this.saveList(list);
    this.audit({
      op: 'draft-create',
      draftId: draft.id,
      ownerUid: draft.ownerUid,
      targetType,
      targetId,
      textLen: text.length,
      attachmentCount: attachments.length,
      rejectedCount: rejectedAttachments.length,
    });
    this.a.changed?.();
    return {
      ok: true,
      draftId: draft.id,
      status: 'pending',
      targetType,
      targetId,
      targetName,
      attachmentCount: attachments.length,
      warnings: attachments.map(a => a.warning).filter(Boolean),
      rejectedAttachments,
      note: '已生成「WeLink 待审发送卡」，尚未发送。请告知用户核对收件人/群、正文和附件预览后，在卡片上亲手点击「确认发送」。',
    };
  }

  updateText(draftId, text) {
    const { list, idx, draft } = this.find(draftId);
    this.assertDraftOwner(draft, '修改');
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，暂时不能修改正文');
    if (draft.status !== 'pending') throw new Error('这条草稿已进入发送或已结束，不能再修改正文');
    const body = String(text ?? '');
    if (body.trim().length > TEXT_MAX) throw new Error(`正文不能超过 ${TEXT_MAX} 字`);
    list[idx] = { ...draft, text: body };
    this.saveList(list);
    this.a.changed?.();
    return { ok: true, draft: this.toClient(list[idx]) };
  }

  addPickedAttachments(draftId, filePaths) {
    const { list, idx, draft } = this.find(draftId);
    this.assertDraftOwner(draft, '添加附件到');
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，暂时不能添加附件');
    if (!['pending', 'partial'].includes(draft.status)) throw new Error('这条草稿已结束，不能再添加附件');
    const paths = (Array.isArray(filePaths) ? filePaths : [filePaths]).map(p => String(p || '').trim()).filter(Boolean);
    if (!paths.length) return { ok: true, added: [], warnings: [], draft: this.toClient(draft) };
    const existing = Array.isArray(draft.attachments) ? draft.attachments : [];
    if (existing.length + paths.length > sendMedia.MAX_ATTACHMENTS_PER_DRAFT) {
      throw new Error(`单条草稿最多添加 ${sendMedia.MAX_ATTACHMENTS_PER_DRAFT} 个附件（当前已有 ${existing.length} 个）`);
    }
    const norm = p => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
    const seen = new Set(existing.map(x => norm(x.path)));
    const added = [], warnings = [];
    for (const p of paths) {
      const att = sendMedia.inspectAttachment(p, { origin: 'user-picked', kind: 'auto', withPreview: false, fsModule: this.deps.fsModule || fs });
      if (seen.has(norm(att.path))) continue;
      seen.add(norm(att.path));
      added.push(sendMedia.stripPreview(att));
      if (att.warning) warnings.push(att.warning);
    }
    list[idx] = { ...draft, attachments: [...existing, ...added].slice(0, sendMedia.MAX_ATTACHMENTS_PER_DRAFT), lastError: '' };
    this.saveList(list);
    this.a.changed?.();
    return { ok: true, added: added.map(a => sendMedia.toClientAttachment(a, { includePreview: true, fsModule: this.deps.fsModule || fs })), warnings, draft: this.toClient(list[idx]) };
  }

  removeAttachment(draftId, attachmentId) {
    const { list, idx, draft } = this.find(draftId);
    this.assertDraftOwner(draft, '编辑');
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，暂时不能移除附件');
    if (!['pending', 'partial'].includes(draft.status)) throw new Error('这条草稿已结束');
    const att = (draft.attachments || []).find(a => a.id === attachmentId);
    if (!att) return { ok: true, draft: this.toClient(draft) };
    if (att.sent) throw new Error('这个附件已经发出，不能移除');
    list[idx] = { ...draft, attachments: (draft.attachments || []).filter(a => a.id !== attachmentId) };
    this.saveList(list);
    this.a.changed?.();
    return { ok: true, draft: this.toClient(list[idx]) };
  }

  toggleAttachmentKind(draftId, attachmentId, nextKind) {
    const { list, idx, draft } = this.find(draftId);
    this.assertDraftOwner(draft, '修改');
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，暂时不能修改发送方式');
    if (!['pending', 'partial'].includes(draft.status)) throw new Error('这条草稿已结束');
    const att = (draft.attachments || []).find(a => a.id === attachmentId);
    if (!att) throw new Error('找不到这个附件');
    if (att.sent) throw new Error('这个附件已经发出，不能修改发送方式');
    const updated = sendMedia.toggleAttachmentKindValidated(att, nextKind, { fsModule: this.deps.fsModule || fs });
    list[idx] = { ...draft, attachments: (draft.attachments || []).map(a => (a.id === attachmentId ? updated : a)) };
    this.saveList(list);
    this.a.changed?.();
    return { ok: true, attachment: sendMedia.toClientAttachment(updated, { includePreview: true, fsModule: this.deps.fsModule || fs }), draft: this.toClient(list[idx]) };
  }

  attachmentFilePath(draftId, attachmentId) {
    const { draft } = this.find(draftId);
    this.assertDraftOwner(draft, '查看');
    const att = (draft.attachments || []).find(a => a.id === attachmentId);
    if (!att || !att.path) throw new Error('找不到这个附件');
    if (!fs.existsSync(att.path)) throw new Error(`文件「${att.name}」已不存在`);
    return att.path;
  }

  cancelDraft(draftId) {
    const { list, idx, draft } = this.find(draftId);
    this.assertDraftOwner(draft, '取消');
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，请等待当前步骤结束');
    if (draft.status === 'sent' || draft.status === 'recalled') throw new Error('这条草稿已经发送，不能取消');
    list[idx] = { ...draft, status: 'cancelled' };
    this.saveList(list);
    this.audit({ op: 'draft-cancel', draftId: draft.id, targetType: draft.targetType, targetId: draft.targetId });
    this.a.changed?.();
    return { ok: true, draft: this.toClient(list[idx]) };
  }

  async sendDraft({ draftId, text, ackGroupRisk = false } = {}) {
    const { draft } = this.find(draftId);
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，请稍等');
    if (!['pending', 'partial'].includes(draft.status)) throw new Error('这条草稿已经处理过了');

    const prevProg = draft.sendProgress || {};
    const body = prevProg.textSent ? String(draft.text || '').trim() : String(text !== undefined ? text : draft.text || '').trim();
    const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
    const unsentAtts = attachments.filter(a => !a.sent);
    if (!body && !unsentAtts.length && !prevProg.textSent) throw new Error('正文和附件都是空的，无法发送');
    if (body.length > TEXT_MAX) throw new Error(`正文超过 ${TEXT_MAX} 字，请精简后再发`);

    if (draft.targetType === 'group' && ackGroupRisk !== true) {
      return { ok: false, needGroupAck: true, error: '发到群聊前，请先勾选「我已确认群名与收件范围，同意发到此群」' };
    }

    // 登录与账号一致性核对（严格：身份未知或旧号草稿一律拒发）
    const authSt = this.a.auth?.status?.();
    if (authSt && ['signed-out', 'account-mismatch', 'needs-scan', 'missing'].includes(authSt.state)) {
      throw new Error(authSt.state === 'account-mismatch'
        ? 'WeLink 命令行与桌面端账号不一致，请先在助理页点「重新登录」后再发'
        : 'WeLink 尚未登录，请先扫码登录后再发送');
    }
    const curUid = this.assertDraftOwner(draft, '发送');
    this.reconcileUnpersisted(draft.id, { strict: true });

    this.sending.add(draft.id);
    try {
      // 先把最新编辑的正文写回草稿（放进 try 块内，确保任何写盘异常都能在 finally 释放发送锁）
      if (!prevProg.textSent && text !== undefined) {
        const { list, idx, draft: cur } = this.find(draft.id);
        list[idx] = { ...cur, text: body, lastError: '' };
        this.saveList(list);
      }
      this.a.changed?.();

      const pkg = await sendMedia.sendWelinkPackage({
        welinkRun: (args, opts) => this.a.welink(args, { ...opts, expectUid: draft.ownerUid }),
        cli: typeof this.a.cli === 'function' ? this.a.cli() : '',
        target: { group: draft.targetType === 'group', id: draft.targetId },
        text: body ? cliText(body) : '',
        textSent: !!prevProg.textSent,
        textMessageId: prevProg.textMessageId || '',
        attachments,
        priority: 'user',
        fsModule: this.deps.fsModule || fs,
        beforeRun: () => {
          const liveUid = this.currentVerifiedUid();
          if (!liveUid || !draft.ownerUid || !welinkAccount.same(draft.ownerUid, liveUid)) {
            throw new Error('发送期间 WeLink 账号改变或掉线，已中止后续发送');
          }
        },
        // 分步持久化：每发完文字或单个附件立刻写盘；读写任一失败时先在内存记下已发进度再抛错，由 sendWelinkPackage 立刻停发防重复。
        onProgress: prog => {
          const fallbackIds = this.mergeActiveMessageIds(draft, prog.messageIds);
          try {
            const { list, idx, draft: cur } = this.find(draft.id);
            const mergedIds = this.mergeActiveMessageIds(cur, prog.messageIds);
            const nextDraft = {
              ...cur,
              status: 'partial',
              attachments: prog.attachments,
              messageIds: mergedIds,
              sendProgress: { textSent: prog.textSent, textMessageId: prog.textMessageId, lastError: '' },
            };
            list[idx] = nextDraft;
            this.saveList(list);
            this.unpersistedProgress.delete(draft.id);
            this.a.changed?.();
          } catch (saveErr) {
            const cleanSaveErr = sendMedia.sanitizeMediaError(saveErr?.message || '进度落盘失败', 160);
            this.unpersistedProgress.set(draft.id, {
              status: 'partial',
              attachments: prog.attachments,
              messageIds: fallbackIds,
              sendProgress: {
                textSent: prog.textSent,
                textMessageId: prog.textMessageId,
                failedAt: this.now(),
                lastError: cleanSaveErr,
              },
              lastError: cleanSaveErr,
            });
            throw saveErr;
          }
        },
        onStep: step => { this.sendStep.set(draft.id, step); this.a.changed?.(); },
      });

      let found = null;
      try { found = this.find(draft.id); } catch { found = null; }
      const list = found?.list || null;
      const idx = found ? found.idx : -1;
      const latest = found?.draft || draft;
      if (!pkg.ok) {
        const cleanErr = sendMedia.sanitizeMediaError(pkg.error || '发送失败', 160);
        if (pkg.partial) {
          const mergedIds = this.mergeActiveMessageIds(latest, pkg.messageIds);
          const nextState = {
            ...latest,
            status: 'partial',
            attachments: pkg.attachments,
            messageIds: mergedIds,
            sendProgress: { textSent: pkg.textSent, textMessageId: pkg.textMessageId, failedAt: this.now(), lastError: cleanErr },
            lastError: cleanErr,
          };
          let savedOk = false;
          if (list && idx >= 0) {
            try {
              list[idx] = nextState;
              this.saveList(list);
              this.unpersistedProgress.delete(draft.id);
              savedOk = true;
            } catch { savedOk = false; }
          }
          if (!savedOk) {
            this.unpersistedProgress.set(draft.id, {
              status: 'partial',
              attachments: pkg.attachments,
              messageIds: mergedIds,
              sendProgress: nextState.sendProgress,
              lastError: cleanErr,
            });
          }
          try {
            this.audit({
              op: 'draft-send',
              draftId: draft.id,
              ownerUid: curUid,
              targetType: draft.targetType,
              targetId: draft.targetId,
              textLen: body.length,
              attachmentCount: pkg.attachments.length,
              attachmentSentCount: pkg.attachments.filter(a => a.sent).length,
              ok: false,
              partial: true,
              persistFailed: !!pkg.persistFailed || !savedOk,
              error: short(cleanErr, 120),
            });
          } catch { /* 写盘异常时不掩盖已发进度返回 */ }
          this.a.changed?.();
          return {
            ok: false,
            partial: true,
            persistFailed: !!pkg.persistFailed || !savedOk,
            error: (pkg.persistFailed || !savedOk)
              ? cleanErr
              : `部分内容已发出，附件发送失败：${cleanErr}（可点「仅重试未发附件」继续，不会重复发已发内容）`,
            draft: this.toClient(nextState),
          };
        }
        if (list && idx >= 0) {
          try { list[idx] = { ...latest, lastError: cleanErr }; this.saveList(list); } catch { /* ignore */ }
        }
        this.a.changed?.();
        throw new Error(cleanErr);
      }

      const sentAt = this.now();
      const mergedIds = this.mergeActiveMessageIds(latest, pkg.messageIds);
      const sentDraft = {
        ...latest,
        status: 'sent',
        sentAt,
        attachments: pkg.attachments,
        messageIds: mergedIds,
        sendProgress: null,
        lastError: '',
      };
      try {
        if (!list || idx < 0) throw new Error('草稿存储暂时不可读');
        list[idx] = sentDraft;
        this.saveList(list);
        this.unpersistedProgress.delete(draft.id);
      } catch (saveErr) {
        const cleanSaveErr = sendMedia.sanitizeMediaError(saveErr?.message || '写盘失败', 120);
        this.unpersistedProgress.set(draft.id, {
          status: 'sent',
          sentAt,
          attachments: pkg.attachments,
          messageIds: mergedIds,
          sendProgress: null,
          lastError: `内容已全部发出，但保存状态失败（${cleanSaveErr}），切勿重复发送`,
        });
        this.a.changed?.();
        return {
          ok: false,
          partial: true,
          persistFailed: true,
          error: `内容已全部发出，但保存状态失败（${cleanSaveErr}），请到 WeLink 确认，切勿重复发送`,
          draft: this.toClient({ ...sentDraft, lastError: `内容已全部发出，但保存状态失败（${cleanSaveErr}），切勿重复发送` }),
        };
      }
      this.audit({
        op: 'draft-send',
        draftId: draft.id,
        ownerUid: curUid,
        targetType: draft.targetType,
        targetId: draft.targetId,
        textLen: body.length,
        attachmentCount: pkg.attachments.length,
        attachmentKinds: pkg.attachments.map(a => a.kind),
        attachmentBytes: pkg.attachments.reduce((s, a) => s + (a.size || 0), 0),
        ok: true,
        partial: false,
      });
      this.a.changed?.();
      return {
        ok: true,
        canRecall: mergedIds.length > 0,
        attachmentsSent: pkg.attachments.length,
        draft: this.toClient(list[idx]),
      };
    } catch (err) {
      const cleanErr = sendMedia.sanitizeMediaError(err?.message || '发送失败', 160);
      try {
        const { list, idx, draft: latest } = this.find(draft.id);
        if (latest.status === 'pending' || latest.status === 'partial') {
          list[idx] = { ...latest, lastError: cleanErr };
          this.saveList(list);
        }
      } catch { /* ignore */ }
      try {
        this.audit({
          op: 'draft-send',
          draftId: draft.id,
          ownerUid: curUid,
          targetType: draft.targetType,
          targetId: draft.targetId,
          ok: false,
          partial: false,
          error: short(cleanErr, 120),
        });
      } catch { /* ignore */ }
      this.a.changed?.();
      throw err;
    } finally {
      this.sending.delete(draft.id);
      this.sendStep.delete(draft.id);
      this.a.changed?.();
    }
  }

  async recallDraft(draftId) {
    const { draft } = this.find(draftId);
    this.assertDraftOwner(draft, '撤回');
    if (this.sending.has(draft.id)) throw new Error('这条草稿正在发送，请等待当前步骤结束后再撤回');
    if (!['sent', 'partial'].includes(draft.status)) throw new Error('这条草稿没有已发出的消息可撤回');
    const ids = Array.isArray(draft.messageIds) ? draft.messageIds.filter(Boolean) : [];
    if (!ids.length) throw new Error('WeLink 未返回消息编号，请到 WeLink 客户端手动撤回');
    const remainingIds = [];
    const recalledIds = [];
    const failedReasons = [];
    for (const mid of ids) {
      const args = ['im', 'recall-message', draft.targetType === 'group' ? '--group-id' : '--user-account', draft.targetId, '--message-id', mid];
      try {
        const r = await this.a.welink(args, { recall: { conv: draft.targetId, messageId: mid }, expectUid: draft.ownerUid, timeoutMs: 30000, priority: 'user' });
        const chk = sendMedia.checkRecallReceipt(r);
        if (!chk.ok) {
          remainingIds.push(mid);
          failedReasons.push(chk.reason);
        } else {
          recalledIds.push(mid);
        }
      } catch (e) {
        remainingIds.push(mid);
        failedReasons.push(sendMedia.sanitizeMediaError(e?.message || '撤回失败', 100));
      }
    }
    const recalledCount = recalledIds.length;
    if (recalledCount === 0) throw new Error('撤回失败：' + (failedReasons[0] || '请到 WeLink 手动撤回'));
    const recalledSet = new Set(recalledIds);
    const { list, idx, draft: latest } = this.find(draftId);
    const allRecalled = remainingIds.length === 0;
    const prevRecalled = Array.isArray(latest.recalledMessageIds) ? latest.recalledMessageIds : [];
    const cleanedAtts = Array.isArray(latest.attachments)
      ? latest.attachments.map(a => (a && a.messageId && recalledSet.has(a.messageId) ? { ...a, messageId: '', recalled: true } : a))
      : [];
    const cleanedProg = latest.sendProgress
      ? { ...latest.sendProgress, textMessageId: recalledSet.has(latest.sendProgress.textMessageId) ? '' : (latest.sendProgress.textMessageId || '') }
      : null;
    list[idx] = {
      ...latest,
      attachments: cleanedAtts,
      sendProgress: allRecalled ? null : cleanedProg,
      messageIds: remainingIds,
      recalledMessageIds: [...new Set([...prevRecalled, ...recalledIds])],
      status: allRecalled ? 'recalled' : latest.status,
      lastError: allRecalled ? '' : `仍有 ${remainingIds.length}/${ids.length} 条未撤回（${failedReasons[0]}），可重试或到 WeLink 手动撤回`,
    };
    this.saveList(list);
    this.audit({ op: 'draft-recall', draftId: draft.id, targetType: draft.targetType, targetId: draft.targetId, total: ids.length, recalled: recalledCount, remaining: remainingIds.length });
    this.a.changed?.();
    if (!allRecalled) {
      return {
        ok: false,
        partialRecall: true,
        recalledCount,
        remainingCount: remainingIds.length,
        draft: this.toClient(list[idx]),
        warning: `已撤回 ${recalledCount}/${ids.length} 条，仍有 ${remainingIds.length} 条未撤回（${failedReasons[0]}），可再点「撤回」重试`,
      };
    }
    return { ok: true, recalledCount, remainingCount: 0, draft: this.toClient(list[idx]) };
  }
}

module.exports = { WelinkDraftStore, STORE_FILE, AUDIT_FILE };
