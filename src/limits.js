// Per-key requests-per-minute and per-team monthly budgets, atomic in Redis.
import { redis, one } from './db.js';
import { GatewayError } from './router.js';

redis.defineCommand('slidingWindow', {
  numberOfKeys: 1,
  lua: `local t = redis.call('TIME'); local now = t[1]*1000 + math.floor(t[2]/1000)
    redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now-60000)
    if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then
      local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
      return math.max(1, math.ceil((tonumber(first[2] or now) + 60000 - now)/1000))
    end
    redis.call('ZADD', KEYS[1], now, ARGV[2]); redis.call('PEXPIRE', KEYS[1], 61000); return 0`,
});

// Holds an estimate for in-flight requests so a burst cannot run far past the budget.
redis.defineCommand('reserve', {
  numberOfKeys: 1,
  lua: `local v = redis.call('HMGET', KEYS[1], 'inr', 'tokens', 'held_inr', 'held_tokens')
    if (tonumber(v[1]) or 0) + (tonumber(v[3]) or 0) >= tonumber(ARGV[1]) then return 1 end
    if (tonumber(v[2]) or 0) + (tonumber(v[4]) or 0) >= tonumber(ARGV[2]) then return 2 end
    redis.call('HINCRBYFLOAT', KEYS[1], 'held_inr', ARGV[3]); redis.call('HINCRBY', KEYS[1], 'held_tokens', ARGV[4])
    return 0`,
});

const month = () => new Date().toISOString().slice(0, 7);
const usageKey = (teamId) => `usage:${teamId}:${month()}`;

export async function checkRate(team, requestId) {
  const wait = await redis.slidingWindow(`rpm:${team.key_id}`, team.rpm, requestId);
  if (wait) {
    const err = new GatewayError(429, `Rate limit of ${team.rpm} requests per minute reached. Retry in ${wait}s.`, 'rate_limit_exceeded', 'rate_limit_error');
    err.headers = { 'retry-after': String(wait) };
    throw err;
  }
}

async function ensureUsage(teamId) {
  const key = usageKey(teamId);
  if (await redis.hexists(key, 'inr')) return key;
  // Redis lost the counter (restart/eviction): rebuild it from the trace store.
  const row = await one(
    `SELECT coalesce(sum(cost_inr),0) inr, coalesce(sum(prompt_tokens+completion_tokens),0) tokens
     FROM traces WHERE team_id=$1 AND at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'`,
    [teamId],
  );
  await redis.multi().hsetnx(key, 'inr', row.inr).hsetnx(key, 'tokens', row.tokens).expire(key, 40 * 86400).exec();
  return key;
}

export async function reserve(team, estTokens, estInr) {
  const key = await ensureUsage(team.id);
  const r = await redis.reserve(key, team.budget_inr, team.budget_tokens, estInr, estTokens);
  if (r) {
    const what = r === 1 ? `₹${Number(team.budget_inr)} budget` : `${team.budget_tokens} token budget`;
    throw new GatewayError(429, `Team "${team.name}" has used up its ${what} for this month.`, 'budget_exceeded', 'insufficient_quota');
  }
  let done = false;
  return async (tokens = 0, inr = 0) => {
    if (done) return;
    done = true;
    await redis.multi()
      .hincrbyfloat(key, 'held_inr', -estInr).hincrby(key, 'held_tokens', -estTokens)
      .hincrbyfloat(key, 'inr', inr).hincrby(key, 'tokens', tokens).exec();
  };
}

export async function usageOf(teamId) {
  const [inr, tokens] = await redis.hmget(await ensureUsage(teamId), 'inr', 'tokens');
  return { inr: Number(inr) || 0, tokens: Number(tokens) || 0 };
}
