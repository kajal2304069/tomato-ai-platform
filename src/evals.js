// Background eval runner: prompt versions x models on a dataset, always through the gateway.
import { config } from './config.js';
import { redis, q, one } from './db.js';
import { createKey } from './teams.js';

export const QUEUE = 'evals';

export async function internalKey(name) {
  const stored = await redis.get(`internalkey:${name}`);
  if (stored && (await one('SELECT 1 FROM teams t JOIN api_keys k ON k.team_id=t.id WHERE t.name=$1 AND k.prefix=$2', [name, stored.slice(0, 9)]))) return stored;
  const team = (await one('SELECT id FROM teams WHERE name=$1', [name]))
    || (await one(`INSERT INTO teams (name,rpm,budget_inr) VALUES ($1,600,500) RETURNING id`, [name]));
  const key = await createKey(team.id);
  await redis.set(`internalkey:${name}`, key);
  return key;
}

export const score = (output, expected) => {
  const o = String(output).toLowerCase().trim().replace(/[."'*`!]/g, '');
  const e = String(expected).toLowerCase().trim();
  // A one-word label must be the answer itself, not merely appear somewhere in an essay.
  return o === e || (o.length <= e.length + 20 && o.split(/\W+/).includes(e)) || (e.includes(' ') && o.includes(e)) ? 1 : 0;
};

async function call(key, run, version, model, item) {
  const t0 = performance.now();
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-tomato-cache': 'off', 'x-tomato-no-fallback': '1', 'x-tomato-session': `eval-${run.id}` },
      body: JSON.stringify({ model, temperature: 0, tomato_prompt: { name: run.prompt, version, variables: item.variables }, messages: [{ role: 'user', content: 'Answer now.' }] }),
      signal: AbortSignal.timeout(60000),
    });
    const json = await res.json();
    if (res.status === 429 && json.error?.code !== 'budget_exceeded' && attempt < 3) {
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
    return { output: json.choices[0].message.content || '', usage: json.usage, ms: performance.now() - t0, id: res.headers.get('x-tomato-request-id') };
  }
}

export async function runEval(id) {
  const run = await one(`UPDATE eval_runs SET status='running' WHERE id=$1 AND status='queued' RETURNING *`, [id]);
  if (!run) return;
  try {
    const { costInr, resolveModel } = await import('./providers.js');
    const dataset = await one('SELECT items FROM datasets WHERE name=$1', [run.dataset]);
    const key = await internalKey('eval-runner');
    const results = [];
    for (const version of run.versions) {
      for (const model of run.models) {
        const rows = [];
        for (const item of dataset.items) {
          try {
            const r = await call(key, run, version, model, item);
            rows.push({ input: item.variables, expected: item.expected, output: r.output.slice(0, 300), ok: score(r.output, item.expected), ms: r.ms, cost: costInr(resolveModel(model).model, r.usage) });
          } catch (e) {
            rows.push({ input: item.variables, expected: item.expected, output: '', ok: 0, ms: null, cost: 0, error: e.message.slice(0, 200) });
          }
        }
        const good = rows.filter((r) => !r.error);
        results.push({
          version, model, rows,
          accuracy: rows.reduce((a, r) => a + r.ok, 0) / rows.length,
          latency_ms: good.length ? good.reduce((a, r) => a + r.ms, 0) / good.length : null,
          cost_inr: rows.reduce((a, r) => a + r.cost, 0),
          errors: rows.length - good.length,
        });
        await q('UPDATE eval_runs SET results=$2 WHERE id=$1', [id, JSON.stringify(results)]);
      }
    }
    await q(`UPDATE eval_runs SET status='done' WHERE id=$1`, [id]);
  } catch (e) {
    await q(`UPDATE eval_runs SET status='failed', error=$2 WHERE id=$1`, [id, e.message.slice(0, 300)]);
  }
}

export async function startEvalWorker() {
  const conn = redis.duplicate();
  let running = true;
  (async () => {
    while (running) {
      try {
        const job = await conn.brpop(QUEUE, 2);
        if (job) await runEval(Number(job[1]));
      } catch (e) {
        if (!running) break;
        console.error('eval worker:', e.message);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();
  return () => { running = false; conn.disconnect(); };
}
