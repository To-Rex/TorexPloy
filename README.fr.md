<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>Un PaaS qui tourne sur votre propre serveur.</b><br>Connectez un dépôt GitHub : TorexPloy le construit, le déploie sans interruption et lui attribue un domaine en HTTPS.</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/O%CA%BBzbekcha-0969da?style=for-the-badge" alt="Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/English-0969da?style=for-the-badge" alt="English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-0969da?style=for-the-badge" alt="Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/Deutsch-0969da?style=for-the-badge" alt="Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/%E2%9C%93_Fran%C3%A7ais-1a7f37?style=for-the-badge" alt="✓ Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/Espa%C3%B1ol-0969da?style=for-the-badge" alt="Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0969da?style=for-the-badge" alt="简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=version&color=0a7d4f" alt="version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/sponsor-%E2%9D%A4-ea4aaa.svg" alt="Sponsor"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en-dark.webp">
    <img src="docs/screenshots/project-en.webp" width="920" alt="Le tableau de bord de TorexPloy : un projet avec ses applications et ses bases de données">
  </picture>
</p>

<p align="center">
  <a href="#démarrage-rapide"><img src="https://img.shields.io/badge/%F0%9F%9A%80-D%C3%A9marrage_rapide-30363d?style=for-the-badge&labelColor=0969da" alt="Démarrage rapide"></a>
  <a href="#pourquoi-torexploy-"><img src="https://img.shields.io/badge/%F0%9F%92%A1-Pourquoi_TorexPloy_%3F-30363d?style=for-the-badge&labelColor=0969da" alt="Pourquoi TorexPloy ?"></a>
  <a href="#fonctionnalités"><img src="https://img.shields.io/badge/%E2%9C%A8-Fonctionnalit%C3%A9s-30363d?style=for-the-badge&labelColor=0969da" alt="Fonctionnalités"></a>
  <a href="#captures-décran"><img src="https://img.shields.io/badge/%F0%9F%93%B8-Captures_d%E2%80%99%C3%A9cran-30363d?style=for-the-badge&labelColor=0969da" alt="Captures d’écran"></a>
  <a href="#documentation"><img src="https://img.shields.io/badge/%F0%9F%93%9A-Documentation-30363d?style=for-the-badge&labelColor=0969da" alt="Documentation"></a>
  <a href="#sécurité"><img src="https://img.shields.io/badge/%F0%9F%94%92-S%C3%A9curit%C3%A9-30363d?style=for-the-badge&labelColor=0969da" alt="Sécurité"></a>
  <a href="#développement"><img src="https://img.shields.io/badge/%F0%9F%94%A7-D%C3%A9veloppement-30363d?style=for-the-badge&labelColor=0969da" alt="Développement"></a>
  <a href="#licence"><img src="https://img.shields.io/badge/%F0%9F%93%84-Licence-30363d?style=for-the-badge&labelColor=0969da" alt="Licence"></a>
</p>

## Démarrage rapide

Il vous faut un serveur Linux 64 bits (Ubuntu 22.04+ ou Debian 12+ recommandé) avec au moins 2 Go de RAM, les ports 80 et 443 ouverts et un accès root. Le script installe Docker s’il est absent.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. Ouvrez `http://<server-ip>:2003` et créez le compte administrateur.
2. Dans **Settings → Web server**, saisissez le domaine du panneau. Pas de domaine ? Cliquez sur **Use `<IP>.sslip.io`** sur la même page et le certificat est émis automatiquement.
3. Dans **Settings → Git**, créez la GitHub App et déployez votre première application.

L’interface n’existe pas encore en français : les noms de menus ci-dessus sont ceux de l’interface anglaise.

Les mises à jour suivantes s’installent depuis le panneau en un clic. À la main : `git pull && sudo sh deploy/install.sh update`. Le guide complet (fermeture du port, image précompilée, sauvegardes, récupération du mot de passe, serveurs supplémentaires) : [docs/INSTALLATION.md](docs/INSTALLATION.md), en ouzbek.

## Pourquoi TorexPloy ?

- **Dix langues.** L’interface, le guide et les notifications existent en 10 langues : anglais, russe, ouzbek en trois alphabets (nouveau latin, latin, cyrillique), karakalpak, kirghize, tadjik, kazakh et turkmène.
- **TorexAi.** Un assistant IA intégré pilote la plateforme, vos serveurs et le code de vos applications en langage naturel. Chaque action s’exécute avec votre propre rôle, les modifications demandent votre accord au préalable et la plupart peuvent être annulées.
- **Serveurs sans agent.** Les serveurs supplémentaires se connectent en SSH. Docker leur suffit.
- **Un projet se déplace en une seule archive.** Bases de données, fichiers, code et réglages passent vers un autre panneau dans un seul fichier chiffré.
- **Ouvert au terminal et aux agents IA.** La ligne de commande `torex` et un serveur MCP : Claude Code, Cursor, VS Code et d’autres clients pilotent le panneau avec les droits de la personne qui les a connectés.
- **Léger et autonome.** Le panneau tient dans un seul conteneur et garde ses données dans SQLite : pas de base de données ni de service de file d’attente à part. Il se met à jour tout seul et revient à l’ancienne version si la nouvelle ne démarre pas.
- **Open source.** Sous licence MIT : utilisez-le, modifiez-le, distribuez-le.

## Fonctionnalités

| | |
|---|---|
| **Déploiement** | GitHub, GitLab, Bitbucket, n’importe quelle URL Git, une image Docker, ou un dossier ou un zip déposé. TorexBuilder, Dockerfile, Nixpacks, Railpack, buildpacks et sites statiques. Déploiements sans interruption, contrôles de santé, retour arrière en un clic, aperçus de PR, Docker Compose, modèles prêts à l’emploi (n8n, Grafana, WordPress, Ghost et d’autres). |
| **Données** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Console de base de données dans le navigateur (tables, éditeur SQL, EXPLAIN), stockage de fichiers compatible S3, sauvegardes planifiées (vers S3 aussi) et sauvegardes de volumes. Chaque semaine, une sauvegarde de base est vérifiée par une restauration, et le panneau lui-même est sauvegardé, chiffré, chaque nuit. |
| **Réseau et supervision** | HTTPS automatique via Caddy, domaines et routage par chemin, journaux de build et d’exécution en direct, métriques de CPU, de mémoire, de disque et de réseau, terminal web, notifications vers Telegram, Discord, Slack et des webhooks. |
| **IA et automatisation** | TorexAi (Claude, ChatGPT, Grok ou tout fournisseur compatible OpenAI) avec 18 compétences intégrées, la CLI `torex`, un serveur MCP, des jetons d’API, des tâches cron. |
| **Équipe et sécurité** | Rôles et invitations, passkeys, 2FA, connexion avec GitHub, journal d’audit, secrets chiffrés, un réseau distinct par projet, plusieurs serveurs, et un serveur de build à part pour les plus petits. |

Le détail de chacune : [docs/FEATURES.md](docs/FEATURES.md), en ouzbek.

## Captures d’écran

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-en-dark.webp">
        <img src="docs/screenshots/ai-en.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi a trouvé ce qui remplissait le disque et demande avant de nettoyer</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-en.webp" alt="Tous les déploiements de l’équipe">
      <br><sub>Tous les déploiements de l’équipe</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-en.webp" alt="Dix langues, l’ouzbek en trois alphabets">
      <br><sub>Dix langues, l’ouzbek en trois alphabets</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-en.webp">
        <img src="docs/screenshots/project-en-dark.webp" alt="Thèmes clair et sombre">
      </picture>
      <br><sub>Thèmes clair et sombre</sub>
    </td>
  </tr>
</table>

## Documentation

Les documents détaillés sont pour l’instant rédigés en ouzbek. Le panneau lui-même propose une page **Guide** avec recherche dans les dix langues, dont l’anglais.

| Document | Contenu |
|---|---|
| [Installation, mises à jour et serveurs](docs/INSTALLATION.md) | Options d’installation, modes de mise à jour, sauvegardes, commandes de récupération du mot de passe, connexion de serveurs supplémentaires |
| [Fonctionnalités](docs/FEATURES.md) | La liste complète ; envoi d’un dossier ou d’un zip, stockage de fichiers, console de base de données, TorexAi, CLI et MCP, déplacement d’un projet, langues |
| [Configuration](docs/CONFIGURATION.md) | Variables d’environnement du script d’installation et du panneau |
| [Architecture](docs/ARCHITECTURE.md) | Structure et choix de conception |
| [Journal des modifications](CHANGELOG.md) | Ce qui a changé dans chaque version ; les versions elles-mêmes sont sur la page [Releases](https://github.com/To-Rex/TorexPloy/releases) |

## Sécurité

- Les mots de passe sont hachés avec scrypt ; les jetons de session ne sont stockés que sous forme d’empreintes SHA-256. Les cookies sont `httpOnly`, `SameSite=Lax`, et `Secure` en HTTPS.
- Chaque secret est chiffré avec AES-256-GCM, avec une clé distincte dérivée pour chaque usage (HKDF).
- Chaque projet tourne dans son propre réseau Docker. Les conteneurs d’application démarrent avec `no-new-privileges`, des capabilities réduites et des limites de PID, de CPU et de mémoire.
- Les secrets de build sont transmis comme secrets BuildKit et n’entrent jamais dans l’historique de l’image. Les valeurs secrètes sont masquées dans les journaux.
- Les identifiants de registre sont stockés chiffrés et jamais renvoyés par l’API. Pour les builds et compose, ils sont écrits dans une configuration CLI propre à chaque déploiement (0600) et supprimés à la fin du travail : les identifiants d’une équipe ne sont pas visibles par une autre.
- L’API d’administration de Caddy n’écoute que sur la boucle locale dans le conteneur du proxy ; les applications ne peuvent pas l’atteindre.

Le conteneur `ploy-control` détient le socket Docker, ce qui revient à un pouvoir de niveau root sur le serveur. Protégez l’accès au panneau avec des passkeys ou la 2FA et des mots de passe forts. Les passkeys exigent que le panneau soit servi depuis un domaine en HTTPS.

Vous avez trouvé une vulnérabilité ? N’ouvrez pas d’issue publique : signalez-la en privé comme décrit dans [SECURITY.md](SECURITY.md).

## Développement

Node.js 26 est requis.

```sh
npm install
npm run dev        # API : http://localhost:3000
npm run dev:web    # panneau : http://localhost:5173 (proxy vers l’API)
npm run verify     # typecheck + tests + build du panneau
```

Organisation du projet, règles et notes sur Docker en local : [CONTRIBUTING.md](CONTRIBUTING.md) (en ouzbek). Variables d’environnement : [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Contribuer

Les rapports de bugs, les idées et les pull requests sont les bienvenus, en ouzbek, en anglais ou en russe : [CONTRIBUTING.md](CONTRIBUTING.md). Les questions et les idées ont leur place dans les [Discussions](https://github.com/To-Rex/TorexPloy/discussions). Si le projet vous est utile, une étoile aide d’autres personnes à le trouver. Pour soutenir son développement, vous pouvez le sponsoriser via [GitHub Sponsors](https://github.com/sponsors/To-Rex).

## Licence

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). Vous pouvez l’utiliser, le modifier et le distribuer librement ; la mention de copyright et le texte de la licence doivent être conservés.

Licences des programmes et bibliothèques distribués avec TorexPloy : [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
