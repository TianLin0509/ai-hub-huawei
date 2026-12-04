"""Run a signed room payload for the login-window regression (2026-12-04).

Only two things are injected: the browser is forced headless (no window on the
desktop during tests) and, in "nav-error" mode, the first open of the room URL
lands on the sign-in page but reports a navigation error, as when password-free
sign-in is unavailable and the redirect chain is interrupted. "nav-error-close"
additionally closes every tab 8 seconds later, as when the user gives up and
closes the window. The mode argument may name a file holding the mode, so one
running component can be driven through several attempts.
"""
import os
import sys
import time

bundle, mode = sys.argv[1:3]
sys.path.insert(0, bundle)
sys.argv = [sys.argv[0], "--hub-control"]
os.environ.setdefault("MSZ_HUB_TEST_INSTANCE", "room-login-regression")
from msz import engine  # noqa: E402
from msz.engine import Booker  # noqa: E402

original_launch = Booker.launch
original_open_pages = engine._open_pages if hasattr(engine, "_open_pages") else None
closing = {}


def current_mode():
    if os.path.isfile(mode):
        with open(mode, encoding="utf-8") as f:
            return f.read().strip()
    return mode


def open_pages(ctx, gone=None):
    at = closing.get(id(ctx))
    if at and time.time() > at:
        for p in list(ctx.pages):
            p.close()
    return original_open_pages(ctx, gone)


if original_open_pages:
    engine._open_pages = open_pages


def launch(self, headless=None):
    original_launch(self, headless=True)
    now_mode = current_mode()
    if now_mode == "nav-error-close":
        closing[id(self.ctx)] = time.time() + 8
    if not now_mode.startswith("nav-error"):
        return
    page, real_goto, calls = self.page, self.page.goto, []

    def goto(url, **kw):
        calls.append(url)
        if len(calls) == 1:
            real_goto(url.split("/meetingroom")[0] + "/login", **kw)
            raise RuntimeError("Page.goto: net::ERR_ABORTED at " + url)
        return real_goto(url, **kw)
    page.goto = goto


Booker.launch = launch
from msz.entry import main  # noqa: E402
main()
