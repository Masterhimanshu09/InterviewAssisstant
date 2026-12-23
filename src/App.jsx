import React, { useEffect, useRef, useState } from 'react';
import {
  Mic, MicOff, Camera, Sparkles, Shield, ShieldOff,
  Settings, FileText, Radio, Send, Copy, Check, Trash2, Zap, X, Minus, Download
} from 'lucide-react';
import { AudioCaptureManager } from './audioCapture.js';

const DEFAULT_CONFIG = {
  role: 'Senior Software Engineer',
  company: 'Tech Corp',
  mode: 'general',
  style: 'bullets',
  provider: 'auto',
  model: '',
  autoAnswer: true,
  audioSource: 'mic',
  resume: '',
  jobDescription: '',
  customInstructions: '',
  apiKeys: {
    groq: '',
    gemini: '',
    openai: '',
    deepgram: ''
  }
};

function renderFormattedText(text) {
  if (!text) return null;
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('```')) {
      const code = part.replace(/^```\w*\n?/, '').replace(/```$/, '');
      return <pre key={idx} className="code-block"><code>{code}</code></pre>;
    }
    // Render bold **text** cleanly
    const segments = part.split(/(\*\*[^*]+\*\*)/g);
    return (
      <span key={idx}>
        {segments.map((seg, i) =>
          seg.startsWith('**') && seg.endsWith('**')
            ? <strong key={i} style={{ color: '#fff' }}>{seg.slice(2, -2)}</strong>
            : seg
        )}
      </span>
    );
  });
}

export default function App() {
  const [tab, setTab] = useState('call'); // 'call' | 'setup' | 'settings'
  const [config, setConfig] = useState(() => {
    try {
      const saved = localStorage.getItem('parakeet_clone_config');
      return saved ? { ...DEFAULT_CONFIG, ...JSON.parse(saved) } : DEFAULT_CONFIG;
    } catch {
      return DEFAULT_CONFIG;
    }
  });
  const [stealth, setStealth] = useState(true);
  const [opacity, setOpacity] = useState(0.95);
  const [listening, setListening] = useState(false);
  const [sttStatus, setSttStatus] = useState('Idle');
  const [wsConnected, setWsConnected] = useState(false);
  const [transcriptHistory, setTranscriptHistory] = useState([]);
  const [interimText, setInterimText] = useState('');
  const [manualInput, setManualInput] = useState('');
  const [answers, setAnswers] = useState([]);
  const [copiedId, setCopiedId] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [serverProviders, setServerProviders] = useState({ groq: false, deepgram: false });

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((d) => { if (d?.providers) setServerProviders(d.providers); })
      .catch(() => {});
  }, []);

  const wsRef = useRef(null);
  const audioRef = useRef(null);
  const configRef = useRef(config);
  const lastClientAskedRef = useRef('');
  const clientInterimTimerRef = useRef(null);
  const isElectron = Boolean(window.electronAPI?.isElectron);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  // Persist config & sync with backend
  useEffect(() => {
    try {
      localStorage.setItem('parakeet_clone_config', JSON.stringify(config));
    } catch {}
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'configure', config }));
    }
  }, [config]);

  // Connect WebSocket
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setWsConnected(true);
      ws.send(JSON.stringify({ type: 'configure', config }));
    };

    ws.onclose = () => setWsConnected(false);

    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      if (msg.type === 'transcript') {
        if (msg.isFinal) {
          setInterimText('');
          setTranscriptHistory((prev) => [...prev.slice(-14), msg.text]);
        } else {
          setInterimText(msg.text);
        }
      } else if (msg.type === 'answer_start') {
        setAnswers((prev) => [{
          id: msg.id,
          question: msg.question,
          content: '',
          provider: msg.provider,
          ttftMs: null,
          totalMs: null,
          sttMs: msg.sttMs || 0,
          streaming: true
        }, ...prev.slice(0, 14)]);
      } else if (msg.type === 'answer_token') {
        setAnswers((prev) => prev.map((a) =>
          a.id === msg.id
            ? { ...a, content: a.content + msg.delta, ttftMs: a.ttftMs ?? msg.ttftMs }
            : a
        ));
      } else if (msg.type === 'answer_done') {
        setAnswers((prev) => prev.map((a) =>
          a.id === msg.id
            ? { ...a, streaming: false, provider: msg.provider, ttftMs: msg.ttftMs, totalMs: msg.totalMs }
            : a
        ));
      } else if (msg.type === 'answer_error') {
        setErrorMsg(msg.error);
        setAnswers((prev) => prev.map((a) =>
          a.id === msg.id ? { ...a, streaming: false, content: a.content || `Error: ${msg.error}` } : a
        ));
      } else if (msg.type === 'stt_error') {
        setErrorMsg(msg.error);
      }
    };

    return () => ws.close();
  }, []);

  // Audio Capture Manager
  useEffect(() => {
    audioRef.current = new AudioCaptureManager({
      onTranscript: ({ text, isFinal, sttMs }) => {
        if (isFinal) {
          setInterimText('');
          setTranscriptHistory((prev) => [...prev.slice(-14), text]);
        } else {
          setInterimText(text);
        }

        // Forward both interim and final to WebSocket for <2s speculative detection
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'transcript', text, isFinal, sttMs }));
          return;
        }

        // Vercel / HTTP-only fallback: lightweight client-side speculative question trigger
        if (!configRef.current.autoAnswer || !text) return;
        const clean = text.trim();
        const words = clean.split(/\s+/);
        const lower = clean.toLowerCase();
        const looksLikeQ = clean.endsWith('?') || (words.length >= 5 && /^(what|why|how|tell me|walk me|explain|describe|can you|could you|design|implement)\b/.test(lower));
        if (!looksLikeQ) return;

        const norm = lower.replace(/[^a-z0-9\s]/g, '').trim();
        if (norm === lastClientAskedRef.current || (lastClientAskedRef.current && norm.startsWith(lastClientAskedRef.current.slice(0, 18)))) return;

        if (isFinal) {
          if (clientInterimTimerRef.current) clearTimeout(clientInterimTimerRef.current);
          lastClientAskedRef.current = norm;
          askQuestion(clean);
        } else {
          if (clientInterimTimerRef.current) clearTimeout(clientInterimTimerRef.current);
          clientInterimTimerRef.current = setTimeout(() => {
            lastClientAskedRef.current = norm;
            askQuestion(clean);
          }, 320);
        }
      },
      onStatus: setSttStatus,
      onError: setErrorMsg,
      onStop: () => setListening(false)
    });
    return () => audioRef.current?.stop();
  }, []);

  // Electron global hotkeys
  useEffect(() => {
    if (!window.electronAPI?.onHotkey) return;
    return window.electronAPI.onHotkey((action) => {
      if (action === 'screenshot-solve') handleScreenshotSolve();
      if (action === 'answer-now') handleAnswerLatest();
    });
  }, [transcriptHistory, interimText]);

  const askQuestion = async (question, imageBase64 = null) => {
    setErrorMsg('');
    const id = `ans_${Date.now()}`;
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'ask',
        id,
        question,
        imageBase64
      }));
      return;
    }

    // Vercel / Serverless SSE fallback (/api/ask)
    setAnswers((prev) => [{
      id,
      question: question || 'Screen Coding Problem',
      content: '',
      provider: configRef.current.provider,
      ttftMs: null,
      totalMs: null,
      sttMs: 0,
      streaming: true
    }, ...prev.slice(0, 14)]);

    try {
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, imageBase64, config: configRef.current })
      });
      if (!res.ok) throw new Error(`Server HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            const msg = JSON.parse(payload);
            if (msg.type === 'answer_token') {
              setAnswers((prev) => prev.map((a) =>
                a.id === id ? { ...a, content: a.content + msg.delta, ttftMs: a.ttftMs ?? msg.ttftMs } : a
              ));
            } else if (msg.type === 'answer_done') {
              setAnswers((prev) => prev.map((a) =>
                a.id === id ? { ...a, streaming: false, provider: msg.provider, ttftMs: msg.ttftMs, totalMs: msg.totalMs } : a
              ));
            } else if (msg.type === 'answer_error') {
              setErrorMsg(msg.error);
            }
          } catch {}
        }
      }
    } catch (err) {
      setErrorMsg(err.message);
      setAnswers((prev) => prev.map((a) => a.id === id ? { ...a, streaming: false, content: a.content || `Error: ${err.message}` } : a));
    }
  };

  const handleToggleListening = async () => {
    setErrorMsg('');
    if (listening) {
      audioRef.current?.stop();
      setListening(false);
    } else {
      const started = await audioRef.current?.start({
        mode: config.audioSource,
        ws: wsRef.current,
        deepgramKey: config.apiKeys.deepgram,
        groqKey: config.apiKeys.groq,
        hasServerDeepgram: serverProviders.deepgram,
        hasServerGroq: serverProviders.groq
      });
      setListening(Boolean(started));
    }
  };

  const handleAnswerLatest = () => {
    const q = interimText.trim() || transcriptHistory[transcriptHistory.length - 1] || manualInput.trim();
    if (q) askQuestion(q);
  };

  const handleScreenshotSolve = async () => {
    setErrorMsg('');
    try {
      if (window.electronAPI?.captureScreen) {
        const img = await window.electronAPI.captureScreen();
        askQuestion('Solve the coding or system design problem shown on screen.', img);
      } else {
        setErrorMsg('Tip: In browser mode, press Ctrl+V anywhere to paste a screenshot, or run in Electron for 1-click capture.');
      }
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  // Support Ctrl+V screenshot paste in both Browser and Electron
  useEffect(() => {
    const onPaste = (e) => {
      const items = e.clipboardData?.items || [];
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          const reader = new FileReader();
          reader.onload = () => askQuestion('Solve the problem in this pasted screenshot.', reader.result);
          reader.readAsDataURL(file);
          break;
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const toggleStealth = async () => {
    const next = !stealth;
    setStealth(next);
    if (window.electronAPI?.setStealth) {
      await window.electronAPI.setStealth(next);
    }
  };

  const handleOpacity = (val) => {
    const num = Number(val);
    setOpacity(num);
    if (window.electronAPI?.setOpacity) {
      window.electronAPI.setOpacity(num);
    }
  };

  const handleResumeFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setConfig((prev) => ({ ...prev, resume: String(reader.result || '') }));
    };
    reader.readAsText(file);
  };

  const latestAnswer = answers[0];

  return (
    <div className="hud-shell">
      {/* Draggable Stealth Titlebar */}
      <div className="titlebar">
        <div className="titlebar-left">
          <span className={`brand-dot ${listening ? 'listening' : ''}`} />
          <span className="brand-title">ParakeetClone</span>
          {latestAnswer?.ttftMs != null && (
            <span className="badge fast">
              <Zap size={9} style={{ display: 'inline', marginRight: 3 }} />
              {latestAnswer.ttftMs}ms TTFT
            </span>
          )}
          {stealth && (
            <span className="badge stealth" title="Hidden from Zoom/Teams/Meet screen share">
              Stealth ON
            </span>
          )}
        </div>

        <div className="titlebar-actions">
          <input
            type="range"
            min="0.35"
            max="1"
            step="0.05"
            value={opacity}
            onChange={(e) => handleOpacity(e.target.value)}
            title="Window Opacity"
            style={{ width: 52, accentColor: '#10b981' }}
          />
          {!isElectron && (
            <a
              className="icon-btn active"
              href={import.meta.env.VITE_EXE_DOWNLOAD_URL || '/downloads/ParakeetClone-Portable.exe'}
              download="ParakeetClone-Portable.exe"
              title="Download standalone Windows .exe (Stealth screen-share protection + System Audio)"
              style={{ textDecoration: 'none' }}
            >
              <Download size={12} /> .exe
            </a>
          )}
          <button
            className={`icon-btn ${stealth ? 'active' : ''}`}
            onClick={toggleStealth}
            title="Toggle Screen-Share Invisibility (WDA_EXCLUDEFROMCAPTURE)"
          >
            {stealth ? <Shield size={13} /> : <ShieldOff size={13} />}
          </button>
          {isElectron && (
            <>
              <button className="icon-btn" onClick={() => window.electronAPI.minimize()} title="Minimize">
                <Minus size={13} />
              </button>
              <button className="icon-btn danger" onClick={() => window.electronAPI.close()} title="Quit">
                <X size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="tabs">
        <button className={`tab-btn ${tab === 'call' ? 'active' : ''}`} onClick={() => setTab('call')}>
          <Radio size={13} /> Live Call
        </button>
        <button className={`tab-btn ${tab === 'setup' ? 'active' : ''}`} onClick={() => setTab('setup')}>
          <FileText size={13} /> Resume & JD
        </button>
        <button className={`tab-btn ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          <Settings size={13} /> Models & Keys
        </button>
      </div>

      {/* Main Content */}
      <div className="main-body">
        {errorMsg && (
          <div className="card" style={{ borderColor: 'rgba(239,68,68,0.5)', color: '#fca5a5', fontSize: 12 }}>
            {errorMsg}
          </div>
        )}

        {tab === 'call' && (
          <>
            {/* Quick Controls */}
            <div className="controls-bar">
              <button
                className={`btn-primary ${listening ? 'recording' : ''}`}
                onClick={handleToggleListening}
              >
                {listening ? <MicOff size={14} /> : <Mic size={14} />}
                {listening ? 'Stop Listening' : 'Listen to Call'}
              </button>

              <button
                className={`icon-btn ${config.autoAnswer ? 'active' : ''}`}
                onClick={() => setConfig((p) => ({ ...p, autoAnswer: !p.autoAnswer }))}
              >
                <Sparkles size={13} /> Auto: {config.autoAnswer ? 'ON' : 'OFF'}
              </button>

              <button className="icon-btn" onClick={handleScreenshotSolve} title="Solve coding problem on screen (Ctrl+Shift+S)">
                <Camera size={13} /> Solve Screen
              </button>

              <button
                className="icon-btn"
                onClick={() => { setAnswers([]); setTranscriptHistory([]); setInterimText(''); }}
                title="Clear session"
              >
                <Trash2 size={13} />
              </button>
            </div>

            {/* Live Transcript Strip */}
            <div className="card">
              <div className="card-header">
                <span>LIVE TRANSCRIPT ({sttStatus})</span>
                <button className="icon-btn" style={{ padding: '2px 7px' }} onClick={handleAnswerLatest}>
                  <Zap size={11} /> Answer Now
                </button>
              </div>
              <div className="transcript-box">
                {transcriptHistory.length === 0 && !interimText && (
                  <span style={{ color: '#71717a' }}>
                    Click "Listen to Call" or type/paste a question below. Sub-second answers stream here automatically.
                  </span>
                )}
                {transcriptHistory.slice(-3).map((t, i) => (
                  <div key={i}>{t}</div>
                ))}
                {interimText && <div className="transcript-interim">{interimText}...</div>}
              </div>
            </div>

            {/* Manual Ask + Instant Presets */}
            <form
              className="ask-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!manualInput.trim()) return;
                askQuestion(manualInput.trim());
                setManualInput('');
              }}
            >
              <input
                className="input"
                placeholder="Ask or simulate interviewer question... (or Ctrl+V screenshot)"
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
              />
              <button className="btn-primary" type="submit">
                <Send size={13} />
              </button>
            </form>

            <div className="preset-row">
              {[
                'Tell me about yourself',
                'Describe a challenging bug you fixed',
                'How would you design a distributed rate limiter?'
              ].map((q) => (
                <button key={q} className="preset-chip" onClick={() => askQuestion(q)}>
                  {q}
                </button>
              ))}
            </div>

            {/* Streaming AI Answers */}
            {answers.map((ans) => (
              <div key={ans.id} className="answer-card">
                <div className="card-header">
                  <span style={{ color: '#34d399', fontWeight: 600 }}>
                    {ans.streaming ? 'STREAMING...' : `${ans.provider.toUpperCase()} • TTFT ${ans.ttftMs ?? '-'}ms • Total ${ans.totalMs ?? '-'}ms`}
                  </span>
                  <button
                    className="icon-btn"
                    style={{ padding: '2px 6px' }}
                    onClick={() => {
                      navigator.clipboard.writeText(ans.content);
                      setCopiedId(ans.id);
                      setTimeout(() => setCopiedId(null), 1500);
                    }}
                  >
                    {copiedId === ans.id ? <Check size={11} /> : <Copy size={11} />}
                  </button>
                </div>
                <div className="answer-question">Q: {ans.question}</div>
                <div className="answer-content">{renderFormattedText(ans.content)}</div>
              </div>
            ))}
          </>
        )}

        {tab === 'setup' && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="form-grid">
              <div>
                <label className="field-label">Target Role</label>
                <input
                  className="input"
                  value={config.role}
                  onChange={(e) => setConfig((p) => ({ ...p, role: e.target.value }))}
                />
              </div>
              <div>
                <label className="field-label">Target Company</label>
                <input
                  className="input"
                  value={config.company}
                  onChange={(e) => setConfig((p) => ({ ...p, company: e.target.value }))}
                />
              </div>
              <div>
                <label className="field-label">Interview Mode</label>
                <select
                  className="select"
                  value={config.mode}
                  onChange={(e) => setConfig((p) => ({ ...p, mode: e.target.value }))}
                >
                  <option value="general">General / Mixed</option>
                  <option value="behavioral">Behavioral (STAR)</option>
                  <option value="technical">Technical / Coding</option>
                  <option value="system_design">System Design</option>
                </select>
              </div>
              <div>
                <label className="field-label">Response Style</label>
                <select
                  className="select"
                  value={config.style}
                  onChange={(e) => setConfig((p) => ({ ...p, style: e.target.value }))}
                >
                  <option value="bullets">Scannable Bullets (Fastest)</option>
                  <option value="script">Conversational Script</option>
                </select>
              </div>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="field-label">Candidate Resume (paste text or load .txt/.md)</label>
                <input type="file" accept=".txt,.md" onChange={handleResumeFile} style={{ fontSize: 11 }} />
              </div>
              <textarea
                className="textarea"
                placeholder="Paste your resume highlights, projects, and metrics..."
                value={config.resume}
                onChange={(e) => setConfig((p) => ({ ...p, resume: e.target.value }))}
              />
            </div>

            <div>
              <label className="field-label">Job Description</label>
              <textarea
                className="textarea"
                placeholder="Paste the job description..."
                value={config.jobDescription}
                onChange={(e) => setConfig((p) => ({ ...p, jobDescription: e.target.value }))}
              />
            </div>

            <div>
              <label className="field-label">Custom Instructions</label>
              <input
                className="input"
                placeholder="e.g., Emphasize distributed systems, keep answers under 100 words"
                value={config.customInstructions}
                onChange={(e) => setConfig((p) => ({ ...p, customInstructions: e.target.value }))}
              />
            </div>
          </div>
        )}

        {tab === 'settings' && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="form-grid">
              <div>
                <label className="field-label">LLM Provider (Speed)</label>
                <select
                  className="select"
                  value={config.provider}
                  onChange={(e) => setConfig((p) => ({ ...p, provider: e.target.value }))}
                >
                  <option value="auto">Auto (Groq &gt; Gemini &gt; OpenAI &gt; Demo)</option>
                  <option value="groq">Groq (~150-300ms TTFT)</option>
                  <option value="gemini">Gemini 2.5 Flash (~250-450ms TTFT)</option>
                  <option value="openai">OpenAI GPT-4o-mini (~350-500ms TTFT)</option>
                  <option value="demo">Local Demo (Instant)</option>
                </select>
              </div>
              <div>
                <label className="field-label">Audio Capture Source</label>
                <select
                  className="select"
                  value={config.audioSource}
                  onChange={(e) => setConfig((p) => ({ ...p, audioSource: e.target.value }))}
                >
                  <option value="mic">Microphone (Web Speech / Mic)</option>
                  <option value="system">System Audio Loopback (Zoom/Meet)</option>
                  <option value="both">System Audio + Mic Combined</option>
                </select>
              </div>
            </div>

            <div>
              <label className="field-label">Model Override (optional)</label>
              <input
                className="input"
                placeholder="e.g., llama-3.1-8b-instant, gemini-2.5-flash, gpt-4o-mini"
                value={config.model}
                onChange={(e) => setConfig((p) => ({ ...p, model: e.target.value }))}
              />
            </div>

            <div>
              <label className="field-label">Groq API Key (Fastest LLM + Whisper Turbo)</label>
              <input
                type="password"
                className="input"
                placeholder="gsk_..."
                value={config.apiKeys.groq}
                onChange={(e) => setConfig((p) => ({ ...p, apiKeys: { ...p.apiKeys, groq: e.target.value } }))}
              />
            </div>

            <div>
              <label className="field-label">Gemini API Key (Fast LLM + Screen Vision)</label>
              <input
                type="password"
                className="input"
                placeholder="AIza..."
                value={config.apiKeys.gemini}
                onChange={(e) => setConfig((p) => ({ ...p, apiKeys: { ...p.apiKeys, gemini: e.target.value } }))}
              />
            </div>

            <div>
              <label className="field-label">OpenAI API Key</label>
              <input
                type="password"
                className="input"
                placeholder="sk-..."
                value={config.apiKeys.openai}
                onChange={(e) => setConfig((p) => ({ ...p, apiKeys: { ...p.apiKeys, openai: e.target.value } }))}
              />
            </div>

            <div>
              <label className="field-label">Deepgram API Key (Optional &lt;250ms Streaming STT)</label>
              <input
                type="password"
                className="input"
                placeholder="Token..."
                value={config.apiKeys.deepgram}
                onChange={(e) => setConfig((p) => ({ ...p, apiKeys: { ...p.apiKeys, deepgram: e.target.value } }))}
              />
            </div>
          </div>
        )}
      </div>

      {/* Footer Hotkeys */}
      <div className="hotkey-hint">
        <span>WS: {wsConnected ? 'Connected' : 'Offline'}</span>
        <span>Ctrl+Shift+H: Hide • Ctrl+Shift+S: Screen • Ctrl+Shift+A: Answer</span>
      </div>
    </div>
  );
}
