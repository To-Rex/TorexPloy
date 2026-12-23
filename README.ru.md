<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>PaaS, который работает на вашем сервере.</b><br>Подключаете репозиторий GitHub, а TorexPloy собирает его, разворачивает без простоя и выдаёт домен с HTTPS.</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/O%CA%BBzbekcha-0969da?style=for-the-badge" alt="Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/English-0969da?style=for-the-badge" alt="English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%E2%9C%93_%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-1a7f37?style=for-the-badge" alt="✓ Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/Deutsch-0969da?style=for-the-badge" alt="Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/Fran%C3%A7ais-0969da?style=for-the-badge" alt="Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/Espa%C3%B1ol-0969da?style=for-the-badge" alt="Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0969da?style=for-the-badge" alt="简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=%D0%B2%D0%B5%D1%80%D1%81%D0%B8%D1%8F&color=0a7d4f" alt="версия"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/%D0%BB%D0%B8%D1%86%D0%B5%D0%BD%D0%B7%D0%B8%D1%8F-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/%D1%81%D0%BF%D0%BE%D0%BD%D1%81%D0%BE%D1%80-%E2%9D%A4-ea4aaa.svg" alt="Спонсор"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-ru-dark.webp">
    <img src="docs/screenshots/project-ru.webp" width="920" alt="Панель TorexPloy: проект с приложениями и базами данных">
  </picture>
</p>

<p align="center">
  <a href="#быстрый-старт"><img src="https://img.shields.io/badge/%F0%9F%9A%80-%D0%91%D1%8B%D1%81%D1%82%D1%80%D1%8B%D0%B9_%D1%81%D1%82%D0%B0%D1%80%D1%82-30363d?style=for-the-badge&labelColor=0969da" alt="Быстрый старт"></a>
  <a href="#почему-torexploy"><img src="https://img.shields.io/badge/%F0%9F%92%A1-%D0%9F%D0%BE%D1%87%D0%B5%D0%BC%D1%83_TorexPloy%3F-30363d?style=for-the-badge&labelColor=0969da" alt="Почему TorexPloy?"></a>
  <a href="#возможности"><img src="https://img.shields.io/badge/%E2%9C%A8-%D0%92%D0%BE%D0%B7%D0%BC%D0%BE%D0%B6%D0%BD%D0%BE%D1%81%D1%82%D0%B8-30363d?style=for-the-badge&labelColor=0969da" alt="Возможности"></a>
  <a href="#скриншоты"><img src="https://img.shields.io/badge/%F0%9F%93%B8-%D0%A1%D0%BA%D1%80%D0%B8%D0%BD%D1%88%D0%BE%D1%82%D1%8B-30363d?style=for-the-badge&labelColor=0969da" alt="Скриншоты"></a>
  <a href="#документация"><img src="https://img.shields.io/badge/%F0%9F%93%9A-%D0%94%D0%BE%D0%BA%D1%83%D0%BC%D0%B5%D0%BD%D1%82%D0%B0%D1%86%D0%B8%D1%8F-30363d?style=for-the-badge&labelColor=0969da" alt="Документация"></a>
  <a href="#безопасность"><img src="https://img.shields.io/badge/%F0%9F%94%92-%D0%91%D0%B5%D0%B7%D0%BE%D0%BF%D0%B0%D1%81%D0%BD%D0%BE%D1%81%D1%82%D1%8C-30363d?style=for-the-badge&labelColor=0969da" alt="Безопасность"></a>
  <a href="#разработка"><img src="https://img.shields.io/badge/%F0%9F%94%A7-%D0%A0%D0%B0%D0%B7%D1%80%D0%B0%D0%B1%D0%BE%D1%82%D0%BA%D0%B0-30363d?style=for-the-badge&labelColor=0969da" alt="Разработка"></a>
  <a href="#лицензия"><img src="https://img.shields.io/badge/%F0%9F%93%84-%D0%9B%D0%B8%D1%86%D0%B5%D0%BD%D0%B7%D0%B8%D1%8F-30363d?style=for-the-badge&labelColor=0969da" alt="Лицензия"></a>
</p>

## Быстрый старт

Нужен 64-битный сервер с Linux (рекомендуется Ubuntu 22.04+ или Debian 12+), не меньше 2 ГБ памяти, открытые порты 80 и 443 и доступ root. Если Docker не установлен, скрипт поставит его сам.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. Откройте `http://<server-ip>:2003` и создайте учётную запись администратора.
2. В разделе **Настройки → Веб-сервер** укажите домен панели. Домена нет? Нажмите на той же странице **Использовать `<IP>.sslip.io`**, и сертификат будет получен автоматически.
3. В разделе **Настройки → Git** создайте GitHub App и разверните первое приложение.

Дальнейшие обновления ставятся из самой панели одной кнопкой. Вручную: `git pull && sudo sh deploy/install.sh update`. Полное руководство (закрытие порта, готовый образ, резервные копии, восстановление пароля, дополнительные серверы): [docs/INSTALLATION.md](docs/INSTALLATION.md), на узбекском.

## Почему TorexPloy?

- **На вашем языке.** Интерфейс, руководство и уведомления на 10 языках: узбекский в трёх алфавитах (новая латиница, латиница, кириллица), каракалпакский, русский, английский, киргизский, таджикский, казахский и туркменский.
- **TorexAi.** Встроенный ИИ-помощник управляет платформой, серверами и кодом приложений на обычном языке. Каждое действие выполняется с вашей ролью, изменения сначала спрашивают разрешения, и большинство из них можно отменить.
- **Серверы без агента.** Дополнительный сервер подключается по SSH. На нём нужен только Docker.
- **Проект переезжает одним архивом.** Базы, файлы, код и настройки переносятся в другую панель одним зашифрованным файлом.
- **Открыт для терминала и ИИ-агентов.** Командная строка `torex` и MCP-сервер: Claude Code, Cursor, VS Code и другие клиенты управляют панелью с правами того, кто их подключил.
- **Лёгкий и самодостаточный.** Панель работает в одном контейнере и хранит данные в SQLite: отдельная база или сервис очередей не нужны. Она обновляет себя сама, а если новая версия не поднялась, возвращает прежнюю.
- **Открытый код.** Лицензия MIT: используйте, изменяйте и распространяйте свободно.

## Возможности

| | |
|---|---|
| **Развёртывание** | GitHub, GitLab, Bitbucket, любой Git URL, образ Docker или загрузка папки и zip. TorexBuilder, Dockerfile, Nixpacks, Railpack, buildpack’и и статические сайты. Деплой без простоя, health-check, откат в один клик, PR preview, Docker Compose, готовые шаблоны (n8n, Grafana, WordPress, Ghost и другие). |
| **Данные** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Консоль базы в браузере (таблицы, редактор SQL, EXPLAIN), S3-совместимое файловое хранилище, резервные копии по расписанию (в том числе в S3) и копии томов. Копия базы раз в неделю проверяется восстановлением, а сама панель каждую ночь сохраняется в зашифрованную копию. |
| **Сеть и наблюдение** | Автоматический HTTPS через Caddy, домены и маршрутизация по пути, живые логи сборки и работы, метрики процессора, памяти, диска и сети, веб-терминал, уведомления в Telegram, Discord, Slack и на webhook. |
| **ИИ и автоматизация** | TorexAi (Claude, ChatGPT, Grok или любой провайдер в формате OpenAI) и 18 встроенных навыков, CLI `torex`, MCP-сервер, API-токены, задачи cron. |
| **Команда и безопасность** | Роли и приглашения, passkey, 2FA, вход через GitHub, журнал аудита, зашифрованные секреты, отдельная сеть для каждого проекта, несколько серверов и отдельный сервер сборки для слабых. |

Подробности по каждому пункту: [docs/FEATURES.md](docs/FEATURES.md), на узбекском.

## Скриншоты

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-ru-dark.webp">
        <img src="docs/screenshots/ai-ru.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi выяснил, чем занят диск, и спрашивает разрешения перед очисткой</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-ru.webp" alt="Все деплои команды">
      <br><sub>Все деплои команды</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-ru.webp" alt="Десять языков, узбекский в трёх алфавитах">
      <br><sub>Десять языков, узбекский в трёх алфавитах</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-ru.webp">
        <img src="docs/screenshots/project-ru-dark.webp" alt="Светлая и тёмная темы">
      </picture>
      <br><sub>Светлая и тёмная темы</sub>
    </td>
  </tr>
</table>

## Документация

Подробные документы пока написаны на узбекском. В самой панели есть страница **Руководство** с поиском, на всех десяти языках, включая русский.

| Документ | Что внутри |
|---|---|
| [Установка, обновление и серверы](docs/INSTALLATION.md) | Варианты установки, режимы обновления, резервная копия, команды восстановления пароля, подключение дополнительных серверов |
| [Возможности](docs/FEATURES.md) | Полный список; загрузка папки или zip, файловое хранилище, консоль базы, TorexAi, CLI и MCP, перенос проекта, языки |
| [Настройка](docs/CONFIGURATION.md) | Переменные окружения установочного скрипта и панели |
| [Архитектура](docs/ARCHITECTURE.md) | Устройство и проектные решения |
| [История изменений](CHANGELOG.md) | Что изменилось в каждой версии; сами версии на странице [Releases](https://github.com/To-Rex/TorexPloy/releases) |

## Безопасность

- Пароли хешируются scrypt, токены сессий хранятся только в виде SHA-256. Cookie имеют флаги `httpOnly`, `SameSite=Lax`, а по HTTPS ещё и `Secure`.
- Все секреты шифруются AES-256-GCM, для каждой цели выводится отдельный ключ (HKDF).
- Каждый проект работает в своей сети Docker. Контейнеры приложений запускаются с `no-new-privileges`, урезанными capability и ограничениями PID, процессора и памяти.
- Секреты сборки передаются как BuildKit secret и не попадают в историю образа. В логах секретные значения скрываются.
- Логины реестров хранятся зашифрованными и не возвращаются через API. Для сборки и compose они записываются в отдельный CLI-конфиг каждого деплоя (0600) и удаляются по окончании работы: логин одной команды не виден другой.
- Admin API Caddy доступен только на loopback внутри контейнера прокси, приложения его не видят.

Контейнер `ploy-control` имеет доступ к сокету Docker, то есть права уровня root на сервере. Защищайте вход в панель с помощью passkey или 2FA и надёжных паролей. Для passkey панель должна открываться по домену с HTTPS.

Нашли уязвимость? Не создавайте открытый issue: отправьте закрытое сообщение, как описано в [SECURITY.md](SECURITY.md).

## Разработка

Нужен Node.js 26.

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # панель: http://localhost:5173 (проксирует на API)
npm run verify     # проверка типов + тесты + сборка панели
```

Структура проекта, правила и заметки о локальном Docker: [CONTRIBUTING.md](CONTRIBUTING.md) (на узбекском). Переменные окружения: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Участие

Сообщения об ошибках, предложения и pull request’ы приветствуются, на узбекском, русском или английском: [CONTRIBUTING.md](CONTRIBUTING.md). Для вопросов и идей открыт раздел [Discussions](https://github.com/To-Rex/TorexPloy/discussions). Если проект вам полезен, поставьте звезду: так его проще найти другим. Поддержать разработку можно через [GitHub Sponsors](https://github.com/sponsors/To-Rex).

## Лицензия

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). Можно свободно использовать, изменять и распространять; уведомление об авторстве и текст лицензии должны сохраняться.

Лицензии программ и библиотек, которые распространяются вместе с TorexPloy: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
