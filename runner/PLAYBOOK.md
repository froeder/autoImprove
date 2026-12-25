# Auto-Improver Playbook (Antigravity + Claude Code)

Protocolo único para melhorar projetos locais em **branches isoladas (`git worktree`)** e abrir **Pull Requests prontos para revisão** no GitHub sem jamais interferir no trabalho em andamento na working tree principal.

Hub central: `C:/Users/jhoei/Documents/auto-improver`

---

## 1. Modos de Melhoria

O usuário pode escolher qualquer um destes modos (ou `auto` para o agente decidir):

| Modo | Foco principal | Critério de qualidade |
| :--- | :--- | :--- |
| `bugs-tests` | Caçar bugs reais, edge cases, race conditions e lacunas de testes | Corrigir bug concreto e/ou adicionar testes automatizados significativos (não testes triviais). |
| `refactor-perf` | Reduzir duplicação, melhorar tipagem, otimizar queries/bundle/loops | Ganho claro de legibilidade ou performance sem mudar comportamento esperado. |
| `ux-ui` | Polimento visual, estados de loading/erro/vazio, acessibilidade, responsividade | Melhoria visível e coerente com o design system existente do app. |
| `security` | Validação de inputs, auth/sessão, headers, XSS/CSRF/injection, Firestore rules, env | Fechar brecha ou endurecer superfície real sem quebrar fluxos legítimos. |
| `backlog` | Implementar o próximo item aberto em `backlogs/<projeto>.md` | Entregar o item completo, testado e marcar `[x]` no backlog (no hub) se concluído. |
| `auto` | Analisar o repo + histórico recente e escolher a melhoria de maior impacto e menor risco | Priorizar bugs/segurança > testes > UX/performance. |

---

## 2. Regras de Ouro (Obrigatórias)

1. **Nunca edite o repositório principal diretamente.** Todas as edições devem acontecer **exclusivamente** dentro do `worktreePath` retornado por `improver.mjs start`.
2. **1 melhoria focada e atômica por PR.** Nada de mega-PR misturando refatoração com UI e 50 arquivos alterados. Um PR ideal é revisável em 2–5 minutos.
3. **Sem repetição.** Leia `recentHistory` retornado por `pick`/`start` e verifique PRs abertos (`gh pr list`) antes de escolher a tarefa.
4. **Respeite `protectedPaths` e `notes`.** Nunca toque em `.env`, credenciais, chaves privadas ou migrations já aplicadas.
5. **Quality Gate obrigatório.** Todos os `checks` do projeto devem passar (`improver.mjs check --run <runId>`). Se algo quebrar e você não conseguir consertar de forma limpa, execute `improver.mjs abort --run <runId>` — **nunca abra PR quebrado**.
6. **Sem dependências desnecessárias.** Não adicione pacotes novos em `package.json` / `requirements.txt` a menos que o modo `backlog` peça explicitamente.
7. **Sem "mudança cosmética vazia".** Se após analisar o projeto não houver melhoria genuína no modo escolhido, aborte e informe o usuário (ou troque de modo se o usuário pediu `auto`).

---

## 3. Passo a Passo de Execução

> Substitua `<AGENT>` por `antigravity` ou `claude`.

### Passo 1 — Escolher alvo e contexto
```bash
node C:/Users/jhoei/Documents/auto-improver/improver.mjs pick --project <id|auto> --mode <modo|auto>
```
- Se o usuário pediu múltiplos projetos (ex.: *"melhora 2 apps"*), execute um de cada vez ou em paralelo com agentes diferentes — o lock por projeto impede colisão.
- Inspecione rapidamente o repositório (somente leitura) + `gh pr list --limit 10` no repo alvo para escolher **1 melhoria específica** e definir um `slug` curto (ex.: `validar-upload-mime`, `testes-retry-worker`).

### Passo 2 — Abrir worktree isolado
```bash
node C:/Users/jhoei/Documents/auto-improver/improver.mjs start --project <id> --mode <modo> --slug <slug> --agent <AGENT>
```
Guarde `runId`, `worktreePath` e `branch` do JSON retornado.

### Passo 3 — Implementar no `worktreePath`
- Trabalhe **apenas** em `worktreePath`.
- Faça mudanças limpas, idiomáticas e bem testadas.
- Se estiver no modo `bugs-tests` ou corrigindo bug, adicione/atualize testes quando o projeto tiver framework de testes.

### Passo 4 — Validar (Quality Gate)
```bash
node C:/Users/jhoei/Documents/auto-improver/improver.mjs check --run <runId>
```
- Se algum check falhar, corrija no `worktreePath` e rode novamente.
- Se o projeto não tiver `checks` configurados, rode a validação apropriada para a linguagem alterada (ex.: `node --check`, `python -m py_compile`, etc.).

### Passo 5 — Escrever corpo do PR e finalizar
Crie um arquivo temporário (ex.: `C:/Users/jhoei/Documents/auto-improver/.tmp/<runId>-body.md`) em português seguindo o modelo:

```markdown
## Resumo
Explicação direta em 2-3 linhas do que foi melhorado.

## Motivação
Qual problema, risco ou oportunidade foi encontrado no código.

## O que mudou
- Bullet objetivo por arquivo/módulo alterado.

## Validação
- ✅ Comando executado e resultado.

## Checklist de revisão
- [ ] Mudança focada e sem efeitos colaterais
- [ ] Sem arquivos sensíveis ou alterações fora de escopo
```

Finalize (comita, faz push, cria o PR pronto para revisão com label `auto-improve`, atualiza `history/` e `DASHBOARD.md`, e remove o worktree):
```bash
node C:/Users/jhoei/Documents/auto-improver/improver.mjs finish --run <runId> --title "<tipo>: <título claro>" --summary "<resumo em 1 linha>" --body-file "C:/Users/jhoei/Documents/auto-improver/.tmp/<runId>-body.md"
```
Em caso de bloqueio ou se desistir da mudança:
```bash
node C:/Users/jhoei/Documents/auto-improver/improver.mjs abort --run <runId> --reason "<motivo>"
```

---

## 4. Rodando Claude + Antigravity ao mesmo tempo

Como o `improver.mjs` cria um **lock por projeto** e um **worktree isolado** para cada execução:
- Você pode disparar o **Antigravity** em um projeto (ou no modo `auto`) e o **Claude Code** em outro projeto **simultaneamente** perto do reset da cota.
- Se ambos pedirem `--project auto`, o segundo automaticamente pula projetos com lock ativo e pega o próximo da fila!
