"""提交失败后的重试频率收紧（#1158，组件 2.2.2 源码）：间隔不少于 500 毫秒、最多 5 次。
旧配置或 Hub 下发的越界值收回到边界（不报错），范围内的值不变，其他字段不动。
只用标准库；其余模块来自签名基包，可读源码仅在测试进程中覆盖。"""
import copy
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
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
from msz import config as C  # noqa: E402


def source_module(name):
    spec = importlib.util.spec_from_file_location('msz.' + name, BUNDLE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    module.__package__ = 'msz'
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


source_module('engine')
source_module('jobs')
adapter = source_module('hub_control')


def window(cfg):
    ui = []
    w = SimpleNamespace(cfg=cfg, logs=[], ui=ui, _loading=False, _busy=lambda: False,
                        btn_login=SimpleNamespace(isEnabled=lambda: True), refresh_all=lambda: None)
    w.log = lambda msg, level='info': w.logs.append((msg, level))
    w._load_into_ui = lambda: ui.append((w._loading, dict(w.cfg['抢订设置'])))
    return w


class RetryLimitTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix='room-retry-limits-')
        self.addCleanup(root.cleanup)
        env = patch.dict(os.environ, {'MSZ_HOME': root.name})
        env.start()
        self.addCleanup(env.stop)
        self.home = Path(root.name)

    def attach(self, saved):
        """按真实路径：config.json → C.load_config → HubControl.__init__（基类只换掉 Qt 定时器部分）。"""
        (self.home / 'config.json').write_text(json.dumps(saved, ensure_ascii=False), encoding='utf-8')
        w = window(C.load_config())
        with patch.object(adapter.base.HubControl, '__init__', lambda self, win: setattr(self, 'w', win)):
            adapter.HubControl(w)
        return w, json.loads((self.home / 'config.json').read_text(encoding='utf-8'))

    def test_ranges(self):
        spec = adapter.GROUPS['抢订设置']
        self.assertEqual(spec['最大重试次数'], (1, 5))
        self.assertEqual(spec['重试间隔毫秒'], (500, 3000))

    def test_old_config_is_clamped_and_written_back(self):
        old = {'主题': '周会', '优先会议室': ['A101'],
               '抢订设置': {'重试间隔毫秒': 50, '最大重试次数': 30, '提前填表秒数': 30, '开放时间': '08:30:00'},
               '高级': {'等待倍率': 0.35}}
        w, disk = self.attach(old)
        for cfg in (w.cfg, disk):
            self.assertEqual(cfg['抢订设置']['重试间隔毫秒'], 500)
            self.assertEqual(cfg['抢订设置']['最大重试次数'], 5)
            self.assertEqual(cfg['抢订设置']['提前填表秒数'], 30)
            self.assertEqual(cfg['抢订设置']['开放时间'], '08:30:00')
            self.assertEqual(cfg['优先会议室'], ['A101'])
            self.assertEqual(cfg['主题'], '周会')
            self.assertEqual(cfg['高级']['等待倍率'], 0.35)
        # 隐藏界面在 _loading 下重新载入，界面改动不会把旧值写回
        self.assertEqual(w.ui, [(True, w.cfg['抢订设置'])])
        self.assertFalse(w._loading)
        self.assertTrue(any('500 毫秒' in m for m, _ in w.logs))

    def test_old_default_interval_becomes_500(self):
        self.assertEqual(C.DEFAULTS['抢订设置']['重试间隔毫秒'], 200)  # 签名基包里的原默认
        w, disk = self.attach({})
        self.assertEqual(disk['抢订设置']['重试间隔毫秒'], 500)
        self.assertEqual(disk['抢订设置']['最大重试次数'], 5)

    def test_in_range_config_untouched(self):
        saved = {'抢订设置': {'重试间隔毫秒': 800, '最大重试次数': 3}}
        (self.home / 'config.json').write_text(json.dumps(saved), encoding='utf-8')
        w = window(C.load_config())
        before = copy.deepcopy(w.cfg)
        with patch.object(adapter.base.HubControl, '__init__', lambda self, win: setattr(self, 'w', win)), \
                patch('msz.config.save_config') as save:
            adapter.HubControl(w)
        save.assert_not_called()
        self.assertEqual(w.ui, [])
        self.assertEqual(w.cfg['抢订设置'], {**before['抢订设置']})

    def test_patch_out_of_range_is_clamped(self):
        cases = [({'重试间隔毫秒': 50, '最大重试次数': 30}, {'重试间隔毫秒': 500, '最大重试次数': 5}),
                 ({'重试间隔毫秒': 9999, '最大重试次数': 0}, {'重试间隔毫秒': 3000, '最大重试次数': 1}),
                 ({'重试间隔毫秒': 800, '最大重试次数': 3}, {'重试间隔毫秒': 800, '最大重试次数': 3}),
                 ({'重试间隔毫秒': 500, '最大重试次数': 5}, {'重试间隔毫秒': 500, '最大重试次数': 5})]
        for given, want in cases:
            with self.subTest(given=given):
                self.assertEqual(adapter.validate_patch({'抢订设置': given})['抢订设置'], want)

    def test_patch_wrong_type_still_rejected(self):
        for values in [{'最大重试次数': True}, {'重试间隔毫秒': '500'}, {'重试间隔毫秒': 500.0}]:
            with self.subTest(values=values), self.assertRaises(ValueError):
                adapter.validate_patch({'抢订设置': values})

    def test_configure_saves_clamped_values(self):
        w = window(adapter.ensure_area(copy.deepcopy(C.DEFAULTS)))
        c = adapter.HubControl.__new__(adapter.HubControl)
        c.w, c.work, c.status = w, None, lambda: {'ok': True}
        with patch('msz.config.save_config') as save:
            c.invoke('configure', {'抢订设置': {'重试间隔毫秒': 100, '最大重试次数': 9, '提前填表秒数': 20}})
        saved = save.call_args[0][0]['抢订设置']
        self.assertEqual((saved['重试间隔毫秒'], saved['最大重试次数'], saved['提前填表秒数']), (500, 5, 20))
        self.assertEqual(w.cfg['抢订设置']['重试间隔毫秒'], 500)


if __name__ == '__main__':
    unittest.main()
