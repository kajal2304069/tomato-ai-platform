const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Every interpolated value is escaped unless it is itself the result of h``.
class Html { constructor(s) { this.s = s; } toString() { return this.s; } }
const h = (parts, ...vals) => new Html(parts.reduce((out, p, i) => out + p + (i < vals.length ? [vals[i]].flat().map((v) => (v instanceof Html ? v.s : esc(v))).join('') : ''), ''));

let token = sessionStorage.getItem('admin') || '';
let timer;
let meta;

const toast = (msg) => {
  const el = document.createElement('div');
  el.textContent = msg;
  $('#toast').replaceChildren(el);
  setTimeout(() => el.remove(), 4500);
};

async function api(path, method = 'GET', body) {
  const res = await fetch(path.startsWith('/api') || path === '/mcp' ? path : `/api/admin${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && token) { logout(); }
  if (!res.ok) throw new Error(json.error?.message || `Request failed (${res.status})`);
  return json;
}

const inr = (v) => `₹${Number(v || 0).toFixed(Number(v) < 1 ? 4 : 2)}`;
const ms = (v) => (v == null ? '–' : `${Math.round(v)} ms`);
const pct = (v) => `${Math.round((v || 0) * 100)}%`;
const time = (v) => new Date(v).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'medium' });
const stat = (value, label) => h`<div class="card stat"><b>${value}</b><span>${label}</span></div>`;
const table = (heads, rows, empty = 'Nothing here yet.') => (rows.length
  ? h`<div class="scroll"><table><thead><tr>${heads.map((x) => h`<th>${x}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>`
  : h`<div class="empty">${empty}</div>`);
const head = (title, sub, extra = '') => h`<div class="head"><div><h1>${title}</h1><p class="sub">${sub}</p></div>${extra}</div>`;
const options = (list, sel) => list.map((v) => h`<option value="${v}" ${v === sel ? new Html('selected') : ''}>${v}</option>`);
const statusBadge = (s) => h`<span class="badge ${s < 400 ? 'ok' : s < 500 ? 'warn' : 'bad'}">${s}</span>`;
const paint = (html) => { $('main').innerHTML = html.toString(); };
const formData = (f) => Object.fromEntries(new FormData(f));
const on = (sel, event, fn) => document.querySelectorAll(sel).forEach((el) => el.addEventListener(event, async (e) => {
  e.preventDefault();
  const btn = e.submitter || (el.tagName === 'BUTTON' ? el : null);
  if (btn) btn.disabled = true;
  try { await fn(el, e); } catch (err) { toast(err.message); } finally { if (btn) btn.disabled = false; }
}));

// ---------- Dashboard ----------
async function dashboard(hours = 24) {
  const d = await api(`/dashboard?hours=${hours}`);
  const t = d.totals;
  const max = Math.max(1, ...d.series.map((s) => s.requests));
  const maxSpend = Math.max(1e-9, ...d.byTeam.map((s) => s.spend));
  paint(h`${head('Dashboard', 'Traffic, latency and spend across all teams', h`<select id="range" style="width:auto">${[[1, 'Last hour'], [24, 'Last 24 hours'], [168, 'Last 7 days'], [720, 'Last 30 days']].map(([v, l]) => h`<option value="${v}" ${v === hours ? new Html('selected') : ''}>${l}</option>`)}</select>`)}
  <div class="stats">${stat(t.requests, 'Requests')}${stat(pct(t.requests ? t.errors / t.requests : 0), 'Error rate (5xx)')}${stat(ms(t.p50), 'p50 latency')}${stat(ms(t.p95), 'p95 latency')}${stat(inr(t.spend), 'Spend')}${stat(pct(d.cache.hit_rate), 'Cache hit rate (all time)')}${stat(t.fallbacks, 'Fallbacks')}${stat(ms(t.overhead_p95), 'Gateway overhead p95')}</div>
  <div class="card mb"><h2>Requests over time</h2>${d.series.length ? h`<div class="bars">${d.series.map((s) => h`<div style="height:${(s.requests / max) * 100}%" title="${time(s.bucket)}: ${s.requests} requests, ${s.errors} errors"></div>`)}</div>` : h`<div class="empty">No traffic in this period. Try the Playground.</div>`}</div>
  <div class="grid">
    <div class="card"><h2>Spend by team</h2>${table(['Team', 'Spend', '', 'Requests'], d.byTeam.map((r) => h`<tr><td>${r.name}</td><td class="n">${inr(r.spend)}</td><td><div class="meter"><i style="width:${(r.spend / maxSpend) * 100}%"></i></div></td><td class="n">${r.requests}</td></tr>`))}</div>
    <div class="card"><h2>Providers and circuit breakers</h2>${table(['Provider', 'Breaker', 'Requests', 'p95'], d.breakers.map((b) => { const s = d.byProvider.find((x) => x.provider === b.provider) || {}; return h`<tr><td>${b.provider}</td><td><span class="badge ${b.state === 'closed' ? 'ok' : b.state === 'open' ? 'bad' : 'warn'}">${b.state}</span></td><td class="n">${s.requests || 0}</td><td class="n">${ms(s.p95)}</td></tr>`; }), 'No provider key is configured.')}</div>
  </div>
  ${d.ab.length ? h`<div class="card"><h2>A/B routing</h2>${table(['Variant', 'Requests', 'Avg latency', 'Avg cost', 'Errors'], d.ab.map((a) => h`<tr><td>${a.variant}</td><td>${a.requests}</td><td>${ms(a.latency)}</td><td>${inr(a.cost)}</td><td>${a.errors}</td></tr>`))}</div>` : ''}`);
  on('#range', 'change', (el) => dashboard(Number(el.value)));
  timer = setTimeout(() => dashboard(hours).catch(() => {}), 10000);
}

// ---------- Teams ----------
const csv = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
async function teams(editing, newKey) {
  const list = await api('/teams');
  const e = list.find((t) => t.id === editing);
  const v = e || { name: '', rpm: 60, budget_inr: 500, budget_tokens: 2000000, blocked_topics: [], policy: 'cheapest', routes: {}, cache_threshold: 0.95, cache_ttl: 3600 };
  paint(h`${head('Teams and keys', 'Budgets, rate limits, routing and safety policy per team')}
  ${newKey ? h`<div class="keybox"><b>New API key. Copy it now, it will not be shown again.</b><br><code>${newKey}</code></div>` : ''}
  <form class="card mb" id="team"><h2>${e ? `Edit ${e.name}` : 'Create a team'}</h2><div class="fields">
    <div><label for="f1">Team name</label><input id="f1" name="name" required value="${v.name}"></div>
    <div><label for="f2">Requests per minute per key</label><input id="f2" name="rpm" type="number" min="0" value="${v.rpm}"></div>
    <div><label for="f3">Monthly budget (₹)</label><input id="f3" name="budget_inr" type="number" min="0" step="any" value="${Number(v.budget_inr)}"></div>
    <div><label for="f4">Monthly token budget</label><input id="f4" name="budget_tokens" type="number" min="0" value="${v.budget_tokens}"></div>
    <div><label for="f5">Default routing</label><select id="f5" name="policy">${options(meta.policies, v.policy)}</select></div>
    <div><label for="f6">Named routes (route=policy)</label><input id="f6" name="routes" placeholder="support=fastest, reports=quality" value="${Object.entries(v.routes || {}).map(([a, b]) => `${a}=${b}`).join(', ')}"></div>
    <div><label for="f7">Blocked topics</label><input id="f7" name="blocked_topics" placeholder="politics, medical" value="${v.blocked_topics.join(', ')}"></div>
    <div><label for="f8">Cache similarity threshold</label><input id="f8" name="cache_threshold" type="number" step="0.01" min="0.5" max="1" value="${v.cache_threshold}"></div>
    <div><label for="f9">Cache TTL (seconds)</label><input id="f9" name="cache_ttl" type="number" min="1" value="${v.cache_ttl}"></div>
    <div><label for="s1">Shadow model (candidate)</label><select id="s1" name="shadow_model"><option value="">Off</option>${options(meta.models, v.shadow?.model)}</select></div>
    <div><label for="s2">Shadow traffic %</label><input id="s2" name="shadow_percent" type="number" min="0" max="100" value="${v.shadow?.percent ?? 10}"></div>
    <div><label for="a1">A/B: model B</label><select id="a1" name="ab_model"><option value="">Off</option>${options(meta.models, v.ab?.model)}</select></div>
    <div><label for="a2">A/B traffic to B %</label><input id="a2" name="ab_percent" type="number" min="0" max="100" value="${v.ab?.percent ?? 50}"></div>
  </div><div class="row"><button>${e ? 'Save changes' : 'Create team and key'}</button>${e ? h`<button type="button" class="alt" id="cancel">Cancel</button>` : ''}</div></form>
  <div class="card">${table(['Team', 'Used this month', 'Limits', 'Cache', 'Keys', ''], list.map((t) => h`<tr>
    <td><b>${t.name}</b><br><span class="badge">${t.policy}</span></td>
    <td class="n">${inr(t.usage.inr)} / ₹${Number(t.budget_inr)}<div class="meter"><i style="width:${Math.min(100, (t.usage.inr / (t.budget_inr || 1)) * 100)}%"></i></div>${t.usage.tokens} tokens</td>
    <td class="n">${t.rpm} rpm</td><td class="n">${pct(t.cache.hit_rate)} hits</td>
    <td>${(t.keys || []).map((k) => h`<div class="row"><code>${k.prefix}…</code>${k.revoked ? h`<span class="badge bad">revoked</span>` : h`<button class="alt sm" data-revoke="${k.id}">Revoke</button>`}</div>`)}</td>
    <td><div class="row"><button class="alt sm" data-edit="${t.id}">Edit</button><button class="alt sm" data-key="${t.id}">New key</button></div></td></tr>`), 'Create your first team above.')}</div>`);
  on('#team', 'submit', async (f) => {
    const d = formData(f);
    const body = {
      name: d.name, rpm: d.rpm, budget_inr: d.budget_inr, budget_tokens: d.budget_tokens, policy: d.policy,
      routes: Object.fromEntries(csv(d.routes).map((x) => x.split('=').map((y) => y.trim()))), blocked_topics: csv(d.blocked_topics),
      cache_threshold: d.cache_threshold, cache_ttl: d.cache_ttl,
      shadow: d.shadow_model ? { model: d.shadow_model, percent: d.shadow_percent } : null,
      ab: d.ab_model ? { model: d.ab_model, percent: d.ab_percent } : null,
    };
    if (e) { await api(`/teams/${e.id}`, 'PATCH', body); toast('Saved. Active within 3 seconds.'); await teams(); } else await teams(undefined, (await api('/teams', 'POST', body)).api_key);
  });
  on('#cancel', 'click', () => teams());
  on('[data-edit]', 'click', async (b) => { await teams(Number(b.dataset.edit)); scrollTo({ top: 0, behavior: 'smooth' }); });
  on('[data-key]', 'click', async (b) => { await teams(undefined, (await api(`/teams/${b.dataset.key}/keys`, 'POST', {})).api_key); scrollTo(0, 0); });
  on('[data-revoke]', 'click', async (b) => { if (!confirm('Revoke this key? Apps using it will stop working.')) return; await api(`/keys/${b.dataset.revoke}`, 'DELETE'); await teams(); });
}

// ---------- Prompts ----------
async function prompts(draft) {
  const list = await api('/prompts');
  const names = [...new Set(list.map((p) => p.name))];
  paint(h`${head('Prompt registry', 'Versioned prompts. Promote a version and it goes live without a deploy.')}
  <form class="card mb" id="new"><h2>Save a new version</h2><div class="fields"><div><label for="n">Prompt name</label><input id="n" name="name" required value="${draft?.name || ''}"></div></div>
  <label for="t">Template (use {{variable}})</label><textarea id="t" name="template" required>${draft?.template || ''}</textarea><p><button>Save version</button></p></form>
  ${names.map((n) => h`<div class="card mb"><h2>${n}</h2>${table(['Version', 'Template', ''], list.filter((p) => p.name === n).map((p) => h`<tr><td class="n">v${p.version} ${p.live ? h`<span class="badge ok">live</span>` : ''}</td><td style="min-width:240px">${p.template}</td><td><div class="row">${p.live ? '' : h`<button class="sm" data-promote="${p.version}" data-name="${n}">Promote</button>`}<button class="alt sm" data-copy="${p.version}" data-name="${n}">Edit copy</button></div></td></tr>`))}</div>`)}`);
  on('#new', 'submit', async (f) => { const r = await api('/prompts', 'POST', formData(f)); toast(`Saved ${r.name} v${r.version}`); await prompts(); });
  on('[data-promote]', 'click', async (b) => { await api('/prompts/promote', 'POST', { name: b.dataset.name, version: Number(b.dataset.promote) }); toast('Promoted'); await prompts(); });
  on('[data-copy]', 'click', async (b) => { await prompts(list.find((p) => p.name === b.dataset.name && p.version === Number(b.dataset.copy))); scrollTo(0, 0); });
}

// ---------- Evals ----------
async function evals(open) {
  const [runs, sets, list] = await Promise.all([api('/evals'), api('/datasets'), api('/prompts')]);
  const names = [...new Set(list.map((p) => p.name))];
  const shown = runs.find((r) => r.id === open) || runs[0];
  const checks = (name, values, label = (v) => v, preset = 2) => h`<div class="checks">${values.map((v, i) => h`<label><input type="checkbox" name="${name}" value="${v}" ${i < preset ? new Html('checked') : ''}>${label(v)}</label>`)}</div>`;
  const versions = (n) => list.filter((p) => p.name === n).map((p) => p.version).reverse();
  paint(h`${head('Evals', 'Compare prompt versions and models on accuracy, latency and cost')}
  <form class="card mb" id="run"><h2>Start a comparison run</h2><div class="fields">
    <div><label for="p">Prompt</label><select id="p" name="prompt">${options(names, names[0])}</select></div>
    <div><label for="d">Dataset</label><select id="d" name="dataset">${options(sets.map((s) => s.name), sets[0]?.name)}</select></div></div>
    <label>Versions</label><div id="vers">${checks('versions', versions(names[0]), (v) => `v${v}`)}</div>
    <label>Models</label>${checks('models', meta.models)}
    <button>Run eval</button></form>
  <div class="card mb"><h2>Runs</h2>${table(['Run', 'Prompt', 'Dataset', 'Status', 'Started'], runs.map((r) => h`<tr class="click" data-run="${r.id}"><td>#${r.id}</td><td>${r.prompt}</td><td>${r.dataset}</td><td><span class="badge ${r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : 'warn'}">${r.status}</span> ${r.error}</td><td class="n">${time(r.created_at)}</td></tr>`))}</div>
  ${shown?.results ? h`<div class="card mb"><h2>Run #${shown.id} results</h2>${table(['Version', 'Model', 'Accuracy', 'Avg latency', 'Cost', 'Errors'], shown.results.map((r) => h`<tr><td>v${r.version}</td><td>${r.model}</td><td class="n"><b>${pct(r.accuracy)}</b></td><td class="n">${ms(r.latency_ms)}</td><td class="n">${inr(r.cost_inr)}</td><td>${r.errors}</td></tr>`))}
    ${shown.results.map((r) => h`<details><summary>v${r.version} · ${r.model}: each case</summary>${table(['Input', 'Expected', 'Output', 'Pass'], r.rows.map((x) => h`<tr><td>${Object.values(x.input).join(' | ')}</td><td>${x.expected}</td><td>${x.error || x.output}</td><td>${x.ok ? '✅' : '❌'}</td></tr>`))}</details>`)}</div>` : ''}
  <form class="card" id="ds"><h2>Add a dataset</h2><div class="fields"><div><label for="dn">Name</label><input id="dn" name="name" required></div></div>
    <label for="di">Items (JSON)</label><textarea id="di" name="items" required>[{"variables":{"message":"Refund my order"},"expected":"refund"}]</textarea><p><button class="alt">Save dataset</button></p></form>`);
  on('#p', 'change', (el) => { $('#vers').innerHTML = checks('versions', versions(el.value), (v) => `v${v}`).toString(); });
  on('#run', 'submit', async (f) => {
    const d = new FormData(f);
    const r = await api('/evals', 'POST', { prompt: d.get('prompt'), dataset: d.get('dataset'), versions: d.getAll('versions').map(Number), models: d.getAll('models') });
    await evals(r.id);
  });
  on('#ds', 'submit', async (f) => { const d = formData(f); await api('/datasets', 'POST', { name: d.name, items: JSON.parse(d.items) }); toast('Dataset saved'); await evals(open); });
  on('[data-run]', 'click', (el) => evals(Number(el.dataset.run)));
  if (runs.some((r) => ['queued', 'running'].includes(r.status))) {
    timer = setTimeout(function poll() {
      if (document.activeElement?.matches('input,textarea,select')) { timer = setTimeout(poll, 3000); return; }
      evals(shown?.id).catch(() => {});
    }, 3000);
  }
}

// ---------- Traces ----------
async function traces() {
  const rows = await api('/traces');
  paint(h`${head('Traces', 'Latest 100 requests. Select a row for details.', h`<button class="alt" id="refresh">Refresh</button>`)}
  <pre id="detail" class="mb" hidden></pre>
  <div class="card">${table(['Time', 'Team', 'Route', 'Provider / model', 'Status', 'Tokens', 'Cost', 'Latency', 'Flags'], rows.map((r, i) => h`<tr class="click" data-i="${i}">
    <td class="n">${time(r.at)}</td><td>${r.team}</td><td>${r.route}</td><td>${r.provider || '–'}<br><small>${r.model}</small></td><td>${statusBadge(r.status)}</td>
    <td class="n">${(r.prompt_tokens || 0) + (r.completion_tokens || 0)}</td><td class="n">${inr(r.cost_inr)}</td><td class="n">${ms(r.latency_ms)}</td>
    <td>${r.cache_hit ? h`<span class="badge ok">cache ${r.cache_hit}</span> ` : ''}${r.fallback ? h`<span class="badge warn">fallback</span> ` : ''}${r.detail?.redacted ? h`<span class="badge">PII redacted</span>` : ''}</td></tr>`), 'No requests yet.')}</div>`);
  on('#refresh', 'click', traces);
  on('[data-i]', 'click', (el) => { const d = $('#detail'); d.hidden = false; d.textContent = JSON.stringify(rows[el.dataset.i], null, 2); d.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });
}

// ---------- Playground ----------
async function playground() {
  paint(h`${head('Playground', 'Call the gateway exactly as a product team would')}
  <form class="card" id="pg"><div class="fields">
    <div><label for="k">Team API key</label><input id="k" name="key" type="password" required placeholder="tom_…" autocomplete="off"></div>
    <div><label for="m">Model</label><select id="m" name="model">${options(['auto', ...meta.models], 'auto')}</select></div>
    <div><label for="c">Chaos: fail a provider</label><select id="c" name="chaos"><option value="">None</option>${options(meta.providers, '')}</select></div></div>
    <label for="q">Message</label><textarea id="q" name="q" required>Explain in one line why my food delivery might be late. My phone is 98765 43210.</textarea>
    <p><button>Send (streaming)</button></p><pre id="out">The reply appears here.</pre><p id="info" class="sub"></p></form>`);
  on('#pg', 'submit', async (f) => {
    const d = formData(f);
    const out = $('#out');
    const started = performance.now();
    out.textContent = '';
    const res = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${d.key}`, 'content-type': 'application/json', ...(d.chaos ? { 'x-tomato-chaos': `fail-provider=${d.chaos}` } : {}) },
      body: JSON.stringify({ model: d.model, stream: true, messages: [{ role: 'user', content: d.q }] }),
    });
    if (!res.ok) { out.textContent = (await res.json()).error.message; return; }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
        const j = JSON.parse(line.slice(6));
        out.textContent += j.error?.message || j.choices?.[0]?.delta?.content || '';
      }
    }
    $('#info').textContent = `Provider: ${res.headers.get('x-tomato-provider')} · cache: ${res.headers.get('x-tomato-cache')} · fallback: ${res.headers.get('x-tomato-fallback') || 'false'} · ${Math.round(performance.now() - started)} ms`;
  });
}

// ---------- Refund agent ----------
let convo = { customer: 'Asha', session: null, log: [] };
async function agent() {
  const orders = await api('/orders');
  const customers = [...new Set(orders.map((o) => o.customer))];
  paint(h`${head('Refund agent', 'Reference app. Every LLM call goes through the gateway and is traced.', h`<button class="alt" id="reset">Reset refunds and chat</button>`)}
  <div class="grid"><div class="card"><label for="cu">Signed in as</label><select id="cu" class="mb">${options(customers, convo.customer)}</select>
    <div class="chat">${convo.log.length ? convo.log.map((m) => (m.role === 'tool' ? h`<div class="tool"><b>${m.name}</b>(${m.args}) → ${JSON.stringify(m.result)}</div>` : h`<div class="msg ${m.role === 'me' ? 'me' : ''}">${m.text}</div>`)) : h`<div class="empty">Try: “My order TOM-1001 was very late, I want a refund.”</div>`}</div>
    <form id="ask" class="row" style="flex-wrap:nowrap"><input name="message" aria-label="Message" placeholder="Type your message" required autocomplete="off"><button>Send</button></form></div>
  <div class="card"><h2>Mock orders database</h2>${table(['Order', 'Customer', 'Amount', 'Status', 'Refund'], orders.map((o) => h`<tr><td>${o.id}<br><small>${o.items}</small></td><td>${o.customer}</td><td class="n">₹${Number(o.amount_inr)}</td><td>${o.status}</td><td>${o.refund_status ? h`<span class="badge ok">${o.refund_status} ₹${Number(o.refunded)}</span>` : '–'}</td></tr>`))}
    ${convo.session ? h`<p><a href="#traces">View traces</a> for session <code>${convo.session}</code></p>` : ''}</div></div>`);
  const chatBox = $('.chat');
  chatBox.scrollTop = chatBox.scrollHeight;
  on('#cu', 'change', (el) => { convo = { customer: el.value, session: null, log: [] }; return agent(); });
  on('#reset', 'click', async () => { await api('/orders/reset', 'POST', {}); convo = { customer: convo.customer, session: null, log: [] }; await agent(); });
  on('#ask', 'submit', async (f) => {
    const { message } = formData(f);
    const mine = convo;
    mine.log.push({ role: 'me', text: message });
    chatBox.insertAdjacentHTML('beforeend', h`<div class="msg me">${message}</div><div class="msg">Checking…</div>`.toString());
    f.reset();
    chatBox.scrollTop = chatBox.scrollHeight;
    try {
      const r = await api('/api/agent/chat', 'POST', { customer: mine.customer, message, session: mine.session });
      mine.session = r.session;
      mine.log.push(...r.steps.flatMap((s) => s.tools.map((t) => ({ role: 'tool', ...t }))), { role: 'bot', text: r.reply });
    } catch (e) { mine.log.push({ role: 'bot', text: `Error: ${e.message}` }); }
    if (location.hash === '#agent') await agent();
  });
}

// ---------- Shadow ----------
async function shadow() {
  const d = await api('/shadow');
  paint(h`${head('Shadow traffic', 'A candidate model sees a copy of live requests. Users never see its answers. Turn it on in a team’s settings.')}
  <div class="card mb"><h2>Comparison report</h2>${table(['Primary', 'Candidate', 'Samples', 'Latency (primary / candidate)', 'Cost (primary / candidate)', 'Word overlap', 'Errors'], d.summary.map((s) => h`<tr><td>${s.primary_model}</td><td>${s.candidate_model}</td><td>${s.samples}</td><td class="n">${ms(s.primary_ms)} / ${ms(s.candidate_ms)}</td><td class="n">${inr(s.primary_cost)} / ${inr(s.candidate_cost)}</td><td>${s.similarity == null ? '–' : pct(s.similarity)}</td><td>${s.errors}</td></tr>`), 'No shadow samples yet.')}</div>
  <div class="card"><h2>Recent samples</h2>${table(['Question', 'Primary answer', 'Candidate answer'], d.rows.map((r) => h`<tr><td>${r.question}</td><td>${r.primary_answer}</td><td>${r.error || r.candidate_answer}</td></tr>`))}</div>`);
}

// ---------- Shell ----------
const PAGES = { dashboard: ['Dashboard', () => dashboard()], teams: ['Teams & keys', () => teams()], prompts: ['Prompts', () => prompts()], evals: ['Evals', () => evals()], traces: ['Traces', traces], playground: ['Playground', playground], agent: ['Refund agent', agent], shadow: ['Shadow', shadow] };

async function route() {
  clearTimeout(timer);
  if (!token) return login();
  const page = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : 'dashboard';
  try {
    meta ??= await api('/meta');
    $('#app').innerHTML = h`<div class="shell"><aside><div class="brand"><span class="dot"></span><em style="font-style:normal">Tomato AI</em></div>${Object.entries(PAGES).map(([k, [label]]) => h`<a href="#${k}" class="${k === page ? 'on' : ''}">${label}</a>`)}<button class="out sm">Sign out</button></aside><main><div class="empty">Loading…</div></main></div>`.toString();
    $('aside a.on').scrollIntoView({ block: 'nearest', inline: 'center' });
    on('.out', 'click', logout);
    await PAGES[page][1]();
  } catch (e) { toast(e.message); }
}

function logout() { token = ''; meta = undefined; convo = { customer: 'Asha', session: null, log: [] }; sessionStorage.removeItem('admin'); clearTimeout(timer); login(); }

function login() {
  $('#app').innerHTML = h`<div class="login"><form class="card"><div class="row mb"><span class="dot"></span><h1>Tomato AI Platform</h1></div><p class="sub mb">One LLM gateway for every product team.</p><label for="tk">Admin token</label><input id="tk" name="token" type="password" required><p style="margin-top:14px"><button style="width:100%">Sign in</button></p></form></div>`.toString();
  on('form', 'submit', async (f) => {
    token = formData(f).token;
    try { meta = await api('/meta'); } catch (e) { token = ''; throw e; }
    sessionStorage.setItem('admin', token);
    await route();
  });
}

addEventListener('hashchange', route);
route();
