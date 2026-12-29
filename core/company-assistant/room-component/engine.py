"""抢订引擎：浏览器里的每一步操作。

保留旧版已经连续 18 次成功的做法（选择器、点击方式、各步等待时间），在它外面加：
  1. 登录失效识别：看不到预定表单就明确报“登录失效”，不再等超时；
  2. 网格自动标定：按会议室那一行实际出现的 30px 格子推算起点和格宽，
     页面挪位时自动跟上；标定不出来才退回旧的 472/30；
  3. 结果判定只看“点击后新出现的文字”，页面上原本就有的“成功”字样不会误判；
  4. 首选被抢走时，重新打开页面换下一间会议室再提交。
"""
import json
import math
import os
import re
import tempfile
import threading
import time
from urllib.parse import urlparse
from datetime import datetime, timedelta

from . import config as C
from .clock import wait_until

PROFILE_LOCK = threading.Lock()  # 浏览器资料夹同一时刻只能被一个浏览器用

# ---------- HUB-H w3 登录中心共享资料（2026-12-06，组件 2.2.0） ----------
# HUB-H 把它那份「登录一次、各功能共用」的 Edge 资料写进 hub-control/shared-profile.json；满足条件时预订用这份资料，
# 省得再单独登录会议室。条件：enabled、未暂停（用户没点「退出 w3 登录」）、租约没过期（HUB-H 回退到旧版后 2 小时内自动停用）、目录存在。
# 跨进程锁与 HUB-H 主进程同一协议（core/w3-login/profile-lock.js）：O_EXCL 建锁文件 {owner, token, pid, since}；
# 续租只改修改时间；超过 90 秒且资料里 Edge 的 lockfile 没被占用才可接管，接管先改名再新建；释放核对 token。
# 拿不到锁、启动失败、遇到证书错误：本次退回组件自己的 browser_profile，预订照常（到点抢订不等锁）。
SHARED_STALE_S = 90
SHARED_BEAT_S = 30
SHARED_STATE = {"inUse": 0, "generation": 0, "last": None}  # last：最近一次未登录的 {profileKind, reason, at}


def _pid_alive(pid):
    """HUB-H 主进程还在不在（Windows 用 OpenProcess 查，不发任何信号）；查不了时返回 None（只靠租约）。"""
    try:
        pid = int(pid or 0)
    except Exception:
        return False
    if pid <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except Exception:
            return None
    try:
        import ctypes
        from ctypes import wintypes
        k = ctypes.windll.kernel32
        k.OpenProcess.restype = wintypes.HANDLE
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ctypes.GetLastError() == 5  # 拒绝访问 = 进程在（别的会话）
        try:
            code = wintypes.DWORD()
            if not k.GetExitCodeProcess(h, ctypes.byref(code)):
                return None
            return code.value == 259  # STILL_ACTIVE
        finally:
            k.CloseHandle(h)
    except Exception:
        return None


def shared_profile_config():
    """读 HUB-H 写的共享资料配置；返回 dict（带 usable / paused）或 None（没有、读不懂、关着、租约过期、写它的 HUB-H 已不在）。
    hubPid 不在 = HUB-H 退出过或换成了不认识共享资料的旧版：立即停用，不等租约（复审 Codex ④）。"""
    try:
        with open(C.path("hub-control", "shared-profile.json"), encoding="utf-8") as f:
            cfg = json.load(f)
    except Exception:
        return None
    if not isinstance(cfg, dict) or not cfg.get("enabled"):
        return None
    try:
        SHARED_STATE["generation"] = int(cfg.get("generation") or 0)
    except Exception:
        pass
    if float(cfg.get("leaseUntil") or 0) < time.time() * 1000:
        return None
    hub_alive = _pid_alive(cfg.get("hubPid"))
    if hub_alive is False:
        return None
    d = str(cfg.get("profileDir") or "")
    cfg["paused"] = bool(cfg.get("paused"))
    cfg["usable"] = bool(d) and os.path.isdir(d) and not cfg["paused"]
    if cfg.get("testBlockXgate"):
        cfg["testBlockXgate"] = hub_alive is True and _isolated_test_profile(cfg.get("testDataDir"), d)
    return cfg


def _isolated_test_profile(root, profile):
    def canonical(directory):
        if not directory or not os.path.isabs(directory):
            raise ValueError("isolated test paths must be absolute")
        return os.path.normcase(os.path.realpath(directory, strict=True))

    def inside(parent, child):
        return parent != child and os.path.commonpath([parent, child]) == parent

    try:
        test_root = canonical(root)
        return (inside(canonical(tempfile.gettempdir()), test_root)
                and inside(test_root, canonical(profile))
                and inside(test_root, canonical(C.app_dir())))
    except (OSError, ValueError, TypeError):
        return False


def _browser_holds(profile_dir):
    f = os.path.join(profile_dir, "lockfile")
    try:
        fd = os.open(f, os.O_RDWR)
        os.close(fd)
        return False
    except FileNotFoundError:
        return False
    except OSError:
        return True


def _release_shared_when_closed(lock, on_release=None):
    def wait_then_release():
        while _browser_holds(lock.profile_dir):
            time.sleep(1)
        lock.release()
        if on_release:
            on_release()

    if _browser_holds(lock.profile_dir):
        threading.Thread(target=wait_then_release, daemon=True).start()
    else:
        wait_then_release()


GUARD_STALE_S = 15


def _mtime(path):
    """读不到返回 None（当作刚续过，不接管）；不存在返回 -1。"""
    try:
        return os.path.getmtime(path)
    except FileNotFoundError:
        return -1
    except OSError:
        return None


def _take_guard(file):
    """接管、释放用的极短守卫锁（与 core/w3-login/profile-lock.js 同一协议）；拿不到返回 None。"""
    guard = file + ".guard"
    try:
        fd = os.open(guard, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        try:
            os.write(fd, str(os.getpid()).encode())
        finally:
            os.close(fd)

        def un():
            try:
                os.remove(guard)
            except OSError:
                pass
        return un
    except OSError:
        m = _mtime(guard)
        if m is not None and m >= 0 and time.time() - m > GUARD_STALE_S:
            try:
                os.remove(guard)
            except OSError:
                pass
        return None


def _read_lock(file):
    try:
        with open(file, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


class SharedLock:
    def __init__(self, file, profile_dir, owner="room"):
        self.file, self.profile_dir, self.owner = file, profile_dir, owner
        self.token = os.urandom(12).hex()
        self._stop = threading.Event()
        self._beat = None

    def _create(self):
        os.makedirs(os.path.dirname(self.file), exist_ok=True)
        try:
            fd = os.open(self.file, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except OSError:
            return False
        try:
            os.write(fd, json.dumps({"owner": self.owner, "token": self.token, "pid": os.getpid(), "since": int(time.time() * 1000)}).encode("utf-8"))
        finally:
            os.close(fd)
        return True

    def _takeover(self):
        """旧锁超时 90 秒且浏览器没占用：在守卫里重读，确认仍是判定时那一份才删掉新建（复审 Codex ①）。"""
        seen = _read_lock(self.file) or {}
        m = _mtime(self.file)
        if m is None or m < 0 or time.time() - m <= SHARED_STALE_S or _browser_holds(self.profile_dir):
            return False
        un = _take_guard(self.file)
        if not un:
            return False
        try:
            cur = _read_lock(self.file) or {}
            m2 = _mtime(self.file)
            same = m2 == -1 or (m2 is not None and time.time() - m2 > SHARED_STALE_S
                                and cur.get("token", "") == seen.get("token", "") and not _browser_holds(self.profile_dir))
            if not same:
                return False
            if m2 != -1:
                os.remove(self.file)
            return self._create()
        except OSError:
            return False
        finally:
            un()

    def acquire(self, wait_s, stop=None):
        end = time.time() + max(0.0, wait_s)
        while True:
            if self._create() or self._takeover():
                break
            if time.time() >= end or (stop is not None and stop.is_set()):
                return False
            time.sleep(0.3)

        def beat():
            while not self._stop.wait(SHARED_BEAT_S):
                try:
                    if self._mine():
                        os.utime(self.file, None)
                except OSError:
                    pass
        self._beat = threading.Thread(target=beat, daemon=True)
        self._beat.start()
        return True

    def _mine(self):
        return (_read_lock(self.file) or {}).get("token") == self.token

    def release(self):
        self._stop.set()
        for attempt in range(6):
            un = _take_guard(self.file)
            if un:
                try:
                    if self._mine():
                        os.remove(self.file)
                except OSError:
                    pass
                finally:
                    un()
                return
            if not self._mine():
                return
            if attempt < 5:
                time.sleep(0.04)


def _fix_prefs(profile_dir):
    """继续上次浏览（会话 Cookie 跨重启保留）+ 上次按正常退出记（强杀过也不出恢复提示）。"""
    p = os.path.join(profile_dir, "Default", "Preferences")
    try:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        try:
            with open(p, encoding="utf-8") as f:
                prefs = json.load(f)
        except Exception:
            prefs = {}
        prefs.setdefault("session", {})["restore_on_startup"] = 1
        prof = prefs.setdefault("profile", {})
        prof["exit_type"] = "Normal"
        prof["exited_cleanly"] = True
        with open(p, "w", encoding="utf-8") as f:
            json.dump(prefs, f)
    except Exception:
        pass

TAKEN_WORDS = ("冲突", "已被预定", "已被预订", "已被占用")
ROOM_LIST_WAIT = 25.0  # 弹窗里等会议室列表出现的上限（秒）
# 只记录预定类接口：路径里排除查询、用户信息与埋点，正文截短，只写本机日志。
BOOKING_API_SKIP = ("rooms:search", "users:batchGet", "/users/", "subareas", "/areas/", "system-configs",
                    "timezones", "cacheArea", "permission", "menu")

JS_PAGE_STATE = """() => {
  const i = document.querySelector('input.ev_textField_input');
  return { form: !!(i && i.offsetWidth > 0),
           pwd: !!document.querySelector('input[type=password]'),
           url: location.href };
}"""

JS_SET_DATE = """(v) => {
  const input = document.querySelector('input.ev_datepicker_input');
  if (!input) return null;
  input.removeAttribute('readonly');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, v);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return input.value;
}"""

JS_FORM_DATE = """() => {
  const v = document.querySelector('input.ev_datepicker_input')?.value;
  return typeof v === 'string' ? v.trim().slice(0, 40) : null;
}"""


def parse_form_date(value):
    """从「2026/12/05」「2026-12-5」或带星期等后缀的文字里取出 (年, 月, 日)；取不出返回 None。"""
    m = re.search(r"(\d{4})[/-](\d{1,2})[/-](\d{1,2})", str(value or ""))
    return tuple(int(x) for x in m.groups()) if m else None


JS_LEAF_CLICK = """(t) => {
  const all = document.querySelectorAll('*');
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (el.children.length > 0) continue;
    if (el.textContent.trim() === t) { el.click(); return true; }
  }
  return false;
}"""

JS_SELECT_TEXT = """(i) => {
  const s = document.querySelectorAll('.ev_selectCom.order-time-select')[i];
  return s ? s.innerText.trim() : null;
}"""

JS_CLICK_DATE_TAB = """(d) => {
  for (const e of document.querySelectorAll('*')) {
    if (e.children.length <= 2 && e.textContent.trim().startsWith(d)) { e.click(); return true; }
  }
  return false;
}"""

JS_ROOM_Y = """(n) => {
  for (const e of document.querySelectorAll('*')) {
    if (e.children.length === 0 && e.textContent.trim() === n) {
      const r = e.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (r.height > 0 && hit && e.contains(hit)) return r.y + r.height / 2;
    }
  }
  return null;
}"""

# Only fixed fields: never copy URLs, arbitrary page text, account data or HTML.
JS_ROOM_DIAGNOSTICS = """(name) => {
  const visible = e => { const r = e.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!hit && (hit === e || e.contains(hit)); };
  const matches = [...document.querySelectorAll('body *')].filter(e => e.textContent.trim() === name);
  const date = document.querySelector('input.ev_datepicker_input')?.value || '';
  const tabs = ['可用会议室', '全部会议室', '我的收藏'];
  const active = [...document.querySelectorAll('[aria-selected="true"],.active,.is-active,.selected')]
    .map(e => e.textContent.trim()).find(t => tabs.includes(t)) || null;
  return {readyState: document.readyState, formDate: /^\\d{4}[/-]\\d{1,2}[/-]\\d{1,2}$/.test(date) ? date : null,
    activeRoomTab: active, labelMatches: matches.length,
    leafMatches: matches.filter(e => !e.children.length).length,
    visibleMatches: matches.filter(visible).length};
}"""

# 会议室那一行里所有约 30px 宽的格子的 X 坐标、宽度、是否真的显示在屏幕上
# （真实页面的网格从 0:00 排满全天，0:00–8:00 的格子在 DOM 里但被裁在可视区左边）
JS_ROW_CELLS = """(y) => {
  const xs = [], ws = [], vis = [];
  for (const e of document.querySelectorAll('div')) {
    const r = e.getBoundingClientRect();
    if (r.width >= 20 && r.width <= 60 && r.height > 0 && Math.abs(r.y + r.height / 2 - y) < 15) {
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const hit = cx >= 0 && cx < innerWidth ? document.elementFromPoint(cx, cy) : null;
      xs.push(r.x); ws.push(r.width); vis.push(!!hit && (hit === e || e.contains(hit)));
    }
  }
  return { xs, ws, vis };
}"""

JS_CELL_CLASSES = """([xs, y]) => {
  const out = [];
  for (const x of xs) {
    let f = null;
    for (const e of document.querySelectorAll('div')) {
      const r = e.getBoundingClientRect();
      if (Math.abs(r.x - x) < 5 && Math.abs(r.y + r.height / 2 - y) < 15 && r.width >= 28 && r.width <= 32) {
        f = String(e.className); break;
      }
    }
    out.push(f);
  }
  return out;
}"""

JS_CLICK_CELL = """([x, y, room]) => {
  const current = (""" + JS_ROOM_Y + """)(room);
  if (current === null || Math.abs(current - y) > 1) return false;
  for (const e of document.querySelectorAll('div')) {
    const r = e.getBoundingClientRect();
    if (Math.abs(r.x - x) < 5 && Math.abs(r.y + r.height / 2 - y) < 15 && r.width >= 28 && r.width <= 32) {
      if (/order|over/.test(e.className)) return false;
      e.click(); return true;
    }
  }
  return false;
}"""

# 「从页面读取」会议室：找出屏幕上有 8 个以上时段格子的行，取格子左边同一行最靠左的文字当会议室名
JS_LIST_ROOMS = """() => {
  const vis = e => { const r = e.getBoundingClientRect(); const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) return false;
    const h = document.elementFromPoint(cx, cy); return !!h && (h === e || e.contains(h)); };
  const cells = [];
  for (const e of document.querySelectorAll('div')) {
    const r = e.getBoundingClientRect();
    if (r.width >= 28 && r.width <= 32 && r.height >= 16 && r.height <= 60 && vis(e)) cells.push({ x: r.x, y: r.y + r.height / 2 });
  }
  cells.sort((a, b) => a.y - b.y);
  const rows = [];
  for (const c of cells) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - c.y) < 6) { last.n++; last.minx = Math.min(last.minx, c.x); }
    else rows.push({ y: c.y, n: 1, minx: c.x });
  }
  const leaves = [];
  for (const e of document.querySelectorAll('body *')) {
    if (e.children.length) continue;
    const t = (e.textContent || '').trim();
    if (!t || t.length > 40 || /^\\d{1,2}(:\\d{2})?$/.test(t)) continue;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && vis(e)) leaves.push({ t, x: r.x, right: r.right, y: r.y + r.height / 2 });
  }
  const out = [];
  for (const row of rows) {
    if (row.n < 8) continue;
    const c = leaves.filter(l => Math.abs(l.y - row.y) < 15 && l.right <= row.minx + 2).sort((a, b) => a.x - b.x);
    if (c.length && !out.includes(c[0].t)) out.push(c[0].t);
  }
  return out;
}"""

# Find the scroll owner of the visible grid, rather than wheeling at a fixed
# screen coordinate. Keep a reference during asynchronous/virtual-list paints.
JS_ROOM_SCROLL = """(action) => {
  const shown = e => { const r = e.getBoundingClientRect();
    const h = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return r.width > 0 && r.height > 0 && !!h && (h === e || e.contains(h)); };
  if (action === 'reset') delete window.__mszRoomScroll;
  let owner = window.__mszRoomScroll;
  if (owner && (!owner.isConnected || !owner.clientHeight)) owner = null;
  let rowHeight = 28;
  if (!owner) {
    const scores = new Map();
    const root = document.scrollingElement;
    for (const cell of document.querySelectorAll('div')) {
      const r = cell.getBoundingClientRect();
      if (r.width < 28 || r.width > 32 || r.height < 16 || r.height > 60 || !shown(cell)) continue;
      rowHeight = Math.max(rowHeight, r.height);
      let candidate = root;
      for (let p = cell.parentElement; p && p !== root; p = p.parentElement) {
        if (p.scrollHeight > p.clientHeight + 1 && p.clientHeight > 0
            && /auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) {
          candidate = p; break;
        }
      }
      // The document can scroll with overflow:visible; it is not an ordinary
      // overflow:auto element. A visible grid still needs a verified owner.
      if (candidate) scores.set(candidate, (scores.get(candidate) || 0) + 1);
    }
    owner = [...scores].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    window.__mszRoomScroll = owner;
  }
  let scroll = null;
  if (owner) {
    const isRoot = owner === document.scrollingElement;
    const height = isRoot ? innerHeight : owner.clientHeight;
    const r = owner.getBoundingClientRect();
    let top = isRoot ? 0 : Math.max(0, r.top + owner.clientTop);
    let bottom = isRoot ? innerHeight : Math.min(innerHeight, r.top + owner.clientTop + height);
    for (let p = isRoot ? null : owner.parentElement; p; p = p.parentElement) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) {
        const pr = p.getBoundingClientRect();
        top = Math.max(top, pr.top + p.clientTop);
        bottom = Math.min(bottom, pr.top + p.clientTop + p.clientHeight);
      }
    }
    const viewHeight = Math.max(0, Math.min(height, bottom - top));
    const blocked = !isRoot && /hidden|clip/.test(getComputedStyle(owner).overflowY);
    if (action === 'reset') owner.scrollTop = 0;
    if (action === 'next' && viewHeight > 0) owner.scrollTop += Math.max(1, Math.floor(viewHeight * .8));
    scroll = {top: owner.scrollTop, height, scrollHeight: owner.scrollHeight,
              viewHeight, rowHeight, blocked};
  }
  const names = (""" + JS_LIST_ROOMS + """)();
  const busy = [...document.querySelectorAll('[aria-busy="true"]')].some(shown);
  // Only the pager paired with this time grid can advance the read-only list.
  const bars = [...document.querySelectorAll('.ev_paging')].filter(bar => {
    const panel = bar.parentElement;
    if (!panel || panel === document.body || !bar.getClientRects().length) return false;
    // A short final page may be scrolled by the dialog surrounding this grid instead.
    if (owner && !panel.contains(owner) && !owner.contains(panel)) return false;
    let cells = 0;
    for (const cell of panel.querySelectorAll('div')) {
      const r = cell.getBoundingClientRect();
      if (r.width >= 28 && r.width <= 32 && r.height >= 16 && r.height <= 60 && shown(cell) && ++cells >= 8)
        return true;
    }
    return false;
  });
  const bar = bars[0];
  const number = (selector, pattern) => Number(bar?.querySelector(selector)?.textContent.trim().match(pattern)?.[1] || 0);
  const pager = bars.length > 1 ? {} : bar ? {
    page: number('.ev_paging_page.ev_paging_selected', /^(\\d+)$/),
    size: number('.ev_select', /^(\\d+)\\s*条\\s*\\/\\s*页$/),
    total: number('.ev_paging_count', /^总记录数\\s*[:：]\\s*(\\d+)$/)
  } : null;
  // Some grids expose page arrows and a total but no size selector.
  // A malformed selector is a different case and must fail validation.
  if (bars.length === 1 && !bar.querySelector('.ev_select')) pager.size = null;
  if (action?.menu) {
    const size = bar?.querySelector('.ev_select');
    if (!size || !shown(size) || busy || !pager || pager.page !== action.menu.page ||
        pager.size !== action.menu.size || pager.total !== action.menu.total ||
        size.closest('button,a,form,[disabled],[aria-disabled="true"]')) return false;
    size.click();
    return true;
  }
  if (action?.turn) {
    const from = action.turn;
    const arrows = bar?.querySelectorAll(action.back ? 'span[aria-label="上一页"]' : 'span[aria-label="下一页"]');
    const next = arrows?.length === 1 && arrows[0];
    if (!pager || pager.page !== from.page || pager.size !== from.size || pager.total !== from.total ||
        (action.back ? pager.page <= 1 : pager.size && pager.page * pager.size >= pager.total) || busy || !next || !shown(next) ||
        !next.querySelector(action.back ? '.ev_paging_left_arrow' : '.ev_paging_right_arrow') || next.closest('button,a,form,[disabled],[aria-disabled="true"]') ||
        getComputedStyle(next).cursor !== 'pointer') return false;
    next.click();
    // A fixed-height dialog can otherwise keep a short next page entirely above the viewport.
    if (owner?.isConnected && owner.scrollTop > 0) owner.scrollTop = 0;
    return true;
  }
  return {names, scroll, busy, pager};
}"""

# Fully rendered grids can go straight to the desired row. Virtual lists
# and separate name columns still use the overlapping viewport scan.
JS_ROOM_SEEK = """(name) => {
  const owner = window.__mszRoomScroll;
  if (!owner?.isConnected || owner === document.scrollingElement ||
      owner.scrollHeight <= owner.clientHeight) return false;
  const labels = [...owner.querySelectorAll('*')].filter(
      e => !e.children.length && e.offsetWidth && e.textContent.trim() === name);
  if (labels.length !== 1) return false;
  const r = labels[0].getBoundingClientRect(), top = owner.scrollTop;
  owner.scrollTop += r.y + r.height / 2 - owner.getBoundingClientRect().y - owner.clientHeight / 2;
  return top !== owner.scrollTop;
}"""

# Only a visible size menu opened from the verified grid. Never click a
# matching number from the building, time or location selectors.
JS_ROOM_SIZES = r"""(pick) => {
  const options = [];
  for (const e of document.querySelectorAll('.ev_popup_container .ev_popup_option')) {
    const m = e.innerText.trim().match(/^(\d+)\s*条\s*\/\s*页$/);
    if (!m || !e.offsetWidth || e.closest('button,a,form,[disabled],[aria-disabled="true"]')) continue;
    const r = e.getBoundingClientRect();
    if (e.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))) options.push([+m[1],e]);
  }
  if (!pick) return options.map(([n]) => n);
  const matches = options.filter(([n]) => n === pick);
  if (matches.length !== 1) return false;
  matches[0][1].click();
  return true;
}"""

JS_CLICK_BUTTON = """(t) => {
  for (const b of document.querySelectorAll('button')) {
    if (b.textContent.trim() === t && b.offsetWidth > 0 && !b.disabled) { b.click(); return true; }
  }
  return false;
}"""

# 与旧版一致：只认文字为「预定」且可见的按钮
JS_CLICK_BOOK = """() => {
  for (const b of document.querySelectorAll('button')) {
    if (b.textContent.trim() === '预定' && b.offsetWidth > 0) { b.click(); return true; }
  }
  return false;
}"""

JS_HAS_BOOK_BUTTON = """() => {
  for (const b of document.querySelectorAll('button')) {
    if (b.textContent.trim() === '预定' && b.offsetWidth > 0) return true;
  }
  return false;
}"""

JS_VISIBLE_TEXTS = """() => {
  const s = new Set();
  for (const el of document.querySelectorAll('*')) {
    if (el.offsetWidth > 0) {
      const t = el.textContent.trim();
      if (t.length > 2 && t.length < 100) s.add(t);
    }
  }
  return [...s];
}"""

# 只看 baseline 里没有的文字；判定词与旧版一致
JS_RESULT = """(base) => {
  const old = new Set(base);
  let err = null;
  for (const el of document.querySelectorAll('*')) {
    const t = el.textContent.trim();
    if (t.length < 100 && t.length > 2 && el.offsetWidth > 0 && !old.has(t)) {
      if (t.includes('成功')) return { s: 'success', m: t };
      if (!err && (t.includes('失败') || t.includes('冲突') || t.includes('已被预定') || t.includes('已被预订') || t.includes('已被占用'))
          && el.getBoundingClientRect().y > 100) err = t;
    }
  }
  return err ? { s: 'error', m: err } : { s: 'unknown' };
}"""


# 「地域」设置的三级，对应弹窗筛选行「位置」后面的三个下拉（2026-11-22 公司真实页面只读探针）。
AREA_LEVELS = ("国家/地区", "城市", "楼宇")
SEP = "|@|"  # JS_AREA_LEAVES 里文字与坐标的分隔符

# 弹窗筛选行里的下拉框，按从左到右：位置/按关键字、国家/地区、城市、楼宇。
JS_AREA_SELECTS = """() => {
  let tab = null;
  for (const e of document.querySelectorAll('body *')) {
    if (e.children.length <= 1 && e.textContent.trim() === '全部会议室' && e.getBoundingClientRect().height > 0) { tab = e; break; }
  }
  const dlg = (tab && tab.closest('.ev_Dialog_PanelContent')) || document.querySelector('.ev_Dialog_PanelContent');
  if (!dlg) return null;
  const all = [...dlg.querySelectorAll('.ev_selectCom')].filter(e => !e.classList.contains('order-time-select'))
    .map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height,
      text: (e.innerText || '').trim().replace(/\\s+/g, ' ') }; })
    .filter(s => s.w > 0 && s.h > 0);
  if (!all.length) return { selects: [] };
  const top = Math.min(...all.map(s => s.y));
  return { selects: all.filter(s => Math.abs(s.y - top) < 8).sort((a, b) => a.x - b.x) };
}"""

# 页面上所有短叶子文字带坐标；点开下拉前后取差集就是选项（选项列表可能整体滚动到可视区外，只要求有尺寸）。
# 带坐标是因为下拉框自己显示的当前值与选项同名。
JS_AREA_LEAVES = """() => {
  const s = [];
  for (const e of document.querySelectorAll('body *')) {
    if (e.children.length) continue;
    const t = (e.textContent || '').trim();
    if (!t || t.length > 60) continue;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) s.push(t + '|@|' + Math.round(r.x) + ',' + Math.round(r.y));
  }
  return s;
}"""


# 点选项：同名文字里取横坐标最接近该下拉的那个（下拉框自己显示的当前值也可能同名）。
JS_AREA_PICK = """([t, x, y]) => {
  let best = null, gap = 1e9;
  for (const e of document.querySelectorAll('body *')) {
    if (e.children.length || (e.textContent || '').trim() !== t) continue;
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (e.closest('.ev_selectCom') && Math.abs(r.y - y) < 8) continue;
    const g = Math.abs(r.x - x);
    if (g < gap) { gap = g; best = e; }
  }
  if (!best) return false;
  best.scrollIntoView({ block: 'center' });
  best.click();
  return true;
}"""


def _origin_file():
    return C.path("area_origin.json")


def load_area_origin():
    """第一次切换地域前网页原来的「国家/地区、城市、楼宇」；没有或读不了返回 None。"""
    try:
        with open(_origin_file(), encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, list) and len(data) == len(AREA_LEVELS) and all(isinstance(x, str) and x for x in data):
            return data
    except (OSError, ValueError):
        pass
    return None


def save_area_origin(texts):
    if len(texts) == len(AREA_LEVELS) and all(texts):
        tmp = _origin_file() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(texts, f, ensure_ascii=False)
        os.replace(tmp, _origin_file())


def clear_area_origin():
    try:
        os.remove(_origin_file())
    except OSError:
        pass


def match_area(options, want):
    """「北京」能匹配「北京(Beijing)」，「beijing」也行；完全一致优先，其次括号前后任一半一致，最后唯一包含。"""
    want = (want or "").strip()
    if not want:
        return None
    low = want.lower()
    if want in options:
        return want
    def halves(o):
        head, _, tail = o.partition("(")
        return {head.strip().lower(), tail.rstrip(")").strip().lower()} - {""}
    hits = [o for o in options if low in halves(o)]
    if len(hits) == 1:
        return hits[0]
    hits = [o for o in options if low in o.lower() and not o.startswith("不限")]
    return hits[0] if len(hits) == 1 else None


class StopRequested(Exception):
    pass


class LoginRequired(Exception):
    """reason：password-page（真停在登录页）/ timeout / net-error / paused；profile_kind：shared（HUB-H w3 资料）/ own。"""

    def __init__(self, msg="", reason="password-page", profile_kind="own"):
        super().__init__(msg)
        self.reason = reason
        self.profile_kind = profile_kind
        SHARED_STATE["last"] = {"profileKind": profile_kind, "reason": reason, "at": int(time.time() * 1000)}


class BackupLate(Exception):
    """预备候选到了截止时刻还没备好：放弃这一间，首选照常提交。"""


def _short(e):
    s = str(e).strip().splitlines()
    return s[0][:160] if s else type(e).__name__


class Booker:
    def __init__(self, cfg, log, stop_event, clock):
        self.cfg = cfg
        self.log = log
        self.stop = stop_event
        self.clock = clock
        adv = cfg["高级"]
        self.factor = float(adv.get("等待倍率", 1.0) or 1.0)
        self.url = adv.get("网址") or C.DEFAULT_URL
        self._reset_grid()
        gh, gm = map(int, str(adv.get("网格起始时间", "08:30")).split(":"))
        self.grid_start_h = gh + gm / 60
        self._room_state = self._grid_anchor = None
        self.pw = None
        self.ctx = None
        self.page = None
        self._locked = False
        self.warnings = []
        # 共享资料：use_shared=False 时只用自己的资料（组件自己的登录窗口）；短暂等锁后可用自己的资料继续。
        self.use_shared = True
        self.lock_wait_s = 4.0
        self.profile_kind = "own"
        self._shared_lock = None
        self._force_own = False
        os.makedirs(C.path("screenshots"), exist_ok=True)

    # ---------- 基础 ----------
    def _check_deadline(self):
        d = getattr(self, "deadline", None)
        if d is not None and time.time() > d:
            raise BackupLate("离开放时刻太近")

    def _cap(self, ms):
        """有截止时刻（预备候选）时，把浏览器等待上限压到截止前。"""
        d = getattr(self, "deadline", None)
        return ms if d is None else max(1000, min(ms, int((d - time.time()) * 1000)))

    def sleep(self, s):
        end = time.time() + s * self.factor
        while True:
            if self.stop.is_set():
                raise StopRequested()
            self._check_deadline()
            left = end - time.time()
            if left <= 0:
                return
            time.sleep(min(0.1, left))

    def sleep_real(self, s):
        """整点提交阶段的等待不受测试倍率影响。"""
        f, self.factor = self.factor, 1.0
        try:
            self.sleep(s)
        finally:
            self.factor = f

    def warn(self, msg):
        self.warnings.append(msg)
        self.log(msg, "warn")

    def shot(self, name):
        try:
            p = C.path("screenshots", name + ".png")
            self.page.screenshot(path=p)
            return p
        except Exception:
            return None

    def _launch_shared(self, sh, headless):
        """用 HUB-H 的 w3 资料起 Edge；成功返回 True，任何问题返回 False（调用方退回自己的资料）。"""
        d = sh["profileDir"]
        lock = SharedLock(sh.get("lockFile") or os.path.join(os.path.dirname(d), "profile.lock"), d)
        if not lock.acquire(self.lock_wait_s, self.stop):
            self.log("HUB-H 的 w3 登录资料正被占用，本次用组件自己的登录", "warn")
            return False
        # 拿到锁后再读一次：等锁期间用户可能在 HUB-H 里退出了 w3 登录（代际变了 / 暂停 / 关掉 / 资料已删），
        # 这时不用共享资料（复审 Codex ④）；组件从不自己新建这份资料。
        again = shared_profile_config()
        if (not again or not again.get("usable") or again.get("profileDir") != d
                or int(again.get("generation") or 0) != int(sh.get("generation") or 0)):
            lock.release()
            self.log("HUB-H 的 w3 登录在等待期间有变化，本次用组件自己的登录", "warn")
            return False
        try:
            if _browser_holds(d):
                raise RuntimeError("Edge 正在使用共享登录资料")
            _fix_prefs(d)
            # 只用 Edge 内核打开 Edge 资料；不忽略证书错误（不把关闭证书校验的会话混进 w3 资料）。
            self.ctx = self.pw.chromium.launch_persistent_context(user_data_dir=d, channel="msedge", headless=headless,
                                                                 viewport={"width": 1400, "height": 900}, args=["--restore-last-session"])
            if sh.get("testBlockXgate"):
                for pat in ("**://localhost:18080/**", "**://127.0.0.1:18080/**", "**://[::1]:18080/**"):
                    self.ctx.route(pat, lambda route: route.abort())
            self._shared_lock = lock
            self.profile_kind = "shared"
            self.shared_generation = int(again.get("generation") or 0)
            SHARED_STATE["inUse"] += 1
            self.log("已用 HUB-H 的 w3 登录（Edge）打开")
            return True
        except Exception as e:
            self.log(f"用 HUB-H 的 w3 登录启动 Edge 没成功（{_short(e)}），本次用组件自己的登录", "warn")
            try:
                if self.ctx:
                    self.ctx.close()
            except Exception:
                pass
            self.ctx = None
            _release_shared_when_closed(lock)
            return False

    def launch(self, headless=None):
        if not PROFILE_LOCK.acquire(timeout=120):
            raise RuntimeError("浏览器资料夹一直被占用：请先关掉本程序打开的登录浏览器窗口")
        self._locked = True
        from playwright.sync_api import sync_playwright
        sh = shared_profile_config() if self.use_shared and not self._force_own else None
        if sh and sh.get("paused"):
            self.log("HUB-H 里已退出 w3 登录：本次用组件自己的登录")
        if sh and sh.get("usable"):
            if headless is None:
                headless = bool(self.cfg["高级"].get("无界面", False))
            self.pw = sync_playwright().start()
            if self._launch_shared(sh, headless):
                self.page = self.ctx.pages[0] if self.ctx.pages else self.ctx.new_page()
                for extra in list(self.ctx.pages[1:]):
                    try:
                        extra.close()
                    except Exception:
                        pass
                self.page.set_default_timeout(15000)
                self.watch_booking_api(self.page)
                return
            try:
                self.pw.stop()
            except Exception:
                pass
            self.pw = None

        adv = self.cfg["高级"]
        if headless is None:
            headless = bool(adv.get("无界面", False))
        order = {
            "自动": [("msedge", "Edge"), ("chrome", "Chrome"), (None, "内置 Chromium")],
            "Edge": [("msedge", "Edge")],
            "Chrome": [("chrome", "Chrome")],
            "内置Chromium": [(None, "内置 Chromium")],
        }.get(adv.get("浏览器", "自动"), [("msedge", "Edge"), ("chrome", "Chrome"), (None, "内置 Chromium")])
        self.pw = sync_playwright().start()
        last = None
        for ch, name in order:
            kw: dict = dict(
                user_data_dir=C.path("browser_profile"),
                headless=headless,
                viewport={"width": 1400, "height": 900},
                args=["--ignore-certificate-errors"],
                ignore_https_errors=True,
            )
            if ch:
                kw["channel"] = ch
            try:
                self.ctx = self.pw.chromium.launch_persistent_context(**kw)
                self.log(f"已启动浏览器：{name}")
                break
            except Exception as e:
                last = e
                msg = _short(e)
                if "already in use" in msg or "ProcessSingleton" in msg or "lock" in msg.lower():
                    self.close()
                    raise RuntimeError("登录用的浏览器资料夹正被另一个浏览器窗口占用，请关掉它后重试")
                self.log(f"{name} 启动失败：{msg}", "warn")
        if self.ctx is None:
            self.close()
            raise RuntimeError(f"找不到可用的浏览器（Edge、Chrome 都没启动成功）：{_short(last)}")
        self.page = self.ctx.pages[0] if self.ctx.pages else self.ctx.new_page()
        self.page.set_default_timeout(15000)
        self.watch_booking_api(self.page)

    def close(self):
        if self.profile_kind == "shared" and self.ctx:
            # 共享资料：先把所有标签（含预备候选页）带到空白页，下次「继续上次浏览」只恢复空白页。
            for p in list(self.ctx.pages):
                try:
                    p.goto("about:blank", timeout=2000)
                except Exception:
                    pass
        for fn in (lambda: self.ctx and self.ctx.close(), lambda: self.pw and self.pw.stop()):
            try:
                fn()
            except Exception:
                pass
        self.ctx = self.pw = self.page = None
        if self._shared_lock:
            def mark_closed():
                SHARED_STATE["inUse"] = max(0, SHARED_STATE["inUse"] - 1)
            _release_shared_when_closed(self._shared_lock, mark_closed)
            self._shared_lock = None
        self.profile_kind = "own" if not self._shared_lock else self.profile_kind
        if self._locked:
            self._locked = False
            PROFILE_LOCK.release()

    # ---------- 登录 ----------
    def wait_for_form(self, timeout=45):
        deadline = time.time() + timeout
        pwd_since = None
        while time.time() < deadline:
            if self.stop.is_set():
                raise StopRequested()
            self._check_deadline()
            try:
                st = self.page.evaluate(JS_PAGE_STATE)
            except Exception:
                st = None  # 页面正在跳转
            if st and st["form"]:
                return True, ""
            if st and st["pwd"]:
                pwd_since = pwd_since or time.time()
                if time.time() - pwd_since > 6:
                    self._why_kind = "password-page"
                    return False, "页面停在了登录页"
            else:
                pwd_since = None
            time.sleep(0.5)
        self._why_kind = "timeout"
        return False, f"等了 {timeout} 秒仍没看到预定表单（可能登录已失效，或内网/VPN 没连上）"

    def open_page(self, retry=False):
        t0 = time.time()
        if retry:
            # goto(the same hash URL) is a same-document navigation: the failed
            # booking's modal still intercepts form clicks. Reload the document
            # and use the newly rendered form instead of the initial 8 s floor.
            self.page.reload(wait_until="domcontentloaded", timeout=15000)
            self.calibrated = False
            ok, why = self.wait_for_form(timeout=15)
        else:
            self.goto_main(timeout=self._cap(60000))
            ok, why = self.wait_for_form(timeout=self._cap(45000) / 1000)
        if not ok:
            self.shot("login_required")
            raise LoginRequired(why, reason=getattr(self, "_why_kind", "password-page"), profile_kind=self.profile_kind)
        if retry:
            return
        # 旧版固定等 8 秒让页面数据加载完，这里保留这个下限
        rest = 8 - (time.time() - t0) / self.factor
        if rest > 0:
            self.sleep(rest)

    def goto_main(self, timeout=60000):
        """打开会议室页；共享资料遇到证书错误时关掉、本次改用自己的资料（原来的参数）重开再打开一次。"""
        try:
            self.page.goto(self.url, wait_until="domcontentloaded", timeout=timeout)
        except Exception as e:
            if self.profile_kind == "shared" and "ERR_CERT" in str(e):
                self.log("用 HUB-H 的 w3 登录打开会议室遇到证书错误，本次改用组件自己的登录", "warn")
                self.close()
                self._force_own = True
                self.launch()
                self.page.goto(self.url, wait_until="domcontentloaded", timeout=timeout)
            elif any(k in str(e) for k in ("ERR_NAME", "ERR_CONNECTION", "ERR_INTERNET", "ERR_TIMED_OUT", "ERR_PROXY", "ERR_ADDRESS")):
                raise LoginRequired(f"会议室页面没有打开（{_no_query(_short(e))}）", reason="net-error", profile_kind=self.profile_kind)
            else:
                raise

    # ---------- 表单 ----------
    def fill_form(self, topic, date_slash, start, hours, minutes):
        loc = self.page.locator("input.ev_textField_input").first
        loc.click()
        loc.fill("")
        loc.fill(topic)
        self.sleep(0.5)

        v = self.page.evaluate(JS_SET_DATE, date_slash)
        self.page.keyboard.press("Escape")
        self.sleep(1)
        if v != date_slash:
            self.warn(f"日期框写入后显示的是「{v}」，不是 {date_slash}")

        for idx, val in enumerate([start, f"{int(hours):02d}", f"{int(minutes):02d}"]):
            self.page.locator(".ev_selectCom.order-time-select").nth(idx).click()
            self.sleep(1)
            if not self.page.evaluate(JS_LEAF_CLICK, val):
                self.warn(f"下拉框 {idx + 1} 里没找到选项「{val}」")
            self.sleep(0.5)
            shown = self.page.evaluate(JS_SELECT_TEXT, idx)
            if shown is not None and val not in shown:
                self.warn(f"下拉框 {idx + 1} 选完后显示「{shown}」，期望「{val}」")
        self.log(f"已填表：{topic}｜{date_slash}｜{start} 起 {int(hours)} 小时 {int(minutes)} 分")

    # ---------- 会议室弹窗 ----------
    def open_room_dialog(self, date_slash):
        self.page.locator("button.ev_button.primary", has_text="添加会议室").first.click()
        self.sleep(4)
        if not self.page.evaluate(JS_CLICK_DATE_TAB, date_slash):
            self.warn(f"会议室弹窗里没找到日期 {date_slash} 的标签，按弹窗默认日期继续")
        self.sleep(2)
        if self.apply_area():
            self.page.evaluate(JS_CLICK_DATE_TAB, date_slash)
            self.sleep(1)
        self.wait_room_list(date_slash)

    # ---------- 地域（2026-11-22）----------
    def _area_selects(self, need=1 + len(AREA_LEVELS)):
        for _ in range(20):
            info = self.page.evaluate(JS_AREA_SELECTS)
            if info and len(info["selects"]) >= need:
                return info["selects"]
            self.sleep_real(0.3)
        raise RuntimeError("会议室弹窗里没找到「国家/地区、城市、楼宇」三个筛选框，地域没切换；请把截图和日志发给 Hub 反馈")

    def _choose(self, index, want, label):
        """点开第 index 个筛选框，按 want 选项（或「不限…」）点选。返回实际选中的文字。"""
        for attempt in range(3):
            sel = self._area_selects(index + 1)[index]
            before = set(self.page.evaluate(JS_AREA_LEAVES))
            self.page.mouse.click(sel["x"] + sel["w"] / 2, sel["y"] + sel["h"] / 2)
            options, t0 = [], time.monotonic()
            while time.monotonic() - t0 < 6:
                self.sleep_real(0.3)
                options = []
                for key in self.page.evaluate(JS_AREA_LEAVES):
                    text = key.split(SEP)[0]
                    if key not in before and text not in options:
                        options.append(text)
                if options:
                    break
            pick = match_area(options, want) if want else next((o for o in options if o.startswith("不限")), None)
            if pick:
                if pick == sel["text"]:
                    self.page.keyboard.press("Escape")
                    return pick
                if not self.page.evaluate(JS_AREA_PICK, [pick, sel["x"], sel["y"]]):
                    self.page.keyboard.press("Escape")
                    raise RuntimeError(f"{label}下拉里找到了「{pick}」但点不中，地域没切换")
                self.sleep(1.5)
                actual = self._area_selects(index + 1)[index]["text"]
                if actual != pick:
                    raise RuntimeError(f"{label}选择「{pick}」后仍显示「{actual}」，请按网页上的写法修改「会议室所在地域」")
                return pick
            self.page.keyboard.press("Escape")
            if options and attempt == 2:
                matches = [o for o in options if want and want.lower() in o.lower() and not o.startswith("不限")]
                if len(matches) > 1:
                    shown = "、".join(matches[:12]) + ("…" if len(matches) > 12 else "")
                    raise RuntimeError(f"{label}「{want}」匹配到多个选项：{shown}。请按网页上的完整写法修改「会议室所在地域」")
                shown = "、".join(options[:12]) + ("…" if len(options) > 12 else "")
                raise RuntimeError(f"{label}下拉里没有「{want}」，可选的有：{shown}。请按网页上的写法修改「会议室所在地域」")
            self.sleep(1.5)  # 上级刚改过，下级选项可能还在加载
        raise RuntimeError(f"{label}下拉没有展开或选项没加载出来，地域没切换；请稍后重试")

    def apply_area(self):
        """按「地域」设置在弹窗里逐级选好国家/地区、城市、楼宇再点「查询」。
        从没设过就完全不动；设过又清空时切回第一次切换前网页原来的地域（记在 area_origin.json）。

        真实页面（11-22 只读探针）：弹窗筛选行依次是「位置/按关键字」和三级级联下拉，各级都有「不限…」选项。
        显式指定上级而下级留空时选下级的「不限…」，免得保留网页记住的旧楼宇。返回是否改过。
        """
        area = self.cfg.get("地域") or {}
        wants = [str(area.get(k) or "").strip() for k in AREA_LEVELS]
        origin = load_area_origin()
        restoring = not any(wants)
        if restoring:
            # 网页会把最后一次选的地域记在服务器上（11-22 真机：选完即 POST cacheArea）。
            # 清空设置后回到第一次切换前网页原来的地域，没切换过就完全不动。
            if not origin:
                return False
            wants = origin
        if self._area_selects(1)[0]["text"] != "位置":
            self._choose(0, "位置", "筛选方式")
        if not restoring and not origin:
            save_area_origin([s["text"] for s in self._area_selects()[1:1 + len(AREA_LEVELS)]])
        changed, done = False, []
        for i, (label, want) in enumerate(zip(AREA_LEVELS, wants)):
            current = self._area_selects()[i + 1]["text"]
            # 只有完整相等才能直接跳过；别名/包含匹配须展开全部候选，不能让当前值掩盖歧义。
            if want and current == want:
                done.append(current)
                continue
            if not want and not any(wants[:i]):
                done.append(current)
                continue
            if not want and current.startswith("不限"):
                done.append(current)
                continue
            done.append(self._choose(i + 1, want, label))
            changed = changed or done[-1] != current
        if changed:
            if not self.page.evaluate(JS_CLICK_BUTTON, "查询"):
                raise RuntimeError("地域选好了，但弹窗里没找到「查询」按钮")
            self.sleep(2)
            self.log(("已切回原来的会议室地域：" if restoring else "已切换会议室地域：") + " / ".join(done))
        if restoring:
            clear_area_origin()
        return changed

    def wait_room_list(self, date_slash, timeout=ROOM_LIST_WAIT):
        """等实际网格出现。优先会议室可能在可视区外，甚至在下一页。"""
        self._room_state = None
        self._grid_anchor = None
        t0 = time.monotonic()
        nudged = False
        while True:
            if self.stop.is_set():
                raise StopRequested()
            self._check_deadline()
            try:
                state = self.page.evaluate(JS_ROOM_SCROLL, "snapshot")
            except Exception:
                state = None  # 页面正在重绘
            if state and state["names"] and not state["busy"]:
                waited = time.monotonic() - t0
                if waited >= 0.5:
                    self.log(f"会议室列表加载较慢，多等了 {waited:.1f} 秒才出现")
                self._room_state = self._start_room_list()
                return time.monotonic() - t0
            waited = time.monotonic() - t0
            if waited >= timeout:
                self.warn(f"等了 {timeout:.0f} 秒，弹窗里仍没出现会议室列表")
                return None
            if not nudged and waited >= timeout / 2:
                nudged = True
                try:
                    self.page.evaluate(JS_CLICK_DATE_TAB, date_slash)
                except Exception:
                    pass
            self.sleep_real(0.3)

    def _start_room_list(self):
        state = self._room_top(time.monotonic() + 6)
        pager = state.get("pager")
        self._validate_pager(pager, 1, None)
        if not pager:
            return state
        # Anchor the logical half-hour column before a resize or page change.
        # The following page may move horizontally by more than one cell.
        if self.cfg["高级"].get("自动标定网格", True):
            y = self.page.evaluate(JS_ROOM_Y, state["names"][0])
            if y is not None:
                self._reset_grid()
                self._calibrate(y)
        if not pager["size"] or pager["total"] <= pager["size"]:
            return state
        if not self.page.evaluate(JS_ROOM_SCROLL, {"menu": pager}):
            return state
        options = []
        for _ in range(6):
            options = self.page.evaluate(JS_ROOM_SIZES, 0)
            if options:
                break
            self.sleep_real(0.1)
        larger = [n for n in options if n > pager["size"]]
        if not larger:
            if options:
                self.page.evaluate(JS_ROOM_SCROLL, {"menu": pager})
            return state
        size = min((n for n in larger if n >= 60), default=max(larger))
        if not self.page.evaluate(JS_ROOM_SIZES, size):
            raise RuntimeError("会议室读取未完成：无法确认每页条数，请重新打开会议室列表")
        self.log(f"会议室列表从每页 {pager['size']} 间切到 {size} 间")
        state = self._room_top(time.monotonic() + ROOM_LIST_WAIT, size=size)
        self._validate_pager(state.get("pager"), 1, (size, pager["total"]))
        return state

    def _reset_grid(self):
        adv = self.cfg["高级"]
        self.grid_x0 = float(adv.get("网格起点X", 472))
        self.cell_w = float(adv.get("格子宽度", 30))
        self.calibrated = False

    def _calibrate(self, y):
        """找出「网格起始时间」（默认 8:30）那一格的 X 坐标和格宽。

        一行格子不一定从 8:30 开始：真实页面从 0:00 排满全天，只是滚到 8:30 才显示。
        所以不能把这一行的第一格当成 8:30（v2.0.0 的错误，订成了 5:30–7:30），而是：
          1. 旧坐标（472）上正好有一个显示着的格子 → 沿用旧坐标，只校正格宽（旧版 18 次全成功的定位）；
          2. 旧坐标上没有显示着的格子（页面挪位）→ 取屏幕上能看见的第一格当 8:30；
          3. 判断不出哪些格子在屏幕上 → 不标定，按旧坐标。
        选完格子后 prepare() 还会核对表单上的时间，对不上就不提交。
        """
        data = self.page.evaluate(JS_ROW_CELLS, y)
        xs, vis = [], []
        for x, w, v in sorted(zip(data["xs"], data["ws"], data["vis"])):
            if 28 <= w <= 32:
                if xs and x - xs[-1] <= 3:
                    vis[-1] = vis[-1] or v
                else:
                    xs.append(x)
                    vis.append(v)
        if len(xs) < 6:
            return
        # 找最长一段等间距的格子（下标区间）
        runs, s = [], 0
        for i in range(1, len(xs) + 1):
            if i == len(xs) or not (27 <= xs[i] - xs[i - 1] <= 33 and (i - s < 2 or abs((xs[i] - xs[i - 1]) - (xs[s + 1] - xs[s])) <= 2)):
                runs.append((s, i))
                s = i
        s, e = max(runs, key=lambda r: r[1] - r[0])
        if e - s < 6:
            return
        run, rvis = xs[s:e], vis[s:e]
        step = (run[-1] - run[0]) / (len(run) - 1)
        shown = [x for x, v in zip(run, rvis) if v]
        hidden = len(run) - len(shown)
        if not shown:
            self.log(f"自动标定：这一行有 {len(run)} 个格子，但判断不出哪些显示在屏幕上，按旧坐标 {self.grid_x0:.0f}/{self.cell_w:.0f}", "warn")
            return
        near = [x for x in shown if abs(x - self.grid_x0) <= 3]
        anchor = getattr(self, "_grid_anchor", None)
        if anchor:
            count, index = anchor
            if len(run) != count:
                raise RuntimeError("会议室翻页后时段格子数量发生变化，已停止提交")
            x0 = run[index]
            how = "按首页同一时段重新定位"
        elif near:
            x0 = near[0]
            how = "旧坐标上就是格子，沿用"
        else:
            x0 = shown[0]
            how = "旧坐标上没有显示的格子，取屏幕上第一格当网格起始时间"
        detail = f"（这一行共 {len(run)} 格，其中 {hidden} 格不在屏幕上）" if hidden else ""
        if abs(x0 - self.grid_x0) > 3 or abs(step - self.cell_w) > 1:
            self.log(f"自动标定：网格起点 {self.grid_x0:.0f}→{x0:.0f}，格宽 {self.cell_w:.0f}→{step:.1f}，{how}{detail}", "warn")
        else:
            self.log(f"自动标定：网格起点 {x0:.0f}、格宽 {step:.1f}，与旧标定一致{detail}")
        self._grid_anchor = (len(run), run.index(x0))
        self.grid_x0, self.cell_w = x0, step
        self.calibrated = True

    def check_form_time(self, start, hours, minutes):
        """选完会议室后核对表单上的开始时间和时长。真实页面以选中的格子为准改写表单，
        格子选错时这里会显示错的时间。返回不一致的说明，一致或读不到返回空串。"""
        want = [start, f"{int(hours):02d}", f"{int(minutes):02d}"]
        shown = [self.page.evaluate(JS_SELECT_TEXT, i) for i in range(3)]
        bad = [f"{s}（应为 {w}）" for w, s in zip(want, shown) if s is not None and w not in s]
        return "、".join(bad)

    def check_form_date(self, date_slash):
        """选完会议室后核对表单日期仍是目标日期。日期是直接写进日期框的（不翻日历），
        网页不接受（例如超出可订天数）或选格子时被改回别的日子，这里就对不上。
        返回表单上显示的日期；一致、读不到或认不出格式时返回空串，不拦提交。"""
        try:
            shown = self.page.evaluate(JS_FORM_DATE)
        except Exception:
            return ""
        got, want = parse_form_date(shown), parse_form_date(date_slash)
        return shown if got and want and got != want else ""

    def slot_xs(self, start, total_min):
        h, m = map(int, start.split(":"))
        first = int(((h + m / 60) - self.grid_start_h) * 2)
        n = max(1, math.ceil(total_min / 30))
        return [self.grid_x0 + (first + i) * self.cell_w for i in range(n)]

    def check_room(self, room, start, total_min):
        """返回 (状态, y, xs)。状态：free / taken / missing / nogrid"""
        state = self._find_room(room)
        if not state:
            return "missing", None, None
        y = self.page.evaluate(JS_ROOM_Y, room)
        if y is None:
            return "missing", None, None
        # Never use the previous tab/page's measured origin as the reference.
        self._reset_grid()
        if self.cfg["高级"].get("自动标定网格", True):
            self._calibrate(y)
            if getattr(self, "_grid_anchor", None) and not self.calibrated:
                raise RuntimeError("会议室翻页后未能重新定位时段格子，已停止提交")
        xs = self.slot_xs(start, total_min)
        classes = self.page.evaluate(JS_CELL_CLASSES, [xs, y])
        if any(c is None for c in classes):
            return "nogrid", y, xs
        if any(("over" in c) or ("order" in c) for c in classes):
            return "taken", y, xs
        return "free", y, xs

    def pick_cells(self, xs, y, room):
        for i, x in enumerate(xs):
            if not self.page.evaluate(JS_CLICK_CELL, [x, y, room]):
                raise RuntimeError(f"第 {i + 1} 个时段格子或会议室已变化，已停止提交")
            self.sleep(1.5 if i == 0 else 0.5)
        self.sleep(1)
        if not self.page.evaluate(JS_CLICK_BUTTON, "确认"):
            raise RuntimeError("会议室弹窗里没找到可点的「确认」按钮")
        self.sleep(2)

    def prepare(self, date_slash, exclude=(), retry=False):
        """返回选中的会议室；未选到返回 None，原因由 selection_failure() 区分。"""
        cfg = self.cfg
        self.room_checks = []
        total_min = int(cfg["时长小时"]) * 60 + int(cfg["时长分钟"])
        if retry:
            self.open_page(retry=True)
        else:
            self.open_page()
        self.fill_form(cfg["主题"], date_slash, cfg["开始时间"], cfg["时长小时"], cfg["时长分钟"])
        self.open_room_dialog(date_slash)
        for room in cfg["优先会议室"]:
            if room in exclude:
                # Only the runner's confirmed booking conflicts enter exclude.
                self.room_checks.append((room, "taken"))
                continue
            st, y, xs = self.check_room(room, cfg["开始时间"], total_min)
            self.room_checks.append((room, st))
            if st == "free":
                self.log(f"选中会议室：{room}（{len(xs)} 个半小时格子都空闲）")
                self.pick_cells(xs, y, room)
                shown = self.check_form_date(date_slash)
                if shown:
                    self.shot("date_mismatch")
                    raise RuntimeError(f"预订网页没有接受目标日期 {date_slash}（表单上显示的是 {shown}），"
                                       "多半超出了该园区预订系统可订的天数范围；本次未提交，以免订错日期。"
                                       "请在「设置 · 抢订节奏」把提前天数改小后重试（截图 screenshots/date_mismatch.png）")
                bad = self.check_form_time(cfg["开始时间"], cfg["时长小时"], cfg["时长分钟"])
                if bad:
                    self.shot("time_mismatch")
                    raise RuntimeError(f"选完格子后表单时间变成了 {bad}，说明格子定位错了，已停止提交以免订错时段"
                                       "（截图 screenshots/time_mismatch.png）")
                return room
            reason = {"taken": "该时段已被占用", "missing": "弹窗里没找到这间", "nogrid": "没定位到时段格子"}[st]
            self.log(f"跳过 {room}：{reason}")
            if st in ("missing", "nogrid"):
                self.log_room_diagnostic(room, st, date_slash)
        return None

    def watch_booking_api(self, page):
        """把预定类接口的返回（状态码与正文前 200 字）写进本机运行日志，用来弄清开抢那一刻服务器怎么判。"""
        def on_response(r):
            try:
                if r.request.method != "POST" or "/meetingroom/" not in r.url:
                    return
                if any(k in r.url for k in BOOKING_API_SKIP):
                    return
                try:
                    body = " ".join(r.text().split())[:200]
                except Exception:
                    body = ""
                t = self.clock.now() if self.clock else datetime.now()
                path = urlparse(r.url).path[-80:]
                self.log(f"[预定接口] {path} → HTTP {r.status} {body}（收到时约 {t:%H:%M:%S}.{t.microsecond // 1000:03d}）")
            except Exception:
                pass
        page.on("response", on_response)

    def arm_backup(self, date_slash, exclude, deadline=None):
        """同一浏览器另开标签页，填好表、选好下一间空闲会议室但不提交。返回 (标签页, 会议室) 或 None。

        首选被占时直接在这个标签页点「预定」，不再走「重载页面→填表→开弹窗」那约 15–30 秒。
        """
        main = self.page
        self.deadline = deadline  # time.time() 口径；到点抛 BackupLate，首选不受影响
        page = self.ctx.new_page()
        page.set_default_timeout(self._cap(15000))
        self.watch_booking_api(page)
        self.page = page
        room = None
        try:
            room = self.prepare(date_slash, exclude=exclude)
        finally:
            self.page = main
            self.deadline = None
            if room is None:
                try:
                    page.close()
                except Exception:
                    pass
        return (page, room) if room else None

    def selection_failure(self):
        checks = getattr(self, "room_checks", [])
        if checks and all(state == "taken" for _, state in checks):
            return "满员", "优先列表全部被占"
        reasons = {"missing": "未找到房间", "nogrid": "未定位到时段格子"}
        detail = "；".join(f"{room}：{reasons.get(state, '状态未确认')}"
                          for room, state in checks if state != "taken")
        return "错误", "会议室识别未完成：" + (detail or "没有可检查的优先会议室") + "。请查看运行日志。"

    def log_room_diagnostic(self, room, reason, date_slash):
        data = {"room": room[:120], "reason": reason, "expectedDate": date_slash,
                "start": self.cfg["开始时间"]}
        try:
            probe = self.page.evaluate(JS_ROOM_DIAGNOSTICS, room)
            # The allowlist also protects against unexpected page/plugin results.
            for key in ("labelMatches", "leafMatches", "visibleMatches"):
                value = probe.get(key)
                if type(value) is int and 0 <= value <= 100000:
                    data[key] = value
            if probe.get("readyState") in ("loading", "interactive", "complete"):
                data["readyState"] = probe["readyState"]
            if probe.get("activeRoomTab") in ("可用会议室", "全部会议室", "我的收藏"):
                data["activeRoomTab"] = probe["activeRoomTab"]
            value = probe.get("formDate")
            if isinstance(value, str) and len(value) <= 10:
                try:
                    datetime.strptime(value.replace("-", "/"), "%Y/%m/%d")
                    data["formDate"] = value
                except ValueError:
                    pass
        except Exception:
            data["probeUnavailable"] = True
        self.log("[会议室诊断] " + json.dumps(data, ensure_ascii=False), "warn")

    def _wait_room_snapshot(self, deadline, previous=None, entering=None, size=None):
        last, since = None, time.monotonic()
        reset_after_turn = False
        while time.monotonic() < deadline:
            if self.stop.is_set():
                raise StopRequested()
            self._check_deadline()
            state = self.page.evaluate(JS_ROOM_SCROLL, "snapshot")
            key = json.dumps(state, sort_keys=True, ensure_ascii=False)
            if key != last:
                last, since = key, time.monotonic()
            scroll = state.get("scroll")
            stale = False
            if previous and scroll and previous.get("scroll"):
                delta = abs(scroll["top"] - previous["scroll"]["top"])
                stale = delta >= scroll["rowHeight"] and state["names"] == previous["names"]
            if entering:
                page, seen = entering
                current = (state.get("pager") or {}).get("page")
                # The number may advance before the old rows disappear.
                stale = current != page or not state["names"] or not seen.isdisjoint(state["names"])
                if not stale and not state["busy"] and not reset_after_turn:
                    self.page.evaluate(JS_ROOM_SCROLL, "reset")
                    reset_after_turn, last = True, None
                    continue
            if size and (state.get("pager") or {}).get("size") != size:
                stale = True
            if (state["names"] and not state["busy"] and not stale
                    and (not scroll or scroll["viewHeight"] > 0)
                    and time.monotonic() - since >= 0.8):
                return state
            self.sleep_real(0.15)
        raise RuntimeError("会议室读取未完成：页面仍在加载或列表没有稳定，请确认页面后重试")

    def _room_top(self, deadline, size=None):
        if self.stop.is_set():
            raise StopRequested()
        self.page.evaluate(JS_ROOM_SCROLL, "reset")
        state = self._wait_room_snapshot(deadline, size=size)
        if state.get("scroll") and state["scroll"]["top"] > 0:
            self.page.evaluate(JS_ROOM_SCROLL, "reset")
            state = self._wait_room_snapshot(deadline, size=size)
        return state

    @staticmethod
    def _validate_pager(pager, page, layout):
        if pager is None:
            if layout:
                raise RuntimeError("会议室读取未完成：分页栏消失，请重新打开列表")
            return None
        if (pager.get("page") != page or "size" not in pager or pager["size"] == 0 or not pager.get("total")
                or page > pager["total"]
                or (layout and layout != (pager["size"], pager["total"]))):
            raise RuntimeError("会议室读取未完成：分页信息发生变化或无法识别，请重新打开列表")
        return pager["size"], pager["total"]

    def _turn_room_page(self, pager, seen, deadline, back=False):
        if self.stop.is_set():
            raise StopRequested()
        self._check_deadline()
        action = {"turn": pager}
        if back:
            action["back"] = True
        if not self.page.evaluate(JS_ROOM_SCROLL, action):
            direction = "上一页" if back else "下一页"
            raise RuntimeError(f"会议室读取未完成：无法确认{direction}按钮，请缩小筛选范围后重试")
        page = pager["page"] + (-1 if back else 1)
        state = self._wait_room_snapshot(min(deadline, time.monotonic() + ROOM_LIST_WAIT), entering=(page, seen))
        self._validate_pager(state.get("pager"), page, (pager["size"], pager["total"]))
        return state

    def _find_room(self, room):
        """当前优先项查完才换下一间。回查时重新读网格，不能复用原坐标。"""
        state = self._room_state
        if not state or room in state["names"]:
            return state
        deadline = time.monotonic() + 30
        if self.page.evaluate(JS_ROOM_SEEK, room):
            target = self._wait_room_snapshot(deadline, previous=state)
            if target.get("pager") != state.get("pager") or room not in target["names"]:
                raise RuntimeError("会议室读取未完成：滚动后无法确认目标会议室")
            self._room_state = target
            return target
        # The pager resets scrolling before it replaces the rows. Include
        # the old page's top rows when rejecting stale content on a return.
        if state.get("scroll") and state["scroll"]["top"]:
            original = state.get("pager")
            state = self._room_top(deadline)
            if original != state.get("pager"):
                raise RuntimeError("会议室读取未完成：回到顶部时分页信息变化")
            if room in state["names"]:
                self._room_state = state
                return state
        while (state.get("pager") or {}).get("page", 1) > 1:
            state = self._turn_room_page(state["pager"], set(state["names"]), deadline, back=True)
            if room in state["names"]:
                self._room_state = state
                return state
        for state in self._room_views(state, deadline):
            self._room_state = state
            if room in state["names"]:
                return state
        return None

    def list_rooms(self):
        deadline = time.monotonic() + 30
        state = getattr(self, "_room_state", None) or self._room_top(deadline)
        return list(dict.fromkeys(name for view in self._room_views(state, deadline) for name in view["names"]))

    def _room_views(self, state, deadline):
        seen = set()
        page, layout = 1, None
        while True:
            pager = state.get("pager")
            layout = self._validate_pager(pager, page, layout)
            seen.update(state["names"])
            scroll = state.get("scroll")
            if not scroll:
                raise RuntimeError("会议室读取未完成：无法确认列表滚动区域，请确认页面后重试")
            if scroll.get("blocked") or scroll["viewHeight"] + 1 < scroll["height"]:
                raise RuntimeError("会议室读取未完成：列表被窗口或外层区域裁剪，请展开完整列表后重试")
            yield state
            # Scrolling a short last page into its footer can hide the only row.
            if (pager and len(seen) == pager["total"]
                    and (not pager["size"] or page * pager["size"] >= pager["total"])):
                return
            if scroll["top"] + scroll["height"] >= scroll["scrollHeight"] - 1:
                if not pager:
                    return
                size, total = layout
                if len(seen) > total or (size and len(seen) != min(page * size, total)):
                    raise RuntimeError("会议室读取未完成：名单与网页总数不符，请缩小筛选范围后重试")
                state = self._turn_room_page(pager, seen, deadline)
                page += 1
                # A verified new page gets its own scrolling budget.
                deadline = time.monotonic() + 30
                continue
            self.page.evaluate(JS_ROOM_SCROLL, "next")
            following = self._wait_room_snapshot(deadline, state)
            if not following.get("scroll") or following["scroll"]["top"] <= scroll["top"]:
                raise RuntimeError("会议室读取未完成：列表未能继续滚动，请确认页面后重试")
            state = following

    # ---------- 提交 ----------
    def submit(self, open_at, max_retries, interval_ms, tag):
        """等到 open_at（服务器时钟）后连续点「预定」。返回 (结果, 文案)。
        结果：success / taken / fail / unknown
        """
        try:
            self.page.bring_to_front()  # 新开的候选标签页会抢到前台；提交页放回前台免得被节流
        except Exception:
            pass
        base = self.page.evaluate(JS_VISIBLE_TEXTS)
        if open_at is not None and self.clock.now() < open_at:
            self.log(f"已就绪，等待开放时刻 {open_at:%H:%M:%S}")
            if not wait_until(self.clock, open_at, self.stop):
                raise StopRequested()
        last_err, gone, silent = None, False, False
        for attempt in range(1, max_retries + 1):
            clicked = self.page.evaluate(JS_CLICK_BOOK)
            t = self.clock.now()
            self.log(f"第 {attempt} 次点「预定」{'' if clicked else '（没找到按钮）'}  服务器时间 {t:%H:%M:%S}.{t.microsecond // 1000:03d}")
            # 原来固定等 0.5 秒再看结果；改为每 60 毫秒看一次、最多仍等 0.5 秒，结果一出来就往下走。
            seen_until = time.monotonic() + 0.5
            while True:
                st = self.page.evaluate(JS_RESULT, base)
                if st["s"] != "unknown" or time.monotonic() >= seen_until:
                    break
                self.sleep_real(0.06)
            if st["s"] == "success":
                self.shot(f"grab_success_{tag}")
                return "success", st["m"]
            self.shot(f"grab_attempt_{tag}_{attempt}")
            if st["s"] == "error":
                last_err = st["m"]
                self.log(f"页面提示：{last_err}", "warn")
                if any(w in last_err for w in TAKEN_WORDS):
                    if silent:
                        # 前面某次点击 0.5 秒内没回音、之后才说「已被预定」：可能正是自己那次订上了。
                        # 不换下一间，免得一人订两间；交给人工核验。
                        self.shot(f"grab_final_{tag}")
                        return "unknown", f"前一次点击没等到结果，随后提示「{last_err}」，可能已是自己订上，未再换房，请到 WeLink 核对"
                    # 被别人订走是终局：同一间再点只会得到同样提示（11-12、11-16 各白点 4 次、约 3 秒），立即换下一间。
                    break
            elif clicked:
                silent = True
            if not clicked and not self.page.evaluate(JS_HAS_BOOK_BUTTON):
                gone = True
                break
            self.sleep_real(interval_ms / 1000)
        self.shot(f"grab_final_{tag}")
        if last_err and any(w in last_err for w in TAKEN_WORDS):
            return "taken", last_err
        if last_err:
            return "fail", last_err
        if gone:
            return "unknown", "「预定」按钮消失了但没看到成功提示，可能已成功，需人工确认"
        return "unknown", "点了预定但页面没有给出成功或失败提示"


# 登录窗口专用（2026-12-04）：预定表单可见且页面上没有可见的密码框才算登好；登录页即便用了同一套输入框样式也不会被误判成功。
JS_LOGIN_STATE = """() => {
  const seen = el => !!(el && el.offsetWidth > 0 && el.offsetHeight > 0);
  return { form: seen(document.querySelector('input.ev_textField_input')),
           pwd: [...document.querySelectorAll('input[type=password]')].some(seen) };
}"""

# 登录窗口底部的提示条（只在这次登录用的浏览器里加，不挡点击）：说清在这里登录、登好自动关闭、可以直接关窗。
LOGIN_HINT_TEXT = "请在此窗口完成会议室网页登录（工号密码或扫码都可以），登录成功后窗口会自动关闭并回到 Hub；不想登了直接关掉窗口即可。"
JS_LOGIN_HINT = """(text) => {
  if (window.top !== window) return;
  const put = () => {
    if (!document.body || document.getElementById('msz-login-hint')) return;
    const bar = document.createElement('div');
    bar.id = 'msz-login-hint';
    bar.textContent = text;
    bar.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;'
      + 'max-width:760px;padding:8px 16px;border-radius:8px;background:#1f2937;color:#fff;opacity:.92;'
      + 'font:14px/1.5 "Microsoft YaHei",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;';
    document.body.appendChild(bar);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', put); else put();
}"""


def _open_pages(ctx, gone=None):
    """登录浏览器里还开着的标签页；浏览器确实断开（gone 里记了 context 的 close 事件）时返回空表。
    读标签页偶尔出错而浏览器还连着时返回 None：这一轮不下结论，下一轮再看，不当成用户关了窗口。
    （持久化资料夹启动的 context 没有 browser 对象可查 is_connected，用 close 事件判断断开。）"""
    try:
        return [p for p in ctx.pages if not p.is_closed()]
    except Exception:
        return [] if gone and gone.get("closed") else None


def _no_query(text):
    """日志里的网址只留到路径：去掉 ? 和 # 之后的部分（统一登录跳转的参数里可能带一次性令牌）。"""
    return re.sub(r"(https?://[^\s?#]+)[?#][^\s]*", r"\1", str(text))


def _login_state(page, timeout_ms=5000):
    """读一页的登录状态，最多等 timeout_ms；页面卡住或正在跳转时返回 None，不让盯梢循环卡死。"""
    try:
        h = page.wait_for_function(f"() => JSON.stringify(({JS_LOGIN_STATE})())", polling=200, timeout=timeout_ms)
        return json.loads(h.json_value())
    except Exception:
        return None


def _closed_error(e):
    return any(k in str(e) for k in ("has been closed", "Target closed", "Browser closed"))


def interactive_login(cfg, log, stop_event, timeout=600):
    """弹出浏览器让用户登录（免密直接通过，不能免密时在窗口里手动登录）；看到预定表单即判定登录成功并自动关闭。

    2026-12-04「点登录后网页弹出马上闪退」：以前打开会议室网址一出错（统一登录跳转被打断、内网暂时不通等）
    就直接走 finally 关掉浏览器，只盯第一个标签页，登录跳到新标签、原标签被关也当成「窗口被关闭」。
    现在只有三种情况才收窗：看到预定表单（登录成功）、用户把浏览器窗口全关了、10 分钟超时；
    打开出错时窗口保持打开，把原因写进日志，用户可以在窗口里刷新或手动登录。
    timeout 从打开网址算起、含打开网址的时间（Hub 侧盯梢上限按「浏览器资料夹最多等 2 分钟 + 10 分钟 + 收尾」留了余量）。
    """
    b = Booker(cfg, log, stop_event, None)
    b.use_shared = False  # 组件自己的登录窗口只登自己的资料；共享资料由 HUB-H 右上角登录
    gone = {"closed": False}
    try:
        b.launch(headless=False)
        try:
            b.ctx.on("close", lambda *_: gone.update(closed=True))
        except Exception:
            pass
        try:
            b.ctx.add_init_script(script=f"({JS_LOGIN_HINT})({json.dumps(LOGIN_HINT_TEXT, ensure_ascii=False)})")
        except Exception:
            pass
        end = time.time() + timeout
        try:
            b.page.goto(b.url, wait_until="domcontentloaded", timeout=60000)
        except Exception as e:
            # 打开途中用户就把窗口关了：按「窗口被关闭」收尾，不当成网页打不开。
            now_pages = _open_pages(b.ctx, gone)
            if gone["closed"] or now_pages == [] or (now_pages is None and _closed_error(e)):
                log("登录窗口被关闭", "warn")
                return False
            log(f"会议室页面没能直接打开：{_no_query(_short(e))}。登录窗口保持打开，可在窗口里刷新或手动登录", "warn")
        log("已打开浏览器：请在弹出的窗口里登录（工号密码或扫码都可以），登录成功后会自动关闭")
        while time.time() < end:
            if stop_event.is_set():
                return False
            pages = _open_pages(b.ctx, gone)
            if pages is None:
                time.sleep(1)
                continue
            if not pages:
                log("登录窗口被关闭", "warn")
                return False
            for page in pages:
                st = _login_state(page)  # 正在跳转或页面卡住时为 None，下一轮再看
                if st and st["form"] and not st["pwd"]:
                    log("登录成功，已看到预定表单", "ok")
                    time.sleep(1.5)
                    return True
            time.sleep(1)
        log("等待登录超时（10 分钟）", "warn")
        return False
    finally:
        b.close()


def read_rooms(cfg, log, stop_event, date_slash):
    """从列表顶部逐屏读取；未到稳定的底部不把部分名单当成成功。"""
    b = Booker(cfg, log, stop_event, None)
    try:
        b.launch()
        b.open_page()
        b.fill_form(cfg["主题"], date_slash, cfg["开始时间"], cfg["时长小时"], cfg["时长分钟"])
        b.open_room_dialog(date_slash)
        names = b.list_rooms()
        b.shot("rooms_read")
        log(f"从页面读到 {len(names)} 间会议室" + ("" if names else "（没认出来，截图在 screenshots/rooms_read.png）"),
            "ok" if names else "warn")
        return names
    finally:
        b.close()
