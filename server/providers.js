/**
 * Ultra-low-latency streaming LLM providers (Groq, Gemini, OpenAI, and Local Demo).
 * Uses raw fetch + SSE stream parsing to minimize overhead and measure exact TTFT.
 */

function parseSSELines(buffer, onData) {
  const lines = buffer.split('\n');
  const remainder = lines.pop() ?? '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      onData(payload);
    }
  }
  return remainder;
}

async function streamOpenAICompatible({ url, apiKey, model, messages, maxTokens = 280, onToken }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.35,
      stream: true
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Provider HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = parseSSELines(buffer, (payload) => {
      try {
        const json = JSON.parse(payload);
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) onToken(delta);
      } catch {
        // Ignore partial JSON frames
      }
    });
  }
}

async function streamGemini({ apiKey, model, systemPrompt, userContent, imageBase64, onToken }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
  const parts = [{ text: userContent }];
  if (imageBase64) {
    const cleanB64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    parts.push({
      inline_data: {
        mime_type: 'image/png',
        data: cleanB64
      }
    });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.35,
        maxOutputTokens: 550
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = parseSSELines(buffer, (payload) => {
      try {
        const json = JSON.parse(payload);
        const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) onToken(text);
      } catch {
        // Ignore partial frames
      }
    });
  }
}

async function streamDemoResponse({ question, hasImage, config, onToken }) {
  const role = config?.role || 'Software Engineer';
  const company = config?.company || 'the company';
  let text = '';

  if (hasImage) {
    text = `**Approach (Sliding Window / HashMap):**\n- **Core Idea:** Track seen elements and their latest indices in a hash map to maintain a valid window in a single pass.\n- **Time Complexity:** O(n) | **Space Complexity:** O(min(n, k))\n\n\`\`\`python\ndef solve(nums):\n    seen = {}\n    left = best = 0\n    for right, val in enumerate(nums):\n        if val in seen and seen[val] >= left:\n            left = seen[val] + 1\n        seen[val] = right\n        best = max(best, right - left + 1)\n    return best\n\`\`\`\n- **Edge Cases:** Empty input, single element, all duplicates.`;
  } else if (/yourself|background|intro/i.test(question)) {
    text = `**Direct Pitch (${role}):**\n- **Current Focus:** Building low-latency, scalable systems and full-stack AI applications.\n- **Key Impact:** Reduced API p95 latency by 45% and shipped real-time streaming pipelines serving production traffic.\n- **Why ${company}:** Excited to bring hands-on distributed systems & product engineering experience to your team.`;
  } else if (/weakness|challenge|conflict|mistake/i.test(question)) {
    text = `**STAR Summary:**\n- **Situation:** Tight production deadline with conflicting architecture opinions on caching vs. direct DB queries.\n- **Task:** Align the team quickly without sacrificing reliability.\n- **Action:** Ran a 30-minute benchmark on staging, shared concrete p99 numbers, and proposed a phased rollout.\n- **Result:** Shipped on time with 0 regressions and 3x faster read throughput.`;
  } else {
    text = `**Key Talking Points for "${question.slice(0, 80)}":**\n- **Direct Answer:** Start with the core trade-off—prioritize clarity, measurable latency/reliability impact, and maintainability.\n- **Concrete Example:** Reference a production system from your resume where you instrumented metrics, identified the bottleneck, and iterated.\n- **Follow-up Hook:** Offer to dive deeper into the architecture diagram or edge-case handling.\n\n*(Demo mode active — add a Groq or Gemini API key in Settings for live personalized AI answers.)*`;
  }

  // Stream word-by-word at ultra-low latency (~15ms/chunk)
  const chunks = text.match(/\S+\s*/g) || [text];
  for (const chunk of chunks) {
    onToken(chunk);
    await new Promise((r) => setTimeout(r, 12));
  }
}

export async function streamAnswer({
  provider = 'auto',
  model,
  apiKeys = {},
  systemPrompt,
  question,
  history = [],
  imageBase64 = null,
  config = {},
  onToken
}) {
  const groqKey = apiKeys.groq || process.env.GROQ_API_KEY;
  const geminiKey = apiKeys.gemini || process.env.GEMINI_API_KEY;
  const openaiKey = apiKeys.openai || process.env.OPENAI_API_KEY;

  let resolvedProvider = provider;
  if (resolvedProvider === 'auto') {
    if (groqKey && !imageBase64) resolvedProvider = 'groq';
    else if (geminiKey) resolvedProvider = 'gemini';
    else if (openaiKey) resolvedProvider = 'openai';
    else if (groqKey) resolvedProvider = 'groq';
    else resolvedProvider = 'demo';
  }

  const startMs = performance.now();
  let ttftMs = null;

  const emitToken = (delta) => {
    if (ttftMs === null) {
      ttftMs = Math.round(performance.now() - startMs);
    }
    onToken(delta, ttftMs);
  };

  if (resolvedProvider === 'groq' && groqKey) {
    const selectedModel = imageBase64
      ? (model && model.includes('vision') ? model : 'meta-llama/llama-4-scout-17b-16e-instruct')
      : (model || 'llama-3.1-8b-instant');

    const userMessage = imageBase64
      ? [
          { type: 'text', text: question || 'Solve the problem shown in this screenshot. Give approach, clean code, and Big-O complexity.' },
          { type: 'image_url', image_url: { url: imageBase64.startsWith('data:') ? imageBase64 : `data:image/png;base64,${imageBase64}` } }
        ]
      : question;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history.slice(-4),
      { role: 'user', content: userMessage }
    ];

    await streamOpenAICompatible({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: groqKey,
      model: selectedModel,
      messages,
      onToken: emitToken
    });
  } else if (resolvedProvider === 'gemini' && geminiKey) {
    const selectedModel = model || 'gemini-2.5-flash';
    await streamGemini({
      apiKey: geminiKey,
      model: selectedModel,
      systemPrompt,
      userContent: question || 'Solve the problem shown in this screenshot concisely with approach, code, and complexity.',
      imageBase64,
      onToken: emitToken
    });
  } else if (resolvedProvider === 'openai' && openaiKey) {
    const selectedModel = model || 'gpt-4o-mini';
    const userMessage = imageBase64
      ? [
          { type: 'text', text: question || 'Solve the problem shown in this screenshot concisely.' },
          { type: 'image_url', image_url: { url: imageBase64.startsWith('data:') ? imageBase64 : `data:image/png;base64,${imageBase64}` } }
        ]
      : question;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history.slice(-4),
      { role: 'user', content: userMessage }
    ];

    await streamOpenAICompatible({
      url: 'https://api.openai.com/v1/chat/completions',
      apiKey: openaiKey,
      model: selectedModel,
      messages,
      onToken: emitToken
    });
  } else {
    resolvedProvider = 'demo';
    await streamDemoResponse({ question, hasImage: Boolean(imageBase64), config, onToken: emitToken });
  }

  const totalMs = Math.round(performance.now() - startMs);
  return { provider: resolvedProvider, ttftMs: ttftMs ?? totalMs, totalMs };
}
