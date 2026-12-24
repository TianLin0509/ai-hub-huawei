'use strict';
// 助理桌宠的渲染端：所有动作都是「连续变换 + 逐帧硬切的帧序列」，由一个按需降频的 rAF 循环驱动。
// - 有动作（拖动、跳、回弹、换姿态、播放序列）时每帧刷新；只剩呼吸时降到 20 帧/秒，打盹 12 帧/秒；
//   软件渲染的电脑空闲降到 6 帧/秒、打盹静止；安静档或系统「减少动态效果」时不呼吸、空闲不排帧（见 pet-motion.js calmDelay）；
// - 窗口不可见（最小化、被系统判定遮挡）时整个循环停下；
// - 只写 transform / opacity / background-position，不触发排版。
// 姿态和说话由主进程决定（main/hub-pet-controller.js），这里只负责「怎么演」。
(function () {
  const M = window.HubPetMotion;
  const F = window.HubPetFeel;
  const api = window.hubPet;
  const $ = id => document.getElementById(id);
  const bodyEl = $('body');
  const layersEl = $('layers');
  const shadowEl = $('shadow');
  const bubbleEl = $('bubble');
  const bubbleText = $('bubble-text');
  const dotEl = $('dot');
  const panelEl = $('panel');
  const panelList = $('panel-list');

  const AROUSAL = { idle: 0.25, typing: 0.7, happy: 1, sleep: 0, peek: 0.15, tired: 0.08 };
  const CALM_FPS = { idle: 20, tired: 20, peek: 15, sleep: 12, typing: 30, happy: 30 };
  const SOFT_BUSY_MS = 50;   // 软件渲染下非交互「忙」帧的间隔（20 帧/秒）
  const POP_MS = 80;

  let state = { pose: 'idle', role: '', sequences: [], clipped: {}, bubble: null, dots: 0, dock: null, peeking: false, edge: { left: 0, right: 0 } };
  // 轻音效（#162，2026-12-05）：默认关；开关、音量随状态推来（state.sound），安静、开会、全屏、专注、低开销、窗口不可见时不响。
  const sound = window.HubPetSound ? window.HubPetSound.createPlayer({ getState: () => state, isHidden: () => document.visibilityState === 'hidden' }) : null;
  const beep = (kind, opts) => { try { if (sound) sound.play(kind, opts); } catch (_) {} };
  // 哪个动作配哪种音：摸头「呼噜」、戳肚「啵」、摸摸、+1「叮」、连点晕了、勾掉待办（单击打开、拖动等不响）。
  const motionSound = m => (m.phase === 'poke' ? (m.play ? (m.zone === 'head' ? 'pat' : 'poke') : '') : m.phase === 'petted' ? (m.plus === true ? 'plus' : 'pet')
    : m.phase === 'plus' ? 'plus' : m.phase === 'dizzy' ? 'combo' : m.phase === 'cheer' ? 'cheer' : '');
  let pose = null;
  let phase = 0;
  let arousal = 0.25;
  let lastFrame = 0;
  let raf = 0;
  let timer = 0;
  let lift = 0;
  let lifted = false;
  let drag = { vx: 0, vy: 0 };
  let lean = 0;
  let stretch = 0;
  let squash = null;          // { start, power }
  let hops = [];              // [{ start, dur, height, crouch? }]：crouch 毫秒的下蹲之后才起跳（r27f）
  let script = null;          // 一段编排好的动作：{ start, dur, fn(t) -> { rot, y, sx, sy }, done() }
  let nextGestureAt = 0;
  let tuckK = 0, tuckSide = 1, lastTuckKey = '';   // 贴边收起：0＝探出，1＝缩进去；往哪边缩（2026-12-11）
  let nextRareAt = 0;
  let nextYawnAt = 0;
  let nextHappyHopAt = 0;
  let bubbleId = '';
  let lastDots = 0;
  let hitNow = false;
  let pressing = false;
  // r27f：钟摆（拎起来）、甩出去在飞、走路、坐在窗口边、鼠标靠近、抱抱
  let swing = { a: 0, w: 0 }, swingVx = 0, flying = null, swingPeak = 0;   // swingPeak：这次拎起来摆到的最大角度（调试看）
  let walking = null, sitting = false, sitK = 0, sitDir = 0;
  let nearSide = 0, nearTurn = 0, lastNearHop = 0;
  let hugging = false, hugK = 0, hugHearts = 0;

  const now = () => performance.now();
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);
  const has = name => state.sequences.indexOf(name) >= 0;
  // 下载形象带上包版本：同一形象更新后网址变了，旧图的解码缓存和几何缓存自然失效（r27i 审查第 2 项）。
  const asset = name => (state.assetBase || ('../assets/hub-pet/' + state.role + '/')) + name + '.webp' + (state.roleVersion ? '?v=' + encodeURIComponent(state.roleVersion) : '');
  const sheetAsset = name => asset('seq-' + name);

  // ---------- 画面：只有一张图，逐帧硬切 ----------
  // 2026-10-17 用户反馈「有残影、看花眼」：原来换姿态时新旧两层各半透明叠 220ms，帧序列也把相邻两帧按小数部分叠着淡入，
  // 两张不同的画叠在一起就是残影。现在任何时刻只显示一张图：序列逐帧换，换姿态时身体先轻轻压一下（80ms），
  // 在压到最低时换图、再弹起来，用动作把切换遮住（卡通里常用的 squash 换形）。新图先解码好再换，不会闪空白。
  const cel = document.createElement('div');
  cel.className = 'cel';
  layersEl.appendChild(cel);
  const ready = new Set();
  const loading = new Map();
  const frameGeometry = new Map();
  let visual = null;          // { spec, key, role, start, shown, thenFired }
  let pendingSwap = null;     // { start, spec }：压一下再换的那 80ms
  let applyToken = 0;
  // 正在等解码的那张画面（按需解码的新序列第一次用到时要等几十到几百毫秒）；解码完落地或被取消时清空（三期审查 P1-1）。
  let applyingKey = '';

  function preload(url) {
    if (ready.has(url)) return Promise.resolve(true);
    if (!loading.has(url)) {
      const img = new Image();
      img.src = url;
      loading.set(url, (img.decode ? img.decode() : Promise.resolve()).then(() => {
        cacheFrameGeometry(img, url);
        ready.add(url); return true;
      }, () => false));
    }
    return loading.get(url);
  }
  // 常用的序列先解码；三期新增的动作序列（庆祝、叹气、拎起、走路等）第一次用到时再解码，
  // 一张 5×5 序列图解码后约 16 MB，9 张全预解码太占内存（2026-12-11）。
  const EAGER_SEQ = new Set(['typing', 'idle-life', 'dock-right', 'stretch']);
  function preloadRole() {
    for (const p of ['idle', 'typing', 'happy', 'sleep']) preload(asset(p));
    for (const s of state.sequences) if (EAGER_SEQ.has(s)) preload(sheetAsset(s));
  }
  function urlOf(spec) { return spec.sheet ? sheetAsset(spec.sheet) : asset(spec.img); }
  function specKey(spec) { return (spec.sheet ? 'seq:' + spec.sheet + ':' + spec.list.map(x => x.f).join(',') + (spec.loop ? 'L' : '') : 'img:' + spec.img) + (spec.flipLeft ? ':flip' : ''); }
  const clip = name => (state.clipped && Array.isArray(state.clipped[name]) ? state.clipped[name] : []);
  // 眼前在演、或正在等解码的是不是这段序列（拎起、走路收尾时两种都要收回来，三期审查 P1-1）。
  const sheetNow = name => !!(visual && visual.spec.sheet === name) || applyingKey.startsWith('seq:' + name + ':');

  function applyVisual(spec) {
    const url = urlOf(spec);
    const token = ++applyToken;
    applyingKey = specKey(spec);
    const commit = () => {
      if (token !== applyToken) return;
      applyingKey = '';
      cel.style.backgroundImage = 'url("' + url + '")';
      cel.classList.toggle('sheet', !!spec.sheet);
      visual = { spec, key: specKey(spec), role: state.role, url, start: now(), shown: -1, thenFired: false };
      headAnchor = null;
      if (!spec.sheet) cel.style.backgroundPosition = '';
      wake();
    };
    if (ready.has(url)) commit(); else preload(url).then(commit);
  }

  // transition：'cut' 直接换（同一段动作里的帧、外观相近的画面）；'pop' 压一下再换（换姿态）。
  function show(spec, { transition = 'pop' } = {}) {
    if (!spec) return;
    if (!spec.restart && visual && visual.key === specKey(spec) && visual.role === state.role && visual.url === urlOf(spec) && !pendingSwap) {
      // 要的就是眼前这张，但还有别的画面在等解码（比如刚拎起就松手，拎起序列还没解完）：取消那张，免得解完把它盖上来（三期审查 P1-1）。
      if (applyingKey) { ++applyToken; applyingKey = ''; }
      return;
    }
    if (!spec.restart && applyingKey && applyingKey === specKey(spec) && !pendingSwap) return;   // 同一张已在解码，解完自会落地
    if (pendingSwap && specKey(pendingSwap.spec) === specKey(spec)) return;
    if (transition === 'pop' && visual) { pendingSwap = { start: now(), spec }; preload(urlOf(spec)); wake(); return; }
    pendingSwap = null;
    applyVisual(spec);
  }

  function renderVisual(t) {
    if (!visual || !visual.spec.sheet) return false;
    const spec = visual.spec;
    const at = M.playlistFrame(t - visual.start, spec.list, spec.loop);
    if (at.f !== visual.shown) { visual.shown = at.f; cel.style.backgroundPosition = M.sheetPosition(at.f); }
    if (spec.loop) return false; // 循环（打字）由降频的定时器推着走，不用每帧刷新
    if (!at.done) return true;
    if (spec.then && !visual.thenFired) {
      visual.thenFired = true;
      const next = typeof spec.then === 'function' ? spec.then() : spec.then;
      if (next) show(next, { transition: spec.thenTransition || 'cut' });
      return true;
    }
    return false;
  }

  // ---------- 姿态 → 怎么演 ----------
  const each = (frames, ms) => frames.map(f => ({ f, ms }));
  const typingTempo = () => M.typingFrameMs({ running: state.running, still: stillMode(), soft: softGpu() });
  // ---------- 三期动作序列（2026-12-11）：形象包带了就用，没带照旧 ----------
  // happy 庆祝播一次、tired 叹气播到最低落那帧停住、sleep 小憩来回慢放、drag 拎起来时循环、walk 走路循环、
  // wave 点一下挥手、think 有会话等你批准时的待机小动作。每帧毫秒数见 M.SEQ_MS；帧数少于 25 的空格由 meta.clipped 标出。
  const seqFrames = name => (has(name) ? M.frameRange(0, 24, clip(name)) : []);
  const seqOk = name => seqFrames(name).length >= 3;
  function actionSpec(name) {
    if (!seqOk(name)) return null;
    const frames = seqFrames(name), ms = M.SEQ_MS[name] || 140;
    if (name === 'sleep' || name === 'drag') return { sheet: name, list: M.pingPong(frames, ms), loop: true, base: true };
    if (name === 'walk') {
      // 走路序列默认画的是朝左走（ai-pet-7in1）；往右走时左右翻过来。正面横着走的（鲸鱼娘螃蟹步）不翻。
      const flip = !!(walking && walking.dir > 0 && state.walkFaces !== 'front');
      return { sheet: 'walk', list: each(frames, ms), loop: true, base: true, flipLeft: flip };
    }
    return { sheet: name, list: each(frames, ms), loop: false };
  }
  function baseSpec(p) {
    // 拎起来、走路时：有对应动作就演动作（躲边、睡觉时不换）。
    if (lifted && p !== 'peek') { const s = actionSpec('drag'); if (s) return s; }
    if (walking && !lifted && p !== 'peek' && p !== 'sleep') { const s = actionSpec('walk'); if (s) return s; }
    if (p === 'typing') {
      // 打字只循环第一行 5 帧：这几帧身体不动、只有爪子在动（WorkMate 也是「身体锁定、只动爪子」）。
      const frames = M.frameRange(0, 4, clip('typing'));
      // 同时在跑的会话多（≥3）时敲得快一点（2026-12-05），tempo 记下来，会话数变了再换。
      const tempo = typingTempo();
      return has('typing') && frames.length >= 3 ? { sheet: 'typing', list: M.pingPong(frames, tempo), loop: true, base: true, tempo } : { img: 'typing', base: true };
    }
    if (p === 'happy') return { img: 'happy', base: true };
    if (p === 'sleep') return actionSpec('sleep') || { img: 'sleep', base: true };
    // 累了：叹气动作播一次，停在最后一帧（最低落的那一刻），不循环、不额外摇晃。
    if (p === 'tired' && seqOk('tired')) return { ...actionSpec('tired'), base: true };
    if (p === 'peek') {
      // 从屏幕底边探头（多屏时左右两边都挨着别的屏，2026-12-11）：用站姿露出上半身，不用扒边的动作。
      // 原地隐身也用站姿：全屏结束时直接现身，不在原地倒放扒边动作（审查 P1-2）。
      if (state.dock === 'bottom' || state.dock === 'hide') return { img: 'idle', base: true };
      // 躲在左边：贴图记下「左右翻转」，退出时倒放扒边动作也照样翻着，不在半途瞬间转回朝右（审查 P2-3）。
      const flipLeft = state.dock === 'left';
      const frames = M.frameRange(20, 24, clip('dock-right'));
      return has('dock-right') && frames.length >= 3 ? { sheet: 'dock-right', list: each(frames, 110), loop: false, base: true, flipLeft } : { img: 'idle', base: true, flipLeft };
    }
    // 待机：有小动作序列的角色就停在序列第 0 帧，小动作从这一帧起、演完回到这一帧，接缝处画面一致。
    return has('idle-life') && clip('idle-life').indexOf(0) < 0 ? { sheet: 'idle-life', list: [{ f: 0, ms: 1 }], loop: false, base: true } : { img: 'idle', base: true };
  }
  const isBase = p => !!(visual && visual.spec.base && visual.key === specKey(baseSpec(p)));

  // 伸懒腰：播到峰值停 420ms 再收势（WorkMate：小猫峰值第 16 帧、17→18 收；企鹅峰值第 8 帧、7→3 收）。
  function stretchSpec() {
    const cat = state.role === '01-cat';
    const peak = cat ? 16 : 8;
    const up = M.frameRange(0, peak, clip('stretch'));
    const down = cat ? M.frameRange(17, 18, clip('stretch')) : M.frameRange(7, 3, clip('stretch'));
    if (!has('stretch') || up.length < 5) return null;
    const list = each(up, 115);
    list[list.length - 1] = { f: up[up.length - 1], ms: 115 + 420 };
    return { sheet: 'stretch', list: list.concat(each(down, 115)), loop: false, restart: true, then: () => baseSpec(pose), thenTransition: 'pop' };
  }

  function wakeUpThen(nextPose) {
    const stretch = stretchSpec();
    if (stretch) { show(stretch); return; }
    show(baseSpec(nextPose));
    script = { start: now(), dur: 1400, fn: t => { const k = Math.sin(Math.PI * t); return { sy: 1 + 0.05 * k, sx: 1 - 0.03 * k, rot: 0, y: -2 * k }; } };
    hops.push({ start: now() + 1250, dur: 380, height: 7 });
  }

  // 犯困 → 惊醒 → 深垂 → 睡着（借鉴 WorkMate 的 NodOffDirector：2.4s / 0.5s / 1.8s）。
  function nodOff() {
    script = {
      start: now(), dur: 4700,
      fn: t => {
        const s = t * 4.7;
        if (s < 2.4) return { rot: 2 + 2 * Math.sin(Math.PI * 2 * s / 1.2), y: 2, sx: 1, sy: 1 };
        if (s < 2.9) { const k = M.easeOutCubic((s - 2.4) / 0.5); return { rot: 4 - 6 * k, y: 2 - 5 * k, sx: 1, sy: 1 + 0.015 * k }; }
        const k = M.easeInOut((s - 2.9) / 1.8);
        return { rot: -2 + 8 * k, y: -3 + 7 * k, sx: 1, sy: 1.015 - 0.035 * k };
      },
      done: () => { if (pose === 'sleep') show(baseSpec('sleep')); },
    };
  }

  function applyPose(next, first) {
    const prev = pose;
    pose = next;
    if (first) { show(baseSpec(next), { transition: 'cut' }); scheduleIdle(); return; }
    if (prev === next) return;
    script = null;
    if (next === 'sleep') { show(baseSpec('idle')); nodOff(); return; }
    if (prev === 'sleep') { wakeUpThen(next); return; }
    if (prev === 'peek' && visual && visual.spec.sheet === 'dock-right') {
      const back = visual.spec.list.map(x => x.f).reverse();
      show({ sheet: 'dock-right', list: each(back, 110), loop: false, restart: true, then: () => baseSpec(pose), thenTransition: 'pop', flipLeft: !!visual.spec.flipLeft }, { transition: 'cut' });
      return;
    }
    // 开心：形象带庆祝动作的，庆祝一次后停在开心图，不再额外跳（三期，2026-12-11）。
    const cheerSeq = next === 'happy' && now() >= quietEvolutionUntil && !lifted && !walking ? actionSpec('happy') : null;
    if (cheerSeq) show({ ...cheerSeq, restart: true, then: () => baseSpec(pose), thenTransition: 'pop' });
    else show(baseSpec(next), { transition: now() < quietEvolutionUntil ? 'cut' : 'pop' });
    // 开口时跳两下就安静下来（原来每 2.6 秒跳一次，看久了晃眼）。
    if (next === 'happy' && !cheerSeq && now() >= quietEvolutionUntil) hops.push({ start: now() + 80, dur: 420, height: 14 }, { start: now() + 600, dur: 360, height: 8 });
    scheduleIdle();
  }

  function scheduleIdle() {
    const t = now();
    nextGestureAt = t + gestureGap();
    if (!nextRareAt) nextRareAt = t + rand(240000, 420000);
    nextYawnAt = t + rand(9000, 16000);
  }

  // ---------- 待机更活（2026-11-17 r27f） ----------
  // 小动作间隔从 28–45 秒加密到 8–20 秒，新增 6 种不用画图的动作（pet-motion.js 的 IDLE_MOVES）；鼠标靠近时侧身看你、轻跳；
  // 起跳前先下蹲。动得太勤会分心：安静档、开会、躲边、系统「减少动态效果」时一律照旧（28–45 秒、不看鼠标）。
  const lively = () => state.mode !== 'quiet' && !state.peeking && !(state.tuck && state.tuck.in) && state.meeting !== true && !reducedMotion.matches;
  // 2026-12-11 清爽：业界好评产品 20–40 秒一次，按用户「少打扰」放慢到 30–60 秒，不活跃时 60–120 秒。
  const gestureGap = () => (lively() ? rand(30000, 60000) : rand(60000, 120000));
  let lastMove = '';
  function playMove(t, move, dir) {
    lastMove = move.name;
    if (move.hops) { for (const h of move.hops) hops.push({ start: t + h.at, dur: h.dur, height: h.height, crouch: 110 }); return; }
    script = { start: t, dur: move.dur, fn: s => move.fn(s, dir) };
  }
  function newMove(t) {
    const pool = M.IDLE_MOVES.filter(m => m.name !== lastMove);
    playMove(t, pool[Math.floor(Math.random() * pool.length)], Math.random() < 0.5 ? -1 : 1);
  }

  // 待机时偶尔换个姿势：猫和企鹅从小动作序列里挑一段没被裁切的 5 帧，演完倒放回来；其他角色用连续变换演。
  function idleGesture(t) {
    if (t >= nextRareAt && nextRareAt) {
      nextRareAt = t + rand(240000, 420000);
      const stretch = stretchSpec();
      if (stretch) { show(stretch, { transition: 'cut' }); return; }
      script = { start: t, dur: 1600, fn: s => { const k = Math.sin(Math.PI * s); return { sy: 1 + 0.05 * k, sx: 1 - 0.03 * k, rot: 0, y: -2 * k }; } };
      return;
    }
    // 有会话在等你批准：形象带「思考冒泡」的，待机小动作就演它（提醒你那边有事，又不出声）。
    if (state.waiting > 0 && seqOk('think')) { show({ ...actionSpec('think'), restart: true, then: () => baseSpec(pose) }, { transition: 'cut' }); return; }
    // 活泼时：有小动作序列的形象一半用序列、一半用新动作；只有静态图的下载形象全用新动作。
    if (lively() && (!has('idle-life') || Math.random() < 0.5)) { newMove(t); return; }
    if (has('idle-life')) {
      const options = [0, 5, 10, 15, 20].map(start => M.gesturePlaylist(start, 5, clip('idle-life'))).filter(Boolean);
      if (options.length) {
        const list = options[Math.floor(Math.random() * options.length)];
        show({ sheet: 'idle-life', list: list.concat([{ f: 0, ms: 1 }]), loop: false, restart: true, then: () => baseSpec(pose) }, { transition: 'cut' });
        return;
      }
    }
    const pick = Math.floor(Math.random() * 3);
    if (pick === 0) { const dir = Math.random() < 0.5 ? -1 : 1; script = { start: t, dur: 2400, fn: s => ({ rot: dir * 4 * Math.sin(Math.PI * s), y: 0, sx: 1, sy: 1 }) }; }
    else if (pick === 1) hops.push({ start: t, dur: 360, height: 7 });
    else script = { start: t, dur: 900, fn: s => { const k = Math.sin(Math.PI * 2 * s) * (1 - s); return { rot: 0, y: 0, sx: 1 + 0.03 * k, sy: 1 - 0.03 * k }; } };
  }

  // ---------- 每帧 ----------
  function frame() {
    raf = 0;
    const t = now();
    const dt = Math.min(100, lastFrame ? t - lastFrame : 16);
    lastFrame = t;
    let busy = renderVisual(t);
    busy = renderEvolution(t) || busy;
    renderProps();

    arousal = M.approach(arousal, AROUSAL[pose] ?? 0.25, dt, 500);
    // 安静档、减少动态效果、软件渲染下打盹：身体停在静止帧，不呼吸（呼吸是空闲时唯一持续要重绘的东西）。
    const br = breathStill() ? { phase, sx: 1, sy: 1 } : M.breathStep(phase, dt / 1000, arousal);
    phase = br.phase;
    let sx = br.sx, sy = br.sy, rot = 0, y = 0, x = 0;

    // 换姿态：先压 80ms，压到底时换图，再弹起来
    if (pendingSwap) {
      const k = (t - pendingSwap.start) / POP_MS;
      if (k >= 1) { const spec = pendingSwap.spec; pendingSwap = null; applyVisual(spec); squash = { start: t, power: -0.035 }; }
      else { const e = M.easeInOut(k); sy *= 1 - 0.04 * e; sx *= 1 + 0.025 * e; }
      busy = true;
    }

    // 姿态自带的身形
    if (pose === 'tired' && !(visual && visual.spec.sheet === 'tired')) {
      rot += 2.5; y += 2; sy *= 0.98;
      if (t >= nextYawnAt) { script = script || { start: t, dur: 1400, fn: s => ({ rot: -1.5 * Math.sin(Math.PI * s), y: 0, sx: 1, sy: 1 + 0.035 * Math.sin(Math.PI * s) }) }; nextYawnAt = t + rand(12000, 20000); }
    } else if (pose === 'peek' && !(visual && visual.spec.sheet === 'dock-right')) {
      if (state.dock !== 'bottom') rot -= 6;
    } else if (pose === 'typing' && !(visual && visual.spec.sheet === 'typing')) {
      // 没有打字序列的角色：轻轻点头，1.6 次/秒（原来 3.2 次/秒加左右摆，看久了晃眼）
      y -= 1.2 * Math.abs(Math.sin(Math.PI * 1.6 * t / 1000));
    } else if (pose === 'idle' && !script && !pendingSwap && !walking && !lifted && !hugging && isBase('idle') && t >= nextGestureAt) {
      nextGestureAt = t + gestureGap();
      idleGesture(t);
    }

    if (script) {
      const s = Math.min(1, (t - script.start) / script.dur);
      const v = script.fn(s);
      rot += v.rot || 0; y += v.y || 0; x += v.x || 0; sx *= v.sx || 1; sy *= v.sy || 1;
      busy = true;
      if (s >= 1) { const done = script.done; script = null; if (done) done(); }
    }

    // 走路（r27f）：主进程在挪窗口，这里一颠一颠地迈步；坐在窗口边上时身子矮一点、往窗口那边靠。
    if (walking) {
      // 形象自带走路动作时腿已经在迈，身子只轻轻颠一下，不再左右摇。
      const g = M.walkGait((t - walking.start) / 1000, walking.dir);
      if (visual && visual.spec.sheet === 'walk') y += 0.4 * g.y;
      else { y += g.y; rot += g.rot; sy *= g.sy; }
      busy = true;
    }
    sitK = M.approach(sitK, sitting ? 1 : 0, dt, 160);
    if (sitK > 0.002) { sy *= 1 - 0.07 * sitK; sx *= 1 + 0.04 * sitK; y += 2 * sitK; rot += 3 * sitDir * sitK; if (Math.abs(sitK - (sitting ? 1 : 0)) > 0.002) busy = true; }

    // 鼠标靠近（r27f）：侧过身看着鼠标那边——往那边歪一点、身子变窄一点（像转了半个身）。
    nearTurn = M.approach(nearTurn, nearSide && lively() && !lifted && !walking ? nearSide : 0, dt, 140);
    if (Math.abs(nearTurn) > 0.002) {
      rot += 3.5 * nearTurn; x += 3 * nearTurn; sx *= 1 - 0.06 * Math.abs(nearTurn);
      if (Math.abs(nearTurn - (nearSide && lively() && !lifted && !walking ? nearSide : 0)) > 0.002) busy = true;
    }

    // 抱抱（r27f）：按住不放时慢慢压扁、身子变宽，松手弹回。
    hugK = M.approach(hugK, hugging ? 1 : 0, dt, hugging ? 260 : 90);
    if (hugK > 0.002) { sy *= 1 - 0.09 * hugK; sx *= 1 + 0.07 * hugK; if (Math.abs(hugK - (hugging ? 1 : 0)) > 0.002) busy = true; }

    // 跳：起跳前先下蹲（r27f），落地时接一个挤压回弹
    let height = 0, crouch = 0;
    for (let i = hops.length - 1; i >= 0; i--) {
      const h = hops[i];
      const c = h.crouch ?? 90;   // 所有起跳都先蹲一下（r27f）
      const ht = t - h.start;
      if (ht < 0) { busy = true; continue; }
      if (ht < c) { crouch = Math.max(crouch, M.crouchAt(ht / c)); busy = true; continue; }
      if (ht - c > h.dur) { hops.splice(i, 1); squash = { start: t, power: 0.04 + h.height / 260 }; continue; }
      height += M.hopAt((ht - c) / 1000, h.dur / 1000, h.height);
      busy = true;
    }
    if (crouch) { sy *= 1 - 0.08 * crouch; sx *= 1 + 0.05 * crouch; }
    y -= height;

    // 甩出去途中被打断（进全屏隐身、锁屏时主进程停了动画、不再发 land）：飞行时长过了就当落地，免得一直满帧（审查 P2-4）。
    if (flying && t - flying.start > flying.dur + 200) flying = null;
    if (squash) {
      const q = M.squashAt((t - squash.start) / 1000, squash.power);
      if (t - squash.start > 1200) squash = null; else busy = true;
      sy *= 1 + q; sx *= 1 - 0.6 * q;
    }

    // 拖动：被拎起来放大一点，速度越快拉得越长；身子像钟摆一样挂在抓握点下面晃（r27f：横向加速度推着摆，松手后慢慢停）。
    lift = M.approach(lift, lifted ? 1 : 0, dt, 70);
    const speed = Math.hypot(drag.vx, drag.vy);
    if (!lifted && !flying) { drag.vx = M.approach(drag.vx, 0, dt, 50); drag.vy = M.approach(drag.vy, 0, dt, 50); }
    const ax = lifted ? (drag.vx - swingVx) / Math.max(0.008, dt / 1000) : 0;
    swingVx = drag.vx;
    if (lifted || flying || Math.abs(swing.a) > 0.05 || Math.abs(swing.w) > 0.5) swing = M.pendulumStep(swing, reducedMotion.matches ? 0 : ax, dt / 1000);
    else swing = { a: 0, w: 0 };
    stretch = M.approach(stretch, M.clamp(speed / 4000, 0, 0.05), dt, 70);
    if (lift > 0.002 || Math.abs(swing.a) > 0.05 || stretch > 0.002) busy = true;
    lean = swing.a;
    if (Math.abs(swing.a) > swingPeak) swingPeak = Math.abs(swing.a);
    const piv = M.pivotOffset(lean, Math.round(150 * (Number(state.scale) || 1)) * 0.77);
    rot += lean; x += piv.x; y += piv.y;
    sy *= 1 + stretch; sx *= 1 - 0.5 * stretch;
    const ls = 1 + 0.04 * lift;
    sx *= ls; sy *= ls;
    y -= 6 * lift;
    // 躲在左边（2026-12-11）：整个形象左右翻过来，扒边的动作朝向屏幕外侧边。
    if (visual && visual.spec.flipLeft) { sx = -sx; rot = -rot; x = -x; }
    // 贴边收起（2026-12-11）：窗口不动，身体往屏幕外平移，只露 tuck.visible（半身）；探出、缩回约 0.2 秒。
    const tk = state.tuck && typeof state.tuck === 'object' ? state.tuck : null;
    if (tk) tuckSide = tk.side === 'left' ? -1 : 1;
    const tuckWant = tk && tk.in && !lifted ? 1 : 0;
    tuckK = M.approach(tuckK, tuckWant, dt, 45);
    if (Math.abs(tuckK - tuckWant) < 0.004) tuckK = tuckWant; else busy = true;
    if (tuckK > 0) {
      const bpx = Math.round(150 * (Number(state.scale) || 1));
      const vis = Math.min(1, Math.max(0.2, Number(tk && tk.visible) || 0.5));
      x += tuckSide * tuckK * bpx * (1 - box.left - box.right) * (1 - vis);
    }

    bodyEl.style.transform = 'translate(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px) rotate(' + rot.toFixed(2) + 'deg) scale(' + sx.toFixed(4) + ',' + sy.toFixed(4) + ')';
    const air = M.clamp((height + 6 * lift) / 24, 0, 1);
    shadowEl.style.transform = 'scale(' + (1 - 0.35 * air).toFixed(3) + ',' + (1 - 0.3 * air).toFixed(3) + ')';
    shadowEl.style.opacity = (pose === 'peek' ? 0 : 1 - 0.5 * air).toFixed(3);

    schedule(busy);
  }

  function schedule(busy) {
    if (raf || timer || document.visibilityState === 'hidden') return;
    // 锁屏、睡眠（2026-12-05 G13）：没人看得见，一帧都不排；被拎着、飞着、按住时照常（锁屏前一刻的交互收尾）。解锁时主进程推状态，wake() 再起。
    if (locked() && !lifted && !flying && !pressing) return;
    // 全屏时原地隐身（2026-12-11）：看不见，不排帧；现身时主进程推状态，wake() 再起。
    if (document.body.classList.contains('peek-hide') && !lifted && !flying && !pressing) return;
    if (busy) {
      // 人走开了：待机小动作、打哈欠这类非交互的忙帧同样封顶 10 帧/秒；鼠标一回来主进程撤掉 away，当场恢复。
      // 只管空闲类姿态：开心、打字的换姿态弹跳和欢呼连跳，以及走动，照常满帧（r2f 复审 P2-1）。
      if (away() && restingPose() && !walking && !lifted && !flying && !pressing) { timer = setTimeout(() => { timer = 0; if (document.visibilityState !== 'hidden') raf = requestAnimationFrame(frame); }, Math.max(SOFT_BUSY_MS, 1000 / M.AWAY_FPS)); return; }
      // 软件渲染下，没被拎着、没在飞的「忙」帧（待机小动作、打哈欠、换姿态的压一下）封顶 20 帧/秒（2026-12-05）：
      // 离屏实测软件档待机原来 10–14 帧/秒（设计 6），多出来的全是小动作按 60 帧/秒排的帧；动画按真实时间推进，只是更省帧，速度不变。
      if (softGpu() && !lifted && !flying && !pressing) { timer = setTimeout(() => { timer = 0; if (document.visibilityState !== 'hidden') raf = requestAnimationFrame(frame); }, SOFT_BUSY_MS); return; }
      raf = requestAnimationFrame(frame); return;
    }
    const delay = M.calmDelay({ pose, calmFps: CALM_FPS, soft: softGpu(), still: stillMode(), away: away(), t: now(), nextGestureAt, nextYawnAt });
    if (delay == null) return;   // 静止：等状态、动作或可见性变化时 wake() 再起
    timer = setTimeout(() => { timer = 0; if (document.visibilityState !== 'hidden') raf = requestAnimationFrame(frame); }, delay);
  }
  // 软件渲染（主进程按兼容渲染开关告知）与「静止档」（安静档或系统减少动态效果）。
  function softGpu() { return state.softGpu === true; }
  // 低开销模式（主进程 state.lowPower）与安静档同样静止：空闲不呼吸、不排帧；气泡、圆点、会话灯照常。
  function lowPower() { return state.lowPower === true; }
  // 锁屏、睡眠与「人走开了」（主进程判断，2026-12-05 G13）：前者不排帧，后者待机降到 10 帧/秒。
  function locked() { return state.locked === true; }
  function away() { return state.away === true; }
  function restingPose() { return pose === 'idle' || pose === 'tired' || pose === 'peek' || pose === 'sleep'; }
  function stillMode() { return state.mode === 'quiet' || reducedMotion.matches || lowPower(); }
  function breathStill() { return stillMode() || (softGpu() && pose === 'sleep'); }

  function wake() {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (!raf && document.visibilityState !== 'hidden') raf = requestAnimationFrame(frame);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      finishEvolution(false);
      if (sound) sound.suspend();
      if (raf) cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      raf = 0; timer = 0;
    } else { lastFrame = 0; wake(); try { if (sound) sound.onVisible(cardId); } catch (_) {} }   // 为提醒刚显出来：补响等你确认音
  });

  // ---------- 气泡、小圆点、展开面板 ----------
  // 提醒类别的短名（和助理页「今天的提醒」一致），气泡和展开面板里当小标签用，一眼知道是哪类事。
  const { KIND, label: noticeLabel } = window.HubPetNotices;
  const bubbleKind = $('bubble-kind');
  const card = { el: $('ncard'), kind: $('ncard-kind'), time: $('ncard-time'), title: $('ncard-title'), text: $('ncard-text'), cta: $('ncard-cta'), count: $('ncard-count'), later: $('ncard-later'), bar: $('ncard-bar') };
  const LATER_KINDS = new Set(['session', 'hub-reminder', 'bridge', 'web']);
  let cardId = '';
  const hhmm = ms => { const d = new Date(Number(ms) || Date.now()); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  // 通知卡片：标题、两三行内容、「打开会话 →」、另有几个待看；底部细条倒计时，鼠标停上去暂停。
  function showCard(b) {
    if (b && b.id !== cardId) {
      cardId = b.id; holding = false;
      card.kind.textContent = (b.later ? '稍后提醒 · ' : '') + noticeLabel(b);
      card.time.textContent = hhmm(b.at);
      card.title.textContent = b.title || '';
      card.text.textContent = b.text || '';
      card.cta.textContent = (b.cta || '打开') + ' →';
      // 2026-12-05：「另有 N 个 ›」可点（收进小圆点并打开面板）；「10 分钟后」只给会话完成、到点提醒、联动、网页会话，悬停才露出。
      card.count.textContent = b.count > 1 ? '另有 ' + (b.count - 1) + ' 个 ›' : '';
      card.count.hidden = !(b.count > 1);
      card.count.title = '看全部没处理的消息';
      card.later.hidden = !LATER_KINDS.has(b.kind);
      card.later.disabled = false;
      card.later.textContent = '10 分钟后';
      setApprove(b);
      // 等你确认的卡片举起来：响一声低双音（默认关；同一张卡片只响一次，每次等待的卡片 id 都不同）。
      if (b.kind === 'session-wait') beep('alert', { cardId: b.id });
      card.el.classList.toggle('bad', b.tone === 'bad');
      // 成长卡片（升级、成就）：金色点缀，右侧放段位或成就徽章
      const art = /^(?:(?:rank|badge)-\d{1,2}|evolve-[2-6])$/.test(b.art || '') ? b.art : '';
      card.el.classList.toggle('growth', b.kind === 'growth' || b.kind === 'recap');   // 今日小结（G10）同用成长的金色点缀
      card.el.classList.toggle('recap', b.kind === 'recap');   // 小结正文放宽到 4 行：小缩放贴边时经验那行也看得到（复审 P2-5）
      card.el.classList.toggle('wait', b.kind === 'session-wait');
      card.el.classList.toggle('has-art', !!art);
      $('ncard-art').hidden = !art;
      if (art) $('ncard-art').style.backgroundImage = art.startsWith('evolve-') ? 'url("../assets/hub-pet/evolve/head-' + art.slice(7) + '.webp")' : 'url("../assets/profile/' + art + '.webp")';
      card.el.hidden = false;
      card.el.classList.remove('out', 'in', 'held', 'later-ok');
      card.bar.classList.remove('run');
      card.bar.style.setProperty('--ms', (Number(b.ms) || 9000) + 'ms');
      void card.el.offsetWidth;
      card.el.classList.add('in');
      card.bar.classList.add('run');
    } else if (!b && cardId) {
      cardId = '';
      const out = () => {
        if (cardId) return;
        card.el.classList.remove('in', 'later-ok');
        card.el.classList.add('out');
        setTimeout(() => { if (!cardId) { card.el.hidden = true; card.el.classList.remove('out'); } }, 340);
      };
      // 刚点了「10 分钟后」：让「好，10 分钟后」多留一会儿再收。
      if (card.el.classList.contains('later-ok')) setTimeout(out, 450); else out();
    }
    if (b && cardId === b.id) card.el.classList.toggle('held', !!b.held);
  }
  // 鼠标停在卡片上：按 mousemove 判断（窗口平时点穿，光标进来时可能收不到 mouseenter）。
  let holding = false;
  function setHold(on) { on = !!(on && (cardId || bubbleChips)); if (on !== holding) { holding = on; api.hold?.(on); } }
  card.el.addEventListener('mouseleave', () => setHold(false));
  $('ncard-close').addEventListener('click', e => { e.stopPropagation(); api.dismiss?.(); });
  card.count.addEventListener('click', e => { e.stopPropagation(); if (cardId) api.cardMore?.(cardId); });
  // 「10 分钟后」（复审 P1-2）：点下立刻变「…」，主进程核对是这张卡并排好定时后才说「好」；对不上（卡片已换）就复原，不假装答应。
  card.later.addEventListener('click', e => {
    e.stopPropagation();
    if (!cardId || card.later.disabled) return;
    card.later.disabled = true;
    card.later.textContent = '…';
    card.later.dataset.for = cardId;
    api.cardLater?.(cardId);
  });
  // 第二轮：等你确认卡上的「允许一次 / 拒绝」（只有原生 Claude 的工具审批带 approve）。
  // 点下立刻变「…」并锁住两个按钮；主进程批成了说「已允许 / 已拒绝」，请求已过期或失败就说原因，不假装成功。
  const approveEl = { box: $('ncard-approve'), allow: $('ncard-allow'), deny: $('ncard-deny'), msg: $('ncard-approve-msg') };
  let armTimer = 0;
  function setApprove(b) {
    const on = !!(b && b.kind === 'session-wait' && b.approve);
    const note = !on && b && b.kind === 'session-wait' && b.approveNote ? String(b.approveNote) : '';
    if (armTimer) { clearTimeout(armTimer); armTimer = 0; }
    approveEl.box.hidden = !on && !note;
    approveEl.allow.classList.remove('busy'); approveEl.deny.classList.remove('busy');
    approveEl.allow.hidden = approveEl.deny.hidden = !on;
    approveEl.allow.textContent = '允许一次';
    approveEl.deny.textContent = '拒绝';
    // 不能在这里批的（看不全、有风险）：原因单独一行，不会被正文的 3 行截断吃掉。
    approveEl.msg.textContent = note;
    approveEl.msg.className = 'ncard-approve-msg' + (note ? ' note' : '');
    approveEl.msg.title = '';
    delete approveEl.box.dataset.for;
    card.text.title = on && b.approve.full ? b.approve.full : '';
    if (!on) return;
    // 新卡刚举起的 0.6 秒内按钮置灰不可点（复审 P1-2 / P1-5）：连着批时新卡出现在同一位置，防止顺手连点批掉没读过的那条；
    // 置灰是看得见的，不会「点了没反应」。
    approveEl.allow.disabled = approveEl.deny.disabled = true;
    const forId = b.id;
    armTimer = setTimeout(() => { armTimer = 0; if (cardId === forId && !approveEl.box.dataset.for) approveEl.allow.disabled = approveEl.deny.disabled = false; }, 600);
    // 渲染后量一下：正文真被 3 行截断（窄卡、贴边）时收起按钮，改说去 Hub 看全（主进程按字数已挡一道，这里是第二道）。
    requestAnimationFrame(() => {
      if (cardId !== forId || approveEl.allow.hidden) return;
      if (card.text.scrollHeight > card.text.clientHeight + 1) {
        if (armTimer) { clearTimeout(armTimer); armTimer = 0; }
        approveEl.allow.hidden = approveEl.deny.hidden = true;
        approveEl.msg.textContent = '内容较长，请到 Hub 里看全再批';
        approveEl.msg.className = 'ncard-approve-msg note';
      }
    });
  }
  function approveClick(action, e) {
    e.stopPropagation();
    if (!cardId || approveEl.box.hidden || approveEl.allow.hidden || approveEl.allow.disabled) return;
    approveEl.allow.disabled = approveEl.deny.disabled = true;
    (action === 'allow' ? approveEl.allow : approveEl.deny).classList.add('busy');
    (action === 'allow' ? approveEl.allow : approveEl.deny).textContent = '…';
    approveEl.box.dataset.for = cardId;
    api.cardApprove?.(cardId, action);
  }
  approveEl.allow.addEventListener('click', e => approveClick('allow', e));
  approveEl.deny.addEventListener('click', e => approveClick('deny', e));
  api.onCardResult?.(r => {
    if (!r || r.action !== 'approve' || r.id !== approveEl.box.dataset.for) return;
    delete approveEl.box.dataset.for;
    if (r.ok) {
      approveEl.allow.hidden = approveEl.deny.hidden = true;
      approveEl.msg.textContent = r.choice === 'allow' ? '✓ 已允许，它接着跑了' : '已拒绝这一次';
      approveEl.msg.className = 'ncard-approve-msg ok';
      return;
    }
    approveEl.msg.textContent = r.error || '没成功，去 Hub 里处理';
    approveEl.msg.className = 'ncard-approve-msg bad';
    approveEl.msg.title = approveEl.msg.textContent;
    approveEl.allow.classList.remove('busy'); approveEl.deny.classList.remove('busy');
    if (r.stale) { approveEl.allow.hidden = approveEl.deny.hidden = true; return; }
    approveEl.allow.disabled = approveEl.deny.disabled = false;
    approveEl.allow.textContent = '允许一次';
    approveEl.deny.textContent = '拒绝';
  });
  api.onCardResult?.(r => {
    if (!r || r.action !== 'later' || r.id !== card.later.dataset.for) return;
    delete card.later.dataset.for;
    if (r.ok) { card.later.textContent = '好，10 分钟后'; card.el.classList.add('later-ok'); return; }
    if (cardId === r.id) { card.later.disabled = false; card.later.textContent = '10 分钟后'; }
  });
  const chipsEl = $('bubble-chips');
  let bubbleChips = 0;
  chipsEl.addEventListener('click', e => {
    const btn = e.target.closest && e.target.closest('.chip');
    if (!btn || !bubbleId) return;
    e.stopPropagation();
    chipsEl.querySelectorAll('.chip').forEach(el => { el.disabled = true; });
    btn.classList.add('picked');
    api.reply?.(bubbleId, btn.dataset.choice);
  });
  function showBubble(b) {
    // 通知卡片和普通气泡分开演：同一时刻只有一个在说。
    showCard(b && b.notify ? b : null);
    if (b && b.notify) b = null;
    if (b && b.id !== bubbleId) {
      bubbleId = b.id;
      // 带「完成 / 10 分钟后」按钮的提醒不再写「点击确认」（2026-11-26）。
      bubbleText.textContent = b.title + (b.sticky && !(Array.isArray(b.chips) && b.chips.length) ? '（点击确认）' : '');
      bubbleEl.classList.toggle('sticky', !!b.sticky);
      // 起了名字的闲聊：小标签写名字（2026-11-17 r27g）。
      const tag = KIND[b.kind] || (b.kind === 'chatter' && b.name ? String(b.name).slice(0, 8) : '');
      bubbleKind.textContent = tag;
      bubbleKind.hidden = !tag;
      bubbleKind.classList.toggle('name', !KIND[b.kind] && !!tag);
      // 回应按钮：一两个，点了它记住你的选择；鼠标停在气泡上时不收。
      const chips = Array.isArray(b.chips) ? b.chips.slice(0, 2) : [];
      bubbleChips = chips.length;
      chipsEl.replaceChildren(...chips.map(c => { const el = document.createElement('button'); el.type = 'button'; el.className = 'chip'; el.dataset.hit = 'chip'; el.dataset.choice = String(c.id || ''); el.textContent = String(c.label || ''); return el; }));
      chipsEl.hidden = !chips.length;
      bubbleEl.classList.toggle('has-chips', !!chips.length);
      bubbleEl.hidden = false;
      bubbleEl.classList.remove('out');
      bubbleEl.classList.remove('in');
      void bubbleEl.offsetWidth;
      bubbleEl.classList.add('in');
    } else if (!b && bubbleId) {
      bubbleId = '';
      bubbleChips = 0; setHold(false);
      bubbleEl.classList.remove('in');
      bubbleEl.classList.add('out');
      setTimeout(() => { if (!bubbleId) { bubbleEl.hidden = true; bubbleEl.classList.remove('out'); } }, 340);
    }
  }

  // 小圆点分色计数（2026-11-17 r27c）：绿=答完、橙=出错或要注意、蓝=其他；各色只显示非零的那几种。
  let dotKey = '';
  function showDots(n, tones) {
    dotEl.hidden = !(n > 0);
    const t = tones && typeof tones === 'object' ? tones : null;
    const key = n + ':' + (t ? [t.ok, t.bad, t.info].join(',') : '');
    if (key !== dotKey) {
      dotKey = key;
      dotEl.textContent = '';
      dotEl.classList.toggle('typed', !!t);
      if (!t) dotEl.textContent = n > 9 ? '9+' : String(n || '');
      else for (const tone of ['ok', 'bad', 'info']) {
        const c = Math.max(0, Number(t[tone]) || 0);
        if (!c) continue;
        const span = document.createElement('span'), i = document.createElement('i');
        i.className = 'tone-' + tone; span.appendChild(i); span.appendChild(document.createTextNode(c > 9 ? '9+' : String(c)));
        dotEl.appendChild(span);
      }
      dotEl.setAttribute('aria-label', t ? '未读：答完 ' + (t.ok || 0) + '、要注意 ' + (t.bad || 0) + '、其他 ' + (t.info || 0) : '未读提醒');
    }
    if (n > lastDots) { dotEl.classList.remove('bump'); void dotEl.offsetWidth; dotEl.classList.add('bump'); }
    lastDots = n;
  }

  // 气泡、小圆点、提醒面板只放在窗口里看得见的那一段（2026-10-18 审核）：贴边时窗口有一截伸出屏幕，伸出多少由主进程算好
  // 放在 state.edge（随大小、形象透明边变）。气泡尽量对着看得见的身体居中，放不下就往屏幕里面挪，小尾巴仍指着身体。
  const WIN_W = 280, EDGE_PAD = 6, BUBBLE_MAX = 236;
  const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  // 快捷钮落位（r27f 审查第 4 项，r27f3 返工）：先放头顶；和状态灯（展开后可能多列、贴边翻到上方）或小圆点有任何重叠，
  // 就在可见窗口里找离头顶最近、四周都不碰灯和小圆点的位置——横排放不下再试竖排（三颗钮叠成一列，通常落到灯列另一侧）；
  // 实在没有空位就这一次不露面（visibility 隐藏，鼠标点不到它，灯照常点得到），不拿重叠的位置凑合。
  // #660（2026-12-12）：看得见的身体也是障碍物——以前避让清单只有灯和小圆点，小圆点亮着时头顶那一位总差几像素碰到它，
  // 兜底就挑了「小圆点正下方」，整条钮叠在身体正中间。现在头顶那一位整个抬过小圆点；兜底只会落在身体左右两侧或更高处，都放不下就这次不显示。
  function placeQuick({ H, body, visL, visR, cx, lampBox, dotLeft }) {
    quickEl.classList?.remove('col');   // 先按横排量尺寸，竖排尺寸由它换算
    const RW = quickEl.offsetWidth || 144, RH = quickEl.offsetHeight || 30, GAP = 6;
    let top = H - (6 - box.bottom * body) - body + box.top * body;
    if (!headEl.hidden) { const r = headEl.getBoundingClientRect(); if (r.height > 0) top = Math.min(top, r.top); }
    let bottom = H - top + 6;
    // 小圆点亮着：头顶那一位整个抬到小圆点上方（小圆点底边 + 高 + 间隔），不再只抬 26px 而和它的避让框重叠
    if (!dotEl.hidden) bottom = Math.max(bottom, body * 0.933 - box.bottom * body + 6 + (dotEl.offsetHeight || 22) + GAP);
    bottom = Math.min(H - RH - 4, bottom);
    const prefL = clampNum(cx - RW / 2, visL, Math.max(visL, visR - RW)), prefT = H - bottom - RH;
    // 障碍物统一成窗口坐标（左、上、右、下），四周各多让 GAP，连「信」上的角标也不压灯
    const obs = [];
    if (lampBox) { const t = H - lampBox.bottom - lampBox.height; obs.push([lampBox.left - GAP, t - GAP, lampBox.left + lampBox.width + GAP, t + lampBox.height + GAP]); }
    if (!dotEl.hidden) { const dh = dotEl.offsetHeight || 22, db = body * 0.933 - box.bottom * body + 6; obs.push([dotLeft - GAP, H - db - dh - GAP, dotLeft + (dotEl.offsetWidth || 24) + GAP, H - db + GAP]); }
    // 看得见的身体（含头饰）：上沿就是上面算的头顶 top，下沿是脚底（离窗口底 6px）；伸出屏幕的那截不算。只让 2px，头顶那一位贴着头顶照样放得下。
    { const side = (WIN_W - body) / 2, l = Math.max(visL, side + body * box.left), r = Math.min(visR, side + body * (1 - box.right));
      if (r > l) obs.push([l - 2, top - 2, r + 2, H - 6 + 2]); }
    // 复审 P2：四边带 0.01 容差（和 inWin 一致），免得「贴着障碍物上沿」因浮点误差判成重叠、白走一趟兜底。
    const free = (l, t, w, h) => obs.every(o => l >= o[2] - 0.01 || l + w <= o[0] + 0.01 || t >= o[3] - 0.01 || t + h <= o[1] + 0.01);
    const inWin = (l, t, w, h) => l >= visL - 0.01 && l + w <= visR + 0.01 && t >= 3.99 && t + h <= H - 3.99;
    let best = null;
    // 2026-12-05：四颗钮横排 144px，贴边很深时可见段可能比它窄，头顶这一位也要先核在可见区里，否则改试竖排。
    if (inWin(prefL, prefT, RW, RH) && free(prefL, prefT, RW, RH)) best = { l: prefL, t: prefT, col: false };
    // 头顶被灯条挡住：照旧先整体抬到灯条上方（大形象、灯横在头顶时最自然）
    if (!best && lampBox) { const t = obs[0][1] - RH; if (inWin(prefL, t, RW, RH) && free(prefL, t, RW, RH)) best = { l: prefL, t, col: false }; }
    if (!best) {
      // 离头顶最近的空位只会出现在「贴着某个障碍物的边」或「贴着窗口边」或「原来的横/纵坐标」上，只试这些位置，不逐像素扫
      // 竖排：三四颗 30px 钮叠起来，宽＝钮高、高＝横排宽；同样远时优先横排
      for (const [col, w, h, cost] of [[false, RW, RH, 0], [true, RH, RW, 24]]) {
        const px = col ? cx - w / 2 : prefL, py = col ? prefT - (h - RH) : prefT;   // 竖排底边对齐原来横排的底边，不压头顶
        const xs = [px, visL, visR - w], ys = [py, 4, H - h - 4];
        for (const o of obs) { xs.push(o[0] - w, o[2]); ys.push(o[1] - h, o[3]); }
        for (const l of xs) for (const t of ys) {
          if (!inWin(l, t, w, h) || !free(l, t, w, h)) continue;
          const d = Math.abs(l - px) + Math.abs(t - py) + cost;
          if (!best || d < best.d) best = { l, t, col, d };
        }
      }
    }
    quickEl.classList?.toggle('col', !!(best && best.col));
    quickEl.style.visibility = best ? '' : 'hidden';
    if (!best) return;
    quickEl.style.left = best.l.toFixed(1) + 'px';
    quickEl.style.bottom = (H - best.t - (best.col ? RW : RH)).toFixed(1) + 'px';
  }
  function layoutOverlays() {
    const edge = state.edge || {};
    const body = Math.round(150 * (Number(state.scale) || 1));
    const side = (WIN_W - body) / 2;
    const visL = (Number(edge.left) || 0) + EDGE_PAD;
    const visR = Math.max(visL + 80, WIN_W - (Number(edge.right) || 0) - EDGE_PAD); // 躲边时几乎全在外面，留个下限免得算出负宽
    const cx = side + body * (1 + box.left - box.right) / 2; // 看得见的身体的水平中心
    // 小圆点：身体右上角，出了可见段就挪回来
    let dotLeft = side + body * 0.807;
    // 贴左边缩进去时，角标跟着露出来的那半截走，挂在它右上角（异构审查 P1-2：以前悬在右边 40–70 像素的空白处）。
    const tkd = state.tuck && state.tuck.in ? state.tuck : null;
    if (tkd && tkd.side === 'left') {
      const vis = Math.min(1, Math.max(0.2, Number(tkd.visible) || 0.5));
      dotLeft = side + body * (1 - box.left) - body * (1 - box.left - box.right) * (1 - vis) - (dotEl.offsetWidth || 24) * 0.6;
    }
    if (!dotEl.hidden) {
      const dw = dotEl.offsetWidth || 24;
      dotLeft = clampNum(dotLeft, visL, visR - dw);
    }
    dotEl.style.left = dotLeft.toFixed(1) + 'px';
    // 气泡
    bubbleEl.style.maxWidth = Math.min(BUBBLE_MAX, visR - visL) + 'px';
    if (!bubbleEl.hidden) {
      bubbleEl.style.left = '0px'; // 先放到最左量宽度：绝对定位的元素量宽时受「left 右边还剩多少」限制
      const w = bubbleEl.offsetWidth;
      const left = clampNum(cx - w / 2, visL, visR - w);
      bubbleEl.style.left = left.toFixed(1) + 'px';
      bubbleEl.style.setProperty('--tail-x', clampNum(cx - left, 16, w - 16).toFixed(1) + 'px');
      bubbleEl.style.setProperty('--to-dot-x', (dotLeft + 10 - (left + w / 2)).toFixed(1) + 'px');
    }
    // 通知卡片：和气泡一样对着身体居中、只放在看得见的那一段
    if (!card.el.hidden) {
      const w = Math.min(260, visR - visL);
      card.el.style.width = w + 'px';
      const left = clampNum(cx - w / 2, visL, visR - w);
      card.el.style.left = left.toFixed(1) + 'px';
      card.el.style.setProperty('--tail-x', clampNum(cx - left, 18, w - 18).toFixed(1) + 'px');
      card.el.style.setProperty('--to-dot-x', (dotLeft + 10 - (left + w / 2)).toFixed(1) + 'px');
    }
    // 会议卡片和「正在录」胶囊（2026-12-24）：卡片和通知卡同一个位置；胶囊贴在脚下正中，和灯、等级牌都不抢位置。
    const hasMeet = typeof meet !== 'undefined' && meet, mcard = hasMeet && meet.card(), mpill = hasMeet && meet.pill();
    if (mcard) {
      const w = Math.min(260, visR - visL);
      mcard.style.width = w + 'px';
      const left = clampNum(cx - w / 2, visL, visR - w);
      mcard.style.left = left.toFixed(1) + 'px';
      mcard.style.setProperty('--tail-x', clampNum(cx - left, 18, w - 18).toFixed(1) + 'px');
    }
    if (mpill) mpill.style.left = clampNum(cx - mpill.offsetWidth / 2, visL, Math.max(visL, visR - mpill.offsetWidth)).toFixed(1) + 'px';
    // 标签优先放到可见身体外侧；大形象或贴边时横向空间不足，就放到身体上方的外侧。
    // 不把标签钳回耳朵和头饰上；气泡/卡片的层级更高，说话时可以盖住这条次要状态。
    if (!busyEl.hidden) {
      const w = busyEl.offsetWidth || 80;
      // 用整张身体画布避让，打字时尾巴/键盘可能伸出待机图的透明度轮廓。
      const left = side - w - 8;
      const right = side + body + 8;
      const beside = left >= visL || right + w <= visR;
      busyEl.style.left = (left >= visL ? left : right + w <= visR ? right : visL).toFixed(1) + 'px';
      busyEl.style.bottom = ((beside ? body * 0.42 : body + 12) - body * box.bottom + 6) + 'px';
    }
    // 会话状态灯：和「N 个在跑」一样放在身体外侧；两边都放不下（大形象、贴边）就横过来放到身体上方的外侧。
    // 展开后灯多（r27d）：竖排按窗口剩余高度换列、横排按可见宽度换行，顶边不出窗口，每盏都点得到。
    let lampBox = null;   // 灯条占的矩形（左、宽、离窗口底边、高），给下面的快捷钮避让
    if (!lampsEl.hidden) {
      const CELL = 17, PAD = 10;   // 12px 灯 + 5px 间隔；四周各 5px 内边距
      const n = lampsEl.classList.contains('merged') ? 0 : lampsEl.childElementCount;
      const winH = window.innerHeight || 340;
      const grid = (rows, cols) => { lampsEl.style.gridTemplateRows = rows ? 'repeat(' + rows + ', 12px)' : ''; lampsEl.style.gridTemplateColumns = cols ? 'repeat(' + cols + ', 12px)' : ''; };
      const sideBottom = body * 0.12 - body * box.bottom + 6;
      lampsEl.classList.remove('row');
      grid(n ? clampNum(Math.floor((winH - sideBottom - 4 - PAD + 5) / CELL), 1, n) : 0, 0);
      let w = lampsEl.offsetWidth || 22;
      const left = side - w - 8, right = side + body + 8;
      const beside = left >= visL || right + w <= visR;
      if (!beside) {
        lampsEl.classList.add('row');
        grid(0, n ? clampNum(Math.floor((visR - visL - PAD + 5) / CELL), 1, n) : 0);
        w = lampsEl.offsetWidth || w;
      }
      lampsEl.style.left = (left >= visL ? left : right + w <= visR ? right : clampNum(visL, 0, Math.max(0, WIN_W - w))).toFixed(1) + 'px';
      let bottom = (beside ? body * 0.12 : body + 12) - body * box.bottom + 6;
      const h = lampsEl.offsetHeight || 0;
      if (bottom + h > winH - 4) bottom = Math.max(0, winH - 4 - h);
      lampsEl.style.bottom = bottom.toFixed(1) + 'px';
      lampBox = { left: parseFloat(lampsEl.style.left) || 0, width: lampsEl.offsetWidth || w, bottom, height: h || lampsEl.offsetHeight || 22 };
    }
    // 静音挂件：等级角标在身体右下，挂件放在可见身体左侧的脚边（不压尾巴和身子）；贴边时收进看得见的那一段。
    // 专注胶囊（2026-12-05）比月牙宽得多，另按可见区避让灯条和等级角标（placeFocus，v4 复审 P2-1）。
    if (!focusEl.hidden) placeFocus({ side, body, visL, visR, lampBox });
    // 实时工作状态轻泡泡：悬停在身体右肩上方；贴边时自动收进可见范围，不和顶部的气泡或快捷钮打架。
    if (typeof statusCloudEl !== 'undefined' && statusCloudEl && !statusCloudEl.hidden) {
      const cw = statusCloudEl.offsetWidth || 78;
      const wantL = side + body * 0.62;
      const cl = clampNum(wantL, visL, Math.max(visL, visR - cw));
      statusCloudEl.style.left = cl.toFixed(1) + 'px';
      statusCloudEl.style.bottom = (body * 0.84 - body * box.bottom + 8).toFixed(1) + 'px';
    }
    const footEl = focusEl.hidden && !muteEl.hidden ? muteEl : null;
    if (footEl) {
      const FW = footEl === muteEl ? 16 : (footEl.offsetWidth || 56);
      let left = clampNum(side + body * box.left - FW - 3, visL, visR - FW);
      // 会话灯也在身体左下时（v3 复审 P2）：和灯条有重叠就挪到灯条右边，不盖住最底下那盏灯、不截它的点击。
      const MB = 10, MH = footEl === muteEl ? 16 : 18;
      if (lampBox && left < lampBox.left + lampBox.width + 2 && left + FW > lampBox.left - 2 && MB < lampBox.bottom + lampBox.height && MB + MH > lampBox.bottom) {
        left = clampNum(lampBox.left + lampBox.width + 3, visL, visR - FW);
      }
      footEl.style.left = left.toFixed(1) + 'px';
    }
    // 大小标签（2026-12-05）：放在可见身体右侧、约半身高处，右边放不下放左边，再不行贴着可见段的边。
    if (!sizeTagEl.hidden) {
      const w = sizeTagEl.offsetWidth || 44;
      const bodyR = side + body * (1 - box.right), bodyL = side + body * box.left;
      const left = bodyR + 4 + w <= visR ? bodyR + 4 : bodyL - 4 - w >= visL ? bodyL - 4 - w : clampNum(bodyR - w, visL, visR - w);
      sizeTagEl.style.left = left.toFixed(1) + 'px';
      sizeTagEl.style.bottom = (6 - body * box.bottom + body * (1 - box.top - box.bottom) * 0.55).toFixed(1) + 'px';
    }
    // 悬停快捷钮（r27f）：对着看得见的身体居中，放在头顶（含头饰）上方；小圆点亮着时再抬到它上面，不挡住它。
    if (!quickEl.hidden) placeQuick({ H: window.innerHeight || 340, body, visL, visR, cx, lampBox, dotLeft });
    if (!lampPopEl.hidden) { if (lampsEl.hidden) lampPopEl.hidden = true; else placeLampPop({ H: window.innerHeight || 340, visL, visR, lampBox }); }
    // 提醒面板、问助理：两边各留 10px，伸出屏幕的那边再让出伸出的宽度
    panelEl.style.left = Math.max(10, visL) + 'px';
    panelEl.style.right = Math.max(10, WIN_W - visR) + 'px';
    askEl.style.left = Math.max(10, visL) + 'px';
    askEl.style.right = Math.max(10, WIN_W - visR) + 'px';
    // 贴边时面板变窄、字折行变多：高度用满身体上方的空间（顶上留 4px），一条提醒时「在助理里打开 ›」尽量不用滚动就看得到
    if (!panelEl.hidden) {
      const bottom = parseFloat(getComputedStyle(panelEl).bottom) || 0;
      panelEl.style.maxHeight = Math.max(120, window.innerHeight - bottom - 4) + 'px';
    }
  }

  // 2026-12-05 小圆点面板（inbox）：打开不清空；每条「打开 ›」或右侧 × 只拿掉这一条，「全部已读」清空，关掉后剩下的仍在小圆点里。
  function showPanel(items, inbox) {
    // 上一次「全部已读」的延时关闭作废、按钮复原：确认失败重发面板、或 260ms 内重开时不被旧定时器关掉（v2 复审 P1-1）。
    resetPanelAll();
    panelList.textContent = '';
    panelAll.hidden = !inbox;
    panelExpand.hidden = !inbox;
    panelExpandError.hidden = true;
    for (const item of items || []) {
      const row = document.createElement('div');
      row.className = 'panel-item';
      if (inbox && item.id) row.dataset.id = String(item.id);
      if (inbox) {
        const x = document.createElement('button');
        x.type = 'button'; x.className = 'read'; x.textContent = '×'; x.title = '已读，不再显示'; x.setAttribute('aria-label', '已读，不再显示');
        x.addEventListener('click', () => { api.dotRead?.(item.id); dropRow(row); });
        row.appendChild(x);
      }
      const label = noticeLabel(item, '');
      if (label) { const k = document.createElement('span'); k.className = 'kind'; k.textContent = label; row.appendChild(k); }
      const title = document.createElement('b');
      title.textContent = item.title || '';
      row.appendChild(title);
      if (item.at && item.notify) { const w = document.createElement('span'); w.className = 'when'; w.textContent = hhmm(item.at); row.appendChild(w); }
      if (item.text) { const p = document.createElement('p'); p.textContent = item.text; row.appendChild(p); }
      if (item.kind === 'chatter') { panelList.appendChild(row); continue; }
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'open';
      open.textContent = item.notify ? (item.cta || '打开') + ' ›' : '在助理里打开 ›';
      open.addEventListener('click', () => { api.openNotice(item, inbox); row.remove(); hidePanel(); });
      row.appendChild(open);
      panelList.appendChild(row);
    }
    panelCount();
    bubbleEl.hidden = true;
    bubbleId = '';
    hideQuick();
    hideLampPop(true);
    panelEl.hidden = false;
    api.panelOpen?.(true);
    layoutOverlays();
  }
  function hidePanel() {
    const was = !panelEl.hidden;
    panelEl.hidden = true;
    resetPanelAll();
    setHit(false);
    if (was) api.panelOpen?.(false);
  }
  const panelAll = $('panel-all');
  const panelExpand = $('panel-expand');
  const panelExpandError = $('panel-expand-error');
  let inboxStatus = 'closed';
  let panelAllTimer = 0;
  function resetPanelAll() {
    clearTimeout(panelAllTimer);
    panelAllTimer = 0;
    panelAll.disabled = false;
    panelAll.textContent = '全部已读';
  }
  const panelCount = () => { const n = panelList.children.length; $('panel-count').textContent = n > 1 ? n + ' 条' : ''; };
  function dropRow(row) { row.remove(); panelCount(); if (!panelList.children.length) hidePanel(); else layoutOverlays(); }
  $('panel-close').addEventListener('click', hidePanel);
  panelAll.addEventListener('click', () => {
    panelAll.disabled = true;
    panelAll.textContent = '已清空';
    panelAllTimer = setTimeout(hidePanel, 260);
    api.dotReadAll?.(Array.from(panelList.children, row => row.dataset.id).filter(Boolean));
  });
  function setInboxStatus(status) {
    const wasExpanded = inboxStatus === 'open' || inboxStatus === 'opening';
    inboxStatus = status;
    panelExpand.disabled = status === 'opening';
    panelExpand.textContent = status === 'opening' ? '…' : status === 'open' ? '⤡' : '⤢';
    const label = status === 'opening' ? '正在放大' : status === 'open' ? '收起' : '放大';
    panelExpand.title = label;
    panelExpand.setAttribute('aria-label', label);
    panelExpand.setAttribute('aria-expanded', String(status === 'open'));
    panelExpandError.textContent = status === 'blocked' ? '全屏或开会时暂不放大' : '消息窗口没打开，点放大重试';
    panelExpandError.hidden = (status !== 'error' && status !== 'blocked') || panelExpand.hidden;
    if (status === 'closed' && wasExpanded && !panelEl.hidden && !panelExpand.hidden && !document.hasFocus()) hidePanel();
    layoutOverlays();
  }
  panelExpand.addEventListener('click', () => {
    if (inboxStatus === 'open') { api.inboxCollapse(); return; }
    setInboxStatus('opening');
    api.inboxExpand();
  });
  api.onInboxStatus?.(setInboxStatus);
  api.onPanelRemove?.(ids => {
    if (panelEl.hidden || panelExpand.hidden) return;
    const removed = new Set(ids);
    for (const row of Array.from(panelList.children)) if (removed.has(row.dataset.id)) row.remove();
    panelCount();
    if (!panelList.children.length && !panelAllTimer) hidePanel(); else layoutOverlays();
  });
  // Esc、点到桌宠窗口外（窗口失焦）都关面板；没处理的留在小圆点里。
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (inboxStatus === 'open' || inboxStatus === 'opening') { e.preventDefault(); api.inboxCollapse(); }
    else if (!panelEl.hidden) { e.preventDefault(); hidePanel(); }
  });
  window.addEventListener('blur', () => {
    if (!panelEl.hidden && (panelExpand.hidden || !['opening', 'open'].includes(inboxStatus))) hidePanel();
  });

  // ---------- 正在跑的会话（2026-11-09） ----------
  const busyEl = $('busy');
  function showBusy(n) {
    // 有会话状态灯时由灯代替「N 个在跑」；拿不到会话列表时（旧主进程、测试注入）仍显示这条。
    // 安静档只留小圆点：灯藏起来后也不能退回旋转的「N 个在跑」（r27e）。
    const on = n > 0 && !state.peeking && state.mode !== 'quiet' && !lampList.length;
    busyEl.hidden = !on;
    if (on) $('busy-text').textContent = n + ' 个在跑';
  }

  // ---------- 会话状态灯（2026-11-17 r27c） ----------
  // 每个会话一盏：转圈=在跑、绿=答完、橙=出错、紫色呼吸=等你确认（2026-12-05）；点灯直达那个会话。超过 6 盏合并成数字，点一下展开全部。
  const lampsEl = $('lamps');
  const LAMP_MAX = 6, LAMP_TEXT = { ask: '等你确认，点开处理', run: '在跑', done: '答完了，点开看', err: '出错了，点开看' };
  let lampList = [], lampKey = '', lampExpanded = false, lampCollapseTimer = 0;
  const lampPrev = new Map();
  // 类名不能直接用 ask：与「问助理」输入框的 .ask 样式撞名，等你灯写成 asking。
  const lampCls = st => st === 'ask' ? 'asking' : st;
  function lampDot(st) { const el = document.createElement('i'); el.className = 'lamp ' + lampCls(st); return el; }
  function showLamps(list) {
    lampList = Array.isArray(list) ? list.filter(l => l && l.id && LAMP_TEXT[l.st]) : [];
    const merged = lampList.length > LAMP_MAX && !lampExpanded;
    const key = (merged ? 'M' : 'L') + JSON.stringify(lampList);
    if (key === lampKey) return;
    lampKey = key;
    lampsEl.textContent = '';
    lampsEl.classList.toggle('merged', merged);
    if (merged) {
      const count = { ask: 0, run: 0, done: 0, err: 0 };
      for (const l of lampList) count[l.st]++;
      for (const st of ['ask', 'run', 'done', 'err']) {
        if (!count[st]) continue;
        const span = document.createElement('span'); span.appendChild(lampDot(st)); span.appendChild(document.createTextNode(String(count[st])));
        lampsEl.appendChild(span);
      }
      lampsEl.title = lampList.length + ' 个会话：' + (count.ask ? '等你确认 ' + count.ask + '，' : '') + '在跑 ' + count.run + '，答完 ' + count.done + '，出错 ' + count.err + '。点开看每一个';
    } else {
      lampsEl.title = '';
      for (const l of lampList) {
        const el = lampDot(l.st);
        el.dataset.lamp = l.id;
        el.title = (l.title || '会话') + '（' + LAMP_TEXT[l.st] + '）';
        const prev = lampPrev.get(l.id);
        if (prev && prev !== l.st && !reducedMotion.matches) el.classList.add('lit');
        lampsEl.appendChild(el);
      }
    }
    lampPrev.clear();
    for (const l of lampList) lampPrev.set(l.id, l.st);
    lampsEl.hidden = !lampList.length;
    // 只有「在跑」的灯：平时收起（敲键盘的姿态已经说明在干活），鼠标停上来再显示（2026-12-11 清爽二期）。
    lampsEl.classList.toggle('only-run', lampList.length > 0 && lampList.every(l => l.st === 'run'));
  }
  function clickLamp(target) {
    const lamp = target && target.closest && target.closest('[data-lamp]');
    if (lamp) { lampExpanded = false; hideLampPop(true, true); api.openSession?.(lamp.dataset.lamp); return; }
    if (lampsEl.classList.contains('merged')) {
      hideLampPop(true);   // 展开后的灯列不能被速览盖住
      lampExpanded = true; showLamps(lampList); layoutOverlays();
      clearTimeout(lampCollapseTimer);
      lampCollapseTimer = setTimeout(() => { lampExpanded = false; showLamps(lampList); layoutOverlays(); }, 8000);
    }
  }

  // ---------- 会话灯悬停速览（2026-12-05 桌宠专项） ----------
  // 灯只有 12px，原来要一盏盏等系统提示才知道是哪个会话。鼠标在灯条上停 200ms 冒出清单：等你确认 > 出错 > 在跑 > 答完，
  // 每行写会话名、状态和多久了；点一行直达。离开灯条和清单 350ms 后收起。
  const lampPopEl = $('lamp-pop');
  const POP_ORDER = { ask: 0, err: 1, run: 2, done: 3 }, POP_MAX = 8;
  let lampPopTimer = 0, lampPopHideTimer = 0;
  function agoText(at) {
    const min = Math.floor(Math.max(0, Date.now() - (Number(at) || 0)) / 60000);   // at 是主进程的墙钟毫秒，不能用 performance.now
    if (!(Number(at) > 0)) return '';
    return min < 1 ? '刚刚' : min < 60 ? min + ' 分钟' : Math.floor(min / 60) + ' 小时' + (min % 60 ? (min % 60) + ' 分' : '');
  }
  function popStatus(l) {
    const ago = agoText(l.at);
    if (l.st === 'ask') return ago && ago !== '刚刚' ? '等你确认 · ' + ago : '等你确认';
    if (l.st === 'run') return ago ? (ago === '刚刚' ? '刚开始跑' : '在跑 ' + ago) : '在跑';
    if (l.st === 'err') return '出错了';
    return '答完了';
  }
  function renderLampPop() {
    lampPopEl.textContent = '';
    const list = lampList.slice().sort((a, b) => (POP_ORDER[a.st] ?? 9) - (POP_ORDER[b.st] ?? 9));
    for (const l of list.slice(0, POP_MAX)) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'lp-row'; row.dataset.lamp = l.id;
      const dot = lampDot(l.st); row.appendChild(dot);
      const name = document.createElement('b'); name.textContent = l.title || '会话'; row.appendChild(name);
      const st = document.createElement('span'); st.className = 'lp-st ' + lampCls(l.st); st.textContent = popStatus(l); row.appendChild(st);
      if (l.st === 'ask' && l.hint) row.title = l.hint;
      lampPopEl.appendChild(row);
    }
    if (list.length > POP_MAX) {
      const more = document.createElement('div'); more.className = 'lp-more';
      more.textContent = '还有 ' + (list.length - POP_MAX) + ' 个，点灯条展开全部';
      lampPopEl.appendChild(more);
    }
  }
  function showLampPop() {
    if (!lampList.length || state.peeking || pressing || lifted || !panelEl.hidden || !askEl.hidden) return;
    renderLampPop();
    lampPopEl.hidden = false;
    hideQuick();
    layoutOverlays();
  }
  // release：鼠标可能还停在刚消失的速览上，交还点穿（同 hidePanel）；按住拖动时不能交还。
  function hideLampPop(now_, release) {
    clearTimeout(lampPopTimer); lampPopTimer = 0;
    if (now_) { clearTimeout(lampPopHideTimer); lampPopHideTimer = 0; const was = !lampPopEl.hidden; lampPopEl.hidden = true; if (was && release) setHit(false); return; }
    if (!lampPopEl.hidden && !lampPopHideTimer) lampPopHideTimer = setTimeout(() => { lampPopHideTimer = 0; lampPopEl.hidden = true; }, 350);
  }
  function lampPopHover(kind) {
    if (kind === 'lamp' || kind === 'lamppop') {
      clearTimeout(lampPopHideTimer); lampPopHideTimer = 0;
      if (lampPopEl.hidden && !lampPopTimer && kind === 'lamp') lampPopTimer = setTimeout(() => { lampPopTimer = 0; showLampPop(); }, 200);
    } else hideLampPop(false);
  }
  function placeLampPop({ H, visL, visR, lampBox }) {
    const w = Math.min(232, visR - visL);
    lampPopEl.style.width = w + 'px';
    const h = lampPopEl.offsetHeight || 0;
    const anchorL = lampBox ? lampBox.left : visL;
    lampPopEl.style.left = clampNum(anchorL, visL, visR - w).toFixed(1) + 'px';
    // 优先放在灯条上方；上面放不下就贴着窗口顶边（会盖住几盏灯，清单里都有）。
    let bottom = lampBox ? lampBox.bottom + lampBox.height + 6 : 40;
    if (bottom + h > H - 4) bottom = Math.max(4, H - 4 - h);
    lampPopEl.style.bottom = bottom.toFixed(1) + 'px';
  }

  // ---------- 事件道具（2026-11-17 r27c） ----------
  // 正在说的这条配一件道具（答完举牌、等回复冒「…」、出错感叹号加汗、新版本礼盒、硬盘容量条），没在说时开会戴耳机、额度低亮低电量。
  // 道具挂在身体里、跟着身体一起动；位置按当前帧的透明度轮廓算，帧变了只在挪动超过 1.5 像素时才重写位置。
  const propsEl = $('props');
  const { prop: propOf, stateProp } = window.HubPetNotices;
  let propKind = '', propBubble = '', propParts = [], propGeom = null, propPos = '', propInputs = '';
  function propAction(kind) {
    if (reducedMotion.matches) return;
    const t = now();
    // 出错：身体一抖；硬盘：轻抖一下；等回复：歪头招手；新版本：轻跳一下。答完的欢呼由「开心」姿态自己跳。
    if (kind === 'err') script = { start: t, dur: 520, fn: s => ({ x: 4 * Math.sin(Math.PI * 8 * s) * (1 - s), rot: 0, y: 0, sx: 1, sy: 1 }) };
    else if (kind === 'disk') script = { start: t, dur: 900, fn: s => ({ x: 3 * Math.sin(Math.PI * 6 * s) * (1 - s), rot: 0, y: 0, sx: 1, sy: 1 }) };
    else if (kind === 'wait') script = { start: t, dur: 1800, fn: s => ({ rot: 5 * Math.sin(Math.PI * 3 * s) * (1 - s * 0.4), y: 0, sx: 1, sy: 1 }) };
    else if (kind === 'gift') hops.push({ start: t + 60, dur: 380, height: 12 });
    wake();
  }
  function updateProp() {
    const kind = stateProp(state);
    const bid = state.bubble && propOf(state.bubble) ? state.bubble.id : '';
    if (kind === propKind && bid === propBubble) return;
    const fresh = kind && (kind !== propKind || bid !== propBubble);
    propKind = kind; propBubble = bid; propGeom = null; propPos = '';
    propsEl.textContent = ''; propParts = [];
    if (fresh) propAction(kind);
  }
  function renderProps() {
    const frames = visual && frameGeometry.get(visual.url);
    const geom = frames && frames[visual.spec.sheet ? Math.max(0, visual.shown) : 0];
    const show = !!(propKind && geom && !state.peeking && pose !== 'peek' && visual.spec.sheet !== 'dock-right');
    propsEl.hidden = !show;
    // 缓存键含帧几何、大小、头饰、有无卡片（r27d）：缩放、换头饰、卡片出现/收起时都要重算，不能只看帧。
    if (!show) return;
    const size = Math.round(150 * (Number(state.scale) || 1));
    const headKey = !headEl.hidden && headEl.naturalWidth ? headEl.currentSrc || headEl.src : '';
    const evo = state.growth && state.growth.evolution;
    const inputKey = size + '|' + headKey + '|' + (evo && evo.width || 0) + '|' + (state.bubble ? 1 : 0);
    if (geom === propGeom && inputKey === propInputs) return;
    propGeom = geom; propInputs = inputKey;
    // 头饰高出头顶的部分：头饰底边压进头部 18%，按图片宽高比算，不读排版。
    let crown = 0;
    if (!headEl.hidden && headEl.naturalWidth) {
      const e = state.growth && state.growth.evolution;
      if (e && e.width) crown = geom.width * e.width * headEl.naturalHeight / headEl.naturalWidth * 0.82;
    }
    const parts = window.HubPetProps.layout(propKind, geom, { crown, bubble: state.bubble });
    // 卡片和气泡的下沿在身体方框上方 6px：头很高的形象（兔子）道具会钻到卡片底下，往下挪到卡片下沿之下。
    if (state.bubble) for (const p of parts) {
      const vb = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(p.svg);
      const w = p.wf ? p.wf * size : p.w * size / 150, h = vb ? w * Number(vb[2]) / Number(vb[1]) : w;
      const top = p.y * size + p.ty / 100 * h;
      if (top < 6) p.y += (6 - top) / size;   // 留出弹出、招手动画的余量
    }
    const pos = size + ':' + parts.map(p => Math.round(p.x * size / 1.5) + ',' + Math.round(p.y * size / 1.5)).join(';');
    if (pos === propPos && propParts.length === parts.length) return;
    propPos = pos;
    if (propParts.length !== parts.length) {
      propsEl.textContent = '';
      propParts = parts.map(p => { const el = document.createElement('i'); el.innerHTML = p.svg; el.firstChild.setAttribute('class', p.cls); propsEl.appendChild(el); return el; });
    }
    parts.forEach((p, i) => {
      const el = propParts[i];
      el.style.left = (p.x * 100).toFixed(2) + '%';
      el.style.top = (p.y * 100).toFixed(2) + '%';
      el.style.width = p.wf ? (p.wf * 100).toFixed(2) + '%' : (p.w * size / 150).toFixed(1) + 'px';
      el.style.transform = 'translate(' + p.tx + '%,' + p.ty + '%)';
    });
  }

  // ---------- 问助理（2026-11-09） ----------
  const meet = window.HubPetMeet ? window.HubPetMeet.create({ api, layout: () => layoutOverlays(), setHit: v => setHit(v) }) : null;
  let askMeeting = false;   // 这一问交给正在录的会议，不交给助理
  const askEl = $('ask'), askInput = $('ask-input'), askNote = $('ask-note'), askSend = $('ask-send');
  let askCloseTimer = 0, askSending = false;
  let enableAssistant = false, pendingQuestion = '';
  // 设置里的「回车键」：和主窗口同一份本机存储（renderer/composer-enter-key.js）
  const newlineMode = () => { try { return window.localStorage.getItem('hub.composerEnterKey') === 'newline'; } catch { return false; } };
  function openAsk(opts) {
    askMeeting = opts?.meeting === true;
    $('ask-title').textContent = askMeeting ? '问这场会' : '问助理';
    askInput.placeholder = askMeeting ? '比如：刚才定的时间是哪天？' : '比如：今天下午有什么会？';
    clearTimeout(askCloseTimer);
    hideQuick();
    hideLampPop(true);
    if (!panelEl.hidden) { panelEl.hidden = true; api.panelOpen?.(false); }
    askEl.hidden = false;
    askSend.disabled = false;
    enableAssistant = false; pendingQuestion = ''; askSend.textContent = askMeeting ? '问' : '交给助理';
    askNote.textContent = newlineMode() ? 'Ctrl+回车发送 · Esc 关闭' : '回车发送 · Esc 关闭';
    askNote.classList.remove('bad');
    layoutOverlays();
    setHit(true);
    setTimeout(() => askInput.focus(), 30);
  }
  function closeAsk() {
    clearTimeout(askCloseTimer);
    if (askEl.hidden) return;
    askEl.hidden = true;
    setHit(false);
    api.askClose?.();
  }
  askEl.addEventListener('submit', e => {
    e.preventDefault();
    const text = enableAssistant ? pendingQuestion : askInput.value.trim();
    if (!text) { askInput.focus(); return; }
    if (askSending) return;   // 连按回车只交一次
    askSending = true;
    askSend.disabled = true;
    askNote.textContent = askMeeting ? '正在问…' : '正在交给助理…';
    pendingQuestion = text;
    api.ask?.(text, enableAssistant, askMeeting);
  });
  askInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && (newlineMode() ? e.ctrlKey : !e.shiftKey)) { e.preventDefault(); askEl.requestSubmit(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeAsk(); }
  });
  $('ask-cancel').addEventListener('click', closeAsk);
  // 点到别处（窗口失焦）：没写字就收起，写了字的留着。
  window.addEventListener('blur', () => { if (!askEl.hidden && !askInput.value.trim()) closeAsk(); });
  api.onAskOpen?.(opts => openAsk(opts));
  api.onAskResult?.(r => {
    askSending = false;
    if (r && r.ok) {
      enableAssistant = false; pendingQuestion = ''; askSend.textContent = askMeeting ? '问' : '交给助理';
      askInput.value = '';
      askNote.textContent = askMeeting ? '问了，答好了我举牌告诉你' : '交给助理了，答好了我举牌告诉你';
      askCloseTimer = setTimeout(closeAsk, 1400);
    } else {
      askSend.disabled = false;
      enableAssistant = r?.enableAssistant === true;
      askSend.textContent = enableAssistant ? '开启助理并发送' : askMeeting ? '问' : '交给助理';
      askNote.textContent = (r && r.error) || '没交出去，再试一次';
      askNote.classList.add('bad');
    }
  });

  // ---------- 等级与进化：伴生小灵 5 阶养成 + 手绘星盘光轮 + 铭牌进阶（2026-12-09） ----------
  const lvEl = $('lv'), headEl = $('evolve-head'), wingsEl = $('evolve-wings'), auraEl = $('evolve-aura'), wheelEl = $('evolve-wheel'), spiritEl = $('evolve-spirit'), sparksEl = $('sparks'), haloEl = $('halo'), fxEl = $('fx');
  const statusCloudEl = $('status-cloud'), statusCloudImg = $('status-cloud-img'), statusCloudText = $('status-cloud-text');
  const LIVE_STATUS_UI = {
    coding: { img: 'coding', label: '写代码' },
    working: { img: 'coding', label: '干活中' },
    meeting: { img: 'meeting', label: '开会中' },
    ppt: { img: 'ppt', label: '做 PPT' },
    writing: { img: 'writing', label: '写文档' },
    research: { img: 'research', label: '查资料' },
    discuss: { img: 'writing', label: '讨论中' },
    focus: { img: 'focus', label: '专注中' },
    coffee: { img: 'coffee', label: '喝咖啡' },
    lunch: { img: 'lunch', label: '干饭中' },
    recharge: { img: 'recharge', label: '充个电' },
    stretch: { img: 'recharge', label: '伸懒腰' },
    sleep: { img: 'sleep', label: '小憩中' },
    offwork: { img: 'coffee', label: '下班啦' },
  };
  let lastLiveKey = '', statusFlashUntil = 0, statusHideTimer = 0, hoverPet = false;
  function statusCloudAllowed() {
    const ls = state.liveStatus;
    if (!ls || !LIVE_STATUS_UI[ls.status]) return false;
    if (state.peeking || pose === 'peek' || state.meeting === true || state.mode === 'quiet') return false;
    if (!bubbleEl.hidden || !card.el.hidden || !panelEl.hidden || !askEl.hidden || !quickEl.hidden) return false;
    return true;
  }
  function syncStatusCloud({ flash = false } = {}) {
    if (!statusCloudEl) return;
    const ls = state.liveStatus;
    const meta = ls && LIVE_STATUS_UI[ls.status];
    if (flash && meta) {
      statusFlashUntil = now() + 5200;
      clearTimeout(statusHideTimer);
      statusHideTimer = setTimeout(() => { statusHideTimer = 0; syncStatusCloud(); }, 5300);
    }
    const want = !!meta && statusCloudAllowed() && (hoverPet || now() < statusFlashUntil);
    if (!want) {
      statusCloudEl.classList.remove('show');
      statusCloudEl.hidden = true;
      return;
    }
    const src = '../assets/community/props/' + meta.img + '.webp';
    if (statusCloudImg.getAttribute('src') !== src) statusCloudImg.src = src;
    statusCloudText.textContent = meta.label;
    statusCloudEl.hidden = false;
    layoutOverlays();
    requestAnimationFrame(() => { if (!statusCloudEl.hidden) statusCloudEl.classList.add('show'); });
  }
  const reducedMotion = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  let headAnchor = null, evolutionRun = null, pendingEvolutionBubble = null, quietEvolutionUntil = 0;
  function cacheFrameGeometry(img, url) {
    const sheet = /\/seq-[^/]+\.webp(?:[?#].*)?$/.test(url);
    const cols = sheet ? 5 : 1, rows = cols, size = 192;
    const canvas = document.createElement('canvas'); canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true }), frames = [];
    const sw = img.naturalWidth / cols, sh = img.naturalHeight / rows;
    const ratio = Math.min(size / sw, size / sh), dw = sw * ratio, dh = sh * ratio;
    try {
      for (let f = 0; f < cols * rows; f++) {
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(img, f % cols * sw, Math.floor(f / cols) * sh, sw, sh, (size - dw) / 2, (size - dh) / 2, dw, dh);
        frames.push(window.HubPetEvolution.measure(ctx.getImageData(0, 0, size, size).data, size, size, sheet ? frames[0] : null));
      }
      frameGeometry.set(url, frames);
    } catch (_) { frameGeometry.set(url, []); /* 读不到透明度时不猜位置，隐藏装饰 */ }
  }
  function evolutionAsset(el, name) {
    if (!name || el.dataset.asset === name) return;
    el.dataset.asset = name; el.src = '../assets/hub-pet/evolve/' + name + '.webp';
  }
  function renderEvolution(t) {
    if (evolutionRun && t - evolutionRun.start >= 1200) finishEvolution(true);
    const g = state.growth, e = evolutionRun ? evolutionRun.from : g && g.evolution;
    const stage = Number(e && e.n) || 1;
    const hide = !g || !e || stage < 2 || state.peeking || pose === 'sleep' || pose === 'peek' || (visual && (visual.spec.img === 'sleep' || visual.spec.sheet === 'sleep' || visual.spec.sheet === 'dock-right'));
    // 旧贴头皇冠与僵硬横条翅膀不再视觉叠放，统一由动态光环 + 肩旁伴生星灵承接。
    headEl.hidden = true;
    wingsEl.hidden = true;
    if (auraEl) {
      auraEl.hidden = hide;
      if (!hide) auraEl.dataset.evolve = String(stage);
      else delete auraEl.dataset.evolve;
    }
    if (wheelEl) {
      const wh = (e && e.wheel) || (stage === 4 || stage === 5 ? 'wheel-gold' : stage >= 6 ? 'wheel-legend' : '');
      wheelEl.hidden = hide || !wh;
      if (!hide && wh) {
        evolutionAsset(wheelEl, wh);
        wheelEl.classList.toggle('legend', stage >= 6);
      }
    }
    if (spiritEl) {
      const sp = (e && e.spirit) || (stage >= 2 && stage <= 6 ? 'spirit-' + stage : '');
      spiritEl.hidden = hide || !sp;
      if (!hide && sp) {
        evolutionAsset(spiritEl, sp);
        spiritEl.dataset.stage = String(stage);
        spiritEl.classList.toggle('royal', stage >= 5);
      } else {
        delete spiritEl.dataset.stage;
      }
    }
    return !!evolutionRun;
  }
  function finishEvolution(reveal) {
    if (!evolutionRun) return;
    evolutionRun = null;
    bodyEl.classList.remove('evolving');
    if (reveal && state.growth && !reducedMotion.matches) {
      if (spiritEl) { spiritEl.classList.remove('evolve-pop'); void spiritEl.offsetWidth; spiritEl.classList.add('evolve-pop'); }
      celebrate(true);
    }
    if (pendingEvolutionBubble) { showBubble(pendingEvolutionBubble); pendingEvolutionBubble = null; }
  }
  function evolve(m) {
    flashGrowth();
    finishEvolution(false);
    if (reducedMotion.matches) {
      // 通知会把姿态切到开心；减少动态效果时也要抑制这次切姿态附带的连跳。
      quietEvolutionUntil = now() + 2000; script = null; hops = []; squash = null;
      return;
    }
    if (!state.growth || document.visibilityState === 'hidden') return;
    evolutionRun = { start: now(), from: m.fromEvolution || null };
    bodyEl.classList.add('evolving');
  }
  let growthKey = '';
  function showGrowth(g) {
    const key = g ? g.level + ':' + g.rank + ':' + (g.perks || []).join(',') : '';
    if (key !== growthKey) {
      growthKey = key;
      const perk = id => !!g && (g.perks || []).indexOf(id) >= 0;
      const evStage = Number(g && g.evolution && g.evolution.n) || 1;
      const lvPrefix = evStage >= 6 ? '★ ' : evStage === 5 ? '❖ ' : evStage >= 2 ? '✦ ' : '';
      lvEl.hidden = !perk('chip');
      if (g) {
        lvEl.textContent = lvPrefix + 'Lv.' + g.level;
        lvEl.dataset.evolve = String(evStage);
      } else {
        delete lvEl.dataset.evolve;
      }
      sparksEl.hidden = !perk('sparkle');
      haloEl.hidden = !perk('halo') || !!(g && g.evolution && g.evolution.n >= 2);
    }
    if (!g) finishEvolution(false);
    renderEvolution(now());
    document.body.classList.toggle('peeking', !!state.peeking);
    // 多屏时没有一条边能躲而不落到别的屏上：全屏期间原地藏起来（2026-12-11）。
    document.body.classList.toggle('peek-hide', !!state.peeking && state.dock === 'hide');
    // 贴边收起时，会话灯、在跑条、状态云这些挂件一起收起来（探出来再显示）。
    document.body.classList.toggle('tucked', !!(state.tuck && state.tuck.in));
    const tuckKey = state.tuck && state.tuck.in ? state.tuck.side : '';
    if (tuckKey !== lastTuckKey) { lastTuckKey = tuckKey; layoutOverlays(); }   // 缩进去 / 探出来：角标跟着挪
    // 躲边时悬停露出的那一截，系统提示写清为什么躲（2026-12-05）；不躲时清掉，平时悬停不冒提示。
    const why = state.peeking && typeof state.peekWhy === 'string' ? state.peekWhy : '';
    if (bodyEl.title !== why) bodyEl.title = why;
  }
  const FX_COLORS = ['#3478f6', '#ffc83d', '#ff5d7a', '#35c28a', '#9b6bff', '#ff9a3d'];
  function burst(tag, n, make) {
    const body = Math.round(150 * (Number(state.scale) || 1));
    for (let i = 0; i < n; i++) { const el = document.createElement(tag); make(el, i, body); fxEl.appendChild(el); setTimeout(() => el.remove(), 2400); }
  }
  // 撒花：从身体两侧往上喷一把彩纸，同时连跳三下
  function celebrate(big) {
    flashGrowth();
    if (reducedMotion.matches) return;
    const t = now();
    hops.push({ start: t + 40, dur: 380, height: 22 }, { start: t + 460, dur: 420, height: big ? 34 : 28 }, { start: t + 920, dur: 360, height: 16 });
    script = { start: t, dur: 1300, fn: s => ({ rot: 5 * Math.sin(Math.PI * 4 * s) * (1 - s), y: 0, sx: 1, sy: 1 }) };
    burst('i', big ? 34 : 22, (el, i, body) => {
      const left = i % 2 === 0;
      el.style.setProperty('--x', (140 + (left ? -1 : 1) * body * 0.28).toFixed(0) + 'px');
      el.style.setProperty('--y', (body * 0.45).toFixed(0) + 'px');
      el.style.setProperty('--dx', ((left ? -1 : 1) * rand(10, 95)).toFixed(0) + 'px');
      el.style.setProperty('--up', rand(50, 130).toFixed(0) + 'px');
      el.style.setProperty('--c', FX_COLORS[i % FX_COLORS.length]);
      el.style.setProperty('--d', rand(1.2, 1.9).toFixed(2) + 's');
      el.style.setProperty('--delay', (i * 0.018).toFixed(3) + 's');
    });
    wake();
  }
  // 勾完待办（2026-12-05）：小跳一下、从身体两侧撒一小把彩纸；安静档、低开销、减少动态效果时只小跳不撒花。
  function cheer() {
    if (state.peeking || pose === 'peek' || walking) return;
    hops.push({ start: now() + 30, dur: 340, height: 13, crouch: 100 });
    if (stillMode() || softGpu()) return;
    burst('i', 12, (el, i, body) => {
      const left = i % 2 === 0;
      el.style.setProperty('--x', (140 + (left ? -1 : 1) * body * 0.24).toFixed(0) + 'px');
      el.style.setProperty('--y', (6 - body * box.bottom + body * 0.45).toFixed(0) + 'px');
      el.style.setProperty('--dx', ((left ? -1 : 1) * rand(10, 60)).toFixed(0) + 'px');
      el.style.setProperty('--up', rand(40, 90).toFixed(0) + 'px');
      el.style.setProperty('--c', FX_COLORS[i % FX_COLORS.length]);
      el.style.setProperty('--d', rand(1.1, 1.5).toFixed(2) + 's');
      el.style.setProperty('--delay', (0.12 + i * 0.015).toFixed(3) + 's');
    });
  }
  function hearts() {
    burst('b', 3, (el, i, body) => {
      el.style.setProperty('--x', (140 - 22 + i * 18).toFixed(0) + 'px');
      el.style.setProperty('--y', (body * (1 - box.top) - 14).toFixed(0) + 'px');
      el.style.setProperty('--dx', ((i - 1) * 12).toFixed(0) + 'px');
      el.style.setProperty('--delay', (i * 0.12).toFixed(2) + 's');
    });
  }
  // 摸摸飘「+1」（2026-12-05）：亲密度真的 +1 时，爱心旁飘一个小「+1」，0.9 秒淡出；减少动态效果时不飘。
  // head：摸头时放在头顶那颗爱心右边；否则放在摸摸那排爱心右边。
  function plusOne(head) {
    if (reducedMotion.matches || state.peeking || pose === 'peek') return;
    const geom = currentGeom();
    burst('span', 1, (el, i, body) => {
      el.className = 'plus-one';
      el.textContent = '+1';
      const x = head ? (WIN_W - body) / 2 + body * (geom ? geom.cx : 0.5) + 10 : 140 + 30;
      const y = head ? 8 - body * box.bottom + body * (1 - (geom ? geom.top : box.top)) : body * (1 - box.top) - 10;
      el.style.setProperty('--x', x.toFixed(0) + 'px');
      el.style.setProperty('--y', y.toFixed(0) + 'px');
    });
  }
  // 单击逗它（r27f）：压一下之外，随机回一个小反应（下蹲小跳、歪头、抖一抖）。躲边、减少动态效果时只压一下。
  function pokeReact() {
    if (reducedMotion.matches || state.peeking || walking) return;
    // 形象带「元气挥手」的：待机时点一下就挥挥手，挥完回到待机（三期，2026-12-11）。
    if (pose === 'idle' && !lifted && !hugging && seqOk('wave') && (isBase('idle') || (visual && visual.spec.sheet === 'idle-life'))) {
      script = null;
      show({ ...actionSpec('wave'), restart: true, then: () => baseSpec(pose) }, { transition: 'cut' });
      return;
    }
    const t = now(), pick = Math.floor(Math.random() * 3), dir = Math.random() < 0.5 ? -1 : 1;
    if (pick === 0) hops.push({ start: t + 60, dur: 300, height: 9, crouch: 100 });
    else if (pick === 1) script = { start: t, dur: 900, fn: s => { const k = Math.sin(Math.PI * s); return { x: 1.5 * dir * k, y: 0, rot: 8 * dir * k, sx: 1, sy: 1 }; } };
    else { const move = M.IDLE_MOVES.find(m => m.name === 'shake'); script = { start: t, dur: 700, fn: s => move.fn(s, dir) }; }
  }
  // 摸头（2026-12-05）：点在身体可见轮廓的上 1/3——眯眼开心 0.8 秒、头顶冒一颗小爱心；躲边、走动时只压一下。
  let patTimer = 0;
  function headPat() {
    if (state.peeking || walking || pose === 'peek' || pose === 'sleep') return;
    if (pose !== 'happy') {
      show({ img: 'happy', pat: true });
      clearTimeout(patTimer);
      patTimer = setTimeout(() => { patTimer = 0; if (visual && visual.spec.pat && pose !== 'happy') show(baseSpec(pose)); }, 800);
    }
    if (!reducedMotion.matches) script = { start: now(), dur: 800, fn: s => { const k = Math.sin(Math.PI * s); return { y: 0, rot: 0, sx: 1 + 0.02 * k, sy: 1 - 0.035 * k }; } };
    const geom = currentGeom();
    burst('b', 1, (el, i, body) => {
      el.className = 'pat';
      el.style.setProperty('--x', ((WIN_W - body) / 2 + body * (geom ? geom.cx : 0.5) - 7).toFixed(0) + 'px');
      el.style.setProperty('--y', (8 - body * box.bottom + body * (1 - (geom ? geom.top : box.top))).toFixed(0) + 'px');
      el.style.setProperty('--dx', '0px');
    });
  }
  // 连点彩蛋（2026-12-05）：身子转着圈晃 1.2 秒、头顶三颗小星星绕圈；减少动态效果时只摆出星星、身子不晃。
  const dizzyEl = $('dizzy');
  let dizzyTimer = 0;
  function dizzy() {
    if (state.peeking || pose === 'peek') return;
    const geom = currentGeom();
    dizzyEl.style.left = ((geom ? geom.cx : 0.5) * 100).toFixed(2) + '%';
    dizzyEl.style.top = ((geom ? geom.top + geom.height * 0.08 : box.top + 0.05) * 100).toFixed(2) + '%';   // 绕着额头转，不钻到回应气泡底下
    dizzyEl.hidden = false;
    dizzyEl.classList.remove('on'); void dizzyEl.offsetWidth; dizzyEl.classList.add('on');
    clearTimeout(dizzyTimer);
    dizzyTimer = setTimeout(() => { dizzyTimer = 0; dizzyEl.hidden = true; dizzyEl.classList.remove('on'); }, 1200);
    if (reducedMotion.matches) return;
    hops = [];
    script = { start: now(), dur: 1200, fn: s => { const k = 1 - s * s, a = Math.PI * 4 * s; return { x: 3.5 * Math.sin(a) * k, y: -1.5 * (1 - Math.cos(a)) * k, rot: 7 * Math.sin(a) * k, sx: 1, sy: 1 }; } };
  }
  // 当前这一帧的透明度轮廓（比例）；还没量出来时为 null。
  function currentGeom() {
    const frames = visual && frameGeometry.get(visual.url);
    return (frames && frames[visual.spec.sheet ? Math.max(0, visual.shown) : 0]) || null;
  }
  // 点在头上还是肚子上：按身体方框（含当前变换）里的纵向比例，对照当前帧的轮廓。
  function zoneOf(y) {
    const r = bodyEl.getBoundingClientRect();
    if (!(r.height > 0)) return 'belly';
    return F.zoneAt((y - r.top) / r.height, currentGeom() || { top: box.top, height: 1 - box.top - box.bottom });
  }
  // 鼠标靠近（主进程按光标位置算好哪一侧）：侧身看过去；隔 15 秒以上重新靠近时，先下蹲再轻跳一下。
  api.onNear?.(n => {
    const side = n && n.near ? (n.side < 0 ? -1 : 1) : 0;
    const t = now();
    if (side && !nearSide && lively() && pose === 'idle' && !script && !walking && !lifted && t - lastNearHop > 15000) {
      lastNearHop = t;
      hops.push({ start: t + 40, dur: 300, height: 7, crouch: 120 });
    }
    nearSide = side;
    wake();
  });

  // 摸摸：鼠标不按键、在身上左右来回蹭两个来回算一次（主进程限 3 秒一次，确认后才冒爱心）
  let stroke = { x: 0, dir: 0, turns: 0, dist: 0, at: 0 };
  function strokeMove(x) {
    const t = now();
    if (t - stroke.at > 900) stroke = { x, dir: 0, turns: 0, dist: 0, at: t };
    const dx = x - stroke.x;
    if (Math.abs(dx) < 3) return;
    const dir = dx > 0 ? 1 : -1;
    if (stroke.dir && dir !== stroke.dir) stroke.turns++;
    stroke.dir = dir; stroke.dist += Math.abs(dx); stroke.x = x; stroke.at = t;
    if (stroke.turns >= 2 && stroke.dist >= 90) { stroke.turns = 0; stroke.dist = 0; api.pet?.(); }
  }

  // ---------- 鼠标：透明处点穿，身体、气泡、圆点、面板上才接住 ----------
  function setHit(v) { if (v !== hitNow) { hitNow = v; api.hit(v); } }
  function hitTarget(x, y) {
    const el = document.elementFromPoint(x, y);
    const node = el && el.closest('[data-hit]');
    if (!node) return null;
    const kind = node.getAttribute('data-hit');
    if (kind !== 'pet') return kind;
    // 身体的方框四角大多是透明的，只认中间一块
    const r = bodyEl.getBoundingClientRect();
    const ix = r.width * 0.16, iy = r.height * 0.12;
    return x > r.left + ix && x < r.right - ix && y > r.top + iy && y < r.bottom - 4 ? 'pet' : null;
  }
  // ---------- 悬停快捷钮（2026-11-17 r27f） ----------
  // 鼠标在身上停半秒：头顶冒出「问助理 / 看消息 / 摸摸它 / 记待办」四颗图标钮（待办不可用时三颗）；移开（离开身体和圆钮）650ms 后收起。正在说话、展开面板、问助理、拖动、躲边时不冒。
  const quickEl = $('quick'), quickN = $('quick-n');
  let quickTimer = 0, quickHideTimer = 0;
  // 安静档（含临时安静、今天静音）、开会时悬停也不冒（r27f 审查第 5 项）。
  const quickAllowed = () => state.hush !== true && state.mode !== 'quiet' && state.meeting !== true && !pressing && !lifted && !state.peeking && pose !== 'peek' && bubbleEl.hidden && card.el.hidden && panelEl.hidden && askEl.hidden;
  // 钮上的角标和「记待办」显不显示：冒出时填一次，开着时每次状态更新再填（复审 P2-1）。
  function fillQuick() {
    const n = Number(state.dots) || 0;
    quickN.hidden = !(n > 0); quickN.textContent = n > 9 ? '9+' : String(n);
    const inbox = quickEl.querySelector('[data-q="inbox"]');
    inbox.classList.toggle('empty', !(n > 0));
    quickEl.querySelector('[data-q="todo"]').hidden = state.quickTodo !== true;   // 待办不可用时不露这颗钮
  }
  function showQuick() {
    if (!quickAllowed()) return;
    fillQuick();
    quickEl.hidden = false;
    syncStatusCloud();
    layoutOverlays();
  }
  function hideQuick() {
    clearTimeout(quickTimer); clearTimeout(quickHideTimer); quickTimer = quickHideTimer = 0;
    quickEl.hidden = true;
    quickTip(null);
    syncStatusCloud();
  }
  // 钮旁小标签（2026-12-05）：鼠标移到哪颗钮上，立刻在它下方（放不下就上方）写清是干什么的，不等系统提示。
  const tipEl = $('quick-tip');
  let tipFor = null;
  function quickTipText(q) {
    const n = Number(state.dots) || 0;
    if (q === 'ask') return state.quickAsk === false ? '打开助理' : '问助理';
    if (q === 'inbox') return n > 0 ? '看消息（' + n + ' 条）' : '暂时没有消息';
    if (q === 'pet') return '摸摸它';
    if (q === 'todo') return '记待办';
    return '';
  }
  // force：状态变了（条数、钮的排布）时按原来那颗钮重算字和位置，不等下一次 mousemove。
  function quickTip(btn, force = false) {
    if (!btn || btn.hidden || quickEl.hidden || quickEl.style.visibility === 'hidden') { tipFor = null; tipEl.hidden = true; return; }
    const text = quickTipText(btn.dataset.q);
    if (!force && tipFor === btn && tipEl.textContent === text && !tipEl.hidden) return;
    tipFor = btn;
    tipEl.textContent = text;
    tipEl.hidden = false;
    const r = btn.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight, H = window.innerHeight || 340, edge = state.edge || {};
    const visL = (Number(edge.left) || 0) + EDGE_PAD, visR = Math.max(visL + 80, WIN_W - (Number(edge.right) || 0) - EDGE_PAD);
    const left = clampNum(r.left + r.width / 2 - w / 2, visL, Math.max(visL, visR - w));
    // 下方放不下、或会盖住小圆点和状态灯时放上方。
    const hits = top => [dotEl, lampsEl].some(el => { if (!el || el.hidden) return false; const o = el.getBoundingClientRect(); return o.width > 0 && left < o.right && left + w > o.left && top < o.bottom && top + h > o.top; });
    const below = r.bottom + 6 + h <= H - 4 && (!hits(r.bottom + 6) || r.top - 6 - h < 4);
    tipEl.style.left = left.toFixed(1) + 'px';
    tipEl.style.top = (below ? r.bottom + 6 : Math.max(4, r.top - 6 - h)).toFixed(1) + 'px';
  }
  // 挂件收敛（2026-12-11 清爽二期）：成长装饰（法阵、光环、伴灵、等级牌）和「在跑」的会话灯平时收起，
  // 鼠标停在桌宠、快捷钮、灯上时淡入，离开 0.8 秒后再收；升级、进化时亮 8 秒。要你处理的灯（等你确认、答完、出错）一直显示。
  let revealTimer = 0, growthFlashTimer = 0;
  function setReveal(on) {
    clearTimeout(revealTimer); revealTimer = 0;
    if (on) { document.body.classList.add('reveal'); return; }
    if (document.body.classList.contains('reveal')) revealTimer = setTimeout(() => { revealTimer = 0; document.body.classList.remove('reveal'); }, 800);
  }
  function flashGrowth() {
    clearTimeout(growthFlashTimer);
    document.body.classList.add('growth-flash');
    growthFlashTimer = setTimeout(() => { growthFlashTimer = 0; document.body.classList.remove('growth-flash'); }, 8000);
  }
  function hoverSeen(kind) {
    setReveal(!!kind);
    lampPopHover(kind);
    const nextHover = kind === 'pet';
    if (nextHover !== hoverPet) {
      hoverPet = nextHover;
      syncStatusCloud();
    }
    if (kind === 'pet' || kind === 'quick') {
      clearTimeout(quickHideTimer); quickHideTimer = 0;
      if (kind === 'pet' && quickEl.hidden && !quickTimer) quickTimer = setTimeout(() => { quickTimer = 0; showQuick(); }, 500);
    } else {
      clearTimeout(quickTimer); quickTimer = 0;
      if (!quickEl.hidden && !quickHideTimer) quickHideTimer = setTimeout(() => { quickHideTimer = 0; quickEl.hidden = true; quickTip(null); }, 650);
    }
  }
  function clickQuick(target) {
    const btn = target && target.closest && target.closest('[data-q]');
    if (!btn) return;
    const q = btn.dataset.q;
    if (q === 'inbox' && !(Number(state.dots) > 0)) { btn.classList.remove('nope'); void btn.offsetWidth; btn.classList.add('nope'); return; }
    hideQuick();
    api.quick?.(q);
  }

  let lastPointer = null;
  document.addEventListener('mousemove', e => { lastPointer = { x: e.clientX, y: e.clientY }; if (!pressing) { const hit = hitTarget(e.clientX, e.clientY); setHit(!!hit || (wheelActive() && e.ctrlKey)); hoverSeen(hit); quickTip(hit === 'quick' && e.target && e.target.closest ? e.target.closest('[data-q]') : null); if (hit === 'pet') strokeMove(e.clientX); else stroke.at = 0; } setHold(!!(e.target && e.target.closest && e.target.closest('#ncard, #bubble.has-chips'))); });
  document.addEventListener('mouseleave', () => { lastPointer = null; if (!pressing && !wheelActive()) setHit(false); hoverSeen(null); quickTip(null); setHold(false); stroke.at = 0; });
  // 窗口点穿时收不到 mousemove：主进程看到光标进了窗口方框，就把位置发过来问一次（不再用全局鼠标钩子）。
  // 接住时总要回报：主进程可能已因光标出框自行改回点穿，这时 hitNow 还是旧值。
  api.onProbe?.(p => { if (pressing || !p) return; const hit = hitTarget(Number(p.x) || 0, Number(p.y) || 0); const v = !!hit; hitNow = v; if (v) api.hit(true); hoverSeen(hit); });
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const target = hitTarget(e.clientX, e.clientY);
    // 面板、问助理输入框、卡片上的 × 都在本窗口里自己处理点击，不交给主进程（不然会被当成拖动或「点卡片打开」）。
    if (target === 'lamp' || target === 'lamppop') { clickLamp(e.target); return; }
    if (target === 'quick') { clickQuick(e.target); return; }
    if (target === 'mute') { hideQuick(); hideLampPop(true); api.menu(); return; }
    hideQuick();
    hideLampPop(true);
    if (!target || target === 'panel' || target === 'ask' || target === 'close' || target === 'chip' || target === 'meet') return;
    flushWheel();   // v3 复审 P1-2：先把滚轮最后的大小落盘，再进入按住/拖动，主进程拖动中不会再收到改大小
    pressing = true; stroke.at = 0;
    try { document.documentElement.setPointerCapture(e.pointerId); } catch (_) {}
    api.press(target, target === 'pet' ? zoneOf(e.clientY) : '');
  });
  const endPress = () => { if (!pressing) return; pressing = false; bodyEl.classList.remove('dragging'); api.release(); };
  document.addEventListener('pointerup', endPress);
  document.addEventListener('lostpointercapture', endPress);
  document.addEventListener('contextmenu', e => {
    e.preventDefault();
    if (hitTarget(e.clientX, e.clientY) === 'pet') api.menu();
  });

  // ---------- 静音挂件（2026-12-05） ----------
  // 用户常忘了自己开过静音：安静一小时 / 今天别说话 / 安静档开着时，脚边挂个半透明小月牙，悬停写清是哪种，点它打开右键菜单方便关掉。
  const muteEl = $('mute');
  function showMute(m) {
    const on = !!(m && m.title) && !state.peeking && pose !== 'peek' && !(state.focus && state.focus.until);   // 专注中由胶囊代替月牙
    muteEl.hidden = !on;
    if (on && muteEl.title !== m.title) { muteEl.title = m.title; muteEl.setAttribute('aria-label', m.title); }
  }
  // 专注胶囊（2026-12-05）：「专注 N 分」，按结束时刻每分钟自己刷新一次（不每秒重排）；悬停写「专注到 HH:MM」。
  const focusEl = $('focus-pill'), focusLeftEl = $('focus-left');
  // 落位（v4 复审 P2-1）：先放身体左侧脚边；碰到会话灯、等级角标就依次试灯右、灯左、抬高一层、可见段两头；
  // 全宽放不下再缩成只写「专注」（悬停仍看得到到几点）；实在没地方就缩写后抬高贴着可见段左边。
  function placeFocus({ side, body, visL, visR, lampBox }) {
    const H = window.innerHeight || 340, FH = 18;
    const obs = [];
    if (lampBox) obs.push([lampBox.left - 2, H - lampBox.bottom - lampBox.height - 2, lampBox.left + lampBox.width + 2, H - lampBox.bottom + 2]);
    if (!lvEl.hidden) { const r = lvEl.getBoundingClientRect(); if (r.width > 0) obs.push([r.left - 2, r.top - 2, r.right + 2, r.bottom + 2]); }
    const free = (l, t, w) => obs.every(o => l >= o[2] || l + w <= o[0] || t >= o[3] || t + FH <= o[1]);
    const put = (l, b) => { focusEl.style.left = l.toFixed(1) + 'px'; focusEl.style.bottom = b + 'px'; };
    // 先保住脚边这一层（全称、再缩写），实在放不下才抬高一层（抬高会挡到小身体的脸，放最后）。
    for (const b of [9, 30]) for (const text of [focusEl.dataset.full || focusLeftEl.textContent, '专注']) {
      if (focusLeftEl.textContent !== text) focusLeftEl.textContent = text;
      const FW = focusEl.offsetWidth || 56;
      const xs = [side + body * box.left - FW - 3];
      if (lampBox) xs.push(lampBox.left + lampBox.width + 3, lampBox.left - FW - 3);
      xs.push(visL, visR - FW);
      for (const x of xs) if (x >= visL - 0.01 && x + FW <= visR + 0.01 && free(x, H - b - FH, FW)) { put(x, b); return; }
    }
    put(visL, 30);
  }
  let focusTick = 0;
  function showFocus(f) {
    const on = !!(f && f.until > Date.now()) && !state.peeking && pose !== 'peek';
    const wasHidden = focusEl.hidden;
    focusEl.hidden = !on;
    clearTimeout(focusTick); focusTick = 0;
    if (!on) { if (!wasHidden) layoutOverlays(); return; }
    const left = Math.max(1, Math.ceil((f.until - Date.now()) / 60000));
    const text = '专注 ' + left + ' 分';
    const changed = focusEl.dataset.full !== text;
    if (changed) { focusEl.dataset.full = text; focusLeftEl.textContent = text; }
    if (focusEl.title !== f.title) { focusEl.title = f.title || ''; focusEl.setAttribute('aria-label', f.title || '专注中'); }
    if (changed || wasHidden) layoutOverlays();
    const next = (f.until - Date.now()) % 60000 || 60000;   // 下一个整分钟边界
    focusTick = setTimeout(() => showFocus(state.focus), Math.min(60000, next + 30));
  }

  // ---------- Ctrl+滚轮调大小（2026-12-05） ----------
  // 只有鼠标在身上（窗口这时才接住鼠标；别处点穿，滚轮照常滚下面的网页）且按着 Ctrl 才处理：每格 ±10%，60%–160%。
  // 每格立即发给主进程挪窗口（脚底不动），身边浮出「120%」；停手 600ms 再发一次 final 写盘，停手 1 秒标签淡出。
  const sizeTagEl = $('size-tag');
  let wheelAcc = 0, wheelTarget = null, wheelSaveTimer = 0, sizeTagTimer = 0, wheelSendTimer = 0, wheelSent = null;
  // 手势进行中（保存防抖在跑）：缩小后光标可能落到身体外，这段时间照样接住滚轮、不让窗口点穿（复审 P1-1）。
  const wheelActive = () => !!wheelSaveTimer;
  // 手势没结束就被按下：清掉定时器，立即把最后的值作为 final 发出（IPC 按发送顺序到达，先于 press）。
  function flushWheel() {
    if (!wheelSaveTimer) return;
    clearTimeout(wheelSaveTimer); wheelSaveTimer = 0;
    clearTimeout(wheelSendTimer); wheelSendTimer = 0;
    if (wheelTarget != null) api.scale?.(wheelTarget, true);
    wheelTarget = null; wheelSent = null; wheelAcc = 0;
  }
  // 每格不直接发：50ms 合并一次只发最新值，连滚时主进程不用每格都挪一次窗口（复审 P2-4）。
  function sendWheelScale() {
    wheelSendTimer = 0;
    if (wheelTarget != null && wheelTarget !== wheelSent) { wheelSent = wheelTarget; api.scale?.(wheelTarget, false); }
  }
  function showSizeTag(scale) {
    sizeTagEl.textContent = F.percent(scale);
    sizeTagEl.hidden = false;
    sizeTagEl.classList.add('on');
    layoutOverlays();
    clearTimeout(sizeTagTimer);
    sizeTagTimer = setTimeout(() => {
      sizeTagEl.classList.remove('on');
      sizeTagTimer = setTimeout(() => { sizeTagTimer = 0; if (!sizeTagEl.classList.contains('on')) sizeTagEl.hidden = true; }, 260);
    }, 1000);
  }
  document.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    lastPointer = { x: e.clientX, y: e.clientY };
    if (hitTarget(e.clientX, e.clientY) !== 'pet' && !wheelActive()) return;
    e.preventDefault();   // 也挡住 Ctrl+滚轮的页面缩放
    if (pressing || lifted || state.peeking) return;
    const n = F.wheelNotches(wheelAcc, e.deltaY);
    wheelAcc = n.acc;
    if (!n.steps) return;
    let s = wheelTarget != null ? wheelTarget : (Number(state.scale) || 1);
    for (let i = 0; i < Math.abs(n.steps); i++) s = F.wheelScale(s, n.steps > 0 ? -1 : 1);
    wheelTarget = s;
    if (!wheelSendTimer) wheelSendTimer = setTimeout(sendWheelScale, 50);
    showSizeTag(s);
    clearTimeout(wheelSaveTimer);
    setHit(true);
    wheelSaveTimer = setTimeout(() => {
      wheelSaveTimer = 0;
      clearTimeout(wheelSendTimer); wheelSendTimer = 0;
      api.scale?.(wheelTarget, true);
      wheelTarget = null; wheelSent = null; wheelAcc = 0;
      // 手势结束（v3 复审 P1-1）：窗口可能已变矮、光标坐标已过时，先交还点穿，由主进程 hoverTick 按新窗口范围重新探一次。
      if (!pressing) setHit(false);
    }, 600);
  }, { passive: false });

  // ---------- 大小与身体透明边（2026-10-18） ----------
  // 形象图四周有一圈透明边：量出看得见的身体占多大，告诉主进程按真身体贴屏幕边（不然离边还有二三十像素就停住），
  // 脚下那段透明边用来把身体往下挪，让脚踩在任务栏上沿。图是本地文件，画到画布上读透明度。
  let box = { left: 0, right: 0, top: 0, bottom: 0 };
  let sizeKey = '';
  function applySize() {
    const body = Math.round(150 * (Number(state.scale) || 1));
    const key = body + ':' + box.bottom;
    if (key === sizeKey) return;
    sizeKey = key;
    document.documentElement.style.setProperty('--body', body + 'px');
    document.documentElement.style.setProperty('--feet', Math.round(box.bottom * body) + 'px');
  }
  function measureBody(url, role) {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) return;
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const g = canvas.getContext('2d');
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, w, h).data;
        let minX = w, maxX = -1, minY = h, maxY = -1;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          if (d[(y * w + x) * 4 + 3] <= 24) continue;
          if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
        if (maxX < 0 || role !== state.role) return; // 量完时已经换了形象，这次的结果作废
        box = { left: minX / w, right: (w - 1 - maxX) / w, top: minY / h, bottom: (h - 1 - maxY) / h };
        sizeKey = '';
        applySize();
        layoutOverlays();
        api.bodyBox?.({ ...box, role });
      } catch (_) { /* 量不出来就按整张图算，和以前一样 */ }
    };
    img.src = url;
  }

  // ---------- 主进程消息 ----------
  api.onState(next => {
    // 换形象，或同一形象更新到新版本，都按换形象处理：重新量轮廓、预载新图、重新摆姿态。
    const roleChanged = next.role !== state.role || (next.roleVersion || null) !== (state.roleVersion || null);
    const prevDock = state.dock;
    const wasInterrupted = state.peeking || state.meeting;
    // lowPower 按本条消息归一化：省略＝关，关掉低开销当场恢复
    state = M.mergeMainState(state, next);
    if (sound && !state.sound) sound.suspend();   // 声音开关都关了：已建的音频挂起，不占系统音频流（复审 P2-3）
    if (sound && state.locked === true) sound.suspend();   // 锁屏、睡眠时也挂起（r2f 复审 P2-3）
    if (!wasInterrupted && (state.peeking || state.meeting) && !panelEl.hidden && !panelExpand.hidden) hidePanel();
    if (prevDock !== state.dock || roleChanged) {
      document.body.classList.toggle('dock-right', state.dock === 'right');
      document.body.classList.toggle('dock-left', state.dock === 'left');
    }
    applySize();
    if (roleChanged) {
      measureBody(asset('idle'), state.role);
      preloadRole();
      const first = !pose;
      if (first) applyPose(state.pose, true);
      else { pose = state.pose; show(baseSpec(state.pose), { transition: 'pop' }); hops.push({ start: now() + 80, dur: 360, height: 10 }); }
    } else applyPose(state.pose, false);
    // 躲着时换了躲的方向（躲边中改大小，2026-12-11 复审 P3-2）：姿态还是 peek，按新方向换贴图（扒边 / 底边站姿）。
    if (!roleChanged && prevDock !== state.dock && state.peeking && pose === 'peek' && state.pose === 'peek') show({ ...baseSpec('peek'), restart: true }, { transition: 'cut' });
    // 敲键盘时在跑的会话数跨过 3 个（或切了安静档、低开销）：换成对应节奏，不等下一次换姿态。
    if (!roleChanged && pose === 'typing' && visual && visual.spec.sheet === 'typing' && visual.spec.tempo && visual.spec.tempo !== typingTempo()) show({ ...baseSpec('typing'), restart: true }, { transition: 'cut' });
    if (evolutionRun && state.bubble && /^evolve-[2-6]$/.test(state.bubble.art || '')) pendingEvolutionBubble = state.bubble;
    else { pendingEvolutionBubble = null; showBubble(state.bubble); }
    showDots(state.dots, state.dotTones);
    if (!quickEl.hidden && !quickAllowed()) hideQuick();   // 开口说话、躲边、切安静档、开会时收起快捷钮
    else if (!quickEl.hidden) { fillQuick(); layoutOverlays(); if (tipFor) quickTip(tipFor, true); }   // 鼠标停在钮上不动时，标签跟着条数和钮的显隐刷新（复审 P2-1）
    showLamps(state.peeking || state.mode === 'quiet' ? [] : state.lamps);   // 全屏、安静档不亮会话灯（r27d）
    if (!lampPopEl.hidden) { if (lampList.length) renderLampPop(); else hideLampPop(true, true); }   // 速览开着时跟着灯更新
    showBusy(Number(state.running) || 0);
    showFocus(state.focus);
    showMute(state.mute);
    if (meet) meet.show(state.peeking ? null : state.meet);
    document.body.classList.toggle('meeting', state.meeting === true && !state.peeking);
    document.body.classList.toggle('soft-gpu', M.decorStill({ softGpu: softGpu(), lowPower: lowPower() }));   // pet.css：软件渲染或低开销时停掉无限循环的装饰动画
    if (locked()) document.body.classList.add('soft-gpu');   // 锁屏时同样停掉装饰循环动画，解锁后下一条状态按上一行复原
    document.body.classList.toggle('locked', locked());   // pet.css：锁屏时卡片倒计时条停住，和主进程暂停倒数对齐
    updateProp();
    showGrowth(state.growth);
    const nextLiveKey = state.liveStatus && state.liveStatus.status ? state.liveStatus.status : '';
    const liveChanged = nextLiveKey !== lastLiveKey;
    lastLiveKey = nextLiveKey;
    syncStatusCloud({ flash: liveChanged && !!nextLiveKey });
    layoutOverlays();
    wake();
  });
  api.onMotion(m => {
    if (!m) return;
    { const k = motionSound(m); if (k) beep(k); }
    if (m.phase === 'lift') { swingPeak = 0; lifted = true; bodyEl.classList.add('dragging'); script = null; walking = null; sitting = false; hugging = false; swingVx = drag.vx; if (seqOk('drag') || sheetNow('walk')) show(baseSpec(pose), { transition: 'cut' }); }
    else if (m.phase === 'drag') { drag.vx = M.approach(drag.vx, m.vx || 0, 16, 30); drag.vy = M.approach(drag.vy, m.vy || 0, 16, 30); }
    // 主进程替用户松手（按着时锁屏，r2f 复审 P1-2）：鼠标抬起的事件可能永远不来，按住状态一并清掉，免得锁屏时还在排帧、解锁后悬停失灵。
    else if (m.phase === 'release') { lifted = false; bodyEl.classList.remove('dragging'); if (m.forced) pressing = false; if (sheetNow('drag')) show(baseSpec(pose)); }
    // 甩出去（r27f）：飞的时候身子继续晃，落地压扁回弹；摔得重压得更扁。
    else if (m.phase === 'fly') { flying = { start: now(), dur: Number(m.durationMs) || 600 }; }
    else if (m.phase === 'land') { flying = null; squash = { start: now(), power: 0.06 + 0.1 * M.clamp(m.impact || 0, 0, 1) }; }
    else if (m.phase === 'poke') { squash = { start: now(), power: m.zone === 'head' ? 0.04 : 0.07 }; if (m.play) { if (m.zone === 'head') headPat(); else pokeReact(); } }
    else if (m.phase === 'hug') {
      hugging = m.on === true;
      clearInterval(hugHearts); hugHearts = 0;
      if (hugging) { hearts(); hugHearts = setInterval(() => { if (hugging) hearts(); }, 1100); }
      else squash = { start: now(), power: 0.06 };
    }
    // 走动（r27f）：开始迈步 / 停下；坐在窗口边上（往窗口那边靠）。
    else if (m.phase === 'walk') {
      walking = m.on === true ? { start: now(), dir: m.dir < 0 ? -1 : 1 } : null;
      if (m.on === true) sitDir = m.dir < 0 ? -1 : 1; else squash = { start: now(), power: 0.03 };
      // 形象带走路动作的：迈步时换成走路序列，停下回到当前姿态（三期，2026-12-11）。
      if (seqOk('walk') && (walking || sheetNow('walk'))) show(baseSpec(pose), { transition: 'cut' });
    }
    else if (m.phase === 'sit') sitting = m.on === true;
    else if (m.phase === 'celebrate') celebrate(m.big === true);
    else if (m.phase === 'evolve') evolve(m);
    else if (m.phase === 'dizzy') dizzy();
    else if (m.phase === 'cheer') cheer();
    else if (m.phase === 'petted') { hearts(); if (m.plus === true) plusOne(false); squash = { start: now(), power: 0.05 }; hops.push({ start: now() + 60, dur: 300, height: 8 }); }
    else if (m.phase === 'plus') plusOne(true);
    wake();
  });
  api.onPanel(p => { showPanel(p && p.items, !!(p && p.inbox)); wake(); });

  // 系统「减少动态效果」告诉主进程：开着时不在任务栏上走动。
  const sendPrefs = () => api.prefs?.({ reducedMotion: reducedMotion.matches });
  reducedMotion.addEventListener?.('change', sendPrefs);
  reducedMotion.addEventListener?.('change', () => wake());   // 关掉「减少动态效果」后恢复呼吸
  sendPrefs();

  window.__hubPetDebug = () => ({ meet: meet ? meet.debug() : null, card: cardId ? { id: cardId, title: card.title.textContent, kind: card.kind.textContent, cta: card.cta.textContent, count: card.count.textContent, bad: card.el.classList.contains('bad') } : null,
    evolution: { head: !headEl.hidden, wings: !wingsEl.hidden, aura: auraEl && !auraEl.hidden ? auraEl.dataset.evolve || '' : '', spirit: !!(spiritEl && !spiritEl.hidden), anchor: headAnchor, active: !!evolutionRun, geometry: visual && frameGeometry.get(visual.url)?.[visual.spec.sheet ? Math.max(0, visual.shown) : 0] },
    statusCloud: statusCloudEl && !statusCloudEl.hidden ? statusCloudText.textContent : '',
    busy: busyEl.hidden ? '' : $('busy-text').textContent,
    prop: propsEl.hidden ? '' : propKind, propRects: propParts.map(el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; }),
    lamps: lampsEl.hidden ? null : { merged: lampsEl.classList.contains('merged'), row: lampsEl.classList.contains('row'), items: [...lampsEl.querySelectorAll('[data-lamp]')].map(el => ({ id: el.dataset.lamp, st: el.classList.contains('asking') ? 'ask' : el.classList.contains('run') ? 'run' : el.classList.contains('err') ? 'err' : 'done' })), text: lampsEl.textContent },
    // r27f：快捷钮、鼠标靠近、钟摆、抱抱、走动、坐下、下一次小动作还有多久、最近一种新动作
    quick: quickEl.hidden || quickEl.style.visibility === 'hidden' ? null : (() => { const r = quickEl.getBoundingClientRect(); return { col: quickEl.classList.contains('col'), left: r.left, top: r.top, right: r.right, bottom: r.bottom, n: quickN.hidden ? 0 : quickN.textContent, buttons: [...quickEl.querySelectorAll('[data-q]')].map(b => { const x = b.getBoundingClientRect(); return { q: b.dataset.q, left: x.left, top: x.top, right: x.right, bottom: x.bottom }; }) }; })(),
    near: nearSide, nearTurn, swing: { ...swing }, swingPeak, hug: hugging, hugK, walking: !!walking, sitting, sitK, lively: lively(), gestureIn: Math.round(nextGestureAt - now()), lastMove, flying: !!flying, hops: hops.length,
    mute: muteEl.hidden ? '' : muteEl.title, sizeTag: sizeTagEl.hidden ? '' : sizeTagEl.textContent, dizzy: !dizzyEl.hidden,
    dotText: dotEl.hidden ? '' : dotEl.textContent, meeting: document.body.classList.contains('meeting'), ask: !askEl.hidden, askNote: askNote.textContent, panel: panelEl.hidden ? null : panelList.textContent, box, edge: state.edge, size: getComputedStyle(document.documentElement).getPropertyValue('--body').trim(), pose, layers: visual ? [visual.key] : [], opacities: visual ? [1] : [], domLayers: layersEl.children.length, frame: visual ? visual.shown : -1, swapping: !!pendingSwap, fps: raf ? 'raf' : timer ? 'timer' : 'stopped', softGpu: softGpu(), still: stillMode(), bubble: bubbleId, bubbleText: bubbleId ? bubbleText.textContent : '', bubbleTag: bubbleKind.hidden ? '' : bubbleKind.textContent, chips: bubbleId ? Array.from(chipsEl.querySelectorAll('.chip')).map(el => el.textContent) : [], dots: lastDots, transform: bodyEl.style.transform });
  api.ready();
})();
