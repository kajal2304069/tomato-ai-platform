import { config } from './config.js';
import { GatewayError } from './router.js';

export async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > config.maxBodyBytes) throw new GatewayError(413, 'Request body too large', 'too_large', 'invalid_request_error');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (v && typeof v === 'object') return v;
  } catch {}
  throw new GatewayError(400, 'Body must be a JSON object', 'invalid_json', 'invalid_request_error');
}

export function send(res, status, body, headers = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function sendError(res, err) {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  send(res, status, { error: { message: status === 500 ? 'Internal error' : err.message, type: err.type || 'api_error', code: err.code || 'internal_error' } }, err.headers);
}
