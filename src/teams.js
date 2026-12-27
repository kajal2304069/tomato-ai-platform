import { createHash, randomBytes } from 'node:crypto';
import { q, one } from './db.js';

export const sha = (s) => createHash('sha256').update(s).digest('hex');
const cache = new Map(); // short TTL keeps Postgres off the hot path

export const forgetKeys = () => cache.clear();

export async function authenticate(header) {
  const key = /^Bearer\s+(\S+)$/i.exec(header || '')?.[1];
  if (!key) return null;
  const hash = sha(key);
  const hit = cache.get(hash);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await one(
    `SELECT k.id AS key_id, t.* FROM api_keys k JOIN teams t ON t.id=k.team_id WHERE k.hash=$1 AND NOT k.revoked`,
    [hash],
  );
  if (value) {
    if (cache.size > 5000) cache.clear();
    cache.set(hash, { value, until: Date.now() + 3000 });
  }
  return value;
}

export async function createKey(teamId) {
  const key = `tom_${randomBytes(24).toString('base64url')}`;
  await q('INSERT INTO api_keys (team_id,hash,prefix) VALUES ($1,$2,$3)', [teamId, sha(key), key.slice(0, 9)]);
  return key;
}

export async function createTeam(t) {
  return one(
    `INSERT INTO teams (name,rpm,budget_inr,budget_tokens,blocked_topics,policy)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [t.name, t.rpm ?? 60, t.budget_inr ?? 500, t.budget_tokens ?? 2000000, JSON.stringify(t.blocked_topics ?? []), t.policy ?? 'cheapest'],
  );
}
