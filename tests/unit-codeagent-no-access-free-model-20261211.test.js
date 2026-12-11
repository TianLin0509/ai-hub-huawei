'use strict';
// 没有 CodeAgent 权限时就地改用免费模型（2026-12-11，计划外第 1 项；WeLink 5 人反馈「每次都提示申请 CodeAgent 权限」）：
// CodeAgent 会话一问就被拒（账号没有模型权限 / 部门管控外部模型）→ 状态行一句人话 +「改用免费模型」按钮，申请权限降为补充；
// 有权限、普通失败 → 不显示按钮，状态行照旧。
const test = require('node:test');
const assert = require('node:assert/strict');
const { findScreenErrors, describeScreenError, NO_ACCESS_LINE, POLICY_LINE } = require('../core/codeagent-screen-error');
const { classifyCodeAgentError, classifyModelRevocation } = require('../core/codeagent-model-revoked');
const { matchKnownIssue } = require('../core/known-issues');
const { deriveSessionRuntimeStatus } = require('../renderer/session-runtime-status');
const { buildComposerStatusModel } = require('../core/session-status-summary');

const company = require('../core/distribution').target === 'company';
// 用户截图里的 CodeAgent 原话（12-09）：「申请开通 CodeAgent CLI 模型访问权限」。
const NO_ACCESS_SCREEN = ['  ✗ SessionRequestError', '  当前账号未开通模型权限，请申请开通 CodeAgent CLI 模型访问权限。', ''];
// 2026-11-17 真实样本：部门管控外部模型。
const POLICY_SCREEN = ['  ✗ SessionRequestError', '  部门已启用外部模型管控，外部模型不可用。请联系部门管理员关闭管控，或申请开通内部模型。 [SessionRequestError_002]', ''];

test('无权限的 CodeAgent 报错被认成 codeagent-no-access，不走「点此换模型」', () => {
  const [e] = findScreenErrors(NO_ACCESS_SCREEN);
  assert.ok(e && e.noAccess, '认出无权限');
  assert.equal(e.modelRevoked, undefined, '换模型解决不了，不弹选模型');
  assert.equal(classifyModelRevocation('SessionRequestError 请申请开通 CodeAgent CLI 模型访问权限'), null);
  for (const t of ['Error: 你没有 CodeAgent 权限', '✗ CodeAgent access denied for this account']) {
    assert.ok(findScreenErrors([t, ''])[0]?.noAccess, t);
  }
  // 可信仓与模型被收回的旧分类不受影响
  assert.equal(classifyCodeAgentError('当前模型无权限：非可信仓目录禁止使用')?.kind, 'trusted-repo-required');
  assert.equal(classifyCodeAgentError('SessionRequestError 当前模型 GLM 可能已经升级或被调整了权限，请更换模型')?.kind, 'model-revoked');
});

test('普通回答提到 CodeAgent 权限不算报错', () => {
  assert.deepEqual(findScreenErrors(['没有 CodeAgent 权限的同事可以先用免费模型。', '申请开通 CodeAgent 权限要找部门负责人。']), []);
  assert.equal(classifyCodeAgentError('没有 CodeAgent 权限也能用', { role: 'assistant' }), null);
});

test('公司版提示：第一句是结论和出路，申请权限放后面当补充', () => {
  const [e] = findScreenErrors(NO_ACCESS_SCREEN);
  const text = describeScreenError(e, { free: true });
  assert.ok(text.startsWith(NO_ACCESS_LINE + '。'), text);
  assert.ok(text.indexOf('申请') > text.indexOf('CodeAgent 原话'), '申请权限只在原话之后');
  const policy = describeScreenError(findScreenErrors(POLICY_SCREEN)[0], { free: true });
  assert.ok(policy.startsWith(POLICY_LINE), policy);
  assert.match(policy, /外部模型管控/, '分身靠原话认出外部模型管控（core/avatar/trusted-cwd.js）');
  // 公开版没有免费模型：不说「可先用免费模型」
  assert.doesNotMatch(describeScreenError(e, { free: false }), /免费模型/);
  assert.doesNotMatch(describeScreenError(findScreenErrors(POLICY_SCREEN)[0], { free: false }), /免费模型/);
});

test('已知问题：两句提示都配「改用免费模型」主按钮，申请权限不是按钮', () => {
  for (const screen of [NO_ACCESS_SCREEN, POLICY_SCREEN]) {
    const known = matchKnownIssue({ area: 'codeagent', details: describeScreenError(findScreenErrors(screen)[0], { free: true }) });
    assert.equal(known?.id, 'codeagent-session-no-access');
    assert.equal(known.action.act, 'known:use-free-model');
    assert.ok(!known.more.some(a => /申请/.test(a.label)));
  }
  // 普通 CodeAgent 报错不命中
  assert.notEqual(matchKnownIssue({ area: 'codeagent', details: 'CodeAgent 报错（SessionRequestError）：工具配置失败 这一轮没有发到模型，请按提示处理后再发。' })?.id, 'codeagent-session-no-access');
});

const AT = 1795740000000;
function failedSession(message) {
  return {
    id: 's1', kind: 'codeagent', agentRuntime: 'pty', status: 'running',
    runtimeTruth: { state: 'failed', source: 'codex-task-complete-error', confidence: 'authoritative', observedAt: AT, completedAt: AT, evidence: message },
    lastError: message,
    lastFailure: { kind: 'turn-failed', at: AT, message, tail: [] },
  };
}
const model = (session, options = {}) => buildComposerStatusModel(session, { now: AT + 5000, runtime: deriveSessionRuntimeStatus(session, { now: AT + 5000 }), ...options });

test('状态行：无权限失败 → 一句人话 +「改用免费模型」；普通失败 / 有权限正常会话 → 不显示按钮', { skip: !company && '公开版没有免费模型' }, () => {
  const noAccess = model(failedSession(describeScreenError(findScreenErrors(NO_ACCESS_SCREEN)[0], { free: true })));
  assert.equal(noAccess.text, NO_ACCESS_LINE);
  assert.equal(noAccess.failure.freeModel?.act, 'known:use-free-model');
  assert.match(noAccess.failure.message, /CodeAgent 原话/, '原话和申请说明仍在「详情」里');

  const ordinary = model(failedSession('CodeAgent 报错（SessionRequestError）：工具配置失败 这一轮没有发到模型，请按提示处理后再发。'));
  assert.equal(ordinary.text, '上一轮执行失败 · 可继续发送', '普通失败文案不变');
  assert.equal(ordinary.failure.freeModel, undefined);

  // 有权限、上一轮正常答完：没有失败提示，也没有按钮
  const ok = { id: 's2', kind: 'codeagent', agentRuntime: 'pty', status: 'running',
    runtimeTruth: { state: 'idle', source: 'turn-complete', confidence: 'authoritative', observedAt: AT, completedAt: AT } };
  const okModel = model(ok);
  assert.equal(okModel.failure, null);
  assert.match(okModel.text, /^已就绪/);

  // 设置里关掉失败提示：按钮也不出
  assert.equal(model(failedSession(NO_ACCESS_LINE + '。x'), { showFailNotice: false }).failure, null);
});

// ---- 复审返工（c7789f390）----
test('复审 P1-1：文件/工具权限错、单模型白名单、内部模型繁忙都不误判', () => {
  const notNoAccess = [
    'CodeAgent 目录访问权限错误 (EACCES)', '检查 CodeAgent 访问权限超时', 'CodeAgent 权限不足，无法写入 C:/Program Files/x',
    'CodeAgent access denied: cannot open .git/config', '当前模型 xxx 未开通，请申请 CodeAgent 高级模型白名单权限',
  ];
  for (const t of notNoAccess) {
    assert.notEqual(classifyCodeAgentError(t)?.kind, 'codeagent-no-access', t);
    assert.deepEqual(findScreenErrors([`Error: ${t}`, '']).filter(e => e.noAccess), [], t);
  }
  const busy = findScreenErrors(['✗ SessionRequestError', '内部模型服务繁忙，请稍后重试', '']);
  assert.doesNotMatch(describeScreenError(busy[0], { free: true }), /免费模型/, '只出现「内部模型」不算部门管控');
  // 粗筛补齐：独立错误行「未开通 CodeAgent 权限」也能认
  assert.ok(findScreenErrors(['Error: 未开通 CodeAgent 权限', ''])[0]?.noAccess);
});

test('复审 P0-1：卡片（serve）模式的 session.error 原文同样改写，卡片报错给「改用免费模型」', () => {
  const { describeNoAccessError } = require('../core/codeagent-screen-error');
  const text = describeNoAccessError('当前账号未开通模型权限，请申请开通 CodeAgent CLI 模型访问权限。', { free: true });
  assert.ok(text.startsWith(NO_ACCESS_LINE));
  assert.equal(describeNoAccessError('内部模型服务繁忙，请稍后重试', { free: true }), null);
  assert.equal(describeNoAccessError('工具调用失败', { free: true }), null);
  assert.equal(describeNoAccessError('部门已启用外部模型管控，外部模型不可用。', { free: false }), null, '公开版管控不改写');
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'core', 'codeagent-serve-client.js'), 'utf8');
  assert.match(src, /describeNoAccessError\(raw/, 'serve 客户端收 session.error 时调用');
  const help = require('../renderer/turn-error-help');
  const info = help.classifyError(text);
  assert.equal(info?.kind, 'codeagent-no-access');
  assert.equal(info.title, NO_ACCESS_LINE);
  const html = help.renderHelp(info, s => String(s), { askHub: false });
  assert.match(html, /data-hub-err-act="known:use-free-model"/);
  assert.match(html, /data-free-prefer="dsh"/);
  assert.equal(help.classifyError('普通回答：你的账号权限没问题。'), null);
});

test('复审 P1-2：失败原因行在提示关掉或换新失败时收掉（不在提前 return 之后）', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const fn = src.slice(src.indexOf('function paintFailNotice('), src.indexOf('function paintFailNotice(') + 1200);
  assert.ok(fn.indexOf(".hub-free-model-fail')?.remove()") < fn.indexOf('if (!failure) { collapseFailDetail();'), '清理在 !failure 提前返回之前');
});

test('复审 P2-1（2026-12-11 起按免费线推荐外壳 FREE_LINE_PREFERRED）：推荐的装了用它；只装了另一个就用另一个；都没装就装推荐的那个', async () => {
  const { useFreeModel } = require('../renderer/use-free-model');
  const [first, second] = require('../renderer/launch-free-shell-hint').preferredOrder();
  const KIND = { dsh: 'deepseek-acp', claude: 'claude' };
  const mk = ({ dsh = false, claude = false } = {}) => {
    const calls = [];
    return { calls, on() {}, removeListener() {}, invoke: async (ch, arg) => {
      calls.push([ch, arg]);
      if (ch === 'api-gateway:get') return { gateway: { keySet: true, enabled: true, model: 'free-flash' } };
      if (ch === 'cli-tools:state') return { available: true, installed: { dsh, claude } };
      if (ch === 'community:setup') return { providers: [] };
      if (ch === 'harness:peek-all') return {};
      return { ok: true };
    } };
  };
  const timers = { setIntervalFn: () => 0, clearIntervalFn: () => {} };
  const a = mk({ dsh: true, claude: true });
  const ra = await useFreeModel({ ipcRenderer: a, preferDsh: true, timers });
  assert.equal(ra.kind, KIND[first]);
  assert.deepEqual(a.calls.find(c => c[0] === 'company-api:save')[1], { kind: KIND[first], backend: 'gateway', model: 'free-flash' });
  assert.ok(!a.calls.some(c => c[0] === 'cli-tools:install'));
  const b = mk({ [second]: true });
  assert.equal((await useFreeModel({ ipcRenderer: b, preferDsh: true, timers })).kind, KIND[second]);
  assert.ok(!b.calls.some(c => c[0] === 'cli-tools:install'));
  const c = mk();
  assert.equal((await useFreeModel({ ipcRenderer: c, preferDsh: true, timers })).kind, KIND[first]);
  assert.deepEqual(c.calls.find(x => x[0] === 'cli-tools:install')[1], { id: first });
});
