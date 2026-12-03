import sys
import time
import unittest
from unittest import mock

import numpy as np

import fakes
from fakes import Clock, FakeBackend, FakePyAudioModule, silence_pcm16, tone_pcm16
import loopback
from loopback import LoopbackCapture, LoopbackError, PyAudioWBackend, resample_to_16k, to_mono_float


def make_capture(backend=None, texts=None, clock=None, chunk_seconds=3600):
    """chunk_seconds is huge so only pause/stop cut chunks → deterministic."""
    seen = []
    texts = iter(texts or [f"text{i}" for i in range(1, 20)])

    def fake_stt(audio, language):
        seen.append((audio, language))
        return next(texts), "en"

    cap = LoopbackCapture(backend or FakeBackend(), fake_stt, chunk_seconds=chunk_seconds, clock=clock or time.monotonic)
    return cap, seen


class AudioMath(unittest.TestCase):
    def test_stereo_to_mono(self):
        pcm = np.array([1000, 3000, -2000, -4000], dtype=np.int16).tobytes()  # 2 frames, 2 channels
        m = to_mono_float(pcm, 2)
        self.assertEqual(len(m), 2)
        self.assertAlmostEqual(float(m[0]), 2000 / 32768, places=4)
        self.assertAlmostEqual(float(m[1]), -3000 / 32768, places=4)

    def test_resample_48k_and_44k(self):
        for rate in (48000, 44100, 32000, 16000):
            t = np.arange(rate) / rate
            x = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
            y = resample_to_16k(x, rate)
            self.assertAlmostEqual(len(y) / 16000, 1.0, delta=0.01, msg=f"rate {rate}")
            peak_hz = np.argmax(np.abs(np.fft.rfft(y))) * 16000 / len(y)
            self.assertAlmostEqual(peak_hz, 440, delta=5, msg=f"rate {rate}")


class BackendSelection(unittest.TestCase):
    def test_not_windows_is_reported_not_faked(self):
        with self.assertRaises(LoopbackError) as cm:
            PyAudioWBackend(platform="linux").check()
        self.assertEqual(cm.exception.code, "unsupported")
        self.assertIn("Windows", cm.exception.message)
        self.assertIn("Browser Tab Audio", cm.exception.message)

    def test_missing_pyaudiowpatch_gives_install_hint(self):
        with mock.patch.dict(sys.modules, {"pyaudiowpatch": None}):  # forces ImportError even if installed
            with self.assertRaises(LoopbackError) as cm:
                PyAudioWBackend(platform="win32").check()
        self.assertIn("pip install PyAudioWPatch", cm.exception.message)

    def test_lists_loopback_outputs_and_marks_default_without_hardcoded_index(self):
        b = PyAudioWBackend(module=FakePyAudioModule(), platform="win32")
        b.open_session()
        devs = b.list_outputs()
        b.close_session()
        self.assertEqual([d.id for d in devs], ["Speakers (Realtek(R) Audio)", "Headphones (USB)"])
        self.assertEqual([d.is_default for d in devs], [True, False])
        self.assertEqual([d.index for d in devs], [41, 44])  # whatever Windows reports at runtime
        self.assertEqual((devs[1].rate, devs[1].channels), (44100, 2))

    def test_no_wasapi(self):
        b = PyAudioWBackend(module=FakePyAudioModule(wasapi=False), platform="win32")
        b.open_session()
        with self.assertRaises(LoopbackError):
            b.list_outputs()

    def test_only_loopback_endpoint_is_opened(self):
        mod = FakePyAudioModule()
        b = PyAudioWBackend(module=mod, platform="win32")
        b.open_session()
        dev = b.list_outputs()[1]
        b.open_stream(dev, lambda d: None)
        opened = mod.PyAudio.opened[-1]
        self.assertEqual(opened["input_device_index"], 44)         # the loopback endpoint of that output
        self.assertTrue(opened["input"])
        self.assertEqual((opened["rate"], opened["channels"]), (44100, 2))  # native format, no microphone defaults


class CaptureSession(unittest.TestCase):
    def test_default_device_and_audio_reaches_transcriber_and_events(self):
        be = FakeBackend()
        cap, seen = make_capture(be)
        info = cap.start(language="hi")
        self.assertEqual(info["device"], "Speakers (Realtek)")
        be.stream.cb(tone_pcm16(2.0, 48000, 2))
        cap.stop()
        self.assertEqual(len(seen), 1)
        audio, lang = seen[0]
        self.assertEqual(lang, "hi")
        self.assertEqual(audio.dtype, np.float32)
        self.assertAlmostEqual(len(audio) / 16000, 2.0, delta=0.02)   # resampled 48k → 16k
        r = cap.events_since(info["session"], 0)
        self.assertEqual([e["text"] for e in r["events"]], ["text1"])
        self.assertFalse(r["recording"])
        self.assertIsNone(r["error"])
        self.assertTrue(be.stream.closed)
        self.assertEqual(be.closed_sessions, be.sessions)              # PortAudio released

    def test_never_opens_anything_but_the_chosen_loopback_device(self):
        be = FakeBackend()
        cap, _ = make_capture(be)
        cap.start(device_id="Headphones (USB)")
        cap.stop()
        self.assertEqual([d.name for d in be.opened], ["Headphones (USB)"])
        self.assertEqual(be.opened[0].index, 23)

    def test_missing_selected_device_is_an_error_not_a_substitution(self):
        be = FakeBackend()
        cap, _ = make_capture(be)
        with self.assertRaises(LoopbackError) as cm:
            cap.start(device_id="Bluetooth Buds")
        self.assertEqual(cm.exception.code, "not-found")
        self.assertIn("Bluetooth Buds", cm.exception.message)
        self.assertIn("Speakers (Realtek)", cm.exception.message)   # tells the user what exists
        self.assertEqual(be.opened, [])                             # nothing was opened, in particular no fallback
        self.assertFalse(cap.status()["recording"])

    def test_no_output_devices(self):
        cap, _ = make_capture(FakeBackend(devices=[]))
        with self.assertRaises(LoopbackError) as cm:
            cap.start()
        self.assertIn("No audio output", cm.exception.message)

    def test_no_default_device(self):
        devs = [loopback.OutputDevice("A", "A", False, 1, 48000, 2)]
        cap, _ = make_capture(FakeBackend(devices=devs))
        with self.assertRaises(LoopbackError) as cm:
            cap.start()
        self.assertIn("default", cm.exception.message.lower())

    def test_silence_and_tiny_fragments_are_not_transcribed(self):
        be = FakeBackend()
        cap, seen = make_capture(be)
        cap.start()
        be.stream.cb(silence_pcm16(3.0))
        cap.flush()                            # a chunk that is pure silence
        be.stream.cb(tone_pcm16(0.1))          # a chunk shorter than MIN_CHUNK_SECONDS
        cap.flush()
        cap.stop()
        self.assertEqual(seen, [])
        self.assertEqual(cap.events_since(cap.status()["session"], 0)["events"], [])

    def test_pause_excludes_paused_audio_and_timeline_skips_the_gap(self):
        clock, be = Clock(), FakeBackend()
        cap, seen = make_capture(be, clock=clock)
        info = cap.start()
        be.stream.cb(tone_pcm16(1.0))
        clock.t = 5.0
        cap.pause()                                  # flushes the 1 s already heard
        self.assertTrue(cap.events_since(info["session"], 0)["paused"])
        be.stream.cb(tone_pcm16(1.0))                # arrives while paused → must be ignored
        clock.t = 100.0
        cap.resume()
        be.stream.cb(tone_pcm16(1.0))
        cap.stop()
        self.assertEqual(len(seen), 2)               # the paused second never reached Whisper
        starts = [e["startMs"] for e in cap.events_since(info["session"], 0)["events"]]
        self.assertEqual(starts, [0, 5000])          # 95 s of pause is not on the timeline

    def test_cursor_returns_only_new_events_and_foreign_session_is_empty(self):
        be = FakeBackend()
        cap, _ = make_capture(be, chunk_seconds=0.3)  # let the real flusher cut chunks
        info = cap.start()
        be.stream.cb(tone_pcm16(1.0))
        deadline = time.time() + 5
        while time.time() < deadline and not cap.events_since(info["session"], 0)["events"]:
            time.sleep(0.05)
        first = cap.events_since(info["session"], 0)
        self.assertEqual(len(first["events"]), 1)
        be.stream.cb(tone_pcm16(1.0))
        cap.stop()
        later = cap.events_since(info["session"], first["next"])
        self.assertEqual([e["seq"] for e in later["events"]], [2])
        self.assertEqual(cap.events_since("other-session", 0)["events"], [])

    def test_device_lost_ends_session_with_actionable_error(self):
        be = FakeBackend()
        cap, seen = make_capture(be)
        info = cap.start()
        be.stream.cb(tone_pcm16(1.0))
        be.stream.active = False                      # Windows reports the endpoint gone
        deadline = time.time() + 5
        while time.time() < deadline and cap.events_since(info["session"], 0)["recording"]:
            time.sleep(0.05)
        r = cap.events_since(info["session"], 0)
        self.assertFalse(r["recording"])
        self.assertIn("Speakers (Realtek)", r["error"])
        self.assertIn("Press Start", r["error"])
        self.assertEqual(len(r["events"]), 1)         # text captured before the loss is still delivered
        self.assertEqual(len(be.opened), 1)           # and nothing else (no mic) was opened

    def test_transcription_failure_is_visible_and_capture_continues(self):
        be = FakeBackend()
        calls = {"n": 0}

        def stt(audio, lang):
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("model missing")
            return "ok", "en"

        cap = LoopbackCapture(be, stt, chunk_seconds=3600)
        info = cap.start()
        be.stream.cb(tone_pcm16(1.0))
        cap.flush()
        for _ in range(100):
            if cap.events_since(info["session"], 0)["sttError"]:
                break
            time.sleep(0.05)
        self.assertIn("model missing", cap.events_since(info["session"], 0)["sttError"])
        self.assertTrue(cap.events_since(info["session"], 0)["recording"])
        be.stream.cb(tone_pcm16(1.0))
        cap.stop()
        r = cap.events_since(info["session"], 0)
        self.assertEqual([e["text"] for e in r["events"]], ["ok"])
        self.assertIsNone(r["sttError"])

    def test_no_sound_for_a_minute_warns_but_does_not_fail(self):
        clock, be = Clock(), FakeBackend()
        cap, _ = make_capture(be, clock=clock)
        info = cap.start()
        clock.t = loopback.NO_SOUND_WARN_SECONDS + 5
        for _ in range(60):
            time.sleep(0.05)
            if cap.events_since(info["session"], 0)["warning"]:
                break
        r = cap.events_since(info["session"], 0)
        self.assertIn("Speakers (Realtek)", r["warning"])
        self.assertTrue(r["recording"])
        self.assertIsNone(r["error"])
        cap.stop()

    def test_starting_again_ends_the_previous_session(self):
        be = FakeBackend()
        cap, _ = make_capture(be)
        a = cap.start()
        b = cap.start()
        self.assertNotEqual(a["session"], b["session"])
        cap.stop()

    def test_status_reports_unsupported_reason(self):
        cap, _ = make_capture(FakeBackend(error=LoopbackError("not on this OS", "unsupported")))
        st = cap.status()
        self.assertFalse(st["supported"])
        self.assertEqual(st["reason"], "not on this OS")
        with self.assertRaises(LoopbackError):
            cap.start()

    def test_status_lists_devices(self):
        cap, _ = make_capture(FakeBackend())
        st = cap.status()
        self.assertTrue(st["supported"])
        self.assertEqual(st["defaultDevice"], "Speakers (Realtek)")
        self.assertEqual([d["id"] for d in st["devices"]], ["Speakers (Realtek)", "Headphones (USB)"])


if __name__ == "__main__":
    unittest.main()
