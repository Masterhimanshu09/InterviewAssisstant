import { buildSystemPrompt } from '../server/promptEngine.js';
import { streamAnswer } from '../server/providers.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { question, imageBase64 = null, config = {}, history = [] } = req.body || {};
  const cleanQ = (question || '').trim();
  if (!cleanQ && !imageBase64) {
    return res.status(400).json({ error: 'Missing question or imageBase64' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  const sendEvent = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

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
      onToken: (delta, ttftMs) => {
        sendEvent({ type: 'answer_token', delta, ttftMs });
      }
    });

    sendEvent({
      type: 'answer_done',
      provider: stats.provider,
      ttftMs: stats.ttftMs,
      totalMs: stats.totalMs
    });
  } catch (err) {
    sendEvent({ type: 'answer_error', error: err.message });
  } finally {
    res.end();
  }
}
