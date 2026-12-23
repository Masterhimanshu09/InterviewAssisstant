# ParakeetClone — Sub-2-Second AI Interview & Calls Assistant

A reverse-engineered, ultra-low-latency AI Interview & Calls Copilot inspired by ParakeetAI, engineered for **< 2 second end-to-end question detection & streaming answers**, **Vercel web deployment**, and a **standalone Windows `.exe`** with stealth screen-share protection.

## Key Features
- **Instant Question Detection & < 2s Answers**:
  - **RMS Voice Activity Detection (VAD)** (`src/audioCapture.js`) flushes audio after **350ms** of silence (instead of fixed 2.5s intervals).
  - **Speculative Interim Trigger** (`server/promptEngine.js` & `server/index.js`) detects questions on interim transcripts after **320ms** stability and deduplicates final transcripts with `isSimilarQuestion`.
  - **Ultra-Fast Streaming**: Uses `llama-3.1-8b-instant` on Groq (~100–200ms TTFT) or `gemini-2.5-flash` via WebSocket (`/ws`) locally or HTTP SSE (`/api/ask`) on Vercel.
- **Stealth Screen-Share Overlay (Windows `.exe`)**:
  - Uses `win.setContentProtection(true)` (`WDA_EXCLUDEFROMCAPTURE`) so the floating HUD is invisible to Zoom, Google Meet, Microsoft Teams, and OBS.
  - Self-contained: `electron/main.cjs` boots the embedded Express/WebSocket server automatically so the portable `.exe` runs with a single double-click.
  - Global hotkeys: `Ctrl+Shift+H` (hide/show), `Ctrl+Shift+S` (screenshot & solve coding problem), `Ctrl+Shift+A` (answer current transcript).

## Deploy to Vercel + Downloadable `.exe`
1. **Build the standalone Windows `.exe`**:
   ```powershell
   npm run build:exe
   ```
   This outputs `release/ParakeetClone-Portable.exe`.
2. **Serve the `.exe` from Vercel** (or host it on GitHub Releases and set `VITE_EXE_DOWNLOAD_URL` in Vercel):
   - Copy `release/ParakeetClone-Portable.exe` to `public/downloads/ParakeetClone-Portable.exe` (or upload to GitHub Releases and set `VITE_EXE_DOWNLOAD_URL`).
3. **Deploy to Vercel**:
   - Push to GitHub and import into Vercel, or run `npx vercel --prod`.
   - Set `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, and/or `DEEPGRAM_API_KEY` in Vercel Environment Variables.

## Local Development
```powershell
npm start     # Server + Vite UI + Electron stealth overlay
npm run dev   # Web-only mode at http://localhost:5173
npm test      # Run latency & question detection tests
```
