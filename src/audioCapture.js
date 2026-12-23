/**
 * Real-time Dual Audio Capture (System Audio Loopback + Microphone)
 * Supports:
 *  1. Deepgram Nova-2 WebSocket streaming (< 250ms latency) when Deepgram key is set
 *  2. Groq Whisper-large-v3-turbo VAD chunking when Groq key is set
 *  3. Browser Web Speech API (SpeechRecognition) zero-config fallback
 */

export class AudioCaptureManager {
  constructor({ onTranscript, onStatus, onError, onStop }) {
    this.onTranscript = onTranscript;
    this.onStatus = onStatus;
    this.onError = onError;
    this.onStop = onStop;
    this.stream = null;
    this.recognition = null;
    this.mediaRecorder = null;
    this.ws = null;
    this.active = false;
    this.chunkInterval = null;
  }

  async start({ mode = 'mic', ws, deepgramKey, groqKey, hasServerDeepgram = false, hasServerGroq = false }) {
    this.stop();
    this.active = true;
    this.ws = ws;

    // Mode 1: Deepgram Streaming over WebSocket (fastest, works with System Audio + Mic!)
    if ((deepgramKey || hasServerDeepgram) && ws && ws.readyState === WebSocket.OPEN) {
      try {
        const stream = await this._getAudioStream(mode);
        this.stream = stream;
        ws.send(JSON.stringify({ type: 'stt_start', deepgramKey }));

        this.mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
        this.mediaRecorder.ondataavailable = async (e) => {
          if (!this.active || e.data.size === 0) return;
          if (ws.readyState === WebSocket.OPEN) {
            const buf = await e.data.arrayBuffer();
            ws.send(buf);
          }
        };
        this.mediaRecorder.start(200); // 200ms audio frames for < 300ms STT
        this.onStatus('Deepgram Streaming (200ms frames)');
        return true;
      } catch (err) {
        this.onError(`Audio capture error: ${err.message}`);
      }
    }

    // Mode 2: Groq Whisper-large-v3-turbo with 2.5s VAD chunks (works with System Audio!)
    if ((groqKey || hasServerGroq) && mode !== 'speech_api') {
      try {
        const stream = await this._getAudioStream(mode);
        this.stream = stream;
        this._startGroqChunkLoop(stream, groqKey);
        this.onStatus('Groq Whisper Turbo');
        return true;
      } catch (err) {
        this.onError(`System/Mic audio error: ${err.message}`);
      }
    }

    // Mode 3: Zero-config Web Speech API (Mic - works in Chrome/Edge, blocked in Electron without Google key)
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      this.onError('Web Speech API unavailable. Add a Deepgram or Groq API key in Models & Keys.');
      this.active = false;
      this.onStop?.();
      return false;
    }

    const rec = new SpeechRec();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';

    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const text = res[0].transcript;
        if (res.isFinal) {
          this.onTranscript({ text: text.trim(), isFinal: true, sttMs: 120 });
        } else {
          interim += text;
        }
      }
      if (interim.trim()) {
        this.onTranscript({ text: interim.trim(), isFinal: false, sttMs: 80 });
      }
    };

    rec.onerror = (e) => {
      if (e.error === 'network' || e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.active = false;
        this.onStop?.();
        this.onStatus('Idle');
        if (e.error === 'network') {
          this.onError(
            'SpeechRecognition: network — Electron does not include Chrome\'s Google Speech API key. Add a Groq API key (Whisper Turbo) or Deepgram key in "Models & Keys", or open http://localhost:5173 in Chrome/Edge.'
          );
        } else {
          this.onError(`SpeechRecognition: ${e.error}`);
        }
        return;
      }
      if (e.error !== 'no-speech' && e.error !== 'aborted') {
        this.onError(`SpeechRecognition: ${e.error}`);
      }
    };

    rec.onend = () => {
      if (this.active) {
        try { rec.start(); } catch {}
      }
    };

    rec.start();
    this.recognition = rec;
    this.onStatus('Live Mic (Web Speech)');
    return true;
  }

  async _getAudioStream(mode) {
    if (mode === 'system' || mode === 'both') {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true
      });
      // Drop video track immediately; we only need system audio loopback
      displayStream.getVideoTracks().forEach((t) => t.stop());
      const audioTracks = displayStream.getAudioTracks();
      if (!audioTracks.length) {
        throw new Error('No system audio track captured. Ensure "Share system audio" is enabled.');
      }

      if (mode === 'both') {
        const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const ctx = new AudioContext();
        const dest = ctx.createMediaStreamDestination();
        ctx.createMediaStreamSource(new MediaStream(audioTracks)).connect(dest);
        ctx.createMediaStreamSource(micStream).connect(dest);
        return dest.stream;
      }
      return new MediaStream(audioTracks);
    }

    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  }

  _startGroqChunkLoop(stream, groqKey) {
    // Real-time RMS Voice Activity Detection (VAD) for sub-second end-of-speech flush
    const audioCtx = new AudioContext();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    this._vadCtx = audioCtx;

    const data = new Uint8Array(analyser.frequencyBinCount);
    let recorder = null;
    let chunks = [];
    let speaking = false;
    let speechStart = 0;
    let lastVoiceAt = 0;

    const flushSegment = () => {
      if (recorder && recorder.state === 'recording') {
        recorder.stop();
      }
      speaking = false;
    };

    const startSegment = () => {
      chunks = [];
      recorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        if (!this.active || !chunks.length) return;
        const blob = new Blob(chunks, { type: 'audio/webm' });
        if (blob.size < 1400) return;
        const reader = new FileReader();
        reader.onloadend = async () => {
          const base64 = String(reader.result).split(',')[1];
          try {
            const r = await fetch('/api/transcribe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ audioBase64: base64, groqKey })
            });
            const resData = await r.json();
            if (resData.text && resData.text.trim()) {
              this.onTranscript({ text: resData.text.trim(), isFinal: true, sttMs: resData.sttMs || 220 });
            }
          } catch {}
        };
        reader.readAsDataURL(blob);
      };
      recorder.start();
    };

    this.chunkInterval = setInterval(() => {
      if (!this.active) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      const now = performance.now();

      if (rms > 0.018) {
        if (!speaking) {
          speaking = true;
          speechStart = now;
          startSegment();
        }
        lastVoiceAt = now;
      } else if (speaking) {
        // Flush immediately after 350ms silence, or max 1500ms utterance
        if (now - lastVoiceAt > 350 || now - speechStart > 1500) {
          flushSegment();
        }
      }
    }, 60);
  }

  stop() {
    this.active = false;
    if (this.chunkInterval) {
      clearInterval(this.chunkInterval);
      this.chunkInterval = null;
    }
    if (this._vadCtx) {
      try { this._vadCtx.close(); } catch {}
      this._vadCtx = null;
    }
    if (this.recognition) {
      try { this.recognition.stop(); } catch {}
      this.recognition = null;
    }
    if (this.mediaRecorder) {
      try { this.mediaRecorder.stop(); } catch {}
      this.mediaRecorder = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'stt_stop' }));
    }
    this.onStatus('Idle');
  }
}
