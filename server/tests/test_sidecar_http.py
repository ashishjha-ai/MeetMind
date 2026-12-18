"""HTTP-level tests of the sidecar (real handler, real sockets). Whisper itself is replaced by a fake;
ffmpeg / Tesseract are used for real when installed, otherwise those tests are skipped."""
import base64
import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import wave
from unittest import mock

import fakes
from fakes import FakeBackend, tone_pcm16
import loopback
import sidecar


def call(base, method, path, body=None, headers=None):
    data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers or {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


class SidecarHTTP(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.backend = FakeBackend()
        cls.cap = loopback.LoopbackCapture(cls.backend, lambda a, l: ("namaste duniya", "hi"), chunk_seconds=3600)
        cls.patch = mock.patch.object(sidecar, "_capture", cls.cap)
        cls.patch.start()
        cls.srv = sidecar.ThreadingSidecar(("127.0.0.1", 0), sidecar.SidecarHandler)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.cap.stop()
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.patch.stop()

    # ---- health / misc
    def test_health(self):
        st, j = call(self.base, "GET", "/health")
        self.assertEqual(st, 200)
        self.assertTrue(j["ok"])

    def test_unknown_route(self):
        self.assertEqual(call(self.base, "GET", "/nope")[0], 404)

    # ---- /transcribe
    def test_transcribe_rejects_empty(self):
        st, j = call(self.base, "POST", "/transcribe", b"", {"Content-Type": "audio/webm"})
        self.assertEqual((st, j["error"]), (400, "empty audio"))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_transcribe_real_webm_is_converted_to_16k_mono_wav(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "t.webm")
            subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libopus", p],
                           capture_output=True, check=True)
            with open(p, "rb") as fh:
                webm = fh.read()
        self.assertEqual(webm[:4], b"\x1a\x45\xdf\xa3")
        seen = {}

        def fake(source, language=None):
            with wave.open(source, "rb") as w:   # raises if the sidecar did not hand over a valid WAV
                seen["fmt"] = (w.getframerate(), w.getnchannels(), w.getnframes())
            seen["lang"] = language
            return "hello from tab", "en"

        with mock.patch.object(sidecar, "whisper_transcribe", fake):
            # exactly what the browser sends: codecs parameter in the content type, ?language=
            st, j = call(self.base, "POST", "/transcribe?language=en", webm, {"Content-Type": "audio/webm;codecs=opus"})
        self.assertEqual((st, j), (200, {"text": "hello from tab", "language": "en"}))
        self.assertEqual(seen["fmt"][:2], (16000, 1))
        self.assertAlmostEqual(seen["fmt"][2] / 16000, 2.0, delta=0.15)
        self.assertEqual(seen["lang"], "en")

    def test_webm_is_detected_by_magic_bytes_even_without_content_type_and_without_ffmpeg(self):
        seen = {}

        def fake(source, language=None):
            seen["suffix"] = os.path.splitext(source)[1]
            with open(source, "rb") as fh:
                seen["head"] = fh.read(4)
            return "x", "en"

        with mock.patch.object(sidecar, "whisper_transcribe", fake), mock.patch.object(sidecar.shutil, "which", lambda n: None):
            st, _ = call(self.base, "POST", "/transcribe", b"\x1a\x45\xdf\xa3" + b"\x00" * 64, {"Content-Type": "application/octet-stream"})
        self.assertEqual(st, 200)
        self.assertEqual(seen["suffix"], ".webm")             # handed to faster-whisper's own decoder
        self.assertEqual(seen["head"], b"\x1a\x45\xdf\xa3")

    def test_wav_passthrough(self):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b"\x00\x01" * 1600)
        seen = {}
        with mock.patch.object(sidecar, "whisper_transcribe", lambda s, l=None: (seen.setdefault("s", os.path.splitext(s)[1]) and "ok", "en")):
            st, j = call(self.base, "POST", "/transcribe", buf.getvalue(), {"Content-Type": "audio/wav"})
        self.assertEqual(st, 200)
        self.assertEqual(seen["s"], ".wav")

    def test_transcribe_engine_error_is_returned_as_json_500(self):
        def boom(source, language=None):
            raise RuntimeError("model exploded")
        with mock.patch.object(sidecar, "whisper_transcribe", boom):
            st, j = call(self.base, "POST", "/transcribe", b"\x1a\x45\xdf\xa3" + b"\0" * 8, {"Content-Type": "audio/webm"})
        self.assertEqual(st, 500)
        self.assertIn("model exploded", j["error"])

    # ---- loopback over HTTP
    def test_loopback_flow_start_events_pause_stop(self):
        st, devs = call(self.base, "GET", "/loopback/devices")
        self.assertTrue(devs["supported"])
        self.assertEqual(devs["defaultDevice"], "Speakers (Realtek)")

        st, j = call(self.base, "POST", "/loopback/start", {"language": "hi"})
        self.assertEqual((st, j["ok"], j["device"]), (200, True, "Speakers (Realtek)"))
        session = j["session"]

        self.backend.stream.cb(tone_pcm16(1.5))
        self.assertEqual(call(self.base, "POST", "/loopback/pause", {})[0], 200)
        self.assertEqual(call(self.base, "POST", "/loopback/resume", {})[0], 200)
        self.backend.stream.cb(tone_pcm16(1.5))
        self.assertEqual(call(self.base, "POST", "/loopback/stop", {})[0], 200)

        st, ev = call(self.base, "GET", f"/loopback/events?session={session}&since=0")
        self.assertEqual(st, 200)
        self.assertEqual([e["text"] for e in ev["events"]], ["namaste duniya", "namaste duniya"])
        self.assertEqual(ev["events"][0]["language"], "hi")
        self.assertFalse(ev["recording"])
        # cursor: nothing new after the last seq
        _, ev2 = call(self.base, "GET", f"/loopback/events?session={session}&since={ev['next']}")
        self.assertEqual(ev2["events"], [])

    def test_loopback_start_with_missing_device_is_404_and_never_falls_back(self):
        before = len(self.backend.opened)
        st, j = call(self.base, "POST", "/loopback/start", {"device": "Bluetooth Buds"})
        self.assertEqual(st, 404)
        self.assertIn("Bluetooth Buds", j["error"])
        self.assertEqual(len(self.backend.opened), before)

    def test_loopback_unsupported_platform_is_501_with_message(self):
        cap = loopback.LoopbackCapture(loopback.PyAudioWBackend(platform="linux"), lambda a, l: ("", ""))
        with mock.patch.object(sidecar, "_capture", cap):
            st, j = call(self.base, "POST", "/loopback/start", {})
            st2, status = call(self.base, "GET", "/loopback/status")
        self.assertEqual(st, 501)
        self.assertIn("Windows", j["error"])
        self.assertFalse(status["supported"])
        self.assertIn("Windows", status["reason"])

    # ---- OCR
    def test_ocr_reports_missing_dependency_clearly(self):
        with mock.patch.object(sidecar, "_ocr_modules", side_effect=RuntimeError("Tesseract not found: x")):
            st, j = call(self.base, "POST", "/ocr", {"image": "data:image/png;base64,AAAA"})
        self.assertEqual(st, 503)
        self.assertIn("Tesseract", j["error"])

    @unittest.skipUnless(shutil.which("tesseract"), "tesseract not installed")
    def test_ocr_reads_text_from_a_tab_screenshot_data_url(self):
        from PIL import Image, ImageDraw, ImageFont
        img = Image.new("RGB", (900, 200), "white")
        ImageDraw.Draw(img).text((20, 60), "MEETMIND VIDEO TEXT 2026", fill="black", font=ImageFont.load_default(size=48))
        buf = io.BytesIO(); img.save(buf, "PNG")
        data_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
        st, j = call(self.base, "POST", "/ocr", {"image": data_url, "lang": "eng"})
        self.assertEqual(st, 200)
        self.assertIn("MEETMIND", j["text"].upper())
        self.assertIn("2026", j["text"])


    # ---- security / input validation (regressions)
    def test_web_page_origin_cannot_call_sidecar(self):
        # A normal website must not be able to trigger screen OCR / capture.
        st, _ = call(self.base, "POST", "/ocr", {"lang": "eng"},
                     {"Content-Type": "application/json", "Origin": "https://evil.example"})
        self.assertEqual(st, 403)
        st, _ = call(self.base, "GET", "/health", None, {"Origin": "https://evil.example"})
        self.assertEqual(st, 403)

    def test_extension_origin_is_allowed(self):
        st, j = call(self.base, "GET", "/health", None, {"Origin": "chrome-extension://abc"})
        self.assertEqual(st, 200)
        self.assertIn("whisperInstalled", j)

    def test_ocr_invalid_json_is_400_not_a_screen_grab(self):
        st, j = call(self.base, "POST", "/ocr", b"not json", {"Content-Type": "application/json"})
        self.assertEqual(st, 400)
        self.assertIn("JSON", j["error"])

    def test_ocr_bad_language_is_400(self):
        st, _ = call(self.base, "POST", "/ocr", {"image": "data:image/png;base64,AAAA", "lang": "eng; rm"})
        self.assertEqual(st, 400)

    def test_transcribe_bad_language_is_400(self):
        st, _ = call(self.base, "POST", "/transcribe?language=xx!!", b"\x1a\x45\xdf\xa3" + b"\0" * 8,
                     {"Content-Type": "audio/webm"})
        self.assertEqual(st, 400)

    def test_events_bad_since_is_400(self):
        st, _ = call(self.base, "GET", "/loopback/events?since=abc")
        self.assertEqual(st, 400)


class AvVersionGuard(unittest.TestCase):
    """Regression: PyAV 19 removed metadata_errors, breaking faster-whisper 1.2.1."""

    def test_av_19_is_flagged_with_fix_command(self):
        msg = sidecar.av_version_problem("19.1.0")
        self.assertIsNotNone(msg)
        self.assertIn("pip install -r server/requirements.txt", msg)

    def test_av_18_and_17_are_fine(self):
        self.assertIsNone(sidecar.av_version_problem("18.1.1"))
        self.assertIsNone(sidecar.av_version_problem("17.1.0"))
        self.assertIsNone(sidecar.av_version_problem("unknown"))

    def test_requirements_pin_av_below_19(self):
        req = open(os.path.join(os.path.dirname(__file__), "..", "requirements.txt"), encoding="utf-8").read()
        self.assertIn("av>=18,<19", req)
        self.assertIn("av>=17.1,<18", req)


if __name__ == "__main__":
    unittest.main()
