#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PanelStore } from './lib/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(process.env.PORT || 3847);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PANEL_PASSWORD = (process.env.PANEL_PASSWORD || '').trim();
const RUNNER_TOKEN_ENV = (process.env.RUNNER_TOKEN || '').trim();
const SESSION_SECRET_ENV = (process.env.SESSION_SECRET || '').trim();

const store = new PanelStore(DATA_DIR, {
  runnerTokenEnv: RUNNER_TOKEN_ENV,
  sessionSecretEnv: SESSION_SECRET_ENV
});

// SSE clients
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Keep SSE alive behind Coolify/Traefik proxies
setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 25_000).unref();

// --- Auth Helpers ---

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signSession(expTs) {
  const payload = `admin:${expTs}`;
  const sig = crypto
    .createHmac('sha256', store.getSessionSecret())
    .update(payload)
    .digest('hex');
  return `${payload}:${sig}`;
}

function verifySessionCookie(cookieHeader) {
  if (!PANEL_PASSWORD) return true;
  if (!cookieHeader) return false;
  const match = cookieHeader.match(/(?:^|;\s*)ai_panel_session=([^;]+)/);
  if (!match) return false;
  const parts = decodeURIComponent(match[1]).split(':');
  if (parts.length !== 3) return false;
  const [role, expStr, sig] = parts;
  if (role !== 'admin') return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expected = crypto
    .createHmac('sha256', store.getSessionSecret())
    .update(`${role}:${expStr}`)
    .digest('hex');
  return safeEqual(sig, expected);
}

function verifyRunnerAuth(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  const token = auth.slice(7).trim();
  return safeEqual(token, store.getRunnerToken());
}

// --- HTTP Helpers ---

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload muito grande'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON inválido'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(fallback).pipe(res);
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
  });
  fs.createReadStream(fullPath).pipe(res);
}

// --- Router ---

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  try {
    // Healthcheck (public for Coolify)
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        runnerOnline: store.isRunnerOnline(),
        uptimeSec: Math.round(process.uptime())
      });
    }

    // Auth endpoints
    if (method === 'GET' && pathname === '/api/auth/me') {
      const authenticated = verifySessionCookie(req.headers.cookie);
      return sendJson(res, 200, {
        authRequired: Boolean(PANEL_PASSWORD),
        authenticated
      });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      if (!PANEL_PASSWORD || safeEqual(body.password || '', PANEL_PASSWORD)) {
        const exp = Date.now() + 30 * 24 * 60 * 60 * 1000; // 30 days
        const token = encodeURIComponent(signSession(exp));
        const isHttps = req.headers['x-forwarded-proto'] === 'https';
        const cookie = `ai_panel_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      }
      return sendJson(res, 401, { error: 'Senha incorreta.' });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': 'ai_panel_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
      });
    }

    // --- Runner API (Bearer Token) ---
    if (pathname.startsWith('/api/runner/')) {
      if (!verifyRunnerAuth(req)) {
        return sendJson(res, 401, { error: 'RUNNER_TOKEN inválido ou ausente.' });
      }

      if (method === 'POST' && pathname === '/api/runner/sync') {
        const body = await readJsonBody(req, 5 * 1024 * 1024);
        const result = store.applyRunnerSync(body);
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === 'POST' && pathname === '/api/runner/claim') {
        const body = await readJsonBody(req);
        const job = store.claimNextJob(body.hostname || 'local-pc');
        if (job) {
          broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        }
        return sendJson(res, 200, { ok: true, job });
      }

      const cmdMatch = pathname.match(/^\/api\/runner\/commands\/([^/]+)\/complete$/);
      if (method === 'POST' && cmdMatch) {
        const body = await readJsonBody(req);
        const cmd = store.completeCommand(decodeURIComponent(cmdMatch[1]), body);
        if (!cmd) return sendJson(res, 404, { error: 'Comando não encontrado.' });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true, command: cmd });
      }

      const logMatch = pathname.match(/^\/api\/runner\/jobs\/([^/]+)\/logs$/);
      if (method === 'POST' && logMatch) {
        const jobId = decodeURIComponent(logMatch[1]);
        const body = await readJsonBody(req);
        const out = store.appendJobLogs(jobId, body.entries || [], body.meta || {});
        if (!out) return sendJson(res, 404, { error: 'Job não encontrado.' });
        broadcast('job-log', {
          jobId,
          status: out.job.status,
          resolvedProjectId: out.job.resolvedProjectId,
          resolvedAgent: out.job.resolvedAgent,
          promptPreview: out.job.promptPreview,
          entries: out.added
        });
        return sendJson(res, 200, { ok: true, cancelRequested: Boolean(out.job.cancelRequested) });
      }

      const completeMatch = pathname.match(/^\/api\/runner\/jobs\/([^/]+)\/complete$/);
      if (method === 'POST' && completeMatch) {
        const jobId = decodeURIComponent(completeMatch[1]);
        const body = await readJsonBody(req);
        const job = store.completeJob(jobId, body);
        if (!job) return sendJson(res, 404, { error: 'Job não encontrado.' });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true, job });
      }

      return sendJson(res, 404, { error: 'Rota do runner não encontrada.' });
    }

    // --- User API (Protected by PANEL_PASSWORD if set) ---
    if (pathname.startsWith('/api/')) {
      if (!verifySessionCookie(req.headers.cookie)) {
        return sendJson(res, 401, { error: 'Autenticação necessária.' });
      }

      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, store.getPublicSnapshot({ includeRunnerToken: true }));
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        sseClients.add(res);
        res.write(`event: state\ndata: ${JSON.stringify(store.getPublicSnapshot({ includeRunnerToken: true }))}\n\n`);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody(req);
        const projectIds = Array.isArray(body.projectIds) && body.projectIds.length > 0
          ? body.projectIds
          : [body.projectId || 'auto'];

        const created = [];
        for (const pid of projectIds) {
          created.push(
            store.createJob({
              projectId: pid,
              mode: body.mode || 'auto',
              outputMode: body.outputMode || 'pr',
              agent: body.agent || 'auto',
              customPrompt: body.customPrompt || ''
            })
          );
        }
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 201, { ok: true, jobs: created });
      }

      const jobGetMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (method === 'GET' && jobGetMatch) {
        const job = store.getJob(decodeURIComponent(jobGetMatch[1]));
        if (!job) return sendJson(res, 404, { error: 'Job não encontrado.' });
        return sendJson(res, 200, { job });
      }

      if (method === 'DELETE' && jobGetMatch) {
        const ok = store.deleteJob(decodeURIComponent(jobGetMatch[1]));
        if (!ok) return sendJson(res, 404, { error: 'Job não encontrado.' });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true });
      }

      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (method === 'POST' && jobCancelMatch) {
        const job = store.cancelJob(decodeURIComponent(jobCancelMatch[1]));
        if (!job) return sendJson(res, 404, { error: 'Job não encontrado.' });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true, job });
      }

      const jobRetryMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/);
      if (method === 'POST' && jobRetryMatch) {
        const orig = store.getJob(decodeURIComponent(jobRetryMatch[1]));
        if (!orig) return sendJson(res, 404, { error: 'Job não encontrado.' });
        const cloned = store.createJob({
          projectId: orig.projectId,
          mode: orig.mode,
          outputMode: orig.outputMode,
          agent: orig.agent,
          customPrompt: orig.customPrompt
        });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 201, { ok: true, job: cloned });
      }

      const projPatchMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (method === 'PATCH' && projPatchMatch) {
        const projectId = decodeURIComponent(projPatchMatch[1]);
        const body = await readJsonBody(req);
        const cmd = store.enqueueCommand('update-project', {
          projectId,
          enabled: body.enabled,
          checks: body.checks,
          allowedModes: body.allowedModes,
          defaultBranch: body.defaultBranch,
          notes: body.notes
        });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true, command: cmd });
      }

      const backlogPutMatch = pathname.match(/^\/api\/projects\/([^/]+)\/backlog$/);
      if (method === 'PUT' && backlogPutMatch) {
        const projectId = decodeURIComponent(backlogPutMatch[1]);
        const body = await readJsonBody(req);
        const cmd = store.enqueueCommand('save-backlog', {
          projectId,
          content: String(body.content ?? '')
        });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 200, { ok: true, command: cmd });
      }

      if (method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        const cmd = store.enqueueCommand('scan-repos', {
          dir: (body.dir || '').trim() || undefined
        });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 202, { ok: true, command: cmd });
      }

      if (method === 'POST' && pathname === '/api/github/repos') {
        const body = await readJsonBody(req);
        const cmd = store.enqueueCommand('list-github-repos', {
          dir: (body.dir || '').trim() || undefined,
          limit: Number(body.limit || 100),
          owner: (body.owner || '').trim() || undefined
        });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 202, { ok: true, command: cmd });
      }

      if (method === 'POST' && pathname === '/api/repos/clone') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.repos) || body.repos.length === 0) {
          return sendJson(res, 400, { error: 'Selecione ao menos um repositório para clonar.' });
        }
        const cmd = store.enqueueCommand('clone-repos', {
          dir: (body.dir || '').trim() || undefined,
          repos: body.repos
        });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 202, { ok: true, command: cmd });
      }

      if (method === 'POST' && pathname === '/api/projects/add') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.projects) || body.projects.length === 0) {
          return sendJson(res, 400, { error: 'Informe ao menos um projeto para adicionar.' });
        }
        const cmd = store.enqueueCommand('add-projects', { projects: body.projects });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 202, { ok: true, command: cmd });
      }

      const lockRelMatch = pathname.match(/^\/api\/locks\/([^/]+)\/release$/);
      if (method === 'POST' && lockRelMatch) {
        const projectId = decodeURIComponent(lockRelMatch[1]);
        const cmd = store.enqueueCommand('release-lock', { projectId });
        broadcast('state', store.getPublicSnapshot({ includeRunnerToken: true }));
        return sendJson(res, 202, { ok: true, command: cmd });
      }

      return sendJson(res, 404, { error: 'Endpoint não encontrado.' });
    }

    // Static frontend
    return serveStatic(req, res, pathname);
  } catch (err) {
    const code = err.statusCode || 500;
    return sendJson(res, code, { error: err.message || 'Erro interno do servidor' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[auto-improver-panel] Rodando em http://${HOST}:${PORT}`);
  console.log(`[auto-improver-panel] Dados em: ${DATA_DIR}`);
  console.log(`[auto-improver-panel] Auth do painel: ${PANEL_PASSWORD ? 'ATIVADA (PANEL_PASSWORD)' : 'desativada (defina PANEL_PASSWORD no Coolify)'}`);
  if (!RUNNER_TOKEN_ENV) {
    console.log(`[auto-improver-panel] RUNNER_TOKEN gerado automaticamente: ${store.getRunnerToken()}`);
  }
});
