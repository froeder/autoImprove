#!/usr/bin/env node
/**
 * Auto-Improver Local Runner Bridge
 * Roda leve no seu PC Windows, conecta de saída ao Painel no Coolify (sem abrir portas),
 * sincroniza projects.json / backlogs / locks / history e executa jobs enfileirados.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const HUB_DIR = path.dirname(__filename);
const CONFIG_PATH = path.join(HUB_DIR, 'projects.json');
const LOCKS_DIR = path.join(HUB_DIR, 'locks');
const HISTORY_DIR = path.join(HUB_DIR, 'history');
const TMP_DIR = path.join(HUB_DIR, '.tmp');
const IMPROVER_PATH = path.join(HUB_DIR, 'improver.mjs');
const RUNNER_VERSION = '1.0.0';

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(HUB_DIR, '.env.runner'));

const PANEL_URL = (process.env.PANEL_URL || '').replace(/\/+$/, '');
const RUNNER_TOKEN = (process.env.RUNNER_TOKEN || '').trim();
const POLL_INTERVAL_MS = Math.max(2000, Number(process.env.POLL_INTERVAL_MS || 4000));
const DEFAULT_SCAN_DIR = process.platform === 'win32'
  ? path.dirname(HUB_DIR)
  : path.join(os.homedir(), 'repos');
const SCAN_DIR = (process.env.REPOS_DIR || process.env.SCAN_DIR || DEFAULT_SCAN_DIR).replace(/\\/g, '/');
const HUB_DIR_POSIX = HUB_DIR.replace(/\\/g, '/');
const HOSTNAME = process.env.RUNNER_NAME || os.hostname();

if (!PANEL_URL || !RUNNER_TOKEN) {
  console.error('[runner] Configure PANEL_URL e RUNNER_TOKEN em .env.runner (ou variáveis de ambiente).');
  console.error('[runner] Exemplo em .env.runner.example ou na aba "Runner" do painel.');
  process.exit(1);
}

// --- Capability Detection ---

function detectClaudeBinary() {
  if (process.env.CLAUDE_BIN && fs.existsSync(process.env.CLAUDE_BIN)) {
    return process.env.CLAUDE_BIN;
  }
  const probe = spawnSync('claude', ['--version'], { shell: true, stdio: 'ignore' });
  if (probe.status === 0) return 'claude';

  // Common Linux / macOS locations (useful under systemd where PATH may be minimal)
  const home = os.homedir();
  const linuxCandidates = [
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.npm-global', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/usr/local/bin/claude',
    '/usr/bin/claude'
  ];
  for (const candidate of linuxCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Check VS Code Claude Code native binary (Windows & Linux)
  const extDir = path.join(home, '.vscode', 'extensions');
  if (fs.existsSync(extDir)) {
    const matches = fs.readdirSync(extDir)
      .filter((d) => d.startsWith('anthropic.claude-code-'))
      .sort()
      .reverse();
    const binName = process.platform === 'win32' ? 'claude.exe' : 'claude';
    for (const dir of matches) {
      const candidate = path.join(extDir, dir, 'resources', 'native-binary', binName);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function detectGh() {
  const probe = spawnSync('gh', ['--version'], { shell: true, stdio: 'ignore' });
  return probe.status === 0;
}

function getCapabilities() {
  const claudeBin = detectClaudeBinary();
  return {
    claude: Boolean(claudeBin),
    claudeBin,
    gh: detectGh(),
    antigravity: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN)
  };
}

// --- Hub File Helpers ---

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const examplePath = path.join(HUB_DIR, 'projects.example.json');
    if (fs.existsSync(examplePath)) {
      fs.copyFileSync(examplePath, CONFIG_PATH);
    } else {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify({ defaults: {}, projects: [] }, null, 2) + '\n', 'utf8');
    }
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function readHistoryFile(projectId, limit = 200) {
  const f = path.join(HISTORY_DIR, `${projectId}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean)
    .slice(-limit);
}

function readAllHistory() {
  if (!fs.existsSync(HISTORY_DIR)) return [];
  const all = [];
  for (const f of fs.readdirSync(HISTORY_DIR)) {
    if (!f.endsWith('.jsonl')) continue;
    const id = f.replace(/\.jsonl$/, '');
    for (const item of readHistoryFile(id, 300)) {
      all.push({ projectId: id, ...item });
    }
  }
  all.sort((a, b) => String(b.finishedAt || '').localeCompare(String(a.finishedAt || '')));
  return all.slice(0, 150);
}

function readLocks(staleMin = 120) {
  if (!fs.existsSync(LOCKS_DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(LOCKS_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(LOCKS_DIR, f), 'utf8'));
      const ageMs = Date.now() - new Date(data.startedAt).getTime();
      const stale = Number.isFinite(ageMs) && ageMs > staleMin * 60_000;
      out.push({ ...data, stale, ageMinutes: Math.round(ageMs / 60_000) });
    } catch {}
  }
  return out;
}

function readBacklogContent(project) {
  const rel = project.backlogFile || `backlogs/${project.id}.md`;
  const full = path.isAbsolute(rel) ? rel : path.join(HUB_DIR, rel);
  if (!fs.existsSync(full)) return '';
  return fs.readFileSync(full, 'utf8');
}

function buildHubSnapshot() {
  const cfg = loadConfig();
  const staleMin = cfg.defaults?.staleLockMinutes || 120;
  const locks = readLocks(staleMin);
  const lockMap = new Map(locks.filter((l) => !l.stale).map((l) => [l.projectId, l]));

  const projects = (cfg.projects || []).map((p) => {
    const exists = Boolean(p.path && fs.existsSync(path.join(p.path, '.git')));
    const hist = readHistoryFile(p.id, 300).filter((h) => h.status === 'pr-opened' || h.status === 'branch-pushed');
    const last = hist[hist.length - 1];
    const lock = lockMap.get(p.id);
    return {
      ...p,
      exists,
      prCount: hist.length,
      lastRun: last ? last.finishedAt : null,
      locked: Boolean(lock),
      lockedBy: lock ? lock.agent : null,
      backlogContent: readBacklogContent(p)
    };
  });

  return {
    hostname: HOSTNAME,
    osPlatform: process.platform,
    hubDir: HUB_DIR_POSIX,
    scanDir: SCAN_DIR,
    runnerVersion: RUNNER_VERSION,
    capabilities: getCapabilities(),
    projects,
    locks,
    history: readAllHistory()
  };
}

function runImproverCli(args) {
  const res = spawnSync(process.execPath, [IMPROVER_PATH, ...args], {
    cwd: HUB_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim()
  };
}

// --- Panel HTTP Client ---

async function panelRequest(endpoint, body = {}) {
  const res = await fetch(`${PANEL_URL}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${RUNNER_TOKEN}`
    },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status} em ${endpoint}`);
  }
  return data;
}

// --- Control Command Executor ---

async function handleCommand(cmd) {
  console.log(`[runner] Executando comando ${cmd.type} (${cmd.id})`);
  try {
    if (cmd.type === 'update-project') {
      const cfg = loadConfig();
      const proj = cfg.projects.find((p) => p.id === cmd.payload.projectId);
      if (!proj) throw new Error(`Projeto "${cmd.payload.projectId}" não encontrado.`);
      if (typeof cmd.payload.enabled === 'boolean') proj.enabled = cmd.payload.enabled;
      if (Array.isArray(cmd.payload.checks)) proj.checks = cmd.payload.checks;
      if (Array.isArray(cmd.payload.allowedModes)) proj.allowedModes = cmd.payload.allowedModes;
      if (typeof cmd.payload.defaultBranch === 'string' && cmd.payload.defaultBranch.trim()) {
        proj.defaultBranch = cmd.payload.defaultBranch.trim();
      }
      if (typeof cmd.payload.notes === 'string') proj.notes = cmd.payload.notes;
      saveConfig(cfg);
      runImproverCli(['status']);
      await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, { ok: true, result: { updated: proj.id } });
      return;
    }

    if (cmd.type === 'save-backlog') {
      const cfg = loadConfig();
      const proj = cfg.projects.find((p) => p.id === cmd.payload.projectId);
      if (!proj) throw new Error(`Projeto "${cmd.payload.projectId}" não encontrado.`);
      const rel = proj.backlogFile || `backlogs/${proj.id}.md`;
      if (!proj.backlogFile) {
        proj.backlogFile = rel;
        saveConfig(cfg);
      }
      const full = path.isAbsolute(rel) ? rel : path.join(HUB_DIR, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(cmd.payload.content ?? ''), 'utf8');
      await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, { ok: true, result: { file: rel } });
      return;
    }

    if (cmd.type === 'scan-repos') {
      const dir = cmd.payload?.dir || SCAN_DIR;
      const res = runImproverCli(['scan', dir]);
      if (!res.ok) throw new Error(res.stderr || res.stdout || 'Falha ao escanear');
      const parsed = JSON.parse(res.stdout);
      await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, { ok: true, result: parsed });
      return;
    }

    if (cmd.type === 'add-projects') {
      const cfg = loadConfig();
      const existing = new Set(cfg.projects.map((p) => p.id.toLowerCase()));
      const added = [];
      for (const item of cmd.payload?.projects || []) {
        if (!item?.id || existing.has(String(item.id).toLowerCase())) continue;
        cfg.projects.push(item);
        existing.add(String(item.id).toLowerCase());
        added.push(item.id);
      }
      saveConfig(cfg);
      runImproverCli(['status']);
      await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, { ok: true, result: { added } });
      return;
    }

    if (cmd.type === 'release-lock') {
      const lf = path.join(LOCKS_DIR, `${cmd.payload.projectId}.json`);
      if (fs.existsSync(lf)) fs.rmSync(lf, { force: true });
      runImproverCli(['status']);
      await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, { ok: true, result: { released: cmd.payload.projectId } });
      return;
    }

    if (cmd.type === 'list-github-repos') {
      const dir = cmd.payload?.dir || SCAN_DIR;
      const limit = String(cmd.payload?.limit || 100);
      const cliArgs = ['gh-repos', '--dir', dir, '--limit', limit, '--json'];
      if (cmd.payload?.owner) cliArgs.push('--owner', cmd.payload.owner);
      const res = runImproverCli(cliArgs);
      if (!res.ok) throw new Error(res.stderr || res.stdout || 'Falha ao listar repositórios do GitHub');
      const parsed = JSON.parse(res.stdout);
      await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, { ok: true, result: parsed });
      return;
    }

    if (cmd.type === 'clone-repos') {
      const dir = cmd.payload?.dir || SCAN_DIR;
      const repos = Array.isArray(cmd.payload?.repos) ? cmd.payload.repos : [];
      if (repos.length === 0) throw new Error('Nenhum repositório selecionado para clonar.');
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const payloadFile = path.join(TMP_DIR, `clone-${cmd.id}.json`);
      fs.writeFileSync(payloadFile, JSON.stringify({ repos }, null, 2), 'utf8');
      try {
        const res = runImproverCli(['clone', '--payload-file', payloadFile, '--dir', dir, '--json']);
        if (!res.ok) throw new Error(res.stderr || res.stdout || 'Falha ao clonar repositórios');
        const parsed = JSON.parse(res.stdout);
        // Refresh github repos cache right after cloning so UI updates badges immediately
        const refreshed = runImproverCli(['gh-repos', '--dir', dir, '--json']);
        const githubRepos = refreshed.ok ? JSON.parse(refreshed.stdout) : null;
        await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, {
          ok: true,
          result: { ...parsed, githubRepos }
        });
      } finally {
        if (fs.existsSync(payloadFile)) fs.rmSync(payloadFile, { force: true });
      }
      return;
    }

    throw new Error(`Comando desconhecido: ${cmd.type}`);
  } catch (err) {
    console.error(`[runner] Erro no comando ${cmd.type}:`, err.message);
    await panelRequest(`/api/runner/commands/${encodeURIComponent(cmd.id)}/complete`, {
      ok: false,
      error: err.message
    }).catch(() => {});
  }
}

// --- Job Prompt Builder ---

function buildJobPrompt(job, resolvedProjectId, repoPath, agentName, reportFilePath) {
  const focusBlock = job.customPrompt
    ? `\nInstruções extras / foco específico do usuário:\n"""\n${job.customPrompt}\n"""\n`
    : '';
  const repoPathPosix = String(repoPath || '').replace(/\\/g, '/');

  if (job.outputMode === 'report-only') {
    return [
      `Você está executando o Auto-Improver Hub no modo SOMENTE RELATÓRIO (auditoria, sem editar código).`,
      `Projeto alvo: ${resolvedProjectId}`,
      `Caminho do repositório alvo: ${repoPathPosix}`,
      `Modo de análise: ${job.mode}`,
      focusBlock,
      `Regras obrigatórias:`,
      `0. Trabalhe EXCLUSIVAMENTE no projeto "${resolvedProjectId}" (${repoPathPosix}). NUNCA inspecione, altere ou troque para outro projeto.`,
      `1. Leia ${HUB_DIR_POSIX}/PLAYBOOK.md e rode:`,
      `   node ${HUB_DIR_POSIX}/improver.mjs pick --project ${resolvedProjectId} --mode ${job.mode}`,
      `2. NÃO crie worktree, NÃO edite nenhum arquivo do repositório alvo e NÃO abra PR.`,
      `3. Inspecione o repositório em ${repoPathPosix} (somente leitura) + \`gh pr list --limit 10\` e produza uma auditoria detalhada e acionável em português com:`,
      `   - Principais achados priorizados (crítico / alto / médio)`,
      `   - Arquivos e linhas relevantes`,
      `   - Plano concreto de correção/melhoria`,
      `4. Salve o relatório Markdown completo em: ${reportFilePath.replace(/\\/g, '/')}`,
      `5. Responda com um resumo executivo ao finalizar.`
    ].join('\n');
  }

  let finishFlags = '';
  let outputNote = 'abrir Pull Request pronto para revisão';
  if (job.outputMode === 'pr-draft') {
    finishFlags = ' --draft';
    outputNote = 'abrir Pull Request como DRAFT (--draft)';
  } else if (job.outputMode === 'branch-only') {
    finishFlags = ' --no-pr';
    outputNote = 'comitar e fazer push da branch isolada SEM abrir PR (--no-pr)';
  }

  return [
    `Você está executando o Auto-Improver Hub como --agent ${agentName}.`,
    `Projeto alvo: ${resolvedProjectId}`,
    `Caminho do repositório alvo: ${repoPathPosix}`,
    `Modo: ${job.mode}`,
    `Saída desejada: ${outputNote}`,
    focusBlock,
    `Siga rigorosamente estes passos:`,
    `0. Trabalhe EXCLUSIVAMENTE no projeto "${resolvedProjectId}" (${repoPathPosix}). NUNCA inspecione, altere ou troque para outro projeto.`,
    `1. Leia ${HUB_DIR_POSIX}/PLAYBOOK.md.`,
    `2. Rode: node ${HUB_DIR_POSIX}/improver.mjs pick --project ${resolvedProjectId} --mode ${job.mode}`,
    `3. Inspecione o repositório alvo em ${repoPathPosix} (somente leitura) + \`gh pr list --limit 10\` e escolha 1 melhoria focada, concreta e de alto impacto que não duplique histórico nem PRs abertos.`,
    `4. Crie o worktree isolado:`,
    `   node ${HUB_DIR_POSIX}/improver.mjs start --project ${resolvedProjectId} --mode ${job.mode} --slug <slug-curto> --agent ${agentName}`,
    `5. Implemente a melhoria EXCLUSIVAMENTE dentro do worktreePath retornado. Nunca edite o checkout principal.`,
    `6. Valide o quality gate:`,
    `   node ${HUB_DIR_POSIX}/improver.mjs check --run <runId>`,
    `7. Salve o corpo em português em ${HUB_DIR_POSIX}/.tmp/<runId>-body.md e finalize com:`,
    `   node ${HUB_DIR_POSIX}/improver.mjs finish --run <runId> --title "<tipo>: <título>" --summary "<resumo>" --body-file "${HUB_DIR_POSIX}/.tmp/<runId>-body.md"${finishFlags}`,
    `8. Em caso de bloqueio ou ausência de melhoria real, rode:`,
    `   node ${HUB_DIR_POSIX}/improver.mjs abort --run <runId> --reason "<motivo>" --record`
  ].join('\n');
}

// --- Job Execution ---

let activeJobId = null;
let activeChildProcess = null;

async function runClaudeJob(job, resolvedProjectId, prompt, claudeBin, reportFilePath) {
  const startedAt = new Date().toISOString();
  let logQueue = [];
  let cancelled = false;
  let finalAssistantText = '';

  const pushLog = (text, level = 'info') => {
    const clean = String(text || '').trim();
    if (!clean) return;
    logQueue.push({ ts: new Date().toISOString(), level, text: clean });
  };

  const flushLogs = async (meta = {}) => {
    if (logQueue.length === 0 && Object.keys(meta).length === 0) return;
    const batch = logQueue.splice(0, 60);
    try {
      const res = await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/logs`, {
        entries: batch,
        meta
      });
      if (res.cancelRequested && !cancelled) {
        cancelled = true;
        pushLog('Cancelamento recebido do painel — encerrando processo Claude...', 'warn');
        if (activeChildProcess && !activeChildProcess.killed) {
          activeChildProcess.kill('SIGTERM');
          setTimeout(() => {
            if (activeChildProcess && !activeChildProcess.killed) activeChildProcess.kill('SIGKILL');
          }, 4000).unref();
        }
      }
    } catch {}
  };

  pushLog(`Iniciando Claude Code (${path.basename(claudeBin)}) para projeto "${resolvedProjectId}" [${job.mode} · ${job.outputMode}]...`, 'info');
  await flushLogs({ resolvedProjectId, resolvedAgent: 'claude', promptPreview: prompt });

  const flusher = setInterval(() => { flushLogs(); }, 1500);

  const exitCode = await new Promise((resolve) => {
    const args = [
      '-p', prompt,
      '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json',
      '--verbose'
    ];

    const child = spawn(claudeBin, args, {
      cwd: HUB_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    activeChildProcess = child;

    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed);
          if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
            for (const block of ev.message.content) {
              if (block.type === 'text' && block.text) {
                finalAssistantText = block.text;
                for (const l of block.text.split(/\r?\n/).slice(0, 12)) {
                  pushLog(l, 'info');
                }
              } else if (block.type === 'tool_use') {
                const inputPreview = block.input?.command || block.input?.file_path || block.input?.pattern || '';
                pushLog(`🔧 ${block.name}${inputPreview ? `: ${String(inputPreview).slice(0, 180)}` : ''}`, 'tool');
              }
            }
          } else if (ev.type === 'result') {
            if (ev.result) finalAssistantText = String(ev.result);
            pushLog(`Claude finalizou (${ev.subtype || 'ok'}${ev.duration_ms ? `, ${Math.round(ev.duration_ms / 1000)}s` : ''}).`, ev.is_error ? 'error' : 'success');
          }
        } catch {
          pushLog(trimmed.slice(0, 400), 'info');
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) pushLog(line.trim().slice(0, 400), 'warn');
      }
    });

    child.on('error', (err) => {
      pushLog(`Erro ao iniciar processo Claude: ${err.message}`, 'error');
      resolve(1);
    });

    child.on('close', (code) => {
      activeChildProcess = null;
      resolve(code ?? 1);
    });
  });

  clearInterval(flusher);
  await flushLogs();

  if (cancelled) {
    await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
      status: 'cancelled',
      result: { error: 'Execução cancelada pelo usuário.' },
      finalLog: 'Processo encerrado por cancelamento.'
    });
    return;
  }

  // Report-only completion
  if (job.outputMode === 'report-only') {
    const reportMd = fs.existsSync(reportFilePath)
      ? fs.readFileSync(reportFilePath, 'utf8')
      : finalAssistantText;
    if (fs.existsSync(reportFilePath)) fs.rmSync(reportFilePath, { force: true });

    if (exitCode === 0 && reportMd) {
      await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
        status: 'report-ready',
        result: {
          title: `Relatório (${job.mode}) — ${resolvedProjectId}`,
          summary: reportMd.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) || 'Relatório gerado com sucesso.',
          reportMarkdown: reportMd
        },
        finalLog: 'Relatório de auditoria salvo no painel.'
      });
    } else {
      await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
        status: 'failed',
        result: { error: `Claude finalizou com código ${exitCode} sem gerar relatório.` },
        finalLog: `Falha ao gerar relatório (exit=${exitCode}).`
      });
    }
    return;
  }

  // PR / Draft / Branch completion — inspect history for new entry
  const hist = readHistoryFile(resolvedProjectId, 20);
  const newEntry = [...hist].reverse().find((h) => h.finishedAt && h.finishedAt >= startedAt);

  if (newEntry) {
    await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
      status: newEntry.status || (newEntry.prUrl ? 'pr-opened' : 'branch-pushed'),
      result: {
        runId: newEntry.runId,
        prUrl: newEntry.prUrl || null,
        branch: newEntry.branch || null,
        title: newEntry.title || newEntry.summary,
        summary: newEntry.summary || newEntry.title,
        filesChanged: newEntry.filesChanged || [],
        checks: newEntry.checks || []
      },
      finalLog: newEntry.prUrl
        ? `Concluído com sucesso! PR: ${newEntry.prUrl}`
        : `Concluído (${newEntry.status}): ${newEntry.summary || newEntry.branch || ''}`
    });
  } else if (exitCode === 0) {
    await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
      status: 'aborted',
      result: {
        summary: finalAssistantText.slice(0, 1200) || 'Agente finalizou sem abrir PR ou registrar histórico.',
        reportMarkdown: finalAssistantText || ''
      },
      finalLog: 'Execução encerrada sem nova entrada em history/.'
    });
  } else {
    await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
      status: 'failed',
      result: { error: `Claude Code encerrou com código ${exitCode}. Veja os logs acima.` },
      finalLog: `Execução falhou (exit=${exitCode}).`
    });
  }
}

async function runAntigravityJob(job, resolvedProjectId, prompt) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  if (lsAddr && csrf) {
    try {
      const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf
        },
        body: JSON.stringify({
          title: `Auto-Improve: ${resolvedProjectId} (${job.mode})`,
          tags: ['auto-improve'],
          prompt: [{ text: prompt }]
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const convId = data.conversation?.id || 'criada';
        await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/logs`, {
          entries: [
            { ts: new Date().toISOString(), level: 'success', text: `Conversa iniciada no Antigravity (id=${convId}).` },
            { ts: new Date().toISOString(), level: 'info', text: 'Monitorando history/ — o PR aparecerá aqui automaticamente assim que finalizar.' }
          ],
          meta: { status: 'waiting-agent', resolvedProjectId, resolvedAgent: 'antigravity', promptPreview: prompt }
        });
        return;
      }
    } catch (err) {
      console.warn('[runner] Falha ao chamar API local do Antigravity:', err.message);
    }
  }

  // Assisted mode: prompt ready in UI + automatic history sync
  await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/logs`, {
    entries: [
      { ts: new Date().toISOString(), level: 'info', text: 'Prompt preparado para o Antigravity (modo assistido).' },
      { ts: new Date().toISOString(), level: 'info', text: 'Copie o prompt acima no painel e cole no Antigravity; assim que o PR for criado, o painel sincroniza automaticamente.' }
    ],
    meta: { status: 'waiting-agent', resolvedProjectId, resolvedAgent: 'antigravity', promptPreview: prompt }
  });
}

async function executeJob(job) {
  activeJobId = job.id;
  try {
    fs.mkdirSync(TMP_DIR, { recursive: true });
    const requestedProjectId = String(job.projectId || 'auto').trim() || 'auto';
    // Resolve project via improver.mjs pick
    const pickRes = runImproverCli(['pick', '--project', requestedProjectId, '--mode', job.mode || 'auto']);
    if (!pickRes.ok) {
      throw new Error(pickRes.stderr || pickRes.stdout || 'Falha ao selecionar projeto com improver.mjs pick');
    }
    const picked = JSON.parse(pickRes.stdout);
    const resolvedProjectId = picked.project?.id;
    const repoPath = picked.project?.path;
    if (!resolvedProjectId || !repoPath || !fs.existsSync(path.join(repoPath, '.git'))) {
      throw new Error(
        `Projeto "${resolvedProjectId || requestedProjectId}" não está clonado neste servidor (path="${repoPath || ''}"). Clone o repositório na aba Projetos antes de executar.`
      );
    }
    if (requestedProjectId !== 'auto' && resolvedProjectId.toLowerCase() !== requestedProjectId.toLowerCase()) {
      throw new Error(
        `Projeto resolvido ("${resolvedProjectId}") diverge do projeto solicitado ("${requestedProjectId}").`
      );
    }

    const caps = getCapabilities();
    const chosenAgent = job.agent === 'auto'
      ? (caps.claude ? 'claude' : 'antigravity')
      : job.agent;

    const reportFilePath = path.join(TMP_DIR, `${job.id}-report.md`);
    const prompt = buildJobPrompt(job, resolvedProjectId, repoPath, chosenAgent, reportFilePath);

    if (chosenAgent === 'claude') {
      if (!caps.claudeBin) {
        throw new Error('Claude Code CLI não encontrado neste PC. Defina CLAUDE_BIN no .env.runner ou escolha o agente Antigravity.');
      }
      await runClaudeJob(job, resolvedProjectId, prompt, caps.claudeBin, reportFilePath);
    } else {
      await runAntigravityJob(job, resolvedProjectId, prompt);
    }
  } catch (err) {
    console.error(`[runner] Erro no job ${job.id}:`, err.message);
    await panelRequest(`/api/runner/jobs/${encodeURIComponent(job.id)}/complete`, {
      status: 'failed',
      result: { error: err.message },
      finalLog: `Erro: ${err.message}`
    }).catch(() => {});
  } finally {
    activeJobId = null;
    // Sync latest state immediately
    await syncOnce().catch(() => {});
  }
}

// --- Main Loop ---

async function syncOnce() {
  const snapshot = buildHubSnapshot();
  const res = await panelRequest('/api/runner/sync', snapshot);

  for (const cmd of res.pendingCommands || []) {
    await handleCommand(cmd);
  }

  if ((res.pendingCommands || []).length > 0) {
    // Push updated snapshot right after applying commands
    await panelRequest('/api/runner/sync', buildHubSnapshot()).catch(() => {});
  }

  if (res.hasQueuedJobs && !activeJobId) {
    const claim = await panelRequest('/api/runner/claim', { hostname: HOSTNAME });
    if (claim.job) {
      console.log(`[runner] Job ${claim.job.id} iniciado (${claim.job.projectId} / ${claim.job.mode})`);
      // Run async so heartbeats keep flowing!
      executeJob(claim.job);
    }
  }
}

async function start() {
  const caps = getCapabilities();
  console.log(`[runner] Auto-Improver Runner v${RUNNER_VERSION}`);
  console.log(`[runner] Hub: ${HUB_DIR}`);
  console.log(`[runner] Painel: ${PANEL_URL}`);
  console.log(`[runner] Capacidades: claude=${caps.claude ? caps.claudeBin : 'não'}, gh=${caps.gh}, antigravityApi=${caps.antigravity}`);

  const tick = async () => {
    try {
      await syncOnce();
    } catch (err) {
      console.error(`[runner] Falha no sync com ${PANEL_URL}: ${err.message}`);
    }
  };

  await tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

start();
