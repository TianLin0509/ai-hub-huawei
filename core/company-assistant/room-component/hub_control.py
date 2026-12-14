"""Hub full-page controls; mutations stay on the secretary's GUI thread.

The signed 2.1.1 adapter is retained as hub_control_base by the offline packer.
Booking, browser login, clock calibration and post actions use the original engine.
"""
import copy
import errno
import json
import os
import queue
import re
import sys
import threading
import time
from datetime import datetime, timedelta
from . import config as C, post, welink
from . import hub_control_base as base

# 与 jobs.WEEKDAY_SLOT_KEYS 一致；这里不在加载时引入 jobs（它会带上浏览器引擎）。
WEEKDAY_SLOT_KEYS = ('开始时间', '时长小时', '时长分钟')

# 提前天数范围：与 Hub 的 core/company-assistant/room-schedule.js MIN_DAYS / MAX_DAYS 一致（单测核对）。
# 上限经 status 的 advanceDaysMax 报给 Hub，Hub 据此判断这版组件能抢多少天后的会议室。
ADVANCE_DAYS_MIN, ADVANCE_DAYS_MAX = 1, 120

# 提交失败后的重试（2026-12-13 #1158）：间隔不少于 500 毫秒、最多 5 次，免得对预订系统连点过密。
# 旧配置或 Hub 下发的值超出范围时收回到边界（不报错）；原默认 200 毫秒也随之变成 500。
RETRY_LIMITS = {'最大重试次数': (1, 5), '重试间隔毫秒': (500, 3000)}
RETRY_DEFAULTS = {'最大重试次数': 5, '重试间隔毫秒': 500}

GROUPS = {
    '抢订设置': {'开放时间': 'clock', '提前填表秒数': (5, 600), '最大重试次数': RETRY_LIMITS['最大重试次数'],
                 '重试间隔毫秒': RETRY_LIMITS['重试间隔毫秒'], '抢不到换下一间': bool,
                 '登录预检提前分钟': (0, 180), '校准服务器时间': bool, '提前天数': (ADVANCE_DAYS_MIN, ADVANCE_DAYS_MAX)},
    '会后动作': {'模式': ['不动作', '通知模式', '自动释放'], '小鲁班ID': str, '提醒提前分钟': (1, 60)},
    '系统': {'守护时阻止睡眠': bool},
    '高级': {'网址': 'url', '浏览器': ['自动', 'Edge', 'Chrome', '内置Chromium'],
             '自动标定网格': bool, '网格起点X': (0, 3000), '格子宽度': (10, 100),
             '网格起始时间': 'time', 'welink-cli路径': str},
    # 会议室所在地域（2026-11-22）：对应预订弹窗「国家/地区 / 城市 / 楼宇」三级下拉；都空＝沿用网页上次的选择。
    '地域': {'国家/地区': 'area', '城市': 'area', '楼宇': 'area'},
}
AREA_DEFAULT = {'国家/地区': '', '城市': '', '楼宇': ''}


def ensure_area(cfg):
    """旧配置没有「地域」：补成全空（不切换），不碰旧版遗留的「位置筛选」。"""
    area = cfg.get('地域')
    cfg['地域'] = {**AREA_DEFAULT, **({k: v for k, v in area.items() if k in AREA_DEFAULT and isinstance(v, str)}
                                       if isinstance(area, dict) else {})}
    return cfg


def clamp_retry(values):
    """把「抢订设置」里的重试次数与间隔收回到 RETRY_LIMITS；返回是否改动。不是整数的值换成默认值。"""
    changed = False
    for key, (low, high) in RETRY_LIMITS.items():
        if key not in values:
            continue
        value = values[key]
        fixed = min(max(value, low), high) if type(value) is int else RETRY_DEFAULTS[key]
        if fixed != value or type(value) is not int:
            values[key] = fixed
            changed = True
    return changed


def ensure_retry(cfg):
    """旧配置（含原默认 200 毫秒）里超出新范围的重试设置收回到边界；其他字段不动。返回是否改动。"""
    booking = cfg.get('抢订设置')
    return clamp_retry(booking) if isinstance(booking, dict) else False


def advance_days(cfg):
    """抢几天后的会议室：Hub 按园区规则下发「抢订设置.提前天数」，没设过就是原来的 7 天。"""
    value = (cfg.get('抢订设置') or {}).get('提前天数', 7)
    return value if type(value) is int and ADVANCE_DAYS_MIN <= value <= ADVANCE_DAYS_MAX else 7


def install_advance_days(window):
    """原引擎与界面用 timedelta(weeks=1) 算目标日期（仅此一种用法）。把这两个模块里的 timedelta
    换成按当前配置取天数的版本，其余用法原样转交；不改原引擎代码。"""
    def delta(*args, **kwargs):
        if not args and kwargs == {'weeks': 1}:
            return timedelta(days=advance_days(window.cfg))
        return timedelta(*args, **kwargs)
    for name in ('jobs', 'gui'):
        module = sys.modules.get(__package__ + '.' + name)
        if module is not None and getattr(module, 'timedelta', None) is timedelta:
            module.timedelta = delta
    return delta


def validate_weekday_slots(value):
    """「分日时段」：键为 '1'…'7'（周一…周日），值为该星期单独的开始时间与时长；空 {} 表示全部沿用统一时段。"""
    if not isinstance(value, dict) or len(value) > 7:
        raise ValueError('分日时段格式不正确')
    out = {}
    for day, slot in value.items():
        if day not in ('1', '2', '3', '4', '5', '6', '7') or not isinstance(slot, dict) or set(slot) != set(WEEKDAY_SLOT_KEYS):
            raise ValueError('分日时段格式不正确')
        checked = base.validate_patch({k: slot[k] for k in WEEKDAY_SLOT_KEYS})
        out[day] = checked
    return out


def slot_error(cfg):
    """统一时段和每个单独设的星期都要满足：30 分钟至 12 小时，不跨天。"""
    slots = [cfg] + list((cfg.get('分日时段') or {}).values())
    for slot in slots:
        duration = slot['时长小时'] * 60 + slot['时长分钟']
        h, m = map(int, slot['开始时间'].split(':'))
        if not 30 <= duration <= 720 or h * 60 + m + duration > 1440:
            return '会议时长须为 30 分钟至 12 小时，结束时间不能跨天'
    return ''


def install_weekday_slots():
    """会后动作按抢到那天的实际时段排提醒/释放：原界面用统一规则调 post.schedule_for，这里按结果日期换成当天时段。"""
    original = getattr(post.schedule_for, '__wrapped__', post.schedule_for)

    def schedule_for(cfg, res):
        from .jobs import day_cfg
        return original(day_cfg(cfg, res['date']) if res.get('date') else cfg, res)
    schedule_for.__wrapped__ = original
    post.schedule_for = schedule_for


def validate_patch(patch):
    patch = dict(patch) if isinstance(patch, dict) else patch
    slots = patch.pop('分日时段', None) if isinstance(patch, dict) else None
    has_slots = slots is not None
    if not isinstance(patch, dict) or set(patch) - set(base.FIELDS) - set(GROUPS):
        raise ValueError('不支持的会议室设置；目标日期按开放日加「提前天数」计算')
    basic = {k: v for k, v in patch.items() if k in base.FIELDS}
    empty_rooms = basic.get('优先会议室') == []
    if empty_rooms:
        del basic['优先会议室']
    result = base.validate_patch(basic)
    if empty_rooms:
        result['优先会议室'] = []
    for group, spec in GROUPS.items():
        if group not in patch:
            continue
        values = patch[group]
        if not isinstance(values, dict) or set(values) - set(spec):
            raise ValueError(group + '含有不支持的设置')
        for key, value in values.items():
            rule = spec[key]
            valid = True
            if rule is bool:
                valid = type(value) is bool
            elif rule is str:
                valid = isinstance(value, str) and len(value) <= 2048
            elif isinstance(rule, tuple) and group == '抢订设置' and key in RETRY_LIMITS:
                valid = type(value) is int  # 越界在下面收回到边界，不报错
            elif isinstance(rule, tuple):
                valid = type(value) is int and rule[0] <= value <= rule[1]
            elif isinstance(rule, list):
                valid = value in rule
            elif rule in ('clock', 'time'):
                valid = bool(re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d' + (r':[0-5]\d' if rule == 'clock' else ''), str(value)))
            elif rule == 'area':
                valid = isinstance(value, str) and len(value.strip()) <= 60 and value.isprintable()
            elif rule == 'url':
                valid = isinstance(value, str) and len(value) <= 2048 and bool(re.match(r'^https?://[^\s]+$', value))
            if not valid:
                raise ValueError(key + '的值或范围不正确')
        result[group] = copy.deepcopy({k: v.strip() for k, v in values.items()} if group == '地域' else values)
        if group == '抢订设置':
            clamp_retry(result[group])
    if has_slots:
        result['分日时段'] = validate_weekday_slots(slots)
    return result


class HubControl(base.HubControl):
    def write(self, file, data):
        """Readers on Windows may briefly prevent replacing the status file."""
        temp = file.with_suffix('.tmp')
        temp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
        for attempt in range(5):
            try:
                os.replace(temp, file)
                return
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EPERM) or attempt == 4:
                    raise
                time.sleep(.02 * (attempt + 1))

    def __init__(self, window):
        self.work = None
        self.results = queue.Queue()
        self.read_result = {'state': 'idle', 'names': [], 'error': ''}
        self.test_result = {'state': 'idle', 'error': ''}
        ensure_area(window.cfg)
        retry_fixed = ensure_retry(window.cfg)
        super().__init__(window)
        install_advance_days(window)
        install_weekday_slots()
        if retry_fixed:
            self.save_retry_fix()

    def save_retry_fix(self):
        """把收回后的重试设置写回 config.json，并同步隐藏界面的输入框（否则界面改动会把旧值写回去）。"""
        w = self.w
        s = w.cfg['抢订设置']
        try:
            C.save_config(w.cfg)
        except OSError as exc:
            w.log(f'重试设置已按新范围使用，但写回配置失败：{exc}', 'bad')
        w._loading = True
        try:
            w._load_into_ui()
        finally:
            w._loading = False
        w.log(f'重试设置超出新范围，已收回为 {s["最大重试次数"]} 次、间隔 {s["重试间隔毫秒"]} 毫秒', 'info')

    def status(self):
        while not self.results.empty():
            op, value, error, login_lost = self.results.get_nowait()
            self.work = None
            # 读会议室停在登录页（2026-11-27）：和登录预检、抢订一样把登录状态记为失效，
            # Hub 才会显示「登录已失效」横幅并经桌宠提醒；以前只回一句错误，状态一直是「未检查」。
            # Reading rooms hit the sign-in page: mark login invalid like precheck/booking do.
            if login_lost:
                self.w.login_state = False
                self.w.login_checked_at = datetime.now()
            if op == 'read-rooms':
                self.read_result = {'state': 'error' if error else 'done', 'names': value or [], 'error': error}
            else:
                self.test_result = {'state': 'error' if error else 'done', 'error': error}
            self.w.log(error or ('会议室列表已读取' if op == 'read-rooms' else '测试消息已发送'), 'bad' if error else 'ok')
        w = self.w
        shared = self.shared_info()
        s = super().status()
        opened, target = w._calc_next()
        if w.job in ('once', 'test'):
            now = w.clock.now()
            h, m, sec = map(int, w.cfg['抢订设置']['开放时间'].split(':'))
            opened = now.replace(hour=h, minute=m, second=sec, microsecond=0)
            target = now.date() + timedelta(days=advance_days(w.cfg))
        s.update(capabilities=['full-ui', 'advance-days', 'area', 'shared-w3-profile', 'weekday-slots'], advanceDaysMax=ADVANCE_DAYS_MAX,
                 loginProfileKind=shared['kind'], loginReason=shared['reason'], sharedGeneration=shared['generation'], sharedInUse=shared['inUse'], loginFailedAt=shared['failedAt'],
                 sharedManualRetry=shared['retryable'],
                 targetOffsetDays=advance_days(w.cfg), loginState=w.login_state,
                 loginCheckedAt=w.login_checked_at.isoformat() if w.login_checked_at else None,
                 nextOpen=opened.isoformat(), targetDate=target.isoformat(),
                 serverNow=w.clock.now().isoformat(), controlBusy=self.work,
                 preferences={k: {f: copy.deepcopy(advance_days(w.cfg) if k == '抢订设置' and f == '提前天数'
                                                  else w.cfg[k][f]) for f in fields} for k, fields in GROUPS.items()},
                 history=C.load_history()[-50:], logs=w.log_view.toPlainText()[-60000:],
                 pending=[dict(a, description=post.describe(a)) for a in post.pending()],
                 roomRead=self.read_result, messageTest=self.test_result,
                 cliAvailable=bool(welink.find_cli(w.cfg['高级'].get('welink-cli路径', ''))))
        # 只在配置里真有这一项时才报：补抢快照要与 jobs.booking_rules(cfg) 逐项一致。
        if isinstance(s.get('rules'), dict) and '分日时段' in w.cfg:
            s['rules']['分日时段'] = copy.deepcopy(w.cfg['分日时段'])
        return s

    def shared_info(self):
        """2.2.0：HUB-H w3 共享资料的使用情况；HUB-H 登录 w3 成功后（lastLoginOkAt 晚于上次共享资料登录失败），把「登录失效」复位为未检查。"""
        import sys
        eng = sys.modules.get(__package__ + '.engine') if __package__ else None
        st = getattr(eng, 'SHARED_STATE', None) or {"inUse": 0, "generation": 0, "last": None}
        cfg = {}
        try:
            with open(C.path('hub-control', 'shared-profile.json'), encoding='utf-8') as f:
                cfg = json.load(f)
        except Exception:
            cfg = {}
        last = st.get('last') or {}
        ok_at = float((cfg or {}).get('lastLoginOkAt') or 0)
        if self.w.login_state is False and last.get('profileKind') == 'shared' and ok_at > max(float(last.get('at') or 0), float(last.get('resetAt') or 0)):
            self.w.login_state = None
            last['resetAt'] = ok_at  # 只复位一次
            self.w.log('HUB-H 已重新登录 w3，会议室登录状态改为「未检查」，下次预订前会自动检查', 'ok')
            self.w.refresh_all()
        try:
            gen = int((cfg or {}).get('generation') or 0)
        except Exception:
            gen = 0
        return {'kind': last.get('profileKind'), 'reason': last.get('reason'), 'generation': gen, 'inUse': int(st.get('inUse') or 0) > 0,
                'failedAt': int(last.get('at') or 0), 'retryable': st.get('retryable')}

    def background(self, op, fn):
        self.work = op
        if op == 'read-rooms':
            self.read_result = {'state': 'running', 'names': [], 'error': ''}
        else:
            self.test_result = {'state': 'running', 'error': ''}
        def run():
            try:
                self.results.put((op, fn(), '', False))
            except Exception as exc:
                # engine 的 LoginRequired：按类名认，不为此提前加载 engine（它会拉起 playwright）。
                self.results.put((op, None, str(exc), type(exc).__name__ == 'LoginRequired'))
        threading.Thread(target=run, daemon=True).start()

    def invoke(self, op, args):
        w = self.w
        if self.work and op not in ('status', 'pause'):
            raise ValueError('正在读取会议室或发送测试消息，请稍等')
        if op in ('configure', 'once', 'read-rooms', 'test-message'):
            if w._busy() or not w.btn_login.isEnabled():
                raise ValueError('请先停止任务，待浏览器退出后再操作')
        if op == 'configure':
            patch = validate_patch(args)
            candidate = ensure_area(copy.deepcopy(w.cfg))
            for k, v in patch.items():
                if k in GROUPS:
                    candidate[k].update(v)
                else:
                    candidate[k] = v
            bad = slot_error(candidate)
            if bad:
                raise ValueError(bad)
            if candidate['会后动作']['模式'] != '不动作':
                if not welink.find_cli(candidate['高级'].get('welink-cli路径', '')):
                    raise ValueError('未找到 welink-cli，请先配置路径；当前设置未改动')
                if candidate['会后动作']['模式'] == '通知模式' and not candidate['会后动作']['小鲁班ID'].strip():
                    raise ValueError('请填写提醒接收人')
            C.save_config(candidate)
            w.cfg = candidate
            w._loading = True
            try:
                w._load_into_ui()
            finally:
                w._loading = False
            w.refresh_all()
        elif op == 'once':
            if not w.cfg['优先会议室']:
                raise ValueError('请先填写优先会议室')
            from .engine import SHARED_STATE
            retry = args.get('w3Retry')
            if retry is not None:
                from .jobs import booking_rules
                if (not isinstance(retry, dict) or retry.get('rules') != booking_rules(w.cfg)
                        or type(retry.get('generation')) is not int
                        or retry.get('target') != (w.clock.now().date() + timedelta(days=advance_days(w.cfg))).isoformat()):
                    raise ValueError('原预订日期或规则已变，没有自动重试')
                SHARED_STATE['hubOnceRetry'] = retry
            SHARED_STATE['hubOnceManual'] = args.get('w3Manual') is True
            try:
                w.start_job('once')
            finally:
                SHARED_STATE.pop('hubOnceManual', None)
                SHARED_STATE.pop('hubOnceRetry', None)
        elif op == 'read-rooms':
            from .engine import read_rooms
            cfg = ensure_area(copy.deepcopy(w.cfg))
            day = (datetime.now() + timedelta(days=advance_days(cfg))).strftime('%Y/%m/%d')
            self.background(op, lambda: read_rooms(cfg, lambda m, l='info': w.bus.log.emit(m, l), threading.Event(), day))
        elif op == 'test-message':
            cfg = copy.deepcopy(w.cfg)
            recipient = cfg['会后动作']['小鲁班ID'].strip()
            if not recipient:
                raise ValueError('请先保存提醒接收人')
            self.background(op, lambda: welink.send(recipient, '秘书终结者测试消息 ' + datetime.now().strftime('%H:%M:%S'), cfg['高级'].get('welink-cli路径', '')))
        elif op == 'remove-pending':
            aid = args.get('id')
            if not isinstance(aid, str) or not any(a['id'] == aid for a in post.pending()):
                raise ValueError('待执行事项已不存在，请刷新列表')
            post.remove(aid)
        else:
            return super().invoke(op, args)
        return self.status()


def attach(window):
    if not getattr(window, '_hub_control', None):
        window._hub_control = HubControl(window)
    return window._hub_control
