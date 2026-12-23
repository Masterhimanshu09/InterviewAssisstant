import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt, detectQuestionIntent, isSimilarQuestion, normalizeQuestionKey } from '../promptEngine.js';
import { streamAnswer } from '../providers.js';

test('detectQuestionIntent identifies direct and implicit interview questions', () => {
  assert.equal(detectQuestionIntent('Tell me about yourself').isQuestion, true);
  assert.equal(detectQuestionIntent('How would you design a rate limiter?').isQuestion, true);
  assert.equal(detectQuestionIntent('Walk me through a challenging production bug you fixed').isQuestion, true);
  assert.equal(detectQuestionIntent('Okay, sounds good').isQuestion, false);
});

test('buildSystemPrompt embeds resume, job description, and zero-preamble constraint', () => {
  const prompt = buildSystemPrompt({
    role: 'Senior Backend Engineer',
    company: 'Acme',
    mode: 'behavioral',
    resume: 'Built distributed queue in Go',
    jobDescription: 'Looking for Go and Kafka'
  });
  assert.match(prompt, /Senior Backend Engineer/);
  assert.match(prompt, /Acme/);
  assert.match(prompt, /STAR framework/);
  assert.match(prompt, /Built distributed queue in Go/);
  assert.match(prompt, /zero preamble/i);
});

test('streamAnswer in demo mode achieves < 1000ms TTFT', async () => {
  let firstTokenAt = null;
  let tokens = '';
  const start = performance.now();

  const res = await streamAnswer({
    provider: 'demo',
    systemPrompt: buildSystemPrompt({}),
    question: 'Tell me about yourself',
    onToken: (delta, ttftMs) => {
      if (firstTokenAt === null) firstTokenAt = ttftMs;
      tokens += delta;
    }
  });

  const elapsed = performance.now() - start;
  assert.ok(tokens.length > 20, 'Should stream answer tokens');
  assert.ok(res.ttftMs < 1000, `Expected TTFT < 1000ms, got ${res.ttftMs}ms`);
  assert.ok(firstTokenAt < 1000, `Expected first token < 1000ms, got ${firstTokenAt}ms`);
  assert.ok(elapsed < 5000, 'Full response should complete quickly');
});

test('normalizeQuestionKey strips punctuation and normalizes whitespace', () => {
  assert.equal(normalizeQuestionKey('  Tell me about yourself?! '), 'tell me about yourself');
});

test('interim speculative detection triggers early and deduplicates final transcript', () => {
  const interim = 'How would you design a distributed rate';
  const final = 'How would you design a distributed rate limiter?';
  const res = detectQuestionIntent(interim, { isInterim: true });
  assert.equal(res.isQuestion, true);
  assert.ok(res.confidence >= 0.85);
  assert.equal(isSimilarQuestion(interim, final), true);
});
