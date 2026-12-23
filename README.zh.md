<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>运行在你自己服务器上的 PaaS。</b><br>连接 GitHub 仓库，TorexPloy 会构建应用、零停机部署，并为它配置带 HTTPS 的域名。</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/O%CA%BBzbekcha-0969da?style=for-the-badge" alt="Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/English-0969da?style=for-the-badge" alt="English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-0969da?style=for-the-badge" alt="Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/Deutsch-0969da?style=for-the-badge" alt="Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/Fran%C3%A7ais-0969da?style=for-the-badge" alt="Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/Espa%C3%B1ol-0969da?style=for-the-badge" alt="Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E2%9C%93_%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-1a7f37?style=for-the-badge" alt="✓ 简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=%E7%89%88%E6%9C%AC&color=0a7d4f" alt="版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/%E8%B5%9E%E5%8A%A9-%E2%9D%A4-ea4aaa.svg" alt="赞助"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en-dark.webp">
    <img src="docs/screenshots/project-en.webp" width="920" alt="TorexPloy 面板：一个项目及其应用和数据库">
  </picture>
</p>

<p align="center">
  <a href="#快速开始"><img src="https://img.shields.io/badge/%F0%9F%9A%80-%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B-30363d?style=for-the-badge&labelColor=0969da" alt="快速开始"></a>
  <a href="#为什么选择-torexploy"><img src="https://img.shields.io/badge/%F0%9F%92%A1-%E4%B8%BA%E4%BB%80%E4%B9%88%E9%80%89%E6%8B%A9_TorexPloy%EF%BC%9F-30363d?style=for-the-badge&labelColor=0969da" alt="为什么选择 TorexPloy？"></a>
  <a href="#功能"><img src="https://img.shields.io/badge/%E2%9C%A8-%E5%8A%9F%E8%83%BD-30363d?style=for-the-badge&labelColor=0969da" alt="功能"></a>
  <a href="#截图"><img src="https://img.shields.io/badge/%F0%9F%93%B8-%E6%88%AA%E5%9B%BE-30363d?style=for-the-badge&labelColor=0969da" alt="截图"></a>
  <a href="#文档"><img src="https://img.shields.io/badge/%F0%9F%93%9A-%E6%96%87%E6%A1%A3-30363d?style=for-the-badge&labelColor=0969da" alt="文档"></a>
  <a href="#安全"><img src="https://img.shields.io/badge/%F0%9F%94%92-%E5%AE%89%E5%85%A8-30363d?style=for-the-badge&labelColor=0969da" alt="安全"></a>
  <a href="#开发"><img src="https://img.shields.io/badge/%F0%9F%94%A7-%E5%BC%80%E5%8F%91-30363d?style=for-the-badge&labelColor=0969da" alt="开发"></a>
  <a href="#许可证"><img src="https://img.shields.io/badge/%F0%9F%93%84-%E8%AE%B8%E5%8F%AF%E8%AF%81-30363d?style=for-the-badge&labelColor=0969da" alt="许可证"></a>
</p>

## 快速开始

需要一台 64 位 Linux 服务器（推荐 Ubuntu 22.04+ 或 Debian 12+），至少 2 GB 内存，开放 80 和 443 端口，并拥有 root 权限。如果没有安装 Docker，脚本会自动安装。

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. 打开 `http://<server-ip>:2003`，创建管理员账号。
2. 在 **Settings → Web server** 中填写面板的域名。没有域名？在同一页面点击 **Use `<IP>.sslip.io`**，证书会自动签发。
3. 在 **Settings → Git** 中创建 GitHub App，然后部署你的第一个应用。

界面暂时没有中文：上面的菜单名称来自英文界面。

之后的更新可以在面板中一键安装。手动更新：`git pull && sudo sh deploy/install.sh update`。完整指南（关闭端口、预构建镜像、备份、找回密码、添加服务器）见 [docs/INSTALLATION.md](docs/INSTALLATION.md)（乌兹别克语）。

## 为什么选择 TorexPloy？

- **十种语言。** 界面、指南和通知提供 10 种语言：英语、俄语、三种字母的乌兹别克语（新拉丁字母、拉丁字母、西里尔字母）、卡拉卡尔帕克语、吉尔吉斯语、塔吉克语、哈萨克语和土库曼语。
- **TorexAi。** 内置的 AI 助手可以用自然语言管理平台、你的服务器和应用代码。每个操作都以你自己的角色执行，修改之前会先征求同意，而且大多数修改可以撤销。
- **无需代理程序的服务器。** 额外的服务器通过 SSH 连接，只需要安装 Docker。
- **一个归档文件迁移整个项目。** 数据库、文件、代码和设置打包成一个加密文件，即可迁移到另一个面板。
- **面向终端和 AI 智能体开放。** `torex` 命令行和 MCP 服务器：Claude Code、Cursor、VS Code 等客户端以连接者的权限操作面板。
- **轻量且自成一体。** 面板只有一个容器，数据保存在 SQLite 中：不需要单独的数据库或队列服务。它可以自动更新，新版本无法启动时会自动回滚。
- **开源。** 采用 MIT 许可证：可以自由使用、修改和分发。

## 功能

| | |
|---|---|
| **部署** | GitHub、GitLab、Bitbucket、任意 Git 地址、Docker 镜像，或者直接拖入文件夹或 zip。支持 TorexBuilder、Dockerfile、Nixpacks、Railpack、buildpacks 和静态站点。零停机部署、健康检查、一键回滚、PR 预览、Docker Compose、现成模板（n8n、Grafana、WordPress、Ghost 等）。 |
| **数据** | PostgreSQL、MySQL、MariaDB、MongoDB、Redis、RabbitMQ、MinIO、ClickHouse。浏览器中的数据库控制台（数据表、SQL 编辑器、EXPLAIN）、兼容 S3 的文件存储、定时备份（也可备份到 S3）和数据卷备份。每周通过实际恢复来验证数据库备份，面板本身每晚加密备份。 |
| **网络与监控** | 通过 Caddy 自动配置 HTTPS、域名和路径路由、实时构建日志和运行日志、CPU、内存、磁盘和网络指标、网页终端，以及发送到 Telegram、Discord、Slack 和 webhook 的通知。 |
| **AI 与自动化** | TorexAi（Claude、ChatGPT、Grok 或任何兼容 OpenAI 的服务商），内置 18 项技能；`torex` 命令行、MCP 服务器、API 令牌、定时任务。 |
| **团队与安全** | 角色与邀请、通行密钥（passkey）、双重验证（2FA）、使用 GitHub 登录、审计日志、机密加密存储、每个项目独立的网络、多台服务器，并可为配置较低的服务器指定单独的构建服务器。 |

各项功能的详细说明见 [docs/FEATURES.md](docs/FEATURES.md)（乌兹别克语）。

## 截图

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-en-dark.webp">
        <img src="docs/screenshots/ai-en.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi 找出了占满磁盘的内容，并在清理前征求同意</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-en.webp" alt="团队的所有部署">
      <br><sub>团队的所有部署</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-en.webp" alt="十种语言，乌兹别克语有三种字母">
      <br><sub>十种语言，乌兹别克语有三种字母</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en.webp">
        <img src="docs/screenshots/project-en-dark.webp" alt="浅色和深色主题">
      </picture>
      <br><sub>浅色和深色主题</sub>
    </td>
  </tr>
</table>

## 文档

详细文档目前使用乌兹别克语编写。面板内置可搜索的 **Guide** 页面，提供全部十种语言，包括英语。

| 文档 | 内容 |
|---|---|
| [安装、更新和服务器](docs/INSTALLATION.md) | 安装方式、更新模式、备份、找回密码的命令、连接额外的服务器 |
| [功能](docs/FEATURES.md) | 完整列表；上传文件夹或 zip、文件存储、数据库控制台、TorexAi、CLI 和 MCP、迁移项目、语言 |
| [配置](docs/CONFIGURATION.md) | 安装脚本和面板的环境变量 |
| [架构](docs/ARCHITECTURE.md) | 结构和设计决策 |
| [更新日志](CHANGELOG.md) | 每个版本的变化；各个版本见 [Releases](https://github.com/To-Rex/TorexPloy/releases) 页面 |

## 安全

- 密码使用 scrypt 进行哈希；会话令牌只以 SHA-256 摘要的形式保存。Cookie 设置了 `httpOnly` 和 `SameSite=Lax`，在 HTTPS 下还会设置 `Secure`。
- 每项机密都用 AES-256-GCM 加密，并为每种用途派生独立的密钥（HKDF）。
- 每个项目运行在各自的 Docker 网络中。应用容器启动时带有 `no-new-privileges`、精简的 capabilities，以及 PID、CPU 和内存限制。
- 构建时的机密以 BuildKit secret 的方式传入，不会进入镜像历史。机密的值在日志中会被遮盖。
- 镜像仓库的登录信息加密保存，API 不会返回。构建和 compose 时，它们会写入每次部署专用的 CLI 配置（0600），并在任务结束后删除：一个团队的登录信息对另一个团队不可见。
- Caddy 的管理 API 只监听代理容器内的回环地址，应用无法访问。

`ploy-control` 容器持有 Docker socket，这意味着它对服务器拥有 root 级别的权限。请使用通行密钥或双重验证以及强密码来保护面板的访问。通行密钥要求面板通过 HTTPS 域名提供服务。

发现了漏洞？请不要公开提交 issue：按照 [SECURITY.md](SECURITY.md) 中的说明私下报告。

## 开发

需要 Node.js 26。

```sh
npm install
npm run dev        # API：http://localhost:3000
npm run dev:web    # 面板：http://localhost:5173（代理到 API）
npm run verify     # 类型检查 + 测试 + 面板构建
```

项目结构、规则和本地 Docker 说明见 [CONTRIBUTING.md](CONTRIBUTING.md)（乌兹别克语）。环境变量见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

## 参与贡献

欢迎提交错误报告、想法和 pull request，可以使用乌兹别克语、英语或俄语：[CONTRIBUTING.md](CONTRIBUTING.md)。问题和想法可以发到 [Discussions](https://github.com/To-Rex/TorexPloy/discussions)。如果这个项目对你有用，点一个星标可以帮助更多人发现它。想支持项目的开发，可以通过 [GitHub Sponsors](https://github.com/sponsors/To-Rex) 赞助。

## 许可证

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex)。你可以自由使用、修改和分发，但必须保留版权声明和许可证文本。

随 TorexPloy 分发的程序和库的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
