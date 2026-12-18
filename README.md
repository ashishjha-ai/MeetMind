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

MeetMind is a Manifest V3 Chrome extension — a floating frosted-glass panel over your meeting (side panel as fallback) — supported by a local Node.js API and a Python sidecar. Everything runs on your own computer. It is designed to help users capture meeting information and work with it using AI.

### Features

- **Audio capture:** Capture audio from the active browser tab, Windows computer audio (WASAPI loopback), or a microphone when explicitly selected.
- **Speech transcription:** Convert captured audio into text using Faster-Whisper.
- **On-screen text extraction:** Use OCR to extract text from supported page/video content and selected screen regions through Tesseract.
- **AI assistant:** Ask questions about a transcript, extracted text, or the current page.
- **Meeting outputs:** Generate summaries, action items, notes, video notes, and learning materials such as flashcards and quizzes.
- **Translation:** Pick a language in the translation bar above the transcript; new segments then translate automatically (Auto). Hindi comes back in Devanagari script (हिन्दी); Hinglish is the separate Roman-script mode. Translated text stays separate from the original transcript.
- **Task board:** Review and manage action items before saving them to the local browser profile. Tick tasks done, copy the list in one click.
- **Meeting history:** Give a meeting a title and save it on this computer; reopen or delete past meetings any time. Stopping a recording auto-saves it.
- **Ask past meetings (RAG):** In Ask AI, switch to **All past meetings** and ask things like "Pichli meeting me budget kitna decide hua tha?" MeetMind searches every saved meeting on your computer (BM25 keyword ranking — English, Hinglish and Hindi/Devanagari all work, no extra downloads), sends only the matching lines to the AI, and answers with citations: meeting title, date, timestamp and the exact quoted line. Click a citation to open that meeting at that line. If the answer is not in your saved meetings, it says so instead of guessing.
- **Bookmarks:** Press ⭐ Mark (or Alt+B) during a meeting, or star any transcript line; jump back to that moment in one click.
- **Transcript search:** Find any word in the original or translated text, with highlights and next/previous jump.
- **One-click report:** Export the whole meeting — summary, bookmarks, action items, transcript — as Markdown, or as a print-ready page for PDF.
- **Auto-summary:** Optional toggle: when recording stops, the summary writes itself.
- **Follow-up email:** AI drafts a ready-to-send email with decisions and action items (never invents owners or deadlines).
- **Keyboard shortcuts:** Alt+R start/stop · Alt+B bookmark · Alt+F search · Alt+H history.
- **AI provider options:** Use NVIDIA NIM with your own API key or optionally use a local Ollama model.

> Feature availability depends on the operating system, browser permissions, installed OCR/audio dependencies, and the selected AI provider. Windows WASAPI computer-audio capture is Windows-specific.

## Architecture

```mermaid
flowchart TD
    A[Chrome / Brave] --> B[MeetMind floating glass overlay\nReact + TypeScript, side panel fallback]
    B -->|Local API: 127.0.0.1:8787| C[Node.js API\nAI provider + request validation]
    C -->|Audio / OCR tasks: 127.0.0.1:8788| D[Python Sidecar\nFaster-Whisper + Tesseract]
    C --> E[NVIDIA NIM\nBring your own API key]
    C -. optional .-> F[Ollama\nLocal model]
    B --> G[Chrome Storage\nLocal settings and tasks]
```

The default local setup runs both backend services on loopback addresses on your own computer. The Node API listens on `127.0.0.1:8787`; the Python sidecar listens on `127.0.0.1:8788`.

## How MeetMind works (the simple version)

Think of MeetMind as three small programs on your own computer that talk to each other:

```text
  You press Start in the floating glass panel (extension, React)
        |
        |  1. Extension captures tab / computer / mic audio in small chunks
        v
  Node server (127.0.0.1:8787)  ---- 2. sends audio ---->  Python sidecar (127.0.0.1:8788)
        |                                                        Faster-Whisper turns
        |                                                        speech into text, Tesseract
        |  3. text comes back with timestamps                    reads screen text (OCR)
        v
  Panel shows the live transcript. Summary / tasks / translation / Ask AI
  go through the Node server to Ollama (local) or NVIDIA (your own key).
  Meetings, tasks and settings are saved in the browser on this computer only.
```

Why three parts? Chrome extensions cannot run Python or heavy AI models, so the
extension only captures and displays. The Node server is the safe middle layer: it
checks every request, keeps API keys off web pages, and talks to the AI provider.
The Python sidecar does the heavy local work (speech-to-text and OCR).

### Folder guide

| Folder | What lives there |
|---|---|
| `src/sidepanel/` | The glass UI: main panel (`App.tsx`) and components (Chat, Tools, History, Settings, GlassSelect) |
| `src/overlay/` | Injects the floating frosted panel over the page (drag, resize, minimize) |
| `src/services/` | Small, single-job helpers: recording, AI calls, translation, storage, tasks, meetings (history/bookmarks/export), rag (past-meeting search + citations) |
| `server/src/` | Node API: request checks, AI providers (Ollama/NVIDIA), prompts |
| `server/*.py` | Python sidecar: Faster-Whisper transcription, Tesseract OCR, Windows computer-audio |
| `tests/` + `server/tests/` | Automated tests for the UI, services, server and sidecar |
| `start.py` | One command that starts both backend services |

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
6. Open a meeting or media tab and click the MeetMind toolbar icon. A floating glass panel opens **on top of the page** (blurred, translucent) instead of taking a side strip of the screen:
   - Drag its top bar to move it anywhere.
   - Drag the bottom-right corner to resize it (double-click the top bar for wide/normal).
   - Press **–** to minimize it to a small MeetMind pill; click the pill (or the toolbar icon) to bring it back.
   - Press **⧉** to use the classic side panel instead. On pages where Chrome blocks overlays (for example `chrome://` pages), the side panel opens automatically.
7. Grant the browser permissions requested for the capture mode you choose. Recording only starts when you press **Start recording**.

After rebuilding the extension, return to the extensions page and click the **Reload** icon on the MeetMind card.

## Running tests

With Node dependencies installed:

```powershell
npm test
```

(`npm test` builds the extension first, because some tests check the built `dist/` output.)

With the Python virtual environment activated:

```powershell
npm run test:py
```

The Python suite may require the project dependencies installed from `server/requirements.txt`. Hardware-dependent capture behaviour should also be checked on the actual target computer and browser.

## Project structure

```text
MeetMind/
├── docs/
│   └── ARCHITECTURE.md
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
├── website/                 # Landing page + downloadable extension (host this folder anywhere static)
├── START-MEETMIND.bat       # Windows one-click backend starter (double-click)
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

Real NVIDIA account access, live browser capture, Tesseract OCR, and Windows WASAPI behaviour should be verified on the target computer. Speaker diarization, subtitle overlay, and dubbing are not implemented. Meetings and tasks are stored in the local browser profile.

## Website

The landing page is in [`website/`](website/). Open `website/index.html` in a browser, or host the whole `website/` folder on any free static host (GitHub Pages, Netlify, Vercel). The Download button serves the real extension from `website/downloads/meetmind-extension-v0.7.0.zip`.

## Version history

This repository is prepared as version `0.7.0`; `package.json`, `package-lock.json`, and `public/manifest.json` declare the same version.

Recent versions, each with its headline change:

- **v0.5.2 — bug fixes from real testing.** Fixed the transcription crash (`metadata_errors`, caused by PyAV 19 breaking faster-whisper — `av` is now pinned below 19), tab audio going silent while recording (the audio output now starts inside the Start click, so you keep hearing the meeting), the plain white native dropdowns (replaced everywhere by MeetMind's own frosted-glass menus), and Hindi translation coming out as Roman Hinglish (Hindi mode now retries until the output is Devanagari, and warns instead of showing the wrong script).
- **v0.6.0 — meeting history and reports.** Meeting title and session history (save, reopen, delete; auto-save on stop), bookmarks (⭐ Mark button, Alt+B, star any line), transcript search with highlights, Markdown and print-ready HTML report export, auto-summary toggle, follow-up email draft, keyboard shortcuts, and the rebuilt frosted-glass website in `website/` with the extension and backend downloads attached, plus `START-MEETMIND.bat`, a one-click Windows backend starter.
- **v0.7.0 — ask your past meetings (current).** Ask AI gained an **All past meetings** mode: ask across every saved meeting in English, Hinglish or Hindi (for example, "Pichli meeting me budget kitna decide hua tha?") and get an answer with citation cards — meeting title, date, timestamp and the exact line — that open the saved meeting at that line when clicked. Search runs locally on your computer (BM25 keyword ranking with a Hindi/Hinglish bridge dictionary); only the lines matching your question are sent to the AI. If the answer is not in your saved meetings, MeetMind says so instead of guessing.

## Roadmap — one new feature per version, up to v11

Every version below adds one headline feature. Anything marked **Planned** is not built yet; this list is the direction, not a promise of dates.

| Version | Headline feature | Status |
| --- | --- | --- |
| v0.7.0 | Ask past meetings — question answering over saved meeting history, with citations | Done (current) |
| v0.8.0 | Live captions overlay — film-style subtitles over the call, with Hindi captions for English speech | Planned |
| v0.9.0 | AI copilot — live suggestions during the meeting (missed questions, unclear decisions, follow-ups) | Planned |
| v1.0.0 | Cloud version — zero-setup hosted backend and AI, so downloading the extension is enough | Planned |
| v2.0.0 | Speaker diarization — who said what, with named speakers in the transcript | Planned |
| v3.0.0 | Multi-meeting analytics — talk ratio, recurring topics and decision trends across meetings | Planned |
| v4.0.0 | Calendar integration — upcoming meetings detected, notes ready before the call starts | Planned |
| v5.0.0 | Team workspace — shared meetings, shared action items, comments for a whole team | Planned |
| v6.0.0 | Mobile companion app — record in-person meetings on the phone, synced with the panel | Planned |
| v7.0.0 | Voice commands — "MeetMind, bookmark this" without touching the keyboard | Planned |
| v8.0.0 | Integrations — send summaries and tasks to Slack, Notion and Google Docs in one click | Planned |
| v9.0.0 | Custom AI models — bring your own key or model for transcription and summaries | Planned |
| v10.0.0 | Enterprise security — SSO, audit logs and admin controls for companies | Planned |
| v11.0.0 | AI meeting agent — MeetMind attends a meeting on its own and reports back with summary, decisions and action items | Planned |

## License

No open-source license has been specified in this repository yet. Until a license is added, the source remains subject to the default copyright rules; do not assume it is available for unrestricted reuse or redistribution.
