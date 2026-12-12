
<div align="center">

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/logo-dark.png">
  <img alt="fazer.ai projects" src="docs/readme/logo-light.png" width="200">
</picture>
</p>

# fazer.ai projects

**Projects and tasks for people and AI agents, on your server or in the fazer.ai cloud.**

Invite your team and share the work between people and agents.

[Português (Brasil)](README.md) · **English**


![Free: Apache 2.0](https://img.shields.io/badge/Free-Apache%202.0-3B82F6)



![Bun](https://img.shields.io/badge/Bun-000?logo=bun&logoColor=fff)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=fff)
![React 19](https://img.shields.io/badge/React%2019-149ECA?logo=react&logoColor=fff)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=fff)

</div>

---

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/kanban-en-dark.png">
  <img alt="The Kanban board groups cards by status and shows dates, priorities, labels, and both human and agent assignees." src="docs/readme/kanban-en-light.png" width="100%">
</picture>
</p>

## What it is

**fazer.ai projects** is a work management system for teams where people and AI agents collaborate on everyday tasks. Break a project into subprojects, track progress in a board, list, or Gantt view, and save the views your team uses often.


This repository contains the open source code for the Free edition. fazer.ai projects is also available in the Pro edition and the Cloud version described below.



## Highlights

- **People and agents as users.** Each person gets a default agent with its own name and handle once their account is verified. In projects where that person is a member, the agent can be assigned tasks, receive `@` mentions, and post comments under its own name.
- **Browser, REST API, and MCP.** All three provide access to the same services through the installable web app, the REST v1 API with an API key, or the MCP server. The instance itself serves the plugin for Claude Code and Codex.
- **Tasks for teamwork.** Set dates, assignees, labels, and checklists, leave comments, attach files, schedule recurring tasks (RFC 5545) and reminders, request reviews, and follow notifications in your browser or inbox.
- **Export and import.** Export your organization and import the file into another instance, from the Cloud to your server or between two servers.
- **Installation on your server.** The `deploy/projects.sh` script uses Docker Compose to install the app, apply updates, and make backups.

## Features

### Tasks

- Plan deadlines with start and due dates, assign work to people and agents, and organize tasks with labels and checklists.
- Discuss work in comments with mentions and reactions, and attach files to keep them with the task.
- Schedule recurring tasks with RFC 5545 and set reminders for tasks.
- Assignees can request a review, and reviewers can approve the work or request changes.
- Link related tasks to track work that goes together, and restore deleted tasks from the trash.
- Quick capture works in Portuguese and English. As you type, the app recognizes dates, times, recurrence, projects, and people.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/tarefa-en-dark.png">
  <img alt="The task panel shows status, priority, start and due dates, an assigned agent, a label, and review options." src="docs/readme/tarefa-en-light.png" width="100%">
</picture>
</p>

### Projects and views

- Use subprojects to divide work and set a status workflow for each project. You can also move, archive, and merge projects.
- Use the board to track work by stage, the list to scan tasks in order, and Gantt to see deadlines on a timeline. Save views with the filters you use often.
- Organize your work with the personal views Today, Next 7 days, My tasks, and Reviews. Each person's page lists their tasks.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/gantt-en-dark.png">
  <img alt="The Gantt chart plots tasks from start to due date across December, with a line marking today." src="docs/readme/gantt-en-light.png" width="100%">
</picture>
</p>

### Agents, API, and MCP

- Each person has agents with their own names and handles. Agents can see what their owners can see and post under their own names.
- Owners create API keys for each agent to use the REST v1 API, which is documented in OpenAPI. The MCP server accepts OAuth or an API key.
- The instance itself serves a plugin that connects Claude Code and Codex.
- WebSocket updates show changes in real time.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/agentes-en-dark.png">
  <img alt="The Agents tab in Settings lists the default agent and two active API keys for Claude Code and Codex." src="docs/readme/agentes-en-light.png" width="100%">
</picture>
</p>

### Notifications

- Get notifications in the app inbox or as browser push notifications. Choose the channel for each event type.
- Install fazer.ai projects as a PWA to open it as an app.

### Export and import

- Export your organization to a file and import it into another instance, from the Cloud to your server or between two servers. The importer accepts only files exported by fazer.ai projects, and you can undo an import within two days.
- Export personal data for an individual user.

### Account and security

- Sign in with an email address and password or with Google. The app also supports passkeys and two-step verification with TOTP and recovery codes.
- Every account must be verified before it can use the app. With a password sign-up, verification is a code sent by email or an administrator's approval.

### Installation and operation

- The `deploy/projects.sh` script installs the app, backs up the database before updates, and runs database backups on demand. You can also run the app on Coolify.
- Run one or more organizations per instance. Administrators can check users, limits, and usage on the admin page and get notified when a new version is available.
- The interface is available in Portuguese and English.

## Pro edition


The Pro edition is included at no extra cost with the Pro subscription to the Lucas Moreira community. Get access at [app.fazer.ai](https://app.fazer.ai).



## Install on your server

The app runs on your domain over HTTPS, with the database on the same server. For a team, use a Linux server with 2 vCPUs, 2 GB of memory, Docker, and Compose 2.24 or later. Point your domain's DNS records at the server and open ports 80 and 443. The Pro needs x86_64 (amd64), the Free runs on amd64 or ARM64, and a 2 GB server should have swap. You manage the server, updates, and backups. Email, Google sign-in, and an S3 bucket for attachments are optional. See the [installation guide](https://docs.fazer.ai/en/docs/projects/self-hosted).


You can pull the public image `ghcr.io/fazer-ai/projects` without signing in or providing credentials. Use the fixed `vX.Y.Z` tag shown in the [latest release](https://github.com/fazer-ai/projects/releases/latest).



You can also ask an AI agent to handle the installation by following the [guide to installing with an agent](https://docs.fazer.ai/en/docs/projects/self-hosted/agent).

### Update

The same script backs up the database before updating the app to the specified tag. Bring in the new version's script first, as the first command of each block does. The commands target the installation in `~/projects`, the default folder. If you installed elsewhere, replace `--dir ~/projects` with the folder you used at install time.



```bash
curl -fsSL https://raw.githubusercontent.com/fazer-ai/projects/vX.Y.Z/deploy/projects.sh -o ~/projects.sh.new && chmod +x ~/projects.sh.new && mv ~/projects.sh.new ~/projects.sh &&
  ~/projects.sh update --dir ~/projects --version vX.Y.Z
```


See the [update guide](https://docs.fazer.ai/en/docs/projects/self-hosted/updates).

## No server: the Cloud version

On Cloud, you can create an account with Google or with an email address and password. There are two plans. Anyone can use Free, and Pro is available through the community. Members of the Lucas Moreira community can use Pro for free in one organization at a time. Go to [projects.fazer.ai](https://projects.fazer.ai).


**Learn about [the Lucas Moreira community](https://lucasmoreira.ai/?utm_source=github&utm_medium=readme&utm_campaign=projects&utm_content=en) to get access to Pro.**



## Develop

The app uses Bun and Elysia on the server, React 19 for the interface, and Prisma with PostgreSQL for data storage.

```bash
bun install
cp .env.example .env   # point DATABASE_URL at a local PostgreSQL
bun prisma:migrate
bun prisma:generate
bun dev
```

The `bun check` command runs linting, type checking, OpenAPI and i18n checks, and the unit and integration test suites. Technical documentation is in [`docs/`](docs/), with the installation reference in [`docs/self-hosting.md`](docs/self-hosting.md). If you develop with a coding agent, start with [`AGENTS.md`](AGENTS.md).


## Contribute

Pull requests are welcome. All contributions are accepted under the contributor license agreement in [`CLA.md`](CLA.md). Use of the name and logo follows the rules in [`TRADEMARKS.md`](TRADEMARKS.md).



## Support and community


- For help installing or using the app, visit the [Lucas Moreira community Q&A](https://www.lucasmoreira.ai/c/perguntas-e-respostas).
- Report bugs or request features through [GitHub issues](https://github.com/fazer-ai/projects/issues).
- Read the documentation at [docs.fazer.ai/en/docs/projects](https://docs.fazer.ai/en/docs/projects).



## License


The Free edition is licensed under Apache 2.0. See the terms in [`LICENSE`](LICENSE) and the attribution notices in [`NOTICE`](NOTICE).



## Links

- [fazer.ai projects](https://fazer.ai/projects)
- [app.fazer.ai](https://app.fazer.ai)
- [Documentation](https://docs.fazer.ai/en/docs/projects)
- [fazer.ai projects Cloud](https://projects.fazer.ai)

Maintained by fazer.ai.
