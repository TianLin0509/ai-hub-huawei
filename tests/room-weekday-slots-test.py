"""按星期分别设时段（组件 2.2.2 源码）：目标日按星期取开始时间与时长，没设的星期沿用统一时段，
旧配置（没有「分日时段」）行为不变；Hub 下发的设置经适配层校验；会后动作按当天时段排。
只用标准库；其余模块来自签名基包，可读源码仅在测试进程中覆盖。"""
import copy
import importlib.util
import sys
import types
import unittest
from datetime import date, datetime
from pathlib import Path
from unittest.mock import patch

BUNDLE = Path(__file__).resolve().parents[1] / 'core/company-assistant/room-component'
if 'PyQt5' not in sys.modules:
    try:
        import PyQt5  # noqa: F401
    except ImportError:
        qt = types.ModuleType('PyQt5'); core = types.ModuleType('PyQt5.QtCore')
        core.QTimer = type('QTimer', (), {'__init__': lambda self, *a, **k: None, 'timeout': types.SimpleNamespace(connect=lambda *a: None), 'start': lambda self, *a: None})
        qt.QtCore = core; sys.modules['PyQt5'] = qt; sys.modules['PyQt5.QtCore'] = core
sys.path.insert(0, str(BUNDLE / 'msz-code-2.1.3.zip'))
from msz import config as C, post  # noqa: E402


def source_module(name):
    spec = importlib.util.spec_from_file_location('msz.' + name, BUNDLE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    module.__package__ = 'msz'
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


engine = source_module('engine')
jobs = source_module('jobs')
adapter = source_module('hub_control')

TUE, THU, WED = date(2026, 12, 15), date(2026, 12, 17), date(2026, 12, 16)


def rules(**extra):
    cfg = copy.deepcopy(C.DEFAULTS)
    cfg.update({'开始时间': '14:00', '时长小时': 2, '时长分钟': 0, '抢订日': [1, 2, 3, 4, 5]})
    cfg.update(extra)
    return cfg


class WeekdaySlotTests(unittest.TestCase):
    def test_old_config_unchanged(self):
        cfg = rules()
        self.assertIs(jobs.day_cfg(cfg, TUE), cfg)
        self.assertEqual(C.time_desc(jobs.day_cfg(cfg, '2026-12-17')), '14:00 起 2h0m')

    def test_each_weekday_picks_its_own_slot(self):
        cfg = rules(分日时段={'2': {'开始时间': '14:00', '时长小时': 1, '时长分钟': 0},
                          '4': {'开始时间': '10:00', '时长小时': 1, '时长分钟': 30}})
        self.assertEqual(C.time_desc(jobs.day_cfg(cfg, TUE)), '14:00 起 1h0m')
        self.assertEqual(C.time_desc(jobs.day_cfg(cfg, datetime(2026, 12, 17, 12))), '10:00 起 1h30m')
        self.assertEqual(C.time_desc(jobs.day_cfg(cfg, '2026-12-17')), '10:00 起 1h30m')
        # 没单独设的周三沿用统一时段；统一规则本身不被改动
        self.assertEqual(C.time_desc(jobs.day_cfg(cfg, WED)), '14:00 起 2h0m')
        self.assertEqual(cfg['开始时间'], '14:00')
        # 缺字段的条目不生效
        cfg['分日时段']['3'] = {'开始时间': '09:00'}
        self.assertEqual(C.time_desc(jobs.day_cfg(cfg, WED)), '14:00 起 2h0m')

    def test_grab_books_with_target_day_slot(self):
        cfg = rules(分日时段={'4': {'开始时间': '10:00', '时长小时': 1, '时长分钟': 0}})
        seen = {}

        class FakeBooker:
            def __init__(self, cfg, *a, **k):
                seen['cfg'] = cfg
                self.profile_kind = 'own'

            def launch(self):
                raise RuntimeError('stop here')

            def close(self):
                pass

            def shot(self, *a):
                pass
        runner = jobs.Runner(cfg, lambda *a, **k: None, lambda *a: None, types.SimpleNamespace(is_set=lambda: False))
        runner.clock.measured_at = datetime.now()
        with patch.object(jobs, 'Booker', FakeBooker), patch.object(C, 'add_history', lambda *a: {'时间': a[1]}):
            res = runner.grab(None, THU, test=True)
        self.assertEqual(seen['cfg']['开始时间'], '10:00')
        self.assertEqual(seen['cfg']['时长小时'], 1)
        self.assertEqual(res['date'], '2026-12-17')

    def test_login_retry_rules_use_unified_rules_on_weekday_slot_day(self):
        # 复审 P1-1：周四单设了时段，手动抢一次遇共享 w3 登录失效，补抢快照的规则签名要与统一规则一致，否则「登录 w3 并重试」被拒
        cfg = rules(分日时段={'4': {'开始时间': '10:00', '时长小时': 1, '时长分钟': 0}})

        class FakeBooker:
            shared_generation = 7
            profile_kind = 'shared'

            def __init__(self, *a, **k):
                pass

            def launch(self):
                raise jobs.LoginRequired('登录页', reason='password-page', profile_kind='shared')

            def close(self):
                pass

            def shot(self, *a):
                pass
        runner = jobs.Runner(cfg, lambda *a, **k: None, lambda *a: None, types.SimpleNamespace(is_set=lambda: False))
        runner.clock.measured_at = datetime.now()
        with patch.object(jobs, 'Booker', FakeBooker), patch.object(C, 'add_history', lambda *a: {'时间': a[1]}):
            res = runner.grab(None, THU, test=False, manual=True)
        self.assertEqual(res['retryable']['generation'], 7)
        self.assertEqual(res['retryable']['rules'], jobs.booking_rules(cfg))
        self.assertEqual(res['retryable']['rules']['开始时间'], '14:00')

    def test_adapter_validates_weekday_slots(self):
        ok = adapter.validate_patch({'分日时段': {'2': {'开始时间': '14:00', '时长小时': 1, '时长分钟': 0}}})
        self.assertEqual(ok['分日时段']['2']['开始时间'], '14:00')
        self.assertEqual(adapter.validate_patch({'分日时段': {}}), {'分日时段': {}})
        self.assertNotIn('分日时段', adapter.validate_patch({'主题': '周会'}))
        for bad in [[], {'8': {'开始时间': '14:00', '时长小时': 1, '时长分钟': 0}},
                    {'2': {'开始时间': '14:15', '时长小时': 1, '时长分钟': 0}},
                    {'2': {'开始时间': '14:00', '时长小时': 1}},
                    {'2': {'开始时间': '14:00', '时长小时': 1, '时长分钟': 20}}]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                adapter.validate_patch({'分日时段': bad})
        self.assertEqual(adapter.slot_error(rules(分日时段={'2': {'开始时间': '22:00', '时长小时': 3, '时长分钟': 0}})),
                         '会议时长须为 30 分钟至 12 小时，结束时间不能跨天')
        self.assertEqual(adapter.slot_error(rules()), '')

    def test_post_action_uses_booked_day_slot(self):
        calls = []
        original = post.schedule_for
        try:
            post.schedule_for = lambda cfg, res: calls.append(cfg['开始时间'])
            adapter.install_weekday_slots()
            adapter.install_weekday_slots()  # 重复安装不叠套
            cfg = rules(分日时段={'4': {'开始时间': '10:00', '时长小时': 1, '时长分钟': 0}})
            post.schedule_for(cfg, {'date': '2026-12-17', 'status': '成功'})
            post.schedule_for(cfg, {'date': '2026-12-16', 'status': '成功'})
            self.assertEqual(calls, ['10:00', '14:00'])
        finally:
            post.schedule_for = original

    def test_retry_rules_include_weekday_slots(self):
        self.assertIn('分日时段', jobs.W3_RETRY_RULES)
        self.assertEqual(tuple(adapter.WEEKDAY_SLOT_KEYS), jobs.WEEKDAY_SLOT_KEYS)
        self.assertNotIn('分日时段', jobs.booking_rules(rules()))


if __name__ == '__main__':
    unittest.main()
