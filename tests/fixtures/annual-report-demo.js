'use strict';
// 年度报告示例档案：十二位虚构伙伴各有聊天习惯，固定种子，结果每次一样。只用于预览和测试，不含任何真实内容。
const { WelinkArchive } = require('../../core/company-assistant/archive');
const ZONE = 28800000, DAY = 86400000;
function rng(seed) { let s = seed; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const CAST = [
  { name: '云朵卷', days: 170, burst: 9, hours: [9, 19], replyThem: 40, replyMe: 60, haha: .12 },
  { name: '薄荷熊', days: 150, burst: 8, hours: [20, 25], replyThem: 200, replyMe: 100 },
  { name: '松果球', days: 140, burst: 7, hours: [10, 18], replyThem: 600, replyMe: 45, ask: .5 },
  { name: '杏仁露', days: 120, burst: 7, hours: [11, 13.5], replyThem: 300, replyMe: 200 },
  { name: '桃汽水', days: 90, burst: 8, hours: [9, 18], replyThem: 400, replyMe: 300, image: .16 },
  { name: '小纸船', days: 95, burst: 6, hours: [9, 18], replyThem: 900, replyMe: 500, long: true },
  { name: '泡芙猫', days: 60, burst: 8, hours: [10, 21], replyThem: 300, replyMe: 200, weekend: true },
  { name: '小麦穗', days: 80, burst: 5, hours: [9, 18], replyThem: 500, replyMe: 400, thanks: .3 },
  { name: '蓝莓塔', days: 55, burst: 7, hours: [14, 18], replyThem: 800, replyMe: 300, from: 200 },
  { name: '南瓜灯', days: 50, burst: 6, hours: [9, 18], replyThem: 700, replyMe: 600, file: .15 },
  { name: '星辰花', days: 30, burst: 5, hours: [9, 18], replyThem: 700, replyMe: 600 },
  { name: '月牙糖', days: 20, burst: 4, hours: [9, 18], replyThem: 700, replyMe: 600 },
];
const MINE = ['收到，我看看', '好的', '我来整理接口文档，明天下午发你', '哈哈哈哈', '这个方案的风险主要在交付时间，建议先把测试数据对齐再评审', '没问题', '仿真结果出来了，比基线好', '周报我更新了', '稍等', '谢谢！辛苦了', '评审材料放共享目录了', '这块逻辑要不要再讨论一下？', '算法那边的数据对上了', '好的，我改完版本告诉你', '收到'];
const THEIRS = ['麻烦核对一下方案', '进度怎么样', '数据我发你了', '好嘞', '评审改到周四', '版本什么时候出', '我先去开会', '可以', '接口联调好了'];
// fromDay：本机记录从一年里的第几天开始（真实用户第一次打开时通常只有最近四五个月）
function demo(dir, now = Date.now(), fromDay = 0) {
  const settings = { ignoreKeywords: [], ignoreConversations: [] }, auth = { state: 'online', login: { ok: true, uid: 'user001' } };
  const service = { dir, settings: () => settings, auth: { status: () => auth }, now: () => now };
  const archive = service.archive = new WelinkArchive(service), owner = archive.owner(), index = archive.loadIndex(owner);
  const y0 = Date.UTC(new Date(now + ZONE).getUTCFullYear(), 0, 1) - ZONE, span = Math.floor((now - y0) / DAY); let seq = 1000;
  CAST.forEach((c, i) => {
    const r = rng(7919 * (i + 3)), id = 'peer' + i, rows = [], days = new Set(); let guard = 0;
    while (days.size < Math.min(c.days, span - (c.from || 0) - 1) && guard++ < 5000) {
      const d = Math.floor((c.from || 0) + r() * (span - (c.from || 0))), wd = new Date(y0 + d * DAY + ZONE).getUTCDay();
      if ((wd === 0 || wd === 6) && r() > (c.weekend ? .9 : .06)) continue;
      if (Math.abs(Math.sin(d / 23)) < r() * .7) continue; // 有忙有闲
      days.add(d);
    }
    for (const d of [...days].sort((a, b) => a - b)) {
      let at = y0 + d * DAY + (c.hours[0] + r() * (c.hours[1] - c.hours[0])) * 3600000, mine = r() < (i % 3 ? .4 : .62);
      const n = Math.ceil(c.burst * 2 * (.4 + r() * 1.3) * (d % 61 === 17 ? 3 : 1));
      for (let k = 0; k < n; k++) {
        let t = mine ? MINE[Math.floor(r() * MINE.length)] : THEIRS[Math.floor(r() * THEIRS.length)], ct = 'TEXT_MSG';
        if (r() < (c.haha || .02)) t = '哈哈哈'; else if (r() < (c.thanks || 0)) t = '谢谢，辛苦啦'; else if (!mine && r() < (c.ask || 0)) t = '这个参数为什么这样设？';
        else if (!mine && c.long && r() < .7) t = '我把上次讨论的几条都整理了一下：先看接口的兼容，再看测试覆盖，最后对一遍数据口径，有出入的地方我标出来了';
        if (r() < (c.image || .01)) { t = '[图片]'; ct = 'IMAGE_MSG'; } else if (r() < (c.file || .004)) { t = '[文件]'; ct = 'FILE_MSG'; }
        if (at < now && at >= y0 + fromDay * DAY) rows.push({ id: String(++seq), at: Math.floor(at), a: mine ? owner : id, t, ct, ...(mine ? { m: 1 } : {}) });
        const flip = r() < .62; at += flip ? (mine ? c.replyThem : c.replyMe) * 1000 * (.3 + r() * 1.6) : 3000 + r() * 25000; if (flip) mine = !mine;
      }
    }
    archive.append(owner, { id, name: c.name, group: false }, rows);
    index.convs[id] = { name: c.name, group: false, count: rows.length, backfill: 'done', oldestAt: rows[0]?.at, newestAt: rows.at(-1)?.at };
  });
  index.createdAt = y0 + fromDay * DAY; archive.saveIndex(owner, index);
  return { service, archive, auth, settings, index, owner };
}
module.exports = { demo, CAST };
