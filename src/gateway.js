// Data plane: POST /v1/chat/completions
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { one, q } from './db.js';
import { authenticate } from './teams.js';
import { checkRate, reserve } from './limits.js';
import { plan, execute, GatewayError } from './router.js';
import { costInr, normaliseUsage, providers, allModels, resolveModel } from './providers.js';
import { redactMessages, redactText, blockedTopic, schemaOf, compileSchema, textOf } from './guardrails.js';
import * as cache from './cache.js';
import { emit } from './trace.js';
import { readJson, send } from './http.js';

const promptCache = new Map();

async function renderPrompt({ name, version, variables = {} }) {
  const key = `${name}@${version || 'live'}`;
  let hit = promptCache.get(key);
  if (!hit || hit.until < Date.now()) {
    const row = version
      ? await one('SELECT version, template FROM prompts WHERE name=$1 AND version=$2', [name, version])
      : await one('SELECT p.version, p.template FROM prompt_live l JOIN prompts p USING (name,version) WHERE l.name=$1', [name]);
    if (!row) throw new GatewayError(404, `Prompt "${name}" not found`, 'prompt_not_found', 'invalid_request_error');
    hit = { row, until: Date.now() + 2000 };
    promptCache.set(key, hit);
  }
  const text = hit.row.template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, v) => {
    if (!(v in variables)) throw new GatewayError(400, `Missing prompt variable "${v}"`, 'missing_variable', 'invalid_request_error');
    return String(variables[v]);
  });
  return { text, version: hit.row.version };
}

const bad = (m) => new GatewayError(400, m, 'invalid_request', 'invalid_request_error');
const estimateTokens = (messages) => Math.ceil(JSON.stringify(messages).length / 4);
const addUsage = (a, b) => ({
  prompt_tokens: a.prompt_tokens + b.prompt_tokens,
  completion_tokens: a.completion_tokens + b.completion_tokens,
  total_tokens: a.total_tokens + b.total_tokens,
});

export async function chatCompletions(req, res) {
  const started = performance.now();
  const id = `chatcmpl-${randomUUID()}`;
  const trace = {
    id, at: new Date().toISOString(), status: 200, prompt_tokens: 0, completion_tokens: 0, cost_inr: 0,
    cache_hit: null, fallback: false, stream: false, detail: {},
  };
  let settle;
  let upstreamMs = 0;
  let upstreamStreamMs = 0;
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });

  const finish = () => {
    trace.latency_ms = performance.now() - started;
    trace.overhead_ms ??= Math.max(0, trace.latency_ms - upstreamMs - upstreamStreamMs);
    if (trace.team_id) emit(trace);
  };

  try {
    const team = await authenticate(req.headers.authorization);
    if (!team) throw new GatewayError(401, 'Missing or invalid API key', 'invalid_api_key', 'authentication_error');
    Object.assign(trace, { team_id: team.id, key_id: team.key_id, session: req.headers['x-tomato-session'] || null });
    await checkRate(team, id);

    const raw = await readJson(req);
    if (!Array.isArray(raw.messages) || !raw.messages.length || raw.messages.some((m) => !m || typeof m.role !== 'string')) {
      throw bad('"messages" must be a non-empty array of {role, content}');
    }
    const { tomato_prompt: promptRef, ...body } = raw;
    const stream = body.stream === true;
    trace.stream = stream;

    if (promptRef) {
      const p = await renderPrompt(promptRef);
      body.messages = [{ role: 'system', content: p.text }, ...body.messages];
      trace.detail.prompt = `${promptRef.name}@${p.version}`;
    }

    const { messages, found } = redactMessages(body.messages);
    body.messages = messages;
    if (found.length) trace.detail.redacted = found;
    trace.detail.input = redactText(textOf(messages.findLast((m) => m.role === 'user')?.content)).text.slice(0, 500);

    const topic = blockedTopic(messages, team.blocked_topics);
    if (topic) throw new GatewayError(400, `This request touches a topic blocked for your team: "${topic}".`, 'content_policy_violation', 'invalid_request_error');

    // Route selection: named route -> team default. A/B may swap the requested model.
    const routeName = req.headers['x-tomato-route'];
    const policy = (routeName && team.routes?.[routeName]) || team.policy;
    trace.route = routeName ? `${routeName}:${policy}` : policy;
    let requested = body.model || 'auto';
    if (team.ab?.model && !resolveModel(requested)) {
      const useB = Math.random() * 100 < team.ab.percent;
      trace.variant = useB ? 'B' : 'A';
      if (useB) requested = team.ab.model;
    }
    const noFallback = req.headers['x-tomato-no-fallback'] === '1';
    const chaos = config.evalHooks ? /^fail-provider=([\w-]+)$/.exec(req.headers['x-tomato-chaos'] || '')?.[1] : null;

    const maxOut = Number(body.max_completion_tokens || body.max_tokens) || 512;
    const estIn = estimateTokens(messages);
    const steps = plan(requested, policy, { noFallback });
    const estInr = steps[0] ? costInr(steps[0].model, { prompt_tokens: estIn, completion_tokens: Math.min(maxOut, 4096) }) : 0;
    settle = await reserve(team, estIn + Math.min(maxOut, 4096), estInr);

    const baseHeaders = () => ({ 'x-tomato-request-id': id });
    const startStream = (headers) => res.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no',
      ...baseHeaders(), ...headers,
    });
    const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const wantsUsage = body.stream_options?.include_usage;
    const emitAsStream = (json, headers) => {
      startStream(headers);
      const c = json.choices[0];
      const chunk = (delta, finish_reason = null) => write({ id, object: 'chat.completion.chunk', created: json.created, model: json.model, choices: [{ index: 0, delta, finish_reason }] });
      chunk({ role: 'assistant', content: '' });
      if (c.message.content) for (const part of c.message.content.match(/[\s\S]{1,48}/g)) chunk({ content: part });
      if (c.message.tool_calls) chunk({ tool_calls: c.message.tool_calls.map((t, index) => ({ index, ...t })) });
      chunk({}, c.finish_reason);
      if (wantsUsage) write({ id, object: 'chat.completion.chunk', created: json.created, model: json.model, choices: [], usage: json.usage });
      res.end('data: [DONE]\n\n');
    };

    // --- cache ---
    let cacheKey = null;
    // A chaos request must exercise the fallback path, so it skips the cache.
    if (!chaos && cache.cacheable(body, found.length > 0, req.headers['x-tomato-cache'])) {
      cacheKey = cache.keyFor(body, `${trace.route}:${requested}`);
      const t0 = performance.now();
      const hit = await cache.lookup(team, cacheKey);
      upstreamMs += performance.now() - t0;
      cache.countLookup(team.id, !!hit);
      if (hit) {
        const json = { ...hit.response, id, created: Math.floor(Date.now() / 1000), usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
        Object.assign(trace, { cache_hit: hit.kind, provider: 'cache', model: json.model });
        trace.detail.similarity = hit.similarity;
        trace.detail.output = json.choices[0].message.content.slice(0, 500);
        await settle();
        const headers = { 'x-tomato-cache': hit.kind, 'x-tomato-provider': 'cache' };
        if (stream) emitAsStream(json, headers);
        else send(res, 200, json, { ...baseHeaders(), ...headers });
        return finish();
      }
    }

    const schema = schemaOf(body.response_format);
    const validate = schema ? compileSchema(schema) : null;
    // Schema answers must be validated whole, so they are fetched unstreamed and replayed.
    const upstreamStream = stream && !validate;

    const result = await execute(steps, body, { stream: upstreamStream, chaos, signal: abort.signal });
    upstreamMs += result.upstreamMs;
    const { step } = result;
    Object.assign(trace, { provider: step.provider, model: step.model, fallback: result.fallback });
    if (result.path.length) trace.detail.attempts = result.path;
    const headers = { 'x-tomato-provider': step.provider, 'x-tomato-model': step.model, 'x-tomato-fallback': String(result.fallback), 'x-tomato-cache': 'miss' };

    const account = async (usage) => {
      const cost = costInr(step.model, usage);
      Object.assign(trace, { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cost_inr: cost });
      await settle(usage.total_tokens, cost);
      return cost;
    };

    let final; // assembled completion, for cache + shadow
    if (!upstreamStream) {
      let json = result.json;
      const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let usage = normaliseUsage(json.usage) || zero;
      let message = json.choices?.[0]?.message;
      if (!message) throw new GatewayError(502, 'Provider returned no choices', 'bad_provider_response');

      if (validate && !message.tool_calls) {
        let check = validate(message.content);
        if (!check.ok) {
          trace.detail.schema_repair = check.error;
          const repair = {
            ...body,
            messages: [...messages, { role: 'assistant', content: message.content || '' },
              { role: 'user', content: `Your reply did not match the required JSON schema (${check.error}). Reply with only corrected JSON matching this schema: ${JSON.stringify(schema)}` }],
          };
          let second;
          try {
            second = await execute([step, ...steps.filter((s) => s.provider !== step.provider)], repair, { chaos, signal: abort.signal });
          } catch (e) {
            await account(usage);
            throw e;
          }
          upstreamMs += second.upstreamMs;
          usage = addUsage(usage, normaliseUsage(second.json.usage) || zero);
          json = second.json;
          message = json.choices[0].message;
          check = validate(message.content);
          if (!check.ok) {
            await account(usage);
            throw new GatewayError(422, `Model output failed JSON-schema validation after one repair: ${check.error}`, 'schema_validation_failed', 'invalid_response_error');
          }
        }
        message.content = check.content;
      }
      await account(usage);
      // Provider output can echo PII, so it is redacted before it is logged.
      final = { ...json, id, object: 'chat.completion', usage };
      delete final.x_groq;
      trace.detail.output = redactText(message.content || JSON.stringify(message.tool_calls || '')).text.slice(0, 500);
      if (stream) emitAsStream(final, headers);
      else send(res, 200, final, { ...baseHeaders(), ...headers });
    } else {
      startStream(headers);
      let usage = null;
      let content = '';
      let finishReason = null;
      let model = step.model;
      let created = Math.floor(Date.now() / 1000);
      let ttfbSent = false;
      const forward = (chunk) => {
        usage = normaliseUsage(chunk.usage || chunk.x_groq?.usage) || usage;
        model = chunk.model || model;
        created = chunk.created || created;
        const choice = chunk.choices?.[0];
        if (!choice) return;
        content += choice.delta?.content || '';
        finishReason = choice.finish_reason || finishReason;
        const { reasoning, reasoning_content, ...delta } = choice.delta || {};
        if (!Object.keys(delta).length && !choice.finish_reason) return;
        if (!ttfbSent) {
          ttfbSent = true;
          trace.overhead_ms = Math.max(0, performance.now() - started - upstreamMs);
        }
        write({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: choice.finish_reason ?? null }] });
      };
      const t0 = performance.now();
      try {
        forward(result.first);
        for await (const chunk of result.iterator) {
          forward(chunk);
          if (res.writableNeedDrain) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
        }
      } catch (e) {
        trace.status = abort.signal.aborted ? 499 : 502;
        trace.error = e.message;
        if (!abort.signal.aborted) write({ error: { message: 'Provider stream interrupted', code: 'stream_interrupted', type: 'api_error' } });
      }
      upstreamStreamMs = performance.now() - t0;
      const estimated = !usage;
      usage ??= { prompt_tokens: estIn, completion_tokens: Math.ceil(content.length / 4), total_tokens: estIn + Math.ceil(content.length / 4) };
      if (estimated) trace.detail.usage_estimated = true;
      await account(usage);
      trace.detail.output = redactText(content).text.slice(0, 500);
      if (trace.status === 200) {
        final = { id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }], usage };
        if (wantsUsage) write({ id, object: 'chat.completion.chunk', created, model, choices: [], usage });
      }
      res.end('data: [DONE]\n\n');
    }
    finish();

    if (final && cacheKey) cache.store(team, cacheKey, final).catch((e) => console.error('cache store:', e.message));
    if (final && team.shadow?.model && Math.random() * 100 < team.shadow.percent) {
      shadow(team, body, final, trace).catch((e) => console.error('shadow:', e.message));
    }
  } catch (err) {
    await settle?.().catch(() => {});
    trace.status = err.status || 500;
    trace.error = redactText(err.message).text.slice(0, 500);
    if (err.path) trace.detail.attempts = err.path;
    finish();
    if (res.headersSent) return res.end();
    throw err;
  }
}

const words = (s) => new Set(String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
export function overlap(a, b) {
  const x = words(a);
  const y = words(b);
  const common = [...x].filter((w) => y.has(w)).length;
  return x.size + y.size ? common / (x.size + y.size - common) : 1;
}

/** Mirrors traffic to a candidate model after the reply has gone out. Never billed to the team. */
async function shadow(team, body, primary, trace) {
  const target = resolveModel(team.shadow.model);
  if (!target) return;
  const t0 = performance.now();
  const primaryAnswer = redactText(primary.choices[0].message.content || '').text;
  let answer = null;
  let cost = 0;
  let error = null;
  try {
    const out = await execute([target], { ...body, stream: false, stream_options: undefined });
    answer = redactText(out.json.choices[0].message.content || '').text;
    cost = costInr(target.model, normaliseUsage(out.json.usage) || { prompt_tokens: 0, completion_tokens: 0 });
  } catch (e) {
    error = redactText(e.message).text.slice(0, 300);
  }
  await q(
    `INSERT INTO shadow_results (team_id,primary_model,candidate_model,primary_ms,candidate_ms,primary_cost,candidate_cost,similarity,question,primary_answer,candidate_answer,error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [team.id, `${trace.provider}/${trace.model}`, team.shadow.model, trace.latency_ms, performance.now() - t0, trace.cost_inr, cost,
      answer === null ? null : overlap(primaryAnswer, answer), trace.detail.input?.slice(0, 300), primaryAnswer.slice(0, 1000), answer?.slice(0, 1000), error],
  );
}

export function listModels(res) {
  send(res, 200, { object: 'list', data: ['auto', ...allModels()].map((id) => ({ id, object: 'model', owned_by: id.split('/')[0] })) });
}
export const providerNames = () => Object.keys(providers);
