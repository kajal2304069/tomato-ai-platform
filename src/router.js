// Routing policy, retries with backoff, timeouts, fallback and circuit breaker.
import { config } from './config.js';
import { providers, priceOf, adaptBody, resolveModel } from './providers.js';

const breakers = new Map();
const latency = new Map(); // EWMA of time to first byte, ms

export function breaker(name) {
  if (!breakers.has(name)) breakers.set(name, { state: 'closed', failures: 0, openedAt: 0, probing: false });
  return breakers.get(name);
}

/** closed -> (N consecutive failures) -> open -> (cooldown) -> half_open: one probe -> closed | open */
export function breakerAllows(name, now = Date.now()) {
  const b = breaker(name);
  if (b.state === 'open' && now - b.openedAt >= config.breakerCooldownMs) b.state = 'half_open';
  if (b.state === 'open') return false;
  if (b.state === 'half_open') {
    if (b.probing) return false;
    b.probing = true;
  }
  return true;
}
export function breakerSuccess(name) {
  Object.assign(breaker(name), { state: 'closed', failures: 0, probing: false });
}
export function breakerFailure(name, now = Date.now()) {
  const b = breaker(name);
  b.failures++;
  if (b.state === 'half_open' || b.failures >= config.breakerThreshold) {
    Object.assign(b, { state: 'open', openedAt: now });
  }
  b.probing = false;
}
export const breakerSnapshot = () =>
  Object.keys(providers).map((n) => ({ provider: n, ...breaker(n), latencyMs: Math.round(latency.get(n) || 0) }));

export function plan(requested, policy, { noFallback = false } = {}) {
  const pinned = resolveModel(requested);
  const tier = policy === 'quality' ? 'best' : 'fast';
  const order = Object.values(providers).sort((a, b) => {
    if (policy === 'quality') return b.quality - a.quality;
    if (policy === 'fastest') return (latency.get(a.name) || a.latencyHint) - (latency.get(b.name) || b.latencyHint);
    const cost = (p) => priceOf(p.models.fast)[0] + priceOf(p.models.fast)[1];
    return cost(a) - cost(b);
  });
  const steps = order.map((p) => ({ provider: p.name, model: p.models[tier] }));
  if (!pinned) return noFallback ? steps.slice(0, 1) : steps;
  return noFallback ? [pinned] : [pinned, ...steps.filter((s) => s.provider !== pinned.provider)];
}

export class GatewayError extends Error {
  constructor(status, message, code, type = 'api_error') {
    super(message);
    Object.assign(this, { status, code, type });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryable = (s) => s === 408 || s === 429 || s >= 500;

/** Parses an SSE byte stream into JSON chunks, failing if the provider goes silent. */
export async function* sse(body, abort) {
  const decoder = new TextDecoder();
  let buf = '';
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(new Error('stream idle timeout')), config.idleTimeoutMs);
  };
  try {
    arm();
    for await (const part of body) {
      arm();
      buf += decoder.decode(part, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        const json = JSON.parse(data);
        if (json.error) throw new Error(json.error.message || 'provider stream error');
        yield json;
      }
    }
    throw new Error('provider stream ended early');
  } finally {
    clearTimeout(timer);
  }
}

async function attempt(step, body, stream, clientSignal) {
  const p = providers[step.provider];
  const abort = new AbortController();
  const signal = clientSignal ? AbortSignal.any([abort.signal, clientSignal]) : abort.signal;
  const timer = setTimeout(() => abort.abort(new Error('timeout')), config.timeoutMs);
  const started = performance.now();
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
      body: JSON.stringify({
        ...adaptBody(step.provider, body),
        model: step.model,
        stream,
        stream_options: stream ? { include_usage: true } : undefined, // providers reject it otherwise
      }),
      signal,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new GatewayError(res.status, `${step.provider} returned ${res.status}: ${detail}`, 'provider_error');
    }
    if (!stream) {
      const json = await res.json();
      return { json, upstreamMs: performance.now() - started };
    }
    // Wait for the first chunk so that a failure here can still fall back invisibly.
    const iterator = sse(res.body, abort);
    const first = await iterator.next();
    if (first.done) throw new Error('empty stream');
    return { iterator, first: first.value, upstreamMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tries each step of the plan. `chaos` marks one provider as failing for this request only,
 * so it never trips the shared breaker.
 */
export async function execute(steps, body, { stream = false, chaos = null, signal } = {}) {
  if (!steps.length) throw new GatewayError(503, 'No LLM provider is configured', 'no_provider');
  const path = [];
  let last;
  for (const step of steps) {
    if (chaos === step.provider) {
      path.push({ provider: step.provider, error: 'chaos: simulated failure' });
      last = new GatewayError(503, 'simulated provider failure', 'provider_error');
      continue;
    }
    if (!breakerAllows(step.provider)) {
      path.push({ provider: step.provider, error: 'circuit open' });
      continue;
    }
    for (let i = 0; i <= config.retries; i++) {
      try {
        const out = await attempt(step, body, stream, signal);
        breakerSuccess(step.provider);
        const prev = latency.get(step.provider);
        latency.set(step.provider, prev ? prev * 0.8 + out.upstreamMs * 0.2 : out.upstreamMs);
        return { ...out, step, path, fallback: path.some((x) => x.provider !== step.provider) };
      } catch (err) {
        if (signal?.aborted) {
          breaker(step.provider).probing = false;
          throw new GatewayError(499, 'client closed request', 'client_closed');
        }
        last = err;
        const status = err.status || 503;
        path.push({ provider: step.provider, error: String(err.message).slice(0, 200) });
        // A plain 4xx is about this request, not provider health.
        if (retryable(status) || status === 401 || status === 403) breakerFailure(step.provider);
        else breaker(step.provider).probing = false;
        if (!retryable(status) || i === config.retries || breaker(step.provider).state === 'open') break;
        await sleep(150 * 2 ** i + Math.random() * 100);
      }
    }
  }
  const status = last?.status === 400 ? 400 : last?.status === 429 ? 429 : 503;
  const err = new GatewayError(status, `All providers failed. ${path.map((p) => `${p.provider}: ${p.error}`).join(' | ')}`, 'providers_unavailable');
  err.path = path;
  throw err;
}
