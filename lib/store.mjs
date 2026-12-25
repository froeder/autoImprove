import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_JOBS = 120;
const MAX_LOGS_PER_JOB = 1500;
const MAX_COMMANDS = 100;
const RUNNER_ONLINE_WINDOW_MS = 20_000;

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export class PanelStore {
  constructor(dataDir, { runnerTokenEnv = '', sessionSecretEnv = '' } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'state.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.state = this.#load();

    // Ensure persistent secrets exist
    let dirty = false;
    if (runnerTokenEnv) {
      if (this.state.secrets.runnerToken !== runnerTokenEnv) {
        this.state.secrets.runnerToken = runnerTokenEnv;
        dirty = true;
      }
    } else if (!this.state.secrets.runnerToken) {
      this.state.secrets.runnerToken = crypto.randomBytes(24).toString('hex');
      dirty = true;
    }

    if (sessionSecretEnv) {
      if (this.state.secrets.sessionSecret !== sessionSecretEnv) {
        this.state.secrets.sessionSecret = sessionSecretEnv;
        dirty = true;
      }
    } else if (!this.state.secrets.sessionSecret) {
      this.state.secrets.sessionSecret = crypto.randomBytes(32).toString('hex');
      dirty = true;
    }

    if (dirty) this.save();
  }

  #defaultState() {
    return {
      version: 1,
      secrets: {
        runnerToken: '',
        sessionSecret: ''
      },
      runner: {
        lastSeenAt: null,
        hostname: null,
        osPlatform: null,
        hubDir: null,
        scanDir: '/home/ubuntu/repos',
        runnerVersion: null,
        capabilities: {
          claude: false,
          claudeBin: null,
          antigravity: false,
          gh: false
        }
      },
      projects: [],
      locks: [],
      history: [],
      jobs: [],
      commands: [],
      lastScan: null,
      lastGithubRepos: null,
      lastCloneResult: null,
      updatedAt: nowIso()
    };
  }

  #load() {
    if (!fs.existsSync(this.statePath)) {
      return this.#defaultState();
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      const base = this.#defaultState();
      return {
        ...base,
        ...raw,
        secrets: { ...base.secrets, ...(raw.secrets || {}) },
        runner: {
          ...base.runner,
          ...(raw.runner || {}),
          capabilities: { ...base.runner.capabilities, ...(raw.runner?.capabilities || {}) }
        },
        projects: Array.isArray(raw.projects) ? raw.projects : [],
        locks: Array.isArray(raw.locks) ? raw.locks : [],
        history: Array.isArray(raw.history) ? raw.history : [],
        jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
        commands: Array.isArray(raw.commands) ? raw.commands : []
      };
    } catch {
      return this.#defaultState();
    }
  }

  save() {
    this.state.updatedAt = nowIso();
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  getRunnerToken() {
    return this.state.secrets.runnerToken;
  }

  getSessionSecret() {
    return this.state.secrets.sessionSecret;
  }

  isRunnerOnline() {
    if (!this.state.runner.lastSeenAt) return false;
    const age = Date.now() - new Date(this.state.runner.lastSeenAt).getTime();
    return Number.isFinite(age) && age <= RUNNER_ONLINE_WINDOW_MS;
  }

  getPublicSnapshot({ includeRunnerToken = false } = {}) {
    return {
      runner: {
        ...this.state.runner,
        online: this.isRunnerOnline()
      },
      projects: this.state.projects,
      locks: this.state.locks,
      history: this.state.history,
      jobs: this.state.jobs.map((j) => ({
        ...j,
        logCount: j.logs.length,
        // Send tail in full snapshot to keep payload snappy; full logs fetched on demand or streamed
        logs: j.logs.slice(-200)
      })),
      pendingCommands: this.state.commands.filter((c) => c.status === 'pending'),
      lastScan: this.state.lastScan,
      lastGithubRepos: this.state.lastGithubRepos,
      lastCloneResult: this.state.lastCloneResult,
      runnerTokenPreview: includeRunnerToken ? this.state.secrets.runnerToken : undefined,
      updatedAt: this.state.updatedAt
    };
  }

  // --- Jobs ---

  createJob({ projectId = 'auto', mode = 'auto', outputMode = 'pr', agent = 'auto', customPrompt = '' }) {
    const validModes = new Set(['auto', 'bugs-tests', 'refactor-perf', 'ux-ui', 'security', 'backlog']);
    const validOutputs = new Set(['pr', 'pr-draft', 'branch-only', 'report-only']);
    const validAgents = new Set(['auto', 'claude', 'antigravity']);

    const job = {
      id: makeId('job'),
      projectId: String(projectId || 'auto').trim(),
      mode: validModes.has(mode) ? mode : 'auto',
      outputMode: validOutputs.has(outputMode) ? outputMode : 'pr',
      agent: validAgents.has(agent) ? agent : 'auto',
      customPrompt: String(customPrompt || '').trim().slice(0, 4000),
      status: 'queued',
      cancelRequested: false,
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      runnerHost: null,
      promptPreview: null,
      logs: [
        {
          ts: nowIso(),
          level: 'info',
          text: `Job enfileirado: projeto=${projectId}, modo=${mode}, saída=${outputMode}, agente=${agent}`
        }
      ],
      result: null
    };

    this.state.jobs.unshift(job);
    if (this.state.jobs.length > MAX_JOBS) {
      this.state.jobs = this.state.jobs.slice(0, MAX_JOBS);
    }
    this.save();
    return job;
  }

  getJob(jobId) {
    return this.state.jobs.find((j) => j.id === jobId) || null;
  }

  claimNextJob(hostname = 'local-pc') {
    const queued = [...this.state.jobs].reverse().find((j) => j.status === 'queued' && !j.cancelRequested);
    if (!queued) return null;
    queued.status = 'running';
    queued.startedAt = nowIso();
    queued.runnerHost = hostname;
    queued.logs.push({
      ts: nowIso(),
      level: 'info',
      text: `Runner (${hostname}) assumiu o job e iniciou a execução.`
    });
    this.save();
    return queued;
  }

  appendJobLogs(jobId, entries = [], meta = {}) {
    const job = this.getJob(jobId);
    if (!job) return null;

    if (meta.status && !['cancelled'].includes(job.status)) {
      job.status = meta.status;
    }
    if (meta.promptPreview) {
      job.promptPreview = String(meta.promptPreview);
    }
    if (meta.resolvedProjectId) {
      job.resolvedProjectId = String(meta.resolvedProjectId);
    }
    if (meta.resolvedAgent) {
      job.resolvedAgent = String(meta.resolvedAgent);
    }

    const added = [];
    for (const entry of entries) {
      if (!entry || typeof entry.text !== 'string' || !entry.text.trim()) continue;
      const item = {
        ts: entry.ts || nowIso(),
        level: entry.level || 'info',
        text: entry.text.slice(0, 4000)
      };
      job.logs.push(item);
      added.push(item);
    }
    if (job.logs.length > MAX_LOGS_PER_JOB) {
      job.logs = job.logs.slice(-MAX_LOGS_PER_JOB);
    }
    this.save();
    return { job, added };
  }

  completeJob(jobId, { status = 'pr-opened', result = null, finalLog = null } = {}) {
    const job = this.getJob(jobId);
    if (!job) return null;
    job.status = status;
    job.finishedAt = nowIso();
    job.result = result || job.result;
    if (finalLog) {
      job.logs.push({ ts: nowIso(), level: status === 'failed' ? 'error' : 'success', text: finalLog });
    }
    this.save();
    return job;
  }

  cancelJob(jobId) {
    const job = this.getJob(jobId);
    if (!job) return null;
    if (job.status === 'queued' || job.status === 'waiting-agent') {
      job.status = 'cancelled';
      job.cancelRequested = true;
      job.finishedAt = nowIso();
      job.logs.push({ ts: nowIso(), level: 'warn', text: 'Job cancelado pelo usuário antes da conclusão.' });
    } else if (job.status === 'running') {
      job.cancelRequested = true;
      job.logs.push({ ts: nowIso(), level: 'warn', text: 'Cancelamento solicitado; aguardando o runner encerrar o processo...' });
    }
    this.save();
    return job;
  }

  deleteJob(jobId) {
    const idx = this.state.jobs.findIndex((j) => j.id === jobId);
    if (idx === -1) return false;
    const job = this.state.jobs[idx];
    if (job.status === 'running') {
      throw new Error('Não é possível remover um job em execução. Cancele primeiro.');
    }
    this.state.jobs.splice(idx, 1);
    this.save();
    return true;
  }

  // --- Commands for Runner ---

  enqueueCommand(type, payload = {}) {
    const cmd = {
      id: makeId('cmd'),
      type,
      payload,
      status: 'pending',
      createdAt: nowIso(),
      finishedAt: null,
      result: null,
      error: null
    };
    this.state.commands.push(cmd);
    if (this.state.commands.length > MAX_COMMANDS) {
      this.state.commands = this.state.commands.slice(-MAX_COMMANDS);
    }

    // Apply optimistic local updates for snappy UX
    if (type === 'update-project' && payload.projectId) {
      const p = this.state.projects.find((x) => x.id === payload.projectId);
      if (p) {
        if (typeof payload.enabled === 'boolean') p.enabled = payload.enabled;
        if (Array.isArray(payload.checks)) p.checks = payload.checks;
        if (Array.isArray(payload.allowedModes)) p.allowedModes = payload.allowedModes;
        if (typeof payload.defaultBranch === 'string') p.defaultBranch = payload.defaultBranch;
        if (typeof payload.notes === 'string') p.notes = payload.notes;
      }
    } else if (type === 'save-backlog' && payload.projectId) {
      const p = this.state.projects.find((x) => x.id === payload.projectId);
      if (p) p.backlogContent = String(payload.content ?? '');
    }

    this.save();
    return cmd;
  }

  completeCommand(cmdId, { ok = true, result = null, error = null } = {}) {
    const cmd = this.state.commands.find((c) => c.id === cmdId);
    if (!cmd) return null;
    cmd.status = ok ? 'done' : 'error';
    cmd.finishedAt = nowIso();
    cmd.result = result;
    cmd.error = error;

    if (ok && cmd.type === 'scan-repos' && result) {
      this.state.lastScan = {
        scannedDir: result.scannedDir,
        newlyFound: result.newlyFound || [],
        scannedAt: nowIso()
      };
    }

    if (ok && cmd.type === 'list-github-repos' && result) {
      this.state.lastGithubRepos = {
        reposDir: result.reposDir,
        repos: result.repos || [],
        ghAvailable: Boolean(result.ghAvailable),
        ghError: result.ghError || null,
        fetchedAt: nowIso()
      };
    }

    if (cmd.type === 'clone-repos') {
      this.state.lastCloneResult = {
        ok,
        error: ok ? null : error,
        reposDir: result?.reposDir || null,
        cloned: result?.cloned || 0,
        alreadyCloned: result?.alreadyCloned || 0,
        failed: result?.failed || 0,
        results: result?.results || [],
        finishedAt: nowIso()
      };
      if (ok && result?.githubRepos) {
        this.state.lastGithubRepos = {
          reposDir: result.githubRepos.reposDir,
          repos: result.githubRepos.repos || [],
          ghAvailable: Boolean(result.githubRepos.ghAvailable),
          ghError: result.githubRepos.ghError || null,
          fetchedAt: nowIso()
        };
      }
    }

    this.save();
    return cmd;
  }

  // --- Runner Sync ---

  applyRunnerSync(payload = {}) {
    this.state.runner = {
      ...this.state.runner,
      lastSeenAt: nowIso(),
      hostname: payload.hostname || this.state.runner.hostname,
      osPlatform: payload.osPlatform || this.state.runner.osPlatform,
      hubDir: payload.hubDir || this.state.runner.hubDir,
      scanDir: payload.scanDir || this.state.runner.scanDir,
      runnerVersion: payload.runnerVersion || this.state.runner.runnerVersion,
      capabilities: {
        ...this.state.runner.capabilities,
        ...(payload.capabilities || {})
      }
    };

    if (Array.isArray(payload.projects)) {
      const nextProjects = payload.projects.map((p) => ({ ...p }));
      // Re-apply still-pending optimistic updates so the UI never flickers back to stale runner values
      for (const cmd of this.state.commands) {
        if (cmd.status !== 'pending' || !cmd.payload?.projectId) continue;
        const proj = nextProjects.find((x) => x.id === cmd.payload.projectId);
        if (!proj) continue;
        if (cmd.type === 'update-project') {
          if (typeof cmd.payload.enabled === 'boolean') proj.enabled = cmd.payload.enabled;
          if (Array.isArray(cmd.payload.checks)) proj.checks = cmd.payload.checks;
          if (Array.isArray(cmd.payload.allowedModes)) proj.allowedModes = cmd.payload.allowedModes;
          if (typeof cmd.payload.defaultBranch === 'string') proj.defaultBranch = cmd.payload.defaultBranch;
          if (typeof cmd.payload.notes === 'string') proj.notes = cmd.payload.notes;
        } else if (cmd.type === 'save-backlog') {
          proj.backlogContent = String(cmd.payload.content ?? '');
        }
      }
      this.state.projects = nextProjects;
    }
    if (Array.isArray(payload.locks)) {
      this.state.locks = payload.locks;
    }
    if (Array.isArray(payload.history)) {
      this.state.history = payload.history;
      // Auto-resolve any waiting-agent jobs if matching history arrived after job started
      for (const job of this.state.jobs) {
        if (job.status !== 'waiting-agent' || !job.startedAt) continue;
        const match = payload.history.find((h) => {
          if (!h.finishedAt || h.finishedAt <= job.startedAt) return false;
          if (job.projectId !== 'auto' && h.projectId !== job.projectId) return false;
          return true;
        });
        if (match) {
          job.status = match.status || 'pr-opened';
          job.finishedAt = match.finishedAt;
          job.result = {
            runId: match.runId,
            prUrl: match.prUrl || null,
            branch: match.branch || null,
            title: match.title || null,
            summary: match.summary || null,
            filesChanged: match.filesChanged || [],
            checks: match.checks || []
          };
          job.logs.push({
            ts: nowIso(),
            level: 'success',
            text: `Resultado sincronizado automaticamente do histórico (${match.prUrl || match.branch || match.status}).`
          });
        }
      }
    }

    this.save();

    const pendingCommands = this.state.commands.filter((c) => c.status === 'pending');
    const cancelledJobIds = this.state.jobs
      .filter((j) => j.status === 'running' && j.cancelRequested)
      .map((j) => j.id);
    const hasQueuedJobs = this.state.jobs.some((j) => j.status === 'queued' && !j.cancelRequested);

    return { pendingCommands, cancelledJobIds, hasQueuedJobs };
  }
}
