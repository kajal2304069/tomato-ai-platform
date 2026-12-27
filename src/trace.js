// Hot path only appends to a Redis stream (never awaited). The worker does the slow insert.
import { redis, q } from './db.js';

export const STREAM = 'traces';

export function emit(trace) {
  redis.xadd(STREAM, 'MAXLEN', '~', 100000, '*', 'd', JSON.stringify(trace)).catch((e) => console.error('trace dropped:', e.message));
}

const COLS = ['id', 'at', 'team_id', 'key_id', 'session', 'route', 'provider', 'model', 'status', 'prompt_tokens',
  'completion_tokens', 'cost_inr', 'latency_ms', 'overhead_ms', 'cache_hit', 'fallback', 'stream', 'variant', 'error', 'detail'];

async function save(t) {
  await q(
    `INSERT INTO traces (${COLS}) VALUES (${COLS.map((_, i) => `$${i + 1}`)}) ON CONFLICT DO NOTHING`,
    COLS.map((c) => (c === 'detail' ? JSON.stringify(t.detail || {}) : t[c] ?? null)),
  );
}

export async function startTraceWorker() {
  const conn = redis.duplicate();
  const group = () => conn.xgroup('CREATE', STREAM, 'writers', '0', 'MKSTREAM').catch((e) => {
    if (!e.message.includes('BUSYGROUP')) throw e;
  });
  await group();
  const consumer = `w-${process.pid}`;
  let running = true;
  const purge = setInterval(() => q('DELETE FROM cache WHERE expires_at < now()').catch(() => {}), 3600_000);
  purge.unref();
  (async () => {
    let cursor = '0'; // first drain anything this consumer had not acknowledged
    while (running) {
      try {
        const res = await conn.xreadgroup('GROUP', 'writers', consumer, 'COUNT', 100, 'BLOCK', 2000, 'STREAMS', STREAM, cursor);
        const entries = res?.[0]?.[1] || [];
        if (cursor === '0' && !entries.length) { cursor = '>'; continue; }
        for (const [id, fields] of entries) {
          await save(JSON.parse(fields[1]));
          await conn.xack(STREAM, 'writers', id);
        }
      } catch (e) {
        if (!running) break;
        console.error('trace worker:', e.message);
        await new Promise((r) => setTimeout(r, 1000));
        if (e.message.includes('NOGROUP')) await group().catch(() => {});
      }
    }
  })();
  return () => { running = false; clearInterval(purge); conn.disconnect(); };
}
