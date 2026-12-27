// PII redaction, blocked topics and JSON-schema validation.
import Ajv from 'ajv';

// Devanagari digits are folded to ASCII so Hindi text is caught too (1 char -> 1 char).
const foldDigits = (s) => s.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));

const WORDS = { शून्य: 0, एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, छः: 6, सात: 7, आठ: 8, नौ: 9 };
const WORD = `(?:${Object.keys(WORDS).join('|')})`;

const PATTERNS = [
  ['EMAIL', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['PAN', /(?<![A-Za-z0-9])[A-Za-z]{5}[0-9]{4}[A-Za-z](?![A-Za-z0-9])/g],
  ['AADHAAR', /(?<![\d+])[2-9]\d{3}([ -]?)\d{4}\1\d{4}(?![ -]?\d)/g],
  ['PHONE', /(?<![\dA-Za-z])(?:(?:\+|00)91[ .-]?|91[ -]|0)?(?:\(?[6-9]\d{4}\)?[ .-]?\d{5}|[6-9]\d{2}[ .-]\d{3}[ .-]\d{4}|[6-9]\d{9})(?!\d)/g],
  ['PHONE', new RegExp(`${WORD}(?:[ ,-]+${WORD}){9,}`, 'g')], // phone numbers spelled out in Hindi
];

export function redactText(text) {
  if (typeof text !== 'string' || !text) return { text, found: [] };
  let out = text;
  const found = [];
  for (const [type, re] of PATTERNS) {
    const folded = foldDigits(out);
    const hits = [...folded.matchAll(re)];
    for (let i = hits.length - 1; i >= 0; i--) {
      out = out.slice(0, hits[i].index) + `<${type}_REDACTED>` + out.slice(hits[i].index + hits[i][0].length);
      found.push(type);
    }
  }
  return { text: out, found };
}

/** Redacts every string that can carry customer data in a chat request. */
export function redactMessages(messages) {
  const found = [];
  const r = (s) => {
    const x = redactText(s);
    found.push(...x.found);
    return x.text;
  };
  const clean = messages.map((m) => {
    const out = { ...m };
    if (typeof m.content === 'string') out.content = r(m.content);
    else if (Array.isArray(m.content)) out.content = m.content.map((p) => (p?.type === 'text' ? { ...p, text: r(p.text) } : p));
    if (m.tool_calls) {
      out.tool_calls = m.tool_calls.map((t) => ({ ...t, function: { ...t.function, arguments: r(t.function?.arguments) } }));
    }
    return out;
  });
  return { messages: clean, found };
}

export const textOf = (c) =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p?.text || '').join(' ') : '';

// Well-known topics also match their usual vocabulary; any other topic matches its own words.
const TOPICS = {
  politics: ['politic', 'election', 'vote', 'voting', 'prime minister', 'chief minister', 'parliament', 'bjp', 'congress party', 'चुनाव', 'राजनीति'],
  religion: ['religion', 'religious', 'hinduism', 'islam', 'christianity', 'धर्म'],
  medical: ['medical advice', 'diagnose', 'diagnosis', 'prescription', 'medicine', 'dosage'],
  legal: ['legal advice', 'lawsuit', 'lawyer', 'sue '],
  investment: ['invest', 'stock tip', 'shares to buy', 'mutual fund', 'crypto', 'bitcoin'],
  competitors: ['swiggy', 'zepto', 'blinkit', 'uber eats'],
  violence: ['weapon', 'bomb', 'how to kill', 'attack someone'],
};
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function blockedTopic(messages, topics = []) {
  if (!topics.length) return null;
  const text = messages.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n').toLowerCase();
  for (const topic of topics) {
    const t = String(topic).toLowerCase().trim();
    if (!t) continue;
    for (const term of new Set([t, ...(TOPICS[t] || [])])) {
      // word start boundary; allows plurals and other suffixes
      if (new RegExp(`(?<![\\p{L}\\p{N}])${escape(term)}`, 'u').test(text)) return topic;
    }
  }
  return null;
}

const ajv = new Ajv({ strict: false, allErrors: true, validateSchema: false, addUsedSchema: false });

export function schemaOf(responseFormat) {
  if (responseFormat?.type !== 'json_schema') return null;
  return responseFormat.json_schema?.schema || null;
}

export function compileSchema(schema) {
  const validate = ajv.compile(schema);
  return (content) => {
    let data;
    try {
      data = JSON.parse(String(content ?? '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, ''));
    } catch (e) {
      return { ok: false, error: `not valid JSON: ${e.message}` };
    }
    return validate(data) ? { ok: true, content: JSON.stringify(data) } : { ok: false, error: ajv.errorsText(validate.errors) };
  };
}
