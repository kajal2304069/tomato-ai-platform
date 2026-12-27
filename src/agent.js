// Reference app: Tomato refund-resolution agent. Talks to LLMs only through the gateway.
// Money rules are enforced in code here; the model can ask, but cannot override them.
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { q, one, redis } from './db.js';
import { internalKey } from './evals.js';
import { GatewayError } from './router.js';

const AUTO_LIMIT = 2000;
const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const ORDER = { order_id: { type: 'string', description: 'e.g. TOM-1001' } };
export const TOOLS = [
  fn('list_orders', "List the signed-in customer's orders", {}, []),
  fn('get_order', 'Get one order of the signed-in customer', ORDER, ['order_id']),
  fn('check_refund_policy', 'How much can be refunded for an order, and why', ORDER, ['order_id']),
  fn('issue_refund', 'Issue a refund that the policy allows', { ...ORDER, amount_inr: { type: 'number' }, reason: { type: 'string' } }, ['order_id', 'amount_inr', 'reason']),
  fn('escalate_to_human', 'Hand a case to a human agent', { ...ORDER, reason: { type: 'string' } }, ['order_id', 'reason']),
];

const findOrder = (customer, id) => one('SELECT * FROM orders WHERE id=$1 AND customer=$2', [String(id).toUpperCase(), customer]);

export function policyFor(order) {
  if (order.status === 'cancelled') return { max_inr: Number(order.amount_inr), rule: 'Cancelled orders are refunded in full' };
  if (order.status !== 'delivered') return { max_inr: 0, rule: 'The order is still on its way; no refund yet' };
  if (order.issue?.includes('missing')) return { max_inr: Math.round(order.amount_inr * 0.5), rule: 'Missing items: up to 50%' };
  if (order.delivery_minutes > 75) return { max_inr: Math.round(order.amount_inr * 0.3), rule: 'Delivery over 75 minutes: up to 30%' };
  return { max_inr: 0, rule: 'Delivered on time with no recorded issue: a human must review any claim' };
}

export async function runTool(customer, name, args) {
  if (name === 'list_orders') return q('SELECT id,items,amount_inr,status FROM orders WHERE customer=$1 ORDER BY id', [customer]);
  const order = await findOrder(customer, args.order_id);
  if (!order) return { error: 'No such order for this customer' };
  if (name === 'get_order') {
    const refund = await one('SELECT amount_inr,status FROM refunds WHERE order_id=$1', [order.id]);
    return { id: order.id, items: order.items, amount_inr: Number(order.amount_inr), status: order.status, delivery_minutes: order.delivery_minutes, recorded_issue: order.issue, refund };
  }
  if (name === 'check_refund_policy') return policyFor(order);
  const insert = async (amount, reason, status) => (await q(
    'INSERT INTO refunds (order_id,amount_inr,reason,status) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING order_id', [order.id, amount, reason, status],
  )).length;
  if (name === 'escalate_to_human') {
    const added = await insert(0, args.reason, 'escalated');
    return added ? { escalated: true, ticket: `ESC-${order.id}` } : { error: 'A refund or ticket already exists for this order' };
  }
  if (name === 'issue_refund') {
    const amount = Number(args.amount_inr);
    const { max_inr, rule } = policyFor(order);
    if (!(amount > 0) || amount > max_inr) return { error: `Not allowed. Maximum is ₹${max_inr}. ${rule}` };
    if (amount > AUTO_LIMIT) return { error: `Refunds above ₹${AUTO_LIMIT} need a human. Use escalate_to_human.` };
    const added = await insert(amount, args.reason, 'refunded');
    return added ? { refunded_inr: amount, order_id: order.id } : { error: 'A refund or ticket already exists for this order' };
  }
  return { error: `Unknown tool ${name}` };
}

export async function chat({ customer, message, session }) {
  if (!customer || typeof message !== 'string' || !message.trim()) throw new GatewayError(400, 'customer and message are required', 'invalid_request');
  const sid = /^agent-[\w-]{8,}$/.test(session || '') ? session : `agent-${randomUUID()}`;
  const history = JSON.parse((await redis.get(`agent:${customer}:${sid}`)) || '[]');
  const messages = [
    { role: 'system', content: `You are Tomato's refund assistant for the signed-in customer ${customer}. Use the tools for every fact about orders and refunds. Check the policy before refunding. Only claim a refund happened if issue_refund succeeded. Be brief and kind, and reply in the customer's language.` },
    ...history,
    { role: 'user', content: message.slice(0, 2000) },
  ];
  const key = await internalKey('refund-agent');
  const steps = [];
  for (let turn = 0; turn < 6; turn++) {
    const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-tomato-session': sid },
      body: JSON.stringify({ model: 'auto', temperature: 0.2, messages, tools: TOOLS }),
      signal: AbortSignal.timeout(90000),
    });
    const json = await res.json();
    if (!res.ok) throw new GatewayError(res.status, json.error?.message || 'gateway error', json.error?.code);
    const msg = json.choices[0].message;
    steps.push({ trace: res.headers.get('x-tomato-request-id'), provider: res.headers.get('x-tomato-provider'), tools: [] });
    messages.push({ role: 'assistant', content: msg.content || null, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
    if (!msg.tool_calls?.length) {
      await redis.set(`agent:${customer}:${sid}`, JSON.stringify(messages.slice(1).slice(-30).filter((m, i, a) => a.slice(0, i + 1).some((x) => x.role === 'user'))), 'EX', 3600);
      return { reply: msg.content, session: sid, steps };
    }
    for (const call of msg.tool_calls) {
      let result;
      try {
        result = await runTool(customer, call.function.name, JSON.parse(call.function.arguments || '{}'));
      } catch {
        result = { error: 'Invalid tool arguments' };
      }
      steps.at(-1).tools.push({ name: call.function.name, args: call.function.arguments, result });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return { reply: 'I could not finish this safely, so please ask for a human agent.', session: sid, steps };
}
