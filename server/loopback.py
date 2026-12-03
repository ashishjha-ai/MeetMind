"""
MeetMind — Computer / system-audio capture (Windows WASAPI loopback).

What it does
  Captures what the selected OUTPUT device (speakers/headphones) is playing, transcribes it in
  ~8 s chunks and buffers the text so the extension can poll it:

      WASAPI loopback -> mono 16 kHz float32 -> faster-whisper -> event buffer
                      -> GET /loopback/events (sidecar) -> GET /api/loopback/events (Node) -> side panel

What it never does
  * It never opens a microphone / input device. Only devices flagged `isLoopbackDevice` are used.
  * It never silently switches device. If the requested output device is missing, or the stream dies,
    the session ends with an error message that the UI shows.
  * It never hard-codes a device index; devices are discovered at every Start.

Real capture needs Windows + `pip install PyAudioWPatch` (a PortAudio fork with WASAPI loopback;
stock `sounddevice`/PortAudio cannot capture loopback). The capture logic is written against a small
backend interface so it can be unit-tested without audio hardware (see server/tests/test_loopback.py).
"""
from __future__ import annotations

import queue
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Callable, Optional

try:  # numpy is only needed once audio actually flows
    import numpy as np
except Exception:  # pragma: no cover
    np = None  # type: ignore

TARGET_RATE = 16000          # Whisper's native rate
CHUNK_SECONDS = 8            # same cadence as the browser recorders
SILENCE_RMS = 0.0005         # chunks quieter than this are not transcribed
MIN_CHUNK_SECONDS = 0.4      # shorter fragments are dropped
NO_SOUND_WARN_SECONDS = 60   # warn (not fail) if nothing was heard for this long
MAX_EVENTS = 500             # transcript events kept for polling
LOOPBACK_SUFFIX = " [Loopback]"


class LoopbackError(Exception):
    """Raised with a message that is safe to show to the user. `code` maps to an HTTP status."""

    def __init__(self, message: str, code: str = "other"):
        super().__init__(message)
        self.message = message
        self.code = code  # 'unsupported' | 'not-found' | 'open-failed' | 'other'


@dataclass
class OutputDevice:
    id: str            # stable id = output device name (never a numeric index)
    name: str
    is_default: bool
    index: int         # PortAudio index of the LOOPBACK endpoint (valid for this session only)
    rate: int
    channels: int

    def public(self) -> dict:
        return {"id": self.id, "name": self.name, "isDefault": self.is_default}


# ── Audio helpers (pure functions, unit-tested) ───────────────────────────────

def to_mono_float(pcm16: bytes, channels: int):
    """Interleaved int16 PCM -> mono float32 in [-1, 1]."""
    a = np.frombuffer(pcm16, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        usable = (len(a) // channels) * channels
        a = a[:usable].reshape(-1, channels).mean(axis=1)
    return a


def resample_to_16k(x, rate: int):
    """Mono float32 at `rate` Hz -> 16 kHz (block-average anti-alias, then linear interpolation)."""
    if rate == TARGET_RATE or len(x) == 0:
        return x.astype(np.float32, copy=False)
    if rate % TARGET_RATE == 0:
        k = rate // TARGET_RATE
        n = (len(x) // k) * k
        return x[:n].reshape(-1, k).mean(axis=1).astype(np.float32)
    ratio = rate / TARGET_RATE
    w = max(1, int(round(ratio)))
    if w > 1:
        x = np.convolve(x, np.ones(w, dtype=np.float32) / w, mode="same")
    n_out = int(len(x) / ratio)
    pos = np.arange(n_out) * ratio
    return np.interp(pos, np.arange(len(x)), x).astype(np.float32)


def rms(x) -> float:
    return float(np.sqrt(np.mean(np.square(x)))) if len(x) else 0.0


# ── Real backend: PyAudioWPatch (WASAPI loopback) ─────────────────────────────

class PyAudioWBackend:
    """Talks to PyAudioWPatch. `module` is injectable so the selection logic can be tested with a fake."""

    def __init__(self, module=None, platform: Optional[str] = None):
        self._module = module
        self._platform = platform or sys.platform
        self._pa = None

    # -- availability
    def _mod(self):
        if self._module is not None:
            return self._module
        if self._platform != "win32":
            raise LoopbackError(
                f"Computer-audio capture is implemented for Windows (WASAPI loopback) only; "
                f"this sidecar is running on '{self._platform}'. Use Browser Tab Audio instead.",
                "unsupported",
            )
        try:
            import pyaudiowpatch as m  # type: ignore
        except Exception as e:
            raise LoopbackError(
                f"PyAudioWPatch is not installed ({e}). Install it with:  pip install PyAudioWPatch",
                "unsupported",
            )
        self._module = m
        return m

    def check(self) -> None:
        self._mod()
        if np is None:
            raise LoopbackError("numpy is not installed. Install it with: pip install numpy", "unsupported")

    # -- session lifecycle (a fresh PyAudio() per session => fresh device list)
    def open_session(self) -> None:
        self.check()
        self.close_session()
        try:
            self._pa = self._mod().PyAudio()
        except Exception as e:
            raise LoopbackError(f"Could not initialise Windows audio (PortAudio): {e}", "other")

    def close_session(self) -> None:
        if self._pa is not None:
            try:
                self._pa.terminate()
            except Exception:
                pass
            self._pa = None

    def list_outputs(self) -> list[OutputDevice]:
        m, pa = self._mod(), self._pa
        if pa is None:
            raise LoopbackError("Audio session is not open.", "other")
        try:
            wasapi = pa.get_host_api_info_by_type(m.paWASAPI)
        except Exception:
            raise LoopbackError("Windows WASAPI audio is not available on this machine.", "unsupported")
        try:
            default_name = pa.get_device_info_by_index(wasapi["defaultOutputDevice"])["name"]
        except Exception:
            default_name = ""
        out: list[OutputDevice] = []
        for lb in pa.get_loopback_device_info_generator():
            raw = lb["name"]
            base = raw[: -len(LOOPBACK_SUFFIX)] if raw.endswith(LOOPBACK_SUFFIX) else raw
            is_default = bool(default_name) and (base == default_name or default_name in raw)
            out.append(OutputDevice(base, base, is_default, int(lb["index"]),
                                    int(lb["defaultSampleRate"]), int(lb["maxInputChannels"])))
        return out

    def open_stream(self, dev: OutputDevice, callback: Callable[[bytes], None]):
        m, pa = self._mod(), self._pa

        def _cb(in_data, frame_count, time_info, status):  # PortAudio callback thread
            try:
                callback(in_data)
            except Exception:
                pass
            return (None, m.paContinue)

        try:
            return pa.open(format=m.paInt16, channels=dev.channels, rate=dev.rate, input=True,
                           input_device_index=dev.index, frames_per_buffer=dev.rate // 10,
                           stream_callback=_cb)
        except Exception as e:
            raise LoopbackError(f"Could not open loopback capture on '{dev.name}': {e}", "open-failed")


# ── Capture session ───────────────────────────────────────────────────────────

class LoopbackCapture:
    """
    One capture session at a time.

    backend       – object with open_session/close_session/list_outputs/open_stream/check
    transcribe_fn – (float32 mono 16 kHz ndarray, language|None) -> (text, detected_language)
    """

    def __init__(self, backend, transcribe_fn: Callable, chunk_seconds: float = CHUNK_SECONDS,
                 clock: Callable[[], float] = time.monotonic):
        self.backend = backend
        self.transcribe_fn = transcribe_fn
        self.chunk_seconds = chunk_seconds
        self.clock = clock
        self._lock = threading.RLock()
        self._reset()

    def _reset(self):
        self._session = ""
        self._recording = False
        self._paused = False
        self._device: Optional[OutputDevice] = None
        self._devices: list[OutputDevice] = []
        self._language: Optional[str] = None
        self._error: Optional[str] = None
        self._warning: Optional[str] = None
        self._stt_error: Optional[str] = None
        self._events: list[dict] = []
        self._seq = 0
        self._level = 0.0
        self._frames: list = []
        self._stream = None
        self._stop_evt = threading.Event()
        self._jobs: "queue.Queue" = queue.Queue()
        self._flusher: Optional[threading.Thread] = None
        self._transcriber: Optional[threading.Thread] = None
        self._active_ms = 0.0
        self._resumed_at = 0.0
        self._chunk_start_ms = 0.0
        self._last_audio_at = 0.0

    # -- public: status / devices ------------------------------------------------

    def status(self) -> dict:
        """Capabilities + devices. Safe to call any time; never raises."""
        with self._lock:
            base = {
                "recording": self._recording, "paused": self._paused,
                "device": self._device.name if self._device else "",
                "error": self._error, "warning": self._warning, "sttError": self._stt_error, "session": self._session,
            }
            if self._recording:  # don't re-open PortAudio while a stream is live
                devs = self._devices
                return {**base, "supported": True, "reason": None,
                        "devices": [d.public() for d in devs],
                        "defaultDevice": next((d.id for d in devs if d.is_default), "")}
        try:
            self.backend.open_session()
            try:
                devs = self.backend.list_outputs()
            finally:
                self.backend.close_session()
        except LoopbackError as e:
            return {**base, "supported": False, "reason": e.message, "devices": [], "defaultDevice": ""}
        except Exception as e:  # defensive: status must not crash the sidecar
            return {**base, "supported": False, "reason": f"Could not query audio devices: {e}", "devices": [], "defaultDevice": ""}
        reason = None if devs else "No audio output device was found. Enable speakers/headphones in Windows Sound settings."
        return {**base, "supported": bool(devs), "reason": reason, "devices": [d.public() for d in devs],
                "defaultDevice": next((d.id for d in devs if d.is_default), "")}

    # -- public: control ---------------------------------------------------------

    def start(self, device_id: Optional[str] = None, language: Optional[str] = None) -> dict:
        self.stop()  # a leftover session (e.g. panel reloaded) is ended, never silently reused
        with self._lock:
            self._reset()
            self.backend.open_session()
            try:
                devs = self.backend.list_outputs()
                if not devs:
                    raise LoopbackError(
                        "No audio output (loopback) device found. Enable speakers or headphones in Windows Sound settings.",
                        "not-found")
                if device_id:
                    dev = next((d for d in devs if d.id == device_id), None)
                    if dev is None:  # explicit choice is respected: no substitution
                        raise LoopbackError(
                            f"Output device '{device_id}' is not available. Available: "
                            f"{', '.join(d.name for d in devs)}. Choose one of these or use the default device.",
                            "not-found")
                else:
                    dev = next((d for d in devs if d.is_default), None)
                    if dev is None:
                        raise LoopbackError(
                            "Windows has no default output device. Pick a specific output device in the list.", "not-found")
                self._devices, self._device, self._language = devs, dev, language or None
                self._session = uuid.uuid4().hex[:12]
                self._recording = True
                self._active_ms = 0.0
                self._resumed_at = self._last_audio_at = self.clock()
                self._stream = self.backend.open_stream(dev, self._on_audio)
                if hasattr(self._stream, "start_stream"):
                    self._stream.start_stream()
            except Exception:
                self._recording = False
                self._close_stream()
                self.backend.close_session()
                raise
            self._flusher = threading.Thread(target=self._flush_loop, name="loopback-flush", daemon=True)
            self._transcriber = threading.Thread(target=self._transcribe_loop, name="loopback-stt", daemon=True)
            self._transcriber.start()
            self._flusher.start()
            return {"session": self._session, "device": dev.name}

    def pause(self) -> None:
        with self._lock:
            if self._recording and not self._paused:
                self.flush()  # keep what was already heard; nothing is captured while paused
                self._active_ms += (self.clock() - self._resumed_at) * 1000
                self._paused = True

    def resume(self) -> None:
        with self._lock:
            if self._recording and self._paused:
                self._paused = False
                self._resumed_at = self._last_audio_at = self.clock()
                self._chunk_start_ms = self._active_ms

    def stop(self, join_timeout: float = 30.0) -> None:
        """Ends capture, transcribes what is left, and waits (bounded) so the final text is pollable."""
        with self._lock:
            flusher, transcriber = self._flusher, self._transcriber
            self._stop_evt.set()
        for t in (flusher, transcriber):
            if t is not None and t is not threading.current_thread():
                t.join(join_timeout)

    # -- public: polling ---------------------------------------------------------

    def events_since(self, session: str, since: int) -> dict:
        with self._lock:
            evs = [e for e in self._events if e["seq"] > since] if session == self._session else []
            return {
                "session": self._session, "events": evs, "next": self._seq,
                "recording": self._recording, "paused": self._paused, "level": round(self._level, 3),
                "error": self._error, "warning": self._warning, "sttError": self._stt_error,
                "device": self._device.name if self._device else "",
            }

    # -- internals ---------------------------------------------------------------

    def _now_ms(self) -> float:
        with self._lock:
            return self._active_ms + ((self.clock() - self._resumed_at) * 1000 if not self._paused else 0.0)

    def _on_audio(self, pcm16: bytes) -> None:  # audio callback thread
        dev = self._device
        if dev is None or not pcm16:
            return
        x = to_mono_float(pcm16, dev.channels)
        with self._lock:
            if not self._recording or self._paused:
                return
            self._frames.append(x)
            self._level = min(1.0, rms(x) * 6)
            self._last_audio_at = self.clock()
            self._warning = None

    def flush(self) -> None:
        """Cut the audio collected so far into one transcription job (skips silence/too-short audio)."""
        with self._lock:
            frames, self._frames = self._frames, []
            start_ms = self._chunk_start_ms
            self._chunk_start_ms = self._now_ms()
            dev = self._device
        if not frames or dev is None:
            return
        audio = resample_to_16k(np.concatenate(frames), dev.rate)
        if len(audio) < MIN_CHUNK_SECONDS * TARGET_RATE or rms(audio) < SILENCE_RMS:
            return
        self._jobs.put((start_ms, audio))

    def _close_stream(self):
        s, self._stream = self._stream, None
        if s is not None:
            for fn in ("stop_stream", "close"):
                try:
                    getattr(s, fn)()
                except Exception:
                    pass

    def _flush_loop(self):
        last_cut = self.clock()
        try:
            while not self._stop_evt.wait(0.25):
                now = self.clock()
                s = self._stream
                if s is not None and hasattr(s, "is_active") and not s.is_active():
                    with self._lock:
                        self._error = (f"The audio output '{self._device.name if self._device else '?'}' stopped delivering audio "
                                       "(it was unplugged, disabled or changed). Press Start to capture again.")
                    break
                with self._lock:
                    quiet_for = now - self._last_audio_at
                    if (not self._paused and quiet_for > NO_SOUND_WARN_SECONDS and self._warning is None):
                        self._warning = (f"No sound heard from '{self._device.name}' for {NO_SOUND_WARN_SECONDS} s. "
                                         "If you switched Windows' output device, press Stop and Start to capture the new one.")
                if not self._paused and now - last_cut >= self.chunk_seconds:
                    last_cut = now
                    self.flush()
        finally:
            self._close_stream()
            try:
                self.flush()  # final partial chunk
            finally:
                self._jobs.put(None)  # tell the transcriber to finish
                self.backend.close_session()

    def _transcribe_loop(self):
        try:
            while True:
                job = self._jobs.get()
                if job is None:
                    break
                start_ms, audio = job
                try:
                    text, lang = self.transcribe_fn(audio, self._language)
                except Exception as e:
                    with self._lock:
                        self._stt_error = f"Transcription failed: {e}"  # visible in the UI, capture keeps running
                    continue
                text = (text or "").strip()
                with self._lock:
                    self._stt_error = None
                if text:
                    with self._lock:
                        self._seq += 1
                        self._events.append({"seq": self._seq, "startMs": int(start_ms), "text": text, "language": lang or ""})
                        self._events = self._events[-MAX_EVENTS:]
        finally:
            with self._lock:
                self._recording = False
                self._paused = False
