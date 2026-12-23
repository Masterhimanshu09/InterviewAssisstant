/**
 * Reverse-engineered ParakeetAI Prompt & Question Detection Engine.
 * Optimized for < 1 second Time-To-First-Token (TTFT) by:
 *  1. Keeping system prompts compact and pre-compiled per session.
 *  2. Detecting question intent on interim/final transcripts with low-latency heuristics.
 *  3. Supporting an instant pre-warmed cache for common interview openers.
 */

const INTERROGATIVE_PREFIXES = [
  'what', 'why', 'how', 'when', 'where', 'who', 'which',
  'tell me', 'walk me through', 'talk me through', 'explain',
  'describe', 'can you', 'could you', 'would you', 'have you',
  'do you', 'did you', 'are you', 'were you', 'give me an example',
  'design', 'implement', 'write a', 'how would you', 'what would you'
];

export function detectQuestionIntent(text, { isInterim = false } = {}) {
  if (!text) return { isQuestion: false, confidence: 0 };
  const cleaned = text.trim();
  const words = cleaned.split(/\s+/);
  if (cleaned.length < 10 || (isInterim && words.length < 5)) {
    return { isQuestion: false, confidence: 0 };
  }

  const lower = cleaned.toLowerCase();
  if (cleaned.endsWith('?')) {
    return { isQuestion: true, confidence: 0.95 };
  }

  for (const prefix of INTERROGATIVE_PREFIXES) {
    if (lower.startsWith(prefix + ' ') || lower.includes('. ' + prefix + ' ')) {
      return { isQuestion: true, confidence: isInterim && words.length >= 6 ? 0.88 : 0.85 };
    }
  }

  // Long enough utterance with technical/behavioral keywords
  if (words.length >= 7 && /\b(experience|project|challenge|conflict|architecture|scale|complexity|algorithm|database|api|design|implement)\b/i.test(lower)) {
    return { isQuestion: true, confidence: isInterim ? 0.78 : 0.75 };
  }

  return { isQuestion: false, confidence: 0.2 };
}

export function isSimilarQuestion(a, b) {
  const ka = normalizeQuestionKey(a);
  const kb = normalizeQuestionKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  // Prefix overlap when interim answer was already triggered
  const minLen = Math.min(ka.length, kb.length);
  if (minLen >= 18 && (ka.startsWith(kb.slice(0, minLen)) || kb.startsWith(ka.slice(0, minLen)))) {
    return true;
  }
  return false;
}

export function buildSystemPrompt(config = {}) {
  const {
    role = 'Software Engineer',
    company = 'the target company',
    mode = 'general', // 'general' | 'behavioral' | 'technical' | 'system_design'
    style = 'bullets', // 'bullets' | 'script'
    resume = '',
    jobDescription = '',
    customInstructions = '',
    language = 'English'
  } = config;

  const modeRules = {
    general: 'Adapt to behavioral or technical questions. Lead with a direct 1-sentence answer, then 3-4 crisp supporting points.',
    behavioral: 'Use the STAR framework (Situation, Task, Action, Result) with concrete metrics from the candidate resume.',
    technical: 'State the core concept/approach first, give clean production-ready code if applicable, and state Time/Space Big-O complexity.',
    system_design: 'Structure as: 1) Clarifying assumptions, 2) High-level architecture, 3) Data model & APIs, 4) Bottlenecks & scaling.'
  };

  const styleRules = style === 'bullets'
    ? 'Format as scannable bullet points so the candidate can glance and speak naturally in < 3 seconds. Bold key phrases.'
    : 'Write in first-person conversational spoken English, concise and natural to read aloud.';

  const parts = [
    `You are ParakeetClone, an ultra-fast real-time AI interview copilot assisting a candidate interviewing for ${role} at ${company}.`,
    `Language: ${language}.`,
    modeRules[mode] || modeRules.general,
    styleRules,
    'CRITICAL: Start answering IMMEDIATELY with zero preamble (no "Sure!", no "Great question!"). Keep total length under 160 words unless code is required.'
  ];

  if (resume.trim()) {
    parts.push(`CANDIDATE RESUME:\n${resume.trim().slice(0, 3500)}`);
  }
  if (jobDescription.trim()) {
    parts.push(`JOB DESCRIPTION:\n${jobDescription.trim().slice(0, 2000)}`);
  }
  if (customInstructions.trim()) {
    parts.push(`CUSTOM INSTRUCTIONS:\n${customInstructions.trim().slice(0, 800)}`);
  }

  return parts.join('\n\n');
}

/**
 * Normalizes a question string for fast-path cache lookup.
 */
export function normalizeQuestionKey(q) {
  return (q || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
