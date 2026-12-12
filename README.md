
<div align="center">

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/logo-dark.png">
  <img alt="fazer.ai projects" src="docs/readme/logo-light.png" width="200">
</picture>
</p>

# fazer.ai projects

**Projetos e tarefas para pessoas e agentes de IA, no seu servidor ou na nuvem da fazer.ai.**

Convide seu time e distribua o trabalho entre pessoas e agentes.

**Português (Brasil)** · [English](README-en.md)


![Free: Apache 2.0](https://img.shields.io/badge/Free-Apache%202.0-3B82F6)



![Bun](https://img.shields.io/badge/Bun-000?logo=bun&logoColor=fff)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=fff)
![React 19](https://img.shields.io/badge/React%2019-149ECA?logo=react&logoColor=fff)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=fff)

</div>

---

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/kanban-pt-dark.png">
  <img alt="O quadro Kanban agrupa cartões por status e mostra datas, prioridades, etiquetas e responsáveis entre pessoas e agentes." src="docs/readme/kanban-pt-light.png" width="100%">
</picture>
</p>

## O que é

O **fazer.ai projects** é um sistema de gestão de trabalho para times em que pessoas e agentes de IA colaboram nas tarefas do dia a dia. Você pode dividir um projeto em subprojetos, acompanhar o andamento em quadro, lista ou Gantt e salvar as visões que o time usa com frequência.


Este repositório contém o código aberto da edição Free. O fazer.ai projects também está disponível na edição Pro e na versão Cloud, descrita abaixo.



## Destaques

- **Pessoas e agentes como usuários.** Quando a conta é verificada, cada pessoa recebe um agente padrão, com nome e handle próprios, que pode ser responsável por tarefas, receber menções com `@` e comentar com a própria assinatura nos projetos a que essa pessoa tem acesso como membro.
- **Navegador, API REST e MCP.** Os três dão acesso aos mesmos serviços, pela interface web que você pode instalar como app, pela API REST v1 com chave ou pelo servidor MCP, e a própria instância serve o plugin para Claude Code e Codex.
- **Tarefas para o trabalho do time.** Você pode definir datas, responsáveis, labels e checklists, comentar, anexar arquivos, configurar recorrência (RFC 5545) e lembretes, pedir revisão e acompanhar as notificações pelo navegador ou pela caixa de entrada.
- **Exportação e importação.** Exporte sua organização e importe o arquivo em outra instância, do Cloud para o seu servidor ou entre dois servidores.
- **Instalação no seu servidor.** Com Docker Compose, o script `deploy/projects.sh` instala o app, aplica atualizações e faz backups.

## Funcionalidades

### Tarefas

- Datas de início e de entrega para planejar prazos, responsáveis para distribuir o trabalho entre pessoas e agentes, e labels e checklists para organizar a execução.
- Comentários com menções e reações para conversar sobre o trabalho, e anexos para reunir os arquivos da tarefa.
- Recorrência no padrão RFC 5545 para programar tarefas que se repetem e lembretes para receber avisos sobre as tarefas.
- Pedidos de revisão para quem executa a tarefa enviar o trabalho a quem revisa, que pode aprovar ou pedir mudanças.
- Relações entre tarefas para acompanhar trabalhos ligados entre si e lixeira para restaurar tarefas excluídas.
- Captura rápida em português e em inglês. Enquanto você digita, o app identifica datas, horários, repetição, projeto e pessoas.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/tarefa-pt-dark.png">
  <img alt="O painel da tarefa mostra status, prioridade, início, vencimento, agente responsável, etiqueta e opções de revisão." src="docs/readme/tarefa-pt-light.png" width="100%">
</picture>
</p>

### Projetos e visões

- Subprojetos e fluxos de status por projeto para dividir o trabalho e definir suas etapas. Você também pode mover, arquivar e mesclar projetos.
- Quadro, lista e Gantt para acompanhar o trabalho por etapa, consultar as tarefas em sequência ou visualizar os prazos. Salve visões com os filtros que você usa com frequência.
- Visões pessoais Hoje, Próximos 7 dias, Minhas tarefas e Revisões para organizar seu trabalho. A página de cada pessoa reúne as tarefas dela.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/gantt-pt-dark.png">
  <img alt="O gráfico de Gantt mostra barras do início ao vencimento das tarefas em dezembro e marca o dia atual." src="docs/readme/gantt-pt-light.png" width="100%">
</picture>
</p>

### Agentes, API e MCP

- Cada pessoa tem agentes com nome e handle próprios. O agente vê o que a pessoa responsável por ele pode ver e assina o que escreve.
- Chaves de API que o dono cria para cada agente, para acessar a API REST v1, descrita em OpenAPI. O servidor MCP aceita login com OAuth ou chave.
- A própria instância serve um plugin para conectar Claude Code e Codex.
- Atualizações em tempo real via WebSocket para acompanhar as mudanças na tela.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/agentes-pt-dark.png">
  <img alt="A seção Agentes das configurações mostra o agente padrão com duas chaves de API para Claude Code e Codex." src="docs/readme/agentes-pt-light.png" width="100%">
</picture>
</p>

### Notificações

- Caixa de entrada no app e notificações push no navegador, com escolha do canal por tipo de evento.
- Instalação como PWA para abrir o fazer.ai projects como app.

### Exportação e importação

- Exporte a organização em um arquivo e importe-o em outra instância, do Cloud para o seu servidor ou entre dois servidores. A importação aceita apenas arquivos exportados pelo próprio fazer.ai projects e pode ser desfeita em até dois dias.
- Exportação pessoal para baixar os dados de uma pessoa.

### Conta e segurança

- Login com e-mail e senha ou com Google, verificação em duas etapas com TOTP e códigos de recuperação, e passkeys.
- Toda conta precisa ser verificada antes de usar o app. No cadastro com senha, a verificação é feita por código no e-mail ou pela aprovação de um administrador.

### Instalação e operação

- O script `deploy/projects.sh` instala o app, atualiza com backup prévio e faz backup do banco sob demanda. Você também pode rodar o app no Coolify.
- Uma ou várias organizações por instância, com página de administração para consultar usuários, limites e uso e aviso de versão nova para quem administra.
- Interface em português e em inglês.

## Edição Pro


A edição Pro vem de graça com a assinatura Pro da Comunidade Lucas Moreira. O acesso é liberado em [app.fazer.ai](https://app.fazer.ai).



## Instalar no seu servidor

A instalação coloca o app no seu domínio com HTTPS e mantém o banco no mesmo servidor. Para um time, use um servidor Linux com 2 vCPUs, 2 GB de memória, Docker e Compose 2.24 ou superior, com o DNS do domínio apontado para o servidor e as portas 80 e 443 abertas. O Pro pede x86_64 (amd64), o Free roda em amd64 ou ARM64, e num servidor com 2 GB vale configurar swap. Você cuida do servidor, das atualizações e dos backups. E-mail, login com Google e bucket S3 para anexos são opcionais. Veja o [guia de instalação em português](https://docs.fazer.ai/docs/projects/self-hosted).


Você pode baixar a imagem pública `ghcr.io/fazer-ai/projects` sem login ou credencial. Use a tag fixa `vX.Y.Z` indicada na [última release](https://github.com/fazer-ai/projects/releases/latest).



Você também pode pedir a um agente de IA que conduza a instalação seguindo o [guia para instalar com um agente](https://docs.fazer.ai/docs/projects/self-hosted/agent).

### Atualizar

O mesmo script atualiza o app para a tag indicada e faz backup do banco antes de trocar a versão. Antes, traga o script da versão nova, como no primeiro comando de cada bloco. Os comandos usam a instalação em `~/projects`, a pasta padrão. Se você instalou em outra pasta, troque `--dir ~/projects` pela pasta usada na instalação.



```bash
curl -fsSL https://raw.githubusercontent.com/fazer-ai/projects/vX.Y.Z/deploy/projects.sh -o ~/projects.sh.new && chmod +x ~/projects.sh.new && mv ~/projects.sh.new ~/projects.sh &&
  ~/projects.sh update --dir ~/projects --version vX.Y.Z
```


Veja o [guia de atualização](https://docs.fazer.ai/docs/projects/self-hosted/updates).

## Sem servidor: a versão Cloud

No Cloud, você cria uma conta com Google ou com e-mail e senha. Há dois planos, o Free, que qualquer pessoa pode usar, e o Pro da comunidade. Membros da Comunidade Lucas Moreira usam o Pro de graça em uma organização por vez. Acesse [projects.fazer.ai](https://projects.fazer.ai).


**Conheça a [Comunidade Lucas Moreira](https://lucasmoreira.ai/?utm_source=github&utm_medium=readme&utm_campaign=projects) para usar o Pro.**



## Desenvolver

O app usa Bun e Elysia no servidor, React 19 na interface e Prisma com PostgreSQL para os dados.

```bash
bun install
cp .env.example .env   # aponte DATABASE_URL para um PostgreSQL local
bun prisma:migrate
bun prisma:generate
bun dev
```

O comando `bun check` roda lint, type-check, as verificações de OpenAPI e i18n e as suítes de testes unitários e de integração. A documentação técnica fica em [`docs/`](docs/), com a referência de instalação em [`docs/self-hosting.md`](docs/self-hosting.md). Se você desenvolve com um agente de código, comece pelo [`AGENTS.md`](AGENTS.md).


## Contribuir

Pull requests são bem-vindas. Toda contribuição é aceita sob o acordo de licença de contribuidor em [`CLA.md`](CLA.md). O uso do nome e do logo segue as regras em [`TRADEMARKS.md`](TRADEMARKS.md).



## Suporte e comunidade


- Para dúvidas de instalação e uso, acesse as [perguntas e respostas da Comunidade Lucas Moreira](https://www.lucasmoreira.ai/c/perguntas-e-respostas).
- Para relatar bugs ou pedir funcionalidades, use as [issues no GitHub](https://github.com/fazer-ai/projects/issues).
- Consulte a documentação em [docs.fazer.ai/docs/projects](https://docs.fazer.ai/docs/projects).



## Licença


A edição Free usa a licença Apache 2.0. Consulte os termos em [`LICENSE`](LICENSE) e os avisos de atribuição em [`NOTICE`](NOTICE).



## Links

- [fazer.ai projects](https://fazer.ai/projects)
- [app.fazer.ai](https://app.fazer.ai)
- [Documentação](https://docs.fazer.ai/docs/projects)
- [fazer.ai projects Cloud](https://projects.fazer.ai)

Mantido pela fazer.ai.
