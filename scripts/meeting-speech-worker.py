"""Local CPU transcription for meetings (SenseVoice via sherpa-onnx); stdout is a JSON-lines protocol.

Request:  {"id": 1, "file": "x.wav", "voiceprint": true}
Response: {"id": 1, "lang": "<|en|>", "segments": [{"start": 0.0, "end": 2.1, "text": "...", "lang": "<|en|>", "voice": [..192 floats..], "f0": 118.5}]}
"f0" (with voiceprint requests) is the utterance's median pitch in Hz, null when there is too little voiced sound.
Sentences are cut at sentence punctuation or long pauses, so each line in the transcript is one utterance.
Caption request (live subtitles, short clip): {"id": 2, "file": "y.wav", "caption": true}
Response: {"id": 2, "text": "...", "lang": "<|en|>"}  (whole clip as one text, no sentence split, no voiceprint)
"lang" is the recognizer's language tag; "" when the recognizer gives none.
"""
import json
import math
import os
import sys
import wave

import numpy as np
import sherpa_onnx

sys.stdout.reconfigure(encoding="utf-8")
sys.stdin.reconfigure(encoding="utf-8")
ROOT = sys.argv[1]
THREADS = int(os.environ.get("MEETING_ASR_THREADS", "2"))
recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
    model=os.path.join(ROOT, "model.int8.onnx"), tokens=os.path.join(ROOT, "tokens.txt"),
    num_threads=THREADS, use_itn=True, language="auto")
voice_model = os.path.join(ROOT, "voiceprint.onnx")
extractor = None
if os.path.exists(voice_model):
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=voice_model, num_threads=1))

END = set("。？！?!")
SOFT = set("，,；;")
FILLER = {"嗯", "啊", "呃", "哦", "额", "yeah", "the", "嗯嗯", "啊啊", "okay", "ok", "yes", "uh", "um", "i"}
TAIL = 0.25


def read(path):
    with wave.open(path, "rb") as source:
        if source.getsampwidth() != 2:
            raise ValueError("Expected PCM16 WAV")
        rate = source.getframerate()
        samples = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
        samples = samples.reshape(-1, source.getnchannels()).mean(axis=1)
    if rate != 16000:
        samples = np.interp(np.arange(round(len(samples) * 16000 / rate)) * rate / 16000, np.arange(len(samples)), samples).astype(np.float32)
    return samples


def sentences(tokens, stamps, total):
    """Group tokens into utterances: end punctuation, a pause over 0.8 s, or a comma once a line passes 12 s."""
    out, cur, start = [], "", None
    for i, (tok, at) in enumerate(zip(tokens, stamps)):
        if start is None:
            start = at
        nxt = stamps[i + 1] if i + 1 < len(stamps) else None
        cur += tok
        pause = nxt is not None and nxt - at > 0.8
        long_line = at - start > 12 and tok in SOFT
        if tok in END or pause or long_line or nxt is None:
            end = min(total, (nxt if nxt is not None and not pause else at + TAIL + 0.2))
            out.append((start, max(end, start + 0.3), cur))
            cur, start = "", None
    return out


def clean(text):
    stripped = text.strip().strip("，。？！,.?! ").strip()
    # 只剩标点的句子（停顿后模型单独吐出的「。」）不成一行：真人录音 57 秒里出现 3 次。
    return "" if not stripped or stripped.lower() in FILLER else text.strip()


def voiceprint(samples, start, end):
    if extractor is None or end - start < 1.0:
        return None
    clip = samples[int(start * 16000):int(end * 16000)]
    stream = extractor.create_stream()
    stream.accept_waveform(16000, clip)
    stream.input_finished()
    vec = np.array(extractor.compute(stream), dtype=np.float32)
    norm = float(np.linalg.norm(vec))
    return [round(float(v), 4) for v in vec / norm] if norm > 0 else None


def pitch(samples, start, end):
    """Median F0 in Hz over voiced frames of one utterance (YIN, threshold 0.2, on 8 kHz, 40 ms frames, 20 ms hop); None when it can't tell.

    Used to guess a speaker's gender from voice height (typical adult male ~85-155 Hz, female ~165-255 Hz).
    """
    clip = samples[int(start * 16000):int(end * 16000)]
    if len(clip) < 0.3 * 16000:
        return None
    # Low-pass at 1 kHz and resample to 8 kHz in one FFT: formants above 1 kHz make YIN miss voiced frames
    # (on TTS meeting audio this keeps ~30% more frames and brings medians within ~4 Hz of librosa pYIN).
    # Length cut to a multiple of 2048 (drops < 0.13 s) so the FFT size has only small factors and stays fast.
    size = len(clip) // 2048 * 2048
    x = np.fft.irfft(np.fft.rfft(clip[:size])[:size // 16], size // 2) * 0.5
    win, hop, lo, hi = 320, 160, 20, 134  # lags 20..134 samples = 400..60 Hz
    count = 1 + (len(x) - win) // hop
    if count < 3:
        return None
    # Long utterances: at most 250 evenly spread frames keep the cost per line under ~10 ms; the median barely moves.
    starts = hop * np.arange(count)[::max(1, -(-count // 250))]
    frames = x[np.arange(win)[None, :] + starts[:, None]]
    frames -= frames.mean(axis=1, keepdims=True)
    energy = (frames ** 2).mean(axis=1)
    frames = frames[energy > max(1e-7, 0.05 * float(np.percentile(energy, 95)))]
    if len(frames) < 3:
        return None
    spec = np.fft.rfft(frames, 512)  # 512 >= win + hi + 1, so lags up to hi don't wrap around
    corr = np.fft.irfft(spec * np.conj(spec), 512)[:, :hi + 2]
    cum = np.cumsum(frames ** 2, axis=1)
    taus = np.arange(hi + 2)
    head = cum[:, win - 1 - taus]  # sum of x[j]^2 for j < win - tau
    tail = cum[:, -1:] - np.concatenate([np.zeros((len(frames), 1)), cum[:, :hi + 1]], axis=1)  # j >= tau
    diff = np.maximum(head + tail - 2 * corr, 0)[:, 1:]  # tau = 1..hi+1
    norm = diff * np.arange(1, hi + 2) / np.maximum(np.cumsum(diff, axis=1), 1e-12)
    band = norm[:, lo - 1:hi]  # tau = lo..hi
    below = band < 0.2
    voiced = below.any(axis=1)
    if voiced.sum() < 3:
        return None
    band, below = band[voiced], below[voiced]
    idx = np.arange(band.shape[1])[None, :]
    first = below.argmax(axis=1)[:, None]
    after = ~below & (idx > first)
    stop = np.where(after.any(axis=1), after.argmax(axis=1), band.shape[1])[:, None]
    best = np.where((idx >= first) & (idx < stop), band, np.inf).argmin(axis=1)
    # Parabolic refinement around the dip: lag resolution at 8 kHz is ~3 Hz near 220 Hz otherwise.
    rows = np.arange(len(best))
    left, right = band[rows, np.maximum(best - 1, 0)], band[rows, np.minimum(best + 1, band.shape[1] - 1)]
    mid = band[rows, best]
    bend = left + right - 2 * mid
    shift = np.where((best > 0) & (best < band.shape[1] - 1) & (bend > 0), (left - right) / (2 * np.where(bend > 0, bend, 1)), 0)
    f0 = 8000.0 / (best + lo + shift)
    return round(float(np.median(f0)), 1)


def safe_pitch(samples, start, end):
    """Pitch is only a hint for labelling speakers: any failure or non-finite value gives None, never loses the transcript."""
    try:
        value = pitch(samples, start, end)
    except Exception:
        return None
    return value if value is not None and math.isfinite(value) else None


def decode(samples):
    """Recognizer result for the whole clip, or None for a clip that is too short or silent."""
    if len(samples) / 16000 < 0.2 or float(np.sqrt(np.mean(samples ** 2))) < 1e-4:
        return None
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, samples)
    recognizer.decode_stream(stream)
    return stream.result


def lang_of(result):
    return str(getattr(result, "lang", "") or "") if result is not None else ""


def caption(request):
    result = decode(read(request["file"]))
    text = clean(result.text) if result is not None else ""
    return {"text": text, "lang": lang_of(result) if text else ""}


def transcribe(request):
    samples = read(request["file"])
    total = len(samples) / 16000
    result = decode(samples)
    if result is None:
        return [], ""
    lang = lang_of(result)
    tokens, stamps = list(result.tokens), list(result.timestamps)
    if not tokens or len(tokens) != len(stamps):
        text = clean(result.text)
        return ([{"start": 0.0, "end": total, "text": text, "lang": lang}] if text else []), lang
    segments = []
    for start, end, text in sentences(tokens, stamps, total):
        text = clean(text)
        if not text:
            continue
        item = {"start": round(start, 2), "end": round(end, 2), "text": text, "lang": lang}
        if request.get("voiceprint"):
            vec = voiceprint(samples, start, end)
            if vec:
                item["voice"] = vec
            item["f0"] = safe_pitch(samples, start, end)
        segments.append(item)
    return segments, lang


print(json.dumps({"event": "ready", "engine": "sensevoice", "voiceprint": extractor is not None}), flush=True)
for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        if request.get("caption"):
            reply = {"id": request["id"], **caption(request)}
        else:
            segments, lang = transcribe(request)
            reply = {"id": request["id"], "segments": segments, "lang": lang}
        print(json.dumps(reply, ensure_ascii=False), flush=True)
    except Exception as exc:  # report per request; the worker keeps serving
        print(json.dumps({"id": request.get("id"), "error": str(exc)}, ensure_ascii=False), flush=True)
