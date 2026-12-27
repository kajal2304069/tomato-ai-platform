# Tomato AI Platform

An OpenAI-compatible LLM gateway with routing, fallback, budgets, semantic cache, guardrails, a prompt registry, evals, tracing and a refund agent that runs on it.

## Architecture

```
product teams / refund agent
        | POST /v1/chat/completions
   [ gateway ] --- Redis (rate limits, budgets) --- Postgres + pgvector (keys, cache, prompts)
        |  \
        |   `--XADD--> Redis Stream --> [ trace worker ] --> Postgres (traces)
   Groq / Gemini
   [ control plane + admin UI ]      [ eval runner ] <-- Redis queue
```

One codebase; `ROLE` = `gateway`, `control`, `worker`, `evals` or `all`.

## Run

```bash
cp .env.example .env      # fill ADMIN_TOKEN, GROQ_API_KEY, GEMINI_API_KEY
docker compose up --build # UI on :3000, gateway on :8080
```

Without Docker: run Postgres (with pgvector) and Redis, then `npm install && npm start` (UI and gateway on :8080).

**Render:** New > Blueprint > pick this repo, enter the two provider keys. Your admin token is under the service's Environment tab. Free-plan limits: the service sleeps after 15 idle minutes, free Postgres expires after 30 days, and free Key Value is in memory only (budget counters rebuild from traces; cache hit-rate counters reset).

## Contract

```bash
curl $URL/api/eval/providers
KEY=$(curl -s -X POST $URL/api/eval/team -d '{"rpm":60}' | jq -r .api_key)
curl -i $URL/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","messages":[{"role":"user","content":"hello"}]}'
```

Test hooks and the chaos header work only with `EVAL_HOOKS=1`. The team hook is unauthenticated by contract, so anyone with the URL can spend your provider quota while it is on. Turn it off after judging.

Extra request headers: `x-tomato-route` (named route), `x-tomato-cache: off`, `x-tomato-no-fallback: 1`, `x-tomato-session`. Registry prompts: add `"tomato_prompt": {"name": "...", "variables": {...}}` to the body.

## Features

| Item | Where |
|---|---|
| M1 streaming, tool calls, per-team keys | `src/gateway.js` |
| M2 policies, retries, backoff, timeouts, fallback, breaker | `src/router.js` |
| M3 rpm per key, monthly ₹ and token budgets | `src/limits.js` |
| M4 semantic cache | `src/cache.js` |
| M5 PII redaction, blocked topics, schema repair | `src/guardrails.js` |
| M6 prompts and evals | `src/evals.js`, `src/control.js` |
| M7 async traces and dashboard | `src/trace.js` |
| M8 refund agent | `src/agent.js` |
| G1 admin UI, G3 shadow report | `public/`, Shadow page |
| Bonus: MCP server, A/B routing, Hindi PII | `src/mcp.js`, team settings, `src/guardrails.js` |

MCP: `POST $URL/mcp` with `Authorization: Bearer $ADMIN_TOKEN`; tools `spend_by_team`, `usage_summary`, `provider_health`.

## Tests

`npm test` needs local Postgres (database `tomato_test`, **its public schema is dropped**) and Redis (database 5 is flushed). 12 integration tests run against a fake provider.

## Load test (G2)

`npm run loadtest`: 50 concurrent streams, 500 requests per path, fake provider with 200 ms delay, cache off, gateway and trace worker as separate processes, all on one 2-vCPU machine. Overhead = gateway time to first token minus direct.

| Run | p50 overhead | p95 overhead | Failures |
|---|---|---|---|
| 1 | 27.8 ms | 35.7 ms | 0 |
| 2 | 28.1 ms | 43.2 ms | 0 |
| 3 | 28.3 ms | 39.6 ms | 0 |

With all roles in one process, p95 was 62-130 ms, so the free single-service deployment will not meet the 50 ms target under this load. These numbers exclude the embedding call made on a semantic-cache miss.

## Known limits

- Circuit breaker and latency history are per gateway instance.
- Blocked topics are keyword based; indirect phrasing can get through.
- PII detection is pattern based. Names and addresses are not detected. Model output is redacted in logs, not in the reply.
- Semantic cache needs the Gemini key for embeddings; without it only exact matches hit. Tune the 0.95 threshold on real traffic.
- A cache miss adds an embedding call before the provider call.
- Prices are in `src/providers.js` (override with `PRICES_JSON`); the USD to INR rate is an assumption (`USD_INR`). Gemini 3.8 Flash prices change on 1 January 2027.
