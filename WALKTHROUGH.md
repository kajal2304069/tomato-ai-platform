# Walkthrough answers (read the code alongside)

## Where does the hot path end?
In `chatCompletions` (`src/gateway.js`): authenticate, rate limit, redact, topic check, budget reserve, cache lookup, provider call, settle usage, send reply (for streams, `[DONE]`). After that nothing the user waits for happens. `finish()` does an XADD that is not awaited; the trace insert, cache store and shadow call run later.

## How does the circuit breaker open and close?
`src/router.js`. Each provider starts **closed**. 5 consecutive retryable failures (429, 5xx, timeout) or auth failures make it **open**, and it is skipped. After 30 s it is **half open** and lets one probe through. Success closes it; failure opens it again. The chaos header fails a provider for one request only and never changes the breaker.

## How do you stop the cache serving a wrong answer?
`src/cache.js`. (1) Tool calls, redacted input, high temperature and live-data questions are never cached. (2) Entries are separated by team, and system prompt, history, model and parameters must match. (3) Numbers, IDs, negations and opposite words must match. (4) Only then does similarity above the threshold count. This lowers the risk; it cannot remove it. A swapped name or city with high similarity could still hit, so raise the threshold or turn caching off for such routes.

## What breaks first at 10x traffic?
1. Provider rate limits, especially on free tiers: more 429s, then 503 when both are exhausted.
2. The trace worker inserts one row at a time, so the Redis stream backs up and trims past 100,000 entries. Fix: batch inserts, more workers.
3. One Node process per gateway uses one CPU core. Fix: more replicas; limits and budgets already live in Redis, but breaker state should move there too.
4. Semantic lookup scans a team's entries with no vector index. Fix: HNSW index or a dedicated vector store.
