# Oʻzgarishlar tarixi

TorexPloy’ning har bir versiyasida nima oʻzgargani. Yangi oʻzgarish “Kutilmoqda” boʻlimiga yoziladi; `npm run bump` uni yangi versiya boʻlimiga aylantiradi. Versiya raqamlari [SemVer](https://semver.org/lang/ru/) boʻyicha: tuzatish uchun oxirgi raqam, yangi imkoniyat uchun oʻrtadagisi oshadi.

## [Kutilmoqda]

## [0.26.0] - 2026-12-26

### Qoʻshildi
- **Oʻz VPN’ingiz bir bosishda: wg-easy, WireGuard va Headscale shablonlari** (jami 532 ta shablon).
  - **wg-easy:** veb-sahifali WireGuard serveri. Kirib, ulanish qoʻshasiz va QR kodni telefondagi WireGuard ilovasi bilan skanerlaysiz: telefonning interneti server orqali oʻtadi. Serverda 51820 UDP porti ochiladi.
  - **WireGuard:** veb-sahifasiz oddiy server, beshta tayyor ulanish bilan. QR kod terminalda `/app/show-peer 1` buyrugʻi bilan chiqadi. Serverda 51821 UDP porti ochiladi, shuning uchun wg-easy bilan yonma-yon ishlay oladi.
  - **Headscale:** Tailscale ilovalari uchun oʻz boshqaruv serveringiz. Veb-sahifasi yoʻq, terminaldan `headscale` buyrugʻi bilan boshqariladi.
- **VPN shablonini faqat jamoa administratori oʻrnata oladi.** VPN proksi orqali oʻta olmagani uchun u serverning oʻzida UDP port ochadi va oʻz konteyneri ichidagi tarmoqni boshqarish huquqini (`NET_ADMIN`) oladi. Oʻrnatish oynasi buni oldindan aytadi, ruxsat berilgani auditga yoziladi. Shu portni provayderingiz firewall’ida ham ochish kerak.
- Veb-sahifasi yoʻq shablonlarda ilova sahifasidagi “Birinchi kirish” kartasi nima qilish kerakligini aytadi va terminalni ochadi.
- `templates` sinovi VPN shablonini telefon kabi tekshiradi: WireGuard mijozi bilan ulanib, tunnel orqali internetga chiqadi.

### Tuzatildi
- Terminalning “avtomatik” rejimi shell’ni image’ning `PATH`idan topadi: shell’i `/bin`dan tashqarida turadigan image’larda (masalan Headscale’ning debug image’i) ham terminal ochiladi.

## [0.25.0] - 2026-12-26

### Qoʻshildi
- **Yana 148 ta shablon: jami 529 ta.** Yangilari orasida Home Assistant, Apache Airflow, Synapse va Conduit (Matrix), RabbitMQ, Coder, MediaWiki, ownCloud, Syncthing, qBittorrent, Transmission, Loki, Alertmanager, Pyroscope, Docker Registry, Evolution API va WAHA (WhatsApp), GeoServer bor. Brauzerda ochiladigan 31 ta ish stoli dasturi ham qoʻshildi: GIMP, Inkscape, Krita, Blender, Kdenlive, Audacity, darktable, FreeCAD, KiCad, OrcaSlicer, Thunderbird, Telegram, Signal, KeePassXC va boshqalar. Har biri haqiqiy serverda oʻrnatilib, javob berishi tekshirilgan.
- Yangi shablonlarning 133 tasi oʻz logosi bilan koʻrinadi; logosi topilmagan 15 tasida bosh harflar turadi. Fusion shabloniga ham logo topildi.
- Start buyrugʻi `exec /init` bilan tugasa, image’ning oʻz init’i 1-jarayon boʻlib qoladi. Shu tufayli Home Assistant birinchi ishga tushishdan oldin proksi orqali ishlashga sozlanadi.

## [0.24.0] - 2026-12-26

### Qoʻshildi
- **Yana 121 ta shablon: jami 381 ta.** Yangilari orasida Apache Superset, Kestra, Apache Guacamole, Elasticsearch, EMQX, ThingsBoard, openHAB, Dependency-Track, OpenBao, Casdoor, Teable, Overseerr, Calibre-Web, Kopia, Roundcube va brauzerda ochiladigan Firefox, Chromium, LibreOffice hamda toʻliq Linux ish stoli bor. Har biri haqiqiy serverda oʻrnatilib, ishga tushishi va javob berishi tekshirilgan.
- Yangi shablonlarning 111 tasi oʻz logosi bilan koʻrinadi; logosi topilmagan 10 tasida bosh harflar turadi.

### Tuzatildi
- Entrypoint’i `//init` deb yozilgan image’lar ham (masalan LANraragi) oʻz init’i bilan ishga tushadi.
- `live` sinovi Redis qayta ishga tushgan zahoti “LOADING” javobini xato deb hisoblab, tasodifan yiqilardi. Endi Redis faylini oʻqib boʻlishi kutiladi.

## [0.23.1] - 2026-12-26

### Tuzatildi
- Panel toʻxtayotganda ishlab turgan cron vazifalarining tugashi kutiladi: avval vazifa oxirgi qatorlarini yozayotgan paytda baza yopilib qolishi mumkin edi. Shu sababli `ci` sinovi ham baʼzan tasodifan yiqilardi.

## [0.23.0] - 2026-12-26

### Qoʻshildi
- **Shablonlar 138 tadan 260 taga koʻpaydi.** Yangilari orasida Immich, Authentik, Plane, Langfuse, Penpot, Paperless-ngx, Jellyfin, Home Assistant, Nextcloud, Keycloak va boshqalar bor. Har biri bir bosishda oʻrnatiladi: baza, disk, parollar va manzil oʻzi yaratiladi.
- **Stack: bir necha konteynerli shablonlar.** Immich, Authentik, Plane, Langfuse, Penpot, Chatwoot, AFFiNE, Zabbix, NetBox, Redash, Karakeep, Automatisch va navbatli n8n kabi ilovalar endi bitta shablon sifatida oʻrnatiladi. Ularning oddiy PostgreSQL va Redis bazalari platforma servisi boʻlib yaratiladi, shuning uchun zaxira nusxa ular uchun ham ishlaydi.
- **Shablonlarda ilovaning oʻz logosi koʻrinadi:** galereyada ham, ilova sahifasida ham. Logolar panel bilan birga keladi, brauzer tashqi saytga murojaat qilmaydi.
- **Har bir shablon haqiqiy serverda tekshirilgan.** Yangi `templates` sinovi shablonni toza mashinadagi panelga oʻrnatadi, deploy tugashini kutadi va ilova oʻz manzilida javob berishini tekshiradi. 260 tadan 259 tasi shu sinovdan oʻtgan; ownCloud Infinite Scale faqat `https://` manzilda ishga tushadi, shuning uchun sinov mashinasida tekshirilmadi.

### Tuzatildi
- **Oʻz init’i bilan keladigan image’lar ishga tushmasdi** (linuxserver.io image’lari, Firefly III, RomM va boshqalar: “can only run as pid 1”). Endi platforma bunday image’ni taniydi va uning ustiga oʻz init’ini qoʻymaydi.
- **Baza bilan birga yaratilgan ilova baza tayyor boʻlmasidan ishga tushib yiqilardi.** Endi deploy ulangan bazalar tayyor boʻlishini kutadi.
- **Root boʻlmagan foydalanuvchi bilan ishlaydigan image yangi diskka yoza olmasdi** (masalan Vikunja). Endi yangi boʻsh disk birinchi ishga tushishdan oldin image foydalanuvchisiga beriladi. Maʼlumoti bor diskka tegilmaydi.
- Compose ilovasida servis ishga tushish yoʻlida bir marta qayta ishga tushsa (bazasi hali tayyor boʻlmagani uchun), deploy muvaffaqiyatsiz deb belgilanardi. Endi servis tinchigach deploy muvaffaqiyatli tugaydi.
- Eski shablonlardan 30 tasi yangi versiyalar bilan ishlamay qolgan edi: mavjud boʻlmagan image teglari (Mattermost, HedgeDoc, Planka, FreeScout), oʻzgargan portlar (YOURLS, CyberChef, Leantime, Lychee, Tandoor), yangi majburiy sozlamalar (OpenObserve, Bugsink, listmonk, Odoo, Ghostfolio) va boshqalar. Hammasi tuzatildi va qayta tekshirildi.
- SurrealDB shablonlar roʻyxatidan olindi: uning image’ida shell yoʻq, platformaning start buyrugʻi esa shell orqali ishlaydi.

## [0.22.0] - 2026-12-25

### Qoʻshildi
- **Klasterdagi ilovaga disk berish mumkin.** “Disklar” boʻlimi endi Kubernetes’da ham ishlaydi: disk yaratishda hajmini tanlaysiz (odatda 10 GB), ilova yozgan fayllar pod almashganda ham saqlanadi.
  - Zaxira nusxa, jadval boʻyicha nusxa, haftalik tekshiruv va tiklash Docker serverdagidek ishlaydi. Fayllar egalari va huquqlari bilan qaytadi, ilovaning oʻz podlariga tegilmaydi.
  - Klasterda standart `StorageClass` boʻlishi kerak (k3s’da bor). Boʻlmasa, deploy sababini aytib toʻxtaydi.
- **Klasterdagi ilovani Docker serverdagi bazaga ulash mumkin.** Bazaning tashqi portini oching, shundan soʻng u ilovaning “Oʻzgaruvchilar” sahifasida ulanishlar roʻyxatida chiqadi va `DATABASE_URL` kabi oʻzgaruvchilar oʻzi yoziladi. Ulanish turgan paytda portni yopib boʻlmaydi.
- **Cron vazifalar klasterda ham ishlaydi.** Vazifa ilovaning ishlab turgan podi ichida bajariladi.
- **Loyiha eksportiga klaster ilovasi toʻliq kiradi:** disklari ham, image’i ham (image registrdan olinadi).
- **Qoʻshilgan mashinalarning k3s sertifikatini panel oʻzi yangilaydi.** Avval ularni yiliga bir marta qoʻlda qayta ishga tushirish kerak edi. Endi panel muddat tugashidan taxminan ikki yarim oy oldin `k3s-agent`ni oʻzi qayta ishga tushiradi, ilovalar toʻxtamaydi.

### Oʻzgardi
- Haqiqiy serverlardagi sinov (`live`) uch qismga boʻlindi va uchta mashinada bir vaqtda ishlaydi: avval ketma-ket 21 daqiqa ketardi. Kubernetes sinovi arm64 mashinada ham yuradi.

### Tuzatildi
- **Buzilgan zaxira fayli tiklashdan oldin rad etiladi.** Har bir zaxiraning SHA-256 yigʻindisi saqlanadi va tiklashdan oldin solishtiriladi. Avval buzilgan ClickHouse nusxasi baʼzan xatosiz “tiklanib”, maʼlumotning bir qismi yoʻqolishi mumkin edi.
- Registr logini oʻzgargan paytda yangi versiya ishga tushmasa, eski versiya image’ini bir daqiqagacha ola olmay qolardi. Endi almashtirish paytida ikkala login ham amal qiladi.
- Klasterdagi ilova toʻxtatilganda uning log oqimi ochiq qolib ketardi. Endi Docker serverdagidek oʻzi yopiladi.
- Panel proksi sozlamasini almashtirayotgan paytda qayta ishga tushsa, klasterdagi Caddy eski sozlamada qolib ketishi mumkin edi. Endi panel buni poddan bilib, sozlamani qayta yuklaydi.

## [0.21.0] - 2026-12-25

### Qoʻshildi
- **Kubernetes: ilovalarni klasterda ham ishga tushirish mumkin.** “Server qoʻshish”da endi ikki tanlov bor: Docker server (avvalgidek, tavsiya etiladi) yoki Kubernetes. Qolgan sahifalar oʻzgarmaydi: ilova yaratishda qayerda ishlashini tanlaysiz.
  - Tayyor klaster `kubeconfig`ni joylashtirish bilan ulanadi. Klaster yoʻq boʻlsa, panel boʻsh mashinaga SSH orqali k3s’ni oʻzi oʻrnatadi va keyin boshqa mashinalarni shu klasterga qoʻshadi.
  - Klasterda ishlaydi: git, image yoki yuklangan koddan joylashtirish, domen va HTTPS, oʻzgaruvchilar, loglar, terminal, monitoring, rollback, bir necha mashinaga yoyilgan replikalar va yuklamaga qarab replikalarni koʻpaytirish.
  - Docker serverda qoladi: bazalar va fayl ombori, Docker Compose, shablonlar, disklar va ularning zaxirasi, cron vazifalar, zaxira server. Bularni klasterda yaratmoqchi boʻlsangiz, panel sababini aytadi.
  - Koddan yigʻiladigan ilovaga registr kerak: image Docker serverda yigʻilib, registrga yuboriladi va klaster uni oʻsha yerdan oladi. Tayyor image’dan joylashtirishga registr shart emas.
  - Bitta klasterni bitta panel boshqaradi. Boshqa panel ulagan klasterga panel oʻzicha tegmaydi, uni “Egallash” tugmasi bilan ochiq oʻtkazasiz.

### Tuzatildi
- **Parolli registrdan image olish ayrim login va parollarda ishlamasdi.** Login Docker’ga u oʻqiy olmaydigan koʻrinishda yuborilardi: login va parol uzunligiga qarab Docker uni tashlab yuborib, registrga loginsiz murojaat qilardi va xususiy image “ruxsat yoʻq” xatosi bilan olinmasdi. Endi har qanday login va parol bilan ishlaydi.

## [0.20.0] - 2026-12-24

### Qoʻshildi
- **PostgreSQL’ning jonli nusxasi: server oʻlsa, soatlar emas, soniyalar yoʻqoladi.** Bazaning “Zaxira nusxalar” sahifasida “Jonli nusxa”ni yoqing. Baza zaxira serverda uzluksiz takrorlanib turadi va server oʻlsa, shu nusxada davom etadi.
  - Asl baza qayta ishga tushirilmaydi, tarmoqqa port ochilmaydi, qoʻshimcha sozlama kerak emas. Panel turgan server oʻlganda ham ishlaydi.
  - Aloqa uzilsa yoki panel qayta ishga tushsa, nusxa qolgan joyidan davom etadi. 15 daqiqadan uzoq ortda qolsa, bildirishnoma keladi.
  - Nusxa eskirgan yoki ishga tushmasa, baza oxirgi zaxira nusxadan tiklanadi (bunga ruxsat berilgan boʻlsa).
  - Kerak boʻladi: zaxira serverda baza hajmicha boʻsh joy va ikkala serverda bir xil protsessor turi. Jonli nusxa oʻchirilgan maʼlumotni qaytarmaydi, shuning uchun zaxira jadvalini ham qoldiring.

## [0.19.0] - 2026-12-24

### Qoʻshildi
- **MinIO va ClickHouse’dan ham zaxira nusxa olinadi va tiklanadi.** Qoʻlda, jadval boʻyicha, S3’ga, server oʻlganda zaxira serverga koʻchishda ham. Jadval nusxalari haftada bir marta boshqa bazalarniki kabi tiklab tekshiriladi.
  - MinIO nusxa paytida ishlayveradi: faqat fayllar roʻyxatga olinayotganda bir lahza kutadi. Tiklangan fayllarda ishga tushmasa, eskilari qaytariladi.
  - ClickHouse nusxasiga jadvallar, view’lar va foydalanuvchilar kiradi. Nusxa buzuq boʻlsa, hozirgi maʼlumot oʻz holicha qoladi. Nusxa olish uchun serverda baza hajmicha boʻsh joy kerak.
- **Server oʻlsa, domenlar ham yangi serverga oʻzi oʻtadi.** Sozlamalar → DNS boʻlimida Cloudflare hisobingizni ulang. Ilovalar zaxira serverga koʻchganda (panel oʻrnini boshqa mashina egallaganda ham) ularning DNS yozuvlari oʻzgartiriladi. Faqat oʻlgan serverning manziliga qaragan yozuvga tegiladi. Boshqa provayderdagi domenlar avvalgidek bildirishnomada yoziladi.

### Tuzatildi
- Qoʻllanmada Redis nusxasini tiklab boʻlmaydi deb yozilgan edi, 0.18.0 dan beri u tiklanadi.

## [0.18.1] - 2026-12-24

### Tuzatildi
- Panel image’idagi Buildx va Compose oʻz versiya raqamini toʻgʻri koʻrsatadi. Ilgari xavfsizlik skaneri Compose 5.8.1 ni 5.0.0 deb oʻqib, unda yoʻq zaiflik haqida ogohlantirar edi.

## [0.18.0] - 2026-12-24

### Qoʻshildi
- **Server oʻlsa, ilovalari boshqa serverda oʻzi ishga tushadi.** Server sahifasidagi “Server ishlamay qolsa” boʻlimida zaxira serverni tanlang. Server 5 daqiqa davomida paneldan ham, zaxira serverdan ham javob bermasa, ilovalari oʻsha commit yoki arxivdan qayta joylashtiriladi. “Bazalar va disklar ham koʻchsin” yoqilsa, maʼlumot oxirgi zaxira nusxadan tiklanadi (undan keyin yozilgani yangi serverda boʻlmaydi). Bir-birini ishlatadigan ilova va baza birga koʻchadi yoki birga qoladi. Nima koʻchgani, nima qolgani va qaysi domenni qayerga yoʻnaltirish kerakligi bildirishnomada yoziladi: oʻz domeningizning DNS yozuvini oʻzingiz almashtirasiz.
- **Panel turgan server oʻlsa, panelning oʻzi ham boshqa serverda davom etadi.** Asosiy server sahifasida zaxira serverni tanlang: u yerda panelning tayyor nusxasi turadi, har 5 daqiqada yangilanadi va asosiy mashina oʻlsa, oʻrnini oʻzi egallaydi. Eski mashina qaytsa, undagi panel oʻzini toʻxtatadi: bitta serverni ikki panel boshqarib qolmaydi. Zaxira serverda panelning kaliti ham turadi, shuning uchun faqat oʻzingizga toʻliq tegishli serverni tanlang.
- **Redis nusxasini paneldan tiklash mumkin.** Buzilgan nusxa hech narsaga tegmay rad etiladi. Redis nusxalari ham endi haftada bir marta tiklab tekshiriladi.
- **Panelning S3’dagi zaxirasiga yuklangan kodlar ham kiradi**, oʻz S3 manzili boʻlmagan baza va disklarning oxirgi nusxasi ham. Hammasi shifrlangan, har fayl bir marta yuboriladi. Panel boshqa mashinada tiklansa, ularni S3’dan oʻzi olib keladi.
- Panel nusxasi faqat serverning oʻzida tursa, Sozlamalar → Veb-server boʻlimida bu haqda ogohlantirish chiqadi.
- Haqiqiy serverlar bilan yuklama sinovi (`scripts/live/fleet.ts`, oyda bir marta GitHub’da).

### Oʻzgardi
- **Xavfsizlik.** Panel image’idagi Docker Buildx va Compose endi yangi Go va yangi kutubxonalar bilan oʻzimizda yigʻiladi: ularning rasmiy versiyalarida tuzatilgani chiqmagan maʼlum zaifliklar bor edi. Har yangilashda Alpine va Node’ning oxirgi tuzatishlari ham olinadi, ilgari yigʻish keshi eskisini qaytarar edi. Tayyor image har dushanba qayta yigʻiladi.
- **AI’ga ketadigan matnda tasodifiy koʻrinishli uzun qiymatlar ham yashiriladi**, yonida nomi boʻlmasa ham. Commit, digest, checksum va ochiq kalitlar koʻrinib turaveradi.

## [0.17.0] - 2026-12-24

### Qoʻshildi
- **Disk (volume) nusxalari ham tiklab tekshiriladi.** Jadval boʻyicha olingan nusxa haftada bir marta vaqtinchalik diskka tiklanadi va asl nusxa bilan baytma-bayt solishtiriladi: fayllar, egalari va huquqlari. Mos kelmasa, bildirishnoma keladi.
- **Docker Compose loyihalari ham yigʻish serverida yigʻiladi.** Serverga faqat tayyor image’lar oʻtadi.

### Oʻzgardi
- **Yigʻish serveri image’ning faqat yangi qismini yuboradi.** Asos va bogʻliqliklar serverda bor boʻlsa, qayta koʻchirilmaydi: odatda yuzlab megabayt oʻrniga bir necha megabayt.
- **Nixpacks endi Node 24 oladi.** Versiya koʻrsatilmagan loyihalar ilgari qoʻllab-quvvatlanmaydigan Node 18 bilan yigʻilar edi. Boshqa versiya kerak boʻlsa, `package.json` faylida `engines.node` ni yozing. PHP loyihalarida (masalan, Laravel) hech narsa oʻzgarmaydi.
- Ishlatilmaydigan eski `packages/core` papkasi olib tashlandi.

### Tuzatildi
- **Diskni nusxadan tiklash va loyihani import qilish fayllarning egasini yoʻqotar edi.** Docker 28 va 29’da hamma fayl root’niki boʻlib qolar va root’siz ishlaydigan ilova ularga yoza olmas edi, Docker 27 va undan eskisida esa tiklash umuman ishlamas edi. Ilgari tiklangan disklarda ilova “permission denied” desa, nusxani qayta tiklang.
- Docker 29 image’ning bir qismi yetishmasa ham “yuklandi” deb javob beradi. Panel endi buni xato deb biladi.
- Nixpacks’da Node versiyasi koʻrsatilmagan Bun loyihalari va `NIXPACKS_NODE_VERSION=24` yozilgan loyihalar yigʻilmas edi.

## [0.16.0] - 2026-12-23

### Qoʻshildi
- **Yigʻish serveri (build server).** Zaif serverdagi ilovalarni kuchliroq serverda yigʻish mumkin: server sahifasida “Ilovalar qayerda yigʻiladi” boʻlimidan tanlang. Tayyor image toʻgʻridan-toʻgʻri ishlaydigan serverga oʻtadi, alohida registr kerak emas. Shunda build ishlab turgan ilovalarning xotirasini egallamaydi.
- **TorexAi yiqilgan deploy sababini oʻzi tushuntiradi** (standart holatda oʻchiq): Sozlamalar → TorexAi boʻlimida yoqilsa, deploy yiqilganda sababi va yechimi deploy sahifasida hamda Telegram, Discord yoki Slack xabarida chiqadi. AI hech narsani oʻzgartirmaydi, jurnaldagi parollar unga yuborilmaydi.

### Oʻzgardi
- **Xavfsizlik.** Panel image’i yangilandi: Alpine xavfsizlik tuzatishlari, Railpack 0.46.2 va pack 0.41.0 (ikkalasining eski versiyasida maʼlum zaifliklar bor edi), keraksiz npm olib tashlandi. Railpack endi versiyasi koʻrsatilmagan loyihalarda yangiroq Go, Rust va pnpm oladi, `.dockerignore` boʻlmasa `node_modules` va `.venv` ni build’ga qoʻshmaydi.

### Tuzatildi
- Server nomini oʻzgartirish oʻsha serverda ketayotgan deploy’ni uzib qoʻyishi mumkin edi.

## [0.15.0] - 2026-12-23

### Qoʻshildi
- **Panelning oʻz zaxira nusxasi.** Panel har kecha oʻz bazasining (serverlar, loyihalar, domenlar, oʻzgaruvchilar, foydalanuvchilar) shifrlangan nusxasini oladi: serverda oxirgi 7 tasi, S3 manzili tanlangan boʻlsa u yerda ham oxirgi 30 tasi saqlanadi. Server butunlay yoʻqolsa, yangi serverda ikki buyruq bilan hammasi qaytadi, boshqa serverlardagi ilovalar esa umuman toʻxtamaydi. Sozlamalar → Veb-server boʻlimida S3 manzilini tanlang va `/var/lib/torexploy/secret.key` faylini alohida joyda saqlang: nusxa usiz ochilmaydi. Tartib: [docs/INSTALLATION.md](docs/INSTALLATION.md).
- **Zaxira haqiqatan tiklanadimi, panel oʻzi tekshiradi.** PostgreSQL, MySQL, MariaDB va MongoDB’ning jadval boʻyicha olingan nusxasi haftada bir marta vaqtinchalik, tarmoqqa ulanmagan konteynerda tiklab koʻriladi. Muvaffaqiyatli boʻlsa, nusxa yonida “Tiklanishi tekshirilgan” belgisi chiqadi, aks holda bildirishnoma keladi. Ishlab turgan bazaga tegilmaydi; serverda boʻsh xotira yoki disk kam boʻlsa, tekshiruv oʻtkazib yuboriladi.
- **Haqiqiy serverlarda avtomatik sinov.** Har oʻzgarishda va har hafta GitHub’da toza mashinaga panel oʻrnatiladi va u haqiqiy Docker hamda SSH orqali ulangan uchta server bilan sinaladi: deploy, terminal, 300 MB yuklash, bazani zaxiradan tiklash, serverning uzilib qaytishi, panelning yoʻqolib boshqa mashinada tiklanishi (`scripts/live`).
- **Image har kecha zaifliklarga tekshiriladi** (`.github/workflows/scan.yml`): topilganlari GitHub’ning Security boʻlimida koʻrinadi.
- Yuklama sinovi (`scripts/load.ts`): 200 server va 2000 ilovada panel sahifalari 99% hollarda 29 ms ichida ochildi. Raqamlar: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Tuzatildi
- **Uzilgan server qaytmay qolardi.** SSH orqali ulangan server aloqadan uzilib qaytganda, u panel qayta ishga tushirilmaguncha “offline” boʻlib qolishi va jurnalda “Host key mismatch” chiqishi mumkin edi: bitta serverga ochilgan ulanishlar bitta papkani boʻlishar, biri yopilganda ikkinchisining kalitini oʻchirib yuborardi. Shu sababli “Tekshirish” tugmasi ham davom etayotgan deploy’ni uzib qoʻyishi mumkin edi. Endi har ulanishning oʻz papkasi bor.
- Zaxira va rejalashtirilgan vazifa jadvali yonidagi izohda “UTC” deb yozilgan edi, aslida jadval sozlamalardagi vaqt mintaqasida ishlaydi. Endi oʻsha mintaqa koʻrsatiladi.

## [0.14.0] - 2026-12-23

### Qoʻshildi
- **Server resurslari haqida ogohlantirish va bashorat.** Disk 90% dan oshganda, disk shu surʼatda bir hafta ichida toʻladigan boʻlganda, xotira yoki protsessor 15 daqiqa davomida toʻliq band boʻlganda Telegram, Discord, Slack yoki webhook kanaliga xabar keladi. Bitta katta build yolgʻon bashorat bermaydi, davom etayotgan muammo kuniga bir marta eslatiladi. “Server bilan aloqa” hodisasiga obuna boʻlgan kanallar yangi hodisaga oʻzi ulanadi; oʻchirish: Sozlamalar → Bildirishnomalar.

## [0.13.8] - 2026-12-23

### Oʻzgardi
- Metrikalar bazani ancha sekin toʻldiradi: 7 soatdan eski oʻlchovlar 12 daqiqalik oʻrtachaga aylantiriladi, grafiklar esa oʻzgarmaydi. 50 server va 500 ilovali sinovda ikki kunlik maʼlumot 520 MB oʻrniga 78 MB joy oldi; saqlash muddati qancha uzun boʻlsa, foyda shuncha katta. Birinchi yangilanishdan keyin baza fayli kichraymaydi, lekin boʻshagan joy qayta ishlatiladi va fayl oʻsishdan toʻxtaydi.
- Eski metrikalarni tozalash kichik boʻlaklarda bajariladi: panel bir kunlik maʼlumotni birdan oʻchirayotganda taxminan 5 soniyaga toʻxtab qolardi, endi eng uzun toʻxtash 30 millisekund.

### Tuzatildi
- Boshqa serverdan koʻchirilgan loyihada branch nomi yoki repozitoriy manzili `-` bilan boshlansa, u git’ga bayroq sifatida yetib borishi mumkin edi; endi rad etiladi.
- CodeQL topgan mayda kamchiliklar: Telegram xabaridagi havolada qoʻshtirnoq, bucket qoʻllanmasi jadvalidagi teskari chiziq, SQL konsolidagi alias qidiruvi, GitLab manzili havolasi.

## [0.13.7] - 2026-12-23

### Tuzatildi
- **Xavfsizlik.** Yuklangan arxiv ichidagi `.git` papkasi panel serverida dastur ishga tushira olardi: arxivni `developer` rolidagi har qanday aʼzo yuklashi mumkin, dastur esa TorexAi shu ilova kodini ochganda ishlardi. Endi arxivdagi `.git` hech qachon ochilmaydi, TorexAi ham istalgan chuqurlikdagi yoki havola orqasidagi `.git` ga yoza olmaydi. Jamoangizda bir necha kishi boʻlsa, yangilashni kechiktirmang.
- **Xavfsizlik.** TorexAi va faqat oʻqish huquqli MCP ulanishi `/etc/shadow`, SSH kalitlari va `.env` fayllarini soʻramasdan oʻqiy olardi. Endi buyruq chiqishi, fayllar, qidiruv, loglar va Compose matnidagi parol, token va kalitlar modelga `[hidden]` koʻrinishida boradi (siz oʻz ekraningizda toʻliq koʻrasiz). Qiymatning oʻzi kerak boʻlsa, sizdan ruxsat soʻraladi; faqat oʻqish huquqli ulanish uni ruxsat bilan ham ola olmaydi.
- `curl -H @fayl` koʻrinishidagi buyruq fayl mazmunini tashqariga yuborishi mumkin edi; endi u “faqat oʻqiydi” deb hisoblanmaydi.
- Uzun matnli API javobidagi parollarni yashirish matn uzunligining kvadratiga mos vaqt olardi va panelni sekinlashtirardi.

## [0.13.6] - 2026-12-23

### Oʻzgardi
- Bogʻliqliklar yangilandi, Dependabot’ning yetti taklifi koʻrib chiqilib qoʻllandi. Server: Hono 4 → 5, `@hono/node-server`, `ws`, `zod`, `@anthropic-ai/sdk`. Dashboard: React, React Router, TanStack Query, Vite, lucide. Asboblar: TypeScript 7.1. Hono 5 ga oʻtish kodni oʻzgartirishni talab qilmadi; uning oʻzgarishlar roʻyxati loyiha kodi bilan birma-bir solishtirildi.
- GitHub Actions yangi versiyalarda: `actions/setup-node` v7, `docker/build-push-action` v7, `docker/login-action`, `docker/setup-buildx-action` va `docker/setup-qemu-action` v4.

## [0.13.5] - 2026-12-23

### Tuzatildi
- **Xavfsizlik.** Ikki bosqichli kirishning tiklash kodlari endi parollar kabi sekin va tuzli hash (scrypt) ostida saqlanadi. Avval ular oddiy SHA-256 koʻrinishida turardi: maʼlumotlar bazasi nusxasi qoʻlga tushsa, barcha kodlarni bir necha daqiqada topish mumkin edi. Mavjud kodlaringiz oʻzgarmaydi: panel ishga tushganda ularni oʻzi qayta oʻraydi. Bitta kodni bir vaqtda ikki marta ishlatib boʻlmaydi.
- TorexAi va MCP: faqat oʻqiydigan buyruq ichida “xavfli” soʻz uchragani uchun endi tasdiq soʻralmaydi. `cat /etc/passwd`, `grep reboot /var/log/syslog`, `cat /etc/ssh/sshd_config` kabi buyruqlar darhol ishlaydi. Oʻchiradigan, toʻxtatadigan yoki tizim fayllariga yozadigan buyruqlar avvalgidek har doim tasdiq soʻraydi.
- Ikki yoki undan ortiq server ulangan panelda qayta-qayta ishdan chiqayotgan (crash loop) ilova “ishlayapti” deb koʻrinishi mumkin edi: qayta ishga tushishlar soni serverlar orasida aralashib ketardi.

### Oʻzgardi
- Serverlardagi holatni maʼlumotlar bazasi bilan solishtirish (reconcile) bir vaqtda 8 tagacha serverda bajariladi. 50 serverli sinovda bir aylanish 28 soniyadan 4 soniyaga tushdi; avval 30 konteynerli 50 serverda u bir daqiqalik oraliqqa sigʻmasdi.
- Panel ishga tushganda SSH serverlar ketma-ket emas, bir vaqtda tekshiriladi: oʻchiq server qolganlarini kutdirmaydi.

## [0.13.4] - 2026-12-23

### Tuzatildi
- **Xavfsizlik.** TorexAi va MCP buyruqlarini “oʻqish / oʻzgartirish / xavfli” deb ajratadigan tekshiruv qayta yozildi. Avval qoʻshtirnoqlar, buyruq ichiga yashirilgan buyruq yoki oʻqish dasturining yozadigan bayrogʻi orqali fayl yozadigan yoki dastur ishga tushiradigan buyruq “oʻqish” deb oʻtib ketishi mumkin edi: faqat oʻqish huquqi berilgan MCP ulanishi serverda buyruq bajara olardi, suhbatda esa bunday buyruq tasdiqsiz ishlardi. Endi buyruq shell oʻqiydigandek soʻzlarga ajratiladi va har bir dastur uchun faqat ruxsat etilgan shakllar oʻtadi. MCP ulanishlaringiz boʻlsa, yangilashni kechiktirmang.
- **Xavfsizlik.** Tizimga kirgan foydalanuvchi bitta soʻrov bilan panelni muzlatib qoʻya olardi: volume ulanadigan yoʻl (30 belgili satr bir necha soniya, uzunrogʻi tugamas edi) va `.env` matni (uzun boʻshliqlar qatori) sekin tekshirilardi. Ikkalasi endi matn uzunligiga mos vaqtda tekshiriladi.
- Git commit identifikatori git’ga uzatilishidan oldin tekshiriladi: faqat oʻn oltilik raqamlar qabul qilinadi.
- Ikki yoki undan ortiq server ulangan panelda ilovalar va maʼlumotlar bazalarining CPU va tarmoq grafiklari doim nol koʻrsatardi.
- Grafiklar oraliqqa mos oʻrtacha nuqtalar oʻrniga har bir 15 soniyalik oʻlchovni qaytarardi (7 kunlik grafikda 40 000 tagacha nuqta); endi har oraliq uchun taxminan 120 nuqta.
- Eski metrikalarni soatlik tozalash butun jadvalni oʻqib chiqardi va katta bazada panelni toʻxtatib qoʻyardi (50 server va bir haftalik maʼlumotda 40 soniyagacha); endi bir soniyadan kam.

### Oʻzgardi
- Serverlar holati va metrikalari bir vaqtning oʻzida 8 tagacha serverdan olinadi: sekin yoki javob bermayotgan server qolganlarini kutdirmaydi. 50 serverli sinovda metrika yigʻish 10 soniyadan 1,4 soniyaga, uchta server javob bermaganda holat tekshiruvi 17 soniyadan 5 soniyaga tushdi.
- GitHub’da CodeQL kod tekshiruvi yoqildi (har push va har hafta).

## [0.13.3] - 2026-12-18

### Qoʻshildi
- README nemis (`README.de.md`), fransuz (`README.fr.md`), ispan (`README.es.md`) va xitoy (`README.zh.md`) tillarida ham bor; til tanlash qatorida endi yetti til.

### Oʻzgardi
- README: boʻlimlarga oʻtish havolalari (Tez boshlash, Imkoniyatlar, Hujjatlar va boshqalar) belgili tugmalar koʻrinishida.

## [0.13.2] - 2026-12-18

### Oʻzgardi
- README: til tanlash endi sarlavha ostidagi yirik tugmalar (“🌐 Til · Language · Язык”), oʻqilayotgan til belgi va rang bilan ajratilgan.

## [0.13.1] - 2026-12-18

### Qoʻshildi
- Homiylik: repozitoriya sahifasida “Sponsor” tugmasi (`.github/FUNDING.yml`) va README’da GitHub Sponsors havolasi.

## [0.13.0] - 2026-12-18

### Qoʻshildi
- GitHub release’lar: yangi versiya `main`ga tushib, CI oʻtgach, `v<versiya>` tegi va release oʻzi yaratiladi, matni shu fayldagi boʻlimdan olinadi (`.github/workflows/release.yml`, `scripts/release-notes.sh`).
- Image endi versiya tegi bilan ham chiqadi (`ghcr.io/to-rex/torexploy:<versiya>`): oʻrnatishni aniq versiyaga bogʻlash mumkin.
- Savol va gʻoyalar uchun Discussions boʻlimi: README va issue shakllaridan havola.
- Repozitoriya uchun muqova rasmi (`.github/social-preview.png`).

## [0.12.2] - 2026-12-18

### Tuzatildi
- Buyruq oʻziga berilgan kirish maʼlumotini (stdin) oʻqimasdan tugasa, panel jarayoni “write EPIPE” xatosi bilan yiqilishi mumkin edi. Endi bunday holat buyruqning oddiy natijasi sifatida qaytadi. CI’da vaqti-vaqti bilan yiqiladigan testlar ham shu sababdan edi.

## [0.12.1] - 2026-12-18

### Oʻzgardi
- README qayta yozildi: tepada panelning haqiqiy skrinshotlari (yorugʻ va qorongʻi temada), bir buyruqli “Tez boshlash”, “Nega TorexPloy?” boʻlimi, guruhlangan qisqa imkoniyatlar roʻyxati, mundarija, versiya va image nishonlari.
- README ingliz (`README.en.md`) va rus (`README.ru.md`) tillarida ham bor, tepada til havolalari bilan.
- Tafsilotlar `docs/`ga koʻchirildi: `INSTALLATION.md` (oʻrnatish, yangilash, zaxira nusxa, tiklash buyruqlari, qoʻshimcha server), `FEATURES.md` (imkoniyatlarning toʻliq tavsifi), `CONFIGURATION.md` (muhit oʻzgaruvchilari va oʻrnatish skripti sozlamalari).

### Tuzatildi
- Oʻrnatish qoʻllanmasida port (buyruqdagi `2003`) va menyu nomi (“Sozlamalar → Git”) paneldagi bilan mos keltirildi.

## [0.12.0] - 2026-12-18

### Qoʻshildi
- Loyiha MIT litsenziyasi ostida: `LICENSE` fayli, har bir `package.json`da `license` maydoni, image yorligʻida `org.opencontainers.image.licenses`.
- `THIRD_PARTY_NOTICES.md`: image ichidagi dasturlar va barcha npm paketlarining litsenziyalari, matnlari bilan. `npm run notices` uni yangilaydi va MIT bilan mos kelmaydigan litsenziyali paketni rad etadi. Fayl image ichida ham bor (`/app/THIRD_PARTY_NOTICES.md`).
- `SECURITY.md` (zaiflikni yopiq xabar qilish tartibi), `CONTRIBUTING.md` (hissa qoʻshish qoidalari) va shu oʻzgarishlar tarixi.
- CI: har bir push va pull request’da turlar tekshiruvi, testlar, build va litsenziyalar tekshiruvi.
- GitHub’da xato va taklif shakllari, pull request shabloni, Dependabot (npm, GitHub Actions va Docker uchun haftalik yangilanishlar).

### Oʻzgardi
- `npm run bump` “Kutilmoqda” boʻlimini yangi versiya sanasi bilan belgilaydi.
- Lokal vositalar papkalari (`graphify-out/`, `.freebuff/`) repozitoriyadan chiqarildi.

## [0.11.1] - 2026-11-24

### Tuzatildi
- Yangi oʻzbek alifbosi 2026-yil oktabrdagi qonunga moslandi: Oʻ → Ö, Gʻ → Ğ (avval Ō va Ḡ edi). Til nomi “Özbekça”.
- Inglizcha “dashboard” soʻzi oʻzbekcha qoʻshimcha bilan oʻz yozuvida qoladi.

### Oʻzgardi
- Qoʻllanma va ⌘K qidiruvi alifbo va klaviaturaga qaramaydi: “o'chirish”, “ochirish” va “öçiriş” bir xil natija beradi.

## [0.11.0] - 2026-11-24

### Qoʻshildi
- Oʻnta interfeys tili: oʻzbek (yangi lotin, lotin, kirill), qoraqalpoq, rus, ingliz, qirgʻiz, tojik, qozoq va turkman. Interfeys, qoʻllanma, bildirishnomalar va skill nomlari toʻliq tarjima qilingan.
- Sana, nisbiy vaqt va sonlar har tilning oʻz qoidasi boʻyicha, barcha brauzerlarda bir xil.
- Til tanlash: profilda, foydalanuvchi menyusida, kirish sahifasida va ⌘K panelida.

## [0.10.0] - 2026-11-23

### Qoʻshildi
- Loyihani boshqa panelga koʻchirish: bazalar, fayllar, kod va sozlamalar bitta shifrlangan `.torexploy` arxivida. Yuklab olish, havola yoki S3 orqali; `torex export` va `torex import` buyruqlari.

## [0.9.0] - 2026-11-23

### Qoʻshildi
- MCP server va `torex` buyruq qatori: AI agentlar va terminal panelni ulagan odamning huquqlari bilan boshqaradi.

## [0.8.0] - 2026-11-23

### Qoʻshildi
- TorexAi skillari: oʻrnatilgan kutubxona va ishonchli GitHub toʻplamlaridan ekspert yoʻriqnomalar, TorexAi ularni oʻzi topib oʻrnatadi.

## [0.7.0] - 2026-11-23

### Qoʻshildi
- TorexAi suhbatlari kerak boʻlganda ochiladigan panelda; xabarga rasm, PDF va ofis hujjatlarini biriktirish.

## [0.6.0] - 2026-11-23

### Qoʻshildi
- TorexAi: platformani, serverlarni va ilova kodini boshqaradigan yordamchi. Har bir oʻzgarishdan oldin tasdiq soʻraydi.

## [0.5.0] - 2026-11-22

### Qoʻshildi
- Baza konsoli: PostgreSQL, MySQL va MariaDB’ni alohida sahifada koʻrish, soʻrov yozish va tahrirlash.

## [0.4.0] - 2026-11-22

### Qoʻshildi
- GitLab va Bitbucket: token bilan ulash, repozitoriyani roʻyxatdan tanlash, push’da deploy, merge request preview.

## [0.3.0] - 2026-11-22

### Qoʻshildi
- Ilova disklari zaxirasi: jadval boʻyicha nusxa, S3’da saqlash va joyida tiklash.

## [0.2.0] - 2026-11-20

### Qoʻshildi
- Versiyani hamma joyda birdaniga oshiradigan skript (`npm run bump`).

## [0.1.0] - 2026-11-20

Birinchi versiya (2026-yil 4-oktabrdan boshlab yigʻilgan ishlar).

### Qoʻshildi
- Git’dan, Docker image’dan yoki papka/zip yuklab joylashtirish; uzilishsiz deploy, rollback, health-check.
- TorexBuilder, Dockerfile, Nixpacks, Railpack va buildpack’lar bilan yigʻish.
- Caddy orqali avtomatik HTTPS, domenlar, bir bosishda sslip.io manzili.
- Bazalar va servislar, zaxira nusxalar, S3-mos fayl ombori, shablonlar.
- Jamoa va rollar, passkey (WebAuthn), 2FA, unutilgan parolni GitHub yoki passkey orqali almashtirish.
- GitHub App (tashkilotlar bilan), PR preview, Docker Compose, bir nechta server (SSH parol yoki kalit bilan).
- Paneldan yangilash, loglar, metrikalar, audit jurnali, bildirishnomalar.
