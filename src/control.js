// Control plane: admin API (teams, keys, budgets, policies, prompts, evals, traces) and eval test hooks.
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { q, one, redis } from './db.js';
import { createTeam, createKey, forgetKeys, sha } from './teams.js';
import { usageOf } from './limits.js';
import { cacheStats } from './cache.js';
import { breakerSnapshot, GatewayError } from './router.js';
import { allModels, providers, resolveModel } from './providers.js';
import { QUEUE } from './evals.js';
import { readJson, send } from './http.js';

export function isAdmin(req) {
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1] || '';
  return !!config.adminToken && timingSafeEqual(Buffer.from(sha(token)), Buffer.from(sha(config.adminToken)));
}

const bad = (m, status = 400) => new GatewayError(status, m, 'invalid_request', 'invalid_request_error');
const POLICIES = ['cheapest', 'fastest', 'quality'];
const num = (v, min, max, name) => {
  const n = Number(v);
  if (!(n >= min && n <= max)) throw bad(`${name} must be between ${min} and ${max}`);
  return n;
};

function split(v, name) {
  if (!v || !v.model) return null;
  if (!resolveModel(v.model)) throw bad(`${name}.model must be one of: ${allModels().join(', ')}`);
  return { model: v.model, percent: num(v.percent ?? 10, 0, 100, `${name}.percent`) };
}

function teamFields(b) {
  const f = {};
  if (b.name !== undefined) f.name = String(b.name).trim().slice(0, 80) || undefined;
  if (b.rpm !== undefined) f.rpm = Math.floor(num(b.rpm, 0, 1e6, 'rpm'));
  if (b.budget_inr !== undefined) f.budget_inr = num(b.budget_inr, 0, 1e9, 'budget_inr');
  if (b.budget_tokens !== undefined) f.budget_tokens = Math.floor(num(b.budget_tokens, 0, 1e12, 'budget_tokens'));
  if (b.blocked_topics !== undefined) {
    if (!Array.isArray(b.blocked_topics)) throw bad('blocked_topics must be an array');
    f.blocked_topics = JSON.stringify(b.blocked_topics.map(String).filter(Boolean));
  }
  if (b.policy !== undefined) {
    if (!POLICIES.includes(b.policy)) throw bad(`policy must be one of ${POLICIES}`);
    f.policy = b.policy;
  }
  if (b.routes !== undefined) {
    if (Object.values(b.routes || {}).some((p) => !POLICIES.includes(p))) throw bad(`route policies must be one of ${POLICIES}`);
    f.routes = JSON.stringify(b.routes || {});
  }
  if (b.cache_threshold !== undefined) f.cache_threshold = num(b.cache_threshold, 0.5, 1, 'cache_threshold');
  if (b.cache_ttl !== undefined) f.cache_ttl = Math.floor(num(b.cache_ttl, 1, 2592000, 'cache_ttl'));
  if (b.shadow !== undefined) f.shadow = split(b.shadow, 'shadow');
  if (b.ab !== undefined) f.ab = split(b.ab, 'ab');
  return f;
}

async function updateTeam(id, f) {
  const cols = Object.keys(f).filter((k) => f[k] !== undefined);
  if (cols.length) await q(`UPDATE teams SET ${cols.map((c, i) => `${c}=$${i + 2}`)} WHERE id=$1`, [id, ...cols.map((c) => f[c])]);
}

export async function evalHooks(req, res, path) {
  if (!config.evalHooks) return false;
  if (req.method === 'GET' && path === '/api/eval/providers') {
    send(res, 200, { providers: Object.keys(providers) });
    return true;
  }
  if (req.method === 'POST' && path === '/api/eval/team') {
    const f = teamFields(await readJson(req));
    const team = await createTeam({ name: `eval-${Date.now().toString(36)}`, rpm: f.rpm ?? 120, budget_inr: f.budget_inr ?? 100, blocked_topics: JSON.parse(f.blocked_topics || '[]') });
    send(res, 200, { api_key: await createKey(team.id), team_id: team.id });
    return true;
  }
  return false;
}

export async function admin(req, res, url) {
  if (!isAdmin(req)) throw new GatewayError(401, 'Admin token required', 'unauthorized', 'authentication_error');
  const path = url.pathname.slice('/api/admin'.length);
  const method = req.method;
  const body = ['POST', 'PATCH'].includes(method) ? await readJson(req) : {};
  const ok = (v) => send(res, 200, v);
  let m;

  if (path === '/meta') return ok({ models: allModels(), providers: Object.keys(providers), policies: POLICIES, usd_inr: config.usdInr });

  if (path === '/dashboard') {
    const hours = num(url.searchParams.get('hours') || 24, 1, 720, 'hours');
    const since = `at > now() - make_interval(hours => $1)`;
    const [totals, byTeam, byProvider, series, teams] = await Promise.all([
      one(`SELECT count(*)::int requests, count(*) FILTER (WHERE status>=500)::int errors, count(*) FILTER (WHERE status BETWEEN 400 AND 499)::int rejected,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) p95,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) overhead_p95,
        coalesce(sum(cost_inr),0)::float spend, coalesce(sum(prompt_tokens+completion_tokens),0)::int tokens,
        count(cache_hit)::int cache_hits, count(*) FILTER (WHERE fallback)::int fallbacks FROM traces WHERE ${since}`, [hours]),
      q(`SELECT t.name, coalesce(sum(cost_inr),0)::float spend, count(*)::int requests FROM traces tr JOIN teams t ON t.id=tr.team_id WHERE ${since} GROUP BY t.id ORDER BY spend DESC LIMIT 10`, [hours]),
      q(`SELECT provider, count(*)::int requests, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) p95 FROM traces WHERE ${since} AND provider IS NOT NULL GROUP BY provider`, [hours]),
      q(`SELECT date_bin(make_interval(mins => $2), at, timestamptz '2000-01-01') AS bucket, count(*)::int requests, count(*) FILTER (WHERE status>=500)::int errors
         FROM traces WHERE ${since} GROUP BY 1 ORDER BY 1`, [hours, hours <= 1 ? 2 : hours <= 24 ? 60 : 360]),
      q('SELECT id FROM teams'),
    ]);
    const stats = await Promise.all(teams.map((t) => cacheStats(t.id)));
    const hits = stats.reduce((a, s) => a + s.hits, 0);
    const lookups = hits + stats.reduce((a, s) => a + s.misses, 0);
    const ab = await q(`SELECT variant, count(*)::int requests, avg(latency_ms) latency, avg(cost_inr)::float cost, count(*) FILTER (WHERE status>=400)::int errors FROM traces WHERE ${since} AND variant IS NOT NULL GROUP BY variant ORDER BY variant`, [hours]);
    return ok({ totals, byTeam, byProvider, series, ab, cache: { hits, lookups, hit_rate: lookups ? hits / lookups : 0 }, breakers: breakerSnapshot() });
  }

  if (path === '/teams' && method === 'GET') {
    const teams = await q(`SELECT t.*, (SELECT json_agg(json_build_object('id',k.id,'prefix',k.prefix,'revoked',k.revoked) ORDER BY k.id) FROM api_keys k WHERE k.team_id=t.id) AS keys FROM teams t ORDER BY t.id DESC LIMIT 100`);
    return ok(await Promise.all(teams.map(async (t) => ({ ...t, usage: await usageOf(t.id), cache: await cacheStats(t.id) }))));
  }
  if (path === '/teams' && method === 'POST') {
    const f = teamFields(body);
    if (!f.name) throw bad('name is required');
    const team = await createTeam({ ...f, blocked_topics: JSON.parse(f.blocked_topics || '[]') });
    await updateTeam(team.id, f); // routes, cache, token budget, shadow and A/B
    return ok({ team, api_key: await createKey(team.id) });
  }
  if ((m = /^\/teams\/(\d+)$/.exec(path)) && method === 'PATCH') {
    await updateTeam(m[1], teamFields(body));
    forgetKeys();
    return ok({ ok: true });
  }
  if ((m = /^\/teams\/(\d+)\/keys$/.exec(path)) && method === 'POST') return ok({ api_key: await createKey(m[1]) });
  if ((m = /^\/keys\/(\d+)$/.exec(path)) && method === 'DELETE') {
    await q('UPDATE api_keys SET revoked=true WHERE id=$1', [m[1]]);
    forgetKeys();
    return ok({ ok: true });
  }

  if (path === '/prompts' && method === 'GET') {
    return ok(await q(`SELECT p.name, p.version, p.template, p.created_at, (l.version = p.version) AS live FROM prompts p LEFT JOIN prompt_live l USING (name) ORDER BY p.name, p.version DESC`));
  }
  if (path === '/prompts' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!/^[\w.-]{1,60}$/.test(name) || !String(body.template || '').trim()) throw bad('name (letters, digits, . _ -) and template are required');
    const row = await one(`INSERT INTO prompts (name,version,template) SELECT $1, coalesce(max(version),0)+1, $2 FROM prompts WHERE name=$1 RETURNING version`, [name, body.template]);
    await q('INSERT INTO prompt_live (name,version) VALUES ($1,$2) ON CONFLICT DO NOTHING', [name, row.version]);
    return ok({ name, version: row.version });
  }
  if (path === '/prompts/promote' && method === 'POST') {
    if (!(await one('SELECT 1 FROM prompts WHERE name=$1 AND version=$2', [body.name, body.version]))) throw bad('No such prompt version', 404);
    await q('UPDATE prompt_live SET version=$2, promoted_at=now() WHERE name=$1', [body.name, body.version]);
    return ok({ ok: true });
  }

  if (path === '/datasets' && method === 'GET') return ok(await q('SELECT name, items FROM datasets ORDER BY name'));
  if (path === '/datasets' && method === 'POST') {
    const valid = Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 100 && body.items.every((i) => i && typeof i.variables === 'object' && typeof i.expected === 'string');
    if (!body.name || !valid) throw bad('Provide name and items: [{"variables": {...}, "expected": "..."}] (1-100 items)');
    await q('INSERT INTO datasets VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET items=$2', [body.name, JSON.stringify(body.items)]);
    return ok({ ok: true });
  }
  if (path === '/evals' && method === 'GET') return ok(await q('SELECT * FROM eval_runs ORDER BY id DESC LIMIT 20'));
  if (path === '/evals' && method === 'POST') {
    const { prompt, dataset, versions, models } = body;
    if (!Array.isArray(versions) || !versions.length || !Array.isArray(models) || !models.length || models.some((x) => !resolveModel(x))) throw bad('versions and models (from the model list) are required');
    if (!(await one('SELECT 1 FROM datasets WHERE name=$1', [dataset]))) throw bad('Unknown dataset');
    if (!(await one('SELECT 1 FROM prompts WHERE name=$1', [prompt]))) throw bad('Unknown prompt');
    const run = await one('INSERT INTO eval_runs (prompt,dataset,versions,models) VALUES ($1,$2,$3,$4) RETURNING id', [prompt, dataset, JSON.stringify(versions.map(Number)), JSON.stringify(models)]);
    await redis.lpush(QUEUE, run.id);
    return ok(run);
  }

  if (path === '/traces') {
    const session = url.searchParams.get('session') || null;
    return ok(await q(`SELECT tr.*, t.name AS team FROM traces tr LEFT JOIN teams t ON t.id=tr.team_id WHERE ($1::text IS NULL OR tr.session=$1) ORDER BY tr.at DESC LIMIT 100`, [session]));
  }
  if (path === '/shadow') {
    const [summary, rows] = await Promise.all([
      q(`SELECT primary_model, candidate_model, count(*)::int samples, count(error)::int errors, avg(primary_ms) primary_ms, avg(candidate_ms) candidate_ms,
         sum(primary_cost)::float primary_cost, sum(candidate_cost)::float candidate_cost, avg(similarity) similarity FROM shadow_results GROUP BY 1,2`),
      q('SELECT * FROM shadow_results ORDER BY id DESC LIMIT 20'),
    ]);
    return ok({ summary, rows });
  }
  if (path === '/orders') {
    return ok(await q('SELECT o.*, r.status AS refund_status, r.amount_inr AS refunded FROM orders o LEFT JOIN refunds r ON r.order_id=o.id ORDER BY o.id'));
  }
  if (path === '/orders/reset' && method === 'POST') {
    await q('DELETE FROM refunds');
    return ok({ ok: true });
  }
  throw bad('Not found', 404);
}
