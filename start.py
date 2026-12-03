#!/usr/bin/env python3
"""
MeetMind startup helper — starts both the Python sidecar and Node backend.
Run from the project root: python start.py
"""
import subprocess
import sys
import os
import time
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))

def wait_for_port(url: str, label: str, timeout=20):
    print(f"  Waiting for {label} ({url}) …", end="", flush=True)
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            urllib.request.urlopen(url, timeout=1)
            print(" ✓", flush=True)
            return True
        except Exception:
            time.sleep(0.5)
            print(".", end="", flush=True)
    print(" TIMEOUT", flush=True)
    return False

print("── MeetMind Startup ─────────────────────────────────────────────")
print(f"Project root: {ROOT}")

# Start sidecar
sidecar_proc = subprocess.Popen(
    [sys.executable, os.path.join(ROOT, "server", "sidecar.py")],
    cwd=ROOT,
)
print(f"[sidecar] started (PID {sidecar_proc.pid})")

# Start Node server
node_proc = subprocess.Popen(
    ["npx", "tsx", os.path.join(ROOT, "server", "src", "index.ts")],
    cwd=ROOT,
    shell=True,
)
print(f"[server]  started (PID {node_proc.pid})")

sidecar_ok = wait_for_port("http://127.0.0.1:8788/health", "sidecar")
node_ok    = wait_for_port("http://127.0.0.1:8787/api/health", "Node server")

if sidecar_ok and node_ok:
    print("\n✅ Both services are up!")
    print("   Sidecar: http://127.0.0.1:8788")
    print("   Node:    http://127.0.0.1:8787")
else:
    print("\n⚠ One or more services failed to start. Check output above.")

print("\nPress Ctrl+C to stop both services.\n")
try:
    sidecar_proc.wait()
except KeyboardInterrupt:
    print("\nStopping …")
    sidecar_proc.terminate()
    node_proc.terminate()
