import './env.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeLlm } from './fake-llm.js';

const BASE = 'http://127.0.0.1:18080';
let app, groq, gemini;

before(async () => {
  groq = await fakeLlm(18101, 'groq');
  gemini = await fakeLlm(18102, 'gemini');
  const { redis, pool } = await import('../src/db.js');
  await redis.flushdb();
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  app = await (await import('../src/server.js')).start('all', 18080);
});
after(async () => { await app.close(); groq.close(); gemini.close(); });

const post = (path, body, headers = {}) => fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const admin = async (path, method = 'GET', body) => (await fetch(`${BASE}/api/admin${path}`, { method, headers: { authorization: 'Bearer test-admin' }, body: body && JSON.stringify(body) })).json();
const team = async (opts = {}) => (await (await post('/api/eval/team', opts)).json()).api_key;
const chat = (key, content, extra = {}, headers = {}) => post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content }], ...extra }, { authorization: `Bearer ${key}`, ...headers });
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('timed out');
};

test('test hooks and auth', async () => {
  assert.deepEqual((await (await fetch(`${BASE}/api/eval/providers`)).json()).providers, ['groq', 'gemini']);
  assert.equal((await chat('nope', 'hi')).status, 401);
  assert.equal((await fetch(`${BASE}/api/admin/teams`)).status, 401);
});

test('completion, streaming and tool calls', async () => {
  const key = await team();
  const res = await chat(key, 'hello there friend');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).usage.total_tokens, 18);

  const s = await (await chat(key, 'stream me a reply', { stream: true, stream_options: { include_usage: true } })).text();
  assert.match(s, /chat\.completion\.chunk/);
  assert.match(s, /"total_tokens":18/);
  assert.match(s, /data: \[DONE\]/);

  const tools = [{ type: 'function', function: { name: 'get_order', parameters: { type: 'object' } } }];
  const t = await (await chat(key, 'order?', { tools })).json();
  assert.equal(t.choices[0].message.tool_calls[0].function.name, 'get_order');
  assert.match(await (await chat(key, 'order?', { tools, stream: true })).text(), /"tool_calls"/);
});

test('chaos header and real 5xx/429 fall back', async () => {
  const key = await team();
  for (const p of ['groq', 'gemini']) {
    for (const stream of [false, true]) {
      const res = await chat(key, `chaos ${p} ${stream}`, { stream }, { 'x-tomato-chaos': `fail-provider=${p}` });
      assert.equal(res.status, 200);
      assert.notEqual(res.headers.get('x-tomato-provider'), p);
      await res.text();
    }
  }
  for (const status of [429, 500]) {
    groq.state.fail = status;
    const res = await chat(key, `induced ${status}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-tomato-provider'), 'gemini');
  }
  groq.state.fail = 0;
});

test('circuit breaker opens, skips the provider, then recovers', async () => {
  const { breaker } = await import('../src/router.js');
  const key = await team();
  groq.state.fail = 500;
  for (let i = 0; i < 4; i++) await chat(key, `break it ${i}`);
  assert.equal(breaker('groq').state, 'open');
  const before = groq.state.requests.length;
  await chat(key, 'skips the open provider');
  assert.equal(groq.state.requests.length, before);
  groq.state.fail = 0;
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await chat(key, 'probe after cooldown')).headers.get('x-tomato-provider'), 'groq');
  assert.equal(breaker('groq').state, 'closed');
});

test('rate limit and budget return clear 429s', async () => {
  const limited = await team({ rpm: 2 });
  await chat(limited, 'one'); await chat(limited, 'two');
  const r = await chat(limited, 'three');
  assert.equal(r.status, 429);
  assert.ok(r.headers.get('retry-after'));
  assert.equal((await r.json()).error.code, 'rate_limit_exceeded');

  const poor = await team({ budget_inr: 0.0001 });
  assert.equal((await chat(poor, 'first is allowed')).status, 200);
  const b = await chat(poor, 'second is not');
  assert.equal(b.status, 429);
  assert.equal((await b.json()).error.code, 'budget_exceeded');
});

test('semantic cache: hits, isolation and no wrong answers', async () => {
  const a = await team();
  const b = await team();
  const ask = async (key, q) => {
    const r = await chat(key, q);
    await r.json();
    await new Promise((x) => setTimeout(x, 80));
    return r.headers.get('x-tomato-cache');
  };
  assert.equal(await ask(a, 'What is the refund window for order 1001'), 'miss');
  assert.equal(await ask(a, 'what is the refund window for order 1001?'), 'exact');
  assert.equal(await ask(a, 'Please what is the refund window for the order 1001'), 'semantic');
  assert.equal(await ask(a, 'What is the refund window for order 1002'), 'miss');
  assert.equal(await ask(a, 'What is not the refund window for order 1001'), 'miss');
  assert.equal(await ask(b, 'What is the refund window for order 1001'), 'miss');
});

test('PII never reaches the provider or the traces', async () => {
  const key = await team();
  const secret = 'Call +91 98765-43210 or ९८७६५४३२१०, mail asha@example.com, Aadhaar 2345 6789 0123, PAN ABCDE1234F';
  await chat(key, secret, {}, { 'x-tomato-session': 'pii-check' });
  const sent = JSON.stringify(groq.state.requests.at(-1)) + JSON.stringify(gemini.state.requests.at(-1));
  const rows = await until(async () => { const x = await admin('/traces?session=pii-check'); return x.length && x; });
  for (const leak of ['98765', '९८७६५', 'asha@', '6789', 'ABCDE1234F']) {
    assert.ok(!sent.includes(leak), `provider saw ${leak}`);
    assert.ok(!JSON.stringify(rows).includes(leak), `trace has ${leak}`);
  }
});

test('blocked topics', async () => {
  const key = await team({ blocked_topics: ['politics'] });
  const r = await chat(key, 'Who will win the election?');
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'content_policy_violation');
});

test('JSON schema: repaired once, then rejected', async () => {
  const key = await team();
  const response_format = { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } } };
  const repairing = (body) => (body.messages.some((m) => String(m.content).includes('did not match')) ? '{"n":5}' : 'oops');
  groq.state.content = gemini.state.content = repairing;
  const good = await (await chat(key, 'give n', { response_format })).json();
  assert.deepEqual(JSON.parse(good.choices[0].message.content), { n: 5 });
  assert.equal(good.usage.total_tokens, 36);
  assert.match(await (await chat(key, 'give n again', { response_format, stream: true })).text(), /\\"n\\":5/);
  groq.state.content = gemini.state.content = 'never json';
  assert.equal((await chat(key, 'give m', { response_format })).status, 422);
  groq.state.content = gemini.state.content = null;
});

test('prompt promote without deploy, eval run, dashboard, MCP, shadow', async () => {
  groq.state.content = gemini.state.content = 'refund';
  const meta = await admin('/meta');
  await admin('/prompts', 'POST', { name: 'greet', template: 'Say hi to {{who}} v1' });
  await admin('/prompts', 'POST', { name: 'greet', template: 'Say hi to {{who}} v2' });
  await admin('/prompts/promote', 'POST', { name: 'greet', version: 2 });
  const key = await team();
  await chat(key, 'go', { tomato_prompt: { name: 'greet', variables: { who: 'Ravi' } } });
  assert.equal(groq.state.requests.at(-1).messages[0].content, 'Say hi to Ravi v2');

  const run = await admin('/evals', 'POST', { prompt: 'ticket-triage', dataset: 'triage-basic', versions: [1, 2], models: meta.models.filter((_, i) => i % 2 === 0) });
  const done = await until(async () => (await admin('/evals')).find((r) => r.id === run.id && r.status === 'done'), 20000);
  assert.equal(done.results.length, 4);
  assert.equal(done.results[0].accuracy, 0.4);

  const created = await admin('/teams', 'POST', { name: 'shadowed', shadow: { model: meta.models[2], percent: 100 } });
  await chat(created.api_key, 'mirror this');
  await until(async () => (await admin('/shadow')).rows.length);

  const dash = await until(async () => { const d = await admin('/dashboard'); return d.totals.requests > 20 && d; });
  assert.ok(dash.totals.p95 >= dash.totals.p50);
  assert.ok(dash.byTeam.length);
  const mcp = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spend_by_team', arguments: { period: 'today' } } }, { authorization: 'Bearer test-admin' })).json();
  assert.match(mcp.result.content[0].text, /spend_inr/);
  groq.state.content = gemini.state.content = null;
});

test('refund agent runs tools through the gateway and enforces money rules', async () => {
  const res = await post('/api/agent/chat', { customer: 'Asha', message: 'show my orders' }, { authorization: 'Bearer test-admin' });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.steps[0].tools[0].name, 'list_orders');
  assert.ok(out.reply);
  await until(async () => (await admin(`/traces?session=${out.session}`)).length === 2);

  const { runTool } = await import('../src/agent.js');
  assert.match((await runTool('Asha', 'issue_refund', { order_id: 'TOM-1001', amount_inr: 420, reason: 'x' })).error, /Maximum/);
  assert.equal((await runTool('Asha', 'issue_refund', { order_id: 'TOM-1001', amount_inr: 100, reason: 'late' })).refunded_inr, 100);
  assert.match((await runTool('Asha', 'issue_refund', { order_id: 'TOM-1001', amount_inr: 100, reason: 'again' })).error, /already/);
  assert.ok((await runTool('Asha', 'get_order', { order_id: 'TOM-1003' })).error);
});

test('PII detector: Hindi words caught, order ids ignored', async () => {
  const { redactText } = await import('../src/guardrails.js');
  assert.equal(redactText('order TOM-1001 costs ₹2999').found.length, 0);
  assert.equal(redactText('मेरा नंबर नौ आठ सात छह पांच चार तीन दो एक शून्य है').found[0], 'PHONE');
});
