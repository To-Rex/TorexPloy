<p align="center"><img src="packages/web/public/favicon.svg" width="80" alt="TorexPloy"></p>

# TorexPloy

[![ci](https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml/badge.svg)](https://github.com/To-Rex/TorexPloy/actions/workflows/ci.yml) [![Litsenziya: MIT](https://img.shields.io/badge/litsenziya-MIT-blue.svg)](LICENSE)

Oʻz serveringizda ishlaydigan PaaS: GitHub repozitoriyasini ulaysiz, TorexPloy uni yigʻadi, uzilishsiz joylashtiradi va HTTPS bilan domen beradi.

- **Joylashtirish:** GitHub App (push → avtomatik deploy, commit status), GitLab (gitlab.com yoki oʻz serveringiz) va Bitbucket access token bilan (repozitoriyani roʻyxatdan tanlash, webhook’ni panel oʻzi qoʻshadi, commit status, MR/PR preview), istalgan Git URL (yopiq repo uchun deploy kaliti), Docker image yoki papka/zip yuklash (Netlify Drop kabi: brauzerga tashlang yoki `curl` bilan yuboring).
- **Yigʻish usullari:** TorexBuilder, repodagi Dockerfile (`--target` bosqichi bilan), Nixpacks, Railpack, Heroku yoki Paketo buildpack’lari, statik sayt. Sirlar buyruq qatoriga tushmaydi, build maqsad serverda boʻladi. Deploy’dan oldin yigʻish rejasini (stack, buyruqlar, Dockerfile, ogohlantirishlar) koʻrish mumkin.
- **TorexBuilder:** stack’ni oʻzi aniqlab, kichik va xavfsiz image yigʻadi. Node/Bun (Next.js, Nuxt, SvelteKit, Remix, Astro, Angular, NestJS, Vite va boshqa SPA’lar, monorepo’lar), Python (Django, FastAPI, Flask, Celery), Go, Rust, PHP/Laravel, Ruby/Rails, Java (Spring Boot, Quarkus), Clojure, .NET, Elixir/Phoenix, Gleam, Dart/Flutter, Swift, Crystal, Nim, Haskell, Deno, statik sayt. Versiyalar `.tool-versions`, `.nvmrc`, `go.mod` kabi fayllardan olinadi; `torexploy.json` orqali buyruqlar, versiyalar va apt paketlar beriladi; dev bogʻliqliklar runtime’ga oʻtmaydi, konteyner root’siz ishlaydi.
- **Ishlash:** uzilishsiz (rolling) yoki recreate strategiyasi, health-check, replikalar, avtomatik qayta ishga tushirish, bir bosishda rollback, self-heal.
- **Tarmoq:** Caddy orqali avtomatik HTTPS (Let’s Encrypt), DNS va sertifikat holatini real tekshirish, avtomatik domenlar.
- **Servislar:** PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Ilovaga ulash, zaxira nusxa va tiklash.
- **Baza konsoli:** PostgreSQL, MySQL va MariaDB uchun pgAdmin uslubidagi alohida sahifa: obyektlar daraxti, jadval maʼlumotlarini filtrlash, saralash va tahrirlash (bitta tranzaksiyada saqlanadi), CSV import/eksport, tuzilma va DDL, avtomatik toʻldiruvchi SQL muharriri, EXPLAIN rejasi daraxti, tranzaksiyalar, jonli grafiklar, seanslar va rollarni boshqarish.
- **TorexAi:** panelga oʻrnatilgan AI yordamchi. Oddiy tilda yozasiz, u platformani (loyihalar, deploy, domenlar, oʻzgaruvchilar, bazalar, zaxiralar, jamoa, tokenlar), serverlarni (shell) va ilova kodini (tahrirlab qayta joylashtirish) boshqaradi. Claude, ChatGPT, Grok, Deploy yoki OpenAI formatidagi istalgan provayder ulanadi. Har bir amal foydalanuvchining oʻz roli bilan bajariladi, oʻzgarishlar oldin tasdiq soʻraydi, bajarilgan amallarni orqaga qaytarish mumkin, maxfiy qiymatlar modelga yashirib beriladi.
- **Ilova disklari zaxirasi:** disk (volume) fayllari jadval boʻyicha yoki qoʻlda `.tar.gz` qilib olinadi, S3’ga ham yuboriladi; kerak boʻlsa nusxa paytida ilova pauza qilinadi; tiklashdan oldin hozirgi holat saqlab qoʻyiladi.
- **Fayl ombori:** S3-mos obyekt ombori (SeaweedFS) bir bosishda: bucket’lar va fayl brauzeri, vaqtinchalik (presigned) havolalar, cheklangan kirish kalitlari, ochiq bucket’lar, domen orqali HTTPS bilan tashqi kirish; boshqa servislarning zaxira nusxalari shu omborga yoziladi.
- **Kuzatuv:** real vaqtdagi build va runtime loglar (qidiruv, daraja boʻyicha filtr, replika va vaqt oraligʻi tanlovi, pauza, nusxalash, yuklab olish, toʻliq ekran), CPU/RAM/disk/tarmoq metrikalari, audit jurnali.
- **Jamoa:** rollar (egasi/admin/dasturchi/kuzatuvchi), taklifnomalar, passkey (barmoq izi, yuz yoki PIN bilan parolsiz kirish), 2FA (TOTP), unutilgan parolni GitHub yoki passkey orqali tasdiqlab almashtirish, API tokenlar, GitHub orqali kirish.
- **Bir nechta server:** SSH orqali qoʻshiladi. Masofaviy serverga faqat Docker kerak, agent oʻrnatilmaydi.
- **PR preview:** har bir pull request alohida manzilda vaqtinchalik nusxa sifatida ochiladi (`pr-7-web-…`): yangi push’da qayta joylashtiriladi, PR yopilganda oʻchiriladi, manzil PR’ga izoh sifatida yoziladi. Ota ilovaning sozlamalari, oʻzgaruvchilari va bazalari ishlatiladi, ustidan alohida preview oʻzgaruvchilari qoʻyiladi. Fork’dan kelgan PR’lar sirlar xavfsizligi uchun joylashtirilmaydi.
- **Docker Compose:** bir nechta servisdan iborat steklar, fayl panelda yoki repozitoriyada; har bir servisga domen, log va terminal.
- **Domenlar:** yoʻl boʻyicha marshrutlash (`example.uz/api`), prefiksni olib tashlash, www → asosiy domenga yoʻnaltirish.
- **Zaxira nusxalar S3’ga:** AWS S3, Cloudflare R2, Backblaze B2, MinIO; server yoʻqolsa ham tiklash mumkin.
- **Xususiy registrlar:** GHCR, GitLab, Docker Hub yoki oʻz registringiz logini (saqlashdan oldin tekshiriladi); image ilovalar, Dockerfile’dagi `FROM` va compose’dagi image’lar shu login bilan tortiladi.
- **Jamoa boʻyicha roʻyxatlar:** barcha loyihalardagi deploy’lar (holat boʻyicha filtr) va barcha cron vazifalar bir joyda.
- **Vaqt zonasi:** instansiya uchun bitta IANA zonasi (Sozlamalar’da tanlanadi, dastlab `PLOY_TIMEZONE`dan). Paneldagi sanalar shu zonada koʻrsatiladi; platforma yaratadigan har bir konteyner — ilovalar, cron ishlari, compose servislari, bazalar, shablonlar — `TZ` oʻzgaruvchisini oladi (ilovaning yoki compose faylining oʻz `TZ`si ustun); cron vazifalar va zaxira nusxa jadvallari shu zonaning devor soati boʻyicha hisoblanadi (DST oʻtishlari Vixie cron kabi: 02:30 bahorgi boʻshliqqa tushsa, keyingi haqiqiy daqiqada ishlaydi; kuzgi takrorlanadigan soatda ikki marta ishlamaydi). Zona oʻzgarganda jadvallar darhol qayta hisoblanadi, ishlab turgan konteynerlar esa yangi `TZ`ni keyingi deploy yoki qayta yaratishda oladi.
- **Serverdagi konteynerlar:** barcha konteynerlar roʻyxati (egasi bilan), loglar, qayta ishga tushirish.
- **Shablonlar:** n8n, Uptime Kuma, Grafana, Umami, Metabase, Vaultwarden, Gitea, WordPress, Ghost, Directus, NocoDB, Docmost va boshqalar bir bosishda: kerakli baza, disk va parollar avtomatik yaratiladi.
- **Veb-terminal:** ilova yoki baza konteyneriga brauzerdan kirish (replika va shell tanlash, audit).
- **Bildirishnomalar:** Telegram, Discord, Slack va imzolangan webhook: xato joylashtirish, crash-loop, zaxira nusxa xatosi, server uzilishi.
- **Proksi:** har bir domen qaysi konteynerga yoʻnaltirilgani, Caddy konfiguratsiyasini koʻrish va uni qayta yuklash.
- **Interfeys:** Dokploy uslubida, minimalistik: och fon ustida sarlavha va oq kartalar, ortiqcha ramkalarsiz.
  - Guruhlangan yon panelni ikonkalar qatoriga yigʻish mumkin.
  - Kam kerak boʻladigan sozlamalar yashirin turadi, saqlash paneli faqat oʻzgarish boʻlganda chiqadi.
  - Loyiha sahifasida barcha xizmatlar bitta panjarada, ularni belgilab birdaniga boshqarish mumkin.
  - Ilova sahifasi tablarga boʻlingan: Umumiy, Oʻzgaruvchilar, Domenlar, PR preview, Joylashtirishlar, Loglar, Monitoring, Cron vazifalar, Kengaytirilgan.
  - Oʻnta til (oʻzbek uch alifboda, qoraqalpoq, rus, ingliz, qirgʻiz, tojik, qozoq, turkman; pastda “Tillar” boʻlimi). Temalar: yorugʻ, qorongʻi va tizim. ⌘K buyruqlar paneli bor.

Arxitektura va dizayn qarorlari: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Oʻrnatish

Talablar: 64-bit Linux server (Ubuntu 22.04+ yoki Debian 12+ tavsiya etiladi), kamida 2 GB RAM, ochiq 80 va 443 portlar, root kirish.

```sh
curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \
  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh
```

`TORXPLOY_PORT` — domen sozlanguncha panel ochiladigan port (standart `3000`, `0` — ochilmaydi); `TORXPLOY_REF` — branch (standart `main`); `TORXPLOY_IMAGE` — serverda yigʻish oʻrniga tayyor image. Repozitoriyani oʻzingiz klon qilib ham oʻrnatish mumkin:

```sh
git clone https://github.com/To-Rex/TorexPloy.git && cd TorexPloy
sudo sh deploy/install.sh
```

Skript kerak boʻlsa Docker’ni oʻrnatadi, control-plane image’ini yigʻadi va `ploy-control` konteynerini ishga tushiradi. Soʻng:

1. `http://<server-ip>:3000` manzilini oching va administrator hisobini yarating.
2. **Sozlamalar → Veb-server** boʻlimida panel domenini kiriting (masalan, `deploy.example.uz`; A yozuvi serverga yoʻnaltirilgan boʻlishi kerak). Shundan keyin panel HTTPS orqali ochiladi.
   Domeningiz boʻlmasa, shu sahifadagi **sslip.io manzilidan foydalanish** havolasini bosing: `<IP>.sslip.io` nomi serverga oʻzi yoʻnaladi va sertifikat avtomatik olinadi (80 va 443 portlar ochiq boʻlishi kerak). IP manzil orqali kirish har doim ishlaydi.
3. Ixtiyoriy: ilovalar uchun wildcard domen (`*.apps.example.uz`) qoʻshing. Har bir yangi ilova avtomatik manzil oladi.
4. **Sozlamalar → Git integratsiyasi** boʻlimida “GitHub App yaratish” tugmasini bosing. Ilova sizning nomingizdan yaratiladi, webhook avtomatik sozlanadi.
   App ochiq (public) qilib yaratiladi, shuning uchun uni keyin siz boshqaradigan istalgan hisob yoki tashkilotga oʻrnatish mumkin (“Hisob yoki tashkilotga oʻrnatish”). Tashkilot nomidan yaratish uchun “Tashkilot”ni tanlab login’ini kiriting (unda egasi boʻlishingiz kerak). Tashkilot egasi oʻrnatish soʻrovini keyinroq tasdiqlasa, oʻrnatish “Kutilayotgan oʻrnatishlar”da chiqadi va bir bosishda jamoaga biriktiriladi.
   Oldingi versiyalarda yaratilgan App yopiq (private) boʻlib, faqat oʻz hisobiga oʻrnatiladi: panel buni koʻrsatadi; GitHub’da App sozlamalaridan (Advanced → Make public) uni ochiq qiling yoki uzib, tashkilot nomidan qayta yarating.
   GitHub App bu versiyadan oldin yaratilgan boʻlsa, PR preview uchun uning sozlamalarida **Pull requests: Read and write** ruxsatini va **Pull request** hodisasini yoqing, soʻng oʻrnatishda yangi ruxsatni tasdiqlang.

Domen sozlangandan keyin ochiq portni yopib qoʻyish mumkin: xuddi shu oʻrnatish buyrugʻini `TORXPLOY_PORT=0` bilan va oxirida `sh -s update` deb ishga tushiring (klon qilingan boʻlsa: `sudo TORXPLOY_PORT=0 sh deploy/install.sh update`).

### Yangilash

Panel oʻzini oʻzi yangilaydi. Kuzatilayotgan branch (`main`) oldinga ketganini har 6 soatda GitHub orqali tekshiradi; yangi commit bor boʻlsa yon panelda **Yangilanish mavjud** tugmasi chiqadi, **Sozlamalar → Veb-server** boʻlimida esa oʻzgarishlar roʻyxati va **Yangilash** tugmasi. Yangilashni instansiya administratori va uning jamoasidagi admin yoki egalar boshlay oladi; ular oynani yon panel pastidagi versiya yozuvini bosib ham ochadi. Boshqa jamoaning egasi yangilanishni koʻradi, lekin boshlay olmaydi. Bosilganda `ploy-updater` nomli vaqtinchalik konteyner ishga tushadi: u yangi image’ni tayyorlaydi, `ploy-control`ni xuddi shu portlar, disklar va tarmoqlar bilan qayta yaratadi, `/api/health` javob berishini kutadi va eskisini oʻchiradi. Yangi versiya koʻtarilmasa, eskisi qaytariladi va xato paneldagi holatda koʻrinadi. Ilovalar, bazalar va proxy bu vaqtda toʻxtamaydi; panelning oʻzi bir necha soniya ochilmaydi.

Versiya raqami (`package.json`, yon panel pastida koʻrinadi) har bir oʻzgarish bilan oshadi: tuzatish uchun oxirgi raqam (`npm run bump -- patch`), yangi imkoniyat uchun oʻrtadagisi (`npm run bump -- minor`). Yangilanishni panel bu raqamga emas, commit’larga qarab topadi; raqam odamlar uchun, nima ishlayotganini bir qarashda bilish uchun.

Ikki rejim bor:

- **Manbadan (default).** `install.sh` qaysi GitHub repozitoriya va branch’dan qurgan boʻlsa (`PLOY_UPDATE_REPO`, `PLOY_UPDATE_BRANCH`), yangilovchi shu branch’ning yangi commit’ini klon qilib, image’ni serverning oʻzida yigʻadi (`torexploy:latest`).
- **Tayyor image.** Oʻrnatishda `TORXPLOY_IMAGE=ghcr.io/to-rex/torexploy:main` berilgan boʻlsa, yangilovchi shu image’ni qayta tortadi (`PLOY_UPDATE_IMAGE`). GHCR’dagi paket ochiq boʻlishi kerak (yopiq paket uchun serverda `docker login ghcr.io` qilingan boʻlishi kerak). Image har `main` push’ida GitHub Actions (`.github/workflows/image.yml`) orqali `linux/amd64` va `linux/arm64` uchun quriladi.

Qoʻlda yangilash ham ishlaydi:

```sh
git pull && sudo sh deploy/install.sh update
```

Ikkala yoʻlda ham faqat control-plane konteyneri almashtiriladi. Docker’siz ishga tushirilgan panel (ishlab chiqish) `manual` rejimda: yangilanish haqida xabar beradi, lekin oʻzi qoʻllay olmaydi.

### Zaxira nusxa

Barcha holat `/var/lib/torexploy` katalogida saqlanadi: SQLite bazasi, `secret.key` (shifrlash kaliti), loglar va DB zaxira nusxalari. Ishlab turgan tizimdan izchil nusxa olish:

```sh
docker exec ploy-control node packages/server/src/cli.ts backup /var/lib/torexploy/torexploy-backup.db
```

`secret.key` faylisiz saqlangan sirlar (env oʻzgaruvchilar, SSH kalitlar, parollar) ochilmaydi. Uni baza bilan birga saqlang.

### Tiklash buyruqlari

Parol esdan chiqqan, lekin panelga GitHub yoki passkey bilan kira olsangiz, buyruq kerak emas: Sozlamalar → Xavfsizlik sahifasida **Parolni unutdingizmi?** havolasini bosib, oʻzingizni bogʻlangan GitHub hisobi yoki passkey bilan tasdiqlang va yangi parol oʻrnating. Panelga umuman kira olmasangiz:

```sh
docker exec ploy-control node packages/server/src/cli.ts reset-password admin@example.uz
docker exec ploy-control node packages/server/src/cli.ts disable-2fa admin@example.uz
docker exec ploy-control node packages/server/src/cli.ts info
```

## Qoʻshimcha server ulash

**Serverlar → Server qoʻshish** boʻlimida IP manzil, SSH port va foydalanuvchini kiriting, soʻng serverga qanday kirishni tanlang:

- **Parol bilan** — eng oson yoʻl. Parol faqat bir marta, TorexPloy oʻzi yaratgan ed25519 kalitni serverdagi `~/.ssh/authorized_keys` ga yozish uchun ishlatiladi va saqlanmaydi; keyingi ulanishlar faqat kalit bilan. Serverda parol bilan kirish oʻchirilgan boʻlsa (`PasswordAuthentication no`), panel buni aytadi — keyingi usullardan birini tanlang.
- **Shaxsiy kalit bilan** — oʻz kalitingizni (OpenSSH yoki PEM: `id_ed25519`, `id_rsa`) joylashtiring; parol bilan himoyalangan boʻlsa, parolini ham kiriting. Kalit parolsiz holga keltirilib, shifrlangan holda saqlanadi.
- **Kalitni qoʻlda qoʻshish** — TorexPloy kalit yaratadi va uni `authorized_keys` ga qoʻshish buyrugʻini koʻrsatadi; keyin “Ulanishni tekshirish”ni bosing.

Parol yoki kalit kiritilganda server darhol, orqa fonda tekshiriladi (sahifada “Ulanmoqda” holati koʻrinadi). Keyinchalik “Ulanishni tahrirlash” orqali parol yoki kalitni qaytadan berish mumkin — masalan, birinchi urinishda parol notoʻgʻri boʻlsa. Tekshiruvda:

- host kaliti saqlanadi (keyingi ulanishlarda qatʼiy tekshiriladi);
- Docker tekshiriladi (yoʻq boʻlsa, bir bosishda oʻrnatish mumkin);
- serverda platforma tarmogʻi va Caddy proxy ishga tushiriladi.

## Papka yoki zip yuklab joylashtirish

Repozitoriyasiz ham joylashtirish mumkin — Netlify Drop kabi. **Yangi ilova** oynasida manba sifatida **Fayl yuklash**ni tanlang va tayyor sayt papkasini yoki loyihaning `.zip` arxivini oynaga tashlang (yoki “Papka tanlash” / “Zip tanlash” tugmalaridan foydalaning):

- papka brauzerning oʻzida zip qilinadi (`node_modules`, `.git` va tizim fayllari oʻtkazib yuboriladi) va bitta fayl sifatida yuklanadi; jarayon foizlarda koʻrinadi;
- arxiv ichida bitta papka boʻlsa (Finder/Explorer’ning “Compress”i shunday qiladi), uning ichi loyiha ildizi hisoblanadi;
- yuklash tugashi bilan joylashtirish boshlanadi: stack avtomatik aniqlanadi (oddiy `index.html` papkasi — Caddy orqali statik sayt, `package.json` yoki Dockerfile bor loyiha — odatdagidek yigʻiladi), yigʻish usuli va ildiz katalogni oʻzgartirish mumkin;
- keyingi versiyani ilovaning **Umumiy → Manba** kartasiga tashlang: eski versiyalar “Joylashtirishlar”da qoladi, bir bosishda qaytish mumkin; “Joylashtirish” tugmasi joriy arxivni qaytadan yigʻadi.

Terminal yoki CI’dan API token bilan (Profil → API tokenlar):

```sh
zip -r site.zip .
curl -X POST "https://panel.example.uz/api/applications/<APP_ID>/upload?name=site.zip" \
  -H "Authorization: Bearer ploy_..." -H "Content-Type: application/zip" --data-binary @site.zip
```

Chegaralar: arxiv 512 MB gacha, ochilganda 2 GB va 50 000 faylgacha. Arxivlar boshqaruv serverida `uploads/<app>/` papkasida saqlanadi; har bir ilova uchun faqat joriy arxiv qoladi (orqaga qaytish image’lar orqali ishlaydi).

## Fayl ombori

**Loyiha → Yaratish → Fayl ombori** — SeaweedFS asosidagi S3-mos obyekt ombori, bir bosishda ishga tushadi. Fayllar servisning diskida (Docker volume) saqlanadi, S3 porti (8333) faqat loyiha tarmogʻida ochiq; root kalitlar boshqa servislardagi kabi “Ulanish ma’lumotlari” boʻlimida.

- **Ilovadan ulanish.** Ilovaning “Oʻzgaruvchilar” tabida omborni ulang: `S3_ENDPOINT` (`http://<slug>:8333`), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION` (`us-east-1`), `S3_FORCE_PATH_STYLE=true`, `S3_BUCKET` va `AWS_ENDPOINT_URL`/`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_REGION` kiritiladi. Manzil har doim path-style: `endpoint/bucket/kalit`.
- **Bucket va fayllar.** Panelda bucket yaratish, papkalar, yuklash (5 GB gacha) va yuklab olish, bir nechta faylni yoki butun papkani oʻchirish. Boʻsh boʻlmagan bucket faqat “majburan” oʻchiriladi.
- **Tashqi kirish.** Ombor sahifasida domen biriktiring (`files.example.uz`, avtomatik HTTPS; yoki “Manzil yaratish”) yoki umumiy port oching. Shundan keyin vaqtinchalik havolalar (presigned URL) ishlaydi: brauzer faylni panelsiz, toʻgʻridan-toʻgʻri omborga yuklaydi yoki undan yuklab oladi.
- **Ochiq bucket.** “Ochiq” belgisi qoʻyilgan bucket’dagi fayllar kalitsiz oʻqiladi (`https://files.example.uz/site/logo.png`) — statik fayllar va rasmlar uchun. Yozish baribir kalit talab qiladi.
- **Kalitlar.** Admin har bir ilova yoki hamkor uchun alohida kalit yaratadi: faqat oʻqish yoki oʻqish+yozish, barcha bucket’lar yoki tanlanganlari. Maxfiy kalit faqat yaratilganda bir marta koʻrsatiladi; kalit bekor qilinganda darhol ishlamay qoladi.
- **Zaxira nusxalar shu omborga.** Ombor sahifasida “Zaxira manzilini yaratish”: `backups` bucket’i, faqat unga ruxsatli kalit va S3 manzil yaratiladi. Soʻng baza sozlamalarida shu manzilni tanlang — nusxalar serverdan tashqari omborga ham tushadi. Manzil oʻchirilganda kalit ham bekor qilinadi.

Mijozlar (kalitlarni panelning “Kalitlar” boʻlimidan oling):

```sh
# AWS CLI
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… AWS_REGION=us-east-1 aws --endpoint-url https://files.example.uz s3 cp rasm.png s3://photos/avatars/rasm.png
# rclone
rclone config create ombor s3 provider=Other endpoint=https://files.example.uz access_key_id=… secret_access_key=… force_path_style=true
rclone sync ./public ombor:site
```

```python
import os, boto3  # kalitlar AWS_* oʻzgaruvchilardan olinadi
s3 = boto3.client("s3", endpoint_url=os.environ["S3_ENDPOINT"], region_name="us-east-1")
s3.upload_file("rasm.png", "photos", "avatars/rasm.png")
url = s3.generate_presigned_url("get_object", Params={"Bucket": "photos", "Key": "avatars/rasm.png"}, ExpiresIn=3600)
```

```js
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
const s3 = new S3Client({ endpoint: process.env.S3_ENDPOINT, region: 'us-east-1', forcePathStyle: true,
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY } });
await s3.send(new PutObjectCommand({ Bucket: 'photos', Key: 'avatars/rasm.png', Body: data, ContentType: 'image/png' }));
```

Laravel: `config/filesystems.php` dagi `s3` diski uchun `AWS_ENDPOINT=${S3_ENDPOINT}`, `AWS_USE_PATH_STYLE_ENDPOINT=true`, `AWS_BUCKET=photos`, `AWS_DEFAULT_REGION=us-east-1` — kalitlar bogʻlanganda `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` sifatida oʻzi keladi. Ilova ichidan presigned havola yaratish uchun `S3_ENDPOINT` oʻrniga omborning umumiy manzilini (`https://files.example.uz`) bering — ichki manzil brauzerdan ochilmaydi.

## Baza konsoli

PostgreSQL, MySQL yoki MariaDB sahifasidagi **Bazani boshqarish** tugmasi alohida ish joyini ochadi (`/services/<id>/database`).

- **Ulanish.** Panel bazaga ochiq port orqali emas, loyiha tarmogʻida har bir ulanish uchun ishga tushadigan kichik yordamchi konteyner (`nc`, proxy image’dan) orqali ulanadi va PostgreSQL hamda MySQL protokollarida oʻzi gaplashadi. Tashqi port shart emas, SSH orqali ulangan serverlarda ham ishlaydi. PostgreSQL’ga servis foydalanuvchisi, MySQL/MariaDB’ga `root` bilan ulanadi.
- **Imkoniyatlar.** Obyektlar daraxti (sxemalar, jadvallar, koʻrinishlar, ketma-ketliklar, funksiyalar, triggerlar, kengaytmalar), jadval maʼlumotlari (server tomonida sahifalash, saralash, filtrlar, `WHERE`, kataklarni tahrirlash, qator qoʻshish/oʻchirish — hammasi bitta tranzaksiyada), tuzilma (ustunlar, indekslar, cheklovlar, triggerlar, statistika) va DDL, SQL muharriri (ranglash, jadval/ustun takliflari, Ctrl+Enter, xato joyini chizish, tarix, .sql fayllar), EXPLAIN / EXPLAIN ANALYZE rejasi daraxt koʻrinishida, har tabning oʻz ulanishi va tranzaksiyasi, “faqat oʻqish” rejimi, CSV/JSON/INSERT eksport va CSV import, seanslar (bekor qilish, uzish), rollar va foydalanuvchilar, bazalar yaratish va oʻchirish, jonli grafiklar.
- **Huquq va audit.** Konsol `developer` roli bilan ochiladi (kirish maʼlumotlarini koʻrish bilan teng). Maʼlumotni oʻzgartiruvchi soʻrovlar, tahrirlangan qatorlar, eksport va seanslarni uzish audit jurnaliga yoziladi (soʻrov matni va qiymatlarsiz).
- **Cheklovlar.** Bir natijada 10 000 qatorgacha (standart 1 000), uzun kataklar qisqartiriladi; soʻrov vaqt chegarasidan oshsa serverda bekor qilinadi; 20 daqiqa harakatsiz tab ulanishi yopiladi (ochiq tranzaksiya bekor boʻladi).

## TorexAi

Yon paneldagi **TorexAi** sahifasi: platforma va serverlarni oddiy tilda boshqaradigan yordamchi. Uni instansiya administratori bir marta sozlaydi (**Sozlamalar → TorexAi**), shundan keyin har bir foydalanuvchi oʻz roli doirasida ishlatadi.

- **Provayderlar.** Claude (Anthropic, rasmiy SDK orqali), ChatGPT (OpenAI), Grok (xAI), Deploy (deploy.com) va OpenAI formatidagi istalgan API (OpenRouter, DeepSeek, Ollama). Kalit kiritiladi, “Tekshirish” modellar roʻyxatini oladi, foydalanuvchilarga ochiq modellar belgilanadi. Kalitlar instansiya kaliti bilan shifrlab saqlanadi va panelga qaytarilmaydi.
- **Nima qila oladi.** Panelning oʻz API’si orqali dashboard’dagi deyarli hamma amal (loyiha, ilova, deploy, rollback, domen, oʻzgaruvchilar, disklar, cron, bazalar va SQL, fayl ombori, zaxiralar, serverlar, jamoa, API tokenlar, sozlamalar); serverda shell buyruqlari; konteyner ichida buyruq; server, konteyner va kod fayllarini oʻqish va tahrirlash; loglarni oʻqish va deploy tugashini kutish; ilova kodini ishchi nusxada tahrirlab, diff koʻrsatib, qayta joylashtirish va (ruxsat boʻlsa) repozitoriyaga push qilish; yuklab olinadigan fayl va rasm yaratish; javob ichida grafiklar.
- **Fayl va suratlar.** Xabarga 10 tagacha fayl (har biri 20 MB gacha) biriktiriladi: tugma orqali, suhbat oynasiga tashlab yoki Ctrl+V bilan joylab. Suratlarni model koʻradi (yuborishdan oldin brauzerda 2000 pikselgacha kichraytiriladi, bu tokenni tejaydi); PDF’ni Claude va ChatGPT asl holida oʻqiydi; Word, Excel, PowerPoint va OpenDocument fayllaridan matn ajratib olinadi; ZIP arxivning tarkibi roʻyxat qilinadi; matn va kod fayllari toʻgʻridan-toʻgʻri oʻqiladi. Faqat fayldan iborat xabar ham yuboriladi. Suhbatlar tarixi sahifada joy egallamaydi: **Suhbatlar** tugmasi bilan yon panel sifatida ochiladi.
- **Skillar.** Skill — tajribali mutaxassisning ish usuli (Agent Skills formatidagi `SKILL.md`). Panel bilan 18 ta ichki skill keladi: server xavfsizligi auditi va himoyalash, buzib kirish izlarini tekshirish, hujumga javob (DDoS, parol terish), Docker xavfsizligi, sirlar sizib chiqishi, kutubxonalardagi zaifliklar (CVE), loyiha kodini tahlil qilish, deploy xatosini aniqlash, server tezligi, disk joyini boʻshatish, PostgreSQL va MySQL tezligi, backup va tiklashni sinash, domen va SSL, loglar boʻyicha tekshiruv, boshqa serverga koʻchirish, kuzatuv va ogohlantirishlar. Har bir xabar oʻzbek, rus yoki ingliz tilida boʻlishidan qatʼi nazar mos skillar bilan solishtiriladi va eng moslari modelga aytiladi; model `skill` asbobi bilan oʻzi ham qidiradi. Ichki kutubxona va administrator ishongan GitHub repozitoriylaridagi (boshida `anthropics/skills` va `trailofbits/skills`, roʻyxat har kuni yangilanadi) skill kerak boʻlganda oʻzi oʻrnatiladi. Matnida shubhali joyi bor skill (qoidalarni bekor qilishga urinish, ruxsatni chetlab oʻtish, maʼlumotni tashqariga yuborish, internetdan skriptni koʻrmasdan ishga tushirish, yashirin belgilar, kirish kaliti qoʻshish) oʻzi oʻrnatilmaydi va instansiya administratorining tasdigʻini kutadi. Skill faqat maslahat: ruxsat soʻrash, rol chegaralari va sirlarni yashirish qoidalarini oʻzgartirmaydi. **Sozlamalar → TorexAi → Skillar** sahifasida avtomatik oʻrnatishni oʻchirish, skillni oʻchirib qoʻyish, katalogdan oʻrnatish, manba qoʻshish va jamoaning oʻz skillini yozish mumkin.
- **Ruxsat.** Har bir chaqiruv foydalanuvchining oʻz roli bilan, dashboard bosganda ishlaydigan oʻsha tekshiruvlardan oʻtadi. Oʻqish amallari darhol bajariladi; oʻzgartiruvchi amal kartada koʻrsatiladi va **Ruxsat berish** kutadi; oʻchirish, xavfli buyruqlar va repozitoriyaga push har doim soʻraladi (“oddiy oʻzgarishlarni soʻramaslik” yoqilgan boʻlsa ham). Server shell’i: SSH server uchun jamoa admini, umumiy lokal server uchun faqat instansiya administratori. Kirish, parol, 2FA, passkey, sessiyalar va TorexAi’ning oʻz sozlamalari yordamchiga yopiq.
- **Orqaga qaytarish.** Sozlama oʻzgarsa avvalgi qiymatlar, yaratilgan narsa boʻlsa oʻchirish, deploy boʻlsa avvalgi versiyaga rollback, fayl yozilsa avvalgi matni saqlanadi. Karta ostidagi **Orqaga qaytarish** tugmasi yoki “buni qaytar” deb yozish kifoya. Oʻchirish va shell buyruqlari qaytarilmaydi, shuning uchun ular har doim soʻraladi.
- **Maxfiylik.** Suhbat matni va asboblar natijasi tanlangan provayderga yuboriladi. Parol, token va kalitlar modelga `[hidden]` koʻrinishida beriladi; foydalanuvchi oʻz ekranida toʻliq koʻradi. Model qiymatning oʻzini soʻrasa, bu alohida tasdiq talab qiladi.
- **Token tejash.** Barcha foydalanuvchilar uchun bir xil tizim koʻrsatmasi va asboblar roʻyxati (provayder keshi ishlaydi), API hujjati soʻrov boʻyicha qidiriladi, uzun natijalar kesiladi va kerak boʻlsa boʻlaklab oʻqiladi, suhbat belgilangan chegaradan oshsa qisqa xulosaga almashtiriladi. Kunlik token chegarasi va sarf statistikasi sozlamalarda.
- **Audit.** TorexAi orqali qilingan API chaqiruvlari odatdagi audit yozuvlarida `viaAi` belgisi bilan, shell, fayl yozish, kod deploy/push, tasdiqlash va rad etish esa alohida yozuvlar bilan qayd etiladi.

## CLI va MCP

**Sozlamalar → CLI va MCP** sahifasi: TorexPloy’ni terminaldan va tashqi AI agentlardan boshqarish.

- **torex (CLI).** Panelning oʻzi tarqatadi: `curl -fsSL https://<panel>/cli/install.sh | sh` (macOS, Linux), `irm https://<panel>/cli/install.ps1 | iex` (Windows) yoki `npm install -g https://<panel>/cli/torexploy-cli.tgz`. Node.js 20+ kerak, boshqa hech narsa. `torex login https://<panel>` brauzerni ochadi: terminaldagi kod sahifadagi kod bilan mosligi tekshiriladi, jamoa va ruxsat darajasi tanlanadi, token brauzer orqali emas, terminalning oʻziga beriladi. Buyruqlar: `status`, `apps`, `services`, `servers`, `link` (papkani ilovaga bogʻlash), `deploy` (build logini oxirigacha kuzatib), `up` (papka kodini `.gitignore` boʻyicha yigʻib yuklaydi va deploy qiladi; `.env` fayllar yuklanmaydi), `logs -f`, `deployments`, `rollback`, `restart/stop/start`, `env set/unset/pull/push`, `domains add/remove`, `open`, `ai` (TorexAi terminalda, qadamlarni y/n bilan tasdiqlab), `mcp`, `api`, `completion`. CI uchun `TOREX_URL` + `TOREX_TOKEN`; `--json` mashina oʻqiydigan chiqish.
- **MCP server.** `https://<panel>/mcp` (Streamable HTTP). Claude Code, Claude (Desktop va claude.ai), Cursor, VS Code, Windsurf, Codex va boshqa MCP mijozlari ulanadi: OAuth bilan (ilova brauzerda ruxsat soʻraydi), token bilan yoki `torex mcp` (stdio) orqali. Protokolning ikkala davri qoʻllanadi: 2026-07-28 (stateless, `server/discover`) va `initialize` bilan ochiladigan 2025-11-25 … 2024-11-05.
- **Agent nimaga ega.** TorexAi’ning asboblari (platforma xaritasi, API, loglar, deployni kutish, server va konteyner buyruqlari, fayllar, kod, undo, skillar), skillar MCP promptlari sifatida, platforma xaritasi va loglar resurs sifatida.
- **Ruxsat va xavfsizlik.** Har bir ulanish token: shaxs, jamoa va ruxsat darajasi (`read` faqat oʻqiydi, `write` oʻzgartiradi lekin oʻchirmaydi, `full` rol ruxsat bergan hamma narsa). Bu daraja REST API’da ham amal qiladi. Oʻchirish, maʼlumotni yoʻqotish yoki sirni koʻrsatish kabi qadam avval nima boʻlishini aytadi va foydalanuvchining aniq “ha”sini kutadi (mijoz oʻz oynasini koʻrsata olsa, oʻsha yerda soʻraladi). OAuth: PKCE S256, refresh token aylanishi, `iss`, ilova roʻyxatdan oʻtishi (DCR) yoki oʻz tavsifi manzili (CIMD, faqat ochiq manzillardan, tizimga kirgan odam koʻrganda olinadi). Ulangan ilovalar, ular qilgan har bir qadam (undo bilan) va ulanishni uzish shu sahifada; audit jurnalida `viaMcp` belgisi.

## Loyihani boshqa panelga koʻchirish

**Koʻchirish** sahifasi (`/transfers`) va loyiha menyusidagi **Eksport qilish**: loyiha butunligicha boshqa TorexPloy panelga oʻtadi.

- **Eksport.** Loyiha bitta `.torexploy` arxivga yigʻiladi: ilovalar va ularning sozlamalari, oʻzgaruvchilar (`.env` matni bilan), domenlar, volumelar, cron vazifalar, bogʻlanishlar, deploy kalitlari; maʼlumotlar bazalari (PostgreSQL, MySQL, MariaDB, MongoDB dump bilan, qolganlari fayllari bilan), fayl omborlari (bucketlar, fayllar, kirish kalitlari), ilovalar kodi (ishlab turgan commit yoki yuklangan arxiv) va xohlasa tayyor imagelar. Arxiv AES-256-GCM bilan shifrlanadi (scrypt, 1 MiB boʻlaklar, har boʻlak autentifikatsiyalangan): parolni panel yaratadi yoki oʻzingiz berasiz.
- **Olib oʻtish.** Faylni yuklab olish (uzilsa davom etadi), **koʻchirish havolasi** (boshqa panel arxivni toʻgʻridan-toʻgʻri tortib oladi, parol havolaning `#` qismida, 24 soat yoki bekor qilinguncha ishlaydi) yoki S3 manziliga nusxa.
- **Import.** Arxiv yuklanadi (fayl, havola yoki S3), parol bilan ochiladi va reja koʻrsatiladi: qaysi server, loyiha nomi, har bir ilova kodi qayerdan (bir xil GitHub hisobi ulangan boʻlsa repozitoriyga bogʻlanadi, boʻlmasa arxivdagi koddan, tayyor image boʻlsa yigʻmasdan), band domen va portlar. Import avval butun arxivni tekshiradi, keyin servislarni oʻsha parollar va nomlar bilan yaratib maʼlumotini tiklaydi, volumelarni toʻldiradi va ilovalarni joylashtiradi. Uzilib qolsa, **Qayta urinish** toʻxtagan joyidan davom etadi.
- **Terminal.** `torex export SHOP --link`, boshqa panelda `torex import <havola>` (yoki `torex import shop.torexploy`), `torex transfers`.
- **Huquq.** Faqat jamoa administratorlari; token ishlatilsa toʻliq ruxsatli boʻlishi kerak. TorexAi va MCP agentlariga bu endpointlar yopiq. Eksport arxivlari 7 kun saqlanadi.

## Tillar

Interfeys 10 tilda: **Oʻzbekcha** (yangi lotin, lotin, kirill), **Qaraqalpaqsha**, **Русский**, **English**, **Кыргызча**, **Тоҷикӣ**, **Қазақша**, **Türkmençe**. Til foydalanuvchi menyusida (**Til**), profil sahifasida, kirish sahifasida va `Ctrl+K` buyruq oynasida (masalan “qazaq”, “Тоҷикӣ” deb yozib) tanlanadi va profilga saqlanadi; brauzer tili birinchi kirishda hisobga olinadi.

- **Hammasi tarjima qilingan:** butun interfeys, qoʻllanma, Telegram/Slack/Discord bildirishnomalari (har kanal oʻz tilida) va TorexAi skillari nomlari. Sana, vaqt (“3 soat oldin”, “24 қараша”) va sonlar har tilning oʻz qoidasi bilan.
- **Oʻzbek kirill va yangi lotin** (2026-yil oktabrdagi qonun boʻyicha yangi alifbo: ö, ğ, ş, ç) lotin matndan avtomatik hosil qilinadi: brendlar, kod, havolalar va `{oʻrin}`lar oʻzgarmaydi, rus oʻzlashmalari toʻgʻri yoziladi (funksiya → функция, parol → пароль). Lotin matnga qoʻshilgan har yangi soʻz ikkala alifboda darhol paydo boʻladi.
- **Yangi matn qoʻshganda** uni `packages/web/src/i18n/uz.ts`ga va qolgan tarjima fayllariga yozing; `catalogs.test.ts` har tilda kalit, `{oʻrin}` va belgilash bir xilligini tekshiradi, TypeScript esa yetishmagan kalitni koʻrsatadi.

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

Node.js 26 kerak (sinovdan shu versiyada oʻtgan; server TypeScript’ni build’siz, toʻgʻridan-toʻgʻri ishga tushiradi).

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # panel: http://localhost:5173 (API’ga proxy qiladi)
npm run verify     # typecheck + testlar + panel build
```

Deploy funksiyalari uchun lokal Docker kerak (Docker Desktop, OrbStack yoki Colima). Soket va `buildx`/`compose` plaginlari avtomatik topiladi; Mac'da ilovalar `http://<ilova>-<kod>.localhost` manzilida ochiladi. Caddy bilan integratsiya testi `PLOY_TEST_CADDY=/path/to/caddy`, S3 testlari esa `PLOY_TEST_WEED=/path/to/weed` (SeaweedFS) boʻlganda ishlaydi.

| Oʻzgaruvchi | Default | Maʼnosi |
|---|---|---|
| `PLOY_DATA_DIR` | `/var/lib/torexploy` (prod), `./data` (dev) | Holat katalogi |
| `PLOY_PORT` | `3000` | HTTP port |
| `PLOY_PUBLIC_URL` | — | Panelning tashqi manzili (domen sozlamasidan ustun) |
| `PLOY_SECRET_KEY` | `data/secret.key` | Shifrlash kaliti (kamida 32 belgi) |
| `PLOY_DOCKER_SOCKET` | avtomatik | Lokal Docker soketi. Berilmasa: `DOCKER_HOST`, docker CLI'ning joriy konteksti, `/var/run/docker.sock`, Docker Desktop, OrbStack, Colima, Rancher Desktop |
| `PLOY_BUILD_TIMEOUT_MINUTES` | `30` | Bitta build uchun vaqt chegarasi |
| `PLOY_DRAIN_SECONDS` | `10` | Eski versiya trafikni yakunlashi uchun vaqt |
| `PLOY_PROXY_IMAGE` | `caddy:2.11-alpine` | Proxy image’i |
| `PLOY_LOG_LEVEL` | `info` (prod), `debug` (dev) | Log darajasi |
| `PLOY_TIMEZONE` | `Asia/Tashkent` | Instansiya vaqt zonasining boshlangʻich qiymati (birinchi ishga tushishda bazaga yoziladi); keyin Sozlamalar’da oʻzgartiriladi |
| `PLOY_UPDATE_CHECK` | `true` | Yangilanishlarni GitHub orqali tekshirish |
| `PLOY_UPDATE_REPO` | `To-Rex/TorexPloy` | Kuzatiladigan GitHub repozitoriya (`owner/name`) |
| `PLOY_UPDATE_BRANCH` | `main` | Kuzatiladigan branch |
| `PLOY_UPDATE_IMAGE` | — | Tayyor image; berilsa yangilanish manbadan emas, shu image’dan olinadi |
| `PLOY_UPDATE_INTERVAL_SEC` | `21600` | Tekshirish oraligʻi (kamida 600) |
| `PLOY_CONTAINER` | `ploy-control` | Panel konteynerining nomi (yangilovchi uni shu nom bilan topadi) |
| `PLOY_COMMIT`, `PLOY_BUILT_AT` | image’dan | Build identifikatori (`Dockerfile` `ARG`lari); qoʻlda berilmaydi. Ishlab chiqishda commit checkout’ning `.git/HEAD`idan olinadi |

## Hissa qoʻshish

Xato haqida xabar, taklif va pull request’lar qabul qilinadi: [CONTRIBUTING.md](CONTRIBUTING.md). Har bir versiyada nima oʻzgargani: [CHANGELOG.md](CHANGELOG.md).

## Litsenziya

[MIT](LICENSE) © 2026 Dilshodjon Haydarov (Torex). Erkin foydalanish, oʻzgartirish va tarqatish mumkin; mualliflik yozuvi va litsenziya matni saqlanishi shart.

TorexPloy bilan birga tarqatiladigan dasturlar va kutubxonalarning litsenziyalari: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
