const state = {
  latest: null,
  config: null,
  keys: [],
  sessionKeys: {
    'team-a': 'sk-team-a-demo',
    'team-b': 'sk-team-b-demo',
  },
  adminKey: sessionStorage.getItem('llm_gw_admin_key') || '',
  paused: false,
  latencyHistory: [],
  latencyChart: null,
  outcomeChart: null,
  pollTimer: null,
  ws: null,
  respView: 'rendered',
  lastPlayground: {
    text: 'Send a request to see live tokens, routing decisions, cache status, and cost.',
    raw: null,
  },
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(msg, kind = 'info') {
  const box = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast ' + (kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : '');
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function adminHeaders(extra = {}) {
  const h = { ...extra };
  if (state.adminKey) h['X-Admin-Key'] = state.adminKey;
  return h;
}

async function adminFetch(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: adminHeaders(opts.headers || {}) });
  if (res.status === 401) {
    toast('Admin authentication required - click "Admin auth" to unlock.', 'err');
    document.getElementById('auth-modal').showModal();
  }
  return res;
}

function setConn(mode) {
  const dot = document.getElementById('conn-dot');
  const label = document.getElementById('conn-label');
  const cls = {
    live: 'dot-ok',
    polling: 'dot-warn',
    reconnecting: 'dot-warn',
    paused: 'dot-warn',
    offline: 'dot-bad',
  }[mode] || '';
  dot.className = 'dot ' + cls;
  label.textContent = mode;
}

function fmtTime(ts) {
  return new Date(ts * 1000).toLocaleTimeString([], { hour12: false });
}
function fmtMoney(v) {
  if (v === null || v === undefined) return '-';
  return '$' + Number(v).toFixed(4);
}
function fmtMs(v) {
  if (v === null || v === undefined) return '-';
  return Math.round(Number(v)) + 'ms';
}
function fmtDuration(sec) {
  const s = Math.floor(sec || 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  return `${h}h ${Math.floor((s % 3600) / 60)}m`;
}

// ---- Tabs ----
function switchTab(tabId) {
  document.querySelectorAll('.tab').forEach((btn) => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === 'tab-' + tabId);
  });
  if (tabId === 'teams') loadKeys();
  if (tabId === 'routing') loadConfig();
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.querySelectorAll('[data-goto-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.gotoTab));
});

// ---- Readiness check ----
async function refreshReadiness() {
  const dot = document.getElementById('ready-dot');
  const label = document.getElementById('ready-label');
  try {
    const res = await fetch('/readyz');
    const data = await res.json();
    dot.className = 'dot ' + (res.ok ? 'dot-ok' : 'dot-bad');
    label.textContent = res.ok ? 'redis ok' : 'redis down';
    document.getElementById('ready-pill').title = JSON.stringify(data.providers_configured);
  } catch {
    dot.className = 'dot dot-bad';
    label.textContent = 'unreachable';
  }
}

// ---- Rendering ----
function render(data) {
  if (!data || state.paused) return;
  state.latest = data;

  document.getElementById('uptime-label').textContent = fmtDuration(data.uptime_seconds);
  const authBtn = document.getElementById('btn-admin-auth');
  if (data.auth?.admin_auth_required) {
    authBtn.textContent = state.adminKey ? 'Admin unlocked' : 'Unlock admin';
  } else {
    authBtn.textContent = 'Admin auth';
  }

  const reqs = data.totals.requests || 0;
  const hits = data.totals.cache_hits || 0;
  const hitPct = reqs > 0 ? Math.round((hits / reqs) * 100) : 0;

  document.getElementById('stat-requests').textContent = reqs;
  document.getElementById('stat-fallbacks').textContent = data.totals.fallbacks || 0;
  document.getElementById('stat-cache').textContent = `${hits} (${hitPct}%)`;
  document.getElementById('stat-errors').textContent = data.totals.errors || 0;
  document.getElementById('stat-spend').textContent = fmtMoney(data.totals.total_cost_usd || 0);
  document.getElementById('stat-saved').textContent = fmtMoney(data.totals.total_cost_saved_usd || 0);
  document.getElementById('stat-p50').textContent = data.latency_ms.p50 ?? '-';
  document.getElementById('stat-p90-p99').textContent = `${data.latency_ms.p90 ?? '-'} / ${data.latency_ms.p99 ?? '-'}`;
  document.getElementById('streamed-badge').textContent = `${data.totals.streamed || 0} streamed`;

  renderFallbackChain(data);
  renderProviders(data);
  renderTeams(data.teams, 'teams', false);
  renderTeams(data.teams, 'teams-detail', true);
  renderCacheStats(data.cache_stats);
  renderProviderMix(data.provider_stats || {});
  syncSelectors(data);
  renderActivity(data.recent_activity || []);
  pushLatencyPoint(data.latency_ms);
  updateOutcomeChart(data.status_breakdown || {});
  updateSmartPreview();
  updateSnippets();
}

function renderFallbackChain(data) {
  const strip = document.getElementById('fallback-chain-strip');
  const chain = data.routing?.fallback_chain || [];
  const models = new Map((data.models || []).map((m) => [m.name, m]));
  const breakers = data.breakers || {};

  strip.innerHTML = chain
    .map((modelName, idx) => {
      const m = models.get(modelName);
      const prov = m ? m.provider : '?';
      const st = breakers[prov] || 'closed';
      const arrow = idx < chain.length - 1 ? '<span class="chain-arrow">-&gt;</span>' : '';
      return `<span class="chain-node ${esc(st)}">${esc(modelName)} <span class="mono-dim">(${esc(prov)})</span></span>${arrow}`;
    })
    .join('');
}

function renderProviders(data) {
  const container = document.getElementById('providers');
  const details = data.breaker_details || {};
  const stats = data.provider_stats || {};
  const providers = Object.keys(data.breakers || {});

  container.innerHTML = '';
  providers.forEach((provider) => {
    const stateName = data.breakers[provider];
    const d = details[provider] || {
      failures: 0,
      failure_threshold: 5,
      cooldown_remaining_seconds: 0,
      total_trips: 0,
      last_error: null,
    };
    const st = stats[provider] || { calls: 0, errors: 0, avg_latency_ms: 0 };

    const card = document.createElement('div');
    card.className = 'lamp state-' + stateName;
    const cooldownText =
      stateName === 'open' && d.cooldown_remaining_seconds > 0
        ? `retry in ${d.cooldown_remaining_seconds}s`
        : `trips: ${d.total_trips}`;

    card.innerHTML = `
      <div class="lamp-head">
        <span class="lamp-name">${esc(provider)}</span>
        <span class="lamp-state">${esc(stateName.replace('_', ' '))}</span>
      </div>
      <div class="lamp-meta">
        <span>failures: ${d.failures}/${d.failure_threshold}</span>
        <span>${esc(cooldownText)}</span>
        <span>calls: ${st.calls} (${st.errors} err)</span>
        <span>avg: ${st.avg_latency_ms ? Math.round(st.avg_latency_ms) + 'ms' : '-'}</span>
      </div>
      ${d.last_error ? `<div class="lamp-error">${esc(d.last_error)}</div>` : ''}
      <div class="lamp-actions">
        <button type="button" data-action="fail" data-provider="${esc(provider)}">Simulate outage</button>
        <button type="button" data-action="recover" data-provider="${esc(provider)}">Recover</button>
      </div>`;
    container.appendChild(card);
  });

  container.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const { provider, action } = btn.dataset;
      try {
        const res = await adminFetch(`/admin/simulate/${provider}/${action}`, { method: 'POST' });
        if (res.ok) {
          toast(`${provider}: ${action === 'fail' ? 'circuit opened' : 'circuit recovered'}`, action === 'fail' ? 'info' : 'ok');
          await refreshOnce();
        }
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderTeams(teams, targetId, showActions) {
  const container = document.getElementById(targetId);
  if (!container) return;
  container.innerHTML = '';
  Object.entries(teams || {}).forEach(([teamId, t]) => {
    const pct = t.cap_usd > 0 ? Math.min(100, (t.spent_usd / t.cap_usd) * 100) : 0;
    const barClass = pct >= 90 ? 'danger' : pct >= 60 ? 'warn' : '';
    const tokPct = t.tokens_capacity > 0 ? Math.min(100, (t.tokens_available / t.tokens_capacity) * 100) : 100;

    const row = document.createElement('div');
    row.className = 'team';
    row.innerHTML = `
      <div class="team-head">
        <strong>${esc(teamId)}</strong>
        <span>${fmtMoney(t.spent_usd)} / ${fmtMoney(t.cap_usd)} | ${t.rpm_limit} rpm</span>
      </div>
      <div class="bar" title="Budget utilization (${pct.toFixed(1)}%)"><div class="bar-fill ${barClass}" style="width:${pct.toFixed(1)}%"></div></div>
      <div class="bar" title="Token bucket burst tokens (${t.tokens_available}/${t.tokens_capacity})"><div class="bar-fill sky" style="width:${tokPct.toFixed(1)}%"></div></div>
      <div class="team-sub">
        <span>burst: ${t.tokens_available ?? t.rpm_limit}/${t.tokens_capacity ?? t.rpm_limit} tokens | window ${esc(t.budget_window || '30d')}</span>
        ${showActions ? `<button type="button" class="btn-ghost btn-xs" data-reset-team="${esc(teamId)}">Reset spend</button>` : ''}
      </div>`;
    container.appendChild(row);
  });

  if (showActions) {
    container.querySelectorAll('[data-reset-team]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const teamId = btn.dataset.resetTeam;
        const res = await adminFetch(`/admin/teams/${teamId}/budget/reset`, { method: 'POST' });
        if (res.ok) {
          toast(`Reset spend counter for ${teamId}`, 'ok');
          await refreshOnce();
        }
      });
    });
  }
}

function renderCacheStats(cache) {
  const el = document.getElementById('cache-stats-panel');
  if (!el || !cache) return;
  el.innerHTML = `
    <div class="kv-item"><span>Status</span><strong>${cache.enabled ? 'Enabled' : 'Disabled'}</strong></div>
    <div class="kv-item"><span>Cached Entries</span><strong>${cache.entries ?? 0}</strong></div>
    <div class="kv-item"><span>Hits / Misses</span><strong>${cache.hits ?? 0} / ${cache.misses ?? 0}</strong></div>
    <div class="kv-item"><span>Hit Rate</span><strong>${cache.hit_rate_pct ?? 0}%</strong></div>
    <div class="kv-item"><span>Estimated Saved</span><strong>${fmtMoney(cache.saved_usd ?? 0)}</strong></div>
    <div class="kv-item"><span>Entry TTL</span><strong>${cache.ttl_seconds ?? 0}s</strong></div>
  `;
}

function renderProviderMix(providerStats) {
  const container = document.getElementById('provider-mix-list');
  if (!container) return;
  container.innerHTML = Object.entries(providerStats)
    .map(([name, s]) => `
      <div class="mix-row">
        <strong>${esc(name)}</strong>
        <span>${s.calls} calls | ${s.fallbacks_to} fb | ${s.errors} err</span>
      </div>
    `)
    .join('');
}

function syncSelectors(data) {
  const filterTeam = document.getElementById('filter-team');
  const prevFilter = filterTeam.value;
  const teamIds = Object.keys(data.teams || {});
  if (filterTeam.options.length !== teamIds.length + 1) {
    filterTeam.innerHTML = '<option value="">All teams</option>' + teamIds.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
    filterTeam.value = prevFilter;
  }

  const newKeyTeam = document.getElementById('new-key-team');
  if (newKeyTeam && newKeyTeam.options.length !== teamIds.length) {
    newKeyTeam.innerHTML = teamIds.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
  }

  const testTeam = document.getElementById('test-team');
  const prevKey = testTeam.value;
  const options = teamIds.map((t) => {
    const k = state.sessionKeys[t] || `sk-${t}-demo`;
    return `<option value="${esc(k)}">${esc(t)} (${esc(k.slice(0, 12))}...)</option>`;
  });
  if (testTeam.options.length !== options.length) {
    testTeam.innerHTML = options.join('');
    if (prevKey) testTeam.value = prevKey;
  }

  const testModel = document.getElementById('test-model');
  const models = ['auto', ...(data.models || []).map((m) => m.name)];
  const defaultChoice = data.routing?.default_model || models[1] || 'auto';
  if (testModel.options.length !== models.length) {
    const prevModel = testModel.value;
    testModel.innerHTML = models
      .map((m) => `<option value="${esc(m)}">${m === 'auto' ? 'auto (smart router)' : esc(m)}</option>`)
      .join('');
    testModel.value = models.includes(prevModel) ? prevModel : defaultChoice;
  }
}

function renderActivity(entries) {
  const tbody = document.querySelector('#activity-table tbody');
  const q = document.getElementById('filter-search').value.trim().toLowerCase();
  const teamF = document.getElementById('filter-team').value;
  const statusF = document.getElementById('filter-status').value;

  const filtered = entries.filter((e) => {
    if (teamF && e.team !== teamF) return false;
    if (statusF && e.status !== statusF) return false;
    if (q) {
      const hay = `${e.model_used || ''} ${e.requested_model || ''} ${e.request_id || ''} ${e.provider || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  tbody.innerHTML = '';
  filtered.forEach((e) => {
    const tr = document.createElement('tr');
    const modelLabel =
      e.model_used && e.model_used !== e.requested_model
        ? `${e.requested_model} -> ${e.model_used}`
        : (e.model_used || e.requested_model);
    const tokLabel =
      e.prompt_tokens != null || e.completion_tokens != null
        ? `${e.prompt_tokens || 0}/${e.completion_tokens || 0}`
        : '-';

    tr.innerHTML = `
      <td>${fmtTime(e.ts)}</td>
      <td>${esc(e.team)}</td>
      <td>${esc(modelLabel)}${e.streamed ? ' (SSE)' : ''}</td>
      <td>${esc(e.provider || '-')}</td>
      <td>${esc(e.routing_reason || '-')}</td>
      <td class="status-${esc(e.status)}">${esc(e.status.replace('_', ' '))}</td>
      <td>${tokLabel}</td>
      <td>${fmtMs(e.latency_ms)}</td>
      <td>${fmtMoney(e.cost_usd)}</td>`;

    tr.addEventListener('click', () => {
      document.getElementById('req-modal-body').textContent = JSON.stringify(e, null, 2);
      document.getElementById('req-modal').showModal();
    });
    tbody.appendChild(tr);
  });
}

['filter-search', 'filter-team', 'filter-status'].forEach((id) => {
  document.getElementById(id).addEventListener('input', () => {
    if (state.latest) renderActivity(state.latest.recent_activity || []);
  });
});

// ---- Charts ----
function pushLatencyPoint(latency) {
  state.latencyHistory.push({
    t: new Date().toLocaleTimeString([], { hour12: false }),
    p50: latency.p50 || 0,
    p90: latency.p90 || 0,
    p99: latency.p99 || 0,
  });
  if (state.latencyHistory.length > 60) state.latencyHistory.shift();
  updateLatencyChart();
}

function updateLatencyChart() {
  const box = document.getElementById('latency-chart-box');
  if (!box) return;
  const pts = state.latencyHistory;
  const w = 520;
  const h = 165;
  const padL = 42;
  const padR = 10;
  const padT = 12;
  const padB = 24;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;

  const allVals = pts.flatMap((p) => [p.p50, p.p90, p.p99]);
  const maxVal = Math.max(10, ...allVals);
  const niceMax = Math.ceil(maxVal / 10) * 10;

  const xAt = (i) => (pts.length <= 1 ? padL + innerW : padL + (i / (pts.length - 1)) * innerW);
  const yAt = (v) => padT + innerH - (Math.max(0, v) / niceMax) * innerH;

  const poly = (key) =>
    pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p[key]).toFixed(1)}`).join(' ');

  const ticks = [0, 0.5, 1].map((frac) => {
    const val = Math.round(niceMax * frac);
    const y = yAt(val).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="#253243" stroke-dasharray="3,3" />
      <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" fill="#8b98a5" font-family="JetBrains Mono, monospace" font-size="10">${val}</text>`;
  });

  const firstT = pts[0]?.t || '';
  const lastT = pts[pts.length - 1]?.t || '';
  const latest = pts[pts.length - 1] || { p50: 0, p90: 0, p99: 0 };

  box.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Latency percentile time series">
      ${ticks.join('')}
      ${pts.length > 1 ? `
        <polyline fill="none" stroke="#e6553f" stroke-width="2" points="${poly('p99')}" />
        <polyline fill="none" stroke="#f0a202" stroke-width="2" points="${poly('p90')}" />
        <polyline fill="none" stroke="#3eb489" stroke-width="2.2" points="${poly('p50')}" />
      ` : `
        <circle cx="${xAt(0)}" cy="${yAt(latest.p50)}" r="3.5" fill="#3eb489" />
        <circle cx="${xAt(0)}" cy="${yAt(latest.p90)}" r="3.5" fill="#f0a202" />
        <circle cx="${xAt(0)}" cy="${yAt(latest.p99)}" r="3.5" fill="#e6553f" />
      `}
      <text x="${padL}" y="${h - 5}" fill="#8b98a5" font-family="JetBrains Mono, monospace" font-size="10">${esc(firstT)}</text>
      <text x="${w - padR}" y="${h - 5}" text-anchor="end" fill="#8b98a5" font-family="JetBrains Mono, monospace" font-size="10">${esc(lastT)}</text>
    </svg>`;
}

function updateOutcomeChart(breakdown) {
  const box = document.getElementById('outcome-chart-box');
  if (!box) return;
  const segments = [
    { label: 'ok', val: breakdown.ok || 0, color: '#3eb489' },
    { label: 'fallback', val: breakdown.fallback || 0, color: '#f0a202' },
    { label: 'cache', val: breakdown.cache_hit || 0, color: '#38bdf8' },
    {
      label: 'err/429',
      val: (breakdown.error || 0) + (breakdown.rate_limited || 0) + (breakdown.budget_exceeded || 0),
      color: '#e6553f',
    },
  ];
  const total = segments.reduce((acc, s) => acc + s.val, 0);
  const r = 46;
  const cx = 62;
  const cy = 62;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const arcs =
    total === 0
      ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#253243" stroke-width="14" />`
      : segments
          .filter((s) => s.val > 0)
          .map((s) => {
            const len = (s.val / total) * circ;
            const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${s.color}" stroke-width="14" stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" />`;
            offset += len;
            return seg;
          })
          .join('');

  const legend = segments
    .map(
      (s) =>
        `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-family:JetBrains Mono,monospace;font-size:10.5px;color:#8b98a5;">
          <span style="display:inline-flex;align-items:center;gap:5px;"><i style="width:7px;height:7px;background:${s.color};display:inline-block;"></i>${s.label}</span>
          <strong style="color:#eae8e3;">${s.val}</strong>
        </div>`,
    )
    .join('');

  box.innerHTML = `
    <div style="display:flex;flex-direction:column;align-items:center;gap:8px;">
      <svg viewBox="0 0 124 124" style="width:124px;height:124px;" role="img" aria-label="Traffic outcomes donut">
        ${arcs}
        <text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="#eae8e3" font-family="JetBrains Mono, monospace" font-size="16" font-weight="700">${total}</text>
        <text x="${cx}" y="${cy + 17}" text-anchor="middle" fill="#8b98a5" font-family="IBM Plex Sans, sans-serif" font-size="9">reqs</text>
      </svg>
      <div style="width:100%;display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;">${legend}</div>
    </div>`;
}

// ---- Playground ----
function activePlaygroundPayload() {
  const model = document.getElementById('test-model').value || 'gpt-4o';
  const system = document.getElementById('test-system').value.trim();
  const content = document.getElementById('test-message').value;
  const temperature = parseFloat(document.getElementById('test-temperature').value || '1');
  const maxTokensRaw = document.getElementById('test-max-tokens').value;
  const stream = document.getElementById('test-stream').checked;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content });
  const body = { model, messages, stream, temperature };
  if (maxTokensRaw) body.max_tokens = parseInt(maxTokensRaw, 10);
  const customKey = document.getElementById('test-custom-key').value.trim();
  const key = customKey || document.getElementById('test-team').value || 'sk-team-a-demo';
  return { key, body };
}

function updateSmartPreview() {
  const badge = document.getElementById('smart-preview');
  const sr = state.latest?.routing?.smart_routing;
  const defaultModel = state.latest?.routing?.default_model || 'gpt-4o';
  if (!sr || !sr.enabled) {
    badge.textContent = 'Smart routing disabled';
    return;
  }
  const { body } = activePlaygroundPayload();
  const applies = sr.apply_to === 'always' || body.model === 'auto' || body.model === defaultModel;
  if (!applies) {
    badge.textContent = `Explicit model -> ${body.model}`;
    return;
  }
  const totalChars = body.messages.reduce((acc, m) => acc + m.content.length, 0);
  const hasCode = sr.code_blocks_force_hard && body.messages.some((m) => m.content.includes('```'));
  const easy = totalChars <= sr.easy_prompt_max_chars && !hasCode && body.messages.length <= 4;
  const target = easy ? sr.easy_model : sr.hard_model;
  const reason = hasCode ? 'code block -> hard' : `${totalChars}/${sr.easy_prompt_max_chars} chars`;
  badge.textContent = `Smart route -> ${target} (${reason})`;
}

function renderPlaygroundView() {
  const out = document.getElementById('test-output');
  const { key, body } = activePlaygroundPayload();
  if (state.respView === 'rendered') {
    out.textContent = state.lastPlayground.text;
  } else if (state.respView === 'raw') {
    out.textContent = state.lastPlayground.raw
      ? JSON.stringify(state.lastPlayground.raw, null, 2)
      : 'No response payload captured yet.';
  } else if (state.respView === 'curl') {
    out.textContent = `curl ${location.origin}/v1/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body, null, 2)}'`;
  } else if (state.respView === 'python') {
    out.textContent = `from openai import OpenAI\n\nclient = OpenAI(base_url="${location.origin}/v1", api_key="${key}")\nresp = client.chat.completions.create(\n    model="${body.model}",\n    messages=${JSON.stringify(body.messages)},\n    stream=${body.stream ? 'True' : 'False'},\n)`;
  }
}

function updateSnippets() {
  if (state.respView === 'curl' || state.respView === 'python') renderPlaygroundView();
}

function setResponseChips(chips) {
  const box = document.getElementById('resp-meta-chips');
  box.innerHTML = chips
    .map((c) => `<span class="chip ${esc(c.cls || '')}">${esc(c.label)}</span>`)
    .join('');
}

async function sendPlaygroundRequest() {
  const { key, body } = activePlaygroundPayload();
  const out = document.getElementById('test-output');
  const t0 = performance.now();
  state.lastPlayground = { text: 'Sending...', raw: null };
  setResponseChips([{ label: 'Sending...' }]);
  renderPlaygroundView();

  try {
    const res = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({ detail: res.statusText }));
      state.lastPlayground = { text: `HTTP ${res.status}: ${errJson.detail || JSON.stringify(errJson)}`, raw: errJson };
      setResponseChips([{ label: `HTTP ${res.status}`, cls: 'bad' }]);
      renderPlaygroundView();
      return;
    }

    if (body.stream) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let text = '';
      let finalMeta = null;
      let ttft = null;
      const events = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        buf = buf.replace(/\r\n/g, '\n');
        const lines = buf.split('\n\n');
        buf = lines.pop() || '';
        for (const frame of lines) {
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const raw = line.slice(6).trim();
            if (raw === '[DONE]') continue;
            const parsed = JSON.parse(raw);
            events.push(parsed);
            if (parsed.error) {
              text += `\n[Stream error: ${parsed.error.message || JSON.stringify(parsed.error)}]`;
            } else {
              const delta = parsed.choices?.[0]?.delta?.content || '';
              if (delta) {
                if (ttft === null) ttft = Math.round(performance.now() - t0);
                text += delta;
                state.lastPlayground.text = text;
                if (state.respView === 'rendered') out.textContent = text;
              }
              if (parsed.choices?.[0]?.finish_reason === 'stop') finalMeta = parsed;
            }
          }
        }
      }
      const totalMs = Math.round(performance.now() - t0);
      state.lastPlayground = { text: text || '(empty response)', raw: finalMeta || events };
      if (finalMeta) {
        setResponseChips([
          { label: `${finalMeta.gateway_provider} / ${finalMeta.model}`, cls: finalMeta.gateway_fallback ? 'warn' : 'ok' },
          ...(finalMeta.gateway_fallback ? [{ label: 'fallback', cls: 'warn' }] : []),
          ...(finalMeta.gateway_cache_hit ? [{ label: 'cache hit', cls: 'sky' }] : []),
          { label: finalMeta.gateway_routing_reason || 'stream' },
          { label: `TTFT ${ttft ?? totalMs}ms | total ${totalMs}ms` },
          { label: `${finalMeta.usage?.total_tokens ?? 0} tok` },
          { label: fmtMoney(finalMeta.gateway_cost_usd ?? 0) },
        ]);
      }
      renderPlaygroundView();
    } else {
      const data = await res.json();
      const totalMs = Math.round(performance.now() - t0);
      const content = data.choices?.[0]?.message?.content || '';
      state.lastPlayground = { text: content, raw: data };
      setResponseChips([
        { label: `${data.gateway_provider} / ${data.model}`, cls: data.gateway_fallback ? 'warn' : 'ok' },
        ...(data.gateway_fallback ? [{ label: 'fallback', cls: 'warn' }] : []),
        ...(data.gateway_cache_hit ? [{ label: 'cache hit', cls: 'sky' }] : []),
        { label: data.gateway_routing_reason || 'explicit' },
        { label: `${totalMs}ms` },
        { label: `${data.usage?.total_tokens ?? 0} tok` },
        { label: fmtMoney(data.gateway_cost_usd ?? 0) },
      ]);
      renderPlaygroundView();
    }
  } catch (err) {
    state.lastPlayground = { text: 'Request failed: ' + err, raw: { error: String(err) } };
    setResponseChips([{ label: 'Network error', cls: 'bad' }]);
    renderPlaygroundView();
  }
}

document.getElementById('test-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  await sendPlaygroundRequest();
});

document.getElementById('test-temperature').addEventListener('input', (ev) => {
  document.getElementById('temp-val').textContent = ev.target.value;
  updateSnippets();
});
['test-model', 'test-message', 'test-system', 'test-team', 'test-custom-key', 'test-stream', 'test-max-tokens'].forEach((id) => {
  document.getElementById(id).addEventListener('input', () => {
    updateSmartPreview();
    updateSnippets();
  });
});

document.querySelectorAll('[data-resp-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-resp-view]').forEach((b) => b.classList.toggle('active', b === btn));
    state.respView = btn.dataset.respView;
    renderPlaygroundView();
  });
});

// ---- Keys & Cache ----
async function loadKeys() {
  try {
    const res = await adminFetch('/admin/keys');
    if (!res.ok) return;
    const data = await res.json();
    state.keys = data.keys || [];
    const tbody = document.querySelector('#keys-table tbody');
    tbody.innerHTML = '';
    state.keys.forEach((k) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${esc(k.name)}</td>
        <td>${esc(k.team_id)}</td>
        <td><code>${esc(k.prefix)}</code></td>
        <td class="${k.revoked ? 'status-error' : 'status-ok'}">${k.revoked ? 'revoked' : 'active'}</td>
        <td>${fmtTime(k.created_at)}</td>
        <td>${k.last_used_at ? fmtTime(k.last_used_at) : 'never'}</td>
        <td>
          <button type="button" class="btn-ghost btn-xs" data-key-toggle="${esc(k.key_id)}" data-revoked="${k.revoked}">
            ${k.revoked ? 'Restore' : 'Revoke'}
          </button>
        </td>`;
      tbody.appendChild(tr);
    });
    tbody.querySelectorAll('[data-key-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.keyToggle;
        const isRevoked = btn.dataset.revoked === 'true';
        const action = isRevoked ? 'restore' : 'revoke';
        const res = await adminFetch(`/admin/keys/${id}/${action}`, { method: 'POST' });
        if (res.ok) {
          toast(`Key ${action}d`, 'ok');
          await loadKeys();
        }
      });
    });
  } catch {
    /* ignore */
  }
}

document.getElementById('create-key-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const team_id = document.getElementById('new-key-team').value;
  const name = document.getElementById('new-key-name').value.trim();
  const res = await adminFetch('/admin/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ team_id, name }),
  });
  if (res.ok) {
    const data = await res.json();
    document.getElementById('new-key-value').textContent = data.api_key;
    document.getElementById('new-key-banner').hidden = false;
    document.getElementById('new-key-name').value = '';
    state.sessionKeys[team_id] = data.api_key;
    toast(`Issued new API key for ${team_id}`, 'ok');
    await loadKeys();
  }
});

document.getElementById('btn-copy-new-key').addEventListener('click', async () => {
  const val = document.getElementById('new-key-value').textContent;
  await navigator.clipboard?.writeText(val);
  toast('Copied API key to clipboard', 'ok');
});

document.getElementById('btn-clear-cache').addEventListener('click', async () => {
  const res = await adminFetch('/admin/cache/clear', { method: 'POST' });
  if (res.ok) {
    const d = await res.json();
    toast(`Cleared ${d.cleared} cached entries`, 'ok');
    await refreshOnce();
  }
});

// ---- Routing & Config ----
async function loadConfig() {
  try {
    const res = await adminFetch('/admin/config');
    if (!res.ok) return;
    const cfg = await res.json();
    state.config = cfg;

    const tbody = document.querySelector('#models-table tbody');
    tbody.innerHTML = (cfg.models || [])
      .map(
        (m) => `
      <tr>
        <td>${esc(m.name)}</td>
        <td>${esc(m.provider)}</td>
        <td>${esc(m.provider_model || m.name)}</td>
        <td>${esc(m.role)}</td>
        <td>$${Number(m.cost_per_1k_input).toFixed(5)}</td>
        <td>$${Number(m.cost_per_1k_output).toFixed(5)}</td>
      </tr>`,
      )
      .join('');

    const sr = cfg.routing?.smart_routing || {};
    const cb = cfg.circuit_breaker || {};
    const resCfg = cfg.resilience || {};
    document.getElementById('config-details').innerHTML = `
      <div class="kv-item"><span>Default Model</span><strong>${esc(cfg.routing?.default_model)}</strong></div>
      <div class="kv-item"><span>Smart Routing</span><strong>${sr.enabled ? `${esc(sr.easy_model)} / ${esc(sr.hard_model)}` : 'disabled'}</strong></div>
      <div class="kv-item"><span>Easy Prompt Max</span><strong>${sr.easy_prompt_max_chars ?? 0} chars (${esc(sr.apply_to)})</strong></div>
      <div class="kv-item"><span>Breaker Threshold</span><strong>${cb.failure_threshold} fails / ${cb.reset_timeout_seconds}s</strong></div>
      <div class="kv-item"><span>Timeout / Retries</span><strong>${resCfg.timeout_seconds}s / ${resCfg.max_retries} retries</strong></div>
      <div class="kv-item"><span>Pool Limits</span><strong>${resCfg.max_connections} max / ${resCfg.max_keepalive_connections} keepalive</strong></div>
    `;
  } catch {
    /* ignore */
  }
}

// ---- Modals & Controls ----
document.getElementById('btn-close-req-modal').addEventListener('click', () => {
  document.getElementById('req-modal').close();
});
document.getElementById('btn-admin-auth').addEventListener('click', () => {
  document.getElementById('admin-key-input').value = state.adminKey;
  document.getElementById('auth-modal').showModal();
});
document.getElementById('btn-close-auth-modal').addEventListener('click', () => {
  document.getElementById('auth-modal').close();
});
document.getElementById('auth-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const candidate = document.getElementById('admin-key-input').value.trim();
  const res = await fetch('/admin/auth/check', {
    headers: candidate ? { 'X-Admin-Key': candidate } : {},
  });
  if (res.ok) {
    state.adminKey = candidate;
    sessionStorage.setItem('llm_gw_admin_key', candidate);
    document.getElementById('auth-modal').close();
    toast('Admin credentials verified', 'ok');
    connect();
    await refreshOnce();
  } else {
    toast('Invalid admin key', 'err');
  }
});
document.getElementById('btn-clear-admin-key').addEventListener('click', () => {
  state.adminKey = '';
  sessionStorage.removeItem('llm_gw_admin_key');
  document.getElementById('admin-key-input').value = '';
  document.getElementById('auth-modal').close();
  toast('Cleared stored admin key');
});

document.getElementById('btn-pause-feed').addEventListener('click', () => {
  state.paused = !state.paused;
  document.getElementById('btn-pause-feed').textContent = state.paused ? 'Resume feed' : 'Pause feed';
  if (state.paused) setConn('paused');
  else {
    setConn(state.ws && state.ws.readyState === WebSocket.OPEN ? 'live' : 'polling');
    refreshOnce();
  }
});

// ---- Transport (WS + Polling Fallback) ----
async function refreshOnce() {
  try {
    const res = await fetch('/admin/state', { headers: adminHeaders() });
    if (res.ok) render(await res.json());
  } catch {
    /* ignore */
  }
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    if (state.paused) return;
    try {
      const res = await fetch('/admin/state', { headers: adminHeaders() });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      render(await res.json());
      setConn('polling');
    } catch {
      setConn('offline');
    }
  }, 2000);
}

function connect() {
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      /* ignore */
    }
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const qs = state.adminKey ? `?admin_key=${encodeURIComponent(state.adminKey)}` : '';
  const ws = new WebSocket(`${proto}://${location.host}/ws/admin${qs}`);
  state.ws = ws;

  ws.onopen = () => {
    if (!state.paused) setConn('live');
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  };
  ws.onmessage = (event) => render(JSON.parse(event.data));
  ws.onclose = () => {
    if (!state.paused) setConn('reconnecting');
    startPolling();
    setTimeout(connect, 3000);
  };
  ws.onerror = () => ws.close();
}

refreshReadiness();
setInterval(refreshReadiness, 10000);
refreshOnce();
connect();
