// A stand-in OpenAI-compatible provider so tests and load tests need no real keys or money.
import http from 'node:http';

export function fakeLlm(port, name, { delayMs = 0 } = {}) {
  const state = { requests: [], fail: 0, content: null };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    const json = (status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.url.endsWith('/embeddings')) {
      // bag-of-words vector: near-identical sentences end up close together
      const v = new Array(768).fill(0);
      for (const w of body.input.toLowerCase().match(/[a-z0-9]+/g) || []) {
        if (['the', 'a', 'an', 'please'].includes(w)) continue;
        let h = 0;
        for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) % 768;
        v[h] += 1;
      }
      return json(200, { data: [{ embedding: v }] });
    }
    state.requests.push(body);
    if (state.fail) return json(state.fail, { error: { message: 'induced failure' } });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const last = body.messages.at(-1);
    const wantsTool = body.tools && last.role !== 'tool';
    const content = wantsTool ? null : typeof state.content === 'function' ? state.content(body) : state.content ?? `Answer from ${name}: all good here.`;
    const tool_calls = wantsTool ? [{ id: 'call_1', type: 'function', function: { name: body.tools[0].function.name, arguments: '{}' } }] : undefined;
    const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
    const finish = wantsTool ? 'tool_calls' : 'stop';
    if (!body.stream) {
      return json(200, { id: 'x', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content, ...(tool_calls && { tool_calls }) }, finish_reason: finish }], usage });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (wantsTool) chunk({ tool_calls: [{ index: 0, ...tool_calls[0] }] });
    else for (const part of content.match(/[\s\S]{1,6}/g)) chunk({ content: part });
    chunk({}, finish);
    res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  return new Promise((r) => server.listen(port, () => r({ state, close: () => { server.closeAllConnections(); server.close(); } })));
}
