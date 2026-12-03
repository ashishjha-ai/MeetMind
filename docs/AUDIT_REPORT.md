# MeetMind — Audit & Repair Report

Source analysed: `meetmind-source-fixed_1.zip` (identical to the earlier upload apart from `package-lock.json`). Old `.bak` files, `_backups/` and the stale `dist` were not used; source files were treated as authoritative.

## Feature audit
| # | Feature | Files / endpoint | Implementation found | Failure / cause | Repair | Test |
|---|---|---|---|---|---|---|
| 1 | Ask AI button + chat | `App.tsx` footer button, `Chat.tsx`, `POST /api/chat` | Button toggles `chat`; Chat mounted only when open | Click logic was correct in source. Chat was **unmounted on close** (history lost, no exit animation). Server was Ollama-only; errors for 401/429 never produced by Ollama path | Chat always mounted, `open` class drives enter/exit; history kept; provider abstraction; error trailer for mid-stream failures | `chat-ui.test.tsx`, `server-ai.test.ts` |
| 2 | Animations | `styles.css` | Glow/dots/rise keyframes exist and are imported by `main.tsx` | **Most likely cause (not reproduced in real Chrome here):** `@media (prefers-reduced-motion:reduce){*,*::before{animation:none!important;transition:none!important}}`. If Windows has *Show animations* turned off, Chrome reports reduce and **every** animation is killed, so the installed extension looks static while the code is fine | Reduced-motion rule narrowed (glow/dots become static, panels still fade); default users unaffected; no duplicate keyframes | CSS assertions in `chat-ui.test.tsx` |
| 3 | Tab / system / mic recording, OCR | `recording.ts`, `tabtext.ts`, sidecar | Working, tested, explicit source with no fallback | Not changed. Needs physical device / Chrome prompt to verify live | Left as is. Added `scripting` permission only for *Ask This Page* | existing 64 tests |
| 4 | Translation | `ai.ts translateText`, `/api/translate`, `App.runTranslate` | Whole transcript (with `[mm:ss]` prefixes) sent as **one** request, 60 s timeout, 500 KB body, result appended as one fake "segment" | No chunking, no truncation detection, no per-segment result, IDs/timestamps lost, weak small model; provider errors flattened | Ordered batches (≤12 segs/3000 chars), tagged `<s id>` protocol, missing/truncated detection → split & retry, partial failure + Retry failed, cancel, progress, stored separately from the transcript, source/target pickers, Original/Both/Translated view | `translate.test.ts`, `prompts.test.ts`, `server-ai.test.ts` |
| 5 | Provider layer | `server/src/index.ts` | Ollama URL hard-coded in each route | Not extensible | `server/src/providers/{types,errors,sse,nvidia,ollama,index}.ts` | `providers.test.ts` |
| 6 | Backend safety | `index.ts` | `Access-Control-Allow-Origin: *`; invalid JSON → 500 | Any web page could call the local server | Origin + Host allow-list (extension only, blocks DNS rebinding), 127.0.0.1 bind, invalid JSON → 400 (found by new tests) | `server-ai.test.ts`, `security.test.ts` |
| 7 | AI tools | new | — | — | Summary, Action items (confirm/edit before save), Task board, Learn, Video notes, OCR explain, Ask This Page / Transcript | `settings-tools-ui.test.tsx`, `prompts.test.ts` |

## NVIDIA facts used
Official NIM docs show OpenAI-compatible `POST /v1/chat/completions` (with `stream`), and `GET /v1/models`. The hosted base `https://integrate.api.nvidia.com/v1` with `Authorization: Bearer nvapi-…` and the example model `meta/llama-3.1-8b-instruct` come from NVIDIA API Catalog material and third-party docs that quote it; **model availability per account is checked at runtime** (Test connection calls `/models` then a 1-token chat). CORS for browsers was not found in the docs, so calls go through the local server.

## Known limitations
- Live NVIDIA test **not run** (no key). Live Chrome test, real audio capture, Tesseract and WASAPI **not run** in this environment.
- Speaker diarization is not implemented; no speaker names are ever invented.
- Subtitle overlay and dubbing are **not** implemented. Video-caption detection is not implemented; video translation uses the existing transcription + segment translation.
- Task board uses status dropdowns (no drag-and-drop). Tasks live in `chrome.storage.local` only.
- Small models can produce poor structured output; the server rejects unusable JSON instead of showing guesses.
