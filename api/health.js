export default function handler(_req, res) {
  res.status(200).json({
    ok: true,
    runtime: 'vercel',
    providers: {
      groq: Boolean(process.env.GROQ_API_KEY),
      gemini: Boolean(process.env.GEMINI_API_KEY),
      openai: Boolean(process.env.OPENAI_API_KEY),
      deepgram: Boolean(process.env.DEEPGRAM_API_KEY)
    }
  });
}
