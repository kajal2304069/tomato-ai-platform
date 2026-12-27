const e = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  role: e.ROLE || 'all',
  port: num(e.PORT, 8080),
  databaseUrl: e.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: e.REDIS_URL || 'redis://localhost:6379',
  adminToken: e.ADMIN_TOKEN || '',
  evalHooks: e.EVAL_HOOKS === '1',
  usdInr: num(e.USD_INR, 90),
  timeoutMs: num(e.PROVIDER_TIMEOUT_MS, 20000),
  idleTimeoutMs: num(e.STREAM_IDLE_TIMEOUT_MS, 30000),
  retries: num(e.PROVIDER_RETRIES, 1),
  breakerThreshold: num(e.BREAKER_THRESHOLD, 5),
  breakerCooldownMs: num(e.BREAKER_COOLDOWN_MS, 30000),
  gatewayUrl: e.GATEWAY_URL || `http://127.0.0.1:${num(e.PORT, 8080)}`,
  embedProvider: e.EMBED_PROVIDER || 'gemini',
  embedModel: e.EMBED_MODEL || 'gemini-embedding-001',
  maxBodyBytes: 1_000_000,
};
