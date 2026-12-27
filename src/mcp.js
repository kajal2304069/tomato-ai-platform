// Bonus: MCP server (Streamable HTTP, JSON responses) over the platform. POST /mcp
import { q } from './db.js';
import { readJson, send } from './http.js';
import { breakerSnapshot } from './router.js';

const DAY = { type: 'string', enum: ['today', 'yesterday', 'last_7_days'], description: 'IST calendar days' };
const RANGE = {
  today: ["date_trunc('day', now() at time zone 'Asia/Kolkata')", "now() at time zone 'Asia/Kolkata'"],
  yesterday: ["date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '1 day'", "date_trunc('day', now() at time zone 'Asia/Kolkata')"],
  last_7_days: ["date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '6 days'", "now() at time zone 'Asia/Kolkata'"],
};

const TOOLS = [
  { name: 'spend_by_team', description: 'Which teams spent the most (₹) in a period', inputSchema: { type: 'object', properties: { period: DAY }, required: ['period'] } },
  { name: 'usage_summary', description: 'Requests, errors, p95 latency, cache hits and fallbacks', inputSchema: { type: 'object', properties: { period: DAY }, required: ['period'] } },
  { name: 'provider_health', description: 'Circuit breaker state per provider', inputSchema: { type: 'object', properties: {} } },
];

async function call(name, args) {
  if (name === 'provider_health') return breakerSnapshot();
  const range = RANGE[args.period];
  if (!range) throw new Error('period must be today, yesterday or last_7_days');
  const where = `(tr.at at time zone 'Asia/Kolkata') >= ${range[0]} AND (tr.at at time zone 'Asia/Kolkata') < ${range[1]}`;
  if (name === 'spend_by_team') {
    return q(`SELECT t.name AS team, round(sum(tr.cost_inr),4) AS spend_inr, count(*) AS requests FROM traces tr JOIN teams t ON t.id=tr.team_id WHERE ${where} GROUP BY t.id ORDER BY 2 DESC LIMIT 10`);
  }
  if (name === 'usage_summary') {
    return q(`SELECT count(*) requests, count(*) FILTER (WHERE status>=500) errors, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) p95_ms, count(cache_hit) cache_hits, count(*) FILTER (WHERE fallback) fallbacks FROM traces tr WHERE ${where}`);
  }
  throw new Error('Unknown tool');
}

export async function mcp(req, res) {
  const msg = await readJson(req);
  if (msg.id === undefined) { res.writeHead(202); return res.end(); }
  const reply = (result) => send(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    return reply({ protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tomato-ai-platform', version: '1.0.0' } });
  }
  if (msg.method === 'ping') return reply({});
  if (msg.method === 'tools/list') return reply({ tools: TOOLS });
  if (msg.method === 'tools/call') {
    try {
      const out = await call(msg.params?.name, msg.params?.arguments || {});
      return reply({ content: [{ type: 'text', text: JSON.stringify(out) }] });
    } catch (e) {
      return reply({ content: [{ type: 'text', text: e.message }], isError: true });
    }
  }
  send(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
}
