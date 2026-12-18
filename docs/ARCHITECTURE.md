# MeetMind — System Architecture

MeetMind is composed of a browser extension and two local backend services.

```mermaid
flowchart TB
    subgraph Browser[Chrome / Chromium]
      UI[MeetMind floating glass overlay + side panel\nReact + TypeScript]
      Capture[Browser APIs\nTab capture, optional microphone, page text]
      Store[chrome.storage.local\nMeetings, tasks, settings]
      Capture --> UI
      UI <--> Store
    end

    subgraph Local[User's computer — loopback only]
      API[Node.js API\n127.0.0.1:8787]
      Sidecar[Python sidecar\n127.0.0.1:8788]
      API --> Sidecar
    end

    UI <-->|HTTP / streaming| API
    Sidecar --> STT[Faster-Whisper\nSpeech transcription]
    Sidecar --> OCR[Tesseract + Pillow\nOCR]
    API --> NVIDIA[NVIDIA NIM\nUser-provided key]
    API -. optional .-> Ollama[Ollama\nLocal inference]
```

## Main components

| Component | Responsibility |
|---|---|
| Floating overlay + side panel | Meeting controls, live transcript, bookmarks, search, history, AI chat, learning tools, translation, task review and report export. |
| Extension services | Browser tab capture, optional microphone capture, page-text access, settings and local persistence. |
| Node.js API | Validates extension requests, streams AI responses, routes requests to the selected provider, and proxies sidecar endpoints. |
| Python sidecar | Hosts audio transcription and OCR endpoints. |
| Faster-Whisper | Converts supported audio input into transcript text. |
| Tesseract | Extracts visible text from supported image/video frames and selected regions. |
| NVIDIA NIM / Ollama | Provides AI responses, summaries, translations and structured learning outputs. |

## Local ports

| Service | Address | Purpose |
|---|---|---|
| Node API | `127.0.0.1:8787` | Extension-facing API and AI provider integration. |
| Python sidecar | `127.0.0.1:8788` | Audio/OCR operations consumed by the Node API. |

By default, both backend services listen on loopback. A public/cloud deployment would require a separate security review, authentication, HTTPS, and deliberate changes to extension host permissions; it is not the default setup described in this repository.
