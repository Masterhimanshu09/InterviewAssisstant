import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { buildSystemPrompt, detectQuestionIntent, isSimilarQuestion, normalizeQuestionKey } from './promptEngine.js';
import { streamAnswer } from './providers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3001);
const app = express();

app.use(cors());
app.use(express.json({ limit: '15mb' }));

// Local SSE endpoint matching Vercel /api/ask
app.post('/api/ask', async (req, res) => {
  const { question, imageBase64 = null, config = {}, history = [] } = req.body || {};
  const cleanQ = (question || '').trim();
  if (!cleanQ && !imageBase64) {
    return res.status(400).json({ error: 'Missing question or imageBase64' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  const sendEvent = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    const systemPrompt = buildSystemPrompt(config);
    const stats = await streamAnswer({
      provider: config.provider || 'auto',
      model: config.model || '',
      apiKeys: config.apiKeys || {},
      systemPrompt,
      question: cleanQ,
      history,
      imageBase64,
      config,
      onToken: (delta, ttftMs) => sendEvent({ type: 'answer_token', delta, ttftMs })
    });
    sendEvent({ type: 'answer_done', provider: stats.provider, ttftMs: stats.ttftMs, totalMs: stats.totalMs });
  } catch (err) {
    sendEvent({ type: 'answer_error', error: err.message });
  } finally {
    res.end();
  }
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    providers: {
      groq: Boolean(process.env.GROQ_API_KEY),
      gemini: Boolean(process.env.GEMINI_API_KEY),
      openai: Boolean(process.env.OPENAI_API_KEY),
      deepgram: Boolean(process.env.DEEPGRAM_API_KEY)
    }
  });
});

// Fast Groq Whisper-large-v3-turbo endpoint for browsers/Electron without Deepgram
app.post('/api/transcribe', async (req, res) => {
  const { audioBase64, mimeType = 'audio/webm', groqKey } = req.body || {};
  const key = groqKey || process.env.GROQ_API_KEY;
  if (!key) {
    return res.status(400).json({ error: 'Missing Groq API key for Whisper transcription.' });
  }
  if (!audioBase64) {
    return res.status(400).json({ error: 'Missing audioBase64.' });
  }

  try {
    const startMs = performance.now();
    const buffer = Buffer.from(audioBase64, 'base64');
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType }), 'chunk.webm');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'json');
    form.append('temperature', '0');

    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form
    });
    const data = await r.json();
    const sttMs = Math.round(performance.now() - startMs);
    if (!r.ok) {
      return res.status(r.status).json({ error: data.error?.message || 'Transcription failed' });
    }
    res.json({ text: data.text || '', sttMs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  const session = {
    config: {
      role: 'Software Engineer',
      company: 'Tech Corp',
      mode: 'general',
      style: 'bullets',
      provider: 'auto',
      model: '',
      autoAnswer: true,
      resume: '',
      jobDescription: '',
      customInstructions: '',
      apiKeys: {}
    },
    systemPrompt: buildSystemPrompt({}),
    history: [],
    cache: new Map(),
    lastAnsweredKey: '',
    lastAnsweredText: '',
    interimTimer: null,
    activeRequestId: null,
    deepgramWs: null
  };

  const maybeAutoAnswer = (text, { isFinal, sttMs = 0 }) => {
    if (!session.config.autoAnswer || !text) return;
    if (isSimilarQuestion(text, session.lastAnsweredText)) return;

    const intent = detectQuestionIntent(text, { isInterim: !isFinal });
    if (!intent.isQuestion) return;

    if (isFinal) {
      if (session.interimTimer) {
        clearTimeout(session.interimTimer);
        session.interimTimer = null;
      }
      session.lastAnsweredText = text;
      session.lastAnsweredKey = normalizeQuestionKey(text);
      handleAsk({ question: text, sttMs });
      return;
    }

    // Speculative interim trigger: fire after 320ms stability when question intent is high
    if (intent.confidence >= 0.85) {
      if (session.interimTimer) clearTimeout(session.interimTimer);
      session.interimTimer = setTimeout(() => {
        if (isSimilarQuestion(text, session.lastAnsweredText)) return;
        session.lastAnsweredText = text;
        session.lastAnsweredKey = normalizeQuestionKey(text);
        handleAsk({ question: text, sttMs });
      }, 320);
    }
  };

  const send = (payload) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  async function handleAsk({ id, question, imageBase64 = null, sttMs = 0 }) {
    const cleanQ = (question || '').trim();
    if (!cleanQ && !imageBase64) return;

    const reqId = id || `ans_${Date.now()}`;
    session.activeRequestId = reqId;

    const cacheKey = !imageBase64 ? normalizeQuestionKey(cleanQ) : '';
    if (cacheKey && session.cache.has(cacheKey)) {
      const cached = session.cache.get(cacheKey);
      send({ type: 'answer_start', id: reqId, question: cleanQ, provider: 'cache', sttMs });
      send({ type: 'answer_token', id: reqId, delta: cached, ttftMs: 4 });
      send({ type: 'answer_done', id: reqId, provider: 'cache', ttftMs: 4, totalMs: 5, sttMs });
      return;
    }

    send({ type: 'answer_start', id: reqId, question: cleanQ || 'Screen Coding Problem', provider: session.config.provider, sttMs });

    let fullAnswer = '';
    try {
      const stats = await streamAnswer({
        provider: session.config.provider,
        model: session.config.model,
        apiKeys: session.config.apiKeys,
        systemPrompt: session.systemPrompt,
        question: cleanQ,
        history: session.history,
        imageBase64,
        config: session.config,
        onToken: (delta, ttftMs) => {
          if (session.activeRequestId !== reqId) return;
          fullAnswer += delta;
          send({ type: 'answer_token', id: reqId, delta, ttftMs });
        }
      });

      if (session.activeRequestId === reqId) {
        if (cacheKey && fullAnswer) {
          session.cache.set(cacheKey, fullAnswer);
        }
        if (cleanQ && fullAnswer) {
          session.history.push({ role: 'user', content: cleanQ });
          session.history.push({ role: 'assistant', content: fullAnswer });
          if (session.history.length > 10) session.history = session.history.slice(-10);
        }
        send({
          type: 'answer_done',
          id: reqId,
          provider: stats.provider,
          ttftMs: stats.ttftMs,
          totalMs: stats.totalMs,
          sttMs
        });
      }
    } catch (err) {
      send({ type: 'answer_error', id: reqId, error: err.message });
    }
  }

  function startDeepgram(deepgramKey) {
    const key = deepgramKey || process.env.DEEPGRAM_API_KEY;
    if (!key) {
      send({ type: 'stt_error', error: 'No Deepgram API key configured.' });
      return;
    }
    if (session.deepgramWs) {
      try { session.deepgramWs.close(); } catch {}
    }

    const dgUrl = 'wss://api.deepgram.com/v1/listen?model=nova-2&language=en&smart_format=true&interim_results=true&endpointing=220&vad_events=true';
    const dg = new WebSocket(dgUrl, {
      headers: { Authorization: `Token ${key}` }
    });

    dg.on('open', () => {
      send({ type: 'stt_ready', engine: 'deepgram-nova-2' });
    });

    dg.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        const alt = msg.channel?.alternatives?.[0];
        const transcript = alt?.transcript?.trim();
        if (!transcript) return;

        const isFinal = Boolean(msg.is_final || msg.speech_final);
        send({ type: 'transcript', text: transcript, isFinal, speaker: 'Interviewer' });
        maybeAutoAnswer(transcript, { isFinal, sttMs: 140 });
      } catch {}
    });

    dg.on('error', (e) => {
      send({ type: 'stt_error', error: e.message });
    });

    session.deepgramWs = dg;
  }

  ws.on('message', async (raw, isBinary) => {
    if (isBinary) {
      if (session.deepgramWs && session.deepgramWs.readyState === WebSocket.OPEN) {
        session.deepgramWs.send(raw);
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    switch (msg.type) {
      case 'configure': {
        session.config = { ...session.config, ...(msg.config || {}) };
        session.systemPrompt = buildSystemPrompt(session.config);
        session.cache.clear();
        send({ type: 'configured', ok: true });
        break;
      }
      case 'transcript': {
        const text = (msg.text || '').trim();
        const isFinal = Boolean(msg.isFinal);
        if (!text) break;
        maybeAutoAnswer(text, { isFinal, sttMs: msg.sttMs || 0 });
        break;
      }
      case 'ask': {
        await handleAsk({
          id: msg.id,
          question: msg.question,
          imageBase64: msg.imageBase64 || null,
          sttMs: msg.sttMs || 0
        });
        break;
      }
      case 'stt_start': {
        startDeepgram(msg.deepgramKey || session.config.apiKeys?.deepgram);
        break;
      }
      case 'stt_stop': {
        if (session.deepgramWs) {
          try { session.deepgramWs.close(); } catch {}
          session.deepgramWs = null;
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    if (session.deepgramWs) {
      try { session.deepgramWs.close(); } catch {}
    }
  });
});

// Serve built frontend in standalone Electron / production mode
const distDir = path.join(__dirname, '..', 'dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

export function startServer(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, () => {
      console.log(`[ParakeetClone Server] Running on http://localhost:${port} (WS: ws://localhost:${port}/ws)`);
      resolve(server);
    });
  });
}

// Auto-start when invoked directly (node server/index.js)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer(PORT);
}
