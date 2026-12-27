import pg from 'pg';
import Redis from 'ioredis';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
export const q = async (text, params) => (await pool.query(text, params)).rows;
export const one = async (text, params) => (await q(text, params))[0] || null;

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableAutoPipelining: true });
redis.on('error', (e) => console.error('redis:', e.message));

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS teams (
  id serial PRIMARY KEY, name text NOT NULL, rpm int NOT NULL DEFAULT 60,
  budget_inr numeric NOT NULL DEFAULT 500, budget_tokens bigint NOT NULL DEFAULT 2000000,
  blocked_topics jsonb NOT NULL DEFAULT '[]', policy text NOT NULL DEFAULT 'cheapest',
  routes jsonb NOT NULL DEFAULT '{}', cache_threshold real NOT NULL DEFAULT 0.95, cache_ttl int NOT NULL DEFAULT 3600,
  shadow jsonb, ab jsonb, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS api_keys (
  id serial PRIMARY KEY, team_id int NOT NULL REFERENCES teams ON DELETE CASCADE,
  hash text UNIQUE NOT NULL, prefix text NOT NULL, revoked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS traces (
  id text PRIMARY KEY, at timestamptz NOT NULL, team_id int, key_id int, session text, route text,
  provider text, model text, status int, prompt_tokens int, completion_tokens int, cost_inr numeric,
  latency_ms real, overhead_ms real, cache_hit text, fallback boolean, stream boolean, variant text,
  error text, detail jsonb);
CREATE INDEX IF NOT EXISTS traces_at ON traces (at DESC);
CREATE INDEX IF NOT EXISTS traces_team ON traces (team_id, at DESC);
CREATE TABLE IF NOT EXISTS cache (
  id bigserial PRIMARY KEY, team_id int NOT NULL REFERENCES teams ON DELETE CASCADE,
  scope text NOT NULL, exact text NOT NULL, guard text NOT NULL, embedding vector(768),
  response jsonb NOT NULL, expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS cache_scope ON cache (team_id, scope);
CREATE TABLE IF NOT EXISTS prompts (
  name text NOT NULL, version int NOT NULL, template text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (name, version));
CREATE TABLE IF NOT EXISTS prompt_live (name text PRIMARY KEY, version int NOT NULL, promoted_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS datasets (name text PRIMARY KEY, items jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS eval_runs (
  id serial PRIMARY KEY, prompt text NOT NULL, dataset text NOT NULL, versions jsonb NOT NULL, models jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued', results jsonb, error text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS shadow_results (
  id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), team_id int REFERENCES teams ON DELETE CASCADE,
  primary_model text, candidate_model text, primary_ms real, candidate_ms real, primary_cost numeric,
  candidate_cost numeric, similarity real, question text, primary_answer text, candidate_answer text, error text);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, customer text NOT NULL, items text NOT NULL, amount_inr numeric NOT NULL,
  status text NOT NULL, placed_at timestamptz NOT NULL, delivery_minutes int, issue text);
CREATE TABLE IF NOT EXISTS refunds (
  order_id text PRIMARY KEY REFERENCES orders, amount_inr numeric NOT NULL, reason text, status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
`;

const ORDERS = [
  ['TOM-1001', 'Asha', 'Paneer biryani, raita', 420, 'delivered', 95, 'arrived very late'],
  ['TOM-1002', 'Asha', 'Margherita pizza', 299, 'delivered', 32, null],
  ['TOM-1003', 'Ravi', 'Family feast combo', 3400, 'delivered', 50, 'missing items'],
  ['TOM-1004', 'Ravi', 'Masala dosa x2', 260, 'cancelled', null, 'restaurant cancelled'],
  ['TOM-1005', 'Meena', 'Veg thali', 180, 'out_for_delivery', null, null],
];

export async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727272)');
    await client.query(SCHEMA);
    for (const [id, customer, items, amount, status, mins, issue] of ORDERS) {
      await client.query(
        `INSERT INTO orders VALUES ($1,$2,$3,$4,$5,now() - interval '3 hours',$6,$7) ON CONFLICT DO NOTHING`,
        [id, customer, items, amount, status, mins, issue],
      );
    }
    await client.query(
      `INSERT INTO prompts (name,version,template) VALUES
       ('ticket-triage',1,'Classify this support message as one word: refund, delivery or other. Message: {{message}}'),
       ('ticket-triage',2,'You triage Tomato food-delivery tickets. Reply with exactly one lowercase word: refund (wants money back), delivery (asks about an order in transit) or other. Message: {{message}}')
       ON CONFLICT DO NOTHING`,
    );
    await client.query(`INSERT INTO prompt_live (name,version) VALUES ('ticket-triage',1) ON CONFLICT DO NOTHING`);
    await client.query(`INSERT INTO datasets VALUES ('triage-basic',$1) ON CONFLICT DO NOTHING`, [
      JSON.stringify([
        { variables: { message: 'I want my money back, the food was cold' }, expected: 'refund' },
        { variables: { message: 'Where is my rider? It has been an hour' }, expected: 'delivery' },
        { variables: { message: 'How do I change my profile photo?' }, expected: 'other' },
        { variables: { message: 'Half my order is missing, return the amount' }, expected: 'refund' },
        { variables: { message: 'Can you tell the driver to use the back gate?' }, expected: 'delivery' },
      ]),
    ]);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727272)');
    client.release();
  }
}
