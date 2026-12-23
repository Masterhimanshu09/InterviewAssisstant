export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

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
    return res.status(200).json({ text: data.text || '', sttMs });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
