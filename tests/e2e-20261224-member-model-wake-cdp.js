'use strict';
// 398 第 2、6 项真实界面：建群 → 重启 Hub（成员休眠）→ 详细配置里换模型并保存 → 普通唤醒要用新模型；
// 一键开群沿用上次点名的来源；来源停用后点一键开群要停下说明、不开群。夹具 CLI 只记启动参数，不连模型、不带账号。
//   node tests/e2e-20261224-member-model-wake-cdp.js [--entry <被测仓根>] [--shots <目录>]
const fs = require('node:fs'), path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const E = require('./e2e-20261223-group-member-effort-2990-cdp');
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const ENTRY = path.resolve(arg('entry', path.join(__dirname, '..'))), SHOTS = arg('shots', ''), j = JSON.stringify;
const invoke = (name, a) => `require('electron').ipcRenderer.invoke(${j(name)}${a === undefined ? '' : ',' + j(a)})`;

(async () => {
  const f = await E.prepareIsolatedEffortEnv({ prefix: 'hub-398-wake-' }), bad = [], seen = {};
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const check = (name, ok, detail) => { if (!ok) bad.push(name); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ｜ ${j(detail)}`); };
  let hub, cdp, ui;
  const start = async () => {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: f.data, port: await E.freePort(), windowMode: 'background', label: 'member-wake', extraEnv: f.env });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url)); ui = E.createCdpHelpers(cdp, { out: SHOTS || null });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await ui.until('!!window.WorkspaceController && !!window.openMeetingCreateModal && !!window.MemberDetailModal', '界面就绪', 45000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  const stop = async () => { await cdp?.close().catch(() => {}); cdp = null; const h = hub; hub = null; if (h) await gracefulQuit(h); };
  const traces = () => E.readTraces(f.traces, 'claude');
  const nextTrace = async (before, ms = 45000) => { for (const end = Date.now() + ms; Date.now() < end; await E.sleep(200)) if (traces().length > before) return traces().at(-1); return null; };
  const meetings = () => cdp.eval(invoke('get-meetings') + '.then(l=>l.map(m=>({id:m.id,subs:m.subSessions,specs:m.slotSpecs})))');
  try {
    await start();
    await ui.openGroupPanel(); await ui.ensureSlotCount(1, 'claude');
    // 点一个不是默认的模型：选默认模型会按「跟随默认」记，不带来源
    await ui.configureSlot(0, { kind: 'claude', modelValue: E.GW_CHAT, keepOpen: false });
    await ui.click('#meeting-create-modal .mcm-create');
    const first = await nextTrace(0);
    check('建群：成员按选的模型启动', E.extractFlagValue(first, '--model') === E.MODEL_CHAT, { model: E.extractFlagValue(first, '--model') });
    await E.sleep(3000);
    const [group] = await meetings(), sid = group.subs[0];
    await stop(); await start(); await E.sleep(2500);
    // 真的打开详细配置，换模型，点保存；不点「立即重启」，关掉 Hub 再开（打开群时成员自动唤醒）
    await cdp.eval(`selectMeeting(${j(group.id)});true`); await E.sleep(1500);
    const gear = `.composer-member-detail[data-member-detail="${sid}"]`;
    await ui.until(`!!document.querySelector(${j(gear)})`, '成员齿轮', 25000);
    if (await cdp.eval("!!document.querySelector('[data-group-menu=\"members\"]') && document.querySelector('#mr-composer-menu-members')?.hidden !== false")) { await ui.click('[data-group-menu="members"]'); await E.sleep(500); }
    await ui.click(gear);
    await ui.until(`(()=>{const o=document.getElementById('member-detail-modal');return !!o&&!o.hidden&&!!o.querySelector('select[data-key="model"]')})()`, '详细配置打开', 15000);
    const values = await cdp.eval(`[...document.querySelector('#member-detail-modal select[data-key="model"]').options].map(o=>o.value)`), target = values.find(v => v.includes(E.MODEL_NATIVE));
    await ui.choose('#member-detail-modal select[data-key="model"]', target); await E.sleep(300);
    await ui.click('#member-detail-modal .mdm-save');
    await ui.until(`/已保存|失败/.test(document.querySelector('#member-detail-modal .mdm-status').textContent)`, '保存有结果', 15000);
    seen.status = await cdp.eval(`document.querySelector('#member-detail-modal .mdm-status').textContent`);
    if (SHOTS) await ui.shot('saved');
    await ui.click('#member-detail-modal .mdm-cancel'); await E.sleep(300);
    // 改主意：再打开看到的是「下次启动用哪个」，选回原来的能撤回；再改成新的，继续后面的检查
    const reopen = async () => {
      if (await cdp.eval("!!document.querySelector('[data-group-menu=\"members\"]') && document.querySelector('#mr-composer-menu-members')?.hidden !== false")) { await ui.click('[data-group-menu="members"]'); await E.sleep(500); }
      await ui.click(gear); await ui.until(`(()=>{const o=document.getElementById('member-detail-modal');return !!o&&!o.hidden&&!!o.querySelector('select[data-key="model"]:not(:disabled)')})()`, '详细配置再次打开', 15000);
    };
    const pendingId = () => JSON.parse(fs.readFileSync(path.join(f.data, 'sessions', sid + '.json'), 'utf8')).pendingModel?.id || null;
    const saveAs = async value => { await ui.choose('#member-detail-modal select[data-key="model"]', value); await E.sleep(300); await ui.click('#member-detail-modal .mdm-save');
      await ui.until(`/已保存|没有改动|失败/.test(document.querySelector('#member-detail-modal .mdm-status').textContent)`, '保存有结果', 15000); await ui.click('#member-detail-modal .mdm-cancel'); await E.sleep(400); };
    await reopen();
    const shown = await cdp.eval(`document.querySelector('#member-detail-modal select[data-key="model"]').value`);
    await saveAs(values.find(v => v.includes(E.MODEL_CHAT))); const undone = pendingId();
    await reopen(); await saveAs(target);
    check('改主意能撤回：再打开显示待生效的，选回原来的就按原来的起', shown === target && undone === E.MODEL_CHAT && pendingId() === E.MODEL_NATIVE, { 再打开显示: shown, 选回后: undone, 再改后: pendingId() });
    await stop(); const before = traces().length; await start(); await E.sleep(1500);
    await cdp.eval(`selectMeeting(${j(group.id)});true`);
    const woke = await nextTrace(before);
    check('换模型后没点立即重启、休眠再唤醒：用新模型', E.extractFlagValue(woke, '--model') === E.MODEL_NATIVE, { 提示: seen.status, model: E.extractFlagValue(woke, '--model') });
    await E.sleep(2500);
    const file = JSON.parse(fs.readFileSync(path.join(f.data, 'sessions', sid + '.json'), 'utf8'));
    check('用过即清', !file.pendingModel, { pending: file.pendingModel || null, fixed: file.fixedModel });
    // 一键开群
    const quick = async () => { await ui.openGroupPanel(); await ui.click('#mcm-f2-quick-go'); };
    let n = traces().length; await quick();
    const again = await nextTrace(n); await E.sleep(2500);
    const list = await meetings(), spec = list.find(m => m.id !== group.id)?.specs?.[0];
    check('一键开群：沿用上次点名的来源和模型', E.extractFlagValue(again, '--model') === E.MODEL_CHAT && spec?.companyGatewayId === 'default', { model: E.extractFlagValue(again, '--model'), 来源: spec?.companyGatewayId || null });
    await stop();
    const gw = path.join(f.data, 'api-gateway', 'gateway.json'), conf = JSON.parse(fs.readFileSync(gw, 'utf8'));
    fs.writeFileSync(gw, j({ ...conf, enabledModels: [E.MODEL_NATIVE] })); // 上次用的模型在这个来源里不再展示
    await start(); await E.sleep(1500); n = traces().length; const groups = (await meetings()).length;
    await quick(); await E.sleep(6000);
    const note = await cdp.eval(`[...document.querySelectorAll('#meeting-create-modal *')].filter(e=>!e.children.length&&/上次用的/.test(e.textContent)&&e.getClientRects().length).map(e=>e.textContent.trim().slice(0,120))`);
    if (SHOTS) await ui.shot('source-gone');
    check('来源里没有那个模型了：停下说明，不开群', note.length > 0 && traces().length === n && (await meetings()).length === groups, { note, 新启动: traces().length - n });
    // 照提示重选：点开成员卡，下拉停在「不在清单里」，选一个能用的再开群，不能再被拦
    await ui.click('#meeting-create-modal [data-mcm-card="0"]'); await ui.until("!!document.querySelector('.gmd-model:not(:disabled)')", '成员配置打开', 15000); await E.sleep(1500);
    const picker = await cdp.eval("(()=>{const e=document.querySelector('.gmd-model');return {value:e.value,text:e.selectedOptions[0]?.textContent,list:[...e.options].filter(o=>!o.disabled).map(o=>o.value)}})()");
    const usable = picker.list.find(v => v.includes(E.MODEL_NATIVE));
    if (picker.value !== usable) await ui.choose('.gmd-model', usable); // 已经停在这一项时，真人也点不出改动
    await E.sleep(400); if (SHOTS) await ui.shot('repicked'); await ui.closeMemberDialog();
    await ui.click('#meeting-create-modal .mcm-create');
    const fixed = await nextTrace(n, 20000);
    check('照提示重选模型后能开群', !!fixed && E.extractFlagValue(fixed, '--model') === E.MODEL_NATIVE, { 打开时: picker.text, 选: usable, model: fixed ? E.extractFlagValue(fixed, '--model') : null });
  } catch (error) { check('脚本出错', false, String(error.stack || error).slice(0, 500)); }
  finally { try { await stop(); } catch (error) { console.error(error.message); } fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  console.log(`MEMBER_WAKE ${j({ bad })}`); process.exit(bad.length ? 1 : 0);
})();
