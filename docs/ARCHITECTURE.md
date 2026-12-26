# TorexPloy — arxitektura va ijro rejasi

> Self-hosted PaaS: GitHub repo → build → zero-downtime deploy → domen + HTTPS.
> Bitta VPS'dan boshlanadi, SSH orqali istalgancha serverga kengayadi.

## 1. Asosiy qarorlar

| Qatlam | Tanlov | Nima uchun |
|---|---|---|
| Runtime | **Node.js 26, native TypeScript** | Server uchun build bosqichi yo'q; `node:sqlite`, `fetch`, `crypto` ichida tayyor. |
| Control-plane DB | **SQLite (WAL) — `node:sqlite`** | Bitta fayl, atomik tranzaksiyalar, ops talab qilmaydi. Control-plane yuklamasi (ko'p o'qish, kam yozish) uchun ideal. Zaxira nusxa — bitta fayl. |
| HTTP | **Hono + @hono/node-server** | Kichik va tez, web-standart API, SSE helper. Tashqi bog'liqligi deyarli yo'q. |
| Validatsiya | **zod** (`@ploy/shared`) | Bitta schema server va UI'da ishlaydi, shuning uchun API kontrakti ikki joyda alohida yozilmaydi. |
| Konteynerlar | **Docker Engine API** (unix socket) + **`docker buildx` CLI** | Lifecycle, stats, events va loglar to'g'ridan-to'g'ri API orqali (CLI matnini parse qilish yo'q). Build uchun BuildKit CLI ishlatiladi, chunki kesh, `--mount=type=cache` va bekor qilish faqat shu yerda to'liq ishlaydi. |
| Multi-server | **SSH tunnel** (`ssh … docker system dial-stdio`) | Remote serverga agent o'rnatish shart emas, faqat Docker va SSH kalit kerak (kalitni panel yaratadi va parol orqali o'zi o'rnatadi, yoki operator o'z kalitini beradi). Tunnel lokal unix socket bo'lib ochiladi, shuning uchun Docker kodi local va remote uchun **bir xil**. |
| Reverse proxy | **Caddy** (har bir serverda `ploy-proxy`) | Avtomatik ACME (Let's Encrypt + ZeroSSL), atomik graceful reload, HTTP/3. Config Docker API orqali yuboriladi; admin API konteyner ichidagi `localhost`'da turadi va ilovalarga ko'rinmaydi. |
| Realtime | **SSE** | Loglar, metrikalar va holat o'zgarishlari bir tomonlama oqim. WebSocket'dan sodda, proxy orqali yaxshi o'tadi va o'zi qayta ulanadi. |
| Navbat | **SQLite `jobs` jadvali** + in-process worker'lar | Redis kerak emas. Jarayon qayta ishga tushsa, navbat saqlanib qoladi; retry va backoff bor. |
| Frontend | **React 19 + Vite + TanStack Query + React Router** | Route darajasidagi code splitting, SSE → cache invalidation, optimistik yangilanishlar. |
| i18n | **O'z tipli lug'atlarimiz** (uz asosiy, ru/en lazy) | `uz` lug'ati — tip manbai, shuning uchun ru/en'da kalit yetishmasa **compile xatosi** chiqadi. Plural `Intl.PluralRules`, sana va sonlar `Intl.*` orqali formatlanadi. |
| Stil | **Qo'lda yozilgan CSS design system** (token'lar) | Runtime yo'q, to'liq nazorat, `data-theme` + `prefers-color-scheme`. Shriftlar lokal (offline / air-gapped muhitda ham ishlaydi). |

**Tamoyil:** mock, fake yoki placeholder yo'q. Platforma ishlashi uchun Docker shart. Docker topilmasa, UI aniq
diagnostika ko'rsatadi; "soxta" fallback rejimi yo'q.

## 2. Topologiya

```
                         Internet (80/443)
                                │
          ┌─────────────────────▼─────────────────────┐   har bir serverda
          │ ploy-proxy  (Caddy, ACME, HTTP/3)         │◄── bittadan
          │ tarmoqlar: ploy + har bir loyiha tarmog'i │
          └───┬───────────────┬──────────────┬────────┘
              │ ploy          │ ploy-p-<A>   │ ploy-p-<B>
  ┌───────────▼────────┐  ┌───▼─────────┐ ┌──▼──────────┐
  │ ploy-control       │  │ A ilovalari │ │ B ilovalari │   loyihalar bir-biridan
  │ API · UI · worker  │  │ A DB'lari   │ │ B DB'lari   │   tarmoq darajasida ajratilgan
  │ SQLite · scheduler │  └─────────────┘ └─────────────┘
  └──┬───────────┬─────┘
     │ docker.sock (local)
     │ SSH dial-stdio tunnel (remote) ──► remote server: Docker + ploy-proxy + ilovalar
```

- **Ilovalar faqat o'z loyihasining tarmog'iga** ulanadi. A loyiha B loyihaning bazasini ko'ra olmaydi.
- **Host'ga port ochilmaydi.** Ilovaga faqat proxy orqali kiriladi. DB uchun public port ixtiyoriy va aniq yoqiladi.
- **Health-check** proxy konteyneri ichidan bajariladi (`docker exec ploy-proxy wget …`), shuning uchun local va remote
  serverlarda bir xil ishlaydi va control-plane'ga ilova tarmoqlariga kirish kerak bo'lmaydi.

## 3. Kod tuzilmasi

```
packages/
  shared/   API kontrakti: zod schema'lar, DTO tiplar, enum'lar, xato kodlari. Node'ga ham, DOM'ga ham bog'liq emas.
  server/   control plane
    src/lib/        config, logger, crypto, xatolar, id'lar, process runner, cron parser, tar
    src/db/         SQLite wrapper, migratsiyalar
    src/docker/     Engine API client (socket), stream demux, build CLI
    src/servers/    server ulanishlari (local socket | SSH tunnel), bootstrap, host metrikalari
    src/proxy/      Caddy config generatori + sync (desired state → atomik yuklash)
    src/build/      git fetch, stack aniqlash, Dockerfile generatsiya
    src/deploy/     pipeline, rollback, reconcile (self-heal), cleanup
    src/services/   DB katalogi (postgres, mysql, mariadb, mongo, redis, rabbitmq, minio, clickhouse), backup
    src/github/     GitHub App (manifest flow), JWT RS256, installation token, webhook, commit status, PR izohi
    src/previews/   PR preview'lar: `pull_request` webhook, ota ilovadan nusxa, limit, o'chirish
    src/domains/    avtomatik manzil (apps domeni yoki sslip.io), DNS/TLS tekshiruvi, Cloudflare yozuvlari
    src/templates/  bir bosishda o'rnatiladigan ilovalar katalogi va o'rnatuvchi
    src/compose/    Docker Compose: faylni xavfsiz qayta yozish (tarmoq, alias, label) va `docker compose` dvigateli
    src/terminal/   konteynerga veb-terminal (WebSocket ↔ Docker exec TTY)
    src/kube/       Kubernetes klasteri: API mijozi (kubeconfig, apply, log, exec), k3s oʻrnatish, ilova obyektlari, klaster ichidagi proksi, podlar
    src/notifications/ Telegram, Discord, Slack, imzolangan webhook
    src/jobs/       navbat, worker pool, scheduler, cron
    src/realtime/   event bus, SSE
    src/metrics/    host va konteyner sampler, retention
    src/updates/    oʻz-oʻzini yangilash: GitHub tekshiruvi, oʻz konteynerini topish, updater'ni ishga tushirish, konteynerni almashtirish
    src/updater.ts  yangilovchi konteynerning kirish nuqtasi (DB va sirlarsiz)
    src/http/       Hono app, auth middleware, route'lar
  web/      dashboard (React)
deploy/     Dockerfile, install.sh
```

## 4. Ma'lumot modeli

```
users ─ sessions · api_tokens · user_identities(github)
teams ─ team_members(owner|admin|developer|viewer) · invitations
      ├ servers(local|ssh) ─ ssh kalit (shifrlangan), host key fingerprint
      ├ notification_channels(telegram|discord|slack|webhook) ─ manzil va tokenlar shifrlangan
      ├ git_sources(github_app) ─ github_installations · github_pending_installations (hali jamoaga biriktirilmagan)
      ├ s3_destinations ─ zaxira nusxalar uchun S3 (secret shifrlangan; service_id — jamoaning oʻz fayl ombori ichida)
      ├ registries ─ xususiy registr loginlari (parol shifrlangan; jamoada bitta host — bitta login)
      └ projects ─┬ applications(web|worker|compose; source github|git|image|raw|upload) ─┬ deployments (per-deploy log fayl)
                  │               ├ applications (PR preview: parent_application_id, preview_pr_*)
                  │               ├ env_vars (AES-256-GCM) · env_texts (shu oʻzgaruvchilarning .env matni: izohlar va # bilan oʻchirilgan qatorlar) · domains · volumes
                  │               ├ service_links (DB → env inject)
                  │               └ cron_jobs ─ cron_runs
                  ├ services(DB yoki fayl ombori; backup_destination_id) ─┬ backups(remote_key)
                  │                                                          ├ domains (fayl ombori: S3 endpoint; application_id XOR service_id)
                  │                                                          └ storage_keys (secret shifrlangan) · storage_buckets (public bayrogʻi)
                  └ env_vars (loyiha darajasidagi umumiy o'zgaruvchilar)
jobs · metrics_host · metrics_app · audit_log · settings
```

## 5. Deploy pipeline

```
QUEUED → (per-app serial; build semaphore = PLOY_MAX_CONCURRENT_BUILDS)
FETCH     git: shallow clone, aniq commit SHA, GitHub App installation token (process ro'yxatida ko'rinmaydi)
          upload: `uploads/<app>/<id>.zip` arxivi build katalogiga ochiladi (5.10-boʻlim)
BUILD     torex (TorexBuilder: Node/Bun/Python/Go/Rust/PHP/static aniqlanadi → optimallashtirilgan Dockerfile)
          | dockerfile | nixpacks | railpack | heroku | paketo | static  (5.7-boʻlim)
          BuildKit layer cache + `RUN --mount=type=cache` (npm/pip/go kesh), `--progress=plain` log oqimi
START     yangi konteynerlar: ploy-<app>-<deploy>-<n>, loyiha tarmog'ida, resource limitlar, log rotation
HEALTH    web: port + ixtiyoriy HTTP yo'l (2xx/3xx); worker: barqarorlik oynasi (qayta ishga tushmasligi kerak)
SWITCH    active_deployment almashadi → Caddy config atomik yuklanadi (in-flight so'rovlar uzilmaydi)
DRAIN     eski konteynerlar grace period'dan keyin SIGTERM → o'chiriladi
DONE      eski image'lar retention (oxirgi N ta) bo'yicha GC'ga
```

- **Switch'dan oldingi xato:** eski versiya trafikni xizmat qilishda davom etadi, yangi konteynerlar tozalanadi.
- **Rollback:** avvalgi image bilan yangi deploy (build yo'q, bir necha soniyada).
- **Strategiya:** `rolling` (default, zero-downtime) yoki `recreate` (volume'ni bir o'zi ishlatadigan ilovalar uchun).
- **Ulangan bazalar:** START’dan oldin ilovaga ulangan servislar `provisioning` yoki `restarting` holatidan chiqishi
  kutiladi (5 daqiqagacha): yangi baza bilan birga yaratilgan ilova tayyor boʻlmagan bazaga urilib yiqilmaydi.
- **Init:** konteynerlar Docker’ning `init`i ostida ishlaydi, faqat image oʻz init’ini olib kelsa emas: entrypoint’i
  yoki buyrugʻi `/init` boʻlgan image (s6-overlay: linuxserver.io, serversideup) 1-jarayon boʻlishi shart. Start
  buyrugʻi berilgan boʻlsa, image’ning init’i ishlamaydi va Docker’niki qaytadi, faqat buyruqning oʻzi `exec /init`
  bilan tugasa emas: shunda avval biror fayl tayyorlab, soʻng image’ning init’iga oʻtish mumkin (`bringsOwnInit`).
- **Yangi disk egasi:** image root boʻlmagan foydalanuvchi bilan ishlasa, yangi boʻsh disk root’niki boʻlib qoladi
  (Docker egani faqat image’da shu yoʻl boʻlsa koʻchiradi). Shuning uchun birinchi startdan oldin bir martalik
  konteyner boʻsh va root’ga tegishli diskni oʻsha foydalanuvchiga beradi: raqamli foydalanuvchi uchun proksi image’i
  (ilova image’ida shell boʻlmasligi mumkin), nomli foydalanuvchi uchun ilovaning oʻz image’i. Maʼlumoti bor yoki
  egasi boshqa diskka tegilmaydi (`adoptVolumes`).
- **Recovery:** control-plane restart bo'lganda yarim qolgan deploy'lar `failed` deb belgilanadi va konteynerlari
  tozalanadi. Aktiv deploy konteynerlari yo'qolgan bo'lsa, qayta yaratiladi. Proxy config DB'dan qayta quriladi.
- **Auto-restart:** Docker `unless-stopped` policy ishlatiladi. Docker events kuzatilib, crash-loop aniqlanadi va
  UI'da ko'rsatiladi.

### 5.1 Veb-terminal

Brauzer `/api/applications/:id/terminal` (yoki `/api/services/:id/terminal`) manziliga WebSocket ochadi.
Protokol almashinishidan **oldin** tekshiriladi: sessiya cookie'si, `Origin` panelning o'z manzili bilan bir xil,
jamoada kamida `developer` roli. Konteyner nomi mijozdan olinmaydi: server uni faol deploy'ning replikalari
ro'yxatidan o'zi tanlaydi. So'ng ulanish Docker exec (TTY) bilan Engine API'ning hijack qilingan ulanishi
orqali bog'lanadi, shuning uchun lokal server va SSH serverlar bir xil ishlaydi.

- Binary frame'lar — klaviatura va terminal chiqishi; text frame'lar — JSON boshqaruv (`resize`, `ready`, `exit`, `error`).
- Brauzer orqada qolsa, konteyner chiqishi to'xtatib turiladi (backpressure); 30 daqiqa harakatsizlikdan keyin yopiladi.
- Har bir sessiya audit jurnaliga yoziladi (`terminal.opened`), bir foydalanuvchiga ko'pi bilan 8 ta sessiya.

### 5.2 Docker Compose

Compose ilovasi oddiy ilova bilan bir xil yozuv (`kind = 'compose'`): deploy tarixi, GitHub push, deploy hook,
o'zgaruvchilar, domenlar, loglar va terminal umumiy. Fayl panelda saqlanadi (`raw`) yoki repozitoriyadan olinadi.

- Fayl satr sifatida emas, YAML sifatida qayta yoziladi: har bir servis loyiha tarmog'iga `<stek>-<servis>` alias
  bilan qo'shiladi (compose'ning o'z `default` tarmog'i saqlanadi), platforma label'lari qo'yiladi, `restart` va log
  aylanishi berilmagan bo'lsa qo'shiladi. Anchor/merge (`<<: *x`) va `${VAR}` saqlanadi.
- O'zgaruvchilar `docker compose` CLI'ga muhit sifatida beriladi: fayldagi `${NOM}` shu orqali to'ladi, `.env` yozilmaydi.
- `up --detach --build --remove-orphans`; keyin barcha servislar ishlab turishi (health-check bo'lsa, healthy) yoki
  bir martalik vazifa 0 kod bilan tugashi kutiladi. Xato bergan servis logining oxiri xatoga qo'shiladi.
  Yoʻlda bir marta qayta ishga tushgan servis (bazasi hali tayyor boʻlmagan) xato emas: oxirgi qayta ishga
  tushishidan keyin 20 soniya tinch tursa, joyiga tushgan hisoblanadi (`unsettled`).
- Host darajasidagi imkoniyatlar (`privileged`, `network_mode: host`, host namespace'lar, xavfli `cap_add`,
  `devices`, mutlaq bind-mount, masalan `/var/run/docker.sock`) faqat admin ilovaga ruxsat bergandan keyin ishlaydi.
- 80/443 portlarni hostga ochish taqiqlangan (proxy'niki); domen servis va portga biriktiriladi.
- `compose/<app>/code` har deploy'da yangilanadi, `compose/<app>/files` saqlanadi (`../files/...`). SSH serverlarda
  nisbiy bind-mount bo'lsa, katalog serverga xuddi shu yo'lga ko'chiriladi.

### 5.3 Domenlar

Domen = host + yo'l prefiksi (`/`, `/api`), ixtiyoriy prefiksni olib tashlash, compose uchun servis va port, yoki
faqat yo'naltirish (308, yo'l va so'rov saqlanadi). Bitta host bir nechta yo'lga bo'linishi mumkin, lekin faqat bitta
jamoaga tegishli bo'ladi. Caddy'da aniqroq prefiks oldin turadi; sertifikat host uchun bitta. Domen ilovaga yoki
servisga (fayl omborining S3 endpoint'i, 5.9) tegishli — `application_id` yoki `service_id`, ikkalasidan bittasi.

**Sertifikatlar va domeni yoʻq panel.** Proksi ikki sertifikat markazi bilan sozlanadi (Caddy'ning standart juftligi):
Let's Encrypt, u bera olmasa ZeroSSL. ZeroSSL faqat emaili bor hisobga beradi, shuning uchun bu juftlik "SSL
sertifikatlari uchun email" kiritilganda yoziladi; email boʻlmasa, avvalgidek Caddy'ning oʻz standarti qoladi.

`sslip.io` va `nip.io` ostidagi nomlar (`<IP>.sslip.io` shu IP'ga yoʻnaladi) uchun tartib teskari: bu xizmatlar Public
Suffix List'da yoʻq, yaʼni barcha foydalanuvchilari Let's Encrypt'ning haftalik 50 ta sertifikat chegarasini
boʻlishadi va u odatda tugagan boʻladi. Shu sababli bunday nom panel yoki ilovalar domeni qilib qoʻyilganda sertifikat
emaili majburiy (`acme_email_required`).

Panel domeni yoʻq boʻlsa, Sozlamalar → Veb-server serverning tashqi IPv4 manzilidan `<IP>.sslip.io` nomini taklif qiladi
(`suggestedDomain`; xususiy manzil yoki ish stansiyasidagi Docker uchun taklif yoʻq). `GET /api/settings/domain` panel
domenini jonli tekshiradi: nom qayerga yoʻnalgani va tashrif buyuruvchi koʻradigan sertifikat. Server oʻzining tashqi
manziliga ulana olmasa (hairpin NAT yoʻq), xuddi shu sertifikat platforma tarmogʻidagi proksi konteyneridan soʻraladi.
Sahifa sertifikat kelguncha har 10 soniyada qayta soʻraydi. Panelga IP va port orqali kirish har doim ishlaydi, shuning
uchun sertifikat olinmasa ham hech narsa yopilib qolmaydi. Avtomatik yaratiladigan ilova manzillari (`<ilova>.<IP>.sslip.io`)
avvalgidek HTTP'da beriladi; HTTPS har bir domenda alohida yoqiladi.

### 5.4 Shablonlar

Shablon — image manbali oddiy ilova va unga kerakli bazalar. O'rnatishda servislar yaratiladi, ilovaga prefiks
bilan ulanadi (`DB_`, `CACHE_`), ilova o'zgaruvchilari esa `${DB_PGPASSWORD}` kabi havolalar sifatida yoziladi:
parollar nusxalanmaydi va servis bilan birga yangilanadi. Tasodifiy kalitlar o'rnatish paytida yaratiladi.
Hammasi bitta tranzaksiyada; tekshiruv o'tmasa, hech narsa yaratilmaydi. O'rnatilgandan keyin ilova
oddiy ilova kabi tahrirlanadi. Har bir image va teg registrda tekshirilgan; test har bir `${...}` havolasi
ulangan servisdan kelishini statik tekshiradi.

**Stack** — bir necha konteynerli shablon (Immich, Authentik, Plane kabi). U oʻsha roʻyxatdagi yozuv, faqat
`compose: { file, service }` bilan: fayl `templates/stacks/<id>.yml`da turadi va oʻrnatishda Compose ilovasi
(5.2) yaratiladi, manzil esa `service`ning portiga boradi. Oddiy PostgreSQL, Redis kabi bazalar stack ichiga
solinmaydi: ular platforma servisi sifatida yaratilib ulanadi (zaxira nusxa shu yerdan keladi), fayl ularni
`${DB_PGHOST}` kabi oʻzgaruvchilar orqali oʻqiydi. Maxsus image kerak boʻlgandagina (pgvector, Immich’ning
PostgreSQL’i) baza stack ichida, nomlangan volume bilan qoladi. Stack fayllarida host papkasi ham, ochiq port
ham yoʻq, har bir image tegi koʻrsatilgan; buni test tekshiradi.

**VPN shablonlari** (wg-easy, WireGuard) yagona istisno: VPN faqat HTTP tashiydigan proksi orqali oʻta olmaydi.
Bunday shablon `hostPorts` (`51820/udp`) bilan belgilanadi; uning fayli shu portni serverning oʻzida ochadi va
`NET_ADMIN` huquqini soʻraydi (konteynerning oʻz tarmogʻi ichida tunnel va firewall qoidalarini yaratish uchun).
Bu Compose’dagi “host’ga kirish” (5.2) bilan bir xil qoida: `installTemplate` uni faqat jamoa administratori
oʻrnatganda qabul qiladi, ruxsatni oʻzi yoqadi va auditga yozadi; boshqalarga `forbidden` qaytadi. Test VPN
shabloni aynan `NET_ADMIN` va oʻzi aytgan portlardan boshqa hech narsa soʻramasligini tekshiradi. Veb-sahifasi
yoʻq stack (`port: 0`) manzil olmaydi; uning birinchi qadamlari `access: { kind: 'terminal' }` orqali
`m.templates.access.guides[id]` matnidan koʻrsatiladi.

**Logolar** `packages/web/public/template-logos/<id>.webp` da turadi (128 px, har biri 12 KB dan kichik) va panel
bilan birga beriladi: tashqi CDN’ga soʻrov yoʻq. `templateLogos.ts` logosi yoʻq shablonlarni sanaydi (ularda
bosh harf koʻrsatiladi), test esa har bir shablonda fayl borligini va ortiqcha fayl yoʻqligini tekshiradi.
Manbalar va litsenziyalar `THIRD_PARTY_NOTICES.md`da.

> MinIO Inc. hamjamiyat image'larini (Docker Hub, Quay) chiqarishni to'xtatdi, shuning uchun S3 servisi
> `pgsty/minio` (qo'llab-quvvatlanadigan drop-in fork) bilan ishlaydi; health-check `curl` orqali.

### 5.5 Xususiy registrlar

Jamoa registr loginini saqlaydi (`ghcr.io`, `registry.gitlab.com`, `docker.io`, `registry.example.uz:5000`).
Manzil Docker nomlaganidek saqlanadi: `https://` va oxirgi `/` olib tashlanadi, `index.docker.io` kabi
taxalluslar `docker.io` bo'ladi. Saqlash va login/parol o'zgarishidan oldin control-plane'ning lokal Docker'i
`POST /auth` (`docker login`, hech narsa yozmaydi) bilan tekshiradi; rad etilsa `registry_auth_failed`.

- **Image ilova:** image qaysi registrda ekanini Docker qoidasi aniqlaydi (`imageRegistryHost`: birinchi qism
  faqat `.`/`:` bo'lsa yoki `localhost` bo'lsa host, aks holda Docker Hub). Jamoada shu host uchun login bo'lsa,
  pull `X-Registry-Auth` bilan ketadi.
- **Build va compose:** jamoaning barcha loginlari deploy'ning o'z scratch katalogidagi `DOCKER_CONFIG`
  (`config.json`, `auths`, 0600) ga yoziladi, shuning uchun Dockerfile `FROM` va compose'dagi xususiy image'lar
  tortiladi. Katalog ish tugashi bilan o'chiriladi; bir jamoa logini boshqa jamoa build'iga hech qachon tushmaydi.
- Parol API'da qaytarilmaydi va deploy logida yashiriladi. Registr o'chirilsa, ilovalar image havolasini saqlaydi.

### 5.6 PR preview'lar

Preview — ota ilovaning yashirin bola ilovasi (`parent_application_id`, migratsiya v7): bitta pull request'ning
head branch'ini joylashtiradi. U oddiy ilova bo'lgani uchun build, deploy tarixi, loglar, domen, proxy, metrikalar
va terminal o'zgarishsiz ishlaydi. Loyiha va jamoa ro'yxatlarida, overview va server hisoblagichlarida ko'rinmaydi;
ota ilovaning "PR preview" tabida turadi (`GET /api/applications/:id/previews`), o'z sahifasi esa id bo'yicha ochiladi
(`parentApplicationId`, `pullRequest` bilan).

- **Yoqish:** faqat GitHub manbali web ilovada: `PATCH /api/applications/:id` → `previewsEnabled`, `previewLimit`
  (1–20), `previewEnv` (`.env` matni, `env` maqsadida shifrlanadi). Preview'ning o'zida yoqib bo'lmaydi. Manba yoki
  tur o'zgarsa, preview o'chadi. `GET …/preview-settings` matnni ochib beradi va webhook tayyorligini aytadi.
- **Webhook (`pull_request`, imzo push'dagidek tekshiriladi):** `opened`, `reopened`, `synchronize` — shu repo va base
  branch'dagi, preview yoqilgan har bir ilova uchun preview yaratiladi (limitdan oshsa o'tkazib yuboriladi va logga
  yoziladi) yoki yangilanadi, so'ng PR head commit'i navbatga qo'yiladi (`trigger: push`). `closed` — preview
  konteynerlari, image'lari va ma'lumotlari bilan o'chiriladi.
- **Fork'dan kelgan PR'lar e'tiborsiz qoldiriladi:** begona kod ota ilovaning sirlari va bazalari bilan ishga tushmasligi kerak.
- **Nusxa:** nom `<ota>-pr-<n>`, build va runtime sozlamalari, o'zgaruvchilar (ustidan `previewEnv`), ulangan bazalar;
  bitta replika, `rolling`, avtomatik deploy o'chiq; disk va cron yo'q. Har bir deploy oldidan (webhook yoki
  "qayta joylashtirish") ota ilovadan qayta olinadi, shuning uchun ota sozlamalari keyingi push'da qo'llanadi.
- **Manzil:** mavjud generator `pr-<n>-<ota>` yorlig'i bilan (`pr-7-web-shop.apps.example.uz`, sslip.io yoki
  `.localhost`). Manzil yaratib bo'lmasa ham preview joylashtiriladi.
- **PR izohi:** muvaffaqiyatli deploy'dan keyin PR'ga manzil bilan bitta izoh yoziladi, keyingi deploy'larda shu izoh
  yangilanadi. Xato bo'lsa faqat logga yoziladi, deploy'ga ta'sir qilmaydi. Commit status ham PR'da ko'rinadi.
- **O'chirish:** ota ilova yoki loyiha o'chirilganda avval preview'lar konteynerlari bilan o'chiriladi
  (`Deployer.remove`): `ON DELETE CASCADE` faqat yozuvlarni o'chiradi, konteynerlarni to'xtatmaydi.
- Audit: `preview.created`, `preview.deleted`. Realtime: preview va ota ilova uchun `application.updated` /
  `application.deleted`.
- Yangi GitHub App manifestida `pull_requests: write` ruxsati va `pull_request` hodisasi bor. Avval yaratilgan App'da
  ularni GitHub sozlamalarida qo'shib, o'rnatishda yangi ruxsatni tasdiqlash kerak.
- App `public: true` bilan yaratiladi: yopiq App faqat uni yaratgan hisobga o'rnatiladi, ochiq App esa foydalanuvchi
  boshqaradigan istalgan hisob yoki tashkilotga (`installations/new` sahifasida GitHub hisob tanlatadi). O'rnatish
  jamoaga faqat panelning bir martalik state'i orqali bog'lanadi. State'siz kelgan `setup` (tashkilot egasi so'rovni
  15 daqiqadan keyin tasdiqlagan) yoki notanish `installation` webhook'i `github_pending_installations`ga yoziladi;
  jamoa admini uni Sozlamalar → Git'dan biriktiradi (`POST /api/github/pending/:id/claim`) yoki olib tashlaydi.
  Manifest flow'dan oldin yaratilgan (yopiq) App uchun panel egasi va GitHub'dagi sozlamalar havolasini ko'rsatadi.

### 5.7 Yigʻish usullari

Ilova `buildType` bilan image'ni kim yasashini tanlaydi (`BUILD_TYPES`; migratsiya v8 `applications` jadvalini qayta
quradi, eski `auto` → `torex`). `build/index.ts` (`runBuild`) bitta kirish nuqtasi: TorexBuilder, Dockerfile va statik
sayt uchun `planBuild` + `docker buildx build` (`build/builder.ts`), tashqi yigʻuvchilar uchun ularning oʻz CLI'si.
Deployer faqat `DeployPlan` koʻradi (`mode: dockerfile | generated | external`); `external` rejada Dockerfile yoʻq,
start buyrugʻi image'ning oʻzida.

| Tur | Nima qiladi | Buyruq |
|---|---|---|
| `torex` | TorexBuilder: stack aniqlanadi, optimallashtirilgan Dockerfile yoziladi; `systemPackages` (apt) image'ga qoʻshiladi | `docker buildx build --secret id=ploy_env,src=…` |
| `dockerfile` | Repodagi Dockerfile; `buildStage` → `--target` | `docker buildx build --build-arg NOM` (qiymat muhitdan) |
| `nixpacks` | Railway'ning birinchi yigʻuvchisi: `nixpacks.toml`ni oʻzi oʻqiydi, Dockerfile yozib `docker build` qiladi; panel buyruqlari `--install-cmd/--build-cmd/--start-cmd`; repo Node versiyasini aytmasa, nusxasiga `.node-version` (24) yoziladi: Nixpacks’ning oʻz standarti 18, `NIXPACKS_NODE_VERSION=24` esa uni Node 18 arxividan qidirib topolmaydi; PHP loyihalariga tegilmaydi | `nixpacks build <ctx> --name <tag> --label … --env NOM [--no-cache]` |
| `railpack` | `railpack prepare` reja va info faylini yozadi, soʻng BuildKit Railpack frontend'i bilan quradi; frontend tegi CLI versiyasiga mos (`ghcr.io/railwayapp/railpack-frontend:v<versiya>`) | `railpack prepare <ctx> --plan-out … --info-out … --env NOM` → `docker buildx build --build-arg BUILDKIT_SYNTAX=<frontend> -f railpack-plan.json --secret id=NOM,env=NOM --build-arg secrets-hash=… --build-arg cache-key=<app>` |
| `heroku` / `paketo` | Cloud Native Buildpacks (`pack`): builder `heroku/builder:24` yoki `paketobuildpacks/builder-jammy-base`, `buildpackBuilder` almashtiradi; `startCommand` Procfile'ga yoziladi; `pack`da `--label` yoʻq, shuning uchun image `FROM <tag>-cnb` Dockerfile bilan qayta label'lanadi va vaqtinchalik teg olib tashlanadi | `pack build <tag>-cnb --path <ctx> --builder <image> --pull-policy if-not-present --trust-builder --env NOM [--clear-cache]` |
| `static` | Fayllar Caddy bilan beriladi (TorexBuilder orqali). Kesh Netlify uslubida: har bir fayl har tashrifda qayta tekshiriladi (`Cache-Control: public, max-age=0, must-revalidate`, ETag → 304), shuning uchun yangi deploy darhol koʻrinadi; faqat nomida kontent hashi boʻlgan fayllar (`assets/index-BxzU3Ks9.js`, `static/js/main.3f2a91c0.js`) va freymvork kafolatlagan kataloglar (`/_next/static`, `/_app/immutable`, `/_astro`) bir yilga `immutable` saqlanadi | `docker buildx build` |

- **Muhit.** Har bir CLI `DOCKER_HOST` (lokal soket yoki SSH tunnel) va deploy'ning oʻz `DOCKER_CONFIG`'i (jamoa
  registr loginlari, ish tugagach oʻchiriladi) bilan ishlaydi: build maqsad serverning BuildKit'ida boʻladi.
  Oʻzgaruvchilar faqat nomi bilan beriladi (`--env NOM`, `--secret id=NOM,env=NOM`), qiymatni CLI oʻz muhitidan
  oʻqiydi — buyruq qatorida sir yoʻq. `PATH`, `DOCKER_*` kabi nomlar oʻtkazilmaydi. Farq: Railpack sirlarni BuildKit
  secret sifatida oladi (qatlamga tushmaydi), Nixpacks esa ularni image'ga `ENV` qilib yozadi (uning dizayni, logda
  aytiladi), `pack` faqat build vaqtida beradi.
- **CLI mavjudligi.** `build/tools.ts` ishga tushganda PATH'da `nixpacks`, `railpack`, `pack` borligini tekshiradi;
  `BootstrapDto.features.builders` shu roʻyxatni beradi, panel faqat shularni taklif qiladi. Yoʻq yigʻuvchi tanlansa
  `422 validation_failed` (`buildType`, `reason: builder_unavailable`); deploy vaqtida CLI topilmasa
  `docker_unavailable` (`reason: builder_missing`). Control-plane image'i uchala binarni pinned versiya va sha256 bilan
  oʻrnatadi (`Dockerfile` boshidagi `ARG`lar; Railpack va pack checksum chiqaradi, Nixpacks'niki pin qilinganda hisoblangan).
- **Reja koʻrish.** `POST /api/applications/:id/build-plan` (developer) manbani deploy'dagidek shallow clone qiladi
  (GitHub token, deploy kaliti), build qilmasdan `BuildPlanDto` qaytaradi: `mode`, `stack`, `label`, Dockerfile matni
  (repodagi yoki TorexBuilder yozadigani), commit va ogohlantirishlar (yigʻuvchi e'tiborsiz qoldiradigan sozlamalar,
  topilmagan `buildStage`). Nixpacks uchun `nixpacks plan`, Railpack uchun `railpack prepare --info-out`, buildpack'lar
  uchun faqat builder nomi. Bir ilova uchun bir vaqtda bitta (ikkinchisi `409 conflict`, `plan_in_progress`); image va
  compose ilovalari `422`. Vaqtinchalik katalog har doim oʻchiriladi.
- **Xatolar.** Build xatosi `bad_request` + `reason: build_failed` (stderr'ning oxirgi mazmunli satrlari bilan), vaqt
  chegarasi `build_timeout`. Railpack rejalashtira olmasa chiqish kodi 0 boʻladi, shuning uchun info faylidagi
  `success` tekshiriladi.

**TorexBuilder** (`build/detect.ts` + `build/torex/*`, har bir stack oʻz faylida):

- Stack'lar: Node/Bun (Next.js standalone va export, Nuxt, SvelteKit, Remix/React Router, Astro, Angular SSR, NestJS,
  Vite/CRA/Gatsby/Docusaurus kabi statik freymvorklar, pnpm/yarn/npm/bun workspace'lar), Python (Django, FastAPI,
  Flask, Litestar, Sanic, Celery worker; uv/Poetry/PDM/Pipenv/pip), Go, Rust (workspace'lar bilan), PHP/Laravel,
  Ruby/Rails, Java (Maven/Gradle; Spring Boot, Quarkus, Micronaut), Clojure, .NET, Elixir/Phoenix, Gleam, Dart/Flutter,
  Swift/Vapor, Crystal, Nim, Haskell, Deno, statik sayt.
- Versiya manbalari: `.tool-versions`, `mise.toml`, `.nvmrc`/`.node-version`/`engines`/`packageManager`,
  `.python-version`/`requires-python`, `go.mod` (`toolchain` bilan), `rust-toolchain.toml`, `.ruby-version`,
  `.php-version`/`composer.json`, `pom.xml`/`build.gradle`/`.sdkmanrc`, `global.json` va boshqalar.
- Har bir Dockerfile: avval manifest va lockfile'lar `COPY` qilinadi (install qatlami keshlanadi), dev
  bogʻliqliklar runtime bosqichiga oʻtmaydi (prune), runtime foydalanuvchi root emas (PHP-apache'dan tashqari),
  `ENV PORT` + `EXPOSE`, `LABEL torexploy.builder=torex torexploy.stack=<stack>`. Sirlar faqat
  `--mount=type=secret,id=ploy_env` orqali, qatlamga tushmaydi.
- `torexploy.json` (kontekst katalogida, ixtiyoriy): `installCommand`, `buildCommand`, `startCommand`,
  `outputDirectory`, `systemPackages: []`, `runtime: { node, python, go, … }`. Ustunlik: panel sozlamalari > fayl >
  aniqlash. Notoʻgʻri fayl → `bad_request` (`reason: config_invalid`).
- `warnings[]`: lockfile yoʻq, start buyrugʻi taxmin qilingan, dev-server `start` skripti, EOL Node, monorepo
  (`--filter` buyruqlari bilan), Django'da `STATIC_ROOT` yoʻq va hokazo. Ular deploy logida va reja oynasida
  koʻrsatiladi.

Yigʻish serveri: server sahifasidagi “Ilovalar qayerda yigʻiladi” (`servers.build_server_id`). Build oʻsha serverning
Docker’ida bajariladi, tayyor image `docker save` → `docker load` oqimi bilan panel orqali ishlaydigan serverga oʻtadi
(`deploy/build-server.ts`): registr kerak emas, diskka yozilmaydi, yigʻish serverida faqat kesh qoladi. Protsessor turi
bir xil boʻlishi shart. Yigʻish serveri ishlamayotgan boʻlsa, deploy aniq xato bilan toʻxtaydi va eski versiya ishlayveradi:
zaif serverda jimgina yigʻib yuborilmaydi. Umumiy (lokal) server uchun tanlangan jamoa serveriga boshqa jamoaning kodi
yuborilmaydi. Server ilgari olgan image’lar qatlamlari bilan `moved_images` jadvalida turadi: ulardan qaysilari hali
serverda ekani tekshiriladi va umumiy qatlamlar oqimdan tushirib qoldiriladi (`lib/tar.ts` `dropFromTar`). Docker biror
qism yetishmasligini aytsa, image toʻliq yuboriladi. Compose loyihalarida `docker compose build` yigʻish serverida
ishlaydi, image’lar oʻtkaziladi va `up --no-build` bilan ishga tushiriladi.

### 5.8 Oʻz-oʻzini yangilash

Dokploy uslubida: panel yangi versiya borligini oʻzi aytadi va bir bosishda almashadi. Kod `updates/` katalogida,
yangilovchining oʻzi `updater.ts` (alohida kirish nuqtasi, `cli.ts` kabi).

- **Kim ekanini bilish.** Image `PLOY_COMMIT` va `PLOY_BUILT_AT` bilan quriladi (`Dockerfile` `ARG` → `ENV` va OCI
  label'lar; `install.sh` ularni `git rev-parse HEAD` dan, GitHub Actions `github.sha` dan beradi). `PLOY_COMMIT`
  boʻlmasa (ishlab chiqish) commit checkout'ning `.git/HEAD`idan oʻqiladi, shunda dev server har doim "yangilanish
  bor" demaydi. `config.commit` `/api/health` da va `GET /api/updates` (`current`) da koʻrinadi.
- **Tekshirish (`updates/checker.ts`).** Ishga tushgach va har `PLOY_UPDATE_INTERVAL_SEC` (default 6 soat) da
  `GET api.github.com/repos/<repo>/commits/<branch>` (ETag → 304, 10 s taymaut, `fetch` testda almashtiriladi).
  Commit farq qilsa `compare/<joriy>...<yangi>` orqali oradagi commit'lar olinadi (yangisi birinchi, 30 tagacha).
  Joriy commit noma'lum boʻlsa (`PLOY_COMMIT`siz qurilgan) har qanday head yangilanish hisoblanadi. Xato natijani
  buzmaydi: `checkError` saqlanadi, oldingi javob qoladi; rate limit uchun tushunarli xabar. `PLOY_UPDATE_CHECK=false`
  → tarmoqqa chiqmaydi.
- **Rejim (`updates/self.ts`).** `/.dockerenv` yoki konteyner-id koʻrinishidagi hostname → Docker'da. Oʻz konteyneri
  lokal soket orqali `PLOY_CONTAINER` nomi (boʻlmasa hostname id'si) bilan topiladi. Topilsa `source`
  (`PLOY_UPDATE_IMAGE` berilgan boʻlsa `image`), topilmasa `manual` — panel faqat xabar beradi.
- **Qoʻllash (`POST /api/updates/apply` → 202).** Panel oʻz jarayonini oʻzi almashtira olmaydi, shuning uchun oʻz
  image'idan `ploy-updater` konteynerini ishga tushiradi (`updates/launcher.ts`): docker soketi, panel bilan bir
  tarmoq, `ploy.role=updater`, muhitda faqat maqsad (`PLOY_UPDATER_TARGET`), rejim, repo, branch, tasdiqlangan
  commit, image va teg. Ishlayotgan updater bor boʻlsa `409 update_in_progress`; Docker'da emas yoki konteyner
  topilmasa `422 update_unsupported`; yangilik yoʻq boʻlsa `400 bad_request` (`up_to_date`).
- **Yangilovchi (`updater.ts`, DB va sirlarsiz).** `source`: `git clone --depth 1 --branch <branch>`; HEAD
  tasdiqlangan commit boʻlmasa aynan oʻsha commit `fetch` qilinadi (branch oldinga ketgan boʻlsa ham admin koʻrgan
  narsa quriladi); `docker buildx build --load --tag torexploy:latest --tag torexploy:<sha7> --build-arg
  PLOY_COMMIT=… --build-arg PLOY_BUILT_AT=…`. `image`: pull + tag. Soʻng `updates/replace.ts`: eski konteyner
  `inspect` qilinadi va `<nom>-old` ga qayta nomlanadi, yangisi aynan shu `HostConfig` (portlar, bind va anonim
  volume'lar, restart policy, log driver, security opt), tarmoqlar va alias'lar bilan yaratiladi; eski image'dan
  meros boʻlgan CMD/ENTRYPOINT/ENV/label/HEALTHCHECK koʻchirilmaydi (aks holda eski `PLOY_COMMIT` yangi panelga oʻtib
  qolardi). Host portini bittasi egallashi mumkin, shuning uchun eskisi yangisi yaratilgach toʻxtatiladi, yangisi
  ishga tushiriladi va `/api/health` (IP orqali, yoki konteynerning oʻz HEALTHCHECK holati) 3 daqiqagacha kutiladi.
  Muvaffaqiyat → `-old` oʻchiriladi, `✓ Updated to <sha>`, exit 0. Xato (chiqib ketdi, unhealthy, taymaut) → yangisi
  oʻchiriladi, eskisi nomi bilan qaytariladi va ishga tushiriladi, exit 1. Oldingi qulagan urinishdan qolgan `-old`
  avval tozalanadi.
- **Holat (`GET /api/updates`).** `ploy-updater` ishlayotgan boʻlsa `updating`; nol boʻlmagan kod bilan chiqqan boʻlsa
  `failed` va `error` = logining oxirgi 15 satri (keyingi urinishgacha qoladi); 0 bilan chiqqani oʻchirib yuboriladi
  (`idle`). Panel yangilanish vaqtida `/api/health` ni soʻrab turadi va `commit` yangisiga teng boʻlgach sahifani
  qayta yuklaydi. `BootstrapDto.features.updateAvailable` faqat jamoa admin/egasi va instansiya administratoriga
  `true` — viewer va developer yangilanish borligini bilmaydi.
- **Xavfsizlik.** Tekshirish va holat — jamoa admin yoki egasi. Qoʻllash — instansiya administratori va u
  boshqaradigan (egasi yoki admini boʻlgan) jamoaning admin/egalari (`canApplyUpdates`, `teams.runByInstanceAdmin`).
  Rolning oʻzi yetarli emas: istalgan foydalanuvchi oʻz jamoasini yaratib, uning egasi boʻla oladi, bu esa hamma
  ishlatadigan panelni almashtirish huquqini bermasligi kerak. Kim boshlagani auditda turadi (`as`:
  `instance_admin` yoki `team_admin`).
  Repozitoriya, branch va image soʻrovdan emas, muhitdan olinadi (`PLOY_UPDATE_*`, ishga tushishda tekshiriladi),
  commit esa tekshiruv natijasidan — mijoz "qaysi koddan qurilsin" deya olmaydi. Updater panel kabi docker soketiga
  ega (panelni almashtirishi kerak), lekin DB va `secret.key` ga tegmaydi. Audit: `platform.update_checked`,
  `platform.update_started`.
- **Ikki manba.** `install.sh` manbadan qursa `PLOY_UPDATE_REPO`/`PLOY_UPDATE_BRANCH` ni (GitHub URL yoki
  checkout'ning `origin`idan), `TORXPLOY_IMAGE` bilan esa `PLOY_UPDATE_IMAGE` ni beradi. `.github/workflows/image.yml`
  har `main` push va `v*` tegda `ghcr.io/<owner>/torexploy:main` (+`:sha-<short>`, `:X.Y.Z`) ni amd64/arm64 uchun quradi.

### 5.9 Fayl ombori

`files` turidagi servis — SeaweedFS (`chrislusf/seaweedfs:4.48`) bitta konteynerda: master, volume server, filer va
S3 shlyuz (`weed server -filer -s3`). Servis mexanizmi (konteyner, volume, slug bilan tarmoq alias'i, start/stop/
recreate, loglar, terminal, metrikalar, oʻchirish) oʻzgarishsiz; `backup: null` — ma'lumotlar volume'da, boshqa
servislarning nusxalari esa shu omborga yoziladi. Kod: `services/catalog.ts` (`files`), `storage/manager.ts`,
`storage/reach.ts`, `http/routes/storage.ts`, `store/storage.ts`, `lib/s3.ts`.

- **Jarayon va portlar.** Image'ning `entrypoint.sh` oʻz flaglarini qoʻshadi (`-master.volumePreallocate`), shuning
  uchun `/usr/bin/weed` toʻgʻridan-toʻgʻri chaqiriladi: `server -dir=/data -ip=127.0.0.1 -ip.bind=127.0.0.1
  -s3.ip.bind=0.0.0.0 -master.volumeSizeLimitMB=1024 -volume.max=0 -filer -s3 -s3.port=8333 -s3.port.iceberg=0
  -s3.port.lance=0 -s3.allowDeleteBucketNotEmpty=false -s3.autoCreateBucket=false -s3.config=/data/s3.json
  -metricsPort=9327` (boʻsh boʻlmagan bucket'ni dvigatel oʻzi oʻchirmaydi, yuklashda bucket oʻzi yaratilmaydi). Loyiha
  tarmogʻiga faqat S3 porti (8333) ochiq; master (9333), filer (8888) va volume server konteyner loopback'ida —
  healthcheck (`wget -qO- http://127.0.0.1:9333/cluster/status`), `weed shell` va statistika shu yerdan ishlaydi,
  tarmoqdagi boshqa konteyner filer'ga kira olmaydi. `-ip=127.0.0.1` konteyner IP'si qayta yaratishda oʻzgarsa ham
  raft va volume roʻyxatini barqaror qiladi. Har bir bucket alohida collection; `/etc/seaweedfs/master.toml`
  (`copy_1 = 1`) bir vaqtda bitta 1 GB volume oʻsishini beradi (default 7 ta — bir nechta bucket kichik diskni
  darhol band qilardi). Ikkala fayl (`s3.json` → `/data`, 0600; `master.toml` → `/etc/seaweedfs`) konteyner
  yaratilgach, ishga tushishdan oldin `putArchive` bilan yoziladi (Caddy konfiguratsiyasi kabi); volume saqlanadi,
  konteyner har `provision`da qayta yoziladi.
- **Identity'lar.** Root identity statik `s3.json`da (`Admin,Read,Write,List,Tagging`; access key =
  `credentials.username`, secret = `credentials.password` — servis sirlari kabi shifrlangan). Kalitlar va ochiq
  bucket'lar dinamik: `docker exec` ichida `weed shell -master=127.0.0.1:9333 -filer=127.0.0.1:8888`ga stdin'dan
  buyruq beriladi, buyruq matni exec muhit oʻzgaruvchisida (`PLOY_WEED_COMMANDS`) — host `ps`da koʻrinmaydi.
  Kalit: `s3.configure -user=<sk_id> -access_key=… -secret_key=… [-buckets=a,b] -actions=Read,List[,Write,Tagging]
  -apply`; bekor qilish `s3.configure -user=<sk_id> -delete -apply`; ochiq bucket `s3.configure -user=anonymous
  -buckets=<b> -actions=Read,List -apply`, yopish — xuddi shu buyruq `-delete` bilan (faqat shu bucket amallari
  oʻchadi, boshqa ochiq bucket'lar qoladi). `-buckets`siz kalit barcha (keyin yaratiladiganlar ham) bucket'larda
  ishlaydi, lekin bucket yarata olmaydi (bu `Admin`). SeaweedFS filer'dagi `/etc/iam/identity.json`ni statik fayl
  bilan birlashtiradi: root (`isStatic`) va dinamik identity'lar birga ishlaydi, konteyner qayta yaratilsa ham
  volume'da qoladi. Panel faqat dvigatel saqlamagan narsani tutadi: `storage_keys` (secret `storage` maqsadi bilan
  shifrlangan, bucket roʻyxati, ruxsat, `managed_by`), `storage_buckets` (public bayrogʻi, yaratilgan vaqt); bucket
  roʻyxati har soʻrovda `ListBuckets` bilan muvofiqlashtiriladi (yangi — yopiq, yoʻqolgan — oʻchadi). Identity nomi
  — kalit satrining id'si (`sk_…`): yagona, foydalanuvchi tanlagan belgilarsiz.
- **Statistika.** Bitta `weed shell` sessiyasida har bucket uchun `fs.tree /buckets/<b>` (oxirgi satr —
  `N directories, M files`, aniq obyekt soni; papka markerlari kataloglar) va `fs.du /buckets/<b>` (mantiqiy hajm);
  chiqish konteyner ichida `grep` bilan filtrlanadi, 20 soniya keshlanadi, oʻzgartirishda bekor qilinadi.
- **Yetib borish (`storage/reach.ts`).** Ilovalar omborga loyiha tarmogʻida `http://<slug>:8333` orqali boradi.
  Panel `ploy` tarmogʻida, shuning uchun manzil har safar qayta hisoblanadi: faol sertifikatli HTTPS domen →
  `https://<domen>`; lokal server va panel Docker'da (`updates/self.ts`) → panel konteyneri loyiha tarmogʻiga ulanadi
  (`connectNetwork`, idempotent) va `http://<slug>:8333`; dev mashinada → `http://127.0.0.1:<umumiy port>`;
  masofaviy SSH server → oddiy domen yoki `http://<public ip>:<port>`; aks holda `422 validation_failed`
  (`store_unreachable`). Zaxira manzili (`s3_destinations.service_id`) yaratilganda manzil yoziladi, lekin yuklovchi
  (`uploadBackup`), yuklab olish, oʻchirish va "Tekshirish" har safar `destinationTarget` bilan qayta hal qiladi.
- **API (`/api/services/:id/storage`).** Overview (`endpoint` — domen yoki umumiy port, `internalEndpoint`,
  `usage`), bucket'lar (`POST`/`PATCH public`/`DELETE?force`), obyektlar (`GET` roʻyxat — papkalar oldin, `cursor`
  = S3 continuation token; `PUT …/objects/*key` — xom body, `Content-Length` majburiy, `LIMITS.storageUploadMax`,
  diskka tushmasdan S3'ga oqim; `GET …/objects/*key` — `Range` va `?download=1`), `delete` (kalitlar va `prefix/`
  papkalar, 1000 talik sahifalar, 50 sahifadan soʻng `409 too_many_objects`), `folders` (nol baytli `prefix/`
  obyekt), `presign` (SigV4 query-string: `X-Amz-Algorithm/Credential/Date/Expires/SignedHeaders=host/Signature`,
  omborning umumiy manzili bilan; manzil boʻlmasa `422 no_public_endpoint`; `?download=1` →
  `response-content-disposition`), `keys` (`LIMITS.storageKeysMax`, secret bir marta), `backup-destination`
  (idempotent: `backups` bucket'i, `managed_by='backups'` kalit, `<nom> (fayl ombori)` manzili — kalit yozishi
  tekshirilgach saqlanadi) va `/api/services/:id/domains` (`host` yoki `generate`, `domains/generate.ts` bilan).
  Xato kodlari: `storage_unavailable` (503 — ishlamayapti, yetib boʻlmadi, root rad etildi), `bucket_not_empty`
  (409). Audit: `storage.bucket_created/updated/deleted`, `storage.objects_deleted`, `storage.key_created/revoked`,
  `storage.backup_destination_created`. `lib/s3.ts` endi `listBuckets`, `listObjects` (ListObjectsV2 XML),
  `headObject`, `deleteObjects`, `deleteBucket`, `get` (Range) va `presign`ni biladi; boʻsh query qiymati
  (`?delete`) kanonik `delete=` boʻlib imzolanadi.
- **Domen va proksi.** Servis domeni `domains.service_id` orqali (`application_id` bilan `CHECK` — faqat bittasi);
  Caddy'da upstream `<konteyner nomi>:8333`, faqat servis `running` boʻlganda (holat oʻzgarganda proksi qayta
  sinxronlanadi), `flush_interval: -1` — javob oqimda, soʻrov tanasi buferlanmaydi, `Expect: 100-continue` ishlaydi.
  DNS/TLS tekshiruvi, `PATCH/DELETE /api/domains/:id`, `verify` va `domain.updated` hodisasi
  (`applicationId | serviceId`) ikkalasiga ham ishlaydi.
- **Xavfsizlik.** Sirlar buyruq qatoriga tushmaydi: root — faqat `s3.json` (0600, volume'da), dinamik — exec
  muhiti va stdin. Bucket nomlari (`BUCKET_RE`) va kalitlar (`OBJECT_KEY_RE`, `..` segmentlarsiz) tekshiriladi,
  shuning uchun ularni shell buyrugʻiga qoʻyish xavfsiz. Presigned havola root access key id'sini oshkor qiladi
  (secret emas) — AWS/MinIO'dagi kabi. Rollar: viewer oʻqiydi va roʻyxatlarni koʻradi, developer yozadi va domen
  qoʻshadi, admin kalit va zaxira manzilini boshqaradi; zaxira kaliti faqat `backups` bucket'iga va manzil turganda
  bekor qilinmaydi (`409 managed_key`), manzil oʻchirilganda u ham ketadi; ombor oʻchirilganda manzil, kalitlar,
  bucket satrlari va domenlar `ON DELETE CASCADE` bilan yoʻqoladi, boshqa servislar `backup_destination_id`ni
  yoʻqotadi (`SET NULL`).

### 5.10 Ilova disklarining zaxirasi

Ilova diski (`volumes`) zaxirasi `volumes/backups.ts`da. Ilova konteyneriga hech narsa qoʻyilmaydi (image'da shell
yoki tar boʻlmasligi mumkin): proksi image'idan (u har bir serverda bor) vaqtinchalik yordamchi konteyner yaratiladi,
disk unga `/volume` sifatida ulanadi (nusxa olishda `ro`, tiklashda `rw`, tarmoqsiz), va fayllarni Docker'ning oʻzi
tar oqimi qilib beradi (`GET /containers/{id}/archive`). Egalari, ruxsatlari va havolalari saqlanadi, xotirada hech
narsa toʻplanmaydi; oqim gzip'lanib `backups/volumes/<volume>/<vaqt>.tar.gz`ga yoziladi, soʻng S3 manziliga yuboriladi.

- **Sozlamalar** (`volumes` jadvali, migratsiya 15): `backup_schedule` (instansiya vaqt zonasida cron), `backup_retention`,
  `backup_destination_id`, `backup_pause`. Jadval bazalar zaxirasi bilan bitta `Maintenance.runBackups` siklida.
- **Pauza.** `backup_pause` yoqilgan boʻlsa, faol deploy konteynerlari nusxa paytida `docker pause` qilinadi:
  jarayonlar muzlatiladi, toʻxtatilmaydi, ulanishlar kutib turadi. Pauza qilingan konteynerlar zaxira yozuviga
  (`paused_containers`) yoziladi, shuning uchun boshqaruv paneli oʻrtada qayta ishga tushsa, `recover()` ularni davom ettiradi.
- **Tiklash** (`POST …/backups/:id/restore`, admin): ilova toʻxtatiladi, avval hozirgi fayllarning nusxasi olinadi
  (`trigger = before_restore`; bu nusxa olinmasa, hech narsa oʻzgartirilmaydi), disk boʻshatiladi va arxiv
  `PUT /containers/{id}/archive` bilan ochiladi: egalari arxivdagidek qoladi (`copyUIDGID` berilmaydi, u nomiga
  qaramay hamma faylni konteyner foydalanuvchisiga oʻtkazadi). Ochish xato bersa,
  oʻsha nusxa qaytarib qoʻyiladi. Ilova ishlab turgan boʻlsa, qayta ishga tushiriladi. Tiklashdan oldingi nusxalar
  saqlash sonidan alohida, eng koʻpi 3 tasi qoladi.
- **Tiklash tekshiruvi** (`VolumeBackups.check`): jadval boʻyicha olingan nusxa haftada bir marta yordamchi konteynerning
  nomsiz diskiga ochiladi, qayta oʻqiladi va asl arxiv bilan SHA-256 boʻyicha solishtiriladi (Docker 25, 27, 28 va 29’da
  bir xil arxiv qaytishi sinab koʻrilgan). Mos kelsa `volume_backups.checked_at` yoziladi, kelmasa nusxa belgilanadi va
  bildirishnoma ketadi. Serverda nusxa hajmi + 5 GB boʻsh joy boʻlmasa, oʻtkazib yuboriladi.
- **Rollar.** Koʻrish — viewer; nusxa olish va sozlash — developer; yuklab olish, tiklash, oʻchirish — admin.
  Disk ma'lumotlari bilan oʻchirilsa, serverdagi nusxalari ham oʻchadi; S3'dagilari qoladi.

### 5.11 GitLab va Bitbucket

GitHub App orqali ulanadi; GitLab va Bitbucket esa access token bilan (`git/providers.ts`, `git/service.ts`).

- **Ulanish** (`git_providers`, migratsiya 16): jamoaga tegishli, token (Bitbucket'da ixtiyoriy Atlassian email bilan)
  va webhook secret `git` maqsadi bilan shifrlanadi; brauzerga hech qachon qaytarilmaydi (secret faqat adminga, qoʻlda
  sozlash uchun, auditga yozilib). Ulashda token tekshiriladi: GitLab `GET /user` (`PRIVATE-TOKEN`), Bitbucket
  `GET /user` (Bearer yoki email bilan Basic); workspace access token foydalanuvchi emas, shuning uchun workspace
  roʻyxati orqali tekshiriladi. Ilovalar ishlatayotgan ulanishni uzib boʻlmaydi; uzilganda panel qoʻshgan webhook'lar
  ham olib tashlanadi.
- **Manba.** `applications.source_type` `gitlab`/`bitbucket`, `git_provider_id`, `repository` (GitLab: `guruh/kichik/loyiha`,
  Bitbucket: `workspace/slug`). Klonlash `GitProviders.access()` orqali, GitHub bilan bir xil yoʻl: token
  `http.<origin>/.extraheader` qilib faqat oʻsha hostga yuboriladi (GitLab `oauth2:<token>`, Bitbucket `x-token-auth:<token>`,
  GitHub `x-access-token:<token>`), loglarda yashiriladi.
- **Webhook** (`git_hooks`: ulanish va repozitoriya boʻyicha bitta): ilova yaratilganda yoki repozitoriyasi oʻzgarganda
  panel uni oʻzi qoʻshadi yoki yangilaydi (push va merge/pull request hodisalari, secret bilan). Panelning ochiq manzili
  boʻlmasa yoki tokenda huquq yetmasa, sabab (`no_public_url`, `permission`, `auth`…) saqlanadi va ilova sahifasida
  qoʻlda qoʻshish yoʻriqnomasi bilan koʻrsatiladi. Qabul qilish: `POST /api/webhooks/gitlab/:id` (`X-Gitlab-Token`),
  `POST /api/webhooks/bitbucket/:id` (`X-Hub-Signature` HMAC-SHA256; secret qabul qilinmagan holat uchun manzildagi
  `?token=`). Notoʻgʻri imzo va nomaʼlum ulanish bir xil javob oladi.
- **Hodisalar** bir shaklga keltiriladi (`GitEvent`): push mos ilovalarni joylashtiradi (`[skip ci]` hurmat qilinadi),
  merge/pull request esa GitHub PR'lari bilan bitta `PreviewManager.handleChange` yoʻlidan oʻtadi: ochilganda va yangi
  commit kelganda preview yaratiladi yoki yangilanadi, yopilganda yoki birlashtirilganda oʻchiriladi, fork'dan kelgani
  eʼtiborga olinmaydi. Bitbucket commit'ni 12 belgida beradi: bunday holda aniq commit emas, branch boshi yigʻiladi.
- **Natija** commit'ga qaytariladi (GitLab commit status, Bitbucket build status) va preview manzili MR/PR'ga izoh
  sifatida yoziladi; ikkalasi ham "best effort", joylashtirishga taʼsir qilmaydi.

### 5.12 Yuklangan manbalar (Netlify Drop uslubi)

Manbasi `upload` boʻlgan ilova repozitoriyasiz, boshqaruv serveridagi zip arxivdan yigʻiladi.

- **Yoʻl.** `POST /api/applications/:id/upload` (developer) — tanasi xom zip, `Content-Length` shart, `?name=`
  koʻrsatiladigan nom (zip fayl yoki papka nomi), `?deploy=0` faqat arxivni almashtiradi. Umumiy 1 MB JSON chegarasi bu
  yoʻlga tegmaydi; oʻz chegarasi `LIMITS.uploadMax` (512 MB). Ilova yaratishda (`source: { type: 'upload' }`) deploy
  boshlanmaydi — birinchi yuklash boshlaydi.
- **Qabul qilish (`deploy/uploads.ts`).** Tana `uploads/<app>/<upl_id>.zip.part` ga oqimda yoziladi (uzunlik
  tekshiriladi), soʻng markaziy katalog oʻqilib chegaralar tekshiriladi (fayllar soni, ochilgan hajm, boʻsh arxiv) va fayl
  oʻz nomini oladi. Har qanday xatoda `.part` oʻchiriladi, joriy arxiv tegilmaydi. Ilova yozuvida `upload` JSON
  (`id, name, size, files, bytes, uploadedAt`), deploy yozuvida esa qaysi arxivdan yigʻilgani (`deployments.upload`):
  navbatda turganda yangi arxiv kelsa ham, deploy oʻziga biriktirilgan arxivni yigʻadi. Har ilovada faqat joriy arxiv
  (va ishlab turgan deploy’ning arxivi) qoladi; ilova oʻchirilganda `uploads/<app>/` butunlay oʻchiriladi.
- **Zip oʻquvchi (`lib/zip.ts`, bogʻliqliksiz).** Markaziy katalog boʻyicha ishlaydi: data descriptor, Zip64 (EOCD va
  extra field), Unix/MS-DOS atributlari. Xavfsizlik: har bir yoʻl normallashtiriladi (`\` → `/`, `.` tashlanadi), `..`,
  mutlaq yoʻl, disk harfi, NUL yoki 1024 baytdan uzun nom — rad; symlink’lar yaratilmaydi, `__MACOSX/`, `.DS_Store`,
  `Thumbs.db` tashlanadi; eʼlon qilingan hajmdan bir bayt ortiq inflate — xato (zip bomba diskga yetib bormaydi);
  CRC-32 tekshiriladi; rejim ikkitadan biri (`0644`, bajariladigan boʻlsa `0755`), setuid tushib qoladi. Katta
  yozuvlar zlib orqali oqimda, kichiklari xotirada ochiladi. Arxiv bitta papkadan iborat boʻlsa, uning ichi ildizga
  chiqariladi (`unpackUpload`).
- **Zip yozuvchi (`shared/zip.ts`).** Brauzer tashlangan papkani (File System Access entries / `webkitdirectory`)
  `CompressionStream('deflate-raw')` bilan oʻzi zip qiladi (`node_modules`, `.git`, tizim fayllari tashlanadi) va bitta
  tana sifatida XHR orqali (progress bilan) yuboradi. Klassik format (Zip64’siz) — chegaralar undan ancha past.
- **Build.** FETCH bosqichida arxiv `builds/<deploy>` ga ochiladi, keyin odatdagi pipeline (TorexBuilder statik saytni
  Caddy image sifatida yigʻadi). `build-plan` ham arxivni ochib reja beradi (`commit: null`). Arxiv diskda yoʻq boʻlsa
  (tiklangan data katalogi) — `nothing_to_deploy` / `upload_missing`.

### 5.13 Maʼlumotlar bazasi konsoli

PostgreSQL, MySQL va MariaDB servislari uchun brauzerdagi boshqaruv (`database/`, `http/routes/database.ts`, veb'da
`pages/database/`).

- **Tunnel (`database/tunnel.ts`).** Servis konteynerlari port ochmaydi, server esa SSH orqali boshqarilishi mumkin,
  shuning uchun har bir ulanishga proxy image'dan (busybox `nc <konteyner> <port>`) loyiha tarmogʻida kichik konteyner
  yaratiladi; panel unga Docker API'ning `attach` (hijack, terminal bilan bir xil kanal) orqali ulanadi: stdin — bazaga
  ketadigan baytlar, multipleks stdout — javoblar, stderr — `nc` xatosi. Konteyner `nobody`, `CapDrop: ALL`, faqat
  oʻqiladigan fayl tizimi, 32 MB xotira va **log drayverisiz** (`LogConfig: none`: bazaning javoblari diskdagi logga
  tushmasin). Ulanish yopilganda konteyner oʻchiriladi (`AutoRemove` va majburiy `remove`); panel qayta ishga tushganda
  shu serverdagi eski `ploy.role=db-tunnel` konteynerlari birinchi ulanishdan oldin tozalanadi.
- **Protokol mijozlari (bogʻliqliksiz).** `database/postgres.ts` — protokol 3.0: SCRAM-SHA-256 (server imzosi tekshiriladi),
  md5, cleartext; extended query (Parse/Bind/Describe/Execute/Sync) — qiymatlar SQL ichiga yozilmaydi, matnli parametr
  boʻlib boradi; `Execute` qator chegarasi (limit+1) bilan, shuning uchun server ortiqcha qatorni umuman ishlab chiqarmaydi
  (`PortalSuspended`); eksport uchun `Execute`+`Flush` bilan partiyalab oʻqish (xotira tekis); `COPY TO STDOUT` natija
  sifatida, `COPY FROM STDIN` rad etiladi; notice'lar, tranzaksiya holati (`I/T/E`), bekor qilish `CancelRequest` bilan
  yangi tunnel orqali. `database/mysql.ts` — klassik protokol: `caching_sha2_password` (birinchi kirishda shifrlanmagan
  ulanishda RSA-OAEP almashinuvi), `sha256_password`, `mysql_native_password`, auth switch; matnli protokol, bir nechta
  natija (`CALL`), `CLIENT_DEPRECATE_EOF`, `LOAD DATA LOCAL` rad etiladi; satr literallari sessiyaning `sql_mode`iga
  (`NO_BACKSLASH_ESCAPES` OK paketidagi status bayrogʻidan) qarab ekranlanadi, binar qiymatlar `X'…'`.
- **Seanslar (`database/console.ts`).** Har bir foydalanuvchiga servis boʻyicha bitta katalog ulanishi (PostgreSQL'da
  baza boʻyicha) va har bir soʻrov tabiga alohida ulanish — tranzaksiya runlar orasida saqlanadi. Ulanishdagi ishlar
  navbat bilan (`Mutex`); bitta ulanish ikkinchi soʻrovni olmaydi (`conflict`). Harakatsiz katalog ulanishi 3 daqiqada,
  tab ulanishi 20 daqiqada yopiladi; servis boʻyicha 24 va har kishiga 8 tab chegarasi (eng eski boʻsh ulanish
  yopiladi). Servis toʻxtatilganda, qayta yaratilganda yoki oʻchirilganda barcha ulanishlari yopiladi.
- **Run.** Skript `shared/sql.ts` dagi `splitSql` bilan boʻlinadi (psql va mysql mijozi qoidalari: qoʻshtirnoqlar, `$$`,
  ichma-ich izohlar, `BEGIN ATOMIC`, `DELIMITER`, protsedura tanasidagi `BEGIN … END`) va birinchi xatoda toʻxtaydi; xato
  oʻrni skriptdagi offsetga aylantiriladi (PostgreSQL `P` belgilar soni, MySQL `near '…' at line N`). Natija chegarasi:
  PostgreSQL'da `Execute` limiti, MySQL'da `sql_select_limit` (faqat yuqori darajadagi SELECT, subquery va
  `INSERT … SELECT`ga taʼsir qilmaydi), zaxira sifatida ortiqcha qatorda `KILL QUERY`. Javob hajmi 24 MB, katak 256 KB
  bilan cheklanadi. Vaqt chegarasida (standart 300 s) server tomonda bekor qilinadi. Nomaʼlum PostgreSQL turlari (enum,
  domain, kengaytma turlari) katalog ulanishi orqali `pg_type`dan nomlanadi va keshlanadi. "Faqat oʻqish" —
  `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` / `SET SESSION TRANSACTION READ ONLY`.
- **Jadval maʼlumoti.** Identifikatorlar har doim qoʻshtirnoqda; filtrlar parametr (PostgreSQL) yoki ekranlangan literal
  (MySQL), `LIKE` maxsus belgilari `!` bilan ekranlanadi. Qatorlar sonini sanash 4 soniya bilan cheklanadi, juda katta
  jadvalda statistikadagi taxmin beriladi. Tahrir (`POST …/db/changes`) bitta tranzaksiya: har bir yangilash va oʻchirish
  kalit ustunlari (birlamchi kalit yoki NULL'siz unikal kalit) boʻyicha aynan bitta qatorga tegishi shart, aks holda
  hammasi bekor qilinadi (MySQL'da `Rows matched` hisoblanadi, chunki oʻzgarmagan qator `affected` emas).
- **Huquq.** Barcha yoʻllar `developer` roli (kirish maʼlumotlarini koʻrish bilan teng). Audit: yangi tab ulanishi
  (`service.database_console_opened`), maʼlumot yoki sxemani oʻzgartiruvchi run (`service.database_query`, faqat buyruq
  nomlari), tahrir (`service.database_rows_changed`, sonlar), eksport va seansni bekor qilish/uzish. Soʻrov matni va
  qiymatlar jurnalga yozilmaydi. Run va tahrir yoʻllari uchun body chegarasi 32 MB.
- **Test.** Toza qismlar (`splitSql`, eksport formatlari) har doim; protokol, tunnel (Docker attach dublyori bilan) va
  API esa `PLOY_TEST_POSTGRES` / `PLOY_TEST_MYSQL` (`user:parol@host:port`) berilganda haqiqiy serverlarda tekshiriladi.

### 5.14 TorexAi

Panelga oʻrnatilgan agent: model bilan suhbat, asboblar chaqiruvi, tasdiqlash va orqaga qaytarish (`packages/server/src/ai/`).

- **Run.** Foydalanuvchi xabari *run* boshlaydi (`AiManager`): model soʻraladi, chaqirgan asboblari rejalashtiriladi,
  kerak boʻlsa tasdiq kutiladi, bajariladi, natija modelga qaytadi; model boshqa asbob soʻramaguncha (koʻpi bilan 60 qadam).
  Run brauzerda emas, control-plane’da yashaydi: tab yopilsa ham davom etadi, qayta ochilganda SSE oqimi
  (`GET /api/ai/chats/:id/events`) avval joriy holatni (`snapshot`), keyin hodisalarni beradi. Restartda yarim qolgan
  amallar `cancelled` qilinadi.
- **Provayderlar.** Ikki format: Anthropic Messages API (rasmiy `@anthropic-ai/sdk`, `providers/anthropic.ts`) va OpenAI
  chat-completions (`providers/openai.ts`: OpenAI, xAI, Deploy va mos kelgan har qanday endpoint). Transkript
  provayderdan mustaqil shaklda saqlanadi (`ai_messages.blocks`); assistent javobining asl koʻrinishi (`raw`) faqat
  oʻsha provayderga oʻzgarishsiz qaytariladi.
- **Kesh va preserved thinking.** Tizim koʻrsatmasi va asboblar roʻyxati hamma uchun bir xil va oʻzgarmas, transkript
  faqat oxiriga qoʻshiladi; oʻzgaruvchan narsa (sahifa, vaqt, rol) xabarning oʻzida ketadi. Claude’da ikki kesh nuqtasi
  (tizim + oxirgi xabar), `fallbacks: "default"` va `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`
  yuboriladi; rad etilgan yoki kesilgan javobning asbob chaqiruvlari hech qachon bajarilmaydi.
- **Platformaga kirish.** Bitta `api_call` asbobi panelning oʻz HTTP ilovasini jarayon ichida, foydalanuvchi nomidan
  chaqiradi (`InternalApi`, `c.env.internalAuth`): rol har chaqiruvda qaytadan olinadi, validatsiya va audit oʻsha
  marshrutning oʻziniki. `catalog.ts` ham hujjat (`api_docs` qidiradi), ham ruxsat roʻyxati: unda yoʻq marshrut
  chaqirilmaydi. Kirish, akkaunt xavfsizligi, webhook’lar, oqimlar va `/api/ai/*` ataylab chiqarilgan; test har bir
  marshrut katalogda yoki `EXCLUDED`da ekanini tekshiradi.
- **Xavf darajasi.** `safe` (oʻqish) darhol; `change` tasdiq bilan (suhbatda “soʻramaslik” yoqilmagan boʻlsa);
  `danger` har doim tasdiq bilan. API uchun: GET xavfsiz, DELETE xavfli, qolgani oʻzgarish (katalogda alohida
  belgilanganlari bor; SQL matniga qarab). Shell uchun `risk.ts`: buyruq faqat har bir boʻlagi maʼlum oʻqish dasturi
  boʻlsa va ichida boshqa buyruq yashirina olmasa xavfsiz; oʻchirish, toʻxtatish, tarmoqni kesish xavfli.
- **Server.** SSH serverda buyruq panelning SSH seansi orqali; lokal serverda proxy image’dan vaqtinchalik imtiyozli
  konteyner (`nsenter -t 1`, zaxira yoʻli `chroot /host`) orqali, chiqishi attach bilan olinadi va logga yozilmaydi.
- **Kod.** `code` asbobi ilova manbasini suhbat uchun control-plane’da git ishchi nusxasiga oladi
  (`<data>/ai/workspaces/<chat>/<app>`); model yozgan hech bir buyruq u yerda ishlamaydi, faqat panel oʻzi yigʻgan
  argumentlar bilan `git`. Deploy: kuzatilayotgan fayllar zip qilinadi va oddiy quvur uni yuklangan arxiv kabi yigʻadi
  (`deployment.upload`); push ilovaning git ruxsati yozishga yetsa ishlaydi.
- **Orqaga qaytarish.** Har bir amal `ai_actions`da retsept bilan: API uchun katalog qoidasi (yaratilganini oʻchirish,
  oldingi qiymatlarni qaytarish, teskari amal, avvalgi deploy’ga rollback), fayl uchun oldingi matn nusxasi. Retsept
  soʻragan odamning hozirgi roli bilan bajariladi.
- **Maxfiy qiymatlar.** API javobidagi parol, token va kalitlar modelga boradigan nusxada `[hidden]` bilan
  almashtiriladi (`maskSecrets`), foydalanuvchiga esa toʻliq koʻrsatiladi (`ai_actions.display`). `reveal: true` har doim
  tasdiq soʻraydi; `[hidden]`ni qiymat sifatida qaytarib yozish rad etiladi. Buyruq chiqishi, fayl, qidiruv va loglar
  ham shunday (`ai/secrets.ts`): qiymat koʻrinishiga (shaxsiy kalit, parol hash’i, maʼlum token shakllari), yonidagi
  nomga (`DB_PASSWORD=…`) va panel saqlaydigan sirlarga qarab yashiriladi. Butunlay sir boʻlgan fayllar
  (`/etc/shadow`, SSH kalitlari, `/run/secrets`) va chiqishni kodlaydigan buyruqlar (`base64`, `xxd`, `od`) `reveal`siz
  bajarilmaydi. `read` darajasidagi MCP ulanishi `reveal`ni umuman ishlata olmaydi. Chegarasi: panel bilmaydigan qiymat
  nomisiz chiqarilsa (`cut -d= -f2`), u tanilmaydi.
- **Biriktirmalar.** Fayl turi nomga emas, baytlarga qarab aniqlanadi (`uploadedMime`): surat boʻlmagan `.png` yoki PDF
  boʻlmagan `.pdf` modelga surat yoki hujjat sifatida berilmaydi. Suratlar (PNG, JPEG, GIF, WebP; 4,5 MB gacha) surat
  boʻlagi, PDF `document` boʻlagi sifatida ketadi (Claude: `document`, OpenAI: `file`; boshqa endpointlarga “PDF bor, lekin
  oʻqib boʻlmaydi” degan matn). Qolganlari `extract.ts` orqali matnga aylanadi: UTF-8/UTF-16 matn, DOCX/XLSX/PPTX/ODF
  (zip ichidagi XML’dan, diskka ochmasdan), boshqa zip uchun fayllar roʻyxati; oʻqib boʻlmaydigani shunday deb aytiladi.
  Brauzer suratni yuborishdan oldin 2000 pikselgacha kichraytiradi (`prepareImage`).
- **Skillar** (`ai/skills/`). Skill Agent Skills formatidagi `SKILL.md` (front matter: `name`, `description`, ixtiyoriy
  `metadata`) va yonidagi matn fayllari. Uch manba: panel bilan keladigan kutubxona (`skills/library/<name>/SKILL.md`,
  `builtin`, platformaning oʻz asboblari va API’siga moslab yozilgan; `metadata.triggers` oʻzbek, rus va ingliz
  soʻz oʻzaklari, `title.*`/`summary.*` uch tilda), administrator qoʻshgan ochiq GitHub repozitoriylari (`registry`,
  `ai_skill_sources`; boshida `anthropics/skills` va `trailofbits/skills`) va shu yerda yozilganlar (`custom`).
  Repozitoriy bitta soʻrov bilan tar.gz qilib olinadi (`GET /repos/{repo}/tarball`) va diskka ochilmasdan oqim
  sifatida oʻqiladi (`registry.ts`: ustar prefiksi, pax va GNU uzun nomlar); faqat kichik matn fayllari qoladi, hech
  narsa ishga tushirilmaydi; natija `ai_skill_catalog`da, kuniga bir marta yangilanadi (`ai-skills` vazifasi, faqat
  TorexAi sozlangan va avtomatik oʻrnatish yoqilgan boʻlsa). Har bir matn `scanSkill` bilan tekshiriladi: qoidalarni
  bekor qilish, ruxsatni chetlab oʻtish, maʼlumotni tashqariga yuborish, `curl | sh`, reverse shell, koʻrinmas belgilar
  (Unicode teglar, yoʻnalish belgilari, nol kenglikdagi belgilar ketma-ketligi), `authorized_keys`/`NOPASSWD`.
- **Skill tanlash va oʻrnatish.** Xabar soʻzlari (oʻzbekcha tutuq belgisiz) skill nomi (5), trigger oʻzagi (4) va
  tavsif soʻzlari (2/1,5) bilan solishtiriladi; koʻp skillda uchraydigan soʻz kamroq, bitta skillni aniq koʻrsatadigan
  soʻz koʻproq hisoblanadi. Eng moslari (kamida bitta trigger yoki ikki soʻz dalil, eng yaxshisining 65 % idan
  yuqori, koʻpi bilan 3 ta) xabar kontekstida modelga aytiladi; tizim koʻrsatmasi oʻzgarmaydi (kesh). `skill` asbobi:
  `find` (qidiruv), `use` (playbook yoki uning fayli; skill “maslahat, qoidalarni oʻzgartirmaydi” degan izoh bilan
  beriladi), `save` (faqat instansiya administratori, har doim tasdiq bilan). `skillsAuto: "trusted"`da kutubxona va
  repozitoriydagi, bayroqsiz skill `use` paytida oʻzi oʻrnatiladi (`auto`, auditda `ai.skill_installed`); bayroqli
  yoki `off` boʻlsa, faqat instansiya administratori tasdiq bilan oʻrnatadi, boshqalarga sababi aytiladi. Oʻchirib
  qoʻyilgan skill yuklanmaydi va qayta oʻzi oʻrnatilmaydi. Oʻrnatilgan registry skill oʻz matniga bogʻlangan; katalogda
  boshqa xesh paydo boʻlsa “yangilanish bor” koʻrsatiladi. Boshqaruv: `/api/ai/skills/*`, sahifa
  **Sozlamalar → TorexAi → Skillar**.
- **Sozlamalar.** `settings` jadvalidagi `ai` yozuvi; kalitlar `ai` maqsadi bilan muhrlangan. Faqat instansiya
  administratori oʻzgartiradi; `minRole` kim yozisha olishini, `dailyTokenLimit` kunlik sarfni cheklaydi (`ai_usage`).
- **Test.** `ai/ai.test.ts`: skriptlangan model bilan toʻliq yoʻl (tasdiq, rad etish, toʻxtatish, rol chegarasi,
  maxfiy qiymatlar, undo, kod ishchi nusxasi, fayllar, ixchamlash, skillarning oʻzi oʻrnatilishi va administrator
  tasdigʻi) va ikkala adapterning sim formati; `ai/skills/skills.test.ts`: `SKILL.md` oʻqish, skaner, GitHub arxivini
  oqim sifatida oʻqish, kutubxona sifati va uch tilda skill topish.

Yiqilgan deploy izohi (`AiManager.explainFailure`, sozlama `explainFailures`, standart holatda oʻchiq): jurnalning oxirgi
250 qatori parollari yashirilgan holda standart modelga yuboriladi, asboblarsiz bitta soʻrov. Shuning uchun build
chiqargan matn eng yomon holatda izohni chalgʻitadi, lekin hech narsa qila olmaydi. Javob deploy qilgan odam (push boʻlsa,
jamoa egasi) tilida va uning kunlik token chegarasi hisobidan; bildirishnoma izohni kutadi (koʻpi bilan 60 s).

### 5.15 MCP server, OAuth va CLI

Tashqi AI agentlar va terminal uchun kirish (`packages/server/src/mcp/`, `packages/cli/`).

- **Tokenlar.** `api_tokens` turi (`api` qoʻlda, `cli` `torex login`, `oauth` ilova uchun) va yetib borishi (`read`, `write`, `full`) bilan. `tokenReachMiddleware` REST API’da ham ushlab turadi: `read` faqat GET; `write` uchun katalogdagi xavf darajasi `danger` boʻlgan marshrutlar yopiq (TorexAi va MCP bilan bitta mezon). `oauth` tokenlar faqat `/mcp` uchun (resurs auditoriyasi).
- **Endpoint.** `POST /mcp`, Streamable HTTP, sessiyasiz. Soʻrov `_meta.io.modelcontextprotocol/protocolVersion` bilan kelsa zamonaviy (2026-07-28) qoidalar: `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` sarlavhalari tanaga mos boʻlishi shart (`-32020`), versiya notanish boʻlsa `-32022` va qoʻllanadigan roʻyxat, natijada `resultType`, roʻyxatlarda `ttlMs`/`cacheScope`, `server/discover`. Aks holda legacy (`initialize`, `ping`, 2025-03-26 batchlari). GET/DELETE 405. Tokensiz soʻrovga 401 va `WWW-Authenticate: Bearer resource_metadata=…`. Bir zumda tugamagan `tools/call` SSE oqimiga oʻtadi (keep-alive, `progressToken` boʻlsa progress); oqim yopilsa chaqiruv bekor qilinadi.
- **Asboblar.** `McpManager` TorexAi asboblarini (`ai/tools.ts`) MCP ta’riflariga aylantiradi (`mcp/tools.ts`: annotatsiyalar, `api_get` faqat GET, `confirm` parametri). Har bir ulanish (`grant:<id>` yoki `token:<id>`) uchun `ai_chats.kind = 'mcp'` yozuvi: qadamlar `ai_actions`da, undo, `read_output`, kod ishchi nusxalari va fayl snapshotlari TorexAi’dagidek; bu yozuvlar suhbatlar roʻyxatida chiqmaydi. Siyosat: avval ulanishning yetib borishi (`read` faqat `safe` rejalar, `write` `danger`siz), keyin `danger` yoki `confirm` rejalar uchun foydalanuvchining roziligi: mijoz elicitation qoʻllasa MRTR (`input_required` + `elicitation/create`, `requestState` muhrlangan va chaqiruv argumentlariga bogʻlangan), aks holda `confirm: true` bilan qayta chaqiruv. Skillar `prompts/*`, platforma xaritasi, deployment logi, ilova va skillar `resources/*`.
- **OAuth.** `mcp/oauth.ts`: RFC 9728 (`/.well-known/oauth-protected-resource[/mcp]`), RFC 8414 (`/.well-known/oauth-authorization-server`), authorization code + PKCE S256, RFC 9207 `iss`, RFC 8707 `resource`, RFC 7009 revoke, DCR (RFC 7591) va CIMD (client id = HTTPS manzil; faqat ochiq IP’lar, redirectsiz, 64 KB, tizimga kirgan odamning rozilik sahifasida olinadi). Kodlar va kutayotgan soʻrovlar xotirada (5 va 10 daqiqa). Grant (`oauth_grants`) refresh token xeshini saqlaydi va har almashinuvda yangilaydi; access token 1 soatlik `oauth` API token. Rozilik sahifasi `/connect/:id` (sessiya bilan, token bilan emas).
- **CLI.** `packages/cli`, rolldown bilan bitta `dist/torex.mjs` (Node 20+, bogʻliqliksiz); panel `/cli/torex.mjs`, `/cli/install.sh`, `/cli/install.ps1`, `/cli/torexploy-cli.tgz` (npm uchun, joyida yigʻiladi) sifatida tarqatadi. Kirish device-flow uslubida: `POST /api/cli/login` kod beradi, `/connect/cli?code=…` sahifasida odam tasdiqlaydi, CLI `GET /api/cli/login/:code` bilan tokenni bir marta oladi. Konfiguratsiya `~/.config/torexploy/config.json` (0600, profillar). `torex mcp` stdio↔HTTP koʻprik: har qatorni `/mcp`ga POST qiladi, sarlavhalarni (versiya, metod, nom, base64) toʻldiradi, SSE javoblarini qatorlarga aylantiradi, `notifications/cancelled` bilan soʻrovni toʻxtatadi.
- **Test.** `mcp/mcp.test.ts`: ikkala davr, sarlavha tekshiruvlari, yetib borish va rozilik (MRTR bilan), SSE, OAuth toʻliq yoʻli va CIMD, `torex login`, REST’dagi yetib borish; `packages/cli/src/cli.test.ts`: argumentlar, ignore qoidalari, SSE oʻquvchi, koʻprik sarlavhalari va haqiqiy panelga qarshi dastur.

### 5.16 Loyihalarni koʻchirish (eksport va import)

Loyiha butunligicha bir paneldan boshqasiga (`packages/server/src/transfer/`).

- **Arxiv formati** (`archive.ts`). `TOREXPLOY\0`, format versiyasi, ochiq sarlavha (faqat scrypt parametrlari va tuzi, nonce prefiksi, boʻlak hajmi, parol tekshiruv qiymati), keyin 1 MiB boʻlaklar: AES-256-GCM, nonce = prefiks + boʻlak raqami, AAD = sarlavha xeshi + raqam + “oxirgi” bayrogʻi. Tahrirlangan sarlavha, oʻrni almashgan, tashlab ketilgan yoki kesilgan boʻlaklar ochilmaydi; notoʻgʻri parol shikastlangan arxivdan ajratiladi. Ichida freymlar: JSON sarlavhali yozuv (yoʻl, hajm, meta) va aynan shuncha bayt; birinchi yozuv har doim `manifest.json`. Xotirada bir boʻlakdan ortiq narsa turmaydi.
- **Manifest** (`manifest.ts`). Loyihani qayta qurish uchun hamma narsa (sozlamalar, oʻzgaruvchilar, servis hisob maʼlumotlari, kalitlar) va keyin keladigan maʼlumot yozuvlari. Import uni zod sxemasi bilan tekshiradi va havolalar arxiv ichida ekanini tasdiqlaydi.
- **Eksport** (`exporter.ts`). Kod manifestdan oldin olinadi (repozitoriy klon qilinib `.git`siz zip, yoki yuklangan arxiv), shuning uchun manifest faqat bor narsani vaʼda qiladi. Hajmi oldindan nomaʼlum maʼlumot (dump, volume `tar.gz`, `docker save`) ish papkasiga yoziladi va hajmi bilan arxivga qoʻshiladi; fayl ombori obyektlari S3 orqali toʻgʻridan-toʻgʻri oqadi. Dump boʻlmagan servis va `backupPause` belgilangan volume nusxa paytida muzlatiladi (qayta ishga tushishda `state.paused`dan eritiladi).
- **Import** (`importer.ts`). Tahlil: server, band domenlar (`findRoute`, boshqa jamoa, platforma domeni), band portlar, GitHub mosligi (jamoa installatsiyalari repozitoriylari, avval egasi boʻyicha), GitLab/Bitbucket (tur, host, workspace), oddiy git (ochiq URL yoki deploy kalit). Bajarish: butun arxiv tekshiruvi, loyiha, servislar (oʻsha slug va hisob maʼlumotlari bilan, provisioningsiz yaratiladi), ilovalar (slug, sozlamalar, deploy kalit, `previewEnv`, oʻzgaruvchilar, volumelar, bogʻlanishlar, cron, domenlar), keyin arxiv bir marta oʻqiladi: dump ishlayotgan bazaga `restoreStream`, fayllar konteyner ishga tushishidan oldin volumega, obyektlar bucketlarga, kod upload sifatida, image `docker load` + teg. Oxirida deploy (image, commit yoki upload bilan) va natijalarni kutish. Har qadam id’lar bilan `transfers.state`da: qayta urinish toʻxtagan joydan davom etadi.
- **Boshqaruv** (`manager.ts`, `http/routes/transfers.ts`). Navbat (bir vaqtda 2 ta), progress (qadamlar, foiz, sekundiga bir necha marta), `transfer.updated` hodisalari, disk joyi tekshiruvi, 7 kunlik saqlash va tozalash. Koʻchirish havolasi: 32 baytli token (faqat xeshi saqlanadi), 24 soat, `GET /api/transfers/pull/:token` Range bilan; parol havolaning `#` qismida, soʻrovda hech qachon yuborilmaydi. Hammasi `admin` roli va `full` token bilan; TorexAi va MCP uchun `EXCLUDED`.
- **Test.** `transfer/archive.test.ts`: aylanma yozish/oʻqish, boʻlak chegaralari, notoʻgʻri parol, shikast, kesilish, tahrirlangan sarlavha; `transfer/transfer.test.ts`: Docker dubli bilan ikki panel oʻrtasida toʻliq koʻchirish (Postgres dump, Redis fayllari, volume, upload kodi, oʻzgaruvchilar, domen, cron, link), fayl va havola orqali, rollar va token yetib borishi.

### 5.17 Interfeys tillari

Oʻnta til (`packages/shared/src/constants.ts`: `LOCALES`, `LOCALE_INFO` — oʻz yozuvidagi nomi, alifbo, BCP 47 teg, inglizcha nomi).

- **Manba.** `web/src/i18n/uz.ts` (oʻzbek lotin) turni belgilaydi (`Messages`); `ru`, `en`, `kaa`, `ky`, `tg`, `kk`, `tk` — qoʻlda/tarjimon yozgan kataloglar, talab boʻlganda yuklanadi. Oʻzbek kirill (`uz-cyrl`) va yangi lotin (`uz-new`, 2026-yil oktabrdagi alifbo qonuni) `variants.ts`da lotin katalogdan bir marta hosil qilinadi.
- **Transliteratsiya** (`shared/src/transliterate.ts`, alohida kirish nuqtasi `@ploy/shared/transliterate`: brauzerda faqat kirill, yangi lotin, qoʻllanma yoki skillar sahifasi ochilganda yuklanadi, birinchi sahifaga kirmaydi; yangi lotin sana formati qoʻlda yozilgan, test uni oʻgirilgan lotin formatiga tengligini tekshiradi). Kirill: oʻ/gʻ/sh/ch/ya/yo/yu/ye, e → э (soʻz boshida va unlidan keyin, и dan keyin emas), ʼ → ъ (sʼh ajratgichi tashlanadi), -tsiya/-ksiya → -ция/-кция, yumshoq belgili va ц li oʻzlashmalar lugʻati. Yangi lotin: oʻ → ö, gʻ → ğ, sh → ş, ch → ç (ng va ʼ oʻzgarmaydi). Oʻzgarmaydi: `{oʻrin}`lar, kod (lekin backtickdagi oʻzbekcha interfeys yorligʻi tarjima qilinadi), havola manzillari, URL/fayl/yoʻl/e-pochta/flag/snake_case, brend va qisqartmalar (`KEEP`); IT soʻzlari kirillda rus IT yozuvida (`CYRILLIC_WORDS`: deploy → деплой). Qoʻshimchali soʻzlar (`Docker’ga`, `webhooklar`) ildiz + qoʻshimcha sifatida ajratiladi.
- **Format** (`web/src/i18n/format.ts`). Intl’da maʼlumoti yoʻq yoki brauzerlarda turlicha boʻlgan tillar uchun qoʻlda yozilgan paketlar: oy va hafta kunlari, sana tartibi, nisbiy vaqt (oʻtgan/kelasi, chiqish kelishigi bilan), son (boʻsh joy bilan guruhlash, vergul). Rus va ingliz — Intl.
- **Qoʻllanma** `guide/<til>.ts`; kirill va yangi lotin qoʻllanmasi lotindan, faqat matn maydonlari (`id`, `icon`, `type`, `tone`, `to` va kod bloklari oʻzgarmaydi).
- **Server.** Migratsiya 21: `users.locale` dagi CHECK olib tashlandi (tilni API tekshiradi, notanish qiymat standart tilga oʻqiladi — `localeOr`). Bildirishnomalar `notifications/messages.ts` (uz/ru/en) + `languages.ts` (beshta tarjima) + transliteratsiya. Skill metadatasida `title.<til>`/`summary.<til>` (2–3 harfli kod).
- **Test.** `web/src/i18n/catalogs.test.ts`: har til uz bilan bir xil kalitlar, `{oʻrin}`, havola, kod va qalin belgilash; har tarjima oʻz alifbosida; qoʻllanmalar tuzilishi va identifikatorlari bir xil; har til uchun sana/nisbiy vaqt/son. `shared/src/transliterate.test.ts`, `server/src/notifications/languages.test.ts` (10 tilda bildirishnoma, profil tilini saqlash, migratsiya).

### 5.18 Kubernetes

Klaster `servers` jadvalidagi `kind = 'kubernetes'` qator (migratsiya 30): yo joylashtirilgan `kubeconfig`
(shifrlangan), yo panel SSH orqali k3s oʻrnatgan mashina (`kube_install = 'k3s'`). Qolgan kod serverni Docker deb
bilmaydi: `connections.docker` klasterda `not_docker` bilan rad etadi, klaster ishlari `ctx.kube` orqali boradi.
kubectl ham, helm ham ishlatilmaydi: `kube/client.ts` API serverga toʻgʻridan-toʻgʻri gapiradi (server-side apply,
log oqimi, WebSocket exec).

- **Ulanish.** `kube/config.ts` kubeconfig’ni oʻqiydi va rad etadi: tashqi dastur (`exec`) bilan kiradigan, faylga
  ishora qiladigan, shu mashinaning oʻziga qaragan yoki bir kun ichida tugaydigan sertifikatli. k3s qatorida API’ga
  SSH tunnel (`KubeTunnel`, `ssh -W 127.0.0.1:6443`) orqali boriladi, 6443 port internetga ochilmaydi.
- **Bitta klaster, bitta panel** (`kube/owner.ts`). `torexploy` namespace’ida panelning va qatorning belgisi turadi.
  Har ulanishda va har 30 soniyada tekshiriladi: begona belgi boʻlsa, panel hech narsaga tegmaydi
  (`kube_other_panel`, `kube_in_use`). “Egallash” belgini ochiq almashtiradi.
- **k3s** (`kube/cluster.ts`). Oʻrnatishdan oldin mashina tekshiriladi (sudo, 1.7 GB xotira, systemd yoki openrc,
  WireGuard moduli, firewall, 80/443 portlar, unda Docker server ishlamasligi). Traefik oʻchiriladi, mashinalar
  orasidagi trafik WireGuard bilan shifrlanadi, versiya `PLOY_K3S_VERSION` bilan mahkamlanadi. Yangi mashina agent
  tokeni bilan qoʻshiladi, sirlar buyruq qatoriga tushmaydi; qoʻshilgach proksi podidan uning pod tarmogʻiga ping
  qilinadi, javob boʻlmasa mashina qaytarib chiqariladi.
- **Proksi** (`kube/proxy.ts`). Docker serverdagi bilan bir xil Caddy JSON (HTTP/3 va passiv health’siz) `torexploy`
  namespace’idagi ConfigMap’da turadi: yangi va oxirgi qabul qilingan konfiguratsiya. Caddy bitta replikali
  Deployment, sertifikatlari PVC’da (boʻlmasa emptyDir), tashqariga `LoadBalancer` servis (`externalTrafficPolicy:
  Local`). Ingress obyektlari ishlatilmaydi.
- **Ilova** (`kube/workloads.ts`). Loyiha uchun namespace (`ploy-<id>`) va uni boshqalardan ajratadigan
  NetworkPolicy; ilova uchun Deployment, Service, oʻzgaruvchilar uchun har deploy’da yangi oʻzgarmas Secret, registr
  logini uchun pull Secret, avtomatik koʻpaytirish yoqilsa HorizontalPodAutoscaler (CPU, limitning 70 %). Podlar
  `RuntimeDefault` seccomp bilan ishlaydi va mashinalarga yoyiladi. Toʻxtatish replikani 0 ga tushiradi, qayta ishga
  tushirish va rollback rolling update.
- **Image.** Image ilovasi yigʻish serverida tortilib, digest’i mahkamlanadi. Koddan yigʻilgan image klaster
  koʻrsatgan registrga yuboriladi (`DockerClient.pushImage`) va `repo@sha256:…` koʻrinishida joylashtiriladi;
  registr yoʻq boʻlsa yoki yigʻish serverining arxitekturasi klasterda boʻlmasa, deploy sababi bilan rad etiladi
  (`kube_registry_missing`, `kube_arch_mismatch`).
- **Kuzatish.** Reconciler har 15 soniyada klasterni koʻradi: yoʻqolgan Deployment qayta joylashtiriladi,
  crash-loop `crashed` boʻladi, egasiz qolgan obyektlar oʻchiriladi. Loglar, terminal va metrikalar (`kube/pods.ts`)
  podlardan olinadi; metrikalar uchun klasterda metrics API boʻlishi kerak.
- **Disklar** (`kube/disks.ts`, `kube/workloads.ts`). Ilovaning har bir volume’i `vol-…` nomli RWO
  `PersistentVolumeClaim`: standart `StorageClass` boʻlmasa deploy `no_storage_class` bilan rad etiladi, claim hech
  qachon qayta yozilmaydi va faqat maʼlumot bilan oʻchirish soʻralganda olib tashlanadi. Diskli podlar bir mashinaga
  yumshoq `podAffinity` bilan tortiladi, boʻsh diskni init konteyner ilova foydalanuvchisiga ochadi. Zaxira, tekshiruv,
  tiklash va eksport ilova podlariga tegmaydi: proksi image’idan qisqa muddatli yordamchi pod diskni ulab, `tar`
  oqimini exec orqali beradi yoki oladi.
- **Bazaga ulanish** (`deploy/env.ts`). Klaster ilovasi loyiha tarmogʻida emas: ulanish faqat tashqi porti ochiq
  servisga ruxsat etiladi (aks holda `service_private`) va manzil serverning tashqi IP’si bilan port boʻladi; ulanish
  turganda portni yopish `service_linked` bilan rad etiladi.
- **Cron** (`jobs/cron.ts`). Klasterda vazifa ilovaning ishlab turgan podi ichida `pods.run` bilan bajariladi.
- **Sertifikatlar** (`kube/cluster.ts`). k3s qatorida panel bosh mashinadagi k3s’ni SSH orqali, qoʻshilgan
  mashinalardagi `k3s-agent`ni esa oʻsha mashinada ishga tushadigan imtiyozli pod (`nsenter`) orqali qayta ishga
  tushiradi; qachon qilingani node’ning `ploy.agent-started` annotatsiyasida turadi.
- **Cheklovlar** (ataylab): bazalar, Compose, shablonlar, zaxira server va host shell klasterda rad etiladi
  (sabab `kubernetes`); HTTP/3 yoʻq; registrga yuborilgan teglar oʻchirilmaydi.

Birlik testlari `kube/fake.fixture.ts` dagi oʻrinbosar API server bilan ishlaydi. Haqiqiy klasterni
`scripts/live/kube.ts` sinaydi (8.1).

## 6. Xavfsizlik

| Xavf | Chora |
|---|---|
| Parol | scrypt (N=2^15), per-user salt, constant-time taqqoslash |
| Sessiya | 32B token, DB'da faqat SHA-256; `httpOnly`, `SameSite=Lax`, HTTPS'da `Secure` |
| CSRF | Mutatsiyalarda `Origin` tekshiruvi + `X-Ploy-Request` header (cross-site formdan yuborib bo'lmaydi) |
| Brute-force | IP + email bo'yicha token bucket, audit log |
| 2FA | TOTP (RFC 6238) + bir martalik recovery kodlar; kodlar DB'da scrypt ostida (har biriga alohida salt), ochiq yoki tez hash ko'rinishida saqlanmaydi |
| Passkey | WebAuthn, tashqi kutubxonasiz (`lib/webauthn.ts`): origin, challenge, RP ID, foydalanuvchi tasdigʻi (UV) va imzo tekshiriladi; hisoblagich orqaga qaytsa (klon) kirish rad etiladi. Batafsil: 6.1 |
| Egasini qayta tasdiqlash | Kirish yoʻlini oʻzgartiradigan amallar (yangi parol, passkey qoʻshish, 2FA'ni oʻchirish) parol soʻraydi. Parol oʻrniga hisobga bogʻlangan GitHub hisobi yoki passkey bilan tasdiqlash mumkin: faqat shu sessiyaga, 10 daqiqaga, faqat xotirada. Batafsil: 6.2 |
| Sirlar | AES-256-GCM, HKDF bilan ajratilgan sub-key'lar, master key `data/secret.key` (0600) |
| Webhook | `X-Hub-Signature-256` HMAC, constant-time |
| PR preview | Fork'dan kelgan PR'lar joylashtirilmaydi (begona kod sirlarni olmaydi); preview o'zgaruvchilari shifrlangan; branch nomi va commit SHA tekshiriladi |
| RBAC | Har bir resurs `team_id` bilan bog'langan; har bir handler rolni tekshiradi |
| Konteyner | `no-new-privileges`, `cap-drop ALL` + minimal allowlist, PID/CPU/RAM limitlar, loyiha tarmog'i izolyatsiyasi, docker.sock hech qachon mount qilinmaydi |
| Env | Sirlar `ps` ro'yxatida ko'rinmaydi (Engine API body orqali uzatiladi), UI'da maskalanadi, loglarda redact qilinadi |
| SSH | Har bir server uchun alohida kalit (panel yaratgan ed25519 yoki operator bergan, parolsiz holga keltirilgan), shifrlangan; parol faqat bitta sessiyada kalitni `authorized_keys` ga yozish uchun ishlatiladi, `SSH_ASKPASS` orqali uzatiladi va hech qayerda saqlanmaydi; host key TOFU + fingerprint saqlanadi |
| HTTP | CSP, HSTS (HTTPS'da), `frame-ancestors 'none'`, `nosniff` |
| Terminal | Upgrade'dan oldin sessiya + `Origin` + `developer` roli; konteyner server tomonida tanlanadi; audit, sessiya cheklovi, harakatsizlik taymauti |
| Yuklangan arxiv | Yoʻllar tekshiriladi, symlink va `.git` ochilmaydi: git sozlamasi panel serverida dastur ishga tushira oladi |
| Compose | Host darajasidagi imkoniyatlar faqat admin ruxsati bilan; 80/443 taqiqlangan; konteynerlar label orqali ajratiladi |
| Domen yo'llari | Begona jamoa hostiga yo'l qo'shib bo'lmaydi (host bitta jamoaga tegishli) |
| S3 | Kalitlar shifrlanadi; manzil saqlanishidan oldin yozib/o'chirib tekshiriladi; SigV4 AWS namunasi bilan tekshirilgan |
| Registrlar | Faqat admin boshqaradi; parol shifrlangan, API'da qaytarilmaydi; saqlashdan oldin `POST /auth` bilan tekshiriladi; CLI config har deploy uchun alohida (0600) va keyin o'chiriladi |
| Bildirishnomalar | Kanallarni faqat admin boshqaradi; manzil/token shifrlanadi; Discord/Slack uchun faqat rasmiy hostlar; webhook HMAC (`X-Ploy-Signature`), redirect'lar ta'qiqlangan, 10 s taymaut |
| Oʻz-oʻzini yangilash | Instansiya admini va u boshqaradigan jamoaning admin/egalari qoʻllaydi (boshqa jamoaning egasi emas); repo/branch/image muhitdan, commit tekshiruv natijasidan (soʻrovdan emas); updater DB va sirlarsiz; health boʻlmasa eski versiya qaytariladi |

### 6.1 Passkey (WebAuthn)

Passkey bilan kirish parol va TOTP oʻrnini bosadi: qurilma egasini oʻzi tasdiqlaydi (barmoq izi, yuz yoki PIN), shuning
uchun bu bitta qadamda ikki omil. Parol zaxira yoʻl sifatida qoladi.

- **Qayerda ishlaydi.** Passkey xostga bogʻlanadi (`rp_id`). `passkeyScope` (`http/routes/passkeys.ts`) soʻrov kelgan
  manzilni panelning ishonchli manzili bilan solishtiradi: `PLOY_PUBLIC_URL` yoki `https://<panel domeni>`. IP manzil,
  oddiy HTTP yoki boshqa xost boʻlsa, sababi bilan rad etiladi (`no_domain`, `insecure`, `other_origin`) va panel "qayerda
  ochish kerak"ligini aytadi. `localhost` faqat production'dan tashqarida ruxsat etiladi. Ishonchli origin hech qachon
  soʻrovning oʻzidan olinmaydi: oʻxshash saytda berilgan javob origin tekshiruvidan oʻtmaydi. Panel domeni oʻzgarsa, eski
  passkey'lar ishlamaydi va roʻyxatda "boshqa domen uchun" deb koʻrinadi.
- **Marosimlar.** Har biri ikki soʻrov: birinchisi yangi challenge bilan chipta beradi, ikkinchisi brauzer javobini shu
  chipta ostida qaytaradi. Chipta 5 daqiqa yashaydi, bir marta ishlaydi (javob notoʻgʻri boʻlsa ham sarflanadi) va
  originni hamda (roʻyxatdan oʻtkazishda) foydalanuvchini eslab qoladi. Chiptalar xotirada, soni chegaralangan.
- **Roʻyxatdan oʻtkazish** (`POST /api/me/passkeys/options`, `POST /api/me/passkeys`): faqat brauzer sessiyasidan (API
  token bilan emas) va parol tasdiqlangandan keyin, aks holda oʻgʻirlangan sessiya parol oʻzgargandan keyin ham qoladigan
  kirish yoʻlini qoʻshib qoʻyardi. Kalit "discoverable" (`residentKey: required`), UV majburiy, attestation `none`:
  attestation bayonoti baholanmaydi, chunki panelda autentifikator modeli boʻyicha siyosat yoʻq. Qabul qilinadigan
  algoritmlar: ES256 (P-256), RS256 (kamida 2048 bit), EdDSA (Ed25519). Bitta hisobda koʻpi bilan 10 ta.
- **Kirish** (`POST /api/auth/passkey/options`, `POST /api/auth/passkey`): email soʻralmaydi, credential oʻzi kimniki
  ekanini aytadi (`userHandle` = foydalanuvchi id'si). Imzo `authenticatorData || SHA-256(clientDataJSON)` ustidan
  tekshiriladi. Qurilmaga bogʻlangan kalitda hisoblagich oʻsishi shart; sinxronlanadigan passkey'larda u nolda turadi.
  Bu endpointlar sessiyasiz, shuning uchun `X-Ploy-Request` va `Origin` shu yerda alohida tekshiriladi (login CSRF).
  Har bir rad etish audit jurnaliga sababi bilan yoziladi.
- **Saqlash.** `passkeys` jadvali: credential id, ochiq kalit (JWK), algoritm, hisoblagich, transportlar, AAGUID,
  `rp_id`, sinxronlanish bayroqlari, nom. Maxfiy kalit hech qachon serverga kelmaydi.
- **Brauzer tomoni** (`web/src/lib/passkey.ts`): javoblar `toJSON()`siz, qoʻlda base64url qilinadi (parol menejeri
  kengaytmalari `navigator.credentials`ni almashtiradi). Login sahifasida tugma va email maydonining avtomatik
  toʻldirishi (conditional mediation) bor; kutib turgan soʻrov challenge eskirmasidan yangilanadi.

### 6.2 Egasini qayta tasdiqlash (step-up)

Kirish yoʻlini oʻzgartiradigan amallar (`POST /api/me/password`, `POST /api/me/passkeys/options`,
`POST /api/me/2fa/disable`) parol soʻraydi: oʻgʻirlangan sessiyaning oʻzi hisobni egallashga yetmasligi kerak. Parolini
unutgan, lekin panelga kirib turgan egasi (masalan, GitHub orqali) uchun parol oʻrnini bosadigan tasdiq bor.

- **Darvoza.** `confirmOwner` (`http/stepup.ts`) uchta holatdan birini qaytaradi: sessiyada amaldagi ruxsat boʻlsa uning
  usuli (`github` yoki `passkey`), aks holda parol tekshiriladi; hisobda parol boʻlmasa soʻraladigan narsa yoʻq (`none`).
  Parol ham, ruxsat ham boʻlmasa `invalid_credentials`. 2FA'ni oʻchirishda TOTP kodi baribir soʻraladi.
- **Ruxsat** (`StepUps`): sessiya id'siga bogʻlanadi, 10 daqiqa yashaydi va faqat xotirada turadi (qayta ishga tushish
  uni unutadi, bu egasiga yana bitta tasdiq turadi). API token sessiya emas, shuning uchun ruxsat ololmaydi. Parol
  almashgach va chiqishda ruxsat oʻchiriladi; `DELETE /api/me/step-up` uni muddatidan oldin bekor qiladi.
  `GET /api/me/step-up` holatni va shu hisobda qaysi usullar borligini aytadi (UI havolani shunga qarab koʻrsatadi).
- **GitHub bilan** (`POST /api/me/step-up/github`, soʻng `GET /api/auth/github/callback`): faqat brauzer sessiyasidan
  va hisobga GitHub identity bogʻlangan boʻlsa. Javob GitHub'dagi manzil, brauzer oʻsha yerga oʻtadi. OAuth `state`
  sessiya id'sini va maqsadni olib yuradi. Callback aynan oʻsha sessiyada qaytishi va GitHub profili aynan bogʻlangan
  identity boʻlishi shart; boshqa GitHub hisobi `mismatch` bilan rad etiladi. Bu yoʻl hech qachon yangi sessiya ochmaydi
  va hech narsani bogʻlamaydi, faqat ruxsat beradi. Natija
  `/settings/security?confirm=<ok|mismatch|failed|expired>&then=<maqsad>` manziliga qaytadi: sahifa natijani aytadi,
  egasi toʻxtagan joyni (passkey qoʻshish yoki 2FA dialogi) qayta ochadi va manzilni tozalaydi.
- **Oʻgʻirlangan sessiyani egasining oʻzi tasdiqlab bermasligi uchun** ikki shart bor. Birinchisi, tasdiq havola bilan
  emas, yozuv soʻrovi (POST) bilan boshlanadi: unga CSRF himoyasi (`X-Ploy-Request`, `Origin`) taalluqli, demak egasiga
  manzil yuborib, uning brauzerida tasdiqni boshlatib boʻlmaydi. Ikkinchisi, tasdiq uni boshlagan brauzerda tugashi
  shart: boshlagan brauzerga bir martalik qiymat `ploy_confirm` cookie'sida beriladi (`HttpOnly`, `SameSite=Lax`, faqat
  `/api/auth/github` yoʻlida, 15 daqiqa), `state` esa uning SHA-256'ini eslab qoladi. Sessiyaning oʻzi buni ayta
  olmaydi: nusxalangan sessiya cookie'si ikki brauzerda bitta sessiya, uni nusxalagan kishi tasdiqni boshlab, GitHub
  manzilini egasiga yuborishi mumkin edi.
- **Passkey bilan** (`POST /api/me/step-up/passkey/options`, `POST /api/me/step-up/passkey`): `allowCredentials`
  hisobning shu domendagi passkey'lari. Javob kirishdagi tekshiruvdan oʻtadi (`checkAssertion`: origin, challenge, UV,
  imzo, hisoblagich), lekin faqat shu foydalanuvchining passkey'i qabul qilinadi. Chipta turi `confirm`: kirish yoki
  roʻyxatdan oʻtkazish chiptasi bilan almashtirib boʻlmaydi.
- **Audit.** `user.identity_confirmed` va `user.identity_confirmation_failed` (sababi bilan); parol shu yoʻl bilan
  almashsa `user.password_changed` yozuvida `confirmedBy` turadi.
- **Xavf modeli.** GitHub hisobi yoki passkey egasi baribir panelga toʻliq kira oladi, shuning uchun bu yangi imtiyoz
  emas. Oʻgʻirlangan sessiya cookie'sining oʻzi esa avvalgidek yetarli emas: unga qoʻshimcha GitHub hisobi yoki
  qurilmaning oʻzi kerak. Panelga umuman kira olmaydigan egasi uchun serverda `cli.ts reset-password` qoladi.

## 7. Realtime va observability

- `EventBus` → `/api/events` (team bo'yicha SSE): deployment, ilova, servis va server holatlari.
- Build log: avval fayldan replay, keyin live tail. Kech ulangan mijoz ham to'liq logni ko'radi.
- Runtime log: Docker logs `follow` stream → SSE.
- Metrikalar: host (CPU/RAM/disk/load) va ilova (CPU/RAM/network) har 15 soniyada; grafiklar time-bucket bo'yicha agregatsiya qilinadi; retention sozlanadi. Har bir oʻlchov 7 soat saqlanadi, undan eskilari 12 daqiqalik oʻrtachaga aylantiriladi (`MetricStore.compact`): 24 soatlik va 7 kunlik grafik boʻlaklari shunga karrali, shuning uchun grafiklar oʻzgarmaydi. Tozalash har bir egaga alohida, bir kunlik boʻlaklarda va soʻrovlarga yoʻl berib ishlaydi.
- `/api/health` (liveness), `/api/health/ready` (DB + Docker + proxy).
- Jamoa bo'yicha ro'yxatlar: `GET /api/deployments` (keyset kursor, `?status=` — holat yoki `active` =
  navbatda/build/deploy) va `GET /api/cron` (loyiha → ilova → nom tartibida, server nomi bilan).

### 7.1 Bildirishnomalar

Deployer, reconciler, backup va server monitoringi faqat "nima bo'ldi"ni xabar qiladi (`deploymentFinished`,
`appCrashed`, `backupFailed`, `serverOffline`). `Notifier` shu hodisaga obuna bo'lgan yoqilgan kanallarni topadi,
xabarni kanal tilida (uz/ru/en) va formatida (Telegram HTML, Discord/Slack markdown, JSON) yaratadi va fonda
yuboradi. Yetkazish asosiy amalni hech qachon to'xtatmaydi; oxirgi natija kanalda saqlanadi va sozlamalarda
ko'rinadi. Takrorlanuvchi signallar (crash-loop, uzilib-ulanayotgan server) 30 daqiqada bir marta yuboriladi.
O'z-o'zini tiklash (reconciler restart) muvaffaqiyati xabar qilinmaydi, xatosi qilinadi.

Server resurslari (`metrics/alerts.ts`, har 5 daqiqada, hodisa `server.resources`): saqlangan oʻlchovlardan oʻqiladi.
Disk bashorati eng kichik kvadratlar toʻgʻri chizigʻi, 7 kunlik soatlik nuqtalar boʻyicha; tarix ikkiga boʻlinib,
sekinroq oʻsgan yarmi olinadi, shuning uchun bitta katta build yolgʻon ogohlantirish bermaydi. Bir kundan kam tarixda
bashorat qilinmaydi. Yuborilganlari `settings` dagi `metrics.alerts_sent` da: panel qayta ishga tushsa takrorlanmaydi.

### 7.2 Zaxira nusxalar va S3

Zaxira nusxa avval serverga yoziladi, so'ng servisga tanlangan S3 manziliga oqim bilan yuklanadi (AWS S3,
Cloudflare R2, Backblaze B2, MinIO, SeaweedFS). Yuklash muvaffaqiyatsiz bo'lsa, nusxa serverda qoladi, ogohlantirish
yoziladi va bildirishnoma yuboriladi. Saqlash muddati tugagan nusxalar ikkala joydan o'chiriladi. Server nusxasi
yo'qolgan bo'lsa, yuklab olish va tiklash S3'dan ishlaydi.

Tiklash tekshiruvi (`ServiceManager.checkBackup`): jadval boʻyicha olingan nusxa haftada bir marta oʻsha image’dan
yaratilgan vaqtinchalik konteynerga (`NetworkMode: none`, oʻzining vaqtinchalik diski, bitta yadro, past ustuvorlik) tiklanadi va
undan qayta dump olinadi: ayrim engine’lar faylning yarmini oʻqib ham “muvaffaqiyatli” deydi, shuning uchun hajm
solishtiriladi. Tekshiruvlar navbat bilan ishlaydi; keyingi muddat `services.backup_check_due` da (muvaffaqiyatdan keyin
7 kun, xatodan keyin 1 kun).

Panelning oʻz nusxasi (`jobs/panel-backup.ts`, har kecha 03:00, instance soat mintaqasida): bazadan `VACUUM INTO`
alohida worker thread’da olinadi, shuning uchun panel soʻrovlarga javob berishdan toʻxtamaydi. Metrikalar tashlab
yuboriladi, qolgani `secret.key` bilan shifrlangan `.torexploy` arxiviga (5.16) yoziladi: serverda 7 ta, tanlangan S3
manzilida 30 ta. S3 dagi papka nomi kalitning qisqa hash’i, shuning uchun bitta bucket’dan bir necha panel foydalana
oladi. `cli.ts restore` faylni yonidagi `restore/` papkasiga ochadi va tekshiradi, almashtirish esa keyingi ishga
tushishda, baza ochilmasdan oldin bajariladi (`applyRestore`): baza eng oxirida koʻchadi, yarmida uzilgan tiklash
keyingi safar davom etadi. Oldingi baza va kalit `before-restore-…` papkasida saqlanadi. S3 da bazaning yonida
`files/` papkasi turadi: joriy kod arxivlari va S3 ga oʻzi nusxalanmaydigan har bir servis va diskning oxirgi nusxasi.
Fayl nomlari takrorlanmaydi, shuning uchun har biri bir marta yuboriladi, keraksizi oʻchiriladi. Tiklangan panel
`fetch-files` belgisini koʻrib, yetishmaganlarini olib keladi.

Redis faqat ishga tushayotganda nusxani oʻqiydi. Shuning uchun tiklash (`services/catalog.ts`) nusxani
`redis-check-rdb` bilan tekshiradi, undan yangi `appendonlydir` yasaydi, AOF oʻchirilgan paytda eskisi bilan
almashtiradi va konteynerni qayta ishga tushiradi (`BackupSpec.restart`).

**MinIO** (`FilesBackupSpec`) fayllarni joyida oʻzgartirmaydi, har safar yangisini yozib almashtiradi. Shuning uchun
nusxa ikki qadamda olinadi: konteyner muzlatiladi (`docker pause`) va yordamchi konteyner barcha fayllarga hard link
ochadi, keyin MinIO ishlayveradi, link’lar esa oʻqib boʻlinadi. Toʻxtash fayllar soniga bogʻliq (million faylga
taxminan bir daqiqa), hajmiga emas; 5 daqiqadan oshsa, nusxa xato bilan tugaydi. Tiklashda arxiv disk yoniga ochiladi,
MinIO faqat nomlar almashtirilayotganda toʻxtaydi va yangi fayllarda ishga tushmasa, eskilari qaytariladi. Muzlatilgani
`settings` da belgilanadi (`frozen:<konteyner>`): panel shu lahzada toʻxtasa, reconciler konteynerni davom ettiradi.

**ClickHouse** oʻzining `BACKUP ALL` / `RESTORE ALL` buyruqlari bilan ishlaydi (jadvallar, view’lar, foydalanuvchilar;
`system` jurnallari kirmaydi). Nusxa avval maʼlumot yonidagi diskka yoziladi, joy yetmasa boshlanmaydi. Tiklashda
mavjud bazalar oʻchirilmaydi, `ploy_old_<vaqt>_` nomi bilan chetga olinadi: tiklash yiqilsa oʻz nomiga qaytadi,
muvaffaqiyatli boʻlsa oʻchiriladi. Server yarmida oʻchib qolsa ham eski maʼlumot shu nom ostida turadi.

### 7.2.1 Oʻlgan serverdan koʻchish

`servers/failover.ts`, har 30 soniyada, faqat zaxira serveri (`servers.standby_server_id`) tanlangan serverlar uchun.
Server oʻlgan deyilishi uchun `PLOY_FAILOVER_MINUTES` davomida uzluksiz uchta shart bajariladi: panel unga ulana
olmaydi; SSH porti salomlashmaydi (muzlab qolgan mashina ulanishni qabul qilib, jim turishi mumkin); zaxira serverdan
qaralganda ham 80-port javob bermaydi. Bittasi yetarli emas: bu yoʻldagi uzilish boʻlishi mumkin.

- **Reja** (`planMoves`): bir-birini ishlatadigan ilova va servislar (link yoki `slug:port` yozilgan oʻzgaruvchi) bitta
  guruh. Guruhdagi bitta narsa koʻcha olmasa, guruh joyida qoladi: aks holda server qaytganda ilova bir joyda, bazasi
  boshqa joyda boʻlardi. Reja `moves` jadvalida (migratsiya 27).
- **Bajarish:** servislar va disklar zaxira serverda **yangi** volume’larda tayyorlanadi, asl yozuvlarga tegilmaydi.
  Hammasi tayyor boʻlsa, bitta tranzaksiya `server_id` ni almashtiradi va deploy navbatga qoʻyiladi. Panel yarmida
  toʻxtasa, guruh boshidan boshlanadi. Uchinchi urinish oxirgisidan oldingi nusxani oladi. Server bungacha qaytsa,
  koʻchish bekor boʻladi: undagi maʼlumot har qanday nusxadan yangi.
- **DNS** (`domains/dns.ts`, `domains/cloudflare.ts`): xuddi shu tranzaksiya koʻchgan ilovaning oʻz domenlariga oʻlgan
  serverning manzilini yozib qoʻyadi (`domains.moved_from`, migratsiya 28). `DnsSwitch.follow` shu jamoaning Cloudflare
  hisobi bilan yozuvni yangi manzilga oʻtkazadi va belgini oʻchiradi; Cloudflare javob bermasa, 5 daqiqadan keyin qayta
  urinadi. Faqat eski manzilga qaragan yozuv oʻzgaradi. CNAME yoki wildcard’ga tayangan domenga alohida yozuv bitta
  `batch` soʻrovida ochiladi. Token saqlashdan oldin boʻsh yozuv yuborib sinaladi: huquq boʻlmasa 403, boʻlsa 400 keladi
  va hech narsa yaratilmaydi. Panel oʻrnini boshqa mashina egallasa, uning domeni ham shu yoʻl bilan oʻtadi.
- **Server keyin qaytsa,** reconciler koʻchganlarning konteynerlarini “yetim” deb olib tashlaydi, volume’larga tegmaydi.

### 7.2.2 Zaxira panel

`servers/standby.ts`. Panel turgan serverning zaxira serverida xuddi shu image’dan `ploy-control` konteyneri turadi,
lekin `standby.json` belgisi tufayli faqat kutadi. Asosiy panel unga Docker tunneli orqali (`putArchive`) kalitni,
bazaning shifrlangan nusxasini (5 daqiqada bir), `files/` dagi fayllarni va har daqiqa hayot belgisini yuboradi.
Zaxira panel belgi toʻxtasa, asosiy mashinaning 22, 80, 443 va 3000 portlari javob bermasa va oʻzida internet boʻlsa,
`PLOY_FAILOVER_MINUTES` dan keyin nusxani `applyRestore` bilan joyiga qoʻyadi. Bazada zaxira server `local` ga, eski
mashina esa zaxirasi shu server boʻlgan, oʻchiq `ssh` serverga aylanadi: undagi ilovalarni 7.2.1 qayta kutmasdan koʻchiradi.

**Ikki panel bitta serverni boshqarmasligi kerak:** har biri boshqasi ishga tushirganini oʻchirardi. Shuning uchun yangi
panel yetib borgan har bir serverda `ploy-replaced-<installation>` volume’ini qoldiradi. `installation` bazada emas,
faylda turadi, shuning uchun nusxadan boshqa joyda tiklangan panel oʻzini almashtirilgan deb oʻylamaydi. Belgi
umumiy kalit bilan imzolangan (HMAC): serverning root’i soxta belgi bilan panelni toʻxtata olmaydi va kalitini kirita
olmaydi. Oʻzining belgisini koʻrgan panel `retired.json` yozadi, yangi panelning ochiq kalitini oʻz mashinasining
`authorized_keys` fayliga qoʻshadi va toʻxtaydi.

Ochiq cheklov: ikkala mashina ham tirik, lekin bir-birini koʻrmasa (tarmoq boʻlinishi), aloqa tiklanguncha ikkala
panel ham ishlaydi.

### 7.2.3 PostgreSQL’ning jonli nusxasi

`services/live-copy.ts`, har 15 soniyada, `services.live_copy` yoqilgan bazalar uchun (jadval `live_copies`, migratsiya
29). Bu PostgreSQL’ning oʻz oqimli replikatsiyasi. Nusxa bazaning serveriga tanlangan zaxira serverda turadi.

- **Yoʻl** (`Relay`): asl konteynerdagi `nc` ↔ panel ↔ nusxa konteyneridagi `nc -l`, ikkalasi `docker exec` orqali.
  Rasmiy image oʻz ichidan kelgan replikatsiyaga ruxsat beradi, shuning uchun asl bazaga restart ham, ochiq port ham
  kerak emas. Nusxa konteynerida tarmoq yoʻq (`NetworkMode: none`).
- **Birinchi nusxa:** slot (`ploy_live_copy`) ochiladi, `pg_basebackup` yordamchi konteynerda ishlaydi, soʻng
  `ploy-live-<id>` ergashadi. Nusxaga xos sozlamalar buyruq qatorida turadi, konfiguratsiya fayllari esa asl
  bazaniki: oʻzgarsa, qayta yuboriladi. `hot_standby` oʻchiq, aks holda aslida `max_connections` oshirilsa nusxa toʻxtardi.
- **Disk toʻlmasligi:** `max_slot_wal_keep_size` cheklanmagan boʻlsa, boʻsh diskning choragiga qoʻyiladi. Slot
  yoʻqolsa (`wal_status = lost`), nusxa boshidan olinadi.
- **Nusxa qachon oʻchiriladi:** faqat egasi oʻchirsa yoki ishlab turgan baza aynan oʻsha baza boʻlsa
  (`system_identifier` bir xil). Serveri `ready` boʻlmagan bazaning nusxasiga umuman tegilmaydi: falokatdan keyin u
  yagona maʼlumot boʻlishi mumkin.
- **Koʻchishda** (7.2.1): server oʻlishidan oldingi 10 daqiqa ichida yetib olgan nusxa `pg_ctl promote` bilan mustaqil
  bazaga aylanadi va servis konteyneri shu volume’da ishga tushadi. Bunga “Bazalar va disklar ham koʻchsin” ruxsati
  kerak emas. Eskiroq nusxa va zaxiradan yangirogʻi olinadi, uchinchi urinish zaxirani oladi.

Replikatsiya asinxron: tasdiqlangan, lekin hali yuborilmagan oxirgi yozuvlar yoʻqolishi mumkin.

### 7.3 Xato sabablari va lokalizatsiya

Server, deploy va servis xatolari ikki shaklda saqlanadi: barqaror **sabab kodi** (`status_reason`, `error_code`;
masalan `ssh_auth`, `health_timeout`, `oom`) va inglizcha texnik xabar. Panel kodni joriy tilga tarjima qiladi,
texnik xabar esa "Texnik tafsilotlar" ichida koʻrinadi. Shu tufayli interfeys toʻliq oʻzbekcha boʻlib qoladi,
diagnostika esa yoʻqolmaydi.

### 7.4 Chidamlilik va ochiq cheklovlar

- **Panel toʻxtasa, ilovalar toʻxtamaydi.** Konteynerlar va Caddy har bir serverda mustaqil ishlaydi; panel faqat
  boshqaradi. Jonli sinovda panel qayta ishga tushganda ham, uning mashinasi butunlay yoʻqolganda ham boshqa
  serverlardagi ilovalar uzilmadi.
- **Bir vaqtda bitta panel ishlaydi.** SQLite bitta fayl, bitta yozuvchi. Zaxira server tanlansa, uning oʻrnini ikkinchi
  panel egallaydi (7.2.2), oxirgi 5 daqiqadagi oʻzgarishlar yoʻqolishi mumkin. Tanlanmasa, nusxadan tiklash bor (7.2).
  Shu vaqt ichida deploy va cron ishlamaydi.
- **Koʻchish uzilishsiz emas.** Nusxalar (`replicas`) bitta serverda turadi. Server oʻlsa, ilovalar bir necha daqiqadan
  keyin zaxira serverda ishga tushadi (7.2.1), bazalar oxirgi nusxa holatida, jonli nusxali PostgreSQL esa
  oxirgi soniyalar holatida (7.2.3). Cloudflare ulanmagan boʻlsa, oʻz domenlarining DNS yozuvini egasi almashtiradi.
  Bir soniya ham toʻxtamaydigan baza kerak boʻlsa, boshqariladigan tashqi baza ishlating.
- **Docker soketi serverdagi root huquqi demakdir.** Panelni egallagan odam unga ulangan barcha serverlarni egallaydi.
  Bu shunday panellarning hammasiga xos, kamaytirish yoʻllari: panelni ilovalarsiz alohida kichik serverga qoʻying,
  ilovalarni SSH serverlarda ishlating, 2FA yoki passkey yoqing, panelga faqat HTTPS domen orqali kiring.
- **Mustaqil audit oʻtkazilmagan.** Har push’da CodeQL va testlar, har kecha image skaneri ishlaydi (`scan.yml`);
  bular tashqi auditning oʻrnini bosmaydi.

## 8. UX tamoyillari

- Tuzilma Dokploy'nikiga mos: chap panelda ikki guruh bor.
  - **Asosiy:** Loyihalar, Joylashtirishlar, Monitoring, Rejalashtirilgan vazifalar, Docker, Proksi.
  - **Sozlamalar:** Veb-server, Serverlar, Profil, Xavfsizlik, Jamoa, Git, Registrlar, DNS, S3 manzillar, Bildirishnomalar, API tokenlar, Audit.
  - Panel ikonkalar qatoriga yigʻiladi; tanlov `localStorage`da saqlanadi.
- Har bir sahifa bitta shablonda (`components/Frame.tsx`: `Frame`, `Card`, `SaveFooter`): och kulrang fon ustida sarlavha (belgi, nom, qisqa tavsif, asosiy amallar), pastida oq kartalar. Sahifani oʻrab turuvchi ramka yoʻq: ekrandagi har bir chegara bitta kartani bildiradi.
  - Ilova, baza, server va joylashtirish sahifalari bir xil sarlavha bilan boshlanadi: belgi, nom, holat (yorliq koʻrinishida), manba va server; pastida tagiga chizilgan tablar.
  - Har bir sozlamalar kartasi faqat oʻz maydonlarini saqlaydi, shuning uchun kartalar bir-birining oʻzgarishini bosib ketmaydi (`pages/app/appForm.ts`).
  - Saqlash paneli karta ostida faqat biror narsa oʻzgarganda paydo boʻladi ("Bekor qilish" va "Saqlash"). Oʻzgartirilmagan sozlamalar sahifasida tugmalar ustuni turmaydi.
  - Kam kerak boʻladigan narsalar yashirin turadi va soʻralganda ochiladi: oʻrnatilmagan yigʻuvchilar, yigʻishning qoʻshimcha maydonlari, yuklash uchun `curl` namunasi.
  - Karta ichidagi faktlar (holat, versiya, protsessor, xotira) chegarasiz yumshoq plitkalarda; karta ichida karta chizilmaydi.
- Loyiha sahifasida ilovalar, compose steklar va bazalar bitta panjarada koʻrinadi.
  - Qidiruv va tur boʻyicha filtr bor.
  - Bir nechtasini belgilab, bir yoʻla joylashtirish, ishga tushirish yoki toʻxtatish mumkin.
  - Barcha yaratish amallari bitta "Yaratish" menyusida.
- Ilova tablari: Umumiy, Oʻzgaruvchilar, Domenlar, PR preview, Joylashtirishlar, Loglar, Monitoring, Cron vazifalar, Kengaytirilgan.
  - "Umumiy" tabida joylashtirish kartasi (joylashtirish va uning menyusida keshsiz yigʻish, qayta yuklash, toʻxtatish, terminal, avtomatik deploy), manba (GitHub, Git, Docker yoki fayl yuklash) va yigʻish usuli bor.
  - Joylashtirishlar roʻyxatida har bir qator bitta gap kabi oʻqiladi: natija belgisi, sarlavha, soʻng holat, raqam, branch va commit, muallif, davomiyligi. Navbatda kutish va yigʻish vaqti faqat joylashtirish sahifasida koʻrinadi.
  - "Kengaytirilgan" tabida ishga tushirish buyrugʻi, port va replikalar, resurslar, sogʻliq tekshiruvi, strategiya va disklar bor.
  - Terminal dialog oynada ochiladi.
  - Eski manzillar (`/overview`, `/settings`, `/variables` va boshqalar) yangi tablarga yoʻnaltiriladi.
- Baza tablari: Umumiy (ichki va tashqi ulanish, kirish maʼlumotlari), Loglar, Monitoring, Zaxira nusxalar, Kengaytirilgan.
- Log koʻruvchisi (`components/LogViewer.tsx`) hamma joyda bitta: virtualizatsiya, ANSI ranglar, qidiruv (moslik
  ajratib koʻrsatiladi), daraja boʻyicha filtr (`lib/logLevel.ts`: matndagi soʻzlar va HTTP status kodlaridan
  taxminiy daraja), vaqt belgilari, pauza (yangi qatorlar sanaladi), nusxalash, `.txt` yuklab olish, oʻrash,
  toʻliq ekran (Esc bilan chiqiladi), oxirini kuzatish. Jonli loglarda qatorlar soni (`tail`, 100…5000 yoki
  hammasi) va vaqt oraligʻi (`since`, soniya) serverga `logWindow` orqali beriladi; replika va compose servis
  boʻyicha filtr ham bor.
- Ranglar shadcn'ning zinc palitrasida: fon (`--bg`) och kulrang yoki qora, kartalar (`--surface`) undan bir pogʻona yorugʻroq. Asosiy tugma siyoh rangida (yorugʻ temada qora, qorongʻida oq). Rang faqat holat uchun ishlatiladi: yashil, sariq va qizil.
- Tezlik: route-level splitting, `staleTime`, skeleton (layout shift yo'q), optimistik mutatsiyalar.
- Klaviatura: ⌘K command palette, ko'rinadigan fokus halqalari, to'liq tab-navigatsiya, `Esc` bilan yopish.
- Accessibility: semantik HTML, ARIA faqat kerak joyda, WCAG AA kontrast (ikkala temada), `prefers-reduced-motion`.
- Til va tema: profilda saqlanadi (barcha qurilmalarda sinxron) + `localStorage` (login sahifasida ham).
  Tema sahifa chizilishidan oldin qo'llanadi, shuning uchun miltillash bo'lmaydi.
- Vaqt zonasi instansiya sozlamasi (`settings.platform.timezone`; birinchi ishga tushishda `PLOY_TIMEZONE`dan
  yoziladi, keyin faqat Sozlamalar'dan oʻzgaradi). Bootstrap uni `serverTime` bilan birga beradi, panel barcha
  sanalarni shu zonada chizadi. Server tomonida u ikki joyga boradi. Birinchisi — platforma yaratadigan har bir
  konteyner (ilova, cron ishi, compose servisi, baza, shablon) `TZ` oladi: foydalanuvchining oʻz `TZ`si ustun,
  ishlab turgan konteyner yangi zonani keyingi deploy yoki qayta yaratishda oladi. Ikkinchisi — cron va zaxira
  jadvallari (`lib/cron.ts`) zonaning devor soatida hisoblanadi, har tekshiruvda sozlamadan oʻqilib; DST oʻtishlarida
  Vixie cron qoidasi: belgilangan vaqtli ish (`30 2 * * *`) bahorgi boʻshliqda keyingi haqiqiy daqiqada ishlaydi,
  kuzgi takrorlanadigan soatda bir marta; daqiqa yoki soat maydoni `*` boʻlgan ishlar ritmini saqlaydi. Zona
  oʻzgarganda `settings.updated` hodisasi tarqatiladi va barcha `next_run_at` qayta hisoblanadi.
- Brauzerlarda (Chromium) o'zbekcha CLDR ma'lumotlari yo'q, shuning uchun o'zbekcha sana, nisbiy vaqt va son
  formatlash CLDR qoliplari asosida qo'lda yozilgan (`i18n/uzFormat.ts`): "4-okt, 2026, 14:05", "6 daqiqa oldin".
  Rus va ingliz tillari `Intl` orqali formatlanadi.
- **Ilova sahifasi** (`pages/app/`, stillari `styles/app.css`). Har bir tab bitta savolga javob beradi:
  - *Umumiy*: manba va yigʻish. GitHub repozitoriyasi bir qatorda koʻrinadi (`RepoField`), almashtirish dialogda
    (`RepoDialog`): hisoblar, qidiruv, klaviatura (↑ ↓ Enter), til va oxirgi push. Yigʻishning kam ishlatiladigan
    sozlamalari `Fold` ichida: yopiq holda ham ichida nima borligi va nechtasi belgilangani koʻrinadi.
  - *Oʻzgaruvchilar*: jadval yoki `.env` matni (`CodeEditor`). Muharrir oddiy `<textarea>`: matni shaffof, ostidagi
    `<pre>` oʻsha matnni rangli chizadi, shuning uchun tanlash, undo, IME va ekran oʻquvchilari brauzerniki boʻlib
    qoladi. Matn oʻzgaruvchilar bilan birga saqlanadi (`env_texts`, qiymatlar kabi shifrlangan): izohlar va `#`
    bilan oʻchirilgan qatorlar yoʻqolmaydi. Oʻqish, yozish va birlashtirish `shared/dotenv.ts`da
    (`parseDotenv`, `toDotenv`, `mergeDotenv`, `analyzeDotenv`): jadvaldagi tahrir matnga singdiriladi, matnsiz
    kelgan oʻzgarish (API, shablon) esa matnni yangilaydi. Matn oʻzgaruvchilarga toʻgʻri kelmasa, server uni
    saqlamaydi: ishlaydigan narsa oʻzgaruvchilar, matn ular bilan hech qachon ziddiyatga kirmasligi kerak.
  - *Domenlar*: har bir domen bitta qator (`DomainRow`); tafsilotlar strelka ortida va muammo boʻlsa oʻzi ochiladi.
  - *Joylashtirishlar*: jonli versiya, muvaffaqiyat ulushi va oʻrtacha vaqt, oxirgi joylashtirishlar ustunlar
    koʻrinishida; tarix davrlar boʻyicha (bugun, kecha, oxirgi 7 kun, oylar) va holat boʻyicha filtrlanadi.
  - *Monitoring*: jonli koʻrsatkichlar (halqa, raqam va chiziqlar yangi qiymatga silliq oʻtadi) va grafiklar
    (monoton egri chiziq, chizilib chiqadi, eng yangi nuqta yangi boʻlsa pulslanadi). Hammasi
    `prefers-reduced-motion`ga boʻysunadi.
  - *Kengaytirilgan*: boʻlimlar roʻyxati yonda turadi (`SectionNav`), har bir karta oʻzi saqlanadi.

## 8.1 Test strategiyasi

Birlik testlari Docker va SSH oʻrnida oʻrinbosarlardan foydalanadi. Haqiqiy narsalarni `scripts/live/live.ts` sinaydi:
`.github/workflows/live.yml` toza mashinaga panelni `deploy/install.sh` bilan oʻrnatadi, har biri oʻz Docker’iga ega
uchta “server” ni SSH paroli orqali ulaydi, deploy, terminal, katta arxiv, zaxira, uzilish va panelning boshqa mashinada
tiklanishini oxirigacha bajaradi. U administrator yaratadi va maʼlumotni oʻchiradi: ishlab turgan panelda hech qachon ishga tushirilmaydi.
Sinov uch qismga boʻlingan va workflow ularni uchta mashinada bir vaqtda yurgizadi: `one` (bitta serverdagi ishlar:
yigʻish, terminal, arxiv, zaxiralar), `fleet` (bir necha server: boshqa serverda yigʻish, serverning oʻlishi, jonli
nusxa) va `panel` (panel mashinasining yoʻqolishi). Qismsiz `node scripts/live/live.ts` hammasini ketma-ket bajaradi.

Kubernetes uchun shu workflow’ning ikkinchi job’i `scripts/live/kube.ts` ni yurgizadi: rasmiy `rancher/k3s`
image’idan ikki mashinali klaster kubeconfig bilan ulanadi (image va registr orqali yigʻilgan ilova, ikki mashinada
uch replika, log, terminal, metrika, uzilishsiz yangilash, muvaffaqiyatsiz versiya, rollback, toʻxtatish, crash,
autoscaler, disk va uning zaxirasidan tiklash, Docker serverdagi bazaga ulanish, oʻchirish), va ikkita systemd
mashinasiga panel k3s’ni oʻzi oʻrnatib, ikkinchisini klasterga qoʻshadi hamda uning `k3s-agent`ini qayta ishga tushiradi.

- Unit: kripto (RFC 6238 vektorlari), cron, tar (tizim `tar` bilan tekshiriladi), stack aniqlash, env.
- Protokol: Docker client unix socket'dagi server bilan (version negotiation, demux, xato semantikasi).
- End-to-end pipeline: Engine API'ni simulyatsiya qiluvchi in-process daemon bilan. Haqiqiy HTTP client, proxy sync va
  deploy holat mashinasi ishlaydi; faqat daemon simulyatsiya qilinadi.
- Real Caddy: generatsiya qilingan config `caddy validate` va jonli routing/reload orqali tekshiriladi.
- Terminal: haqiqiy HTTP server, haqiqiy WebSocket mijoz va hijack protokolini gapiradigan daemon (auth/origin/rol rad etishlari, klaviatura, resize, exit kodi).
- Shablonlar: har bir `${...}` havolasi statik tekshiriladi; o'rnatish bazalar, havolalar, disk, manzil va deploy'ni yaratishi tekshiriladi.
  Yangi shablonni haqiqiy serverda `scripts/live/templates.ts <id>` oʻrnatadi: deploy tugashini kutadi va ilova oʻz
  manzilida proksi orqali javob berishini tekshiradi (health yoʻli boʻlsa oʻsha yerda, boʻlmasa `/`da; 404 va 5xx
  javob emas). VPN shablonida sinov telefon qiladigan ishni qiladi: server yaratgan ulanishni olib, shu mashinadagi
  WireGuard mijozi bilan ochilgan UDP port orqali ulanadi va tunnel orqali internetga chiqadi.
  Faqat `https://` manzilda ishga tushadigan ilovalar (`HTTPS_ONLY`) sinov mashinasida oʻtkazib yuboriladi. `.github/workflows/templates.yml` buni `templates/**`
  branchlarida yurgizadi: `main`ga nisbatan yangi shablonlarni (yoki commit xabaridagi `Check-templates: a b c` qatorini)
  oʻntagacha mashinaga boʻlib beradi.
- Bildirishnomalar: formatlash va escaping, host cheklovlari, imzolangan webhook yetkazish, obuna va takrorlarni bostirish.
- Migratsiyalar: 1-versiyadagi baza ma'lumotlari bilan joyida yangilanadi; jadval qayta qurilishi (v4) bola yozuvlarni saqlaydi.
- Compose: faylni qayta yozish (tarmoq, alias, merge key, host ruxsati, port cheklovi) va soxta `docker` CLI bilan dvigatel oqimi.
- Caddy (haqiqiy): yo'l prefikslari tartibi, prefiksni olib tashlash, yo'nalish (308) yo'l va so'rov bilan.
- S3: SigV4 AWS rasmiy namunasi; haqiqiy SeaweedFS (`PLOY_TEST_WEED`) bilan yuklash/olish/o'chirish va zaxira nusxa oqimi.
- Registrlar: manzil normallashtirish va image → registr qoidasi; HTTP orqali `/auth` tekshiruvi, rollar va jamoa
  izolyatsiyasi; pull'dagi `X-Registry-Auth`; compose CLI config'ida faqat o'z jamoasining loginlari.
- PR preview: imzolangan `pull_request` webhook'lari HTTP orqali (yaratish va navbat, `synchronize`, `closed` bilan
  konteynerlarni o'chirish, fork, limit, preview yoqilmagan ilova), ro'yxatlardan chiqarish, sozlamalar validatsiyasi
  va rollar; v6 → v7 migratsiyasi ma'lumotlarni saqlaydi.
- Oʻz-oʻzini yangilash: skriptlangan GitHub bilan tekshiruv (yangi head, 304, rate limit, uzilish, noma'lum commit,
  oʻchirilgan tekshiruv); Engine API dublikati bilan konteyner almashtirish (portlar, volume'lar, restart policy va
  tarmoqlar saqlanadi, image merosi tashlanadi, health boʻlmasa yoki chiqib ketsa rollback) va updater konteyneri;
  HTTP orqali rollar, `manual` 422, band 409, `up_to_date` 400, bootstrap bayrogʻi faqat adminlarga.

### Yuklama oʻlchovi

`node scripts/load.ts [server] [ilova/server] [soniya]`: panelning oʻz sikllari (tekshirish, metrika, reconcile)
haqiqiy sur’atidan 5 barobar tez aylanadi, bir vaqtda 10 kishi HTTP orqali sahifa ochadi. Serverlar oʻrnida 60 ms da
javob beradigan oʻrinbosarlar turadi, har ellikinchisi umuman javob bermaydi. Natija (Apple M2, 8 yadro, Node 22,
2026-12-24, 45 s):

| | 100 server, 1000 ilova | 200 server, 2000 ilova |
|---|---|---|
| Metrika yigʻish (har 15 s) | 3,2 s | 6,1 s |
| Serverlarni tekshirish (har 30 s) | 5,0 s | 5,0 s |
| Reconcile (har 60 s) | 8,7 s | 16,8 s |
| Sahifa soʻrovi, 99% | 33 ms gacha | 29 ms gacha |
| Panelning eng uzun toʻxtashi | 34 ms | 25 ms |
| Panel xotirasi | 103–130 MB | 107–132 MB |

Bu panelning oʻzini oʻlchaydi, haqiqiy Docker va SSH ni emas. Haqiqiysini `scripts/live/fleet.ts` oʻlchaydi
(`load.yml`, oyda bir marta): SSH orqali ulangan 20 ta alohida Docker va ulardagi 200 ta ilova. Hammasi bitta GitHub
mashinasida turadi, shuning uchun server va tarmoq tezligini emas, panelning chidashini koʻrsatadi. Natija (2026-12-24):

| | Vaqti | Sahifa soʻrovi, 95% | Panel xotirasi |
|---|---|---|---|
| 20 serverni birdaniga qoʻshish | 7 s | 138 ms gacha | 166 MB |
| 200 ilovani birdaniga joylashtirish | 32 s | 39 ms gacha | 265 MB |
| Hammasini uzilishsiz qayta joylashtirish (8 tadan) | 269 s | 24 ms gacha | 350 MB |
| Bitta server oʻlganini sezish, qolgan 19 tasi ishlab turibdi | 28 s | 16 ms gacha | 308 MB |
| Panel qayta ishga tushib, hamma serverga ulanishi | 4 s | | |

Qayta joylashtirishda vaqtning koʻpi eski nusxalarning trafikni yakunlashini kutishga ketadi (`PLOY_DRAIN_SECONDS`).

## 9. Ijro rejasi

| # | Bosqich | Tayyorlik mezoni |
|---|---|---|
| 1 | Monorepo, shared kontrakt, server skeleti, DB sxemasi | typecheck + migratsiya testlari |
| 2 | Auth (setup wizard, login, sessiya, 2FA, API token), team/RBAC, audit | HTTP integratsiya testlari |
| 3 | Loyiha, ilova, env, domen, volume, servis CRUD | HTTP testlar |
| 4 | Docker client, server ulanishlari (local/SSH), Caddy sync | protokol testlari (socket darajasida) |
| 5 | Git + stack aniqlash + build, pipeline, navbat, rollback, reconcile, cleanup | pipeline va builder testlari |
| 6 | DB servislar, link'lar, backup; cron job'lar | catalog va cron testlari |
| 7 | GitHub App (manifest), webhook, OAuth login, commit status | imzo/JWT testlari |
| 8 | SSE, metrikalar, runtime log | stream testlari |
| 9 | Dashboard: design system, i18n (uz/ru/en), tema, barcha sahifalar | build + headless screenshot tekshiruvi |
| 10 | Dockerfile, install.sh, yangilash, hujjatlar | `install.sh` lint, image build skripti |
