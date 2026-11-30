"""Pitch (F0) estimate in scripts/meeting-speech-worker.py: synthetic tones, noise, and per-utterance cost.

Run: python tests/meeting-speech-pitch-test.py   (needs numpy only; the recognizer is not loaded)
"""
import ast
import math
import os
import time

import numpy as np

WORKER = os.path.join(os.path.dirname(__file__), "..", "scripts", "meeting-speech-worker.py")
tree = ast.parse(open(WORKER, encoding="utf-8").read())
scope = {"np": np, "math": math}
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in ("pitch", "safe_pitch")], type_ignores=[]), WORKER, "exec"), scope)
pitch = scope["pitch"]
safe_pitch = scope["safe_pitch"]
rng = np.random.default_rng(7)


def voice(f0, seconds=3.0, harmonics=8, jitter=0.0):
    t = np.arange(int(seconds * 16000)) / 16000
    freq = f0 * (1 + jitter * np.sin(2 * np.pi * 3 * t))  # slow vibrato like intonation
    phase = 2 * np.pi * np.cumsum(freq) / 16000
    out = sum(np.sin(k * phase) / k for k in range(1, harmonics + 1))
    return (0.3 * out / np.max(np.abs(out))).astype(np.float32)


def near(got, want, tol):
    assert got is not None and abs(got - want) <= tol, f"want {want}±{tol}, got {got}"


near(pitch(np.sin(2 * np.pi * 110 * np.arange(48000) / 16000).astype(np.float32) * 0.3, 0, 3), 110, 2)
near(pitch(np.sin(2 * np.pi * 220 * np.arange(48000) / 16000).astype(np.float32) * 0.3, 0, 3), 220, 3)
near(pitch(voice(110), 0, 3), 110, 2)
near(pitch(voice(220), 0, 3), 220, 3)
near(pitch(voice(130, jitter=0.1), 0, 3), 130, 6)
near(pitch(voice(200, jitter=0.1), 0, 3), 200, 8)
# Missing fundamental (telephone-band male voice): harmonics 2..8 of 110 Hz still read as 110, not 220.
t = np.arange(48000) / 16000
near(pitch((sum(np.sin(2 * np.pi * 110 * k * t) / k for k in range(2, 9)) * 0.1).astype(np.float32), 0, 3), 110, 3)
# Noise and silence have no pitch; too short a clip has none either.
assert pitch((rng.standard_normal(48000) * 0.1).astype(np.float32), 0, 3) is None
assert pitch(np.zeros(48000, dtype=np.float32), 0, 3) is None
assert pitch(voice(110), 0, 0.2) is None
# Noisy male voice (about 10 dB SNR) stays male.
noisy = voice(120) + (rng.standard_normal(48000) * 0.03).astype(np.float32)
near(pitch(noisy, 0, 3), 120, 6)

# Cost: a long 12 s utterance must take well under 20 ms.
long = voice(140, seconds=12, jitter=0.1)
pitch(long, 0, 12)
# Best of 5 rounds: wall time on a busy machine is noisy, the fastest round reflects the real cost.
rounds = []
for _ in range(5):
    began = time.perf_counter()
    for _ in range(4):
        pitch(long, 0, 12)
    rounds.append((time.perf_counter() - began) / 4 * 1000)
cost = min(rounds)
print(f"12 s utterance: {cost:.1f} ms")
assert cost < 20, f"too slow: {cost:.1f} ms"
# A pitch failure or NaN must never lose the transcript line: safe_pitch turns both into None.
near(safe_pitch(voice(110), 0, 3), 110, 2)
def boom(*_):
    raise ValueError("bad frame")
scope["pitch"] = boom
assert safe_pitch(voice(110), 0, 3) is None
scope["pitch"] = lambda *_: float("nan")
assert safe_pitch(voice(110), 0, 3) is None
scope["pitch"] = lambda *_: float("inf")
assert safe_pitch(voice(110), 0, 3) is None
scope["pitch"] = pitch
print("pitch tests passed")
