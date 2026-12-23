<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>Ein PaaS für den eigenen Server.</b><br>GitHub-Repository verbinden: TorexPloy baut die Anwendung, stellt sie ohne Ausfallzeit bereit und gibt ihr eine Domain mit HTTPS.</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/O%CA%BBzbekcha-0969da?style=for-the-badge" alt="Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/English-0969da?style=for-the-badge" alt="English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-0969da?style=for-the-badge" alt="Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/%E2%9C%93_Deutsch-1a7f37?style=for-the-badge" alt="✓ Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/Fran%C3%A7ais-0969da?style=for-the-badge" alt="Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/Espa%C3%B1ol-0969da?style=for-the-badge" alt="Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0969da?style=for-the-badge" alt="简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=Version&color=0a7d4f" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/Lizenz-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/Sponsor-%E2%9D%A4-ea4aaa.svg" alt="Sponsor"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en-dark.webp">
    <img src="docs/screenshots/project-en.webp" width="920" alt="Das TorexPloy-Dashboard: ein Projekt mit seinen Anwendungen und Datenbanken">
  </picture>
</p>

<p align="center">
  <a href="#schnellstart"><img src="https://img.shields.io/badge/%F0%9F%9A%80-Schnellstart-30363d?style=for-the-badge&labelColor=0969da" alt="Schnellstart"></a>
  <a href="#warum-torexploy"><img src="https://img.shields.io/badge/%F0%9F%92%A1-Warum_TorexPloy%3F-30363d?style=for-the-badge&labelColor=0969da" alt="Warum TorexPloy?"></a>
  <a href="#funktionen"><img src="https://img.shields.io/badge/%E2%9C%A8-Funktionen-30363d?style=for-the-badge&labelColor=0969da" alt="Funktionen"></a>
  <a href="#screenshots"><img src="https://img.shields.io/badge/%F0%9F%93%B8-Screenshots-30363d?style=for-the-badge&labelColor=0969da" alt="Screenshots"></a>
  <a href="#dokumentation"><img src="https://img.shields.io/badge/%F0%9F%93%9A-Dokumentation-30363d?style=for-the-badge&labelColor=0969da" alt="Dokumentation"></a>
  <a href="#sicherheit"><img src="https://img.shields.io/badge/%F0%9F%94%92-Sicherheit-30363d?style=for-the-badge&labelColor=0969da" alt="Sicherheit"></a>
  <a href="#entwicklung"><img src="https://img.shields.io/badge/%F0%9F%94%A7-Entwicklung-30363d?style=for-the-badge&labelColor=0969da" alt="Entwicklung"></a>
  <a href="#lizenz"><img src="https://img.shields.io/badge/%F0%9F%93%84-Lizenz-30363d?style=for-the-badge&labelColor=0969da" alt="Lizenz"></a>
</p>

## Schnellstart

Benötigt wird ein 64-Bit-Linux-Server (empfohlen: Ubuntu 22.04+ oder Debian 12+) mit mindestens 2 GB RAM, offenen Ports 80 und 443 und Root-Zugriff. Das Skript installiert Docker, falls es fehlt.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. `http://<server-ip>:2003` öffnen und das Administratorkonto anlegen.
2. Unter **Settings → Web server** die Domain für das Panel eintragen. Keine Domain? Auf derselben Seite **Use `<IP>.sslip.io`** anklicken, das Zertifikat wird automatisch ausgestellt.
3. Unter **Settings → Git** die GitHub App erstellen und die erste Anwendung bereitstellen.

Die Oberfläche gibt es noch nicht auf Deutsch: Die Menünamen oben stammen aus der englischen Oberfläche.

Spätere Updates werden im Panel mit einem Klick installiert. Von Hand: `git pull && sudo sh deploy/install.sh update`. Die vollständige Anleitung (Port schließen, fertiges Image, Backups, Passwort zurücksetzen, weitere Server): [docs/INSTALLATION.md](docs/INSTALLATION.md), auf Usbekisch.

## Warum TorexPloy?

- **Zehn Sprachen.** Oberfläche, Anleitung und Benachrichtigungen gibt es in 10 Sprachen: Englisch, Russisch, Usbekisch in drei Alphabeten (neues Latein, Latein, Kyrillisch), Karakalpakisch, Kirgisisch, Tadschikisch, Kasachisch und Turkmenisch.
- **TorexAi.** Ein eingebauter KI-Assistent bedient die Plattform, die Server und den Code der Anwendungen in natürlicher Sprache. Jede Aktion läuft mit der eigenen Rolle, Änderungen fragen vorher um Erlaubnis, und die meisten lassen sich rückgängig machen.
- **Server ohne Agent.** Weitere Server werden per SSH angebunden. Sie brauchen nur Docker.
- **Ein Projekt zieht in einem Archiv um.** Datenbanken, Dateien, Code und Einstellungen wandern in einer einzigen verschlüsselten Datei in ein anderes Panel.
- **Offen für Terminal und KI-Agenten.** Die Kommandozeile `torex` und ein MCP-Server: Claude Code, Cursor, VS Code und andere Clients bedienen das Panel mit den Rechten der Person, die sie verbunden hat.
- **Schlank und eigenständig.** Das Panel ist ein einziger Container und speichert seine Daten in SQLite: keine separate Datenbank, kein Queue-Dienst. Es aktualisiert sich selbst und kehrt zur alten Version zurück, wenn die neue nicht startet.
- **Open Source.** MIT-Lizenz: nutzen, ändern, weitergeben.

## Funktionen

| | |
|---|---|
| **Bereitstellung** | GitHub, GitLab, Bitbucket, jede Git-URL, ein Docker-Image oder ein hochgeladener Ordner bzw. eine Zip-Datei. TorexBuilder, Dockerfile, Nixpacks, Railpack, Buildpacks und statische Seiten. Bereitstellung ohne Ausfallzeit, Health Checks, Rollback mit einem Klick, PR-Vorschauen, Docker Compose, fertige Vorlagen (n8n, Grafana, WordPress, Ghost und weitere). |
| **Daten** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Datenbankkonsole im Browser (Tabellen, SQL-Editor, EXPLAIN), S3-kompatibler Dateispeicher, geplante Backups (auch nach S3) und Volume-Backups. Datenbank-Backups werden wöchentlich durch eine Wiederherstellung geprüft, und das Panel selbst wird jede Nacht verschlüsselt gesichert. |
| **Netzwerk und Überwachung** | Automatisches HTTPS über Caddy, Domains und Pfad-Routing, Build- und Laufzeit-Logs in Echtzeit, Metriken für CPU, Arbeitsspeicher, Festplatte und Netzwerk, Web-Terminal, Benachrichtigungen an Telegram, Discord, Slack und Webhooks. |
| **KI und Automatisierung** | TorexAi (Claude, ChatGPT, Grok oder jeder OpenAI-kompatible Anbieter) mit 18 eingebauten Skills, die CLI `torex`, ein MCP-Server, API-Tokens, Cron-Jobs. |
| **Team und Sicherheit** | Rollen und Einladungen, Passkeys, 2FA, Anmeldung mit GitHub, Audit-Log, verschlüsselte Secrets, ein eigenes Netzwerk pro Projekt, mehrere Server, dazu ein eigener Build-Server für schwächere. |

Details zu jedem Punkt: [docs/FEATURES.md](docs/FEATURES.md), auf Usbekisch.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-en-dark.webp">
        <img src="docs/screenshots/ai-en.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi hat gefunden, was die Festplatte füllt, und fragt vor dem Aufräumen nach</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-en.webp" alt="Alle Bereitstellungen des Teams">
      <br><sub>Alle Bereitstellungen des Teams</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-en.webp" alt="Zehn Sprachen, Usbekisch in drei Alphabeten">
      <br><sub>Zehn Sprachen, Usbekisch in drei Alphabeten</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en.webp">
        <img src="docs/screenshots/project-en-dark.webp" alt="Helles und dunkles Design">
      </picture>
      <br><sub>Helles und dunkles Design</sub>
    </td>
  </tr>
</table>

## Dokumentation

Die ausführlichen Dokumente sind vorerst auf Usbekisch verfasst. Das Panel selbst hat eine durchsuchbare Seite **Guide** in allen zehn Sprachen, auch auf Englisch.

| Dokument | Inhalt |
|---|---|
| [Installation, Updates und Server](docs/INSTALLATION.md) | Installationsvarianten, Update-Modi, Backups, Befehle zum Zurücksetzen des Passworts, weitere Server anbinden |
| [Funktionen](docs/FEATURES.md) | Die vollständige Liste; Ordner- oder Zip-Upload, Dateispeicher, Datenbankkonsole, TorexAi, CLI und MCP, Projektumzug, Sprachen |
| [Konfiguration](docs/CONFIGURATION.md) | Umgebungsvariablen des Installationsskripts und des Panels |
| [Architektur](docs/ARCHITECTURE.md) | Aufbau und Entwurfsentscheidungen |
| [Änderungsprotokoll](CHANGELOG.md) | Was sich in jeder Version geändert hat; die Versionen selbst stehen auf der Seite [Releases](https://github.com/To-Rex/TorexPloy/releases) |

## Sicherheit

- Passwörter werden mit scrypt gehasht; Sitzungstokens werden nur als SHA-256-Hash gespeichert. Cookies sind `httpOnly`, `SameSite=Lax` und über HTTPS `Secure`.
- Jedes Secret wird mit AES-256-GCM verschlüsselt, mit einem eigenen, pro Zweck abgeleiteten Schlüssel (HKDF).
- Jedes Projekt läuft in einem eigenen Docker-Netzwerk. Anwendungscontainer starten mit `no-new-privileges`, reduzierten Capabilities sowie PID-, CPU- und Speicherlimits.
- Build-Secrets werden als BuildKit-Secrets übergeben und gelangen nie in die Image-Historie. Geheime Werte werden in Logs maskiert.
- Registry-Zugangsdaten werden verschlüsselt gespeichert und von der API nie zurückgegeben. Für Builds und Compose werden sie in eine CLI-Konfiguration pro Bereitstellung (0600) geschrieben und nach Abschluss gelöscht: Die Zugangsdaten eines Teams sind für ein anderes nicht sichtbar.
- Die Admin-API von Caddy lauscht nur auf dem Loopback im Proxy-Container; Anwendungen erreichen sie nicht.

Der Container `ploy-control` hält den Docker-Socket, das bedeutet Root-Rechte auf dem Server. Der Zugang zum Panel sollte mit Passkeys oder 2FA und starken Passwörtern geschützt werden. Passkeys setzen voraus, dass das Panel über eine HTTPS-Domain erreichbar ist.

Sicherheitslücke gefunden? Bitte kein öffentliches Issue eröffnen, sondern vertraulich melden, wie in [SECURITY.md](SECURITY.md) beschrieben.

## Entwicklung

Node.js 26 wird benötigt.

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # Panel: http://localhost:5173 (leitet an die API weiter)
npm run verify     # Typecheck + Tests + Panel-Build
```

Projektstruktur, Regeln und Hinweise zu lokalem Docker: [CONTRIBUTING.md](CONTRIBUTING.md) (auf Usbekisch). Umgebungsvariablen: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Mitwirken

Fehlerberichte, Ideen und Pull Requests sind willkommen, auf Usbekisch, Englisch oder Russisch: [CONTRIBUTING.md](CONTRIBUTING.md). Fragen und Ideen haben ihren Platz in den [Discussions](https://github.com/To-Rex/TorexPloy/discussions). Wenn das Projekt nützlich ist, hilft ein Stern anderen, es zu finden. Die Entwicklung lässt sich über [GitHub Sponsors](https://github.com/sponsors/To-Rex) unterstützen.

## Lizenz

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). Nutzung, Änderung und Weitergabe sind frei; der Urheberrechtshinweis und der Lizenztext müssen erhalten bleiben.

Lizenzen der mit TorexPloy ausgelieferten Programme und Bibliotheken: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
