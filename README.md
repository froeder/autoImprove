# Auto-Improver Panel (Coolify + Runner Local)

Painel visual do **Auto-Improver Hub** pronto para deploy no **Coolify**, conectado de forma segura ao runner leve (`runner.mjs`) no seu PC Windows.

## Recursos

- **Lançar Melhoria**: escolha 1 ou vários projetos (ou `Auto`), modo (`auto`, `bugs-tests`, `refactor-perf`, `ux-ui`, `security`, `backlog`), instruções extras, formato de saída (`PR Pronto`, `PR Draft`, `Só Branch`, `Só Relatório`) e agente (`Auto`, `Claude Code`, `Antigravity`).
- **Saídas & Logs em tempo real (SSE)**: acompanhe o console ao vivo, resultado dos quality gates, arquivos alterados, relatórios completos e links diretos para os PRs abertos no GitHub.
- **Projetos & Backlogs**: ative/pause projetos, edite checks e modos, edite itens do backlog (checklist visual ou Markdown) e escaneie novas pastas Git locais para adicionar ao hub.

---

## Deploy no Coolify (Passo a Passo)

1. Crie um repositório no GitHub com o conteúdo desta pasta `panel/` (ex.: `auto-improver-panel`).
2. No **Coolify**:
   - **New Resource → Application → Public/Private Git Repository** e selecione o repo.
   - **Build Pack**: `Dockerfile` (já incluso na raiz de `panel/`).
   - **Ports Exposes**: `3847`.
   - **Storages (Persistent Volume)**: adicione um volume montado em `/data` para manter histórico, fila e tokens entre redeploys.
   - **Environment Variables**:
     - `PANEL_PASSWORD`: senha de acesso ao painel web.
     - `RUNNER_TOKEN`: token secreto (ou deixe vazio para gerar automaticamente e copiar da aba **Runner**).
   - Configure seu domínio (ex.: `https://improver.seudominio.com`) e clique em **Deploy**.

---

## Conectar seu PC Windows (Runner Local)

1. Na pasta `C:/Users/jhoei/Documents/auto-improver`, copie `.env.runner.example` para `.env.runner` (ou copie o bloco pronto direto da aba **Runner** do painel):

   ```env
   PANEL_URL=https://improver.seudominio.com
   RUNNER_TOKEN=<seu-token>
   SCAN_DIR=C:/Users/jhoei/Documents
   POLL_INTERVAL_MS=4000
   ```

2. Inicie o runner no PowerShell:

   ```powershell
   cd C:\Users\jhoei\Documents\auto-improver
   .\start-runner.ps1
   ```

O runner conecta **de saída** via HTTPS para o Coolify — não precisa abrir nenhuma porta no roteador.

---

## Testar localmente antes de subir no Coolify

```powershell
# Terminal 1: iniciar painel local em http://localhost:3847
cd C:\Users\jhoei\Documents\auto-improver\panel
node server.mjs

# Terminal 2: conectar o runner apontando para http://localhost:3847
cd C:\Users\jhoei\Documents\auto-improver
.\start-runner.ps1
```
