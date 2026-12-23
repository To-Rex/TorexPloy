<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>A PaaS that runs on your own server.</b><br>Connect a GitHub repository; TorexPloy builds it, deploys it with zero downtime and gives it a domain with HTTPS.</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/O%CA%BBzbekcha-0969da?style=for-the-badge" alt="Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/%E2%9C%93_English-1a7f37?style=for-the-badge" alt="✓ English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-0969da?style=for-the-badge" alt="Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/Deutsch-0969da?style=for-the-badge" alt="Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/Fran%C3%A7ais-0969da?style=for-the-badge" alt="Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/Espa%C3%B1ol-0969da?style=for-the-badge" alt="Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0969da?style=for-the-badge" alt="简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=version&color=0a7d4f" alt="version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/sponsor-%E2%9D%A4-ea4aaa.svg" alt="Sponsor"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en-dark.webp">
    <img src="docs/screenshots/project-en.webp" width="920" alt="The TorexPloy dashboard: a project with its applications and databases">
  </picture>
</p>

<p align="center">
  <a href="#quick-start"><img src="https://img.shields.io/badge/%F0%9F%9A%80-Quick_start-30363d?style=for-the-badge&labelColor=0969da" alt="Quick start"></a>
  <a href="#why-torexploy"><img src="https://img.shields.io/badge/%F0%9F%92%A1-Why_TorexPloy%3F-30363d?style=for-the-badge&labelColor=0969da" alt="Why TorexPloy?"></a>
  <a href="#features"><img src="https://img.shields.io/badge/%E2%9C%A8-Features-30363d?style=for-the-badge&labelColor=0969da" alt="Features"></a>
  <a href="#screenshots"><img src="https://img.shields.io/badge/%F0%9F%93%B8-Screenshots-30363d?style=for-the-badge&labelColor=0969da" alt="Screenshots"></a>
  <a href="#documentation"><img src="https://img.shields.io/badge/%F0%9F%93%9A-Documentation-30363d?style=for-the-badge&labelColor=0969da" alt="Documentation"></a>
  <a href="#security"><img src="https://img.shields.io/badge/%F0%9F%94%92-Security-30363d?style=for-the-badge&labelColor=0969da" alt="Security"></a>
  <a href="#development"><img src="https://img.shields.io/badge/%F0%9F%94%A7-Development-30363d?style=for-the-badge&labelColor=0969da" alt="Development"></a>
  <a href="#license"><img src="https://img.shields.io/badge/%F0%9F%93%84-License-30363d?style=for-the-badge&labelColor=0969da" alt="License"></a>
</p>

## Quick start

You need a 64-bit Linux server (Ubuntu 22.04+ or Debian 12+ recommended) with at least 2 GB of RAM, ports 80 and 443 open, and root access. The script installs Docker if it is missing.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. Open `http://<server-ip>:2003` and create the administrator account.
2. In **Settings → Web server**, enter the domain for the panel. No domain? Click **Use `<IP>.sslip.io`** on the same page and the certificate is issued automatically.
3. In **Settings → Git**, create the GitHub App and deploy your first application.

Later updates are installed from the panel with one button. By hand: `git pull && sudo sh deploy/install.sh update`. The full guide (closing the port, prebuilt image, backups, password recovery, extra servers): [docs/INSTALLATION.md](docs/INSTALLATION.md), in Uzbek.

## Why TorexPloy?

- **In your language.** The interface, the guide and the notifications come in 10 languages: Uzbek in three alphabets (new Latin, Latin, Cyrillic), Karakalpak, Russian, English, Kyrgyz, Tajik, Kazakh and Turkmen.
- **TorexAi.** A built-in AI assistant runs the platform, your servers and your application code in plain language. Every action runs with your own role, changes ask for approval first, and most of them can be undone.
- **Agentless servers.** Extra servers connect over SSH. All they need is Docker.
- **A project moves in one archive.** Databases, files, code and settings travel to another panel in a single encrypted file.
- **Open to terminals and AI agents.** The `torex` command line and an MCP server: Claude Code, Cursor, VS Code and other clients operate the panel with the rights of the person who connected them.
- **Light and self-contained.** The panel is one container and keeps its data in SQLite: no separate database or queue service to run. It updates itself, and rolls back if the new version does not come up.
- **Open source.** MIT licensed: use it, change it, ship it.

## Features

| | |
|---|---|
| **Deploy** | GitHub, GitLab, Bitbucket, any Git URL, a Docker image, or a dropped folder or zip. TorexBuilder, Dockerfile, Nixpacks, Railpack, buildpacks and static sites. Zero-downtime deploys, health checks, one-click rollback, PR previews, Docker Compose, ready-made templates (n8n, Grafana, WordPress, Ghost and more). |
| **Data** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. A database console in the browser (tables, SQL editor, EXPLAIN), S3-compatible file storage, scheduled backups (to S3 as well) and volume backups. Database backups are proven every week by restoring one, and the panel itself is backed up, encrypted, every night. |
| **Network and monitoring** | Automatic HTTPS through Caddy, domains and path routing, live build and runtime logs, CPU, memory, disk and network metrics, a web terminal, notifications to Telegram, Discord, Slack and webhooks. |
| **AI and automation** | TorexAi (Claude, ChatGPT, Grok or any OpenAI-compatible provider) with 18 built-in skills, the `torex` CLI, an MCP server, API tokens, cron jobs. |
| **Team and security** | Roles and invitations, passkeys, 2FA, sign-in with GitHub, an audit log, encrypted secrets, a separate network per project, multiple servers, and a separate build server for small ones. |

Details of each: [docs/FEATURES.md](docs/FEATURES.md), in Uzbek.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-en-dark.webp">
        <img src="docs/screenshots/ai-en.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi found what filled the disk and asks before cleaning it up</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-en.webp" alt="Every deployment in the team">
      <br><sub>Every deployment in the team</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-en.webp" alt="Ten languages, Uzbek in three alphabets">
      <br><sub>Ten languages, Uzbek in three alphabets</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en.webp">
        <img src="docs/screenshots/project-en-dark.webp" alt="Light and dark themes">
      </picture>
      <br><sub>Light and dark themes</sub>
    </td>
  </tr>
</table>

## Documentation

The detailed documents are written in Uzbek for now. The panel itself has a searchable **Guide** page in all ten languages, English included.

| Document | What is inside |
|---|---|
| [Installing, updating and servers](docs/INSTALLATION.md) | Install options, update modes, backups, password recovery commands, connecting extra servers |
| [Features](docs/FEATURES.md) | The full list; folder or zip uploads, file storage, the database console, TorexAi, CLI and MCP, moving a project, languages |
| [Configuration](docs/CONFIGURATION.md) | Environment variables of the install script and of the panel |
| [Architecture](docs/ARCHITECTURE.md) | Structure and design decisions |
| [Changelog](CHANGELOG.md) | What changed in each version; the versions themselves are on the [Releases](https://github.com/To-Rex/TorexPloy/releases) page |

## Security

- Passwords are hashed with scrypt; session tokens are stored only as SHA-256 digests. Cookies are `httpOnly`, `SameSite=Lax`, and `Secure` over HTTPS.
- Every secret is encrypted with AES-256-GCM, with a separate key derived for each purpose (HKDF).
- Each project runs in its own Docker network. Application containers start with `no-new-privileges`, reduced capabilities and PID, CPU and memory limits.
- Build-time secrets are passed as BuildKit secrets and never reach the image history. Secret values are masked in logs.
- Registry logins are stored encrypted and never returned by the API. For builds and compose they are written to a per-deployment CLI config (0600) and removed when the work ends: one team's login is not visible to another.
- The Caddy admin API listens only on the loopback inside the proxy container; applications cannot reach it.

The `ploy-control` container holds the Docker socket, which means root-level power over the server. Protect access to the panel with passkeys or 2FA and strong passwords. Passkeys need the panel to be served from an HTTPS domain.

Found a vulnerability? Do not open a public issue: report it privately as described in [SECURITY.md](SECURITY.md).

## Development

Node.js 26 is required.

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # panel: http://localhost:5173 (proxies to the API)
npm run verify     # typecheck + tests + panel build
```

Project layout, rules and local Docker notes: [CONTRIBUTING.md](CONTRIBUTING.md) (in Uzbek). Environment variables: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Contributing

Bug reports, ideas and pull requests are welcome, in Uzbek, English or Russian: [CONTRIBUTING.md](CONTRIBUTING.md). Questions and ideas have a home in [Discussions](https://github.com/To-Rex/TorexPloy/discussions). If the project is useful to you, a star helps other people find it. To support its development, you can sponsor it through [GitHub Sponsors](https://github.com/sponsors/To-Rex).

## License

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). You may use, change and distribute it freely; the copyright notice and the license text must be kept.

Licenses of the programs and libraries distributed with TorexPloy: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
