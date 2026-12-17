'use strict';
// 交接中新开的终端里，ConPTY 先发 DA1 查询 ESC[c、PSReadLine 再发光标位置查询 ESC[6n，
// 都要等到回答才往下走。实测计数：新开的终端全部「查询有、应答 0」——
// renderer 的 xterm 这时不回答，PowerShell 就停在空屏或吞掉启动命令，30 秒后交接失败（冷交接卡住的同一根因）。
// 兜底：PTY 发出查询后 waitMs 内没有回答，主进程代答——DA1 用 xterm 的标准回答，光标位置取主进程这块 PTY 屏
// （@xterm/headless）的光标。之后 renderer 迟到的同类回答逐段剔掉，避免一问两答。
// 闸门旁路只认「对得上查询」的应答：本 PTY 确实发过、还没答完的 DA1 / DA2 / 光标位置 / OSC 10-12 颜色查询；
// 对不上的（如与光标回答同形的 Ctrl/Shift+F3、焦点进出）标 unmatched，由调用方按普通按键处理（交接中照挡）。
const DA1_QUERY_RE = /\x1b\[0?c/g;
const DA2_QUERY_RE = /\x1b\[>0?c/g;
const DSR_QUERY_RE = /\x1b\[6n/g;
const OSC_QUERY_RE = /\x1b\](1[012]);\?(?:\x07|\x1b\\)/g;
const DA1_REPLY = '\x1b[?1;2c';
// 一段应答：DA1 回答、DA2 回答、光标位置、OSC 颜色、焦点进出
const REPLY_PART_RE = /\x1b\[\?[\d;]*c|\x1b\[>[\d;]*c|\x1b\[\d+;\d+R|\x1b\](1[012]);rgb:[0-9a-f/]+(?:\x07|\x1b\\)|\x1b\[[IO]/g;

function state(pty) { return pty.hubDa ||= { pending: 0, answered: 0, pend6n: 0, answered6n: 0, pendDa2: 0, pendOsc: {} }; }

function defaultCursor(pty) {
  const screen = require('./screen');
  return screen.flush(pty).then(() => screen.cursorOf(pty));
}

// da1Only：只代答 DA1（普通终端的启动兜底用，见 session-manager「启动 DA1 代答」），其余查询照旧交给 renderer。
function onPtyOutput(pty, data, { waitMs = 500, setTimer = setTimeout, onAnswer = () => {}, cursor = defaultCursor, da1Only = false } = {}) {
  if (!pty || typeof data !== 'string' || !data) return;
  // 查询可能被拆在两块输出里（ESC 在上一块末尾）——带上上一块的尾巴一起找，只数结束在本块里的
  const tail = pty.hubDaTail || '';
  const text = tail + data;
  pty.hubDaTail = text.slice(-12);
  if (!text.includes('\x1b')) return;
  const fresh = re => [...text.matchAll(re)].filter(m => m.index + m[0].length > tail.length);
  const da = fresh(DA1_QUERY_RE).length, da2 = da1Only ? 0 : fresh(DA2_QUERY_RE).length, dsr = da1Only ? 0 : fresh(DSR_QUERY_RE).length;
  const osc = da1Only ? [] : fresh(OSC_QUERY_RE).map(m => m[1]);
  if (!da && !da2 && !dsr && !osc.length) return;
  const st = state(pty);
  st.pendDa2 += da2;
  for (const n of osc) st.pendOsc[n] = (st.pendOsc[n] || 0) + 1;
  const arm = fn => { const t = setTimer(fn, waitMs); t?.unref?.(); };
  for (let i = 0; i < da; i++) {
    st.pending++;
    arm(() => {
      if (st.pending <= 0) return;
      st.pending--; st.answered++;
      try { pty.write(DA1_REPLY); onAnswer('da'); } catch {}
    });
  }
  for (let i = 0; i < dsr; i++) {
    st.pend6n++;
    arm(async () => {
      if (st.pend6n <= 0) return;
      let pos = null;
      try { pos = await cursor(pty); } catch {}
      if (st.pend6n <= 0) return;
      // 没有这块屏（或读不到光标）就代答不了：这次查询照样销账，免得之后与光标回答同形的按键（Ctrl/Shift+F3）被当成应答放行。
      if (!pos) { st.pend6n--; return; }
      st.pend6n--; st.answered6n++;
      try { pty.write(`\x1b[${pos.row};${pos.col}R`); onAnswer('dsr'); } catch {}
    });
  }
}

// renderer 送来的协议应答：逐段对账。对上还在等的查询 → 留下；主进程已代答过的同类 → 剔掉；对不上 → 留下并标 unmatched。
// 返回 { data: 要写进 PTY 的部分（可能为空串）, unmatched, strayCpr }（strayCpr 为旧名，同 unmatched）。
function filterReply(pty, data) {
  if (typeof data !== 'string') return { data, unmatched: false, strayCpr: false };
  const st = pty?.hubDa;
  if (!st) return { data, unmatched: true, strayCpr: true };
  let unmatched = false;
  const out = data.replace(REPLY_PART_RE, (m, oscNum) => {
    if (/^\x1b\[\?[\d;]*c$/.test(m)) {
      if (st.pending > 0) { st.pending--; return m; }
      if (st.answered > 0) { st.answered--; return ''; }
    } else if (/^\x1b\[>[\d;]*c$/.test(m)) {
      if (st.pendDa2 > 0) { st.pendDa2--; return m; }
    } else if (/R$/.test(m)) {
      if (st.pend6n > 0) { st.pend6n--; return m; }
      if (st.answered6n > 0) { st.answered6n--; return ''; }
    } else if (oscNum) {
      if (st.pendOsc[oscNum] > 0) { st.pendOsc[oscNum]--; return m; }
    }
    unmatched = true; return m;
  });
  return { data: out, unmatched, strayCpr: unmatched };
}

// 兼容旧接口：整块只剩被剔掉的应答时返回 false
function acceptReply(pty, data) { return filterReply(pty, data).data !== ''; }

module.exports = { onPtyOutput, filterReply, acceptReply, DA1_REPLY };
