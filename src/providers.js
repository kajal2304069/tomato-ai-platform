// Provider registry. Every provider speaks the OpenAI chat-completions dialect.
// Prices are USD per 1M tokens [input, output]; override with PRICES_JSON.
import { config } from './config.js';

const e = process.env;
const list = (v, d) => (v || d).split(',').map((s) => s.trim()).filter(Boolean);

const PRICES = {
  'openai/gpt-oss-20b': [0.17, 0.36],
  'openai/gpt-oss-120b': [0.33, 0.71],
  'gemini-3.1-flash-lite': [0.25, 1.5],
  'gemini-3.8-flash': [0.75, 3.75],
  ...JSON.parse(e.PRICES_JSON || '{}'),
};

function build() {
  const out = {};
  const add = (name, key, baseUrl, fast, best, extra = {}) => {
    if (!key) return;
    out[name] = { name, key, baseUrl: baseUrl.replace(/\/$/, ''), models: { fast, best }, ...extra };
  };
  add('groq', e.GROQ_API_KEY, e.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
    list(e.GROQ_FAST_MODEL, 'openai/gpt-oss-20b')[0], list(e.GROQ_BEST_MODEL, 'openai/gpt-oss-120b')[0],
    { quality: 2, latencyHint: 500 });
  add('gemini', e.GEMINI_API_KEY, e.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai',
    list(e.GEMINI_FAST_MODEL, 'gemini-3.1-flash-lite')[0], list(e.GEMINI_BEST_MODEL, 'gemini-3.8-flash')[0],
    { quality: 3, latencyHint: 900 });
  // Optional third OpenAI-compatible provider.
  add(e.EXTRA_NAME || 'extra', e.EXTRA_API_KEY, e.EXTRA_BASE_URL || '', e.EXTRA_MODEL, e.EXTRA_MODEL,
    { quality: 1, latencyHint: 1500 });
  return out;
}

export const providers = build();

export const priceOf = (model) => PRICES[model] || [1, 3];

export function costInr(model, usage) {
  const [i, o] = priceOf(model);
  return ((usage.prompt_tokens * i + usage.completion_tokens * o) / 1e6) * config.usdInr;
}

/** "groq/openai/gpt-oss-20b" or a bare known model id -> {provider, model}; else null. */
export function resolveModel(name) {
  if (typeof name !== 'string') return null;
  const slash = name.indexOf('/');
  if (slash > 0 && providers[name.slice(0, slash)]) {
    return { provider: name.slice(0, slash), model: name.slice(slash + 1) };
  }
  for (const p of Object.values(providers)) {
    if (p.models.fast === name || p.models.best === name) return { provider: p.name, model: name };
  }
  return null;
}

export const allModels = () =>
  Object.values(providers).flatMap((p) => [...new Set([p.models.fast, p.models.best])].map((m) => `${p.name}/${m}`));

/** Adapt the request to quirks of each provider (tool-call history is the main one). */
export function adaptBody(providerName, body) {
  const messages = body.messages.map((m) => {
    const { reasoning, reasoning_content, ...msg } = m;
    if (msg.tool_calls) {
      msg.tool_calls = msg.tool_calls.map((t, i) => {
        const { extra_content, index, ...call } = t;
        if (providerName !== 'gemini') return call;
        // Gemini 3 requires a thought signature on replayed tool calls. Calls made by another
        // provider have none, so Google's documented placeholder is used.
        if (extra_content) return { ...call, extra_content };
        return i === 0 ? { ...call, extra_content: { google: { thought_signature: 'skip_thought_signature_validator' } } } : call;
      });
    }
    return msg;
  });
  return { ...body, messages };
}

export function normaliseUsage(u) {
  if (!u) return null;
  const prompt = u.prompt_tokens || 0;
  // Some providers leave reasoning tokens out of completion_tokens but include them in total_tokens.
  const completion = Math.max(u.completion_tokens || 0, (u.total_tokens || 0) - prompt);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

export async function embed(text) {
  const p = providers[config.embedProvider];
  if (!p) return null;
  try {
    const res = await fetch(`${p.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
      body: JSON.stringify({ model: config.embedModel, input: text, dimensions: 768 }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const v = (await res.json()).data?.[0]?.embedding;
    return v?.length === 768 ? v : null;
  } catch {
    return null;
  }
}
