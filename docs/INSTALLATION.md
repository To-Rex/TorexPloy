# Oʻrnatish, yangilash va serverlar

[← README](../README.md) · [Imkoniyatlar](FEATURES.md) · [Sozlash](CONFIGURATION.md) · [Arxitektura](ARCHITECTURE.md)

Bu sahifada: [oʻrnatish](#oʻrnatish), [yangilash](#yangilash), [zaxira nusxa](#zaxira-nusxa), [tiklash buyruqlari](#tiklash-buyruqlari), [qoʻshimcha server ulash](#qoʻshimcha-server-ulash).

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

1. `http://<server-ip>:2003` manzilini oching (port `TORXPLOY_PORT`da berilgani; berilmasa `3000`) va administrator hisobini yarating.
2. **Sozlamalar → Veb-server** boʻlimida panel domenini kiriting (masalan, `deploy.example.uz`; A yozuvi serverga yoʻnaltirilgan boʻlishi kerak). Shundan keyin panel HTTPS orqali ochiladi.
   Domeningiz boʻlmasa, shu sahifadagi **`<IP>.sslip.io` manzilidan foydalanish** havolasini bosing: `<IP>.sslip.io` nomi serverga oʻzi yoʻnaladi va sertifikat avtomatik olinadi (80 va 443 portlar ochiq boʻlishi kerak). IP manzil orqali kirish har doim ishlaydi.
3. Ixtiyoriy: ilovalar uchun wildcard domen (`*.apps.example.uz`) qoʻshing. Har bir yangi ilova avtomatik manzil oladi.
4. **Sozlamalar → Git** boʻlimida “GitHub App yaratish” tugmasini bosing. Ilova sizning nomingizdan yaratiladi, webhook avtomatik sozlanadi.
   App ochiq (public) qilib yaratiladi, shuning uchun uni keyin siz boshqaradigan istalgan hisob yoki tashkilotga oʻrnatish mumkin (“Hisob yoki tashkilotga oʻrnatish”). Tashkilot nomidan yaratish uchun “Tashkilot”ni tanlab login’ini kiriting (unda egasi boʻlishingiz kerak). Tashkilot egasi oʻrnatish soʻrovini keyinroq tasdiqlasa, oʻrnatish “Kutilayotgan oʻrnatishlar”da chiqadi va bir bosishda jamoaga biriktiriladi.
   Oldingi versiyalarda yaratilgan App yopiq (private) boʻlib, faqat oʻz hisobiga oʻrnatiladi: panel buni koʻrsatadi; GitHub’da App sozlamalaridan (Advanced → Make public) uni ochiq qiling yoki uzib, tashkilot nomidan qayta yarating.
   GitHub App bu versiyadan oldin yaratilgan boʻlsa, PR preview uchun uning sozlamalarida **Pull requests: Read and write** ruxsatini va **Pull request** hodisasini yoqing, soʻng oʻrnatishda yangi ruxsatni tasdiqlang.

Domen sozlangandan keyin ochiq portni yopib qoʻyish mumkin: xuddi shu oʻrnatish buyrugʻini `TORXPLOY_PORT=0` bilan va oxirida `sh -s update` deb ishga tushiring (klon qilingan boʻlsa: `sudo TORXPLOY_PORT=0 sh deploy/install.sh update`).

### Yangilash

Panel oʻzini oʻzi yangilaydi. Kuzatilayotgan branch (`main`) oldinga ketganini har 6 soatda GitHub orqali tekshiradi; yangi commit bor boʻlsa yon panelda **Yangilanish mavjud** tugmasi chiqadi, **Sozlamalar → Veb-server** boʻlimida esa oʻzgarishlar roʻyxati va **Yangilash** tugmasi. Yangilashni instansiya administratori va uning jamoasidagi admin yoki egalar boshlay oladi; ular oynani yon panel pastidagi versiya yozuvini bosib ham ochadi. Boshqa jamoaning egasi yangilanishni koʻradi, lekin boshlay olmaydi. Bosilganda `ploy-updater` nomli vaqtinchalik konteyner ishga tushadi: u yangi image’ni tayyorlaydi, `ploy-control`ni xuddi shu portlar, disklar va tarmoqlar bilan qayta yaratadi, `/api/health` javob berishini kutadi va eskisini oʻchiradi. Yangi versiya koʻtarilmasa, eskisi qaytariladi va xato paneldagi holatda koʻrinadi. Ilovalar, bazalar va proxy bu vaqtda toʻxtamaydi; panelning oʻzi bir necha soniya ochilmaydi.

Versiya raqami (`package.json`, yon panel pastida koʻrinadi) har bir oʻzgarish bilan oshadi: tuzatish uchun oxirgi raqam (`npm run bump -- patch`), yangi imkoniyat uchun oʻrtadagisi (`npm run bump -- minor`). Yangilanishni panel bu raqamga emas, commit’larga qarab topadi; raqam odamlar uchun, nima ishlayotganini bir qarashda bilish uchun.

Ikki rejim bor:

- **Manbadan (default).** `install.sh` qaysi GitHub repozitoriya va branch’dan qurgan boʻlsa (`PLOY_UPDATE_REPO`, `PLOY_UPDATE_BRANCH`), yangilovchi shu branch’ning yangi commit’ini klon qilib, image’ni serverning oʻzida yigʻadi (`torexploy:latest`).
- **Tayyor image.** Oʻrnatishda `TORXPLOY_IMAGE=ghcr.io/to-rex/torexploy:main` berilgan boʻlsa, yangilovchi shu image’ni qayta tortadi (`PLOY_UPDATE_IMAGE`). GHCR’dagi paket ochiq boʻlishi kerak (yopiq paket uchun serverda `docker login ghcr.io` qilingan boʻlishi kerak). Image har `main` push’ida GitHub Actions (`.github/workflows/image.yml`) orqali `linux/amd64` va `linux/arm64` uchun quriladi. Har bir versiyaning oʻz tegi ham bor (masalan `ghcr.io/to-rex/torexploy:0.13.0`): shu teg bilan oʻrnatilgan panel aynan oʻsha versiyada qoladi. Paneldagi **Yangilash** tugmasi oʻsha tegni qayta tortadi, shuning uchun keyingi versiyaga oʻtishda oʻrnatish buyrugʻini yangi teg bilan ishga tushiring: `sudo TORXPLOY_IMAGE=ghcr.io/to-rex/torexploy:0.14.0 sh deploy/install.sh update`.

Qoʻlda yangilash ham ishlaydi:

```sh
git pull && sudo sh deploy/install.sh update
```

Ikkala yoʻlda ham faqat control-plane konteyneri almashtiriladi. Docker’siz ishga tushirilgan panel (ishlab chiqish) `manual` rejimda: yangilanish haqida xabar beradi, lekin oʻzi qoʻllay olmaydi.

### Zaxira nusxa

Barcha holat `/var/lib/torexploy` katalogida saqlanadi: SQLite bazasi, `secret.key` (shifrlash kaliti), loglar va DB zaxira nusxalari.

Panel har kecha soat 3 da oʻz bazasining shifrlangan nusxasini `/var/lib/torexploy/backups/panel/` ga oladi va oxirgi yettitasini saqlaydi. Ikki ishni bir marta qilib qoʻying:

1. **Sozlamalar → Veb-server → Panelning zaxira nusxasi** boʻlimida S3 manzilini tanlang. Shunda nusxa serverdan tashqarida ham turadi (oxirgi 30 tasi) va server butunlay yoʻqolsa ham qoladi.
2. `/var/lib/torexploy/secret.key` faylini alohida, ishonchli joyga (masalan parol menejeriga) koʻchiring. Nusxa shu kalit bilan shifrlangan: kalitsiz uni hech kim, siz ham ocha olmaysiz.

Nusxani hozir olish:

```sh
docker exec ploy-control node packages/server/src/cli.ts panel-backup
```

Nusxada serverlar, loyihalar, domenlar, oʻzgaruvchilar, jadvallar va foydalanuvchilar bor. Metrikalar va loglar unda yoʻq. S3 manzili tanlangan boʻlsa, yonidagi `files/` papkasiga yuklangan kod arxivlari va oʻz S3 manzili boʻlmagan baza hamda disklarning oxirgi nusxasi ham boradi (shifrlangan holda); tiklangan panel ularni oʻzi olib keladi. Zaxira jadvali yoqilmagan baza va disklar hech qayerga nusxalanmaydi: jadvalni yoqing.

### Zaxira server: qoʻl tegizmasdan davom etish

Ikkinchi server boʻlsa, ikkita sozlama kifoya:

- **Oddiy server uchun:** Serverlar → server → “Server ishlamay qolsa” boʻlimida zaxira serverni tanlang. Baza va diskli ilovalar ham koʻchsin desangiz, “Bazalar va disklar ham koʻchsin”ni yoqing va ularga zaxira jadvali qoʻying: maʼlumot oxirgi nusxadan tiklanadi.
- **Panel turgan server uchun:** xuddi shu boʻlim. Tanlangan serverda panelning ikkinchi nusxasi tayyor turadi (u yerda 3000-port boʻsh boʻlsin). Asosiy mashina oʻlsa, taxminan 8 daqiqada oʻrnini egallaydi, ilovalari yana 2–5 daqiqada koʻchadi: `http://<zaxira server IP>:3000`, email va parol oʻsha.

- **PostgreSQL uchun qoʻshimcha:** baza → Zaxira nusxalar → “Jonli nusxa”ni yoqing. Baza zaxira serverda uzluksiz takrorlanadi, server oʻlsa oxirgi nusxadan emas, oxirgi soniyalardan davom etadi (pastda).

Bilib qoʻying:

- **Domenlar.** Cloudflare’dagi domenlar yangi serverga oʻzi oʻtadi, agar Sozlamalar → DNS boʻlimida hisobingizni ulagan boʻlsangiz (pastda). Qolganlarining DNS yozuvini oʻzingiz oʻzgartirasiz, qaysilari ekani bildirishnomada yoziladi. DNS TTL’ni oldindan 5 daqiqaga tushirib qoʻying: eski manzil shuncha vaqt esda qoladi.
- Zaxira nusxasi ham, jonli nusxasi ham yoʻq baza yoki disk, uni ishlatadigan ilova va oʻz diski bor Compose loyihasi joyida qoladi. Redis va RabbitMQ boʻsh holda koʻchishi mumkin.
- Server rejali oʻchirilsa ham (5 daqiqadan uzoq) shu ish boʻladi. Oldin zaxira serverni “Hech narsa koʻchirilmasin”ga qaytaring.
- Eski server qaytsa, koʻchib ketgan ilovalarning konteynerlari undan olib tashlanadi, disklari qoladi. Orqaga oʻzi koʻchmaydi.
- Eski panel mashinasi qaytsa, undagi panel oʻzini toʻxtatadi va yangi panelga SSH orqali kirishga ruxsat beradi. Keyin ikki yoʻl bor:
  - **Eski mashina endi zaxira boʻlsin** (tavsiya): eski mashinada `docker rm -f ploy-control && rm /var/lib/torexploy/retired.json`, soʻng yangi panelda asosiy server sahifasida zaxira qilib eski mashinani tanlang.
  - **Panel eski mashinaga qaytsin:** almashishdan keyingi oʻzgarishlar yoʻqoladi. Avval yangi panel mashinasida `docker rm -f ploy-control`, soʻng eski mashinada `rm /var/lib/torexploy/retired.json /var/lib/torexploy/installation && docker restart ploy-control`.
- Kutmasdan almashtirish uchun zaxira serverda: `docker exec ploy-control node packages/server/src/cli.ts take-over`.

#### PostgreSQL’ning jonli nusxasi

Birinchi nusxa baza ishlab turganda olinadi, keyin har bir oʻzgarish darhol yuboriladi. Holati shu kartada koʻrinadi: “Jonli” boʻlsa, hammasi joyida.

- Zaxira serverda baza hajmicha boʻsh joy boʻlsin, protsessor turi bir xil boʻlsin (ikkalasi x86 yoki ikkalasi ARM).
- Oʻzgarishlar panel turgan server orqali oʻtadi. Panel yoki aloqa toʻxtasa, nusxa kutadi va keyin yetib oladi. Asl baza bu vaqtda jurnalini saqlab turadi, lekin yoqilgan paytdagi boʻsh diskning choragidan oshirmaydi. Bu yetmasa, nusxa boshidan olinadi.
- Oxirgi bir necha soniya yoʻqolishi mumkin: baza nusxani kutib sekinlashmaydi.
- Adashib oʻchirilgan maʼlumot nusxada ham oʻchadi. Zaxira jadvalini ham qoldiring.
- Baza koʻchgandan keyin yangi serverga ham zaxira server tanlang, shunda jonli nusxa oʻzi qayta yaratiladi.

Ishlab turgan baza nusxa olingan bazaning oʻzi boʻlmasa, panel nusxani oʻchirmaydi. Bu server oʻrniga boʻsh mashina qoʻyilganda yoki nusxa ishga tushmay, baza zaxiradan tiklanganda boʻladi. Maʼlumotni nusxadan olish uchun zaxira serverda:

```bash
docker ps --filter label=ploy.role=live-copy            # nusxaning nomi: ploy-live-…
docker exec -u postgres ploy-live-… pg_ctl promote
docker exec ploy-live-… sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > baza.sql
```

Soʻng `baza.sql` ni yangi bazaga yuklang va jonli nusxani oʻchirib qayta yoqing.

#### Domenlar ham oʻzi oʻtsin (Cloudflare)

1. Sozlamalar → DNS → “Cloudflare qoʻshish” → “Cloudflare’da token yaratish”. Ochilgan sahifada ikki huquq tanlangan boʻladi: `Zone → Zone → Read` va `Zone → DNS → Edit`. Tokenga faqat kerakli domenlarni bering.
2. Tokenni panelga qoʻying. Panel uni yozuvlarga tegmasdan tekshiradi va qaysi domenlarni oʻzgartira olishini koʻrsatadi. Keyin har kuni oʻzi qayta tekshiradi.

Nima oʻzgaradi, nima oʻzgarmaydi:

- Yozuvlar faqat server oʻlib, ilovalar koʻchganda oʻzgaradi. Qolgan vaqtda panel ularga tegmaydi.
- Faqat **oʻlgan serverning manziliga** qaragan yozuv oʻzgaradi. CDN, tunnel yoki boshqa serverga qaragani oʻz holicha qoladi.
- Ilova domeni boshqa nomga (`CNAME`) yoki `*.` yozuviga tayansa, unga alohida `A` yozuvi ochiladi: umumiy nomga boshqalar ham tayanishi mumkin.
- `AAAA` (IPv6) yozuvi qolib ketsa, domen “oʻzingiz yoʻnaltiring” roʻyxatida chiqadi.
- Panelning oʻz domeni ham shunday oʻtadi. `*.apps…` kabi umumiy yozuvni panel almashtirmaydi.
- Server qaytsa, yozuvlar orqaga oʻzi qaytmaydi, chunki ilovalar ham yangi serverda qoladi.

### Server yoʻqolsa: panelni yangi serverda tiklash

1. Yangi serverga TorexPloy’ni odatdagidek oʻrnating (eski versiyadan past boʻlmasin).
2. Zaxira faylini va eski `secret.key` ni yangi serverga, masalan `/var/lib/torexploy/old.backup` va `/var/lib/torexploy/old.key` ga koʻchiring.
3. Tiklang va panelni qayta ishga tushiring:

```sh
docker exec ploy-control node packages/server/src/cli.ts restore /var/lib/torexploy/old.backup /var/lib/torexploy/old.key
docker restart ploy-control
rm /var/lib/torexploy/old.key
```

Eski email va parolingiz bilan kiring. Boshqa serverlardagi ilovalar bu vaqtda toʻxtamaydi, panel ularga oʻzi qayta ulanadi. Yoʻqolgan serverning oʻzidagi ilovalarni qayta deploy qiling, bazalarini zaxirasidan tiklang va domenlarning DNS yozuvini yangi IP manzilga oʻzgartiring. Yangi panelning tiklashdan oldingi bazasi `/var/lib/torexploy/before-restore-…` papkasida qoladi.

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

## Kubernetes klasteri

Ilovalarni Docker server oʻrniga Kubernetes klasterida ishga tushirish mumkin. Koʻpchilik uchun Docker server yetarli va soddaroq. Klaster bir ilovani bir necha mashinaga yoyish yoki yuklamaga qarab replikalarni oʻzi koʻpaytirish kerak boʻlganda tanlanadi.

**Serverlar → Server qoʻshish → Kubernetes** boʻlimida ikki yoʻl bor:

- **Tayyor klaster.** `kubeconfig` faylini joylashtiring. Uni `kubectl config view --minify --flatten --raw` buyrugʻi beradi. Bulutdagi klasterlarda (EKS, GKE, AKS) `kubeconfig` alohida dastur orqali kiradi va panelda ishlamaydi: dialogdagi skriptni `kubectl` ishlaydigan joyda bajaring, u panel uchun alohida hisob ochib, tayyor `kubeconfig` chiqaradi.
- **k3s oʻrnatish.** Boʻsh mashinaning IP manzili va SSH maʼlumotlarini kiriting, panel k3s’ni oʻzi oʻrnatadi. Mashina faqat shu ish uchun boʻlishi kerak: kamida 2 GB xotira, 80 va 443 portlar boʻsh, unda panel yoki Docker server ishlamaydi. Keyin server sahifasidagi “Mashinalar” kartasidan boshqa mashinalarni qoʻshasiz. Mashinalar bir-biriga toʻgʻridan-toʻgʻri yeta olishi kerak: UDP 51820 va TCP 6443, 10250 portlar ular orasida ochiq boʻlsin.

Ulangach, panel klasterga oʻz Caddy proksisini qoʻyadi va domenlar qaysi manzilga qarashi kerakligini koʻrsatadi. Ilova yaratishda server sifatida klasterni tanlaysiz, qolgani odatdagidek.

| Klasterda ishlaydi | Docker serverda qoladi |
|---|---|
| Git, image yoki yuklangan koddan joylashtirish, PR preview | Bazalar va fayl ombori |
| Domen va HTTPS, oʻzgaruvchilar | Docker Compose va shablonlar |
| Loglar, terminal, monitoring, rollback | Zaxira server va jonli nusxa |
| Mashinalarga yoyilgan replikalar | Server terminali va fayllari |
| Yuklamaga qarab replikalarni koʻpaytirish | |
| Disklar (volume), ularning zaxirasi va tiklash | |
| Cron vazifalar | |
| Docker serverdagi bazaga ulanish | |

Bilib qoʻying:

- **Koddan yigʻiladigan ilovaga registr kerak.** Image Docker serverda (panel turgan mashinada yoki tanlangan yigʻish serverida) yigʻiladi va registrga yuboriladi, klaster uni oʻsha yerdan oladi. Sozlamalar → Registrlar boʻlimida registrni ulang, soʻng klaster sahifasidagi “Image’lar qayerga boradi” kartasida uni va repozitoriyani tanlang. Tayyor image’dan joylashtirishga registr shart emas.
- **Baza bilan ulanish.** Bazalar Docker serverda qoladi. Klasterdagi ilovani bazaga ulash uchun avval bazaning tashqi portini oching, shundan soʻng u ilovaning “Oʻzgaruvchilar” sahifasidagi ulanishlar roʻyxatida chiqadi va `DATABASE_URL` kabi oʻzgaruvchilar serverning tashqi manzili bilan oʻzi yoziladi. Ulanish turgan paytda port yopilmaydi. Bunday ulanish internet orqali oʻtadi va shifrlanmagan: bazaning portini xavfsizlik devorida faqat klaster mashinalariga oching.
- **Disklar.** Ilovaga qoʻshilgan har bir disk (volume) klasterda `PersistentVolumeClaim` boʻladi, hajmini yaratishda tanlaysiz (odatda 10 GB). Unga klasterda standart `StorageClass` kerak: k3s’da u bor, boshqa klasterda boʻlmasa deploy sababini aytib toʻxtaydi. Disk bitta mashinaga bogʻlanadi, shu sababli diskli ilovaning replikalari imkon boricha shu mashinada turadi. Zaxira va tiklash Docker serverdagidek ishlaydi: fayllarni egalari va huquqlari bilan qisqa muddatli yordamchi pod oʻqiydi va yozadi. Ilovani toʻxtatib turmasdan nusxa olinadi.
- **Cron vazifalar.** Klasterda vazifa alohida konteynerda emas, ilovaning ishlab turgan podi ichida bajariladi: image, oʻzgaruvchilar va disklar oʻsha. Ilova toʻxtatilgan boʻlsa, vazifa bajarilmaydi va sababi yozib qoʻyiladi.
- **Eksport.** Loyiha eksportiga klaster ilovasining disklari ham, image’i ham kiradi: image registrdan yigʻish serveriga olinib arxivga yoziladi. Import faqat Docker serverga qilinadi.
- **Bitta klaster, bitta panel.** Klasterni faqat uni ulagan panel boshqaradi. Boshqa paneldan ulansa, panel unga tegmaydi va “Egallash” tugmasini koʻrsatadi.
- **80 va 443 portlar.** Klasterda bu portlarni boshqa ingress (masalan, k3s’dagi Traefik) egallagan boʻlsa, panel domenlarga xizmat qila olmaydi va qaysi servis xalaqit berayotganini aytadi.
- **Mashina oʻchib qolsa.** Bitta mashina javob bermasa, klaster qolganlarida ishlayveradi va server sahifasi qaysi biri oʻchganini koʻrsatadi. Qaytmaydigan mashinani “Mashinalar” kartasidan olib tashlang.
- **Mashinalarning sertifikati.** k3s sertifikatlari bir yil amal qiladi va faqat k3s qayta ishga tushganda yangilanadi. Panel buni oʻzi qiladi: bosh mashinada k3s’ni, qoʻshilgan mashinalarda esa `k3s-agent`ni muddat tugashidan taxminan ikki yarim oy oldin qayta ishga tushiradi. Ilovalar bu paytda ishlab turaveradi. Qoʻshilgan mashinada buni klasterning oʻzi ishga tushiradigan qisqa muddatli pod bajaradi, panelga u mashinaning SSH maʼlumoti kerak emas.
- **Oʻchirish.** Klasterni paneldan oʻchirganda panel yaratgan hamma narsa klasterdan olib tashlanadi. k3s’ning oʻzi mashinada qoladi, uni `/usr/local/bin/k3s-uninstall.sh` oʻchiradi.

