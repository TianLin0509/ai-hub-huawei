'use strict';
// 只沿用年度徽章本人已授权的私聊。只在写信或本人点开取材概览时执行，不保存抽样。
const fs = require('node:fs'), path = require('node:path');
const { h16 } = require('./welink-export-import');
const { season } = require('./annual-badges-season');
const { pickNotes } = require('../session-search-year-notes');
const AB = require('./annual-badges');
const fail = message => Object.assign(new Error(message), { user: true });
const changed = () => fail('账号、年份或聊天记录范围已变化，请重新确认取材范围。');

function source(studio) {
  const home = owner => path.join(studio.service.dir, 'annual-badges', h16(owner));
  function current(previous = false) {
    if (studio.closed || studio.checking || studio.service.paused || studio.gone()) return null;
    const snap = studio.shownBy();
    if (!snap || studio.service.archive.owner() !== snap.owner) return null;
    const year = season(studio.now(), studio.env).year - (previous ? 1 : 0);
    const token = h16(JSON.stringify([snap.fingerprint, year]));
    return { token, who: h16(snap.owner), file: path.join(home(snap.owner), 'letter-' + year + '.json'), year };
  }
  // 随用户主动撤销清掉用过导入记录的信。只靠原有档案写的信保留。
  function undo(owner) {
    const dir = home(owner);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (!/^letter-\d{4}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved?.sources?.usedImports === true) fs.unlinkSync(file);
    }
  }
  function guard(scope) {
    const now = current();
    if (!scope || now?.token !== scope.token || now.who !== scope.who || now.file !== scope.file || studio.importing) throw changed();
    return studio.importNeed(scope.who);
  }
  async function confirmed(signal) {
    const pending = studio.checking;
    if (!pending) return;
    signal.throwIfAborted();
    let timer, stop;
    try {
      await Promise.race([pending, new Promise((_, reject) => {
        stop = () => reject(changed());
        signal.addEventListener('abort', stop, { once:true });
        timer = setTimeout(() => reject(fail('WeLink 账号仍在核对，请稍后重新写信。')), 30000);
      })]);
    } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
  }
  async function read(scope, { signal, check, maxChars, allowFew = false }) {
    const snap = guard(scope);
    const { archive } = studio.service;
    const index = archive.loadIndex(snap.owner), imported = archive.imports().loadIndex(snap.owner);
    let accounts = [];
    const hide = [...(snap.settings.ignoreKeywords || []), ...(snap.settings.ignoreConversations || []).map(x => x?.name)]
      .filter(Boolean).map(x => String(x).toLowerCase());
    const rows = [];
    let usedImports = false;
    const result = await studio.analyze(archive, snap.owner, snap.settings, {
      onAccounts: ids => { accounts = ids; },
      now: studio.now(), signal, onProgress() { signal.throwIfAborted(); },
      onMine(at, text, fromImport) {
        if (text.length > 1200 || /(?:转发|聊天记录|合并消息|原始消息|引用消息|^回复|^Re:|^Fw:)|^.{1,24}[:：]\s*[\r\n]/i.test(text)) return;
        if (hide.some(w => text.toLowerCase().includes(w))) return;
        rows.push({ at, text });
        if (fromImport) usedImports = true;
      },
    });
    await confirmed(signal);
    check(); guard(scope);
    const mask = require('./annual-badges-merits').nameFilter(result.people || [], accounts, [index, imported], snap.settings.ignoreConversations || []);
    rows.sort((a,b) => a.at-b.at);
    const clean = raw => mask(AB.maskSecrets(raw.normalize('NFKC')))
      .replace(/(?:@[\w\u4e00-\u9fff.-]+|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|[a-z]{0,4}\d{5,})/gi, '[已隐去]');
    // 写信需要足够的素材。职场画像和表达统计有多少看多少，也接受只有短句的对话。
    let n = pickNotes(rows, { maxChars, mask: clean });
    if (allowFew && !n.notes.length) n = pickNotes(rows, { maxChars, mask: clean, minLength: 2 });
    n.notes = n.notes.filter(row => !AB.hasSecret(row.t) && !AB.isInstruction(row.t) && !mask.hasLeak(row.t));
    n.often = [];
    if (allowFew && !n.notes.length) throw fail('没找到你在 WeLink 私聊中的发言。请导入包含本人发言的聊天记录。');
    if (!allowFew && (n.count < 12 || n.notes.length < 3)) throw fail('可用的 WeLink 本人发言太少，请先导入更多私聊。');
    return { ...n, partial: !!result.partial, usedImports, clean, leaked: text => mask.hasLeak(text) };
  }
  return { current, guard, read, undo, checking: () => !!studio.checking, confirmed };
}

// 仅把按月计数给页面预览，聊天内容和本机路径均不进入 IPC 响应。
async function outline(studio, who, forMbti = false) {
  return studio.historyWork(who, 'letter', async (_snap, signal, check) => {
    const src = source(studio), scope = src.current();
    const n = await src.read(scope, { signal, check, maxChars: 12000, allowFew: forMbti });
    check();
    const cues = [/问一下|[？?]|能否|是不是|怎么|请问/,/我们|咱们|一起/,/我来|我负责|交给我/,/谢谢|辛苦|感谢/]
      .map(re => n.notes.filter(row => re.test(row.t)).length);
    return { ok: true, who, year: scope.year, count: n.count, days: n.days, months: n.months, partial: n.partial, used: n.notes.length, cues };
  });
}
module.exports = { source, outline, changed };
