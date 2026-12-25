# Auto-Improver Panel (Coolify + Runner Ubuntu)

Painel visual do **Auto-Improver Hub** pronto para deploy no **Coolify**, conectado de forma segura ao runner leve (`runner/runner.mjs`) rodando 24/7 no seu **servidor Ubuntu** via `systemd`.

## Recursos

- **Lançar Melhoria**: escolha 1 ou vários projetos (ou `Auto`), modo (`auto`, `bugs-tests`, `refactor-perf`, `ux-ui`, `security`, `backlog`), instruções extras, formato de saída (`PR Pronto`, `PR Draft`, `Só Branch`, `Só Relatório`) e agente (`Auto`, `Claude Code`, `Antigravity`).
- **Escolher & Clonar do GitHub**: lista seus repositórios via `gh`, **verifica automaticamente quais já estão clonados no servidor** (por remote e por pasta) e clona apenas os que você marcar — sem duplicar nada.
- **Saídas & Logs em tempo real (SSE)**: acompanhe o console ao vivo, quality gates, arquivos alterados, relatórios completos e links diretos para os PRs no GitHub.
- **Projetos & Backlogs**: ative/pause projetos, edite checks/modos e gerencie backlogs direto pelo navegador.

---

## Passo 1 — Deploy do Painel no Coolify

1. No **Coolify**:
   - **+ Add Resource → Public Repository** (ou via sua conta GitHub)
   - Repositório: `https://github.com/froeder/autoImprove` · Branch: `main`
   - **Build Pack**: `Dockerfile`
   - **Ports Exposes**: `3847`
   - **Storages (Volume Mount)**: nome `auto-improver-data` montado em `/data`
   - **Environment Variables**:
     - `PANEL_PASSWORD`: senha para acessar o painel web.
     - `RUNNER_TOKEN`: opcional (se vazio, o painel gera automaticamente e exibe na aba **Runner**).
   - Configure seu domínio (ex.: `https://improver.seudominio.com`) e clique em **Deploy**.

---

## Passo 2 — Instalar o Runner no Servidor Ubuntu (systemd)

No seu servidor Ubuntu (com Node.js 20+, `git`, `gh` autenticado via `gh auth login`, e `claude` autenticado via `claude login`):

```bash
git clone https://github.com/froeder/autoImprove.git ~/auto-improver
cd ~/auto-improver/runner
bash setup-ubuntu.sh
```

O script `setup-ubuntu.sh`:
1. Verifica Node.js, `git`, `gh` e `claude`.
2. Cria o `.env.runner` pedindo a URL do painel no Coolify, o `RUNNER_TOKEN` e a pasta onde os repos ficarão (`~/repos` por padrão).
3. Instala e ativa o serviço `systemd` (`auto-improver-runner.service`) para rodar 24/7.
4. Opcionalmente abre a seleção interativa de repositórios para clonar (também disponível na aba **Projetos → Buscar do GitHub** do painel).

### Comandos úteis no Ubuntu

```bash
# Status e logs do runner
sudo systemctl status auto-improver-runner
journalctl -u auto-improver-runner -f

# Escolher quais repos clonar pelo terminal (verifica antes se já está clonado)
node ~/auto-improver/runner/improver.mjs clone --interactive

# Listar repos do GitHub com status de clone
node ~/auto-improver/runner/improver.mjs gh-repos
```
