// Semantic cache, isolated per team. Safety rules, in order:
//  1. never cache tool conversations, redacted input, high temperature, or live-data questions;
//  2. system prompt, earlier turns, model and format must be identical (the "scope");
//  3. numbers, IDs, negations and opposite words must be identical (the "guard");
//  4. only then may embedding similarity above the team's threshold count as a hit.
import { q, one, redis } from './db.js';
import { embed } from './providers.js';
import { textOf } from './guardrails.js';
import { sha } from './teams.js';

const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[?!.।]+$/, '');

const FLIP = /\b(not|no|never|without|cannot|can't|don't|doesn't|didn't|won't|isn't|cancel|enable|disable|add|remove|increase|decrease|allow|block|open|close|before|after|veg|non-veg|buy|sell|login|logout|accept|reject|with|true|false|max|min|highest|lowest|today|tomorrow|yesterday)\b|नहीं|मत/g;
export const guardOf = (text) => {
  const t = norm(text);
  const numbers = t.match(/[a-z]*-?\d[\d,.]*/g) || [];
  const flips = t.match(FLIP) || [];
  return JSON.stringify([numbers.sort(), flips.sort()]);
};

const VOLATILE = /\b(my order|right now|current(ly)?|latest|today|status|where is|balance)\b/i;

export function cacheable(body, redacted, header) {
  if (header === 'off' || redacted || body.tools || body.functions || body.n > 1) return false;
  if ((body.temperature ?? 0) > 0.7) return false;
  if (body.messages.some((m) => m.role === 'tool' || m.tool_calls)) return false;
  const last = body.messages.at(-1);
  return last?.role === 'user' && typeof last.content === 'string' && !VOLATILE.test(last.content);
}

export function keyFor(body, policy) {
  const { messages, stream, stream_options, user, metadata, model, ...params } = body;
  const text = textOf(messages.at(-1).content);
  return {
    scope: sha(JSON.stringify([model, policy, messages.slice(0, -1), params])),
    exact: sha(norm(text)),
    guard: guardOf(text),
    text,
  };
}

export async function lookup(team, k) {
  const exact = await one(
    'SELECT response FROM cache WHERE team_id=$1 AND scope=$2 AND exact=$3 AND expires_at>now() ORDER BY id DESC LIMIT 1',
    [team.id, k.scope, k.exact],
  );
  if (exact) return { kind: 'exact', similarity: 1, response: exact.response };
  k.vector = await embed(k.text);
  if (!k.vector) return null;
  const row = await one(
    `SELECT response, 1 - (embedding <=> $4::vector) AS similarity FROM cache
     WHERE team_id=$1 AND scope=$2 AND guard=$3 AND expires_at>now() AND embedding IS NOT NULL
     ORDER BY embedding <=> $4::vector LIMIT 1`,
    [team.id, k.scope, k.guard, JSON.stringify(k.vector)],
  );
  return row && row.similarity >= team.cache_threshold ? { kind: 'semantic', ...row } : null;
}

export async function store(team, k, response) {
  const choice = response.choices?.[0];
  if (choice?.finish_reason !== 'stop' || !choice.message?.content) return;
  k.vector ??= await embed(k.text);
  await q(
    `INSERT INTO cache (team_id,scope,exact,guard,embedding,response,expires_at)
     VALUES ($1,$2,$3,$4,$5::vector,$6, now() + make_interval(secs => $7))`,
    [team.id, k.scope, k.exact, k.guard, k.vector ? JSON.stringify(k.vector) : null, JSON.stringify(response), team.cache_ttl],
  );
}

export const countLookup = (teamId, hit) => redis.hincrby(`cachestats:${teamId}`, hit ? 'hits' : 'misses', 1).catch(() => {});

export async function cacheStats(teamId) {
  const s = await redis.hgetall(`cachestats:${teamId}`);
  const hits = Number(s.hits) || 0;
  const misses = Number(s.misses) || 0;
  return { hits, misses, hit_rate: hits + misses ? hits / (hits + misses) : 0 };
}
