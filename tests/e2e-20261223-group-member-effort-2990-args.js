'use strict';
// #2990 群聊成员思考强度：夹具 CLI 启动参数抓取（trace jsonl），不连模型、不带任何真实账号令牌。
// 复用 tests/e2e-20261223-group-member-effort-2990-cdp.js 的隔离环境与部门 API 网关预置。
//
// 逐一建 Claude 成员并启动，抓取 HUB_MEMBER_TRACE_OUT/claude.jsonl 的真实命令行参数，验证四种情况：
//   1. 没改过思考强度（untouched）：
//      期望：--effort low（与改动前 47b981a87 基线一致）。
//      依据（47b981a87）：
//        - core/session-creation-defaults.js:11,23：COMPANY_API_DEFAULT_EFFORT = 'low'，companyApi=true 时默认档为 'low'；
//        - renderer/workspace-controller.js：公司版 launchEffort=false，resolveSessionTuning 回落 fallbackEffort='low' 并经 buildSessionTuningOpts 传 effort:'low'；
//        - core/session-manager.js:3067-3069：即使省略 opts.effort，COMPANY_CLI 下仍默认补 COMPANY_API_DEFAULT_EFFORT ('low')；
//        - core/session-manager.js:787-789（buildClaudePtyLaunch）-> claudeLaunchEffortPlan('low') -> core/claude-native-launch.js:86-88 拼出 --effort low。
//   2. 在成员卡里手动选「高」（manualHigh）：
//      期望：--effort high。
//      依据：applyFieldValues 写入 effort:'high' 与 effortExplicit:true；MODEL_NATIVE 在网关 catalog 声明直通 messages（route=native），
//            resolveSessionTuning 保留 high 并传入 session-manager 拼出 --effort high。
//   3. 再把同一成员切到不支持的线路（switchedUnsupported，转 chat 的 MODEL_CHAT）：
//      期望：--effort low（不带手动选的 high，回落默认 low）。
//      依据：MODEL_CHAT 在 claudeChatOnly 中（route=chat-manual），groupMemberEffortRoute 返回 supported=false，
//            resolveSessionTuning 回落 low 且不置 effortExplicit，_normalizeSlotSpec 同步清掉 effortExplicit。
//   4. 再把同一成员切回能选的模型（switchedBackSupported，切回 MODEL_NATIVE）：
//      期望：--effort low（保持默认 low，不自动恢复之前的 high）。
//      依据（代码实际行为）：
//        - renderer/meeting-create-modal.js:581 -> _normalizeSlotSpec(:282-283) + renderer/workspace-controller.js:662-670：
//          第 3 步切到不支持线路时，tuning.effortExplicit 为 false、tuning.effort 为 'low'，_normalizeSlotSpec 立即清除了 slot 上的 effortExplicit 并将 effort 重置为 'low'；
//        - renderer/member-detail-modal.js:197-204：在创建/加人模式（mode !== 'edit'）切到 type='note' 线路时同样主动 delete state.spec.effortExplicit 与 state.spec.effort。
//        因此切回支持模型后，effortExplicit 已不存在，界面与启动参数均保持默认 low，直到用户再次手动选择。
//
// 运行：node tests/e2e-20261223-group-member-effort-2990-args.js
// 产物目录：HUB_E2E_ARTIFACT_DIR（默认 artifacts/20261223-group-member-effort-2990）
const fs = require('node:fs');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const {
  MODEL_NATIVE,
  MODEL_CHAT,
  GW_NATIVE,
  GW_CHAT,
  UNSUPPORTED_TEXT,
  sleep,
  freePort,
  prepareIsolatedEffortEnv,
  readTraces,
  tokenizeArgs,
  extractFlagValue,
  createCdpHelpers,
} = require('./e2e-20261223-group-member-effort-2990-cdp');

function extractEffortTokens(entry) {
  const tokens = tokenizeArgs(entry);
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '--effort') {
      out.push('--effort');
      if (i + 1 < tokens.length) out.push(tokens[i + 1]);
    } else if (tokens[i].startsWith('--effort=')) {
      out.push(tokens[i]);
    }
  }
  return out.join(' ');
}

async function waitForNewClaudeTrace(tracesDir, beforeCount, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = readTraces(tracesDir, 'claude');
    if (lines.length > beforeCount) return lines.at(-1);
    await sleep(200);
  }
  throw new Error(`Timeout waiting for new claude trace (before=${beforeCount})`);
}

async function readGmdEffortState(cdp, ui) {
  await ui.ensureMoreExpanded();
  return cdp.eval(`(() => {
    const row = document.querySelector('#group-member-dialog [data-gmd-row="effort"]');
    const ctrl = row?.querySelector('[data-gmd-key="effort"]') || null;
    const note = row?.querySelector('[data-gmd-note="effort"]') || null;
    const value = !ctrl
      ? null
      : ctrl.tagName === 'SELECT'
        ? ctrl.value
        : (ctrl.querySelector('[aria-checked="true"]')?.dataset.gmdValue ?? null);
    return {
      model: document.querySelector('#group-member-dialog .gmd-model')?.value || '',
      controlKind: ctrl ? (ctrl.tagName === 'SELECT' ? 'select' : 'radiogroup') : note ? 'note' : 'missing',
      value,
      noteText: note ? note.textContent.trim() : null,
    };
  })()`);
}

async function pickGmdEffort(cdp, ui, value) {
  await ui.ensureMoreExpanded();
  const isSelect = await cdp.eval(`document.querySelector('#group-member-dialog [data-gmd-key="effort"]')?.tagName === 'SELECT'`);
  if (isSelect) {
    await ui.choose('#group-member-dialog [data-gmd-key="effort"]', value);
  } else {
    await ui.click(`#group-member-dialog [data-gmd-key="effort"] [data-gmd-value="${value}"]`);
  }
  await ui.until(`(() => {
    const c = document.querySelector('#group-member-dialog [data-gmd-key="effort"]');
    if (!c) return false;
    return c.tagName === 'SELECT'
      ? c.value === ${JSON.stringify(value)}
      : (c.querySelector('[aria-checked="true"]')?.dataset.gmdValue === ${JSON.stringify(value)});
  })()`, `effort selected: ${value}`, 8000);
  await sleep(150);
}

async function createMeetingAndCaptureClaude(cdp, ui, tracesDir, label) {
  const beforeMeetings = await cdp.eval(`require('electron').ipcRenderer.invoke('get-meetings').then(list => Array.isArray(list) ? list.length : 0)`);
  const beforeTraces = readTraces(tracesDir, 'claude').length;
  await ui.click('#meeting-create-modal .mcm-create');
  await ui.until(
    `require('electron').ipcRenderer.invoke('get-meetings').then(list => Array.isArray(list) && list.length > ${beforeMeetings})`,
    `meeting created (${label})`,
    60000
  );
  await ui.until(
    `(() => { const m = document.getElementById('meeting-create-modal'); return !m || getComputedStyle(m).display === 'none'; })()`,
    `create modal closed (${label})`,
    30000
  );
  const trace = await waitForNewClaudeTrace(tracesDir, beforeTraces, 45000);
  return {
    trace,
    effort: extractFlagValue(trace, '--effort'),
    effortArg: extractEffortTokens(trace),
    model: extractFlagValue(trace, '--model'),
    rawArgs: trace?.args || '',
  };
}

async function main() {
  const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261223-group-member-effort-2990');
  fs.mkdirSync(out, { recursive: true });
  const report = {
    ok: false,
    out,
    cases: {},
    failed: [],
  };

  const recordCase = (key, data) => {
    report.cases[key] = data;
    if (!data.passed) report.failed.push(key);
  };

  const edition = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'community-edition.json'), 'utf8'));
  if (edition.target !== 'company' || edition.features?.launchEffort !== false) {
    throw new Error(`Expected company edition with launchEffort=false, got target=${edition.target}, launchEffort=${edition.features?.launchEffort}`);
  }

  // 每种情况各起一个全新的隔离 Hub（全新数据目录）：建过一次群后界面状态会变，第二次进入不稳定（12-23 绿区首跑在情况 2 超时）。
  // 情况 3、4 在同一次成员弹窗里连续操作完成（先手选 high，再切线路），不依赖上一次建群留下的记忆。
  async function withHub(label, fn) {
    const fixture = await prepareIsolatedEffortEnv({ prefix: 'hub-2990-args-' + label + '-' });
    report.deadGateway = fixture.baseURL;
    let hub, cdp;
    try {
      hub = await launchIsolatedHub({ dataDir: fixture.data, port: await freePort(), label: '2990-effort-args-' + label,
        extraEnv: { ...fixture.env, CLAUDE_HUB_NO_EFFORT_MAX: '' } });
      cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
      const ui = createCdpHelpers(cdp);
      await ui.until('!!window.WorkspaceController && !!window.openMeetingCreateModal && !!window.WorkspaceController.memberLaunchFields', 'renderer ready', 45000);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await ui.openGroupPanel();
      await ui.ensureSlotCount(1, 'claude');
      await ui.configureSlot(0, { kind: 'claude', modelValue: GW_NATIVE, keepOpen: true });
      await fn({ ui, cdp, fixture });
    } catch (error) {
      report.errors = report.errors || {};
      report.errors[label] = error && error.stack ? error.stack : String(error);
    } finally {
      if (cdp) await cdp.close().catch(() => {});
      if (hub) { try { await gracefulQuit(hub); } catch (error) { report.teardownError = error && error.stack ? error.stack : String(error); } }
    }
  }

  try {
    // ── 情况 1：没改过思考强度（与 47b981a87 基线一致：--effort low） ──
    await withHub('case1', async ({ ui, cdp, fixture }) => {
      const st = await readGmdEffortState(cdp, ui);
      await ui.closeMemberDialog();
      const l = await createMeetingAndCaptureClaude(cdp, ui, fixture.traces, 'case1-untouched');
      recordCase('untouched', { description: '没改过思考强度（与 47b981a87 基线一致）',
        basis: '47b981a87 core/session-creation-defaults.js COMPANY_API_DEFAULT_EFFORT=low + core/session-manager.js:787-789,3067-3069 -> --effort low',
        expectedEffort: 'low', expectedModel: MODEL_NATIVE, actualEffort: l.effort, effortArg: l.effortArg, actualModel: l.model, uiState: st, rawArgs: l.rawArgs,
        passed: l.effort === 'low' && l.model === MODEL_NATIVE && st.value === 'low' });
    });
    // ── 情况 2：在成员卡里手动选「高」（期望 --effort high） ──
    await withHub('case2', async ({ ui, cdp, fixture }) => {
      await pickGmdEffort(cdp, ui, 'high');
      const st = await readGmdEffortState(cdp, ui);
      await ui.closeMemberDialog();
      const l = await createMeetingAndCaptureClaude(cdp, ui, fixture.traces, 'case2-manual-high');
      recordCase('manualHigh', { description: '在成员卡里手动选 high',
        basis: 'applyFieldValues 标 effortExplicit=true + resolveSessionTuning 直通线路保留 high -> --effort high',
        expectedEffort: 'high', expectedModel: MODEL_NATIVE, actualEffort: l.effort, effortArg: l.effortArg, actualModel: l.model, uiState: st, rawArgs: l.rawArgs,
        passed: l.effort === 'high' && l.model === MODEL_NATIVE && st.value === 'high' });
    });
    // ── 情况 3：手选 high 后切到不支持的线路（转 chat），期望回落默认 low，界面显示说明文字 ──
    await withHub('case3', async ({ ui, cdp, fixture }) => {
      await pickGmdEffort(cdp, ui, 'high');
      const before = await readGmdEffortState(cdp, ui);
      await ui.configureSlot(0, { kind: 'claude', modelValue: GW_CHAT, keepOpen: true });
      const after = await readGmdEffortState(cdp, ui);
      await ui.closeMemberDialog();
      const l = await createMeetingAndCaptureClaude(cdp, ui, fixture.traces, 'case3-unsupported');
      recordCase('switchedUnsupported', { description: '手选 high 后切到不支持线路（转 chat）',
        basis: '不支持线路回落默认并清除 effortExplicit -> --effort low（不带 high）',
        expectedEffort: 'low', expectedModel: MODEL_CHAT, actualEffort: l.effort, effortArg: l.effortArg, actualModel: l.model, uiBeforeSwitch: before, uiAfterSwitch: after, rawArgs: l.rawArgs,
        passed: before.value === 'high' && after.controlKind === 'note' && after.noteText === UNSUPPORTED_TEXT && l.effort === 'low' && l.model === MODEL_CHAT });
    });
    // ── 情况 4：手选 high → 切到不支持 → 再切回能选的模型：已知限制，档位回到默认 low，界面如实显示 low ──
    await withHub('case4', async ({ ui, cdp, fixture }) => {
      await pickGmdEffort(cdp, ui, 'high');
      await ui.configureSlot(0, { kind: 'claude', modelValue: GW_CHAT, keepOpen: true });
      const mid = await readGmdEffortState(cdp, ui);
      await ui.configureSlot(0, { kind: 'claude', modelValue: GW_NATIVE, keepOpen: true });
      const after = await readGmdEffortState(cdp, ui);
      await ui.closeMemberDialog();
      const l = await createMeetingAndCaptureClaude(cdp, ui, fixture.traces, 'case4-back-supported');
      recordCase('switchedBackSupported', { description: '切到不支持线路再切回（已知限制：档位回默认，界面如实显示）',
        basis: '切到不支持线路时 _normalizeSlotSpec 清除 effortExplicit；负责人 #4762 接受为已知限制',
        expectedEffort: 'low', expectedModel: MODEL_NATIVE, actualEffort: l.effort, effortArg: l.effortArg, actualModel: l.model, uiMid: mid, uiAfterSwitch: after, rawArgs: l.rawArgs,
        passed: mid.controlKind === 'note' && after.value === 'low' && l.effort === 'low' && l.model === MODEL_NATIVE });
    });
  } finally {
    if (report.errors) report.error = Object.entries(report.errors).map(([k, v]) => k + ': ' + String(v).split('\n')[0]).join(' | ');
    const keys = ['untouched', 'manualHigh', 'switchedUnsupported', 'switchedBackSupported'];
    report.ok = !report.error
      && !report.teardownError
      && report.failed.length === 0
      && keys.every(k => report.cases[k]?.passed === true);
    try { fs.writeFileSync(path.join(out, '20261223-2990-args-report.json'), JSON.stringify(report, null, 2)); } catch {}
    const summary = {
      ok: report.ok,
      cases: Object.fromEntries(keys.map(k => {
        const c = report.cases[k];
        return [k, c ? {
          expectedEffort: c.expectedEffort,
          actualEffort: c.actualEffort,
          effortArg: c.effortArg,
          model: c.actualModel,
          passed: c.passed,
        } : { passed: false, missing: true }];
      })),
      failed: report.failed,
      ...(report.error ? { error: String(report.error).split('\n')[0] } : {}),
      ...(report.teardownError ? { teardownError: String(report.teardownError).split('\n')[0] } : {}),
    };
    console.log(JSON.stringify(summary));
    if (!report.ok) process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}
