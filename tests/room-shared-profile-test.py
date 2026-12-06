"""HUB-H shared w3 profile (config gate, cross-process lock, launch choice).

Runs with plain Python 3; the optional real-Edge case needs playwright + Microsoft Edge
(set ROOM_SHARED_EDGE=1). No company network is touched.
"""
import copy
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

BUNDLE = Path(__file__).resolve().parents[1] / 'core/company-assistant/room-component'
sys.path.insert(0, str(BUNDLE / 'msz-code-2.1.3.zip'))
from msz import config as C


def source_module(name):
    spec = importlib.util.spec_from_file_location('msz.' + name, BUNDLE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


engine = source_module('engine')


class Home:
    """MSZ_HOME 指向临时目录；HUB-H 的 w3 资料放在同一临时目录下。"""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.old = os.environ.get('MSZ_HOME')
        os.environ['MSZ_HOME'] = os.path.join(self.root, 'room')
        os.makedirs(os.path.join(self.root, 'room', 'hub-control'), exist_ok=True)
        self.w3 = os.path.join(self.root, 'w3-login')
        self.profile = os.path.join(self.w3, 'edge-profile')
        self.lock = os.path.join(self.w3, 'profile.lock')
        os.makedirs(self.profile, exist_ok=True)

    def write(self, **over):
        cfg = {'enabled': True, 'paused': False, 'generation': 3, 'leaseUntil': time.time() * 1000 + 3600_000,
               'hubPid': os.getpid(), 'profileDir': self.profile, 'lockFile': self.lock, 'testBlockXgate': False, 'lastLoginOkAt': 0}
        cfg.update(over)
        with open(C.path('hub-control', 'shared-profile.json'), 'w', encoding='utf-8') as f:
            json.dump(cfg, f)
        return cfg

    def close(self):
        if self.old is None:
            os.environ.pop('MSZ_HOME', None)
        else:
            os.environ['MSZ_HOME'] = self.old
        self.tmp.cleanup()


class ConfigGateTests(unittest.TestCase):
    def setUp(self):
        self.h = Home()

    def tearDown(self):
        self.h.close()

    def test_usable_when_enabled_lease_valid_and_hub_alive(self):
        self.h.write()
        cfg = engine.shared_profile_config()
        self.assertTrue(cfg and cfg['usable'])

    def test_missing_disabled_expired_or_hub_gone_is_not_used(self):
        self.assertIsNone(engine.shared_profile_config(), 'no file')
        self.h.write(enabled=False)
        self.assertIsNone(engine.shared_profile_config(), 'disabled')
        self.h.write(leaseUntil=time.time() * 1000 - 1)
        self.assertIsNone(engine.shared_profile_config(), 'lease expired (old Hub after downgrade)')
        self.h.write(hubPid=99999999)
        self.assertIsNone(engine.shared_profile_config(), 'Hub process that wrote it is gone')

    def test_paused_or_profile_deleted_is_not_usable(self):
        self.h.write(paused=True)
        cfg = engine.shared_profile_config()
        self.assertTrue(cfg['paused'])
        self.assertFalse(cfg['usable'])
        self.h.write(profileDir=os.path.join(self.h.w3, 'gone'))
        self.assertFalse(engine.shared_profile_config()['usable'], 'component never creates the shared profile itself')


class LockTests(unittest.TestCase):
    def setUp(self):
        self.h = Home()

    def tearDown(self):
        self.h.close()

    def test_mutual_exclusion_and_token_release(self):
        a = engine.SharedLock(self.h.lock, self.h.profile, 'room')
        self.assertTrue(a.acquire(0.2))
        b = engine.SharedLock(self.h.lock, self.h.profile, 'room2')
        self.assertFalse(b.acquire(0.4))
        a.release()
        self.assertFalse(os.path.exists(self.h.lock))
        self.assertTrue(b.acquire(0.2))
        with open(self.h.lock, 'w', encoding='utf-8') as f:
            json.dump({'owner': 'hub', 'token': 'other'}, f)
        b.release()
        self.assertTrue(os.path.exists(self.h.lock), 'never deletes a lock it does not own')

    def test_same_format_as_hub(self):
        a = engine.SharedLock(self.h.lock, self.h.profile, 'room')
        self.assertTrue(a.acquire(0.2))
        with open(self.h.lock, encoding='utf-8') as f:
            body = json.load(f)
        self.assertEqual(set(body), {'owner', 'token', 'pid', 'since'})
        a.release()

    def test_release_never_removes_a_lock_without_the_guard(self):
        owner = engine.SharedLock(self.h.lock, self.h.profile)
        self.assertTrue(owner.acquire(0.2))
        with open(self.h.lock + '.guard', 'w', encoding='utf-8') as f:
            f.write('takeover')
        owner.release()
        with open(self.h.lock, encoding='utf-8') as f:
            self.assertEqual(json.load(f)['token'], owner.token)

    def _stale(self, token='old'):
        with open(self.h.lock, 'w', encoding='utf-8') as f:
            json.dump({'owner': 'dead', 'token': token}, f)
        old = time.time() - 120
        os.utime(self.h.lock, (old, old))

    def test_stale_lock_taken_over_only_when_browser_not_holding(self):
        self._stale()
        orig = engine._browser_holds
        try:
            engine._browser_holds = lambda d: True
            self.assertFalse(engine.SharedLock(self.h.lock, self.h.profile).acquire(0.4))
            engine._browser_holds = lambda d: False
            c = engine.SharedLock(self.h.lock, self.h.profile)
            self.assertTrue(c.acquire(0.4))
            self.assertTrue(c._mine())
            c.release()
        finally:
            engine._browser_holds = orig

    def test_interleaved_takeover_does_not_steal_the_new_lock(self):
        """B 判定旧锁过期之后，A 抢先接管并建了新锁：B 在守卫里重读发现已不是同一份，不接管（复审 Codex ①）。"""
        self._stale()
        orig = engine._browser_holds
        calls = {'n': 0}

        def holds(d):
            calls['n'] += 1
            if calls['n'] == 1:
                os.remove(self.h.lock)
                with open(self.h.lock, 'w', encoding='utf-8') as f:
                    json.dump({'owner': 'A', 'token': 'new'}, f)
            return False
        try:
            engine._browser_holds = holds
            self.assertFalse(engine.SharedLock(self.h.lock, self.h.profile, 'B').acquire(0.4))
        finally:
            engine._browser_holds = orig
        with open(self.h.lock, encoding='utf-8') as f:
            self.assertEqual(json.load(f)['token'], 'new')
        self.assertFalse(os.path.exists(self.h.lock + '.guard'))

    def test_many_racers_on_one_stale_lock_only_one_wins(self):
        self._stale()
        orig = engine._browser_holds
        engine._browser_holds = lambda d: False
        won, locks = [], []

        def go(i):
            lk = engine.SharedLock(self.h.lock, self.h.profile, 'p%d' % i)
            if lk.acquire(0.5):
                won.append(i)
                locks.append(lk)
        try:
            ts = [threading.Thread(target=go, args=(i,)) for i in range(6)]
            [t.start() for t in ts]
            [t.join() for t in ts]
        finally:
            engine._browser_holds = orig
        self.assertEqual(len(won), 1)
        locks[0].release()

    def test_stop_event_ends_the_wait_early(self):
        a = engine.SharedLock(self.h.lock, self.h.profile)
        self.assertTrue(a.acquire(0.2))
        stop = threading.Event()
        stop.set()
        t0 = time.time()
        self.assertFalse(engine.SharedLock(self.h.lock, self.h.profile).acquire(30, stop))
        self.assertLess(time.time() - t0, 2)
        a.release()


class FakeCtx:
    def __init__(self):
        self.pages = [FakePage()]
        self.closed = False
        self.routes = []

    def new_page(self):
        p = FakePage()
        self.pages.append(p)
        return p

    def route(self, pat, fn):
        self.routes.append(pat)

    def close(self):
        self.closed = True


class FakePage:
    def set_default_timeout(self, ms):
        pass

    def on(self, *a, **k):
        pass

    def goto(self, *a, **k):
        pass


class FakePW:
    def __init__(self, record):
        self.record = record
        outer = self

        class Chromium:
            def launch_persistent_context(self, **kw):
                outer.record.append(kw)
                ctx = FakeCtx()
                outer.record.append(ctx)
                return ctx
        self.chromium = Chromium()

    def start(self):
        return self

    def stop(self):
        pass


class LaunchChoiceTests(unittest.TestCase):
    def setUp(self):
        self.h = Home()
        self.calls = []
        import playwright.sync_api as api  # noqa: F401  (real module must exist for the import inside launch)
        self.api = sys.modules['playwright.sync_api']
        self.orig = self.api.sync_playwright
        self.api.sync_playwright = lambda: FakePW(self.calls)

    def tearDown(self):
        self.api.sync_playwright = self.orig
        self.h.close()

    def booker(self):
        cfg = copy.deepcopy(C.DEFAULTS)
        logs = []
        b = engine.Booker(cfg, lambda m, l='info': logs.append(m), threading.Event(), None)
        b.watch_booking_api = lambda page: None
        self.assertEqual(b.lock_wait_s, 4.0)
        b.lock_wait_s = 0.3
        return b, logs

    def test_shared_profile_used_with_edge_only_and_lock_released_after_close(self):
        self.h.write(testBlockXgate=True, testDataDir=self.h.root)
        b, _ = self.booker()
        b.launch(headless=True)
        kw = self.calls[0]
        self.assertEqual(kw['user_data_dir'], self.h.profile)
        self.assertEqual(kw['channel'], 'msedge')
        self.assertNotIn('ignore_https_errors', kw)
        self.assertEqual(b.profile_kind, 'shared')
        self.assertTrue(os.path.exists(self.h.lock))
        self.assertEqual(len(self.calls[1].routes), 3, 'test hook blocks localhost/127.0.0.1/[::1]:18080')
        with open(os.path.join(self.h.profile, 'Default', 'Preferences'), encoding='utf-8') as f:
            self.assertEqual(json.load(f)['session']['restore_on_startup'], 1)
        b.close()
        self.assertTrue(self.calls[1].closed)
        self.assertFalse(os.path.exists(self.h.lock), 'unlocked after the browser closed')
        self.assertEqual(b.profile_kind, 'own')

    def test_lock_busy_falls_back_to_own_profile(self):
        self.h.write()
        holder = engine.SharedLock(self.h.lock, self.h.profile, 'hub')
        self.assertTrue(holder.acquire(0.2))
        b, logs = self.booker()
        try:
            b.launch(headless=True)
        except Exception:
            pass  # own-profile path may need more of the real config; we only check it did not use the shared one
        finally:
            b.close()
            holder.release()
        self.assertFalse(any(c.get('user_data_dir') == self.h.profile for c in self.calls if isinstance(c, dict)))
        self.assertTrue(any('正被占用' in m for m in logs))

    def test_generation_changed_while_waiting_falls_back(self):
        self.h.write(generation=3)
        holder = engine.SharedLock(self.h.lock, self.h.profile, 'hub')
        self.assertTrue(holder.acquire(0.2))

        original_acquire = engine.SharedLock.acquire

        def acquire_after_logout(lock, wait_s, stop=None):
            # Run after the initial config read and before the lock is acquired.
            self.h.write(generation=4, paused=True)
            holder.release()
            return original_acquire(lock, wait_s, stop)

        b, logs = self.booker()
        b.lock_wait_s = 3
        try:
            with patch.object(engine.SharedLock, 'acquire', acquire_after_logout):
                b.launch(headless=True)
        except Exception:
            pass
        finally:
            b.close()
        self.assertFalse(any(c.get('user_data_dir') == self.h.profile for c in self.calls if isinstance(c, dict)))
        self.assertTrue(any('有变化' in m for m in logs))

    def test_own_login_window_never_uses_shared(self):
        self.h.write()
        b, _ = self.booker()
        b.use_shared = False
        try:
            b.launch(headless=True)
        except Exception:
            pass
        finally:
            b.close()
        self.assertFalse(any(c.get('user_data_dir') == self.h.profile for c in self.calls if isinstance(c, dict)))

    def test_login_required_carries_profile_kind_and_reason(self):
        e = engine.LoginRequired('x', reason='password-page', profile_kind='shared')
        self.assertEqual((e.reason, e.profile_kind), ('password-page', 'shared'))
        self.assertEqual(engine.SHARED_STATE['last']['profileKind'], 'shared')


@unittest.skipUnless(os.environ.get('ROOM_SHARED_EDGE') == '1', 'set ROOM_SHARED_EDGE=1 to launch real Edge')
class RealEdgeTests(unittest.TestCase):
    def test_real_edge_shared_launch_and_unlock(self):
        h = Home()
        try:
            h.write()
            cfg = copy.deepcopy(C.DEFAULTS)
            b = engine.Booker(cfg, lambda m, l='info': None, threading.Event(), None)
            b.launch(headless=True)
            self.assertEqual(b.profile_kind, 'shared')
            b.page.goto('data:text/html,<p>ok</p>')
            self.assertTrue(os.path.exists(h.lock))
            b.close()
            self.assertFalse(os.path.exists(h.lock))
            self.assertFalse(engine._browser_holds(h.profile))
        finally:
            h.close()


if __name__ == '__main__':
    unittest.main()
