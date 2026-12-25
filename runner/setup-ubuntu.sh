#!/usr/bin/env bash
set -euo pipefail

RUNNER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CURRENT_USER="$(id -un)"
SERVICE_NAME="auto-improver-runner"

echo "=================================================="
echo "  Auto-Improver Runner — Setup para Ubuntu"
echo "=================================================="
echo "Pasta do runner: $RUNNER_DIR"
echo "Usuário: $CURRENT_USER"
echo ""

# 1. Check Node.js >= 20
if ! command -v node >/dev/null 2>&1; then
  echo "❌ Node.js não encontrado. Instale Node.js 20+ antes de continuar:"
  echo "   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
echo "✅ Node.js: $(node -v) ($NODE_BIN)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "⚠️  Recomendado Node.js 20+ (detectado v$NODE_MAJOR)."
fi

# 2. Check git
if ! command -v git >/dev/null 2>&1; then
  echo "❌ git não encontrado. Instale com: sudo apt-get update && sudo apt-get install -y git"
  exit 1
fi
echo "✅ git: $(git --version)"

# 3. Check gh CLI
if command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then
    echo "✅ GitHub CLI (gh): autenticado"
  else
    echo "⚠️  GitHub CLI (gh) instalado, mas NÃO autenticado."
    echo "   Rode: gh auth login"
  fi
else
  echo "⚠️  GitHub CLI (gh) não encontrado (necessário para listar/clonar repos privados e abrir PRs)."
  echo "   Instale com: sudo apt-get update && sudo apt-get install -y gh && gh auth login"
fi

# 4. Check Claude Code CLI
CLAUDE_BIN=""
for candidate in "$(command -v claude 2>/dev/null || true)" "$HOME/.local/bin/claude" "$HOME/.npm-global/bin/claude" "/usr/local/bin/claude"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    CLAUDE_BIN="$candidate"
    break
  fi
done

if [ -n "$CLAUDE_BIN" ]; then
  echo "✅ Claude Code CLI: $CLAUDE_BIN"
else
  echo "⚠️  Claude Code CLI não detectado ainda."
  echo "   Para instalar: npm install -g @anthropic-ai/claude-code && claude login"
fi

echo ""

# 5. Initialize projects.json if missing
if [ ! -f "$RUNNER_DIR/projects.json" ] && [ -f "$RUNNER_DIR/projects.example.json" ]; then
  cp "$RUNNER_DIR/projects.example.json" "$RUNNER_DIR/projects.json"
  echo "✅ projects.json inicializado a partir de projects.example.json"
fi

# 6. Configure .env.runner
ENV_FILE="$RUNNER_DIR/.env.runner"
if [ -f "$ENV_FILE" ]; then
  echo "ℹ️  Arquivo .env.runner já existe em $ENV_FILE"
  read -r -p "Deseja reconfigurar o .env.runner? [s/N] " RECONFIG
else
  RECONFIG="s"
fi

if [[ "${RECONFIG:-n}" =~ ^[sSyY]$ ]]; then
  echo ""
  read -r -p "URL do Painel no Coolify (ex.: https://improver.seudominio.com): " INPUT_PANEL_URL
  INPUT_PANEL_URL="${INPUT_PANEL_URL%/}"
  read -r -p "RUNNER_TOKEN (copie da aba Runner no painel): " INPUT_RUNNER_TOKEN
  DEFAULT_REPOS_DIR="$HOME/repos"
  read -r -p "Pasta onde clonar os repositórios [$DEFAULT_REPOS_DIR]: " INPUT_REPOS_DIR
  INPUT_REPOS_DIR="${INPUT_REPOS_DIR:-$DEFAULT_REPOS_DIR}"

  mkdir -p "$INPUT_REPOS_DIR"

  {
    echo "PANEL_URL=$INPUT_PANEL_URL"
    echo "RUNNER_TOKEN=$INPUT_RUNNER_TOKEN"
    echo "REPOS_DIR=$INPUT_REPOS_DIR"
    echo "POLL_INTERVAL_MS=4000"
    if [ -n "$CLAUDE_BIN" ]; then
      echo "CLAUDE_BIN=$CLAUDE_BIN"
    fi
  } > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "✅ Salvo em $ENV_FILE (permissão 600)"
fi

# Read REPOS_DIR from .env.runner
REPOS_DIR="$(grep -E '^REPOS_DIR=' "$ENV_FILE" | head -n 1 | cut -d'=' -f2- || echo "$HOME/repos")"
mkdir -p "$REPOS_DIR"

# 7. Install systemd service
echo ""
read -r -p "Instalar e iniciar como serviço systemd ($SERVICE_NAME) para rodar 24/7? [S/n] " INSTALL_SVC
if [[ ! "${INSTALL_SVC:-s}" =~ ^[nN]$ ]]; then
  NODE_DIR="$(dirname "$NODE_BIN")"
  CLAUDE_DIR=""
  [ -n "$CLAUDE_BIN" ] && CLAUDE_DIR="$(dirname "$CLAUDE_BIN"):"
  SERVICE_PATH_ENV="${CLAUDE_DIR}${NODE_DIR}:${HOME}/.local/bin:${HOME}/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

  UNIT_CONTENT="[Unit]
Description=Auto-Improver Runner Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${CURRENT_USER}
WorkingDirectory=${RUNNER_DIR}
Environment=HOME=${HOME}
Environment=PATH=${SERVICE_PATH_ENV}
ExecStart=${NODE_BIN} ${RUNNER_DIR}/runner.mjs
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
"

  if [ "$(id -u)" -eq 0 ]; then
    printf "%s" "$UNIT_CONTENT" > "/etc/systemd/system/${SERVICE_NAME}.service"
    systemctl daemon-reload
    systemctl enable --now "${SERVICE_NAME}.service"
  else
    printf "%s" "$UNIT_CONTENT" | sudo tee "/etc/systemd/system/${SERVICE_NAME}.service" >/dev/null
    sudo systemctl daemon-reload
    sudo systemctl enable --now "${SERVICE_NAME}.service"
  fi

  echo ""
  echo "✅ Serviço ${SERVICE_NAME} instalado e iniciado!"
  echo "   Ver status: sudo systemctl status ${SERVICE_NAME}"
  echo "   Ver logs:   journalctl -u ${SERVICE_NAME} -f"
fi

# 8. Optional interactive clone right now
echo ""
read -r -p "Quer escolher quais repositórios clonar agora pelo terminal? (você também pode fazer pela aba Projetos do painel) [s/N] " DO_CLONE
if [[ "${DO_CLONE:-n}" =~ ^[sSyY]$ ]]; then
  node "$RUNNER_DIR/improver.mjs" clone --interactive --dir "$REPOS_DIR"
fi

echo ""
echo "🎉 Tudo pronto! Abra o painel no Coolify:"
echo "   - Aba Runner: confira se o servidor Ubuntu aparece como Online."
echo "   - Aba Projetos: clique em 'Buscar do GitHub' para ver quais repos já estão clonados e escolher quais clonar."
