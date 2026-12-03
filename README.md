# MeetMind

**An AI-powered meeting assistant for Chrome.** MeetMind captures meeting audio, transcribes speech, extracts on-screen text with OCR, and turns conversations into summaries, action items, notes, translations, and learning materials.

<div align="center">
  <img src="public/meetmind-logo.png" alt="MeetMind logo" width="112" />
</div>

## Features

- Browser-tab audio capture, optional microphone capture, and Windows computer-audio capture (WASAPI loopback).
- Speech-to-text with Faster-Whisper.
- On-screen and selected-region text extraction with Tesseract OCR.
- AI chat grounded in transcript, OCR text, or the current page.
- Meeting summaries, action items, notes, video notes, flashcards, quizzes, and a task board.
- Segment-aware translation.
- NVIDIA NIM (bring your own API key) or optional local Ollama provider.

## Architecture

```mermaid
flowchart TD
  A[Chrome MV3 Side Panel\nReact + TypeScript] -->|127.0.0.1:8787| B[Node.js API]
  B -->|127.0.0.1:8788| C[Python Sidecar]
  C --> D[Faster-Whisper]
  C --> E[Tesseract OCR]
  B --> F[NVIDIA NIM]
  B -. optional .-> G[Ollama]
  A <--> H[chrome.storage.local]
```

## Local setup (Windows / PowerShell)

### 1. Install prerequisites

- [Google Chrome](https://www.google.com/chrome/) or a compatible Chromium browser.
- [Node.js 18+](https://nodejs.org/en/download/) (Node 20 LTS recommended).
- [Python 3.10+](https://www.python.org/downloads/).
- [Tesseract OCR](https://github.com/UB-Mannheim/tesseract/wiki) for OCR features.
- [Ollama](https://ollama.com/download) only when using the local Ollama provider.

Windows WASAPI computer-audio capture is Windows-specific. Tesseract is optional unless you need OCR.

### 2. Get the code and install dependencies

```powershell
git clone https://github.com/ashishjha-ai/MeetMind.git
cd MeetMind
npm install
py -3.10 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r server/requirements.txt
Copy-Item server\.env.example server\.env
```

If PowerShell blocks activation, use Command Prompt: `.venv\Scripts\activate.bat`.

### 3. Configure an AI provider

**Ollama (local):** Install Ollama, then run `ollama pull qwen2.5:3b`. Keep `AI_PROVIDER=ollama` in `server/.env`.

**NVIDIA NIM:** Create your own key at [NVIDIA API Catalog](https://build.nvidia.com/settings). Start MeetMind, open the extension Settings, select NVIDIA NIM, enter your key, save it, and use **Test connection**. The key is entered in the extension settings; never commit API keys or the local `server/.env` file. NVIDIA usage is subject to your account limits and terms.

### 4. Build, start, and load the extension

```powershell
npm run build
python start.py
```

Leave the terminal running. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select this project's `dist/` folder. Pin MeetMind to the toolbar. After rebuilding, click **Reload** on the MeetMind extension card.

Local health checks:

- Node API: http://127.0.0.1:8787/api/health
- Python sidecar: http://127.0.0.1:8788/health

Press **Ctrl+C** in the terminal to stop the services.

### 5. Tests

```powershell
npm test
npm run test:py
```

Activate the Python virtual environment before running Python tests. Real audio capture, Windows WASAPI, and OCR should also be checked on the target computer.

## Project layout

- `src/` — React side panel, browser services, AI, recording, translation, and task modules.
- `server/src/` — Node API and NVIDIA/Ollama provider adapters.
- `server/sidecar.py`, `server/loopback.py` — Python OCR/audio sidecar and Windows loopback capture.
- `public/` — Chrome extension manifest and icons.
- `tests/`, `server/tests/` — TypeScript/React and Python tests.
- `docs/` — architecture and audit documentation.
- `website/` — static project website and its bundled downloads.

## Security and privacy

MeetMind's backend services bind to loopback addresses on the local machine. The NVIDIA key is stored in the browser's local extension storage; anyone with access to that browser profile may be able to access local data. Use a revocable key and keep it private. Do not share recordings, transcripts, `.env` files, or API keys in public repositories.

## Known limitations

See [the audit report](docs/AUDIT_REPORT.md). Live NVIDIA access, physical-device capture, Tesseract, and Windows WASAPI were not all verified in the audit environment. Speaker diarization, subtitle overlay, and dubbing are not implemented. Task data is stored locally in the browser profile.

## Version and license

The uploaded project is packaged as version `0.4.0`; `package.json`, `package-lock.json`, and `public/manifest.json` are aligned to that version in the supplied source bundle. No open-source license has been provided, so the repository should not be assumed to permit unrestricted reuse or redistribution.
