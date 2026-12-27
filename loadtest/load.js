// 50 concurrent streams. Overhead = time to first token via gateway minus time to first token direct.
// Run: npm run loadtest   (uses the fake provider, so provider time is a known constant)
Object.assign(process.env, {
  ADMIN_TOKEN: 'load', EVAL_HOOKS: '1', GROQ_API_KEY: 'x', GROQ_BASE_URL: 'http://127.0.0.1:18201/v1', GEMINI_API_KEY: '',
  DATABASE_URL: process.env.LOAD_DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato_test',
  REDIS_URL: process.env.LOAD_REDIS_URL || 'redis://localhost:6379/6', GATEWAY_URL: 'http://127.0.0.1:18200',
});
const { fakeLlm } = await import('../test/fake-llm.js');
const { spawn } = await import('node:child_process');
const fake = await fakeLlm(18201, 'groq', { delayMs: 200 });
// The gateway runs in its own process so the load generator does not share its event loop.
const gateway = spawn(process.execPath, [new URL('../src/server.js', import.meta.url).pathname], { env: { ...process.env, ROLE: 'gateway', PORT: '18200' }, stdio: ['ignore', 'ignore', 'inherit'] });
// Trace worker and control plane run beside it, as in docker-compose.
const control = spawn(process.execPath, [new URL('../src/server.js', import.meta.url).pathname], { env: { ...process.env, ROLE: 'control', PORT: '18202' }, stdio: ['ignore', 'ignore', 'inherit'] });
const worker = spawn(process.execPath, [new URL('../src/server.js', import.meta.url).pathname], { env: { ...process.env, ROLE: 'worker', PORT: '18203' }, stdio: ['ignore', 'ignore', 'inherit'] });
const CONCURRENCY = 50;
const ROUNDS = 10;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch('http://127.0.0.1:18200/healthz')).ok && (await fetch('http://127.0.0.1:18202/healthz')).ok) break; } catch {}
    if (i > 100) throw new Error('gateway did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  const { api_key } = await (await fetch('http://127.0.0.1:18202/api/eval/team', { method: 'POST', body: JSON.stringify({ rpm: 100000, budget_inr: 100000 }) })).json();
  let failures = 0;
  const once = async (url, headers) => {
    const t0 = performance.now();
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ model: 'openai/gpt-oss-20b', stream: true, messages: [{ role: 'user', content: `load ${Math.random()}` }] }) });
    let ttft = 0;
    let text = '';
    for await (const c of res.body) { ttft ||= performance.now() - t0; text += Buffer.from(c); }
    if (!res.ok || !text.includes('[DONE]')) failures++;
    return ttft;
  };
  const run = async (url, headers) => {
    const all = [];
    await Promise.all(Array.from({ length: CONCURRENCY }, () => once(url, headers))); // warm-up, not counted
    for (let r = 0; r < ROUNDS; r++) all.push(...await Promise.all(Array.from({ length: CONCURRENCY }, () => once(url, headers))));
    return all.sort((a, b) => a - b);
  };
  const p = (a, x) => a[Math.min(a.length - 1, Math.floor(a.length * x))];
  const direct = await run('http://127.0.0.1:18201/v1/chat/completions', {});
  // cache is off so every request takes the full provider path
  const via = await run('http://127.0.0.1:18200/v1/chat/completions', { authorization: `Bearer ${api_key}`, 'x-tomato-cache': 'off' });
  for (const [name, x] of [['direct', direct], ['gateway', via]]) console.log(`${name}: p50 ${p(x, 0.5).toFixed(1)} ms, p95 ${p(x, 0.95).toFixed(1)} ms`);
  console.log(`requests: ${CONCURRENCY * ROUNDS} per path, concurrency ${CONCURRENCY}, failures ${failures}`);
  console.log(`added overhead: p50 ${(p(via, 0.5) - p(direct, 0.5)).toFixed(1)} ms, p95 ${(p(via, 0.95) - p(direct, 0.95)).toFixed(1)} ms`);
} finally {
  gateway.kill();
  control.kill();
  worker.kill();
  fake.close();
}
