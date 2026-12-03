<div align="center">
  <img src="public/meetmind-logo.png" alt="MeetMind logo" width="112" />
  <h1>MeetMind</h1>
  <p><strong>Your AI-powered meeting companion.</strong></p>
  <p>Capture meeting audio, transcribe conversations, extract on-screen text, and turn discussions into useful notes and learning materials.</p>
  <p>
    <img alt="Chrome Extension" src="https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white" />
    <img alt="React" src="https://img.shields.io/badge/UI-React%20%2B%20TypeScript-3178C6?logo=typescript&logoColor=white" />
    <img alt="Python" src="https://img.shields.io/badge/Audio%20%26%20OCR-Python-3776AB?logo=python&logoColor=white" />
    <img alt="License not specified" src="https://img.shields.io/badge/License-Not%20specified-lightgrey" />
  </p>
</div>

---

## Overview

MeetMind is a Manifest V3 Chrome side-panel extension supported by a local Node.js API and a Python sidecar. It is designed to help users capture meeting information and work with it using AI.

### Features

- **Audio capture:** Capture audio from the active browser tab, Windows computer audio (WASAPI loopback), or a microphone when explicitly selected.
- **Speech transcription:** Convert captured audio into text using Faster-Whisper.
- **On-screen text extraction:** Use OCR to extract text from supported page/video content and selected screen regions through Tesseract.
- **AI assistant:** Ask questions about a transcript, extracted text, or the current page.
- **Meeting outputs:** Generate summaries, action items, notes, video notes, and learning materials such as flashcards and quizzes.
- **Translation:** Translate transcript segments while keeping translated text separate from the original transcript.
- **Task board:** Review and manage action items before saving them to the local browser profile.
- **AI provider options:** Use NVIDIA NIM with your own API key or optionally use a local Ollama model.

> Feature availability depends on the operating system, browser permissions, installed OCR/audio dependencies, and the selected AI provider. Windows WASAPI computer-audio capture is Windows-specific.

## Architecture

```mermaid
flowchart TD
    A[Chrome / Chromium] --> B[MeetMind MV3 Side Panel\nReact + TypeScript]
    B -->|Local API: 127.0.0.1:8787| C[Node.js API\nAI provider + request validation]
    C -->|Audio / OCR tasks: 127.0.0.1:8788| D[Python Sidecar\nFaster-Whisper + Tesseract]
    C --> E[NVIDIA NIM\nBring your own API key]
    C -. optional .-> F[Ollama\nLocal model]
    B --> G[Chrome Storage\nLocal settings and tasks]
```

The default local setup runs both backend services on loopback addresses on your own computer. The Node API listens on `127.0.0.1:8787`; the Python sidecar listens on `127.0.0.1:8788`.

## Local installation

The instructions below are written for **Windows 10/11 and PowerShell**, which is the supported setup for Windows computer-audio capture. The extension can also be used in compatible Chromium browsers on other operating systems, but WASAPI loopback is Windows-only.

### 1. Install the prerequisites

Install these tools before setting up MeetMind:

| Tool | Required for | Download |
|---|---|---|
| Google Chrome or a compatible Chromium browser | Running the extension | [Google Chrome](https://www.google.com/chrome/) |
| Node.js 18 or later (20 LTS recommended) | Extension build and Node API | [Node.js](https://nodejs.org/en/download/) |
| Python 3.10 or later | Audio/OCR sidecar | [Python](https://www.python.org/downloads/) |
| Tesseract OCR | Text extraction (OCR feature) | [Windows installer and language data](https://github.com/UB-Mannheim/tesseract/wiki) |
| Ollama (optional) | Local AI provider instead of NVIDIA | [Ollama](https://ollama.com/download) |

During Python installation on Windows, enable **Add Python to PATH**. Tesseract is needed only for OCR; add its installation directory to `PATH`, or configure `TESSERACT_CMD` in `server/.env`.

### 2. Download the project

Clone the repository:

```powershell
git clone https://github.com/ashishjha-ai/MeetMind.git
cd MeetMind
```

Alternatively, on GitHub select **Code → Download ZIP**, extract the archive, and open the extracted `MeetMind` folder in PowerShell.

### 3. Install JavaScript dependencies

```powershell
npm install
```

### 4. Create a Python virtual environment

```powershell
py -3.10 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r server/requirements.txt
```

If PowerShell blocks virtual-environment activation, use Command Prompt and run:

```bat
.venv\Scripts\activate.bat
```

### 5. Configure the local server

Create your local environment file from the safe example:

```powershell
Copy-Item server\.env.example server\.env
```

The example uses Ollama as the default provider. You can keep that setting or change `AI_PROVIDER` to `nvidia`. Do not commit `server/.env` or put API keys in source files.

**Option A — Ollama (local model)**

1. Install and start Ollama from [ollama.com](https://ollama.com/download).
2. Download the default model used by the example configuration:

   ```powershell
   ollama pull qwen2.5:3b
   ```
3. Keep `AI_PROVIDER=ollama` in `server/.env`.

**Option B — NVIDIA NIM**

1. Create your own API key through the [NVIDIA API Catalog settings](https://build.nvidia.com/settings).
2. Keep the key private. Do **not** paste it into `.env`, README files, screenshots, or Git commits.
3. Start MeetMind, open its Settings panel, select **NVIDIA NIM**, enter your key, save it, and use **Test connection**.
4. Select a model available to your NVIDIA account in the extension settings.

NVIDIA API usage is governed by NVIDIA's account limits and terms. MeetMind does not include a shared API key.

### 6. Build the extension

```powershell
npm run build
```

This runs the TypeScript check and creates the unpacked extension in the `dist/` directory. Re-run the build after changing source files. The optional `npm run dev` command runs Vite in watch-build mode; it is not a browser-based web development server.

### 7. Start the local services

Keep the Python virtual environment activated, then run:

```powershell
python start.py
```

This starts the Python sidecar and Node.js API together. Leave this terminal open while using MeetMind. To stop both services, press **Ctrl+C**.

Health checks:

- Node API: <http://127.0.0.1:8787/api/health>
- Python sidecar: <http://127.0.0.1:8788/health>

### 8. Load MeetMind into Chrome

1. Open `chrome://extensions` in Chrome (or the equivalent extensions page in your Chromium browser).
2. Enable **Developer mode**.
3. Select **Load unpacked**.
4. Choose the project's `dist/` folder (not the repository root).
5. Pin MeetMind to the browser toolbar for convenient access.
6. Open a meeting or media tab, click the MeetMind toolbar icon, and grant the browser permissions requested for the capture mode you choose.

After rebuilding the extension, return to the extensions page and click the **Reload** icon on the MeetMind card.

## Running tests

With Node dependencies installed:

```powershell
npm test
```

With the Python virtual environment activated:

```powershell
npm run test:py
```

The Python suite may require the project dependencies installed from `server/requirements.txt`. Hardware-dependent capture behaviour should also be checked on the actual target computer and browser.

## Project structure

```text
MeetMind/
├── docs/
│   └── AUDIT_REPORT.md
├── public/
│   ├── icons/
│   ├── manifest.json
│   └── meetmind-logo.png
├── server/
│   ├── src/                 # Node API and AI providers
│   ├── tests/               # Python sidecar tests
│   ├── .env.example         # Safe configuration template
│   ├── loopback.py          # Windows system-audio capture
│   ├── requirements.txt
│   └── sidecar.py           # Python audio/OCR service
├── src/
│   ├── background/          # Extension service worker
│   ├── services/            # Audio, AI, OCR/page text, tasks, translation
│   ├── sidepanel/            # React UI and components
│   └── types/
├── tests/                   # TypeScript/React tests
├── website/                 # Project landing page and download bundles
├── start.py                 # Starts both local backend services
├── sidepanel.html
├── package.json
└── vite.config.ts
```

## Security and privacy notes

- The local API and sidecar bind to `127.0.0.1`; they are intended to run on the same computer as the extension.
- Your NVIDIA key is entered in the extension settings and stored in the browser's local extension storage. Treat it as a secret and use a revocable key. Anyone with access to your browser profile may be able to access locally stored data.
- Do not share `.env` files, API keys, meeting recordings, transcripts, or other private meeting content in public repositories or issue reports.
- AI requests sent to NVIDIA are processed by NVIDIA according to its service terms. With Ollama, inference can run locally, subject to the model and configuration you select.
- The project is a productivity aid. Review generated summaries and action items for accuracy before relying on them.

## Known limitations

The accompanying [audit report](docs/AUDIT_REPORT.md) records implementation observations and tests. Real NVIDIA account access, live browser capture, Tesseract OCR, and Windows WASAPI behaviour were not all verified in the audit environment. Speaker diarization, subtitle overlay, and dubbing are not implemented. Task data is stored in the local browser profile.

## Website

The static project website is in [`website/`](website/). Open `website/index.html` in a browser to preview it locally. Its download links use the bundled files in `website/downloads/`.

## Version note

This repository is prepared as version `0.4.0`; `package.json`, `package-lock.json`, and `public/manifest.json` declare the same version.

## License

No open-source license has been specified in this repository yet. Until a license is added, the source remains subject to the default copyright rules; do not assume it is available for unrestricted reuse or redistribution.
