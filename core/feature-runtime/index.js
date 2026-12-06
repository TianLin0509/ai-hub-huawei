'use strict';
// 功能运行时（统一契约）：后台功能不起 Agent，直接经本机公司模型代理（或部门 API 网关）调模型。
// 四个入口，各功能只从这里 require，不直接碰代理细节：
//   resolveRuntime(feature)  → 这次用哪种方式（interface / toolloop / card / pty / print）、哪条模型来源（company / gateway）
//   runInterface(opts)       → 纯接口：一次请求，历史由调用方带，零工具
//   runToolLoop(opts)        → Hub 自写的极简工具循环：只给本功能的固定工具，工具在 Hub 进程内执行
//   runFeature(opts)         → 按兜底链依次尝试各方式，失败分类后自动降级或直停，并给出「已改用 X，原因 Y」
// 失败分类见 ./failure.js，功能目录（每功能可选方式、默认链、优先级）见 ./catalog.js。
const catalog = require('./catalog');
const failure = require('./failure');
const client = require('./client');
const scheduler = require('./scheduler');
const toolLoop = require('./tool-loop');
const resolver = require('./resolve');
const chain = require('./chain');

/**
 * 纯接口调用。
 * @param {object} o
 * @param {string} o.feature            功能编号（catalog.FEATURES 的 id，如 'replyReview'）
 * @param {string} [o.system]           系统提示
 * @param {Array<{role:string,content:string}>} o.messages  对话（多轮时由调用方带历史）
 * @param {string} [o.model]            指定模型；不给按功能设置 / 来源默认
 * @param {'company'|'gateway'} [o.source]  模型来源；不给按 resolveRuntime
 * @param {number} [o.timeoutMs]        整次超时（默认 catalog 里该功能的值）
 * @param {number} [o.maxTokens]
 * @param {AbortSignal} [o.signal]
 * @param {(piece:string)=>void} [o.onText]  流式正文回调（可选，用于「进行中」显示）
 * @returns {Promise<{ok:true, text:string, model:string, source:string, usage?:object, ms:number}
 *                 | {ok:false, failure:import('./failure').Failure, ms:number}>}
 *  不抛异常：失败一律返回 ok:false + failure（kind / message / fallback）。
 */
async function runInterface(o) { return client.runInterface(o); }

/**
 * 工具循环（方案 H）。
 * @param {object} o
 * @param {string} o.feature
 * @param {string} [o.system]
 * @param {Array<object>} o.messages
 * @param {Array<{name:string, description:string, parameters:object, run:(args:object, ctx:{signal:AbortSignal})=>Promise<any>,
 *                sideEffect?:'none'|'action'|((args:object)=>'none'|'action'), readsExternal?:boolean, timeoutMs?:number}>} o.tools
 *   sideEffect 为函数时按本次参数判断（只读子操作如 list/search 返回 'none'，不占名额、不弹确认）。
 *   sideEffect:'action'  有副作用（建会话、发消息、设提醒…）；同轮读过外部内容（readsExternal 工具被调用过）后，须经 confirmAction。
 *   readsExternal:true   读外部内容（WeLink、邮件、会议、门户、资料）；调用后本轮进入「已读外部」状态。
 * @param {boolean} [o.tainted=false]  调用方已把外部内容内联进提问时传 true：本轮一开始就算已读外部，动作都要确认
 * @param {number} [o.maxSteps=6]       模型往返上限，超出判失败（可降级）
 * @param {number} [o.maxActions=2]     本轮有副作用调用上限，超出的调用被拒绝并回喂模型「已达上限」
 * @param {(call:{name:string,args:object,reason:string})=>Promise<boolean>} [o.confirmAction]
 *   用户确认；没给时需要确认的动作一律拒绝（不静默执行）
 * @param {number} [o.toolTimeoutMs=30000]  单工具默认超时（工具自身 timeoutMs 优先），超时作为工具错误回喂
 * @param {number} [o.timeoutMs=120000]     整轮超时
 * @param {string} [o.model] @param {'company'|'gateway'} [o.source] @param {AbortSignal} [o.signal]
 * @param {(step:object)=>void} [o.onStep]  每步回调（进行中显示：第几步、调了什么工具）
 * @returns {Promise<{ok:true, text:string, steps:object[], actions:object[], ms:number}
 *                 | {ok:false, failure:import('./failure').Failure, steps:object[], actions:object[], ms:number}>}
 *  actions = 已执行的有副作用调用清单；failure.fallback 在 actions 非空时恒为 false（已做的不重问）。
 */
async function runToolLoop(o) { return toolLoop.runToolLoop(o); }

/**
 * 本次用哪种方式与哪条来源。
 * @param {string} feature
 * @param {{dataDir?:string, settings?:object, available?:object}} [opts]
 * @returns {{feature:string, mode:'interface'|'toolloop'|'card'|'pty'|'print', source:'company'|'gateway'|null,
 *            model:string, chain:string[], manual:boolean, reason:string}}
 *   chain = 本次起点之后的兜底顺序；manual=true 表示用户手动指定，失败不自动换，只提示。
 */
function resolveRuntime(feature, opts) { return resolver.resolveRuntime(feature, opts); }

/**
 * 按兜底链跑一个功能。runners 只需给本功能支持的方式。
 * @param {object} o
 * @param {string} o.feature
 * @param {{interface?:Function, toolloop?:Function, card?:Function, pty?:Function, print?:Function}} o.runners
 *   每个 runner(ctx:{mode, source, model, signal}) → Promise<{ok, text?, failure?, actions?}>（card/pty/print 抛异常也行，会被分类）
 * @param {(notice:{mode:string, from:string, reason:string, text:string})=>void} [o.onNotice]  降级时的一行提示
 * @returns {Promise<{ok:boolean, mode:string, text?:string, failure?:object, notices:object[]}>}
 */
async function runFeature(o) { return chain.runFeature(o); }

module.exports = {
  runInterface, runToolLoop, resolveRuntime, runFeature,
  classifyFailure: failure.classify, FAILURE: failure.KIND,
  MODES: catalog.MODES, MODE_LABELS: catalog.MODE_LABELS, FEATURES: catalog.FEATURES, featureOf: catalog.featureOf,
  PRIORITY: scheduler.PRIORITY, scheduler,
  // 「改回」：清掉自动降级记忆，下次从默认档起；downgraded(feature) 查当前是否处于降级。
  revert: resolver.revert, downgraded: resolver.downgraded,
  // 适配层自己降级时用：记住降级（30 分钟从降级档起）与发出提示（主进程转给界面，带「改回」）。
  // note = { feature, from, to, reason, text? }；text 缺省为「已改用 X，原因：Y」。
  // 反代保活：接口调用进行中或 10 分钟内用过（main.js 反代 isEnabled 用）。
  inUse: () => client.inUse(),
  noteDowngrade: resolver.noteDowngrade, noteFallback: chain.noteFallback, onNotice: chain.onNotice,
  // 设置页「方式」：某设置行可选的用户档、保存。
  USER_MODES: resolver.USER_MODES, userModesOf: resolver.userModesOf, setMode: resolver.setMode,
  // 预热（全新用户验收第 4 项：每个新实例首次用模型要多等 8–18 秒）：用户打开某个接口化功能的页面或面板时调用，
  // 在后台拉起本机模型代理、等模型目录，首问就不用再等。只在这一行此刻会走接口时做；不在 Hub 启动时做。
  warm(settingId, { dataDir } = {}) {
    const rows = catalog.featuresOfSetting(settingId);
    if (!rows.length) return { ok: false, warmed: false };
    const primary = ({ assistant: 'desk', ppt: 'pptFind' })[settingId] || rows[0].id;
    const plan = resolver.resolveRuntime(primary, dataDir ? { dataDir } : {});
    if (!catalog.PROXY_MODES.includes(plan.mode) || !plan.source) return { ok: true, warmed: false };
    client.routeFor({ source: plan.source, model: plan.model || '', feature: primary }).catch(() => {});
    return { ok: true, warmed: true, source: plan.source };
  },
  // 注入（单测、隔离冒烟）：fetchImpl / route / ensureProxy / dataDir；detect / routes / now。
  configure(next = {}) { client.configure(next); resolver.configure(next); },
};
