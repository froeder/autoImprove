#!/usr/bin/env node
/**
 * Auto-Improver Hub CLI
 * Gerencia worktrees isolados, locks anti-conflito (Antigravity + Claude),
 * quality gates, histórico anti-repetição e abertura automática de PRs via `gh`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const HUB_DIR = path.dirname(__filename);
const CONFIG_PATH = path.join(HUB_DIR, 'projects.json');
const WORKTREES_DIR = path.join(HUB_DIR, '.worktrees');
const LOCKS_DIR = path.join(HUB_DIR, 'locks');
const RUNS_DIR = path.join(HUB_DIR, '.runs');
const HISTORY_DIR = path.join(HUB_DIR, 'history');
const DASHBOARD_PATH = path.join(HUB_DIR, 'DASHBOARD.md');

const VALID_MODES = ['bugs-tests', 'refactor-perf', 'ux-ui', 'security', 'backlog', 'auto'];
const FORBIDDEN_COMMIT_PATTERNS = [
  /(^|\/)\.env($|\.(?!example$|sample$|template$))/i,
  /client_secret.*\.json$/i,
  /serviceAccount.*\.json$/i,
  /\.keystore$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)node_modules(\/|$)/i
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function defaultReposDir() {
  if (process.env.REPOS_DIR) return path.resolve(process.env.REPOS_DIR);
  if (process.env.SCAN_DIR) return path.resolve(process.env.SCAN_DIR);
  if (process.platform === 'win32') return path.dirname(HUB_DIR);
  return path.join(os.homedir(), 'repos');
}

function repoExists(project) {
  return Boolean(project?.path && fs.existsSync(path.join(project.path, '.git')));
}

function normalizeRemoteUrl(url) {
  if (!url) return '';
  let s = String(url).trim().toLowerCase();
  s = s.replace(/^ssh:\/\//, '');
  s = s.replace(/^https?:\/\//, '');
  s = s.replace(/^git@([^:]+):/, '$1/');
  s = s.replace(/^[^@/]+@/, '');
  s = s.replace(/\.git$/, '');
  s = s.replace(/\/+$/, '');
  return s;
}

function extractRepoNameFromRemote(url) {
  const norm = normalizeRemoteUrl(url);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

function extractOwnerRepoFromRemote(url) {
  const norm = normalizeRemoteUrl(url);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return '';
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const examplePath = path.join(HUB_DIR, 'projects.example.json');
    if (fs.existsSync(examplePath)) {
      fs.copyFileSync(examplePath, CONFIG_PATH);
    } else {
      throw new Error(`projects.json não encontrado em ${CONFIG_PATH}`);
    }
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function execBin(bin, binArgs, opts = {}) {
  return execFileSync(bin, binArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts
  }).trim();
}

function tryExecBin(bin, binArgs, opts = {}) {
  try {
    return { ok: true, stdout: execBin(bin, binArgs, opts), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || '').toString().trim(),
      status: err.status ?? 1
    };
  }
}

function runShellCheck(cmd, cwd) {
  const res = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return {
    cmd,
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim()
  };
}

function slugify(text) {
  return String(text || 'melhoria')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'melhoria';
}

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function historyFileFor(projectId) {
  ensureDir(HISTORY_DIR);
  return path.join(HISTORY_DIR, `${projectId}.jsonl`);
}

function readHistory(projectId, limit = 15) {
  const file = historyFileFor(projectId);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
  return parsed.slice(-limit);
}

function appendHistory(projectId, entry) {
  const file = historyFileFor(projectId);
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
}

function readAllHistory() {
  ensureDir(HISTORY_DIR);
  const all = [];
  for (const f of fs.readdirSync(HISTORY_DIR)) {
    if (!f.endsWith('.jsonl')) continue;
    const id = f.replace(/\.jsonl$/, '');
    for (const item of readHistory(id, 500)) {
      all.push({ projectId: id, ...item });
    }
  }
  all.sort((a, b) => (b.finishedAt || '').localeCompare(a.finishedAt || ''));
  return all;
}

function lockFileFor(projectId) {
  ensureDir(LOCKS_DIR);
  return path.join(LOCKS_DIR, `${projectId}.json`);
}

function getLock(projectId, staleMinutes = 120) {
  const lf = lockFileFor(projectId);
  if (!fs.existsSync(lf)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(lf, 'utf8'));
    const ageMs = Date.now() - new Date(data.startedAt).getTime();
    const stale = Number.isFinite(ageMs) && ageMs > staleMinutes * 60_000;
    return { ...data, stale, ageMinutes: Math.round(ageMs / 60_000) };
  } catch {
    return { stale: true };
  }
}

function acquireLock(projectId, info, staleMinutes = 120, force = false) {
  const existing = getLock(projectId, staleMinutes);
  if (existing && !existing.stale && !force) {
    throw new Error(
      `Projeto "${projectId}" já está em uso por ${existing.agent || 'outro agente'} (runId=${existing.runId}, há ${existing.ageMinutes} min). Use --force para sobrescrever ou escolha outro projeto.`
    );
  }
  fs.writeFileSync(lockFileFor(projectId), JSON.stringify(info, null, 2) + '\n', 'utf8');
}

function releaseLock(projectId, runId = null) {
  const lf = lockFileFor(projectId);
  if (!fs.existsSync(lf)) return;
  if (runId) {
    try {
      const data = JSON.parse(fs.readFileSync(lf, 'utf8'));
      if (data.runId && data.runId !== runId) return;
    } catch {
      // remove anyway
    }
  }
  fs.rmSync(lf, { force: true });
}

function runFileFor(runId) {
  ensureDir(RUNS_DIR);
  return path.join(RUNS_DIR, `${runId}.json`);
}

function saveRun(run) {
  fs.writeFileSync(runFileFor(run.runId), JSON.stringify(run, null, 2) + '\n', 'utf8');
}

function loadRun(runId) {
  const rf = runFileFor(runId);
  if (!fs.existsSync(rf)) {
    throw new Error(`Execução "${runId}" não encontrada em ${RUNS_DIR}`);
  }
  return JSON.parse(fs.readFileSync(rf, 'utf8'));
}

function removeJunctionSafe(linkPath) {
  if (!linkPath || !fs.existsSync(linkPath)) return;
  const stat = fs.lstatSync(linkPath);
  if (!stat.isSymbolicLink()) return;
  try {
    fs.rmdirSync(linkPath);
  } catch {
    fs.unlinkSync(linkPath);
  }
}

function cleanupWorktree(run, deleteBranch = false) {
  if (run.linkedNodeModules) {
    removeJunctionSafe(run.linkedNodeModules);
  }
  if (run.worktreePath && fs.existsSync(run.worktreePath)) {
    const rmRes = tryExecBin('git', ['worktree', 'remove', '--force', run.worktreePath], {
      cwd: run.repoPath
    });
    if (!rmRes.ok && fs.existsSync(run.worktreePath)) {
      fs.rmSync(run.worktreePath, { recursive: true, force: true });
      tryExecBin('git', ['worktree', 'prune'], { cwd: run.repoPath });
    }
  } else {
    tryExecBin('git', ['worktree', 'prune'], { cwd: run.repoPath });
  }
  if (deleteBranch && run.branch) {
    tryExecBin('git', ['branch', '-D', run.branch], { cwd: run.repoPath });
  }
  releaseLock(run.projectId, run.runId);
}

function readBacklog(project) {
  if (!project.backlogFile) return '';
  const full = path.isAbsolute(project.backlogFile)
    ? project.backlogFile
    : path.join(HUB_DIR, project.backlogFile);
  if (!fs.existsSync(full)) return '';
  return fs.readFileSync(full, 'utf8').trim();
}

function regenerateDashboard(cfg) {
  const all = readAllHistory();
  const lines = [
    '# Auto-Improver Dashboard',
    '',
    `Atualizado em: \`${new Date().toISOString()}\``,
    '',
    '## Projetos Cadastrados',
    '',
    '| Projeto | Stack | Última melhoria | Total de PRs | Status |',
    '| :--- | :--- | :--- | :---: | :--- |'
  ];

  for (const p of cfg.projects) {
    const hist = readHistory(p.id, 500).filter((h) => h.status === 'pr-opened');
    const last = hist[hist.length - 1];
    const lock = getLock(p.id, cfg.defaults?.staleLockMinutes || 120);
    const status = !p.enabled
      ? 'Pausado'
      : lock && !lock.stale
        ? `Em execução (${lock.agent})`
        : 'Disponível';
    lines.push(
      `| **${p.id}** | ${p.stack || '-'} | ${last ? last.finishedAt.slice(0, 10) : 'Nunca'} | ${hist.length} | ${status} |`
    );
  }

  lines.push('', '## Histórico Recente de PRs', '');
  const prs = all.filter((h) => h.status === 'pr-opened').slice(0, 30);
  if (prs.length === 0) {
    lines.push('_Nenhum PR aberto ainda._');
  } else {
    lines.push('| Data | Projeto | Modo | Agente | Título | PR |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const item of prs) {
      const date = (item.finishedAt || '').slice(0, 16).replace('T', ' ');
      const prLink = item.prUrl ? `[Abrir PR](${item.prUrl})` : '-';
      lines.push(`| ${date} | ${item.projectId} | \`${item.mode}\` | ${item.agent || '-'} | ${item.title || item.summary} | ${prLink} |`);
    }
  }

  lines.push('');
  fs.writeFileSync(DASHBOARD_PATH, lines.join('\n'), 'utf8');
}

function getProject(cfg, id) {
  const p = cfg.projects.find((x) => x.id.toLowerCase() === String(id).toLowerCase());
  if (!p) {
    const ids = cfg.projects.map((x) => x.id).join(', ');
    throw new Error(`Projeto "${id}" não encontrado. Disponíveis: ${ids}`);
  }
  return p;
}

function cmdList(cfg, args) {
  const staleMin = cfg.defaults?.staleLockMinutes || 120;
  const rows = cfg.projects.map((p) => {
    const exists = repoExists(p);
    const hist = readHistory(p.id, 100).filter((h) => h.status === 'pr-opened');
    const last = hist[hist.length - 1];
    const lock = getLock(p.id, staleMin);
    return {
      id: p.id,
      name: p.name,
      enabled: p.enabled,
      exists,
      stack: p.stack,
      checks: p.checks,
      allowedModes: p.allowedModes,
      prCount: hist.length,
      lastRun: last ? last.finishedAt : null,
      locked: Boolean(lock && !lock.stale),
      lockedBy: lock && !lock.stale ? lock.agent : null
    };
  });
  if (args.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.log('\nProjetos no Auto-Improver Hub:\n');
  for (const r of rows) {
    const flags = [
      r.enabled ? 'ativo' : 'pausado',
      r.exists ? 'git ok' : 'REPO AUSENTE',
      r.locked ? `LOCK (${r.lockedBy})` : 'livre'
    ].join(' · ');
    console.log(`- ${r.id.padEnd(15)} [${flags}] | PRs: ${r.prCount} | Último: ${r.lastRun ? r.lastRun.slice(0, 10) : 'nunca'}`);
    console.log(`  Stack: ${r.stack || '-'} | Checks: ${(r.checks || []).join(' && ') || '(nenhum)'}`);
  }
  console.log(`\nModos disponíveis: ${VALID_MODES.join(', ')}\n`);
}

function cmdPick(cfg, args) {
  const staleMin = cfg.defaults?.staleLockMinutes || 120;
  let project;
  if (args.project && args.project !== 'auto') {
    project = getProject(cfg, args.project);
    if (!repoExists(project)) {
      throw new Error(
        `Projeto "${project.id}" não está clonado neste servidor (path="${project.path || ''}"). Clone o repositório na aba Projetos antes de executar.`
      );
    }
  } else {
    const candidates = cfg.projects
      .filter((p) => p.enabled && repoExists(p))
      .filter((p) => {
        const lock = getLock(p.id, staleMin);
        return !lock || lock.stale;
      })
      .map((p) => {
        const hist = readHistory(p.id, 100).filter((h) => h.status === 'pr-opened' || h.status === 'branch-pushed');
        const last = hist[hist.length - 1];
        return { project: p, lastTs: last ? new Date(last.finishedAt).getTime() : 0 };
      })
      .sort((a, b) => a.lastTs - b.lastTs);

    if (candidates.length === 0) {
      throw new Error('Nenhum projeto disponível (todos desabilitados, não clonados ou com lock ativo).');
    }
    project = candidates[0].project;
  }

  const requestedMode = args.mode || 'auto';
  if (!VALID_MODES.includes(requestedMode)) {
    throw new Error(`Modo inválido "${requestedMode}". Use: ${VALID_MODES.join(', ')}`);
  }

  const history = readHistory(project.id, 15);
  const backlog = readBacklog(project);
  const payload = {
    project,
    requestedMode,
    recentHistory: history,
    backlog
  };
  console.log(JSON.stringify(payload, null, 2));
}

function cmdStart(cfg, args) {
  if (!args.project) throw new Error('Informe --project <id>');
  const mode = args.mode || 'auto';
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Modo inválido "${mode}". Use: ${VALID_MODES.join(', ')}`);
  }
  const project = getProject(cfg, args.project);
  if (!repoExists(project)) {
    throw new Error(`Repositório git não encontrado em ${project.path || '(não clonado)'}`);
  }

  const agent = args.agent || 'agent';
  const slug = slugify(args.slug || mode);
  const stamp = timestampSlug();
  const branch = `auto/${mode}-${stamp}-${slug}`;
  const runId = `${project.id}-${stamp}-${slug}`;
  const staleMin = cfg.defaults?.staleLockMinutes || 120;

  acquireLock(
    project.id,
    { runId, projectId: project.id, agent, mode, branch, startedAt: new Date().toISOString() },
    staleMin,
    Boolean(args.force)
  );

  try {
    const defaultBranch = project.defaultBranch || 'main';
    const fetchRes = tryExecBin('git', ['fetch', 'origin', defaultBranch], { cwd: project.path });
    const baseRef = fetchRes.ok ? `origin/${defaultBranch}` : defaultBranch;

    const worktreePath = path.join(WORKTREES_DIR, project.id, `${stamp}-${slug}`);
    ensureDir(path.dirname(worktreePath));

    execBin('git', ['worktree', 'add', '-b', branch, worktreePath, baseRef], { cwd: project.path });

    let linkedNodeModules = null;
    const depMode = project.worktreeDeps || (project.linkNodeModules ? 'junction' : 'none');
    if (depMode === 'junction') {
      const srcNm = path.join(project.path, 'node_modules');
      const dstNm = path.join(worktreePath, 'node_modules');
      if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
        fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
        linkedNodeModules = dstNm;
      }
    } else if (depMode === 'npm-ci') {
      const hasLock = fs.existsSync(path.join(worktreePath, 'package-lock.json'));
      const installCmd = hasLock
        ? 'npm ci --prefer-offline --no-audit --no-fund'
        : 'npm install --prefer-offline --no-audit --no-fund';
      const inst = runShellCheck(installCmd, worktreePath);
      if (!inst.ok) {
        cleanupWorktree({ worktreePath, repoPath: project.path, branch, projectId: project.id, runId }, true);
        throw new Error(`Falha ao instalar dependências no worktree (${installCmd}):\n${inst.stderr || inst.stdout}`);
      }
    }

    for (const setupCmd of project.worktreeSetup || []) {
      const s = runShellCheck(setupCmd, worktreePath);
      if (!s.ok) {
        cleanupWorktree({ worktreePath, repoPath: project.path, branch, projectId: project.id, runId, linkedNodeModules }, true);
        throw new Error(`Falha no worktreeSetup (${setupCmd}):\n${s.stderr || s.stdout}`);
      }
    }

    const run = {
      runId,
      projectId: project.id,
      projectName: project.name,
      repoPath: project.path,
      defaultBranch,
      baseRef,
      fetchedFromOrigin: fetchRes.ok,
      branch,
      mode,
      agent,
      worktreePath,
      linkedNodeModules,
      checks: project.checks || [],
      protectedPaths: project.protectedPaths || [],
      notes: project.notes || '',
      startedAt: new Date().toISOString(),
      status: 'running'
    };
    saveRun(run);
    regenerateDashboard(cfg);

    console.log(
      JSON.stringify(
        {
          ...run,
          recentHistory: readHistory(project.id, 15),
          backlog: readBacklog(project)
        },
        null,
        2
      )
    );
  } catch (err) {
    releaseLock(project.id, runId);
    throw err;
  }
}

function cmdCheck(cfg, args) {
  if (!args.run) throw new Error('Informe --run <runId>');
  const run = loadRun(args.run);
  if (!fs.existsSync(run.worktreePath)) {
    throw new Error(`Worktree não existe mais: ${run.worktreePath}`);
  }
  const results = [];
  let allOk = true;
  for (const cmd of run.checks || []) {
    const r = runShellCheck(cmd, run.worktreePath);
    results.push(r);
    if (!r.ok) allOk = false;
  }
  console.log(JSON.stringify({ runId: run.runId, allOk, results }, null, 2));
  if (!allOk) process.exitCode = 1;
}

function cmdFinish(cfg, args) {
  if (!args.run) throw new Error('Informe --run <runId>');
  if (!args.title) throw new Error('Informe --title "<título do PR>"');

  const run = loadRun(args.run);
  if (!fs.existsSync(run.worktreePath)) {
    throw new Error(`Worktree não existe: ${run.worktreePath}`);
  }

  // 1. Verificar alterações
  const statusOut = execBin('git', ['status', '--porcelain'], { cwd: run.worktreePath });
  if (!statusOut) {
    throw new Error('Nenhuma alteração encontrada no worktree. Use `abort` se quiser descartar.');
  }

  // 2. Bloquear arquivos sensíveis/proibidos
  const changedFiles = statusOut
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const f of changedFiles) {
    const norm = f.replace(/\\/g, '/');
    for (const pat of FORBIDDEN_COMMIT_PATTERNS) {
      if (pat.test(norm)) {
        throw new Error(`Arquivo sensível/proibido detectado no diff: "${f}". Remova antes de finalizar.`);
      }
    }
  }

  // 3. Rodar quality gates
  const checkResults = [];
  if (!args['skip-checks']) {
    for (const cmd of run.checks || []) {
      const r = runShellCheck(cmd, run.worktreePath);
      checkResults.push(r);
      if (!r.ok) {
        console.error(JSON.stringify({ error: 'Quality gate falhou', check: r }, null, 2));
        process.exit(1);
      }
    }
  }

  // 4. Commit
  const commitMsg = args['commit-message'] || `${args.title}\n\n[auto-improve:${run.mode} agent:${run.agent}]`;
  execBin('git', ['add', '-A'], { cwd: run.worktreePath });

  // Double-check staged files against forbidden patterns
  const staged = execBin('git', ['diff', '--cached', '--name-only'], { cwd: run.worktreePath })
    .split(/\r?\n/)
    .filter(Boolean);
  if (staged.length === 0) {
    throw new Error('Nenhum arquivo staged para commit.');
  }
  for (const f of staged) {
    for (const pat of FORBIDDEN_COMMIT_PATTERNS) {
      if (pat.test(f.replace(/\\/g, '/'))) {
        execBin('git', ['reset', 'HEAD', '--', f], { cwd: run.worktreePath });
        throw new Error(`Arquivo proibido staged bloqueado: "${f}".`);
      }
    }
  }

  execBin('git', ['commit', '-m', commitMsg], { cwd: run.worktreePath });

  // 5. Push
  execBin('git', ['push', '-u', 'origin', run.branch], { cwd: run.worktreePath });

  // 6. Garantir label e abrir PR (a menos que --no-pr tenha sido passado)
  const noPr = Boolean(args['no-pr']);
  let prUrl = null;
  if (!noPr) {
    const label = cfg.defaults?.prLabel || 'auto-improve';
    tryExecBin(
      'gh',
      [
        'label', 'create', label,
        '--color', cfg.defaults?.prLabelColor || '5319E7',
        '--description', cfg.defaults?.prLabelDescription || 'Melhoria autônoma gerada pelo Auto-Improver',
        '--force'
      ],
      { cwd: run.worktreePath }
    );

    let bodyFile = args['body-file'];
    let tempBodyFile = null;
    if (!bodyFile) {
      ensureDir(path.join(HUB_DIR, '.tmp'));
      tempBodyFile = path.join(HUB_DIR, '.tmp', `${run.runId}-pr.md`);
      const summary = args.summary || args.title;
      const checksMd = checkResults.length
        ? checkResults.map((c) => `- ✅ \`${c.cmd}\``).join('\n')
        : '- _(sem checks automáticos configurados)_';
      const body = [
        `## Resumo`,
        summary,
        '',
        `## Detalhes`,
        `- **Modo:** \`${run.mode}\``,
        `- **Agente:** \`${run.agent}\``,
        `- **Arquivos alterados (${staged.length}):**`,
        ...staged.slice(0, 20).map((f) => `  - \`${f}\``),
        '',
        `## Validação`,
        checksMd
      ].join('\n');
      fs.writeFileSync(tempBodyFile, body, 'utf8');
      bodyFile = tempBodyFile;
    }

    const isDraft = args.draft ? true : Boolean(cfg.defaults?.prDraft);
    const prArgs = [
      'pr', 'create',
      '--base', run.defaultBranch,
      '--head', run.branch,
      '--title', args.title,
      '--body-file', bodyFile,
      '--label', label
    ];
    if (isDraft) prArgs.push('--draft');

    prUrl = execBin('gh', prArgs, { cwd: run.worktreePath });
    if (tempBodyFile) fs.rmSync(tempBodyFile, { force: true });
  }

  // 7. Registrar histórico + limpar worktree
  const finishedAt = new Date().toISOString();
  const finalStatus = noPr ? 'branch-pushed' : 'pr-opened';
  const record = {
    runId: run.runId,
    projectId: run.projectId,
    mode: run.mode,
    agent: run.agent,
    branch: run.branch,
    title: args.title,
    summary: args.summary || args.title,
    filesChanged: staged,
    checks: checkResults.map((c) => ({ cmd: c.cmd, ok: c.ok })),
    prUrl,
    status: finalStatus,
    startedAt: run.startedAt,
    finishedAt
  };
  appendHistory(run.projectId, record);

  run.status = finalStatus;
  run.prUrl = prUrl;
  run.checksResult = record.checks;
  run.finishedAt = finishedAt;
  saveRun(run);

  cleanupWorktree(run, false);
  regenerateDashboard(cfg);

  console.log(JSON.stringify(record, null, 2));
}

function cmdAbort(cfg, args) {
  if (!args.run) throw new Error('Informe --run <runId>');
  const run = loadRun(args.run);
  cleanupWorktree(run, true);
  run.status = 'aborted';
  run.reason = args.reason || 'abortado manualmente';
  run.finishedAt = new Date().toISOString();
  saveRun(run);

  if (args.record) {
    appendHistory(run.projectId, {
      runId: run.runId,
      projectId: run.projectId,
      mode: run.mode,
      agent: run.agent,
      branch: run.branch,
      summary: run.reason,
      status: 'aborted',
      startedAt: run.startedAt,
      finishedAt: run.finishedAt
    });
  }
  regenerateDashboard(cfg);
  console.log(JSON.stringify({ aborted: true, runId: run.runId, reason: run.reason }, null, 2));
}

function cmdStatus(cfg) {
  regenerateDashboard(cfg);
  ensureDir(LOCKS_DIR);
  const staleMin = cfg.defaults?.staleLockMinutes || 120;
  const locks = fs.readdirSync(LOCKS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => getLock(f.replace(/\.json$/, ''), staleMin))
    .filter(Boolean);
  const recent = readAllHistory().slice(0, 10);
  console.log(JSON.stringify({ activeLocks: locks, recentHistory: recent, dashboard: DASHBOARD_PATH }, null, 2));
}

function detectRepoMetadata(localPath, fallbackName, fallbackRemote = '', fallbackBranch = 'main') {
  const hasPkg = fs.existsSync(path.join(localPath, 'package.json'));
  const hasPy = fs.existsSync(path.join(localPath, 'pyproject.toml')) || fs.existsSync(path.join(localPath, 'requirements.txt'));
  const hasDocker = fs.existsSync(path.join(localPath, 'Dockerfile'));
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const checks = [];
  let stack = 'Outro';

  if (hasPkg) {
    stack = 'Node/JS';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(localPath, 'package.json'), 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const tags = [];
      if (deps.next) tags.push('Next.js');
      else if (deps.vite) tags.push('Vite');
      if (deps.react) tags.push('React');
      if (deps.typescript) tags.push('TypeScript');
      if (deps.prisma) tags.push('Prisma');
      if (tags.length > 0) stack = tags.join(', ');
      if (deps.typescript && fs.existsSync(path.join(localPath, 'tsconfig.json'))) {
        checks.push('npx tsc --noEmit');
      }
      if (pkg.scripts?.test && !String(pkg.scripts.test).includes('no test specified')) {
        checks.push('npm test');
      } else if (pkg.scripts?.build) {
        checks.push('npm run build');
      }
    } catch {}
  } else if (hasPy) {
    stack = hasDocker ? 'Python, Docker' : 'Python';
    checks.push(`${pyBin} -m compileall -q .`);
  } else if (hasDocker) {
    stack = 'Docker';
  }

  let remote = fallbackRemote;
  if (!remote) {
    const r = tryExecBin('git', ['remote', 'get-url', 'origin'], { cwd: localPath });
    if (r.ok) remote = r.stdout;
  }

  let defaultBranch = fallbackBranch || 'main';
  const br = tryExecBin('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: localPath });
  if (br.ok && br.stdout) defaultBranch = br.stdout;

  return {
    id: fallbackName,
    name: fallbackName,
    path: localPath.replace(/\\/g, '/'),
    remote,
    defaultBranch,
    enabled: true,
    stack,
    worktreeDeps: hasPkg ? 'npm-ci' : 'none',
    worktreeSetup: [],
    checks,
    allowedModes: ['bugs-tests', 'refactor-perf', 'ux-ui', 'security', 'backlog'],
    protectedPaths: ['.env*'],
    backlogFile: `backlogs/${fallbackName}.md`
  };
}

function indexLocalClones(cfg, reposDir) {
  const byRemote = new Map();
  const byName = new Map();
  const byPath = new Map();

  const registerDir = (dirPath) => {
    if (!dirPath || !fs.existsSync(path.join(dirPath, '.git'))) return;
    const resolved = path.resolve(dirPath);
    const posix = resolved.replace(/\\/g, '/');
    const base = path.basename(resolved).toLowerCase();
    byPath.set(resolved.toLowerCase(), posix);
    if (!byName.has(base)) byName.set(base, posix);

    const remoteRes = tryExecBin('git', ['remote', 'get-url', 'origin'], { cwd: resolved });
    if (remoteRes.ok && remoteRes.stdout) {
      const norm = normalizeRemoteUrl(remoteRes.stdout);
      if (norm && !byRemote.has(norm)) byRemote.set(norm, posix);
      const repoName = extractRepoNameFromRemote(remoteRes.stdout).toLowerCase();
      if (repoName && !byName.has(repoName)) byName.set(repoName, posix);
    }
  };

  for (const p of cfg.projects || []) {
    if (repoExists(p)) registerDir(p.path);
  }

  if (reposDir && fs.existsSync(reposDir)) {
    for (const entry of fs.readdirSync(reposDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      registerDir(path.join(reposDir, entry.name));
    }
  }

  function findClone(repo = {}) {
    const candidateRemotes = [
      repo.remote,
      repo.url,
      repo.nameWithOwner ? `https://github.com/${repo.nameWithOwner}.git` : ''
    ].map(normalizeRemoteUrl).filter(Boolean);

    for (const norm of candidateRemotes) {
      if (byRemote.has(norm)) {
        return { cloned: true, localPath: byRemote.get(norm), matchedBy: 'remote' };
      }
    }

    const folderName = repo.folderName || repo.id || repo.name || extractRepoNameFromRemote(repo.remote || repo.url) || 'repo';
    const targetPath = path.join(reposDir, folderName);
    const targetPosix = path.resolve(targetPath).replace(/\\/g, '/');

    if (fs.existsSync(path.join(targetPath, '.git'))) {
      return { cloned: true, localPath: targetPosix, matchedBy: 'target-dir' };
    }

    const altNames = [repo.name, repo.id, extractRepoNameFromRemote(repo.remote || repo.url)]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase());
    for (const nm of altNames) {
      if (byName.has(nm)) {
        const existingPath = byName.get(nm);
        const existingRemoteRes = tryExecBin('git', ['remote', 'get-url', 'origin'], { cwd: existingPath });
        const existingNorm = normalizeRemoteUrl(existingRemoteRes.stdout);
        if (!candidateRemotes.length || !existingNorm || candidateRemotes.includes(existingNorm)) {
          return { cloned: true, localPath: existingPath, matchedBy: 'folder-name' };
        }
      }
    }

    const dirConflict = fs.existsSync(targetPath) && !fs.existsSync(path.join(targetPath, '.git'));
    return { cloned: false, localPath: null, targetPath: targetPosix, dirConflict };
  }

  return { byRemote, byName, byPath, findClone };
}

function collectGithubAndConfiguredRepos(cfg, reposDir, { limit = 100, owner = '' } = {}) {
  const index = indexLocalClones(cfg, reposDir);
  const byKey = new Map();

  const projByRemote = new Map();
  const projById = new Map();
  for (const p of cfg.projects || []) {
    projById.set(p.id.toLowerCase(), p);
    const norm = normalizeRemoteUrl(p.remote);
    if (norm) projByRemote.set(norm, p);
  }

  let ghAvailable = false;
  let ghError = null;
  const ghArgs = ['repo', 'list'];
  if (owner) ghArgs.push(owner);
  ghArgs.push('--limit', String(limit), '--json', 'name,nameWithOwner,url,defaultBranchRef,isPrivate,description,updatedAt');

  const ghRes = tryExecBin('gh', ghArgs, { cwd: HUB_DIR });
  if (ghRes.ok) {
    ghAvailable = true;
    try {
      const list = JSON.parse(ghRes.stdout || '[]');
      for (const r of list) {
        const remote = `${r.url}.git`;
        const norm = normalizeRemoteUrl(remote);
        const existingProj = projByRemote.get(norm) || projById.get(String(r.name || '').toLowerCase()) || null;
        const folderName = existingProj?.id || r.name;
        const status = index.findClone({
          id: existingProj?.id,
          name: r.name,
          folderName,
          nameWithOwner: r.nameWithOwner,
          remote,
          url: r.url
        });

        byKey.set(norm || r.name.toLowerCase(), {
          name: r.name,
          nameWithOwner: r.nameWithOwner,
          remote,
          url: r.url,
          defaultBranch: r.defaultBranchRef?.name || existingProj?.defaultBranch || 'main',
          isPrivate: Boolean(r.isPrivate),
          description: r.description || '',
          updatedAt: r.updatedAt || null,
          cloned: status.cloned,
          localPath: status.localPath || null,
          targetPath: status.cloned ? status.localPath : status.targetPath,
          dirConflict: Boolean(status.dirConflict),
          registered: Boolean(existingProj),
          projectId: existingProj?.id || null,
          source: 'github'
        });
      }
    } catch (err) {
      ghError = `Falha ao interpretar saída do gh: ${err.message}`;
    }
  } else {
    ghError = ghRes.stderr || 'GitHub CLI (gh) não autenticado ou não instalado.';
  }

  // Merge configured projects that have a remote even if not returned by gh repo list
  for (const p of cfg.projects || []) {
    if (!p.remote) continue;
    const norm = normalizeRemoteUrl(p.remote);
    if (norm && byKey.has(norm)) continue;
    const ownerRepo = extractOwnerRepoFromRemote(p.remote);
    const repoName = extractRepoNameFromRemote(p.remote) || p.id;
    const status = index.findClone({
      id: p.id,
      name: repoName,
      folderName: p.id,
      nameWithOwner: ownerRepo,
      remote: p.remote
    });
    byKey.set(norm || p.id.toLowerCase(), {
      name: repoName,
      nameWithOwner: ownerRepo || p.id,
      remote: p.remote,
      url: p.remote.replace(/\.git$/, ''),
      defaultBranch: p.defaultBranch || 'main',
      isPrivate: false,
      description: p.stack || '',
      updatedAt: null,
      cloned: status.cloned,
      localPath: status.localPath || null,
      targetPath: status.cloned ? status.localPath : status.targetPath,
      dirConflict: Boolean(status.dirConflict),
      registered: true,
      projectId: p.id,
      source: 'projects.json'
    });
  }

  const repos = [...byKey.values()].sort((a, b) => {
    // Registered uncloned first, then uncloned, then cloned
    const score = (x) => (x.cloned ? 2 : (x.registered ? 0 : 1));
    const diff = score(a) - score(b);
    if (diff !== 0) return diff;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.name.localeCompare(b.name);
  });

  return { repos, reposDir: reposDir.replace(/\\/g, '/'), ghAvailable, ghError };
}

function cmdGhRepos(cfg, args) {
  const reposDir = path.resolve(args.dir || defaultReposDir());
  const limit = Number(args.limit || 100);
  const owner = typeof args.owner === 'string' ? args.owner.trim() : '';
  const data = collectGithubAndConfiguredRepos(cfg, reposDir, { limit, owner });

  if (args.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  console.log(`\nRepositórios disponíveis (pasta destino: ${data.reposDir}):\n`);
  if (!data.ghAvailable && data.ghError) {
    console.log(`⚠️  Aviso gh CLI: ${data.ghError}\n`);
  }
  data.repos.forEach((r, idx) => {
    const tag = r.cloned
      ? `✅ JÁ CLONADO (${r.localPath})`
      : r.dirConflict
        ? `⚠️ CONFLITO DE PASTA (${r.targetPath})`
        : `📦 disponível`;
    const priv = r.isPrivate ? ' [privado]' : '';
    const reg = r.registered ? ` [no Hub: ${r.projectId}]` : '';
    console.log(`${String(idx + 1).padStart(2)}. ${r.nameWithOwner}${priv}${reg} — ${tag}`);
  });
  console.log('\nPara clonar escolhendo interativamente: node improver.mjs clone --interactive\n');
}

function cloneOneRepo(cfg, reposDir, spec) {
  const index = indexLocalClones(cfg, reposDir);
  const projById = new Map((cfg.projects || []).map((p) => [p.id.toLowerCase(), p]));
  const projByRemote = new Map(
    (cfg.projects || []).filter((p) => p.remote).map((p) => [normalizeRemoteUrl(p.remote), p])
  );

  // Resolve spec (can be object or string: project id, owner/repo, or git URL)
  let item = typeof spec === 'string' ? { raw: spec } : { ...spec };
  if (item.raw) {
    const raw = item.raw.trim();
    const byId = projById.get(raw.toLowerCase());
    if (byId) {
      item = {
        id: byId.id,
        name: extractRepoNameFromRemote(byId.remote) || byId.id,
        folderName: byId.id,
        nameWithOwner: extractOwnerRepoFromRemote(byId.remote),
        remote: byId.remote,
        defaultBranch: byId.defaultBranch || 'main'
      };
    } else if (/^https?:\/\/|^git@|^ssh:\/\//i.test(raw)) {
      const repoName = extractRepoNameFromRemote(raw);
      item = {
        name: repoName,
        folderName: repoName,
        nameWithOwner: extractOwnerRepoFromRemote(raw),
        remote: raw
      };
    } else if (raw.includes('/')) {
      const repoName = raw.split('/').pop().replace(/\.git$/, '');
      item = {
        name: repoName,
        folderName: repoName,
        nameWithOwner: raw.replace(/\.git$/, ''),
        remote: `https://github.com/${raw.replace(/\.git$/, '')}.git`
      };
    } else {
      const byNameMatch = (cfg.projects || []).find(
        (p) => extractRepoNameFromRemote(p.remote).toLowerCase() === raw.toLowerCase()
      );
      if (byNameMatch) {
        item = {
          id: byNameMatch.id,
          name: extractRepoNameFromRemote(byNameMatch.remote) || byNameMatch.id,
          folderName: byNameMatch.id,
          nameWithOwner: extractOwnerRepoFromRemote(byNameMatch.remote),
          remote: byNameMatch.remote,
          defaultBranch: byNameMatch.defaultBranch || 'main'
        };
      } else {
        return { target: raw, status: 'error', error: `Não encontrei "${raw}" em projects.json. Informe owner/repo ou URL.` };
      }
    }
  }

  const normRemote = normalizeRemoteUrl(item.remote || item.url || (item.nameWithOwner ? `https://github.com/${item.nameWithOwner}.git` : ''));
  const existingProj = (item.id && projById.get(String(item.id).toLowerCase())) || (normRemote && projByRemote.get(normRemote)) || null;
  const folderName = item.folderName || existingProj?.id || item.name || extractRepoNameFromRemote(item.remote) || 'repo';

  const check = index.findClone({
    id: existingProj?.id || item.id,
    name: item.name || folderName,
    folderName,
    nameWithOwner: item.nameWithOwner,
    remote: item.remote,
    url: item.url
  });

  if (check.cloned) {
    let configUpdated = false;
    if (existingProj) {
      if (path.resolve(existingProj.path || '') !== path.resolve(check.localPath)) {
        existingProj.path = check.localPath;
        configUpdated = true;
      }
    } else {
      const detected = detectRepoMetadata(check.localPath, folderName, item.remote || '', item.defaultBranch || 'main');
      cfg.projects.push(detected);
      configUpdated = true;
    }
    return {
      name: item.name || folderName,
      nameWithOwner: item.nameWithOwner || extractOwnerRepoFromRemote(item.remote),
      projectId: existingProj?.id || folderName,
      status: 'already-cloned',
      localPath: check.localPath,
      matchedBy: check.matchedBy,
      configUpdated,
      message: `Já estava clonado em ${check.localPath} (ignorado).`
    };
  }

  if (check.dirConflict) {
    return {
      name: item.name || folderName,
      nameWithOwner: item.nameWithOwner || extractOwnerRepoFromRemote(item.remote),
      status: 'conflict',
      targetPath: check.targetPath,
      error: `Diretório ${check.targetPath} já existe e não é um repositório Git.`
    };
  }

  if (!item.nameWithOwner && !item.remote) {
    return {
      name: item.name || folderName,
      status: 'error',
      error: 'Remote do GitHub ausente para este repositório.'
    };
  }

  ensureDir(reposDir);
  const targetPath = check.targetPath;

  let cloneRes = item.nameWithOwner
    ? tryExecBin('gh', ['repo', 'clone', item.nameWithOwner, targetPath], { cwd: reposDir })
    : { ok: false, stderr: '' };

  if (!cloneRes.ok && item.remote) {
    cloneRes = tryExecBin('git', ['clone', item.remote, targetPath], { cwd: reposDir });
  }

  if (!cloneRes.ok) {
    return {
      name: item.name || folderName,
      nameWithOwner: item.nameWithOwner || extractOwnerRepoFromRemote(item.remote),
      status: 'error',
      targetPath,
      error: cloneRes.stderr || cloneRes.stdout || 'Falha ao clonar repositório.'
    };
  }

  const detected = detectRepoMetadata(targetPath, folderName, item.remote || '', item.defaultBranch || 'main');
  if (existingProj) {
    existingProj.path = detected.path;
    if (!existingProj.remote && detected.remote) existingProj.remote = detected.remote;
    if (!existingProj.defaultBranch && detected.defaultBranch) existingProj.defaultBranch = detected.defaultBranch;
  } else {
    cfg.projects.push(detected);
  }

  return {
    name: item.name || folderName,
    nameWithOwner: item.nameWithOwner || extractOwnerRepoFromRemote(detected.remote),
    projectId: existingProj?.id || detected.id,
    status: 'cloned',
    localPath: detected.path,
    stack: detected.stack,
    message: `Clonado com sucesso em ${detected.path}.`
  };
}

function askPrompt(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function cmdClone(cfg, args) {
  const reposDir = path.resolve(args.dir || defaultReposDir());
  let specs = [];

  if (args['payload-file']) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(args['payload-file']), 'utf8'));
    specs = Array.isArray(raw) ? raw : (raw.repos || []);
  } else if (args._.length > 1) {
    specs = args._.slice(1);
  } else if (args.interactive || process.stdin.isTTY) {
    const data = collectGithubAndConfiguredRepos(cfg, reposDir, { limit: Number(args.limit || 100) });
    console.log(`\nPasta de destino dos repos: ${data.reposDir}\n`);
    if (!data.ghAvailable && data.ghError) {
      console.log(`⚠️  GitHub CLI indisponível (${data.ghError}). Mostrando apenas repos do projects.json.\n`);
    }
    if (data.repos.length === 0) {
      console.log('Nenhum repositório encontrado.');
      return;
    }

    data.repos.forEach((r, idx) => {
      const statusLabel = r.cloned
        ? `✅ JÁ CLONADO (${r.localPath})`
        : r.dirConflict
          ? `⚠️ CONFLITO (${r.targetPath})`
          : `📦 disponível`;
      const priv = r.isPrivate ? ' [privado]' : '';
      console.log(`  ${String(idx + 1).padStart(2)}. ${r.nameWithOwner}${priv} — ${statusLabel}`);
    });

    const answer = await askPrompt('\nDigite os números para clonar (ex.: 1,3,5), "all" para todos os disponíveis, ou Enter para cancelar: ');
    if (!answer) {
      console.log('Operação cancelada.');
      return;
    }

    if (answer.toLowerCase() === 'all' || answer.toLowerCase() === 'todos') {
      specs = data.repos.filter((r) => !r.cloned && !r.dirConflict);
    } else {
      const indices = answer
        .split(/[\s,;]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= data.repos.length);
      const unique = [...new Set(indices)];
      specs = unique.map((i) => data.repos[i - 1]);
    }

    if (specs.length === 0) {
      console.log('Nenhum repositório válido selecionado.');
      return;
    }
  } else {
    throw new Error('Informe os repositórios para clonar, use --interactive ou --payload-file.');
  }

  const results = [];
  let shouldSave = false;
  for (const spec of specs) {
    const res = cloneOneRepo(cfg, reposDir, spec);
    results.push(res);
    if (res.status === 'cloned' || res.configUpdated) {
      shouldSave = true;
    }
    if (!args.json) {
      const icon = res.status === 'cloned' ? '✅' : res.status === 'already-cloned' ? '⏭️' : '❌';
      console.log(`${icon} ${res.nameWithOwner || res.name || res.target}: ${res.message || res.error}`);
    }
  }

  if (shouldSave) {
    saveConfig(cfg);
    regenerateDashboard(cfg);
  }

  const summary = {
    reposDir: reposDir.replace(/\\/g, '/'),
    cloned: results.filter((r) => r.status === 'cloned').length,
    alreadyCloned: results.filter((r) => r.status === 'already-cloned').length,
    failed: results.filter((r) => r.status === 'error' || r.status === 'conflict').length,
    results
  };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`\nResumo: ${summary.cloned} clonado(s), ${summary.alreadyCloned} já clonado(s), ${summary.failed} falha(s).\n`);
  }
}

function cmdScan(cfg, args) {
  const targetDir = path.resolve(args._[1] || defaultReposDir());
  if (!fs.existsSync(targetDir)) {
    console.log(JSON.stringify({ scannedDir: targetDir, newlyFound: [], added: false }, null, 2));
    return;
  }
  const existingPaths = new Set(cfg.projects.filter((p) => p.path).map((p) => path.resolve(p.path).toLowerCase()));
  const existingRemotes = new Set(cfg.projects.filter((p) => p.remote).map((p) => normalizeRemoteUrl(p.remote)));
  const found = [];

  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const full = path.join(targetDir, entry.name);
    if (path.resolve(full).toLowerCase() === path.resolve(HUB_DIR).toLowerCase()) continue;
    if (!fs.existsSync(path.join(full, '.git'))) continue;
    if (existingPaths.has(path.resolve(full).toLowerCase())) continue;

    const remoteRes = tryExecBin('git', ['remote', 'get-url', 'origin'], { cwd: full });
    if (!remoteRes.ok) continue;
    if (existingRemotes.has(normalizeRemoteUrl(remoteRes.stdout))) continue;

    const item = detectRepoMetadata(full, entry.name, remoteRes.stdout);
    found.push(item);
    if (args.add) {
      cfg.projects.push(item);
    }
  }

  if (args.add && found.length > 0) {
    saveConfig(cfg);
    regenerateDashboard(cfg);
  }
  console.log(JSON.stringify({ scannedDir: targetDir.replace(/\\/g, '/'), newlyFound: found, added: Boolean(args.add) }, null, 2));
}

function printHelp() {
  console.log(`
Auto-Improver Hub CLI

Uso:
  node improver.mjs list [--json]
  node improver.mjs pick [--project <id|auto>] [--mode <modo>]
  node improver.mjs start --project <id> --mode <modo> --slug <slug> [--agent antigravity|claude] [--force]
  node improver.mjs check --run <runId>
  node improver.mjs finish --run <runId> --title "<título>" [--summary "<resumo>"] [--body-file <arquivo.md>] [--draft] [--no-pr]
  node improver.mjs abort --run <runId> [--reason "<motivo>"] [--record]
  node improver.mjs status
  node improver.mjs scan [diretorio] [--add]
  node improver.mjs gh-repos [--dir <pasta>] [--limit 100] [--json]
  node improver.mjs clone [--interactive | <repo1> <repo2> ...] [--dir <pasta>] [--json]

Modos: ${VALID_MODES.join(' | ')}
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || cmd === 'help' || args.help) {
    printHelp();
    return;
  }
  const cfg = loadConfig();
  switch (cmd) {
    case 'list': return cmdList(cfg, args);
    case 'pick': return cmdPick(cfg, args);
    case 'start': return cmdStart(cfg, args);
    case 'check': return cmdCheck(cfg, args);
    case 'finish': return cmdFinish(cfg, args);
    case 'abort': return cmdAbort(cfg, args);
    case 'status': return cmdStatus(cfg);
    case 'scan': return cmdScan(cfg, args);
    case 'gh-repos': return cmdGhRepos(cfg, args);
    case 'clone': return await cmdClone(cfg, args);
    default:
      throw new Error(`Comando desconhecido: ${cmd}`);
  }
}

main().catch((err) => {
  console.error(`[auto-improver] ERRO: ${err.message}`);
  process.exit(1);
});
