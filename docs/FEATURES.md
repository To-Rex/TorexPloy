# Imkoniyatlar

[← README](../README.md) · [Oʻrnatish](INSTALLATION.md) · [Sozlash](CONFIGURATION.md) · [Arxitektura](ARCHITECTURE.md)

Bu sahifada: [toʻliq roʻyxat](#toʻliq-roʻyxat), [papka yoki zip yuklash](#papka-yoki-zip-yuklab-joylashtirish), [fayl ombori](#fayl-ombori), [baza konsoli](#baza-konsoli), [TorexAi](#torexai), [CLI va MCP](#cli-va-mcp), [loyihani koʻchirish](#loyihani-boshqa-panelga-koʻchirish), [tillar](#tillar).

## Toʻliq roʻyxat

- **Joylashtirish:** GitHub App (push → avtomatik deploy, commit status), GitLab (gitlab.com yoki oʻz serveringiz) va Bitbucket access token bilan (repozitoriyani roʻyxatdan tanlash, webhook’ni panel oʻzi qoʻshadi, commit status, MR/PR preview), istalgan Git URL (yopiq repo uchun deploy kaliti), Docker image yoki papka/zip yuklash (Netlify Drop kabi: brauzerga tashlang yoki `curl` bilan yuboring).
- **Yigʻish usullari:** TorexBuilder, repodagi Dockerfile (`--target` bosqichi bilan), Nixpacks, Railpack, Heroku yoki Paketo buildpack’lari, statik sayt. Sirlar buyruq qatoriga tushmaydi, build maqsad serverda boʻladi. Deploy’dan oldin yigʻish rejasini (stack, buyruqlar, Dockerfile, ogohlantirishlar) koʻrish mumkin.
- **TorexBuilder:** stack’ni oʻzi aniqlab, kichik va xavfsiz image yigʻadi. Node/Bun (Next.js, Nuxt, SvelteKit, Remix, Astro, Angular, NestJS, Vite va boshqa SPA’lar, monorepo’lar), Python (Django, FastAPI, Flask, Celery), Go, Rust, PHP/Laravel, Ruby/Rails, Java (Spring Boot, Quarkus), Clojure, .NET, Elixir/Phoenix, Gleam, Dart/Flutter, Swift, Crystal, Nim, Haskell, Deno, statik sayt. Versiyalar `.tool-versions`, `.nvmrc`, `go.mod` kabi fayllardan olinadi; `torexploy.json` orqali buyruqlar, versiyalar va apt paketlar beriladi; dev bogʻliqliklar runtime’ga oʻtmaydi, konteyner root’siz ishlaydi.
- **Ishlash:** uzilishsiz (rolling) yoki recreate strategiyasi, health-check, replikalar, avtomatik qayta ishga tushirish, bir bosishda rollback, self-heal.
- **Tarmoq:** Caddy orqali avtomatik HTTPS (Let’s Encrypt), DNS va sertifikat holatini real tekshirish, avtomatik domenlar.
- **Servislar:** PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse. Ilovaga ulash, zaxira nusxa va tiklash (RabbitMQ’dan tashqari). Jadval boʻyicha olingan nusxalardan biri haftada bir marta tarmoqsiz vaqtinchalik konteynerda tiklab koʻriladi (serverda boʻsh xotira va disk yetarli boʻlsa).
- **Server oʻlganda koʻchish:** har bir serverga zaxira server tanlash mumkin. Server 5 daqiqa hech qayerdan javob bermasa, ilovalari zaxira serverda qayta joylashtiriladi, ruxsat berilsa bazalar va disklar ham oxirgi nusxadan tiklanadi. PostgreSQL’da jonli nusxa yoqilsa, u zaxira serverda uzluksiz takrorlanib turadi va oxirgi soniyalargacha boʻlgan maʼlumot bilan davom etadi. Panel turgan serverda bu panelning oʻziga ham taalluqli: tayyor turgan ikkinchi panel uning oʻrnini egallaydi. Domenlar Cloudflare’da boʻlsa, DNS yozuvlari ham yangi serverga oʻzi oʻtadi.
- **Panelning oʻz zaxirasi:** har kecha shifrlangan bitta fayl (7 tasi serverda, tanlansa 30 tasi S3’da). S3’ga yuklangan kodlar va oʻz S3 manzili boʻlmagan baza hamda disklarning oxirgi nusxasi ham boradi. Panel serveri yoʻqolsa, shu fayl va `secret.key` bilan boshqa mashinada tiklanadi: [Oʻrnatish qoʻllanmasi, “Server yoʻqolsa”](INSTALLATION.md).
- **Baza konsoli:** PostgreSQL, MySQL va MariaDB uchun pgAdmin uslubidagi alohida sahifa: obyektlar daraxti, jadval maʼlumotlarini filtrlash, saralash va tahrirlash (bitta tranzaksiyada saqlanadi), CSV import/eksport, tuzilma va DDL, avtomatik toʻldiruvchi SQL muharriri, EXPLAIN rejasi daraxti, tranzaksiyalar, jonli grafiklar, seanslar va rollarni boshqarish.
- **TorexAi:** panelga oʻrnatilgan AI yordamchi. Oddiy tilda yozasiz, u platformani (loyihalar, deploy, domenlar, oʻzgaruvchilar, bazalar, zaxiralar, jamoa, tokenlar), serverlarni (shell) va ilova kodini (tahrirlab qayta joylashtirish) boshqaradi. Claude, ChatGPT, Grok, Deploy yoki OpenAI formatidagi istalgan provayder ulanadi. Har bir amal foydalanuvchining oʻz roli bilan bajariladi, oʻzgarishlar oldin tasdiq soʻraydi, bajarilgan amallarni orqaga qaytarish mumkin, maxfiy qiymatlar modelga yashirib beriladi. Yoqilsa, yiqilgan deploy sababini oʻzi tushuntiradi.
- **Ilova disklari zaxirasi:** disk (volume) fayllari jadval boʻyicha yoki qoʻlda `.tar.gz` qilib olinadi, S3’ga ham yuboriladi; kerak boʻlsa nusxa paytida ilova pauza qilinadi; tiklashdan oldin hozirgi holat saqlab qoʻyiladi. Haftada bir marta nusxa vaqtinchalik diskka tiklab, asli bilan solishtiriladi.
- **Fayl ombori:** S3-mos obyekt ombori (SeaweedFS) bir bosishda: bucket’lar va fayl brauzeri, vaqtinchalik (presigned) havolalar, cheklangan kirish kalitlari, ochiq bucket’lar, domen orqali HTTPS bilan tashqi kirish; boshqa servislarning zaxira nusxalari shu omborga yoziladi.
- **Kuzatuv:** real vaqtdagi build va runtime loglar (qidiruv, daraja boʻyicha filtr, replika va vaqt oraligʻi tanlovi, pauza, nusxalash, yuklab olish, toʻliq ekran), CPU/RAM/disk/tarmoq metrikalari, audit jurnali.
- **Jamoa:** rollar (egasi/admin/dasturchi/kuzatuvchi), taklifnomalar, passkey (barmoq izi, yuz yoki PIN bilan parolsiz kirish), 2FA (TOTP), unutilgan parolni GitHub yoki passkey orqali tasdiqlab almashtirish, API tokenlar, GitHub orqali kirish.
- **Bir nechta server:** SSH orqali qoʻshiladi. Masofaviy serverga faqat Docker kerak, agent oʻrnatilmaydi. Zaif serverdagi ilovalarni kuchliroq serverda yigʻish mumkin (yigʻish serveri), unga tayyor image’ning yangi qismi oʻtadi. Docker Compose loyihalari ham.
- **Kubernetes:** Docker server oʻrniga klaster tanlash mumkin. Tayyor klaster `kubeconfig` bilan ulanadi, yoʻq boʻlsa panel boʻsh mashinaga k3s’ni oʻzi oʻrnatadi va boshqa mashinalarni qoʻshadi. Klasterda: git, image yoki yuklangan koddan joylashtirish, domen va HTTPS, oʻzgaruvchilar, loglar, terminal, monitoring, rollback, mashinalarga yoyilgan replikalar, yuklamaga qarab avtomatik koʻpaytirish, disklar (zaxira va tiklash bilan), cron vazifalar, Docker serverdagi bazaga tashqi port orqali ulanish. Bazalar, Compose va shablonlar Docker serverda qoladi. Koddan yigʻiladigan ilovaga registr kerak: [Oʻrnatish qoʻllanmasi, “Kubernetes klasteri”](INSTALLATION.md#kubernetes-klasteri).
- **PR preview:** har bir pull request alohida manzilda vaqtinchalik nusxa sifatida ochiladi (`pr-7-web-…`): yangi push’da qayta joylashtiriladi, PR yopilganda oʻchiriladi, manzil PR’ga izoh sifatida yoziladi. Ota ilovaning sozlamalari, oʻzgaruvchilari va bazalari ishlatiladi, ustidan alohida preview oʻzgaruvchilari qoʻyiladi. Fork’dan kelgan PR’lar sirlar xavfsizligi uchun joylashtirilmaydi.
- **Docker Compose:** bir nechta servisdan iborat steklar, fayl panelda yoki repozitoriyada; har bir servisga domen, log va terminal.
- **Domenlar:** yoʻl boʻyicha marshrutlash (`example.uz/api`), prefiksni olib tashlash, www → asosiy domenga yoʻnaltirish.
- **Zaxira nusxalar S3’ga:** AWS S3, Cloudflare R2, Backblaze B2, MinIO; server yoʻqolsa ham tiklash mumkin.
- **Xususiy registrlar:** GHCR, GitLab, Docker Hub yoki oʻz registringiz logini (saqlashdan oldin tekshiriladi); image ilovalar, Dockerfile’dagi `FROM` va compose’dagi image’lar shu login bilan tortiladi.
- **Jamoa boʻyicha roʻyxatlar:** barcha loyihalardagi deploy’lar (holat boʻyicha filtr) va barcha cron vazifalar bir joyda.
- **Vaqt zonasi:** instansiya uchun bitta IANA zonasi (Sozlamalar’da tanlanadi, dastlab `PLOY_TIMEZONE`dan). Paneldagi sanalar shu zonada koʻrsatiladi; platforma yaratadigan har bir konteyner — ilovalar, cron ishlari, compose servislari, bazalar, shablonlar — `TZ` oʻzgaruvchisini oladi (ilovaning yoki compose faylining oʻz `TZ`si ustun); cron vazifalar va zaxira nusxa jadvallari shu zonaning devor soati boʻyicha hisoblanadi (DST oʻtishlari Vixie cron kabi: 02:30 bahorgi boʻshliqqa tushsa, keyingi haqiqiy daqiqada ishlaydi; kuzgi takrorlanadigan soatda ikki marta ishlamaydi). Zona oʻzgarganda jadvallar darhol qayta hisoblanadi, ishlab turgan konteynerlar esa yangi `TZ`ni keyingi deploy yoki qayta yaratishda oladi.
- **Serverdagi konteynerlar:** barcha konteynerlar roʻyxati (egasi bilan), loglar, qayta ishga tushirish.
- **Shablonlar:** 532 ta ochiq kodli ilova bir bosishda (n8n, Uptime Kuma, Grafana, Umami, Metabase, Vaultwarden, Gitea, WordPress, Ghost, Directus, NocoDB, Docmost va boshqalar): kerakli baza, disk va parollar avtomatik yaratiladi. Bir necha konteynerli ilovalar (Immich, Authentik, Plane, Langfuse kabi) **stack** sifatida oʻrnatiladi: Compose ilovasi yaratiladi, oddiy bazalari esa platforma servisi boʻlib ulanadi va zaxiralanadi. Oʻz VPN’ingiz ham shablon: wg-easy (veb-sahifa va har bir telefon uchun QR kod), oddiy WireGuard va Headscale; VPN serverini faqat jamoa administratori oʻrnata oladi, chunki u serverda UDP port ochadi. Har bir shablon oʻz logosi bilan koʻrinadi, va ular haqiqiy serverda oʻrnatilib, ishga tushishi va javob berishi tekshirilgan.
- **Veb-terminal:** ilova yoki baza konteyneriga brauzerdan kirish (replika va shell tanlash, audit).
- **Bildirishnomalar:** Telegram, Discord, Slack va imzolangan webhook: xato joylashtirish, crash-loop, zaxira nusxa xatosi, server uzilishi, server resurslari tugayotgani: disk 90% dan oshsa yoki shu surʼatda bir hafta ichida toʻlsa, xotira yoki protsessor 15 daqiqa toʻliq band boʻlsa (davom etsa, kuniga bir marta eslatiladi).
- **Proksi:** har bir domen qaysi konteynerga yoʻnaltirilgani, Caddy konfiguratsiyasini koʻrish va uni qayta yuklash.
- **Interfeys:** Dokploy uslubida, minimalistik: och fon ustida sarlavha va oq kartalar, ortiqcha ramkalarsiz.
  - Guruhlangan yon panelni ikonkalar qatoriga yigʻish mumkin.
  - Kam kerak boʻladigan sozlamalar yashirin turadi, saqlash paneli faqat oʻzgarish boʻlganda chiqadi.
  - Loyiha sahifasida barcha xizmatlar bitta panjarada, ularni belgilab birdaniga boshqarish mumkin.
  - Ilova sahifasi tablarga boʻlingan: Umumiy, Oʻzgaruvchilar, Domenlar, PR preview, Joylashtirishlar, Loglar, Monitoring, Cron vazifalar, Kengaytirilgan.
  - Oʻnta til (oʻzbek uch alifboda, qoraqalpoq, rus, ingliz, qirgʻiz, tojik, qozoq, turkman; pastda “Tillar” boʻlimi). Temalar: yorugʻ, qorongʻi va tizim. ⌘K buyruqlar paneli bor.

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
