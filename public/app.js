const MODES = [
  { id: 'auto', icon: '✨', label: 'Automático', desc: 'Analisa o repo e escolhe a melhoria de maior impacto e menor risco.' },
  { id: 'bugs-tests', icon: '🐛', label: 'Bugs & Testes', desc: 'Caça bugs reais, edge cases e amplia cobertura de testes.' },
  { id: 'refactor-perf', icon: '⚡', label: 'Refactor & Perf', desc: 'Limpa duplicações, melhora tipagem e otimiza performance.' },
  { id: 'ux-ui', icon: '🎨', label: 'UX / UI', desc: 'Polimento visual, responsividade, estados de erro/loading e a11y.' },
  { id: 'security', icon: '🛡️', label: 'Segurança', desc: 'Validação de inputs, auth, headers, XSS/injection e regras de acesso.' },
  { id: 'backlog', icon: '📋', label: 'Backlog', desc: 'Implementa o próximo item aberto em backlogs/<projeto>.md.' }
];

const OUTPUTS = [
  { id: 'pr', icon: '🔀', label: 'PR Pronto', desc: 'Abre Pull Request pronto para revisão no GitHub.' },
  { id: 'pr-draft', icon: '📝', label: 'PR Draft', desc: 'Abre Pull Request como rascunho (Draft).' },
  { id: 'branch-only', icon: '🌿', label: 'Só Branch', desc: 'Comita e faz push da branch isolada, sem abrir PR.' },
  { id: 'report-only', icon: '📊', label: 'Só Relatório', desc: 'Audita sem editar código e exibe o relatório aqui.' }
];

const AGENTS = [
  { id: 'auto', icon: '🤖', label: 'Automático', desc: 'Usa o melhor executor conectado no seu PC.' },
  { id: 'claude', icon: '🟠', label: 'Claude Code', desc: 'Executa headless no PC com streaming de logs ao vivo.' },
  { id: 'antigravity', icon: '🟣', label: 'Antigravity', desc: 'Dispara via API local ou gera prompt pronto com sync.' }
];

const STATUS_META = {
  'queued': { label: 'Na fila', cls: 'badge-muted' },
  'running': { label: 'Executando', cls: 'badge-accent' },
  'waiting-agent': { label: 'Aguardando agente', cls: 'badge-info' },
  'pr-opened': { label: 'PR Aberto', cls: 'badge-success' },
  'branch-pushed': { label: 'Branch enviada', cls: 'badge-info' },
  'report-ready': { label: 'Relatório pronto', cls: 'badge-success' },
  'failed': { label: 'Falhou', cls: 'badge-danger' },
  'aborted': { label: 'Abortado', cls: 'badge-warn' },
  'cancelled': { label: 'Cancelado', cls: 'badge-muted' }
};

const ui = {
  authRequired: false,
  authenticated: false,
  activeTab: 'launch',
  state: null,
  selectedProjects: new Set(['auto']),
  selectedMode: 'auto',
  selectedOutput: 'pr',
  selectedAgent: 'auto',
  selectedOutputItemKey: null,
  autoScrollLogs: true,
  eventSource: null,
  fullJobLogs: new Map(),
  tokenVisible: false
};

// --- Helpers ---

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fmtDuration(start, end) {
  if (!start) return '—';
  const ms = (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function parseBacklogItems(md = '') {
  const lines = String(md || '').split(/\r?\n/);
  const items = [];
  lines.forEach((line, idx) => {
    const m = line.match(/^\s*-\s*\[([ xX])\]\s+(.+)$/);
    if (m) {
      items.push({ lineIndex: idx, done: m[1].toLowerCase() === 'x', text: m[2].trim() });
    }
  });
  return items;
}

function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data;
}

async function copyText(text, label = 'Copiado!') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label, 'success');
  } catch {
    toast('Não foi possível copiar automaticamente.', 'error');
  }
}

// --- Theme ---

function initTheme() {
  const saved = localStorage.getItem('ai_panel_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
  document.getElementById('theme-toggle').textContent = saved === 'dark' ? '☀️' : '🌙';
}

document.getElementById('theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('ai_panel_theme', next);
  document.getElementById('theme-toggle').textContent = next === 'dark' ? '☀️' : '🌙';
});

// --- Auth ---

async function checkAuthAndBoot() {
  initTheme();
  const me = await api('/api/auth/me');
  ui.authRequired = me.authRequired;
  ui.authenticated = me.authenticated;
  document.getElementById('logout-btn').classList.toggle('hidden', !me.authRequired);

  if (me.authRequired && !me.authenticated) {
    document.getElementById('auth-screen').classList.remove('hidden');
    document.getElementById('app-shell').classList.add('hidden');
    document.getElementById('auth-password').focus();
    return;
  }

  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  await loadStateAndStream();
}

document.getElementById('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('auth-error');
  errEl.classList.add('hidden');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: document.getElementById('auth-password').value })
    });
    await checkAuthAndBoot();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' });
  if (ui.eventSource) ui.eventSource.close();
  await checkAuthAndBoot();
});

// --- Navigation ---

function switchTab(tabId) {
  ui.activeTab = tabId;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabId}`);
  });
  renderAll();
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.getElementById('btn-goto-outputs').addEventListener('click', () => switchTab('outputs'));

// --- State + SSE ---

async function loadStateAndStream() {
  ui.state = await api('/api/state');
  renderAll();
  connectSSE();
}

function connectSSE() {
  if (ui.eventSource) ui.eventSource.close();
  const es = new EventSource('/api/events');
  ui.eventSource = es;

  es.addEventListener('state', (ev) => {
    try {
      ui.state = JSON.parse(ev.data);
      renderAll();
    } catch {}
  });

  es.addEventListener('job-log', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (!ui.state) return;
      const job = ui.state.jobs.find((j) => j.id === payload.jobId);
      if (job) {
        if (payload.status) job.status = payload.status;
        if (payload.resolvedProjectId) job.resolvedProjectId = payload.resolvedProjectId;
        if (payload.resolvedAgent) job.resolvedAgent = payload.resolvedAgent;
        if (payload.promptPreview) job.promptPreview = payload.promptPreview;
        job.logs = [...(job.logs || []), ...(payload.entries || [])].slice(-1500);
      }
      if (ui.fullJobLogs.has(payload.jobId)) {
        const arr = ui.fullJobLogs.get(payload.jobId);
        arr.push(...(payload.entries || []));
      }
      if (ui.activeTab === 'outputs' && ui.selectedOutputItemKey === `job:${payload.jobId}`) {
        renderOutputDetail();
      } else {
        renderMiniJobs();
      }
    } catch {}
  });
}

// --- Render All ---

function renderAll() {
  if (!ui.state) return;
  renderTopbarAndKpis();
  renderLaunchpad();
  renderMiniJobs();
  if (ui.activeTab === 'outputs') renderOutputsTab();
  if (ui.activeTab === 'projects') renderProjectsTab();
  if (ui.activeTab === 'runner') renderRunnerTab();
}

function renderTopbarAndKpis() {
  const { runner, projects, jobs, history } = ui.state;
  const pill = document.getElementById('runner-pill');
  const pillText = document.getElementById('runner-pill-text');
  pill.classList.toggle('online', Boolean(runner.online));
  pill.classList.toggle('offline', !runner.online);
  pillText.textContent = runner.online
    ? `Runner online · ${runner.hostname || 'PC'}`
    : 'Runner offline';

  const activeProjects = projects.filter((p) => p.enabled).length;
  const activeJobs = jobs.filter((j) => ['queued', 'running', 'waiting-agent'].includes(j.status)).length;
  const totalPrs = history.filter((h) => h.status === 'pr-opened' || h.status === 'branch-pushed').length;
  const totalOpenBacklog = projects.reduce((sum, p) => sum + parseBacklogItems(p.backlogContent).filter((i) => !i.done).length, 0);

  document.getElementById('kpi-projects').textContent = `${activeProjects}/${projects.length}`;
  document.getElementById('kpi-projects-sub').textContent = projects.length ? 'sincronizados do PC' : 'conecte o runner';
  document.getElementById('kpi-active').textContent = String(activeJobs);
  document.getElementById('kpi-active-sub').textContent = activeJobs ? `${activeJobs} em andamento ou fila` : 'nenhum job ativo';
  document.getElementById('kpi-prs').textContent = String(totalPrs);
  document.getElementById('kpi-backlog').textContent = String(totalOpenBacklog);

  const badge = document.getElementById('badge-active-jobs');
  badge.textContent = String(activeJobs);
  badge.classList.toggle('hidden', activeJobs === 0);
}

// --- TAB 1: LAUNCHPAD ---

const launchHtmlCache = {
  projects: '',
  modes: '',
  backlog: '',
  outputs: '',
  agents: ''
};

function setHtmlIfChanged(el, cacheKey, html) {
  if (launchHtmlCache[cacheKey] === html) return;
  launchHtmlCache[cacheKey] = html;
  el.innerHTML = html;
}

function predictNextAutoProject(projects) {
  const candidates = (projects || [])
    .filter((p) => p.enabled && p.exists !== false && !p.locked)
    .map((p) => ({
      project: p,
      lastTs: p.lastRun ? new Date(p.lastRun).getTime() : 0
    }))
    .sort((a, b) => a.lastTs - b.lastTs);
  return candidates[0]?.project || null;
}

// Event delegation so SSE re-renders never swallow clicks
document.getElementById('launch-projects-grid').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-project]');
  if (!btn) return;
  const id = btn.dataset.pickProject;
  if (id === 'auto') {
    ui.selectedProjects = new Set(['auto']);
  } else {
    ui.selectedProjects.delete('auto');
    if (ui.selectedProjects.has(id)) {
      ui.selectedProjects.delete(id);
      if (ui.selectedProjects.size === 0) ui.selectedProjects.add('auto');
    } else {
      ui.selectedProjects.add(id);
    }
  }
  renderLaunchpad();
});

document.getElementById('mode-grid').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-mode]');
  if (!btn) return;
  ui.selectedMode = btn.dataset.pickMode;
  renderLaunchpad();
});

document.getElementById('backlog-quick-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-backlog-text]');
  if (!btn) return;
  document.getElementById('custom-prompt').value = btn.dataset.backlogText;
  ui.selectedMode = 'backlog';
  renderLaunchpad();
});

document.getElementById('output-grid').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-output]');
  if (!btn) return;
  ui.selectedOutput = btn.dataset.pickOutput;
  renderLaunchpad();
});

document.getElementById('agent-grid').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-agent]');
  if (!btn) return;
  ui.selectedAgent = btn.dataset.pickAgent;
  renderLaunchpad();
});

function renderLaunchpad() {
  const search = (document.getElementById('launch-project-search').value || '').toLowerCase();
  const projects = ui.state.projects || [];
  const grid = document.getElementById('launch-projects-grid');

  const eligibleCount = projects.filter((p) => p.enabled && p.exists !== false && !p.locked).length;
  const autoSelected = ui.selectedProjects.has('auto');
  let html = `
    <button type="button" class="pick-card ${autoSelected ? 'selected' : ''}" data-pick-project="auto">
      <div class="pick-card-top">
        <span class="pick-card-title">${autoSelected ? '✓ ' : ''}✨ Auto (próximo da fila)</span>
        <span class="badge badge-accent">Smart</span>
      </div>
      <div class="pick-card-stack">Escolhe automaticamente o projeto ativo e clonado há mais tempo sem melhoria e livre de lock.</div>
      <div class="pick-card-meta">
        <span>${eligibleCount} elegíveis</span>
        <span>1 ciclo</span>
      </div>
    </button>
  `;

  for (const p of projects) {
    if (search && !`${p.id} ${p.name} ${p.stack}`.toLowerCase().includes(search)) continue;
    const isSel = ui.selectedProjects.has(p.id);
    const openBacklog = parseBacklogItems(p.backlogContent).filter((i) => !i.done).length;
    const notCloned = p.exists === false;
    const statusBadge = notCloned
      ? '<span class="badge badge-danger">Não clonado</span>'
      : !p.enabled
        ? '<span class="badge badge-muted">Pausado</span>'
        : p.locked
          ? `<span class="badge badge-warn">Lock (${esc(p.lockedBy || 'ativo')})</span>`
          : '<span class="badge badge-success">Livre</span>';

    html += `
      <button type="button" class="pick-card ${isSel ? 'selected' : ''} ${(!p.enabled || notCloned) ? 'paused' : ''}" data-pick-project="${esc(p.id)}">
        <div class="pick-card-top">
          <span class="pick-card-title">${isSel ? '✓ ' : ''}${esc(p.name || p.id)}</span>
          ${statusBadge}
        </div>
        <div class="pick-card-stack">${esc(p.stack || p.id)}</div>
        <div class="pick-card-meta">
          <span>PRs: ${p.prCount || 0} · Backlog: ${openBacklog}</span>
          <span>${p.lastRun ? p.lastRun.slice(0, 10) : 'nunca'}</span>
        </div>
      </button>
    `;
  }
  setHtmlIfChanged(grid, 'projects', html);

  // Modes
  const modeGrid = document.getElementById('mode-grid');
  const modesHtml = MODES.map((m) => `
    <button type="button" class="choice-card ${ui.selectedMode === m.id ? 'selected' : ''}" data-pick-mode="${m.id}">
      <span class="choice-title">${m.icon} ${esc(m.label)}</span>
      <span class="choice-desc">${esc(m.desc)}</span>
    </button>
  `).join('');
  setHtmlIfChanged(modeGrid, 'modes', modesHtml);

  // Backlog quick pick when 1 specific project is selected
  const quickBox = document.getElementById('backlog-quick-pick');
  const quickList = document.getElementById('backlog-quick-list');
  const chosenIds = [...ui.selectedProjects];
  if (chosenIds.length === 1 && chosenIds[0] !== 'auto') {
    const proj = projects.find((p) => p.id === chosenIds[0]);
    const openItems = parseBacklogItems(proj?.backlogContent).filter((i) => !i.done);
    if (openItems.length > 0 && (ui.selectedMode === 'backlog' || ui.selectedMode === 'auto')) {
      quickBox.classList.remove('hidden');
      const backlogHtml = openItems.slice(0, 8).map((item) => `
        <button type="button" class="chip-btn" data-backlog-text="${esc(item.text)}" title="${esc(item.text)}">
          + ${esc(item.text)}
        </button>
      `).join('');
      setHtmlIfChanged(quickList, 'backlog', backlogHtml);
    } else {
      quickBox.classList.add('hidden');
    }
  } else {
    quickBox.classList.add('hidden');
  }

  // Outputs
  const outGrid = document.getElementById('output-grid');
  const outputsHtml = OUTPUTS.map((o) => `
    <button type="button" class="choice-card ${ui.selectedOutput === o.id ? 'selected' : ''}" data-pick-output="${o.id}">
      <span class="choice-title">${o.icon} ${esc(o.label)}</span>
      <span class="choice-desc">${esc(o.desc)}</span>
    </button>
  `).join('');
  setHtmlIfChanged(outGrid, 'outputs', outputsHtml);

  // Agents
  const caps = ui.state.runner?.capabilities || {};
  const agentGrid = document.getElementById('agent-grid');
  const agentsHtml = AGENTS.map((a) => {
    let hint = '';
    if (a.id === 'claude') hint = caps.claude ? ' · ✅ detectado' : ' · não detectado';
    if (a.id === 'antigravity') hint = caps.antigravity ? ' · ✅ API ativa' : ' · modo assistido';
    return `
      <button type="button" class="choice-card ${ui.selectedAgent === a.id ? 'selected' : ''}" data-pick-agent="${a.id}">
        <span class="choice-title">${a.icon} ${esc(a.label)}<span class="muted" style="font-weight:500;font-size:11px">${hint}</span></span>
        <span class="choice-desc">${esc(a.desc)}</span>
      </button>
    `;
  }).join('');
  setHtmlIfChanged(agentGrid, 'agents', agentsHtml);

  // Summary
  const selList = [...ui.selectedProjects];
  const unclonedSelected = selList
    .filter((id) => id !== 'auto')
    .map((id) => projects.find((p) => p.id === id))
    .filter((p) => p && p.exists === false);
  const nextAuto = selList.includes('auto') ? predictNextAutoProject(projects) : null;
  const modeObj = MODES.find((m) => m.id === ui.selectedMode);
  const outObj = OUTPUTS.find((o) => o.id === ui.selectedOutput);
  const agentObj = AGENTS.find((a) => a.id === ui.selectedAgent);
  const countLabel = selList.length > 1
    ? `${selList.length} projetos (${selList.join(', ')})`
    : selList[0] === 'auto'
      ? (nextAuto ? `auto → ${nextAuto.id}` : 'auto')
      : selList[0];

  document.getElementById('launch-summary').innerHTML = `
    Resumo: <strong>${esc(countLabel)}</strong> · Modo <strong>${esc(modeObj?.label)}</strong> · Saída <strong>${esc(outObj?.label)}</strong> · Agente <strong>${esc(agentObj?.label)}</strong>
    ${unclonedSelected.length > 0 ? `<br><span style="color:var(--danger)">⚠ Projeto não clonado no servidor: ${esc(unclonedSelected.map((p) => p.id).join(', '))}. Vá na aba "Projetos & Backlogs" para clonar primeiro.</span>` : ''}
    ${!ui.state.runner.online ? '<br><span style="color:var(--warn)">⚠ Runner offline — o job ficará na fila e rodará assim que o servidor conectar.</span>' : ''}
  `;
  const launchBtn = document.getElementById('btn-launch-job');
  launchBtn.disabled = unclonedSelected.length > 0;
  launchBtn.textContent =
    selList.length > 1 ? `🚀 Enfileirar ${selList.length} Melhorias` : '🚀 Disparar Melhoria';
}

document.getElementById('launch-project-search').addEventListener('input', () => renderLaunchpad());
document.getElementById('btn-select-auto').addEventListener('click', () => {
  ui.selectedProjects = new Set(['auto']);
  renderLaunchpad();
});

document.getElementById('btn-launch-job').addEventListener('click', async () => {
  const btn = document.getElementById('btn-launch-job');
  btn.disabled = true;
  try {
    const projectIds = [...ui.selectedProjects];
    const customPrompt = document.getElementById('custom-prompt').value.trim();
    const res = await api('/api/jobs', {
      method: 'POST',
      body: JSON.stringify({
        projectIds,
        mode: ui.selectedMode,
        outputMode: ui.selectedOutput,
        agent: ui.selectedAgent,
        customPrompt
      })
    });
    document.getElementById('custom-prompt').value = '';
    toast(res.jobs.length > 1 ? `${res.jobs.length} melhorias enfileiradas!` : 'Melhoria enfileirada!', 'success');
    if (res.jobs[0]) {
      ui.selectedOutputItemKey = `job:${res.jobs[0].id}`;
      switchTab('outputs');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function renderMiniJobs() {
  const list = document.getElementById('mini-jobs-list');
  const items = getCombinedOutputItems().slice(0, 8);
  if (items.length === 0) {
    list.innerHTML = `<p class="muted" style="text-align:center;padding:20px 0">Nenhuma execução registrada ainda.</p>`;
    return;
  }
  list.innerHTML = items.map((it) => {
    const sm = STATUS_META[it.status] || { label: it.status, cls: 'badge-muted' };
    return `
      <button type="button" class="mini-job-item" data-open-output="${esc(it.key)}">
        <div class="mini-job-top">
          <span class="mini-job-title">${esc(it.title)}</span>
          <span class="badge ${sm.cls}">${esc(sm.label)}</span>
        </div>
        <div class="mini-job-meta">
          <span>${esc(it.projectId)}</span>
          <span>· ${esc(it.mode)}</span>
          <span>· ${fmtDate(it.timestamp)}</span>
        </div>
      </button>
    `;
  }).join('');
  list.querySelectorAll('[data-open-output]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.selectedOutputItemKey = btn.dataset.openOutput;
      switchTab('outputs');
    });
  });
}

// --- TAB 2: OUTPUTS & LIVE LOGS ---

function getCombinedOutputItems() {
  const jobs = (ui.state?.jobs || []).map((j) => ({
    key: `job:${j.id}`,
    kind: 'job',
    id: j.id,
    projectId: j.resolvedProjectId || j.projectId,
    mode: j.mode,
    outputMode: j.outputMode,
    agent: j.resolvedAgent || j.agent,
    status: j.status,
    title: j.result?.title || j.customPrompt || `${j.resolvedProjectId || j.projectId} · ${j.mode}`,
    timestamp: j.finishedAt || j.startedAt || j.createdAt,
    runId: j.result?.runId || null,
    prUrl: j.result?.prUrl || null,
    raw: j
  }));

  const jobRunIds = new Set(jobs.map((j) => j.runId).filter(Boolean));
  const historyItems = (ui.state?.history || [])
    .filter((h) => !h.runId || !jobRunIds.has(h.runId))
    .map((h, idx) => ({
      key: `hist:${h.runId || idx}`,
      kind: 'history',
      id: h.runId || String(idx),
      projectId: h.projectId,
      mode: h.mode || 'auto',
      outputMode: h.prUrl ? 'pr' : 'branch-only',
      agent: h.agent || 'hub',
      status: h.status || 'pr-opened',
      title: h.title || h.summary || h.runId,
      timestamp: h.finishedAt || h.startedAt,
      runId: h.runId,
      prUrl: h.prUrl || null,
      raw: h
    }));

  return [...jobs, ...historyItems].sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
}

function renderOutputsTab() {
  const projSelect = document.getElementById('outputs-filter-project');
  const curProj = projSelect.value;
  const projectIds = [...new Set((ui.state.projects || []).map((p) => p.id))];
  projSelect.innerHTML = `<option value="">Todos os projetos</option>` +
    projectIds.map((id) => `<option value="${esc(id)}" ${id === curProj ? 'selected' : ''}>${esc(id)}</option>`).join('');

  const q = (document.getElementById('outputs-search').value || '').toLowerCase();
  const fp = projSelect.value;
  const fs = document.getElementById('outputs-filter-status').value;

  const items = getCombinedOutputItems().filter((it) => {
    if (fp && it.projectId !== fp) return false;
    if (fs === 'active' && !['queued', 'running', 'waiting-agent'].includes(it.status)) return false;
    else if (fs === 'failed' && !['failed', 'aborted', 'cancelled'].includes(it.status)) return false;
    else if (fs && fs !== 'active' && fs !== 'failed' && it.status !== fs) return false;
    if (q) {
      const hay = `${it.projectId} ${it.title} ${it.mode} ${it.agent} ${it.raw?.result?.branch || it.raw?.branch || ''} ${(it.raw?.result?.filesChanged || it.raw?.filesChanged || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!ui.selectedOutputItemKey && items[0]) {
    ui.selectedOutputItemKey = items[0].key;
  }

  const listEl = document.getElementById('outputs-list');
  if (items.length === 0) {
    listEl.innerHTML = `<div class="empty-state"><p class="muted">Nenhuma execução encontrada com os filtros atuais.</p></div>`;
  } else {
    listEl.innerHTML = items.map((it) => {
      const sm = STATUS_META[it.status] || { label: it.status, cls: 'badge-muted' };
      const sel = it.key === ui.selectedOutputItemKey;
      return `
        <button type="button" class="output-row ${sel ? 'selected' : ''}" data-select-output="${esc(it.key)}">
          <div class="output-row-top">
            <span class="output-row-title">${esc(it.title)}</span>
            <span class="badge ${sm.cls}">${esc(sm.label)}</span>
          </div>
          <div class="output-row-sub">
            <span>${esc(it.projectId)} · ${esc(it.mode)} · ${esc(it.agent)}</span>
            <span>${fmtDate(it.timestamp)}</span>
          </div>
        </button>
      `;
    }).join('');
    listEl.querySelectorAll('[data-select-output]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        ui.selectedOutputItemKey = btn.dataset.selectOutput;
        if (ui.selectedOutputItemKey.startsWith('job:')) {
          const jid = ui.selectedOutputItemKey.slice(4);
          try {
            const { job } = await api(`/api/jobs/${encodeURIComponent(jid)}`);
            ui.fullJobLogs.set(jid, job.logs || []);
          } catch {}
        }
        renderOutputsTab();
      });
    });
  }

  renderOutputDetail();
}

function renderOutputDetail() {
  const container = document.getElementById('output-detail');
  const item = getCombinedOutputItems().find((x) => x.key === ui.selectedOutputItemKey);
  if (!item) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📡</div>
        <h3>Selecione uma execução</h3>
        <p class="muted">Veja logs ao vivo, checks, arquivos alterados, relatórios e links diretos de PR.</p>
      </div>
    `;
    return;
  }

  const sm = STATUS_META[item.status] || { label: item.status, cls: 'badge-muted' };
  const isJob = item.kind === 'job';
  const raw = item.raw;
  const result = isJob ? (raw.result || {}) : raw;
  const prUrl = result.prUrl || null;
  const branch = result.branch || null;
  const files = result.filesChanged || [];
  const checks = result.checks || [];
  const summary = result.summary || '';
  const reportMd = result.reportMarkdown || '';
  const errorMsg = result.error || raw.reason || '';
  const logs = isJob ? (ui.fullJobLogs.get(raw.id) || raw.logs || []) : [];

  const canCancel = isJob && ['queued', 'running', 'waiting-agent'].includes(raw.status);
  const canDelete = isJob && raw.status !== 'running';

  container.innerHTML = `
    <div class="detail-header">
      <div style="min-width:0;flex:1">
        <h2>${esc(item.title)}</h2>
        <div class="detail-meta-row">
          <span class="badge ${sm.cls}">${esc(sm.label)}</span>
          <span class="badge badge-muted">📦 ${esc(item.projectId)}</span>
          <span class="badge badge-muted">🎯 ${esc(item.mode)}</span>
          <span class="badge badge-muted">📤 ${esc(item.outputMode)}</span>
          <span class="badge badge-muted">🤖 ${esc(item.agent)}</span>
          ${branch ? `<span class="badge badge-muted mono">🌿 ${esc(branch)}</span>` : ''}
          <span class="muted" style="font-size:12px">⏱ ${fmtDuration(raw.startedAt || raw.createdAt, raw.finishedAt)}</span>
        </div>
      </div>
      <div class="inline-actions">
        ${isJob ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-retry-job">↻ Reexecutar</button>` : ''}
        ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" id="btn-cancel-job">✕ Cancelar</button>` : ''}
        ${canDelete ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-delete-job">🗑️</button>` : ''}
      </div>
    </div>

    ${prUrl ? `
      <div class="pr-banner">
        <div class="pr-banner-text">
          <strong>Pull Request aberto no GitHub</strong>
          <span class="pr-banner-url">${esc(prUrl)}</span>
        </div>
        <a href="${esc(prUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-success btn-sm">Abrir PR ↗</a>
      </div>
    ` : ''}

    ${raw.status === 'waiting-agent' && raw.promptPreview ? `
      <div class="card compact" style="background:var(--info-soft);border-color:rgba(56,189,248,0.35)">
        <div class="card-header" style="margin-bottom:8px">
          <div>
            <h3 style="font-size:14px">🟣 Prompt pronto para o Antigravity</h3>
            <p class="muted">A API local do Antigravity não estava exposta no runner. Copie e cole este prompt no Antigravity — assim que o PR for aberto, o painel sincroniza automaticamente!</p>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-copy-agent-prompt">Copiar Prompt</button>
        </div>
        <pre class="code-block" style="max-height:180px;overflow-y:auto;white-space:pre-wrap">${esc(raw.promptPreview)}</pre>
      </div>
    ` : ''}

    ${errorMsg ? `
      <div class="card compact" style="background:var(--danger-soft);border-color:rgba(239,68,68,0.35);color:var(--danger)">
        <strong>Erro / Motivo:</strong> ${esc(errorMsg)}
      </div>
    ` : ''}

    ${raw.customPrompt ? `
      <div class="detail-section">
        <h4>Foco / Instrução solicitada</h4>
        <div class="card compact" style="background:var(--bg-input)">${esc(raw.customPrompt)}</div>
      </div>
    ` : ''}

    ${summary ? `
      <div class="detail-section">
        <h4>Resumo da entrega</h4>
        <div class="card compact" style="background:var(--bg-input)">${esc(summary)}</div>
      </div>
    ` : ''}

    ${checks.length ? `
      <div class="detail-section">
        <h4>Quality Gates / Checks</h4>
        <div class="files-chips">
          ${checks.map((c) => `
            <span class="badge ${c.ok ? 'badge-success' : 'badge-danger'} mono">${c.ok ? '✅' : '❌'} ${esc(c.cmd)}</span>
          `).join('')}
        </div>
      </div>
    ` : ''}

    ${files.length ? `
      <div class="detail-section">
        <h4>Arquivos alterados (${files.length})</h4>
        <div class="files-chips">
          ${files.map((f) => `<span class="file-chip">${esc(f)}</span>`).join('')}
        </div>
      </div>
    ` : ''}

    ${reportMd ? `
      <div class="detail-section">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <h4>Relatório completo</h4>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-copy-report">Copiar relatório</button>
        </div>
        <div class="report-box">${esc(reportMd)}</div>
      </div>
    ` : ''}

    ${isJob ? `
      <div class="detail-section">
        <div class="console-wrap">
          <div class="console-bar">
            <span>Console em tempo real (${logs.length} linhas)</span>
            <div class="inline-actions">
              <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer">
                <input type="checkbox" id="chk-autoscroll" ${ui.autoScrollLogs ? 'checked' : ''} style="width:auto" />
                Auto-scroll
              </label>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-copy-logs" style="color:#e2e8f0;border-color:#334155">Copiar logs</button>
            </div>
          </div>
          <div class="console-body" id="console-body">
            ${logs.length === 0 ? '<span class="muted">Aguardando saída do runner...</span>' : logs.map((l) => `
              <div class="log-line">
                <span class="log-ts">${esc((l.ts || '').slice(11, 19))}</span>
                <span class="log-${esc(l.level || 'info')}">${esc(l.text)}</span>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    ` : ''}
  `;

  const consoleEl = document.getElementById('console-body');
  if (consoleEl && ui.autoScrollLogs) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }

  document.getElementById('chk-autoscroll')?.addEventListener('change', (e) => {
    ui.autoScrollLogs = e.target.checked;
  });
  document.getElementById('btn-copy-logs')?.addEventListener('click', () => {
    copyText(logs.map((l) => `[${l.ts}] ${l.text}`).join('\n'), 'Logs copiados!');
  });
  document.getElementById('btn-copy-report')?.addEventListener('click', () => {
    copyText(reportMd, 'Relatório copiado!');
  });
  document.getElementById('btn-copy-agent-prompt')?.addEventListener('click', () => {
    copyText(raw.promptPreview || '', 'Prompt copiado! Cole no Antigravity.');
  });
  document.getElementById('btn-cancel-job')?.addEventListener('click', async () => {
    try {
      await api(`/api/jobs/${encodeURIComponent(raw.id)}/cancel`, { method: 'POST' });
      toast('Cancelamento solicitado.', 'info');
    } catch (err) { toast(err.message, 'error'); }
  });
  document.getElementById('btn-retry-job')?.addEventListener('click', async () => {
    try {
      const res = await api(`/api/jobs/${encodeURIComponent(raw.id)}/retry`, { method: 'POST' });
      ui.selectedOutputItemKey = `job:${res.job.id}`;
      toast('Job reenfileirado!', 'success');
    } catch (err) { toast(err.message, 'error'); }
  });
  document.getElementById('btn-delete-job')?.addEventListener('click', async () => {
    try {
      await api(`/api/jobs/${encodeURIComponent(raw.id)}`, { method: 'DELETE' });
      ui.selectedOutputItemKey = null;
      toast('Job removido.', 'info');
    } catch (err) { toast(err.message, 'error'); }
  });
}

document.getElementById('outputs-search').addEventListener('input', () => renderOutputsTab());
document.getElementById('outputs-filter-project').addEventListener('change', () => renderOutputsTab());
document.getElementById('outputs-filter-status').addEventListener('change', () => renderOutputsTab());

// --- TAB 3: PROJECTS & BACKLOGS ---

let ghCardDismissedAt = null;
const selectedGhRepos = new Set();

function renderGithubReposCard() {
  const card = document.getElementById('gh-repos-card');
  const lastGh = ui.state.lastGithubRepos;
  if (!lastGh || (ghCardDismissedAt && ghCardDismissedAt === lastGh.fetchedAt)) {
    card.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  const query = (document.getElementById('gh-repos-search').value || '').trim().toLowerCase();
  const allRepos = lastGh.repos || [];
  const filtered = allRepos.filter((r) => {
    if (!query) return true;
    return `${r.name} ${r.nameWithOwner} ${r.description || ''}`.toLowerCase().includes(query);
  });

  const clonedCount = allRepos.filter((r) => r.cloned).length;
  const availableCount = allRepos.filter((r) => !r.cloned && !r.dirConflict).length;
  const warnText = !lastGh.ghAvailable && lastGh.ghError ? ` · ⚠️ ${lastGh.ghError}` : '';
  document.getElementById('gh-repos-meta').textContent =
    `Destino: ${lastGh.reposDir} · ${clonedCount} já clonado(s) · ${availableCount} disponível(is) · ${fmtDate(lastGh.fetchedAt)}${warnText}`;

  const listEl = document.getElementById('gh-repos-list');
  if (filtered.length === 0) {
    listEl.innerHTML = `<p class="muted">Nenhum repositório encontrado para o filtro atual.</p>`;
  } else {
    listEl.innerHTML = filtered.map((r) => {
      const key = r.nameWithOwner || r.remote || r.name;
      const disabled = r.cloned || r.dirConflict;
      const checked = !disabled && selectedGhRepos.has(key);
      const statusBadge = r.cloned
        ? `<span class="badge badge-success">✅ Já clonado</span>`
        : r.dirConflict
          ? `<span class="badge badge-warn">⚠️ Conflito de pasta</span>`
          : `<span class="badge badge-info">📦 Disponível</span>`;
      return `
        <label class="scan-item" style="${disabled ? 'opacity:0.72' : ''}">
          <input type="checkbox" class="gh-repo-checkbox" data-gh-key="${esc(key)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''} style="width:auto" />
          <div style="flex:1;min-width:0">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong>${esc(r.nameWithOwner || r.name)}</strong>
              ${statusBadge}
              ${r.isPrivate ? '<span class="badge badge-muted">🔒 Privado</span>' : ''}
              ${r.registered ? `<span class="badge badge-accent">No Hub (${esc(r.projectId)})</span>` : ''}
            </div>
            <div class="proj-card-path">
              ${r.cloned ? `Clonado em: ${esc(r.localPath)}` : `Destino: ${esc(r.targetPath)}`}
              ${r.description ? ` · ${esc(r.description)}` : ''}
            </div>
          </div>
        </label>
      `;
    }).join('');

    listEl.querySelectorAll('.gh-repo-checkbox').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.dataset.ghKey;
        if (chk.checked) selectedGhRepos.add(key);
        else selectedGhRepos.delete(key);
        updateCloneSelectedButton();
      });
    });
  }

  updateCloneSelectedButton();
}

function updateCloneSelectedButton() {
  const btn = document.getElementById('btn-clone-selected');
  if (!btn) return;
  const count = selectedGhRepos.size;
  btn.textContent = count > 0 ? `Clonar selecionados (${count})` : 'Clonar selecionados';
  btn.disabled = count === 0;
}

function renderProjectsTab() {
  const defaultDir = ui.state.runner?.scanDir || '/home/ubuntu/repos';
  const scanInput = document.getElementById('scan-dir-input');
  if (!scanInput.value) scanInput.value = defaultDir;
  const cloneInput = document.getElementById('clone-dir-input');
  if (!cloneInput.value) cloneInput.value = defaultDir;

  // Clone result banner
  const cloneBanner = document.getElementById('clone-result-banner');
  const lastClone = ui.state.lastCloneResult;
  if (lastClone && lastClone.finishedAt) {
    cloneBanner.classList.remove('hidden');
    if (lastClone.ok) {
      const items = (lastClone.results || []).map((r) => {
        const icon = r.status === 'cloned' ? '✅' : r.status === 'already-cloned' ? '⏭️' : '❌';
        return `<span class="badge badge-muted">${icon} ${esc(r.nameWithOwner || r.name)}: ${esc(r.status === 'cloned' ? 'clonado' : r.status === 'already-cloned' ? 'já estava clonado' : (r.error || 'erro'))}</span>`;
      }).join(' ');
      cloneBanner.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div>
            <strong>Último clone (${fmtDate(lastClone.finishedAt)}):</strong>
            ${lastClone.cloned} clonado(s), ${lastClone.alreadyCloned} já estava(m) clonado(s), ${lastClone.failed} falha(s).
          </div>
          <div class="inline-actions">${items}</div>
        </div>
      `;
    } else {
      cloneBanner.innerHTML = `<strong>❌ Falha ao clonar (${fmtDate(lastClone.finishedAt)}):</strong> ${esc(lastClone.error || 'Erro desconhecido')}`;
    }
  } else {
    cloneBanner.classList.add('hidden');
  }

  renderGithubReposCard();

  // Last scan results
  const scanCard = document.getElementById('scan-results-card');
  const lastScan = ui.state.lastScan;
  const existingIds = new Set((ui.state.projects || []).map((p) => p.id.toLowerCase()));
  const unadded = (lastScan?.newlyFound || []).filter((r) => !existingIds.has(r.id.toLowerCase()));
  if (lastScan && unadded.length > 0) {
    scanCard.classList.remove('hidden');
    document.getElementById('scan-results-meta').textContent =
      `Pasta: ${lastScan.scannedDir} · ${unadded.length} novo(s) · ${fmtDate(lastScan.scannedAt)}`;
    document.getElementById('scan-results-list').innerHTML = unadded.map((r, idx) => `
      <label class="scan-item">
        <input type="checkbox" class="scan-checkbox" data-scan-idx="${idx}" checked style="width:auto" />
        <div style="flex:1;min-width:0">
          <strong>${esc(r.name || r.id)}</strong> <span class="badge badge-muted">${esc(r.stack)}</span>
          <div class="proj-card-path">${esc(r.path)} · ${esc(r.remote)}</div>
        </div>
      </label>
    `).join('');
  } else {
    scanCard.classList.add('hidden');
  }

  // Projects Grid
  const grid = document.getElementById('projects-manage-grid');
  const projects = ui.state.projects || [];
  if (projects.length === 0) {
    grid.innerHTML = `<div class="card empty-state" style="grid-column:1/-1"><h3>Nenhum projeto sincronizado ainda</h3><p class="muted">Conecte o runner no seu servidor Ubuntu e clique em <strong>Buscar do GitHub</strong> para escolher quais repositórios clonar.</p></div>`;
    return;
  }

  grid.innerHTML = projects.map((p) => {
    const items = parseBacklogItems(p.backlogContent);
    const openCount = items.filter((i) => !i.done).length;
    return `
      <div class="proj-card">
        <div class="proj-card-head">
          <div style="min-width:0">
            <h3>${esc(p.name || p.id)}</h3>
            <div class="proj-card-path">${esc(p.id)} · branch <code>${esc(p.defaultBranch || 'main')}</code></div>
          </div>
          <label class="switch" title="Ativar ou pausar no modo automático">
            <input type="checkbox" data-toggle-project="${esc(p.id)}" ${p.enabled ? 'checked' : ''} />
            <span class="switch-track"></span>
            <span>${p.enabled ? 'Ativo' : 'Pausado'}</span>
          </label>
        </div>

        <div class="muted" style="font-size:12.5px">${esc(p.stack || 'Stack não informada')}</div>

        <div class="detail-meta-row">
          <span class="badge badge-muted">PRs: ${p.prCount || 0}</span>
          <span class="badge ${openCount ? 'badge-accent' : 'badge-muted'}">Backlog: ${openCount} aberto(s)</span>
          ${p.locked ? `<span class="badge badge-warn">🔒 Lock (${esc(p.lockedBy)})</span>` : '<span class="badge badge-success">Livre</span>'}
          ${p.exists === false ? '<span class="badge badge-danger">Não clonado no servidor</span>' : '<span class="badge badge-success">Clonado</span>'}
        </div>

        <div style="font-size:12px" class="muted">
          <strong>Checks:</strong> ${(p.checks || []).length ? p.checks.map((c) => `<code>${esc(c)}</code>`).join(', ') : 'nenhum'}
        </div>

        <div class="proj-card-actions">
          ${p.exists !== false ? `<button type="button" class="btn btn-primary btn-sm" data-launch-project="${esc(p.id)}">🚀 Melhorar</button>` : ''}
          ${p.exists === false && p.remote ? `<button type="button" class="btn btn-success btn-sm" data-clone-project="${esc(p.id)}">📥 Clonar</button>` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-open-backlog="${esc(p.id)}">📋 Backlog (${openCount})</button>
          <button type="button" class="btn btn-ghost btn-sm" data-edit-project="${esc(p.id)}">⚙️ Configurar</button>
          ${p.locked ? `<button type="button" class="btn btn-danger btn-sm" data-release-lock="${esc(p.id)}">🔓 Liberar Lock</button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('[data-launch-project]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.launchProject;
      ui.selectedProjects = new Set([id]);
      switchTab('launch');
      toast(`Projeto "${id}" selecionado para melhoria.`, 'info');
    });
  });

  grid.querySelectorAll('[data-clone-project]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.cloneProject;
      const proj = projects.find((x) => x.id === id);
      if (!proj) return;
      const dir = document.getElementById('clone-dir-input').value.trim();
      try {
        await api('/api/repos/clone', {
          method: 'POST',
          body: JSON.stringify({
            dir,
            repos: [{ id: proj.id, name: proj.id, folderName: proj.id, remote: proj.remote, defaultBranch: proj.defaultBranch || 'main' }]
          })
        });
        toast(`Verificando e clonando ${proj.id} no servidor...`, 'info');
      } catch (err) { toast(err.message, 'error'); }
    });
  });

  grid.querySelectorAll('[data-toggle-project]').forEach((chk) => {
    chk.addEventListener('change', async () => {
      const id = chk.dataset.toggleProject;
      try {
        await api(`/api/projects/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: chk.checked })
        });
        toast(`${id} ${chk.checked ? 'ativado' : 'pausado'}.`, 'success');
      } catch (err) { toast(err.message, 'error'); }
    });
  });

  grid.querySelectorAll('[data-open-backlog]').forEach((btn) => {
    btn.addEventListener('click', () => openBacklogModal(btn.dataset.openBacklog));
  });

  grid.querySelectorAll('[data-edit-project]').forEach((btn) => {
    btn.addEventListener('click', () => openProjectConfigModal(btn.dataset.editProject));
  });

  grid.querySelectorAll('[data-release-lock]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.releaseLock;
      try {
        await api(`/api/locks/${encodeURIComponent(id)}/release`, { method: 'POST' });
        toast(`Liberação de lock enviada para ${id}.`, 'info');
      } catch (err) { toast(err.message, 'error'); }
    });
  });
}

document.getElementById('btn-fetch-gh-repos').addEventListener('click', async () => {
  const dir = document.getElementById('clone-dir-input').value.trim();
  ghCardDismissedAt = null;
  try {
    await api('/api/github/repos', { method: 'POST', body: JSON.stringify({ dir }) });
    toast(ui.state.runner.online ? 'Consultando GitHub e verificando clones locais...' : 'Consulta enfileirada (aguardando runner conectar).', 'info');
  } catch (err) { toast(err.message, 'error'); }
});

document.getElementById('gh-repos-search').addEventListener('input', () => renderGithubReposCard());

document.getElementById('btn-gh-select-available').addEventListener('click', () => {
  const repos = ui.state.lastGithubRepos?.repos || [];
  for (const r of repos) {
    if (!r.cloned && !r.dirConflict) {
      selectedGhRepos.add(r.nameWithOwner || r.remote || r.name);
    }
  }
  renderGithubReposCard();
});

document.getElementById('btn-gh-clear-selection').addEventListener('click', () => {
  selectedGhRepos.clear();
  renderGithubReposCard();
});

document.getElementById('btn-dismiss-gh').addEventListener('click', () => {
  ghCardDismissedAt = ui.state.lastGithubRepos?.fetchedAt || 'dismissed';
  document.getElementById('gh-repos-card').classList.add('hidden');
});

document.getElementById('btn-clone-selected').addEventListener('click', async () => {
  const allRepos = ui.state.lastGithubRepos?.repos || [];
  const chosen = allRepos.filter((r) => !r.cloned && !r.dirConflict && selectedGhRepos.has(r.nameWithOwner || r.remote || r.name));
  if (chosen.length === 0) return toast('Selecione ao menos um repositório disponível.', 'error');
  const dir = document.getElementById('clone-dir-input').value.trim();
  try {
    await api('/api/repos/clone', {
      method: 'POST',
      body: JSON.stringify({
        dir,
        repos: chosen.map((r) => ({
          id: r.projectId || r.name,
          name: r.name,
          folderName: r.projectId || r.name,
          nameWithOwner: r.nameWithOwner,
          remote: r.remote,
          defaultBranch: r.defaultBranch || 'main'
        }))
      })
    });
    selectedGhRepos.clear();
    updateCloneSelectedButton();
    toast(`Verificando e clonando ${chosen.length} repositório(s) no servidor...`, 'success');
  } catch (err) { toast(err.message, 'error'); }
});

document.getElementById('btn-scan-repos').addEventListener('click', async () => {
  const dir = document.getElementById('scan-dir-input').value.trim();
  try {
    await api('/api/scan', { method: 'POST', body: JSON.stringify({ dir }) });
    toast(ui.state.runner.online ? 'Escaneando pasta no servidor...' : 'Scan enfileirado (aguardando runner conectar).', 'info');
  } catch (err) { toast(err.message, 'error'); }
});

document.getElementById('btn-add-scanned').addEventListener('click', async () => {
  const existingIds = new Set((ui.state.projects || []).map((p) => p.id.toLowerCase()));
  const unadded = (ui.state.lastScan?.newlyFound || []).filter((r) => !existingIds.has(r.id.toLowerCase()));
  const chosen = [];
  document.querySelectorAll('.scan-checkbox:checked').forEach((chk) => {
    const item = unadded[Number(chk.dataset.scanIdx)];
    if (item) chosen.push(item);
  });
  if (chosen.length === 0) return toast('Selecione ao menos um repositório.', 'error');
  try {
    await api('/api/projects/add', { method: 'POST', body: JSON.stringify({ projects: chosen }) });
    toast(`Adicionando ${chosen.length} projeto(s) ao projects.json...`, 'success');
  } catch (err) { toast(err.message, 'error'); }
});

document.getElementById('btn-dismiss-scan').addEventListener('click', () => {
  document.getElementById('scan-results-card').classList.add('hidden');
});

// --- Modals ---

function openModal(title, html) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
}

document.getElementById('modal-close').addEventListener('click', closeModal);
document.getElementById('modal-backdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') closeModal();
});

function openBacklogModal(projectId) {
  const proj = (ui.state.projects || []).find((p) => p.id === projectId);
  if (!proj) return;
  let content = proj.backlogContent || `# Backlog — ${proj.name || proj.id}\n\n## Itens abertos\n`;
  let rawMode = false;

  const renderModalContent = () => {
    const items = parseBacklogItems(content);
    openModal(`📋 Backlog — ${proj.name || proj.id}`, `
      <div class="inline-actions" style="justify-content:space-between">
        <span class="muted" style="font-size:12.5px">Sincroniza direto com <code>${esc(proj.backlogFile || `backlogs/${proj.id}.md`)}</code> no PC.</span>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-md">${rawMode ? 'Modo Lista' : 'Editar Markdown'}</button>
      </div>

      ${!rawMode ? `
        <form id="add-backlog-form" style="display:flex;gap:8px">
          <input id="new-backlog-item" type="text" placeholder="Descreva uma nova melhoria ou feature..." required />
          <button type="submit" class="btn btn-primary btn-sm">+ Adicionar</button>
        </form>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${items.length === 0 ? '<p class="muted">Nenhum item ainda. Adicione acima ou mude para Markdown.</p>' : items.map((it) => `
            <div class="backlog-item-row ${it.done ? 'done' : ''}">
              <input type="checkbox" data-bl-toggle="${it.lineIndex}" ${it.done ? 'checked' : ''} style="width:auto" />
              <span>${esc(it.text)}</span>
              <button type="button" class="btn btn-ghost btn-sm" data-bl-del="${it.lineIndex}" title="Remover">✕</button>
            </div>
          `).join('')}
        </div>
      ` : `
        <textarea id="raw-backlog-editor" rows="12" class="mono">${esc(content)}</textarea>
      `}

      <div class="inline-actions" style="justify-content:flex-end;margin-top:8px">
        <button type="button" class="btn btn-ghost" id="btn-cancel-modal">Cancelar</button>
        <button type="button" class="btn btn-primary" id="btn-save-backlog">💾 Salvar Backlog</button>
      </div>
    `);

    document.getElementById('btn-cancel-modal').addEventListener('click', closeModal);
    document.getElementById('btn-toggle-md').addEventListener('click', () => {
      if (rawMode) content = document.getElementById('raw-backlog-editor').value;
      rawMode = !rawMode;
      renderModalContent();
    });

    document.getElementById('add-backlog-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const txt = document.getElementById('new-backlog-item').value.trim();
      if (!txt) return;
      const trimmed = content.trimEnd();
      content = `${trimmed}\n- [ ] ${txt}\n`;
      renderModalContent();
    });

    document.querySelectorAll('[data-bl-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.blToggle);
        const lines = content.split(/\r?\n/);
        if (lines[idx] !== undefined) {
          lines[idx] = chk.checked
            ? lines[idx].replace(/\[ \]/, '[x]')
            : lines[idx].replace(/\[[xX]\]/, '[ ]');
          content = lines.join('\n');
        }
        renderModalContent();
      });
    });

    document.querySelectorAll('[data-bl-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.blDel);
        const lines = content.split(/\r?\n/);
        lines.splice(idx, 1);
        content = lines.join('\n');
        renderModalContent();
      });
    });

    document.getElementById('btn-save-backlog').addEventListener('click', async () => {
      if (rawMode) content = document.getElementById('raw-backlog-editor').value;
      try {
        await api(`/api/projects/${encodeURIComponent(projectId)}/backlog`, {
          method: 'PUT',
          body: JSON.stringify({ content })
        });
        toast('Backlog salvo e sincronizado!', 'success');
        closeModal();
      } catch (err) { toast(err.message, 'error'); }
    });
  };

  renderModalContent();
}

function openProjectConfigModal(projectId) {
  const proj = (ui.state.projects || []).find((p) => p.id === projectId);
  if (!proj) return;
  const allModes = ['bugs-tests', 'refactor-perf', 'ux-ui', 'security', 'backlog'];
  const allowed = new Set(proj.allowedModes || allModes);

  openModal(`⚙️ Configurar — ${proj.name || proj.id}`, `
    <label class="field">
      <span>Branch padrão</span>
      <input id="cfg-branch" type="text" value="${esc(proj.defaultBranch || 'main')}" />
    </label>
    <label class="field">
      <span>Checks / Quality Gates (1 comando por linha)</span>
      <textarea id="cfg-checks" rows="4" class="mono">${esc((proj.checks || []).join('\n'))}</textarea>
    </label>
    <div class="field">
      <span>Modos permitidos</span>
      <div class="inline-actions">
        ${allModes.map((m) => `
          <label class="badge badge-muted" style="cursor:pointer;padding:5px 10px">
            <input type="checkbox" class="cfg-mode" value="${m}" ${allowed.has(m) ? 'checked' : ''} style="width:auto" />
            ${m}
          </label>
        `).join('')}
      </div>
    </div>
    <label class="field">
      <span>Notas para o agente</span>
      <textarea id="cfg-notes" rows="3">${esc(proj.notes || '')}</textarea>
    </label>
    <div class="inline-actions" style="justify-content:flex-end">
      <button type="button" class="btn btn-ghost" id="btn-cancel-cfg">Cancelar</button>
      <button type="button" class="btn btn-primary" id="btn-save-cfg">Salvar Configurações</button>
    </div>
  `);

  document.getElementById('btn-cancel-cfg').addEventListener('click', closeModal);
  document.getElementById('btn-save-cfg').addEventListener('click', async () => {
    const defaultBranch = document.getElementById('cfg-branch').value.trim() || 'main';
    const checks = document.getElementById('cfg-checks').value
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const allowedModes = [...document.querySelectorAll('.cfg-mode:checked')].map((c) => c.value);
    const notes = document.getElementById('cfg-notes').value.trim();

    try {
      await api(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ defaultBranch, checks, allowedModes, notes })
      });
      toast('Configurações atualizadas!', 'success');
      closeModal();
    } catch (err) { toast(err.message, 'error'); }
  });
}

// --- TAB 4: RUNNER ---

function renderRunnerTab() {
  const { runner, runnerTokenPreview } = ui.state;
  const badge = document.getElementById('runner-status-badge');
  badge.textContent = runner.online ? 'Online' : 'Offline';
  badge.className = `badge ${runner.online ? 'badge-success' : 'badge-warn'}`;

  const caps = runner.capabilities || {};
  document.getElementById('runner-info-body').innerHTML = `
    <div class="kv-row"><span class="muted">Hostname</span><strong>${esc(runner.hostname || '—')}</strong></div>
    <div class="kv-row"><span class="muted">Sistema</span><span>${esc(runner.osPlatform || '—')}</span></div>
    <div class="kv-row"><span class="muted">Último heartbeat</span><span>${fmtDate(runner.lastSeenAt)}</span></div>
    <div class="kv-row"><span class="muted">Pasta do Hub</span><span class="mono" style="font-size:12px">${esc(runner.hubDir || '—')}</span></div>
    <div class="kv-row"><span class="muted">Pasta dos Repos (REPOS_DIR)</span><span class="mono" style="font-size:12px">${esc(runner.scanDir || '—')}</span></div>
    <div class="kv-row"><span class="muted">Claude Code CLI</span><span class="badge ${caps.claude ? 'badge-success' : 'badge-muted'}">${caps.claude ? 'Detectado' : 'Não detectado'}</span></div>
    <div class="kv-row"><span class="muted">GitHub CLI (gh)</span><span class="badge ${caps.gh ? 'badge-success' : 'badge-muted'}">${caps.gh ? 'Detectado' : 'Não detectado'}</span></div>
    <div class="kv-row"><span class="muted">Antigravity API</span><span class="badge ${caps.antigravity ? 'badge-success' : 'badge-info'}">${caps.antigravity ? 'Conectado' : 'Modo assistido + sync'}</span></div>
  `;

  const token = runnerTokenPreview || '';
  const tokenInput = document.getElementById('runner-token-input');
  tokenInput.value = token;
  tokenInput.type = ui.tokenVisible ? 'text' : 'password';
  document.getElementById('btn-toggle-token').textContent = ui.tokenVisible ? 'Ocultar' : 'Mostrar';

  const envSnippet = [
    `PANEL_URL=${window.location.origin}`,
    `RUNNER_TOKEN=${token || '<cole-seu-RUNNER_TOKEN-do-Coolify>'}`,
    `REPOS_DIR=${runner.scanDir || '/home/ubuntu/repos'}`,
    `POLL_INTERVAL_MS=4000`
  ].join('\n');
  document.getElementById('env-runner-snippet').textContent = envSnippet;
}

document.getElementById('btn-toggle-token').addEventListener('click', () => {
  ui.tokenVisible = !ui.tokenVisible;
  renderRunnerTab();
});
document.getElementById('btn-copy-token').addEventListener('click', () => {
  copyText(document.getElementById('runner-token-input').value, 'RUNNER_TOKEN copiado!');
});
document.getElementById('btn-copy-env').addEventListener('click', () => {
  copyText(document.getElementById('env-runner-snippet').textContent, '.env.runner copiado!');
});

// Boot
checkAuthAndBoot().catch((err) => {
  console.error(err);
  toast(`Erro ao iniciar painel: ${err.message}`, 'error');
});
