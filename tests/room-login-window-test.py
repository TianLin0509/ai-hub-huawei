"""会议室「登录」窗口不闪退（2026-12-04）：真实无头浏览器 + 本机假站点，跑组件 engine.interactive_login。

模拟免密不可用的几种情况：打开会议室网址就出错、登录跳到新标签且原标签被关、登录页用了同款输入框；
在窗口里「手动登录」（跳到带预定表单的页面）后应自动判定成功并关窗；用户关掉窗口应如实返回失败。
用法：python tests/room-login-window-test.py [--channel msedge|chrome|chromium]
不联网、不弹窗（强制无头），浏览器资料夹放系统临时目录，跑完删除。
"""
import argparse
import copy
import http.server
import importlib.util
import os
import shutil
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--channel', default='msedge')
args, rest = parser.parse_known_args()

root = Path(__file__).resolve().parents[1] / 'core/company-assistant/room-component'
home = tempfile.mkdtemp(prefix='msz-login-window-')
os.environ['MSZ_HOME'] = home
sys.path.insert(0, str(root / 'msz-code-2.1.3.zip'))
from msz import config as C  # noqa: E402

spec = importlib.util.spec_from_file_location('msz.engine_login_window', root / 'engine.py')
engine = importlib.util.module_from_spec(spec); engine.__package__ = 'msz'; spec.loader.exec_module(engine)

FORM = '<html><body><h1>会议室预定</h1><input class="ev_textField_input" style="width:200px"></body></html>'
LOGIN = '<html><body><h1>统一登录</h1><input name="u"><input type="password" name="p"></body></html>'
# 登录页和预定页用同一套输入框样式：旧版看到这个输入框就当登好了。
LOGIN_SAME_STYLE = '<html><body><input class="ev_textField_input" style="width:200px"><input type="password"></body></html>'


class Site(http.server.BaseHTTPRequestHandler):
    logged_in = False
    room_mode = 'redirect'

    def log_message(self, *a):
        pass

    def send(self, code, body=''):
        self.send_response(code)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.end_headers()
        if body:
            self.wfile.write(body.encode('utf-8'))

    def do_GET(self):
        p = self.path
        cls = type(self)
        if p.startswith('/meetingroom'):
            if cls.logged_in:
                return self.send(200, FORM)
            if cls.room_mode == 'abort':
                return self.send(204)  # 浏览器把这次打开当成「被中止」，goto 抛 net::ERR_ABORTED
            if cls.room_mode == 'same-style':
                return self.send(200, LOGIN_SAME_STYLE)
            if cls.room_mode == 'hang':
                # 页面载入后脚本卡死：读登录状态拿不到结果，盯梢循环不能跟着卡住。
                return self.send(200, '<html><body><script>setTimeout(() => { for (;;) {} }, 300)</script></body></html>')
            return self.send(200, '<html><head><script>location.replace("/login")</script></head></html>')
        if p.startswith('/login'):
            return self.send(200, LOGIN)
        if p.startswith('/do-login'):
            cls.logged_in = True
            return self.send(200, '<html><head><script>location.replace("/meetingroom/#/")</script></head></html>')
        return self.send(404, 'x')


srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Site)
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{srv.server_port}'

# 强制无头：测试不弹窗；其余照组件原样启动（资料夹、浏览器顺序）。
_launch = engine.Booker.launch
engine.Booker.launch = lambda self, headless=None: _launch(self, headless=True)
CHANNEL = {'msedge': 'Edge', 'chrome': 'Chrome', 'chromium': '内置Chromium'}[args.channel]


class BrokenPages:
    @property
    def pages(self):
        raise RuntimeError('Target page, context or browser has been closed')


class LoginWindowTests(unittest.TestCase):
    def setUp(self):
        Site.logged_in = False
        Site.room_mode = 'redirect'
        self.logs = []
        self.stamps = []
        self.cfg = copy.deepcopy(C.DEFAULTS)
        self.cfg['高级']['网址'] = BASE + '/meetingroom/#/'
        self.cfg['高级']['浏览器'] = CHANNEL
        self.ev = threading.Event()
        self.booker = None
        orig_init = engine.Booker.__init__
        test = self

        def init(b, *a, **k):
            orig_init(b, *a, **k)
            test.booker = b
        self._restore = lambda: setattr(engine.Booker, '__init__', orig_init)
        engine.Booker.__init__ = init

    def tearDown(self):
        self._restore()

    def log(self, msg, level='info'):
        self.logs.append((level, msg))
        self.stamps.append((time.time(), msg))
        if os.environ.get('ROOM_LOGIN_DEBUG'): print(round(time.time() % 1000, 1), level, msg, flush=True)

    def stamp(self, text):
        return next(t for t, m in self.stamps if text in m)

    def run_login(self, steps, timeout=30):
        """跑 interactive_login，按秒数依次模拟用户在窗口里的操作 steps=[(秒, fn(booker)), ...]。
        Playwright 同步接口只能在同一线程用，所以用户操作挂在组件轮询的 sleep 上执行。"""
        real = engine.time
        todo = list(steps)
        state = {}

        def sleep(s):
            real.sleep(s)
            if 'opened' not in state and any('已打开浏览器' in m for _, m in self.logs):
                state['opened'] = real.time()
            while todo and 'opened' in state and real.time() - state['opened'] >= todo[0][0]:
                if os.environ.get('ROOM_LOGIN_DEBUG'): print(round(real.time() % 1000, 1), 'step', todo[0][0], flush=True)
                todo.pop(0)[1](self.booker)
        engine.time = types.SimpleNamespace(time=real.time, sleep=sleep)
        try:
            ok = engine.interactive_login(self.cfg, self.log, self.ev, timeout=timeout)
        finally:
            engine.time = real
        self.assertTrue('opened' in state, self.logs)
        self.assertFalse(todo, '还有没执行的用户操作：窗口提前关了')
        return ok, real.time() - state['opened']

    def test_open_error_keeps_window_for_manual_login(self):
        Site.room_mode = 'abort'
        seen = {}

        ok, _ = self.run_login([
            (3, lambda b: seen.setdefault('alive', bool(engine._open_pages(b.ctx)))),  # 旧版此时窗口早已关闭
            (3, lambda b: b.page.goto(BASE + '/login')),        # 用户在窗口里刷新，看到登录页
            (5, lambda b: b.page.goto(BASE + '/do-login')),     # 手动登录成功，站点跳回预定页
        ])
        self.assertTrue(seen['alive'], '打开出错后窗口不能闪退')
        self.assertTrue(ok)
        self.assertTrue(any(l == 'warn' and '没能直接打开' in m for l, m in self.logs), self.logs)
        self.assertTrue(any('登录成功，' in m for _, m in self.logs))

    def test_login_moves_to_new_tab_and_original_tab_closes(self):
        tabs = {}

        def move(b):
            tabs['other'] = b.ctx.new_page()
            tabs['other'].goto(BASE + '/login')
            b.page.close()                        # 原标签被登录流程关掉
        ok, _ = self.run_login([(2, move), (5, lambda b: tabs['other'].goto(BASE + '/do-login'))])
        self.assertTrue(ok, self.logs)
        self.assertFalse(any('登录窗口被关闭' in m for _, m in self.logs))

    def test_login_page_with_same_input_style_is_not_success(self):
        Site.room_mode = 'same-style'

        seen = {}
        ok, _ = self.run_login([
            (4, lambda b: seen.setdefault('early', any('登录成功，' in m for _, m in self.logs))),
            (4, lambda b: b.page.goto(BASE + '/do-login')),
        ])
        self.assertFalse(seen['early'], '登录页不能被当成登好')
        self.assertTrue(ok)

    def test_user_closing_window_ends_with_clear_reason(self):
        def close_all(b):
            for p in list(b.ctx.pages):
                p.close()
        ok, _ = self.run_login([(2, close_all)])
        self.assertFalse(ok)
        self.assertTrue(any('登录窗口被关闭' in m for _, m in self.logs))
        self.assertLess(self.stamp('登录窗口被关闭') - self.stamp('已打开浏览器'), 6)

    def test_transient_tab_read_error_does_not_close_window(self):
        # 审查 P2：读标签页偶尔出错（浏览器还连着）不能当成用户关了窗口；只有浏览器真断开才算。
        real, calls = engine._open_pages, []

        def flaky(ctx, gone=None):
            calls.append(1)
            if 2 <= len(calls) <= 4:
                return real(BrokenPages(), gone)
            return real(ctx, gone)
        engine._open_pages = flaky
        try:
            ok, _ = self.run_login([(6, lambda b: b.page.goto(BASE + '/do-login'))])
        finally:
            engine._open_pages = real
        self.assertTrue(ok, self.logs)
        self.assertGreaterEqual(len(calls), 5)
        self.assertFalse(any('登录窗口被关闭' in m for _, m in self.logs))

    def test_open_pages_only_reports_closed_after_disconnect(self):
        self.assertIsNone(engine._open_pages(BrokenPages(), {'closed': False}))
        self.assertIsNone(engine._open_pages(BrokenPages()))
        self.assertEqual(engine._open_pages(BrokenPages(), {'closed': True}), [])

    def test_user_closes_window_while_page_is_opening(self):
        # 审查 r2：打开网址途中用户就关了窗，按「登录窗口被关闭」收尾，不报英文的打开失败。
        orig = engine.Booker.launch

        def launch(b, headless=None):
            orig(b, headless)
            real_goto = b.page.goto

            def goto(url, **kw):
                for p in list(b.ctx.pages):
                    p.close()
                return real_goto(url, **kw)
            b.page.goto = goto
        engine.Booker.launch = launch
        try:
            ok = engine.interactive_login(self.cfg, self.log, self.ev, timeout=20)
        finally:
            engine.Booker.launch = orig
        self.assertFalse(ok)
        self.assertTrue(any('登录窗口被关闭' in m for _, m in self.logs), self.logs)
        self.assertFalse(any('没能直接打开' in m for _, m in self.logs), self.logs)

    def test_hung_page_does_not_stall_the_login_wait(self):
        # 审查 r2：页面脚本卡死时读状态有超时，10 分钟（这里 12 秒）到点照样收尾。
        Site.room_mode = 'hang'
        t0 = time.time()
        ok = engine.interactive_login(self.cfg, self.log, self.ev, timeout=12)
        self.assertFalse(ok)
        self.assertTrue(any('等待登录超时' in m for _, m in self.logs), self.logs)
        self.assertLess(self.stamp('等待登录超时') - t0, 25)

    def test_logged_urls_drop_query_and_fragment(self):
        self.assertEqual(engine._no_query('Page.goto: net::ERR_ABORTED at https://login.example/sso?ticket=abc&x=1 next'),
                         'Page.goto: net::ERR_ABORTED at https://login.example/sso next')
        self.assertEqual(engine._no_query('at http://127.0.0.1:5/meetingroom/#/'), 'at http://127.0.0.1:5/meetingroom/')

    def test_already_logged_in_closes_quickly(self):
        Site.logged_in = True  # 免密 / 登录还有效：和以前一样几秒内自动关
        ok, _ = self.run_login([])
        self.assertTrue(ok)
        self.assertLess(self.stamp('登录成功，') - self.stamp('已打开浏览器'), 4)

    def test_hint_bar_is_shown_in_login_window(self):
        found = {}

        def look(b):
            found['text'] = b.page.evaluate("() => document.getElementById('msz-login-hint')?.textContent || ''")
            found['through'] = b.page.evaluate("() => getComputedStyle(document.getElementById('msz-login-hint')).pointerEvents")
            b.page.screenshot(path=os.environ.get('ROOM_LOGIN_SHOT') or os.path.join(home, 'hint.png'))
        self.run_login([(2, look), (2, lambda b: b.page.goto(BASE + '/do-login'))])
        self.assertIn('登录成功后窗口会自动关闭', found['text'])
        self.assertEqual(found['through'], 'none')


if __name__ == '__main__':
    try:
        unittest.main(argv=[sys.argv[0]] + rest, verbosity=2)
    finally:
        srv.shutdown()
        shutil.rmtree(home, ignore_errors=True)
