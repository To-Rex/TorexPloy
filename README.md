<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

<h1 align="center">TorexPloy</h1>

<p align="center"><b>Oʻz serveringizda ishlaydigan PaaS.</b><br>GitHub repozitoriyasini ulaysiz, TorexPloy uni yigʻadi, uzilishsiz joylashtiradi va HTTPS bilan domen beradi.</p>

<p align="center">
  <b>🌐 Til · Language · Язык</b><br>
  <a href="README.md"><img src="https://img.shields.io/badge/%E2%9C%93_O%CA%BBzbekcha-1a7f37?style=for-the-badge" alt="✓ Oʻzbekcha"></a>
  <a href="README.en.md"><img src="https://img.shields.io/badge/English-0969da?style=for-the-badge" alt="English"></a>
  <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-0969da?style=for-the-badge" alt="Русский"></a>
  <a href="README.de.md"><img src="https://img.shields.io/badge/Deutsch-0969da?style=for-the-badge" alt="Deutsch"></a>
  <a href="README.fr.md"><img src="https://img.shields.io/badge/Fran%C3%A7ais-0969da?style=for-the-badge" alt="Français"></a>
  <a href="README.es.md"><img src="https://img.shields.io/badge/Espa%C3%B1ol-0969da?style=for-the-badge" alt="Español"></a>
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0969da?style=for-the-badge" alt="简体中文"></a>
</p>

<p align="center">
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml"><img src="https://github.com/To-Rex/TorexPloy/actions/workflows/image.yml/badge.svg" alt="image"></a>
  <a href="https://github.com/To-Rex/TorexPloy/releases"><img src="https://img.shields.io/github/package-json/v/To-Rex/TorexPloy?label=versiya&color=0a7d4f" alt="versiya"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/litsenziya-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/sponsors/To-Rex"><img src="https://img.shields.io/badge/homiylik-%E2%9D%A4-ea4aaa.svg" alt="Homiylik"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-uz-dark.webp">
    <img src="docs/screenshots/project-uz.webp" width="920" alt="TorexPloy paneli: loyiha sahifasi, ilovalar va bazalar">
  </picture>
</p>

<p align="center">
  <a href="#tez-boshlash"><img src="https://img.shields.io/badge/%F0%9F%9A%80-Tez_boshlash-30363d?style=for-the-badge&labelColor=0969da" alt="Tez boshlash"></a>
  <a href="#nega-torexploy"><img src="https://img.shields.io/badge/%F0%9F%92%A1-Nega_TorexPloy%3F-30363d?style=for-the-badge&labelColor=0969da" alt="Nega TorexPloy?"></a>
  <a href="#imkoniyatlar"><img src="https://img.shields.io/badge/%E2%9C%A8-Imkoniyatlar-30363d?style=for-the-badge&labelColor=0969da" alt="Imkoniyatlar"></a>
  <a href="#skrinshotlar"><img src="https://img.shields.io/badge/%F0%9F%93%B8-Skrinshotlar-30363d?style=for-the-badge&labelColor=0969da" alt="Skrinshotlar"></a>
  <a href="#hujjatlar"><img src="https://img.shields.io/badge/%F0%9F%93%9A-Hujjatlar-30363d?style=for-the-badge&labelColor=0969da" alt="Hujjatlar"></a>
  <a href="#xavfsizlik"><img src="https://img.shields.io/badge/%F0%9F%94%92-Xavfsizlik-30363d?style=for-the-badge&labelColor=0969da" alt="Xavfsizlik"></a>
  <a href="#ishlab-chiqish"><img src="https://img.shields.io/badge/%F0%9F%94%A7-Ishlab_chiqish-30363d?style=for-the-badge&labelColor=0969da" alt="Ishlab chiqish"></a>
  <a href="#litsenziya"><img src="https://img.shields.io/badge/%F0%9F%93%84-Litsenziya-30363d?style=for-the-badge&labelColor=0969da" alt="Litsenziya"></a>
</p>

## Tez boshlash

Kerak: 64-bit Linux server (Ubuntu 22.04+ yoki Debian 12+ tavsiya etiladi), kamida 2 GB RAM, ochiq 80 va 443 portlar, root kirish. Docker boʻlmasa, skript oʻzi oʻrnatadi.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

1. `http://<server-ip>:2003` manzilini oching va administrator hisobini yarating.
2. **Sozlamalar → Veb-server** boʻlimida panel domenini kiriting. Domeningiz boʻlmasa, shu sahifadagi **`<IP>.sslip.io` manzilidan foydalanish** havolasini bosing: sertifikat avtomatik olinadi.
3. **Sozlamalar → Git** boʻlimida GitHub App yarating va birinchi ilovangizni joylashtiring.

Keyingi yangilanishlar panelning oʻzidan, bitta tugma bilan oʻrnatiladi. Qoʻlda: `git pull && sudo sh deploy/install.sh update`. Toʻliq qoʻllanma (portni yopish, tayyor image, zaxira nusxa, parolni tiklash, qoʻshimcha serverlar): [docs/INSTALLATION.md](docs/INSTALLATION.md).

## Nega TorexPloy?

- **Ona tilingizda.** Interfeys, qoʻllanma va bildirishnomalar 10 tilda: oʻzbekcha uch alifboda (yangi lotin, lotin, kirill), qoraqalpoq, rus, ingliz, qirgʻiz, tojik, qozoq va turkman.
- **TorexAi.** Panelga oʻrnatilgan AI yordamchi platformani, serverlarni va ilova kodini oddiy tilda boshqaradi. Har bir amal sizning rolingiz bilan bajariladi, oʻzgarishlar oldin ruxsat soʻraydi, koʻpini orqaga qaytarish mumkin.
- **Agentsiz serverlar.** Qoʻshimcha server SSH orqali ulanadi. Unda faqat Docker boʻlsa yetarli.
- **Loyiha bitta arxivda koʻchadi.** Bazalar, fayllar, kod va sozlamalar shifrlangan bitta faylda boshqa panelga oʻtadi.
- **Terminal va AI agentlar uchun ochiq.** `torex` buyruq qatori va MCP server: Claude Code, Cursor, VS Code va boshqa mijozlar panelni ulangan odamning huquqlari bilan boshqaradi.
- **Yengil va mustaqil.** Panel bitta konteyner, maʼlumotlari SQLite’da saqlanadi: alohida baza yoki navbat servisi kerak emas. Oʻzini oʻzi yangilaydi; yangi versiya koʻtarilmasa, eskisiga qaytadi.
- **Ochiq kod.** MIT litsenziyasi: erkin foydalaning, oʻzgartiring va tarqating.

## Imkoniyatlar

| | |
|---|---|
| **Joylashtirish** | GitHub, GitLab, Bitbucket, istalgan Git URL, Docker image yoki papka/zip yuklash. TorexBuilder, Dockerfile, Nixpacks, Railpack, buildpack’lar va statik saytlar. Uzilishsiz deploy, health-check, bir bosishda rollback, PR preview, Docker Compose, tayyor shablonlar (n8n, Grafana, WordPress, Ghost va boshqalar). |
| **Maʼlumotlar** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Brauzerdagi baza konsoli (jadvallar, SQL muharriri, EXPLAIN), S3-mos fayl ombori, jadval boʻyicha zaxira nusxalar (S3’ga ham) va disklar zaxirasi. Baza nusxasi har hafta sinab tiklab koʻriladi, panelning oʻzi ham har kecha shifrlab nusxalanadi. |
| **Tarmoq va kuzatuv** | Caddy orqali avtomatik HTTPS, domenlar va yoʻl boʻyicha marshrutlash, jonli build va runtime loglari, CPU/RAM/disk/tarmoq metrikalari, veb-terminal, Telegram, Discord, Slack va webhook bildirishnomalari. |
| **AI va avtomatlashtirish** | TorexAi (Claude, ChatGPT, Grok yoki OpenAI formatidagi istalgan provayder) va 18 ta ichki skill, `torex` CLI, MCP server, API tokenlar, cron vazifalar. |
| **Jamoa va xavfsizlik** | Rollar va taklifnomalar, passkey, 2FA, GitHub orqali kirish, audit jurnali, shifrlangan sirlar, har bir loyihaga alohida tarmoq, bir nechta server, zaif serverlar uchun alohida yigʻish serveri. |

Har birining tafsiloti: [docs/FEATURES.md](docs/FEATURES.md).

## Skrinshotlar

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ai-uz-dark.webp">
        <img src="docs/screenshots/ai-uz.webp" alt="TorexAi">
      </picture>
      <br><sub>TorexAi: disk nimaga toʻlganini topdi va tozalashdan oldin ruxsat soʻrayapti</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/deployments-uz.webp" alt="Jamoadagi barcha joylashtirishlar">
      <br><sub>Jamoadagi barcha joylashtirishlar</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/languages-uz.webp" alt="Oʻnta til, oʻzbekcha uch alifboda">
      <br><sub>Oʻnta til, oʻzbekcha uch alifboda</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/project-uz.webp">
        <img src="docs/screenshots/project-uz-dark.webp" alt="Yorugʻ va qorongʻi tema">
      </picture>
      <br><sub>Yorugʻ va qorongʻi tema</sub>
    </td>
  </tr>
</table>

## Hujjatlar

| Hujjat | Nima bor |
|---|---|
| [Oʻrnatish, yangilash va serverlar](docs/INSTALLATION.md) | Oʻrnatish variantlari, yangilash rejimlari, zaxira nusxa, parolni tiklash buyruqlari, qoʻshimcha server ulash |
| [Imkoniyatlar](docs/FEATURES.md) | Toʻliq roʻyxat; papka yoki zip yuklash, fayl ombori, baza konsoli, TorexAi, CLI va MCP, loyihani koʻchirish, tillar |
| [Sozlash](docs/CONFIGURATION.md) | Oʻrnatish skripti va panelning muhit oʻzgaruvchilari |
| [Arxitektura](docs/ARCHITECTURE.md) | Tuzilma va dizayn qarorlari |
| [Oʻzgarishlar tarixi](CHANGELOG.md) | Har bir versiyada nima oʻzgargani; versiyalarning oʻzi [Releases](https://github.com/To-Rex/TorexPloy/releases) sahifasida |

Panelning oʻzida ham **Qoʻllanma** sahifasi bor: qidiruv bilan, oʻnta tilda.

## Xavfsizlik

- Parollar scrypt bilan, sessiya tokenlari faqat SHA-256 koʻrinishida saqlanadi. Cookie’lar `httpOnly`, `SameSite=Lax`, HTTPS’da `Secure`.
- Barcha sirlar AES-256-GCM bilan shifrlanadi, har bir maqsad uchun alohida kalit hosil qilinadi (HKDF).
- Har bir loyiha alohida Docker tarmogʻida ishlaydi. Ilova konteynerlari `no-new-privileges`, cheklangan capability’lar va PID/CPU/RAM chegaralari bilan ishga tushadi.
- Build vaqtidagi sirlar BuildKit secret orqali uzatiladi va image tarixiga tushmaydi. Loglarda maxfiy qiymatlar yashiriladi.
- Registr loginlari shifrlangan holda saqlanadi va API’da qaytarilmaydi. Build va compose uchun ular har bir deploy’ning alohida CLI config’iga (0600) yoziladi va ish tugashi bilan oʻchiriladi: bir jamoa logini boshqa jamoaga koʻrinmaydi.
- Caddy admin API faqat proxy konteynerining ichki loopback’ida ochiq, ilovalar uni koʻra olmaydi.

`ploy-control` konteyneri Docker soketiga ega, ya’ni server ustidan root darajasidagi huquqqa ega. Panelga kirishni passkey yoki 2FA va kuchli parollar bilan himoyalang. Passkey uchun panel HTTPS domenida ochilgan boʻlishi kerak.

Zaiflik topsangiz, ochiq issue yozmang: [SECURITY.md](SECURITY.md) boʻyicha yopiq xabar yuboring.

## Ishlab chiqish

Node.js 26 kerak.

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # panel: http://localhost:5173 (API’ga proxy qiladi)
npm run verify     # typecheck + testlar + panel build
```

Loyiha tuzilishi, qoidalar va lokal Docker haqida: [CONTRIBUTING.md](CONTRIBUTING.md). Muhit oʻzgaruvchilari: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Hissa qoʻshish

Xato haqida xabar, taklif va pull request’lar qabul qilinadi: [CONTRIBUTING.md](CONTRIBUTING.md). Savol va gʻoyalar uchun [Discussions](https://github.com/To-Rex/TorexPloy/discussions) boʻlimi ochiq. Loyiha foydali boʻlsa, yulduzcha bosing: boshqalar ham topishi osonlashadi. Rivojlanishini qoʻllab-quvvatlamoqchi boʻlsangiz, [GitHub Sponsors](https://github.com/sponsors/To-Rex) orqali homiylik qilishingiz mumkin.

## Litsenziya

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). Erkin foydalanish, oʻzgartirish va tarqatish mumkin; mualliflik yozuvi va litsenziya matni saqlanishi shart.

TorexPloy bilan birga tarqatiladigan dasturlar va kutubxonalarning litsenziyalari: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
