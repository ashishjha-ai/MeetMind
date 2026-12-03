#!/usr/bin/env python3
"""
MeetMind Python Sidecar — port 8788
Handles:
  GET  /health                – {"ok":true, ...}
  POST /transcribe            – audio blob (WebM/Opus or WAV) → {"text":str, "language":str}
  GET  /loopback/status       – capability + output devices + live state
  GET  /loopback/devices      – same payload as /loopback/status
  POST /loopback/start        – {"device"?:str, "language"?:str} start Windows WASAPI loopback capture
  POST /loopback/pause|resume – pause / resume the running capture
  POST /loopback/stop         – stop, transcribe the last chunk, keep the text pollable
  GET  /loopback/events       – ?session=…&since=N → new transcript segments (polled via Node)
  POST /ocr                   – {"image": dataURL|base64, "lang"} or {"x","y","w","h","lang"} → {"text":str}

Dependencies:
  faster-whisper          pip install faster-whisper          (speech-to-text, bundles PyAV for decoding)
  numpy                   pip install numpy
  PyAudioWPatch           pip install PyAudioWPatch           (Windows only — WASAPI loopback for "Computer Audio")
  pytesseract + Pillow    pip install pytesseract Pillow      (OCR; Tesseract exe: set TESSERACT_CMD or add to PATH)
Optional: ffmpeg on PATH (used to convert WebM→WAV; without it faster-whisper decodes WebM itself).

All heavy imports are lazy: the sidecar starts even if some of them are missing, and each feature
reports exactly what is missing.
"""

import base64
import http.server
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import traceback
from urllib.parse import parse_qs, urlparse

import loopback  # server/loopback.py (same folder)

SIDECAR_PORT = int(os.environ.get("SIDECAR_PORT", 8788))
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "base")
WEBM_MAGIC = b"\x1a\x45\xdf\xa3"

# ── Whisper (loaded once, lazily) ─────────────────────────────────────────────
_whisper_model = None
_whisper_lock = threading.Lock()       # guards loading
_transcribe_lock = threading.Lock()    # the model is used by /transcribe AND by loopback → serialise


def get_whisper():
    global _whisper_model
    with _whisper_lock:
        if _whisper_model is None:
            from faster_whisper import WhisperModel  # lazy
            print(f"[sidecar] Loading faster-whisper model '{WHISPER_MODEL}' on CPU …", flush=True)
            _whisper_model = WhisperModel(
                WHISPER_MODEL, device="cpu", compute_type="int8",
                download_root=os.path.join(os.path.expanduser("~"), ".cache", "huggingface", "faster_whisper"),
            )
            print("[sidecar] Whisper model ready.", flush=True)
        return _whisper_model


def whisper_transcribe(source, language=None):
    """`source` = file path or 16 kHz mono float32 ndarray. VAD drops silence so Whisper cannot hallucinate on it."""
    model = get_whisper()
    kwargs = {"beam_size": 5, "vad_filter": True, "vad_parameters": {"min_silence_duration_ms": 500}}
    if language:
        kwargs["language"] = language
    with _transcribe_lock:
        segments, info = model.transcribe(source, **kwargs)
        text = " ".join(s.text.strip() for s in segments).strip()
    return text, info.language


# ── Audio format helpers (/transcribe) ────────────────────────────────────────

def webm_to_wav_bytes(webm_bytes: bytes) -> bytes:
    """Convert WebM/Opus → 16 kHz mono WAV with ffmpeg. Raises if ffmpeg is missing or fails."""
    with tempfile.NamedTemporaryFile(suffix=".webm", delete=False) as fin:
        fin.write(webm_bytes)
        in_path = fin.name
    out_path = in_path[: -len(".webm")] + ".wav"
    try:
        r = subprocess.run(["ffmpeg", "-y", "-i", in_path, "-ar", "16000", "-ac", "1", out_path],
                           capture_output=True, timeout=30)
        if r.returncode != 0:
            raise RuntimeError(f"ffmpeg error: {r.stderr.decode(errors='replace')[-300:]}")
        with open(out_path, "rb") as f:
            return f.read()
    finally:
        for p in (in_path, out_path):
            try:
                os.unlink(p)
            except OSError:
                pass


def prepare_audio_file(body_bytes: bytes, content_type: str) -> str:
    """
    Writes the uploaded audio to a temp file faster-whisper can read and returns its path
    (caller unlinks). WebM is converted with ffmpeg when it is installed; otherwise the .webm is
    passed straight to faster-whisper, whose bundled PyAV decoder reads it.
    """
    ct = (content_type or "").lower()
    if body_bytes[:4] == b"RIFF" or ct.startswith(("audio/wav", "audio/wave", "audio/x-wav")):
        suffix, data = ".wav", body_bytes
    elif body_bytes[:4] == WEBM_MAGIC or ct.startswith(("audio/webm", "video/webm")):
        suffix, data = ".webm", body_bytes
        if shutil.which("ffmpeg"):
            try:
                data, suffix = webm_to_wav_bytes(body_bytes), ".wav"
            except Exception as e:
                print(f"[sidecar] ffmpeg conversion failed ({e}); using the WebM directly", flush=True)
    else:
        suffix, data = ".bin", body_bytes  # unknown container: let the decoder sniff it
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(data)
        return tmp.name


# ── Loopback (Windows system audio) ───────────────────────────────────────────
_capture = None


def get_capture() -> "loopback.LoopbackCapture":
    global _capture
    if _capture is None:
        _capture = loopback.LoopbackCapture(loopback.PyAudioWBackend(), whisper_transcribe)
    return _capture


_LOOPBACK_HTTP = {"unsupported": 501, "not-found": 404, "open-failed": 500, "other": 500}


# ── OCR ───────────────────────────────────────────────────────────────────────

def _ocr_modules():
    """Import OCR deps lazily; returns (pytesseract, Image) or raises RuntimeError with a fix-it message."""
    try:
        import pytesseract
        from PIL import Image
    except Exception as e:
        raise RuntimeError(f"OCR needs 'pytesseract' and 'Pillow' ({e}). Install: pip install pytesseract Pillow")
    cmd = os.environ.get("TESSERACT_CMD")
    if not cmd:
        win = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
        cmd = win if os.path.exists(win) else None  # else rely on PATH
    if cmd:
        pytesseract.pytesseract.tesseract_cmd = cmd
    try:
        pytesseract.get_tesseract_version()
    except Exception as e:
        raise RuntimeError(f"Tesseract not found: {e}. Install from https://github.com/UB-Mannheim/tesseract/wiki or set TESSERACT_CMD.")
    return pytesseract, Image


def decode_image_payload(image: str):
    """data:image/...;base64,XXXX  or bare base64 → PIL image."""
    from PIL import Image
    b64 = image.split(",", 1)[1] if image.startswith("data:") and "," in image else image
    return Image.open(io.BytesIO(base64.b64decode(b64, validate=False)))


def run_ocr(body: dict) -> str:
    pytesseract, Image = _ocr_modules()
    lang = body.get("lang", "eng")
    if isinstance(body.get("image"), str) and body["image"]:
        img = decode_image_payload(body["image"])           # tab screenshot sent by the extension
    else:
        from PIL import ImageGrab                           # legacy: grab the physical screen
        x, y, w, h = (body.get(k) for k in ("x", "y", "w", "h"))
        img = ImageGrab.grab() if None in (x, y, w, h) else ImageGrab.grab(bbox=(int(x), int(y), int(x + w), int(y + h)))
    img = img.convert("RGB")
    w_px, _ = img.size
    if w_px < 800:  # upscale small images for better accuracy
        scale = max(1, 800 // w_px)
        img = img.resize((w_px * scale, img.size[1] * scale), Image.LANCZOS)
    return pytesseract.image_to_string(img, lang=lang).strip()


# ── HTTP handler ──────────────────────────────────────────────────────────────

class SidecarHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[sidecar] {self.address_string()} {fmt % args}", flush=True)

    def _send(self, code: int, body: dict):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        p = urlparse(self.path)
        qs = parse_qs(p.query)
        try:
            if p.path == "/health":
                return self._send(200, {"ok": True, "whisperModel": WHISPER_MODEL, "platform": sys.platform})
            if p.path in ("/loopback/status", "/loopback/devices"):
                return self._send(200, get_capture().status())
            if p.path == "/loopback/events":
                since = int((qs.get("since") or ["0"])[0] or 0)
                return self._send(200, get_capture().events_since((qs.get("session") or [""])[0], since))
            self._send(404, {"error": "not found"})
        except Exception:
            tb = traceback.format_exc()
            print(f"[sidecar] ERROR:\n{tb}", flush=True)
            self._send(500, {"error": tb.splitlines()[-1]})

    def do_POST(self):
        p = urlparse(self.path)
        qs = parse_qs(p.query)
        n = int(self.headers.get("Content-Length", 0) or 0)
        body_bytes = self.rfile.read(n) if n > 0 else b""
        content_type = self.headers.get("Content-Type", "")
        try:
            if p.path == "/transcribe":
                if not body_bytes:
                    return self._send(400, {"error": "empty audio"})
                language = (qs.get("language") or [None])[0]
                tmp = prepare_audio_file(body_bytes, content_type)
                try:
                    text, lang = whisper_transcribe(tmp, language)
                finally:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                print(f"[sidecar] transcribe → '{text[:80]}' (lang={lang})", flush=True)
                return self._send(200, {"text": text, "language": lang})

            if p.path.startswith("/loopback/"):
                return self._loopback_post(p.path, body_bytes)

            if p.path == "/ocr":
                try:
                    body = json.loads(body_bytes) if body_bytes else {}
                except Exception:
                    body = {}
                try:
                    text = run_ocr(body)
                except RuntimeError as e:
                    return self._send(503, {"error": str(e)})
                print(f"[sidecar] OCR ({body.get('lang', 'eng')}) → '{text[:80]}'", flush=True)
                return self._send(200, {"text": text})

            self._send(404, {"error": "not found"})
        except Exception:
            tb = traceback.format_exc()
            print(f"[sidecar] ERROR:\n{tb}", flush=True)
            self._send(500, {"error": tb.splitlines()[-1]})

    def _loopback_post(self, path: str, body_bytes: bytes):
        cap = get_capture()
        try:
            body = json.loads(body_bytes) if body_bytes else {}
        except Exception:
            body = {}
        try:
            if path == "/loopback/start":
                info = cap.start(device_id=body.get("device") or None, language=body.get("language") or None)
                print(f"[sidecar] Loopback started on '{info['device']}' (session {info['session']})", flush=True)
                return self._send(200, {"ok": True, **info})
            if path == "/loopback/pause":
                cap.pause()
                return self._send(200, {"ok": True})
            if path == "/loopback/resume":
                cap.resume()
                return self._send(200, {"ok": True})
            if path == "/loopback/stop":
                cap.stop()
                print("[sidecar] Loopback stopped.", flush=True)
                return self._send(200, {"ok": True})
            return self._send(404, {"error": "not found"})
        except loopback.LoopbackError as e:
            return self._send(_LOOPBACK_HTTP.get(e.code, 500), {"error": e.message, "code": e.code})


class ThreadingSidecar(http.server.ThreadingHTTPServer):
    daemon_threads = True  # polling /events must not wait behind a long /transcribe


def main():
    threading.Thread(target=lambda: _safe(get_whisper), daemon=True).start()  # warm the model
    server = ThreadingSidecar(("127.0.0.1", SIDECAR_PORT), SidecarHandler)
    print(f"[sidecar] Listening on http://127.0.0.1:{SIDECAR_PORT}", flush=True)
    st = get_capture().status()
    if st["supported"]:
        names = ", ".join(f"{d['name']}{' (default)' if d['isDefault'] else ''}" for d in st["devices"])
        print(f"[sidecar] Computer-audio loopback ready. Output devices: {names}", flush=True)
    else:
        print(f"[sidecar] Computer-audio loopback NOT available: {st['reason']}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("[sidecar] Stopping.", flush=True)
        get_capture().stop(join_timeout=5)


def _safe(fn):
    try:
        fn()
    except Exception as e:
        print(f"[sidecar] WARNING: could not preload Whisper: {e}", flush=True)


if __name__ == "__main__":
    main()
