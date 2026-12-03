"""Test doubles for the WASAPI backend (no audio hardware needed)."""
import math
import struct
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # server/
from loopback import OutputDevice  # noqa: E402


def tone_pcm16(seconds: float, rate: int = 48000, channels: int = 2, amp: float = 0.4, freq: float = 440.0) -> bytes:
    n = int(seconds * rate)
    out = bytearray()
    for i in range(n):
        v = int(amp * 32767 * math.sin(2 * math.pi * freq * i / rate))
        out += struct.pack("<h", v) * channels
    return bytes(out)


def silence_pcm16(seconds: float, rate: int = 48000, channels: int = 2) -> bytes:
    return b"\x00\x00" * channels * int(seconds * rate)


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


class FakeStream:
    def __init__(self, cb):
        self.cb, self.active, self.stopped, self.closed = cb, True, False, False

    def start_stream(self):
        pass

    def is_active(self):
        return self.active

    def stop_stream(self):
        self.stopped = True

    def close(self):
        self.closed = True


class FakeBackend:
    """Implements the backend interface used by LoopbackCapture."""

    def __init__(self, devices=None, error=None):
        # Indices are deliberately odd numbers: nothing may depend on a hard-coded index.
        self.devices = devices if devices is not None else [
            OutputDevice("Speakers (Realtek)", "Speakers (Realtek)", True, 17, 48000, 2),
            OutputDevice("Headphones (USB)", "Headphones (USB)", False, 23, 44100, 2),
        ]
        self.error = error
        self.opened = []        # devices a stream was opened on
        self.sessions = 0
        self.closed_sessions = 0
        self.stream = None

    def check(self):
        if self.error:
            raise self.error

    def open_session(self):
        self.check()
        self.sessions += 1

    def close_session(self):
        self.closed_sessions += 1

    def list_outputs(self):
        return list(self.devices)

    def open_stream(self, dev, cb):
        self.opened.append(dev)
        self.stream = FakeStream(cb)
        return self.stream


# ── fake `pyaudiowpatch` module for PyAudioWBackend ───────────────────────────
class FakePyAudioModule:
    paWASAPI = 13
    paInt16 = 8
    paContinue = 0

    def __init__(self, default_out_name="Speakers (Realtek(R) Audio)", loopbacks=None, wasapi=True):
        self._default = default_out_name
        self._loop = loopbacks if loopbacks is not None else [
            {"index": 41, "name": "Speakers (Realtek(R) Audio) [Loopback]", "defaultSampleRate": 48000.0, "maxInputChannels": 2, "isLoopbackDevice": True},
            {"index": 44, "name": "Headphones (USB) [Loopback]", "defaultSampleRate": 44100.0, "maxInputChannels": 2, "isLoopbackDevice": True},
        ]
        self._wasapi = wasapi
        self.terminated = 0
        mod = self

        class PyAudio:
            opened = []

            def get_host_api_info_by_type(self, t):
                if not mod._wasapi:
                    raise OSError("no wasapi")
                return {"defaultOutputDevice": 3}

            def get_device_info_by_index(self, i):
                return {"name": mod._default, "index": i}

            def get_loopback_device_info_generator(self):
                yield from mod._loop

            def open(self, **kw):
                PyAudio.opened.append(kw)
                return FakeStream(kw["stream_callback"])

            def terminate(self):
                mod.terminated += 1

        self.PyAudio = PyAudio
