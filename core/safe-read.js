'use strict';
// 读数据文件的两件公共小事（2026-12-30）：
// 1. 文件被杀毒、索引、同步盘短暂占用（EBUSY / EPERM / EACCES）时稍等再读。占用不是损坏，重试完仍读不到就原样抛出，
//    由调用方决定稍后再来，不能当成空文件或坏文件处理。
// 2. 内容坏了（解析不出来、不是对象）的单个记录文件：改名另存后让出原位置，好数据才写得回去，坏文件留着人工找回。
const fs = require('node:fs');
const { RETRY_CODES, renameSync, sleepSync } = require('./fs-rename-retry');

const isBusy = error => !!error && RETRY_CODES.has(error.code);

// waitMs：最多一共等多久。同步版会占住主线程，运行中调用要给得短。
function readTextSync(file, { waitMs = 150, delayMs = 15 } = {}) {
  for (let left = waitMs; ; left -= delayMs) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if (!isBusy(error) || left <= 0) throw error;
      sleepSync(Math.min(delayMs, left));
    }
  }
}
async function readText(file, { waitMs = 1000, delayMs = 25 } = {}) {
  for (let left = waitMs; ; left -= delayMs) {
    try { return await fs.promises.readFile(file, 'utf8'); }
    catch (error) {
      if (!isBusy(error) || left <= 0) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, left)));
    }
  }
}

function parseRecord(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('记录不是有效的 JSON 对象');
  return value;
}

// 只在确认内容坏了时改名成 <原名>.corrupt-<时刻>，返回新路径；文件不在、读不到或其实是好的，原样不动并返回 ''。
// 改名失败会抛出：坏文件没能留底，就不能让后面的写入盖掉它。
function setAsideCorrupt(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  try { parseRecord(text); return ''; } catch { /* 确实坏了 */ }
  let at = Date.now();
  while (fs.existsSync(`${file}.corrupt-${at}`)) at += 1;
  const kept = `${file}.corrupt-${at}`;
  renameSync(file, kept);
  // 刚读完就被别的窗口换成了好文件：放回去。
  try { parseRecord(fs.readFileSync(kept, 'utf8')); if (!fs.existsSync(file)) renameSync(kept, file); return ''; } catch { /* 照旧留底 */ }
  console.warn('[storage] 记录文件内容损坏，已另存：', kept);
  return kept;
}

module.exports = { isBusy, readTextSync, readText, parseRecord, setAsideCorrupt, sleepSync };
