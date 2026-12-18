#!/usr/bin/env python3
"""
MeetMind startup helper — starts both the Python sidecar and the Node backend.
Run from the project root, with the virtual environment activated:

    python start.py

Press Ctrl+C to stop both services. If either service crashes, the other is
stopped too and the reason is printed, instead of leaving a half-working setup.
"""
import os
import re
import shutil
import socket
import signal
import subprocess
import sys
import time
import urllib.request

# Windows consoles often use a legacy code page; never crash on a symbol.
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = os.path.dirname(os.path.abspath(__file__))


def read_env_file() -> dict:
    """server/.env values (same file the Node server and sidecar read)."""
    values = {}
    path = os.path.join(ROOT, "server", ".env")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                m = re.match(r"^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$", line)
                if m:
                    values[m.group(1)] = m.group(2).strip("\"'")
    return values


ENV = read_env_file()
SIDECAR_PORT = os.environ.get("SIDECAR_PORT") or ENV.get("SIDECAR_PORT") or "8788"
NODE_PORT = os.environ.get("PORT") or ENV.get("PORT") or "8787"


def wait_for(url: str, label: str, proc: subprocess.Popen, timeout=25) -> bool:
    print(f"  Waiting for {label} ({url}) ...", end="", flush=True)
    t0 = time.time()
    while time.time() - t0 < timeout:
        if proc.poll() is not None:
            print(f" FAILED (process exited with code {proc.returncode}; see messages above)", flush=True)
            return False
        try:
            urllib.request.urlopen(url, timeout=1)
            if proc.poll() is not None:
                print(f" FAILED (process exited with code {proc.returncode}; an old copy may be holding the port)", flush=True)
                return False
            print(" OK", flush=True)
            return True
        except Exception:
            time.sleep(0.5)
            print(".", end="", flush=True)
    print(" TIMEOUT", flush=True)
    return False


def port_in_use(port: str) -> bool:
    with socket.socket() as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", int(port))) == 0


def stop(proc: subprocess.Popen, label: str) -> None:
    if proc.poll() is not None:
        return
    print(f"Stopping {label} ...", flush=True)
    # Kill the whole tree/group: npx/tsx spawn a child node process that would
    # otherwise survive and keep holding the port.
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                       capture_output=True)
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except Exception:
            proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()


def sidecar_python() -> str:
    """Prefer the project .venv python for the sidecar, even if start.py itself
    was launched with the system Python (packages live in the venv)."""
    cand = os.path.join(ROOT, ".venv", "Scripts", "python.exe") if sys.platform == "win32" \
        else os.path.join(ROOT, ".venv", "bin", "python")
    return cand if os.path.exists(cand) else sys.executable


def check_python_packages(py: str) -> bool:
    """Catch the PyAV 19 / faster-whisper clash BEFORE recording, with the fix.
    faster-whisper 1.2.1 passes metadata_errors= to av.open(); PyAV 19 removed
    it, so av>=19 makes every transcription fail with a TypeError."""
    code = ("import importlib.metadata as m;"
            "print(m.version('av'))")
    try:
        r = subprocess.run([py, "-c", code], capture_output=True, text=True, timeout=20)
        version = (r.stdout or "").strip()
        major = int(version.split(".")[0]) if version else 0
    except Exception:
        return True  # av missing entirely: sidecar reports that clearly itself
    if major >= 19:
        print(f"\nERROR: PyAV (av) {version} is too new for faster-whisper.")
        print("Transcription would fail on every recording. Fix it with this one command")
        print("(in the project folder, venv activated), then run python start.py again:\n")
        print("    pip install -r server/requirements.txt\n")
        return False
    return True


def main() -> int:
    print("-- MeetMind Startup ------------------------------------------------")
    print(f"Project root: {ROOT}")
    py = sidecar_python()
    print(f"Python: {py}" + ("" if py == sys.executable else "  (project .venv)"))
    if not check_python_packages(py):
        return 1

    tsx = os.path.join(ROOT, "node_modules", ".bin", "tsx.cmd" if sys.platform == "win32" else "tsx")
    if not os.path.exists(tsx):
        print("\nERROR: JavaScript dependencies are not installed (node_modules is missing).")
        print("Run this first, in the project folder:\n\n    npm install\n")
        return 1
    npx = shutil.which("npx")
    if not npx:
        print("\nERROR: Node.js was not found on PATH. Install Node.js 20 LTS from https://nodejs.org")
        print("then run: npm install")
        return 1

    for port, label in ((SIDECAR_PORT, "sidecar"), (NODE_PORT, "Node server")):
        if port_in_use(port):
            print(f"\nERROR: Port {port} ({label}) is already in use.")
            print("MeetMind is probably already running in another window. Use that window,")
            print("or close it first (Ctrl+C there), then run python start.py again.")
            return 1

    group = {} if sys.platform == "win32" else {"start_new_session": True}
    sidecar_proc = subprocess.Popen(
        [py, os.path.join(ROOT, "server", "sidecar.py")], cwd=ROOT, **group)
    print(f"[sidecar] started (PID {sidecar_proc.pid})")
    node_proc = subprocess.Popen(
        [npx, "tsx", os.path.join(ROOT, "server", "src", "index.ts")], cwd=ROOT, **group)
    print(f"[server]  started (PID {node_proc.pid})")

    sidecar_ok = wait_for(f"http://127.0.0.1:{SIDECAR_PORT}/health", "sidecar", sidecar_proc)
    node_ok = wait_for(f"http://127.0.0.1:{NODE_PORT}/api/health", "Node server", node_proc)

    if sidecar_ok and node_ok:
        print("\nBoth services are up!")
        print(f"   Sidecar: http://127.0.0.1:{SIDECAR_PORT}/health")
        print(f"   Node:    http://127.0.0.1:{NODE_PORT}/api/health")
        print("\nKeep this window open while using MeetMind. Press Ctrl+C to stop both services.\n")
    else:
        print("\nOne or more services failed to start. Common causes:")
        print("  - Port already in use: an old MeetMind window is still running. Close it and retry.")
        print("  - Python packages missing: activate the venv, then: pip install -r server/requirements.txt")
        print("  - npm packages missing: npm install")
        stop(sidecar_proc, "sidecar")
        stop(node_proc, "Node server")
        return 1

    # SIGTERM (task manager / service stop) should clean up like Ctrl+C.
    def _term(_sig, _frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, _term)
    try:
        while True:
            for proc, label in ((sidecar_proc, "sidecar"), (node_proc, "Node server")):
                code = proc.poll()
                if code is not None:
                    print(f"\nThe {label} stopped (exit code {code}). Stopping the other service too.")
                    stop(sidecar_proc, "sidecar")
                    stop(node_proc, "Node server")
                    return 1
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nStopping ...")
        stop(sidecar_proc, "sidecar")
        stop(node_proc, "Node server")
        print("Both services stopped.")
        return 0


if __name__ == "__main__":
    sys.exit(main())
