// One codebase, several services. ROLE = all | gateway | control | worker | evals
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { config } from './config.js';
import { migrate, pool, redis, one } from './db.js';
import { chatCompletions, listModels } from './gateway.js';
import { admin, evalHooks, isAdmin } from './control.js';
import { startTraceWorker } from './trace.js';
import { startEvalWorker } from './evals.js';
import { chat } from './agent.js';
import { mcp } from './mcp.js';
import { authenticate } from './teams.js';
import { readJson, send, sendError } from './http.js';
import { GatewayError } from './router.js';

const STATIC = { '/': ['index.html', 'text/html'], '/app.css': ['app.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'] };

async function proxy(req, res) {
  const upstream = http.request(new URL(req.url, config.gatewayUrl), { method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  upstream.on('error', () => send(res, 502, { error: { message: 'Gateway unreachable', code: 'bad_gateway' } }));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

export async function start(role = config.role, port = config.port) {
  await migrate();
  const stops = [];
  if (role === 'all' || role === 'worker') stops.push(await startTraceWorker());
  if (role === 'all' || role === 'evals') stops.push(await startEvalWorker());
  const data = role === 'all' || role === 'gateway';
  const control = role === 'all' || role === 'control';

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const path = url.pathname;
      if (path === '/healthz') {
        await Promise.all([redis.ping(), one('SELECT 1')]);
        return send(res, 200, { ok: true, role });
      }
      if (data && path === '/v1/chat/completions' && req.method === 'POST') return await chatCompletions(req, res);
      if (data && path === '/v1/models' && req.method === 'GET') {
        if (!(await authenticate(req.headers.authorization))) throw new GatewayError(401, 'Missing or invalid API key', 'invalid_api_key', 'authentication_error');
        return listModels(res);
      }
      // Split deployment: the admin UI's playground reaches the gateway through the control plane.
      if (role === 'control' && path.startsWith('/v1/')) return await proxy(req, res);
      if (control) {
        if (path.startsWith('/api/eval/') && (await evalHooks(req, res, path))) return;
        if (path.startsWith('/api/admin/')) return await admin(req, res, url);
        if ((path === '/mcp' || path === '/api/agent/chat') && req.method === 'POST') {
          if (!isAdmin(req)) throw new GatewayError(401, 'Admin token required', 'unauthorized', 'authentication_error');
          if (path === '/mcp') return await mcp(req, res);
          return send(res, 200, await chat(await readJson(req)));
        }
        if (STATIC[path] && req.method === 'GET') {
          const [file, type] = STATIC[path];
          res.writeHead(200, {
            'content-type': `${type}; charset=utf-8`, 'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
          });
          return res.end(await readFile(new URL(`../public/${file}`, import.meta.url)));
        }
      }
      send(res, 404, { error: { message: 'Not found', code: 'not_found', type: 'invalid_request_error' } });
    } catch (err) {
      sendError(res, err);
    }
  });
  await new Promise((r) => server.listen(port, r));
  console.log(`tomato ${role} on :${port}`);
  return {
    server,
    async close() {
      stops.forEach((s) => s());
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await pool.end();
      redis.disconnect();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!config.adminToken) console.warn('ADMIN_TOKEN is not set: the admin UI will reject every login.');
  const app = await start();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.close().then(() => process.exit(0)));
}
