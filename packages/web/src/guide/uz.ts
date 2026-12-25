import type { GuideContent } from './types.ts';

export const guide: GuideContent = {
  intro:
    "TorexPloy — oʻz serveringizdagi joylashtirish platformasi: Git’dan yoki Docker image’dan ilovalar, bazalar, fayl ombori, domenlar va HTTPS, zaxira nusxalar — hammasi bitta panelda. Bu qoʻllanma boshidan oxirigacha olib boradi: nimani, qayerda va qanday tartibda qilish kerak.",
  quickStart: [
    { title: "Serverga oʻrnating", text: "Bir buyruq bilan Docker, proksi va panel oʻrnatiladi; birinchi ochilganda administrator hisobi yaratiladi.", to: "/guide/install" },
    { title: "Git’ni ulang", text: "Sozlamalar → Git boʻlimida GitHub App bir bosishda yaratiladi: repozitoriyalar, push’da avtomatik deploy, PR preview.", to: "/settings/git" },
    { title: "Loyiha va ilova yarating", text: "Loyiha ichida “Yaratish → Ilova”: repozitoriyani tanlang, qolganini TorexBuilder oʻzi aniqlaydi.", to: "/projects" },
    { title: "Domen bering", text: "Avtomatik manzil darhol ishlaydi; oʻz domeningizning A yozuvini serverga qaratsangiz, HTTPS oʻzi olinadi.", to: "/guide/domains" },
  ],
  chapters: [
    {
      id: "start",
      title: "Boshlash",
      sections: [
        {
          id: "install",
          icon: "download",
          title: "Oʻrnatish",
          summary: "64-bit Linux server (Ubuntu 22.04+ / Debian 12+), kamida 2 GB RAM, ochiq 80 va 443 portlar va root kirish kerak.",
          blocks: [
            { type: "code", label: "Serverda, root sifatida (bitta buyruq)", text: "curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \\\n  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh" },
            {
              type: "table",
              head: ["Oʻzgaruvchi", "Maʼnosi"],
              rows: [
                ["`TORXPLOY_SOURCE`", "Qaysi repozitoriyadan yigʻish (`https://github.com/To-Rex/TorexPloy.git`). Panel keyin yangilanishlar uchun shu repozitoriyani kuzatadi."],
                ["`TORXPLOY_PORT`", "Domen sozlanguncha panel ochiladigan port. Standart `3000`; misolda `2003`; `0` — portni umuman ochmaslik."],
                ["`TORXPLOY_REF`", "Yigʻiladigan branch yoki teg (standart `main`)."],
                ["`TORXPLOY_IMAGE`", "Serverda yigʻish oʻrniga tayyor image (`ghcr.io/to-rex/torexploy:main`) — tezroq, kam resurs."],
              ],
            },
            {
              type: "steps",
              items: [
                { title: "Skript hammasini tayyorlaydi", text: "Docker oʻrnatiladi (boʻlmasa), repozitoriya klon qilinib panel image’i yigʻiladi, `ploy-control` konteyneri va Caddy proksi ishga tushadi. Odatda 3–6 daqiqa." },
                { title: "Panelni oching", text: "`http://<server-ip>:2003` — `TORXPLOY_PORT`da bergan portingiz (bermasangiz `3000`). Birinchi ochilganda administrator hisobini yaratasiz." },
                { title: "Panel domenini bering", text: "[Sozlamalar → Veb-server](/settings/platform) boʻlimida `deploy.example.uz` kabi domen kiriting (A yozuvi serverga qaragan boʻlsin). Shundan soʻng panel HTTPS orqali ochiladi. Domeningiz boʻlmasa, shu yerdagi **sslip.io manzilidan foydalanish** havolasini bosing: `<IP>.sslip.io` nomi serverga oʻzi yoʻnaladi, DNS sozlash kerak emas. Saqlagach, maydon ostida DNS va sertifikat holati koʻrinadi. Serverda 80 va 443 portlar ochiq boʻlishi kerak; IP manzil orqali kirish avvalgidek ishlayveradi." },
                { title: "Ilovalar uchun domen (ixtiyoriy)", text: "Wildcard domen (`*.apps.example.uz`) qoʻshsangiz, har bir yangi ilova avtomatik chiroyli manzil oladi. Boʻlmasa, server IP’si asosida `sslip.io` manzili ishlatiladi." },
              ],
            },
            { type: "tip", tone: "info", title: "Boshqa yoʻl va portni yopish", text: "Repozitoriyani oʻzingiz klon qilib ham oʻrnatish mumkin: `git clone https://github.com/To-Rex/TorexPloy.git && cd TorexPloy && sudo sh deploy/install.sh`. Domen sozlangach, ochiq portni yopish uchun xuddi shu oʻrnatish buyrugʻini `TORXPLOY_PORT=0` bilan va oxirida `sh -s update` deb qayta ishga tushiring." },
          ],
        },
        {
          id: "concepts",
          icon: "compass",
          title: "Asosiy tushunchalar",
          summary: "Jamoa → Loyiha → Ilova / Baza / Fayl ombori. Hamma narsa shu zanjirga joylashadi.",
          blocks: [
            {
              type: "table",
              head: ["Tushuncha", "Nima bu", "Qayerda"],
              rows: [
                ["Jamoa", "Odamlar va ularning rollari; har bir jamoaning oʻz loyihalari bor. Yon panel yuqorisidan almashtiriladi.", "[Sozlamalar → Jamoa](/settings/team)"],
                ["Loyiha", "Bir mahsulotning hamma qismlari: ilovalar, bazalar, fayl ombori va ular uchun umumiy oʻzgaruvchilar. Loyiha ichidagi xizmatlar bir tarmoqda, bir-birini nomi bilan topadi.", "[Loyihalar](/projects)"],
                ["Ilova", "Git repozitoriyadan yoki Docker image’dan ishga tushadigan xizmat: veb (portga ega) yoki fon ishchisi (worker).", "Loyiha → Yaratish → Ilova"],
                ["Baza", "PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, ClickHouse, MinIO — bir bosishda, zaxira nusxalar bilan.", "Loyiha → Yaratish → Maʼlumotlar bazasi"],
                ["Fayl ombori", "S3 bilan mos ombor (SeaweedFS): bucket’lar, kalitlar, ochiq havolalar, zaxira nusxalar uchun manzil.", "Loyiha → Yaratish → Fayl ombori"],
                ["Joylashtirish", "Ilovaning bitta versiyasini yigʻib, ishga tushirish. Har biri raqamlanadi (#1, #2…), logi saqlanadi, orqaga qaytarish mumkin.", "Ilova → Joylashtirishlar"],
                ["Server", "Panel oʻrnatilgan mashina (`main`) va SSH orqali ulangan qoʻshimcha serverlar. Har bir ilova va baza qaysi serverda ishlashini tanlaysiz.", "[Serverlar](/servers)"],
              ],
            },
          ],
        },
        {
          id: "navigation",
          icon: "layout",
          title: "Interfeys bilan tanishuv",
          summary: "Yon panel, ⌘K buyruqlar paneli, jonli yangilanish, server soati va til/mavzu — bir daqiqada.",
          blocks: [
            {
              type: "list",
              items: [
                "**Yon panel** — Asosiy (Loyihalar, Joylashtirishlar, Monitoring, Rejalashtirilgan vazifalar, Docker, Proksi) va Sozlamalar guruhlari. Pastki tugma bilan ikonkalar qatoriga yigʻiladi.",
                "**Qidirish (⌘K / Ctrl+K)** — istalgan sahifa, loyiha, ilova yoki bazaga sakrash, tilni va mavzuni almashtirish.",
                "**Jonli** indikatori — panel server bilan doimiy aloqada: holatlar, loglar va metrikalar sahifani yangilamasdan oʻzgaradi.",
                "**Server soati** — yuqoridagi soat server vaqt mintaqasida yuradi; ustiga bosib mintaqani oʻzgartirish mumkin (administrator).",
                "**Profil menyusi** (pastki chap) — til (10 ta: oʻzbekcha lotin, kirill va yangi lotin, qoraqalpoqcha, ruscha, inglizcha, qirgʻizcha, tojikcha, qozoqcha, turkmancha), mavzu (yorugʻ, qorongʻi, tizim), chiqish.",
              ],
            },
          ],
        },
      ],
    },
    {
      id: "apps",
      title: "Ilovalar",
      sections: [
        {
          id: "apps-create",
          icon: "rocket",
          title: "Ilova yaratish",
          summary: "Toʻrt manba: GitHub repozitoriya, istalgan Git URL, tayyor Docker image yoki papka/zip yuklash (Netlify Drop kabi).",
          to: "/projects",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Loyihani oching → Yaratish → Ilova", text: "Nomi, turi (veb yoki fon ishchisi) va server tanlanadi." },
                { title: "Manbani tanlang", text: "**GitHub** — ulangan GitHub App orqali repozitoriya va branch roʻyxatdan tanlanadi, push’da avtomatik deploy yoqiladi. **GitLab** va **Bitbucket** — Sozlamalar → Git’da access token bilan ulangan hisobdan xuddi shunday tanlanadi; panel repozitoriyaga webhook’ni oʻzi qoʻshadi (qoʻsha olmasa, sababi va qoʻlda qoʻshish uchun URL hamda secret koʻrsatiladi). **Git** — istalgan URL (deploy kaliti beriladi, uni repozitoriyaga qoʻshasiz). **Docker** — `nginx:1.27` yoki `ghcr.io/jamoa/ilova:latest` kabi image; xususiy registr loginlari Sozlamalar → Registrlar’da. **Fayl yuklash** — tayyor sayt papkasini yoki .zip arxivni tashlang: panel uni ochadi, stack’ni aniqlab yigʻadi va joylashtiradi; keyingi versiyalar ham shu yerga tashlanadi yoki `curl` bilan API orqali yuboriladi." },
                { title: "Yarating", text: "Birinchi joylashtirish darhol boshlanadi. Ilova sahifasida jarayon bosqichma-bosqich koʻrinadi." },
              ],
            },
            { type: "tip", tone: "info", text: "Veb ilova port tinglaydi va domen oladi; fon ishchisi (worker) portsiz ishlaydi — navbat ishchilari, botlar, cron uchun." },
          ],
        },
        {
          id: "build",
          icon: "hammer",
          title: "Yigʻish usullari",
          summary: "TorexBuilder loyihani oʻzi aniqlaydi; kerak boʻlsa Dockerfile, Nixpacks, Railpack, Heroku/Paketo buildpack yoki statik sayt tanlanadi.",
          blocks: [
            {
              type: "table",
              head: ["Usul", "Qachon tanlash"],
              rows: [
                ["TorexBuilder (standart)", "Node, Python, Go, PHP, Ruby, Java, .NET, Rust, statik va boshqa loyihalarni avtomatik aniqlaydi, kesh va non-root konteyner bilan yigʻadi. `torexploy.json` orqali nozik sozlanadi."],
                ["Dockerfile", "Repozitoriyada oʻz Dockerfile’ingiz boʻlsa; yoʻl va `--target` bosqichini koʻrsatish mumkin."],
                ["Nixpacks / Railpack", "Railway uslubidagi avtomatik yigʻish kerak boʻlsa."],
                ["Heroku / Paketo buildpacks", "Heroku yoki Cloud Native Buildpacks bilan oʻrganib qolgan loyihalar uchun."],
                ["Statik", "HTML/CSS/JS yoki SPA: build buyrugʻi va chiqish papkasi koʻrsatiladi, natija yengil veb-server bilan tarqatiladi."],
              ],
            },
            { type: "p", text: "Ilova → Umumiy → **Yigʻish** kartasida usul tanlanadi. Root papka, install/build buyruqlari va tizim paketlari shu kartadagi **Qoʻshimcha sozlamalar** ostida; odatda ularga tegish shart emas. Oʻrnatilmagan yigʻuvchilar kartaning pastidagi havola orqali koʻrinadi. **Rejani koʻrish** tugmasi yigʻishdan oldin nima aniqlanganini va ogohlantirishlarni koʻrsatadi." },
          ],
        },
        {
          id: "deploy",
          icon: "play",
          title: "Joylashtirish jarayoni",
          summary: "Kod → Yigʻish → Ishga tushirish → Tekshiruv → Trafik → Yakunlash. Oldingi versiya yangi versiya sogʻlom boʻlguncha ishlab turadi.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Kod", text: "Repozitoriya klon qilinadi yoki image tortiladi." },
                { title: "Yigʻish", text: "Tanlangan usul bilan image quriladi; log jonli oqadi." },
                { title: "Ishga tushirish", text: "Yangi konteyner(lar) loyiha tarmogʻida koʻtariladi, oʻzgaruvchilar va ulanishlar beriladi." },
                { title: "Tekshiruv", text: "Health check yoʻli (masalan, `/healthz`) javob berguncha kutiladi; muddat Kengaytirilgan tabida." },
                { title: "Trafik", text: "Proksi yangi konteynerga oʻtadi — foydalanuvchilar uzilishni sezmaydi." },
                { title: "Yakunlash", text: "Eski konteynerlar toʻxtatiladi; faol versiya belgilanadi." },
              ],
            },
            { type: "tip", tone: "info", title: "Strategiyalar", text: "**Rolling** (standart) — uzilishsiz almashtirish. **Recreate** — avval eskisi toʻxtaydi, keyin yangisi chiqadi; bitta disk (volume) ni ikki nusxa birga ishlata olmaydigan ilovalar uchun. Replikalar soni ham Kengaytirilgan tabida." },
          ],
        },
        {
          id: "history",
          icon: "history",
          title: "Tarix, orqaga qaytish va tozalash",
          summary: "Har bir joylashtirish raqam, holat, davomiylik va log bilan saqlanadi; eski versiyaga bir bosishda qaytiladi.",
          blocks: [
            {
              type: "list",
              items: [
                "**#N** — ilova ichidagi tartib raqami, tozalashdan keyin ham oʻzgarmaydi. Kartada: kim boshlagan, branch va commit, sana, **qancha davom etgani** (navbatda kutish va yigʻish vaqti alohida).",
                "**Shu versiyaga qaytish** — `⋯` menyusida; image qayta ishlatiladi, yigʻish boʻlmaydi, trafik uzilishsiz oʻtadi.",
                "**Qayta joylashtirish** — faol versiyani xuddi shu image bilan qayta koʻtarish.",
                "**Oʻchirish** — tugagan, faol boʻlmagan joylashtirishni logi va image’i bilan olib tashlaydi.",
                "**Tozalash** — eski joylashtirishlarni bir bosishda oʻchiradi; **faol** va **eng oxirgi** har doim saqlanadi.",
                "**Image saqlash** soni (Sozlamalar → Veb-server) qancha boʻlsa, shuncha oxirgi image diskda turadi; eskilari avtomatik oʻchiriladi va ularga qaytib boʻlmaydi («Image oʻchirilgan»).",
              ],
            },
          ],
        },
        {
          id: "env",
          icon: "variable",
          title: "Oʻzgaruvchilar va ulanishlar",
          summary: "Ilova oʻzgaruvchilari, loyihaning umumiy oʻzgaruvchilari va bazalarga ulanish — parollarni koʻchirmasdan.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Ilova → Oʻzgaruvchilar", text: "Jadvalda toʻldiring yoki **.env koʻrinishi**ga oʻting: u kod muharriri kabi ishlaydi (qator raqamlari, ranglar, xato qator darhol belgilanadi). `#` bilan boshlangan izohlar va vaqtincha oʻchirilgan oʻzgaruvchilar (`# DEBUG=1`) ilovaga berilmaydi, lekin oʻzgaruvchilar bilan birga saqlanadi. `Ctrl+/` (Mac’da `⌘/`) tanlangan qatorlarni izohga oladi yoki ochadi. Qiymatlar yashirin turadi, faqat kursor turgan qator koʻrinadi." },
                { title: "Bazani ulang", text: "Oʻsha tabda **Ulanish qoʻshish**: baza va prefiks (`DB_`) tanlanadi. Ilova `${DB_DATABASE_URL}`, `${DB_PGHOST}`, `${DB_PGPASSWORD}` kabi oʻzgaruvchilarni oladi — parol oʻzgarsa, ulanish ham yangilanadi." },
                { title: "Umumiy oʻzgaruvchilar", text: "Loyiha sahifasidagi **Umumiy oʻzgaruvchilar** barcha ilovalarga beriladi; ilovaning oʻz qiymati ustun." },
              ],
            },
            { type: "tip", tone: "work", title: "Muhim", text: "Oʻzgaruvchilar **keyingi joylashtirishda** kuchga kiradi — sahifa yuqorisida «Hozir joylashtirish» eslatmasi chiqadi." },
          ],
        },
        {
          id: "domains",
          icon: "globe",
          title: "Domenlar va HTTPS",
          summary: "Har bir veb ilova avtomatik manzil oladi; oʻz domeningiz uchun bitta A yozuv yetarli — sertifikat oʻzi olinadi va yangilanadi.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "DNS", text: "Domen provayderida `A` yozuvni server IP’siga qarating (`www` kerak boʻlsa, uni ham)." },
                { title: "Ilova → Domenlar → Domen qoʻshish", text: "Domen, kerak boʻlsa yoʻl (`/api`) va port kiritiladi. HTTPS standart yoqiq. Roʻyxatda har bir domen bitta qator: DNS va sertifikat holati, HTTPS kaliti, qayta tekshirish va oʻchirish. Strelka tafsilotlarni ochadi; biror narsa notoʻgʻri boʻlsa, ular oʻzi ochiladi." },
                { title: "Kuting", text: "DNS tarqalgach panel buni koʻrsatadi (DNS holati), Caddy Let’s Encrypt sertifikatini oladi — odatda bir daqiqa ichida." },
              ],
            },
            { type: "list", items: ["**Yoʻnaltirish** — `www.example.uz` → `example.uz` kabi 301 redirect bir domen ustida sozlanadi.", "**Bazalar va fayl ombori** uchun ham domen berish mumkin (S3 manzili uchun qulay).", "[Proksi](/proxy) sahifasida har bir domen qaysi konteynerga ketayotgani va Caddy konfiguratsiyasi koʻrinadi."] },
          ],
        },
        {
          id: "logs",
          icon: "scroll",
          title: "Loglar va terminal",
          summary: "Jonli loglar darajalar bilan boʻyalgan; qidirish, nusxalash, yuklab olish, toʻliq ekran. Terminal — konteyner ichiga kirish.",
          blocks: [
            {
              type: "list",
              items: [
                "**Ilova → Loglar** — konteyner loglari jonli oqadi; `error`/`warn`/`info` darajalari ajratilgan, filtr va «oxirini kuzatish» bor. Vaqt belgilari server mintaqasida.",
                "Yuqori oʻng tugmalar: **toʻxtatib turish**, **vaqtni koʻrsatish**, **qatorni oʻrash**, **nusxalash**, **yuklab olish**, **toʻliq ekran**.",
                "**Joylashtirish logi** — har bir deploy’ning alohida logi (yigʻish, ishga tushirish, tekshiruv), «Logni koʻrish» orqali.",
                "**Terminal** — Ilova → Umumiy → Terminal (yoki `⋯` menyu): konteyner ichida `sh`/`bash`. Bazalar uchun ham bor.",
              ],
            },
          ],
        },
        {
          id: "monitoring",
          icon: "activity",
          title: "Monitoring",
          summary: "Har bir ilova va baza uchun CPU, xotira va tarmoq grafiklari; serverlar uchun umumiy koʻrinish.",
          to: "/monitoring",
          blocks: [
            { type: "list", items: ["**Ilova → Monitoring** — yuqorida jonli koʻrsatkichlar (protsessor, xotira, tarmoq, konteynerlar) har 15 soniyada yangilanadi; pastda oxirgi soat/kun/hafta boʻyicha grafiklar, har birining ostida oʻrtacha va eng yuqori qiymat.", "[Monitoring](/monitoring) sahifasi — serverlar va barcha xizmatlar bir joyda; ogʻir ilovalar darhol koʻrinadi.", "Xotira va CPU chegaralari Kengaytirilgan tabida belgilanadi; chegaradan oshgan konteyner qayta ishga tushadi va bu [bildirishnoma](/settings/notifications) sifatida keladi."] },
          ],
        },
        {
          id: "cron",
          icon: "clock",
          title: "Cron vazifalar",
          summary: "Ilova ichida jadval boʻyicha buyruqlar: hisobotlar, tozalash, import. Vaqt server mintaqasida.",
          to: "/schedules",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Ilova → Cron vazifalar → Qoʻshish", text: "Nomi, cron ifodasi (`0 3 * * *` — har kuni 03:00) va buyruq (`node scripts/report.js`)." },
                { title: "Ishga tushirish", text: "Vazifa ilovaning joriy image’ida, uning oʻzgaruvchilari bilan alohida konteynerda bajariladi; «Hozir bajarish» bilan qoʻlda ham." },
                { title: "Natija", text: "Har bir ishga tushish logi va holati saqlanadi; [Rejalashtirilgan vazifalar](/schedules) sahifasida jamoadagi hammasi bir joyda." },
              ],
            },
          ],
        },
        {
          id: "previews",
          icon: "git",
          title: "PR preview",
          summary: "Har bir pull request oʻz manzilida ishga tushadi, PR’ga havola bilan izoh yoziladi; PR yopilganda oʻchiriladi.",
          blocks: [
            { type: "p", text: "Ilova → **PR preview** tabida yoqiladi (GitHub, GitLab va Bitbucket’dan ulangan veb-ilovalar uchun: GitLab’da merge request, Bitbucket’da pull request). PR ochilganda preview ilova yaratilib joylashtiriladi, har yangi push’da yangilanadi, yopilganda tozalanadi. Preview oʻz oʻzgaruvchilariga ega boʻlishi mumkin (masalan, test bazasi)." },
            { type: "tip", tone: "info", text: "GitHub App eski boʻlsa, uning sozlamalarida **Pull requests: Read and write** ruxsati va **Pull request** hodisasi yoqilgan boʻlishi kerak." },
          ],
        },
        {
          id: "compose",
          icon: "layers",
          title: "Docker Compose steklari",
          summary: "Bir nechta servisdan iborat tayyor `docker-compose.yml` ni repozitoriyadan yoki qoʻlda kiritib ishga tushirish.",
          blocks: [
            { type: "p", text: "Loyiha → Yaratish → **Docker Compose**: fayl repozitoriyadan (yoʻl bilan) yoki toʻgʻridan-toʻgʻri matn sifatida olinadi. Platforma servislarni loyiha tarmogʻiga qoʻshadi, `TZ` beradi, veb servisga domen ulash imkonini beradi; loglar va holat har bir servis boʻyicha koʻrinadi." },
          ],
        },
      ],
    },
    {
      id: "data",
      title: "Maʼlumotlar",
      sections: [
        {
          id: "services",
          icon: "database",
          title: "Bazalar",
          summary: "PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse — versiya tanlab, bir bosishda.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Loyiha → Yaratish → Maʼlumotlar bazasi", text: "Tur, versiya, nom va server. Kirish maʼlumotlari avtomatik yaratiladi; xohlasangiz **«Kirish maʼlumotlarini oʻzim belgilayman»** bilan foydalanuvchi, baza nomi, parol (MySQL/MariaDB’da root paroli) ni oʻzingiz berasiz." },
                { title: "Ulanish", text: "Umumiy tabida **Ichki manzil** (`<nom>:5432` — faqat loyiha ichidan) va **Kirish maʼlumotlari** (koʻrish audit jurnaliga yoziladi). Ilovaga ulash — ilovaning Oʻzgaruvchilar tabidan." },
                { title: "Tashqi kirish (ixtiyoriy)", text: "Kengaytirilgan → **Tashqi port**: serverning shu porti bazaga ochiladi; toʻliq URL `Tashqi manzil`da. Faqat kerak boʻlganda va firewall bilan." },
              ],
            },
            { type: "tip", tone: "work", text: "Ilovadan bazaga `localhost` orqali emas, **ichki manzil** (baza nomi) orqali ulaning — ular bir tarmoqdagi alohida konteynerlar." },
          ],
        },
        {
          id: "torex-ai",
          icon: "sparkles",
          title: "TorexAi",
          summary: "Platforma va serverlarni oddiy tilda boshqaradigan yordamchi: tekshiradi, tushuntiradi va ruxsatingiz bilan bajaradi.",
          to: "/ai",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Bir marta sozlash", text: "Instansiya administratori [Sozlamalar → TorexAi](/settings/ai)da provayder qoʻshadi (Claude, ChatGPT, Grok, Deploy yoki OpenAI formatidagi istalgan API), API kalitni kiritadi, **Tekshirish**ni bosadi va foydalanuvchilarga ochiq modellarni belgilaydi." },
                { title: "Yozing", text: "[TorexAi](/ai) sahifasida nima kerakligini oddiy soʻz bilan yozing: “api ilovasiga shop.example.uz domenini ula”, “oxirgi deploy nega yiqildi?”, “serverda disk nimaga toʻldi?”. Fayl yoki skrinshot biriktirish mumkin." },
                { title: "Tasdiqlang", text: "Oʻqish amallari darhol bajariladi va javobda bir qatorga yigʻiladi. Biror narsani oʻzgartiradigan amal kartada koʻrsatiladi: nima qilinadi, qaysi buyruq yoki soʻrov bilan. **Ruxsat berish** yoki **Rad etish**ni bosasiz." },
                { title: "Kerak boʻlsa qaytaring", text: "Bajarilgan oʻzgarish kartasida **Orqaga qaytarish** tugmasi chiqadi: sozlama avvalgi qiymatiga, deploy avvalgi versiyaga, fayl avvalgi matniga qaytadi." },
              ],
            },
            { type: "list", items: ["TorexAi har doim **sizning rolingiz** bilan ishlaydi: siz qila olmaydigan narsani u ham qila olmaydi.", "Oʻchirish, xavfli shell buyruqlari va repozitoriyaga push **har doim** soʻraladi, hatto “oddiy oʻzgarishlarni soʻramaslik” yoqilgan boʻlsa ham.", "Ilova kodini tuzatish: TorexAi manbani ochadi, tahrirlaydi, diff koʻrsatadi va ruxsatingiz bilan qayta joylashtiradi. Oʻzgarish git’da ham qolishi uchun push qilishni soʻrang.", "Xabarga **surat va fayl** biriktiring: tugma orqali, oynaga tashlab yoki Ctrl+V bilan. Suratlarni model koʻradi, PDF’ni Claude va ChatGPT oʻqiydi, Word/Excel/PowerPoint fayllaridan matn ajratib olinadi, ZIP tarkibi roʻyxat qilinadi. Faqat fayldan iborat xabar ham boʻladi.", "Avvalgi suhbatlar chapdagi **Suhbatlar** tugmasi bilan ochiladigan panelda: qidirish, nomini oʻzgartirish, qadash va oʻchirish shu yerda.", "Parol va tokenlar modelga yashirib beriladi; siz ularni amal kartasida toʻliq koʻrasiz.", "Hisobot, konfiguratsiya yoki skriptni fayl qilib beradi, rasm yaratadi (rasm modeli ulangan boʻlsa) va metrikalarni grafik qilib koʻrsatadi."] },
            { type: "tip", tone: "info", title: "Skillar: mutaxassis usuli", text: "TorexAi har bir vazifaga mos **skill**ni oʻzi topadi: serverni tekshirish va himoyalash, buzib kirish izlarini qidirish, DDoS va parol terishga qarshi choralar, Docker va kutubxonalar xavfsizligi, kod tahlili, deploy xatosi, disk, tezlik, PostgreSQL va MySQL, backup, SSL, loglar, boshqa serverga koʻchirish va kuzatuv. Kerakli skill ichki kutubxonadan yoki ishonchli GitHub manbalaridan oʻzi oʻrnatiladi; matni shubhali skill administrator tasdigʻini kutadi. Skill ruxsat soʻrash qoidalarini oʻzgartirmaydi. Hammasi [Sozlamalar → TorexAi → Skillar](/settings/ai/skills)da." },
            { type: "tip", tone: "work", title: "Server buyruqlari", text: "SSH serverda shell uchun jamoa **admin** roli kerak. Umumiy lokal serverda buyruqlarni faqat instansiya administratori bajara oladi." },
            { type: "tip", tone: "info", title: "Maʼlumotlar qayerga ketadi", text: "Suhbat matni va asboblar natijasi siz tanlagan provayderga yuboriladi. Buni hisobga olib, qaysi provayderni ulashni administrator hal qiladi." },
          ],
        },
        {
          id: "cli-mcp",
          icon: "terminal",
          title: "CLI va MCP",
          summary: "Terminaldan torex buyrugʻi bilan, Claude, Cursor va VS Code kabi AI agentlar bilan esa MCP orqali boshqarish.",
          to: "/settings/mcp",
          blocks: [
            { type: "p", text: "**torex** TorexPloy’ning terminal buyrugʻi. **MCP** AI agentlar (Claude Code, Claude, Cursor, VS Code, Codex va boshqalar) platformani boshqarishi uchun ochiq standart. Ikkalasi ham sizning nomingizdan va rolingiz doirasida ishlaydi." },
            { type: "code", label: "torex’ni oʻrnatish (macOS, Linux; Windows va npm usullari CLI va MCP sahifasida)", text: "curl -fsSL https://<panel>/cli/install.sh | sh" },
            {
              type: "steps",
              items: [
                { title: "Kirish", text: "`torex login https://<panel>`: brauzer ochiladi, terminaldagi kod sahifadagi kod bilan mosligini tekshirib, jamoa va ruxsat darajasini tanlaysiz." },
                { title: "Papkani bogʻlash", text: "Loyiha papkasida `torex link`. Shundan keyin buyruqlarda ilova nomini yozish shart emas." },
                { title: "Ishlash", text: "`torex deploy` (build logi bilan), `torex up` (papkadagi kodni yuklab deploy qiladi), `torex logs -f`, `torex env pull`, `torex rollback`, `torex ai \"…\"`." },
                { title: "AI agentni ulash", text: "[Sozlamalar → CLI va MCP](/settings/mcp) sahifasidan ilovangiz uchun tayyor buyruqni oling, masalan Claude Code uchun `claude mcp add --transport http torexploy https://<panel>/mcp`. Ilova brauzerda TorexPloy sahifasini ochadi: jamoa va ruxsat darajasini tanlab, **Ruxsat berish**ni bosasiz." },
              ],
            },
            { type: "list", items: ["Ruxsat darajalari: **faqat oʻqish** hech narsani oʻzgartirmaydi; **oʻzgartirish** deploy, oʻzgaruvchilar va domenlarni oʻzgartiradi, lekin hech narsani oʻchirmaydi; **toʻliq** rolingiz ruxsat bergan hamma narsa.", "Oʻchirish, maʼlumotni yoʻqotish yoki maxfiy qiymatni koʻrsatish kabi qadamlar aniq roziligingizsiz bajarilmaydi: agent avval nima boʻlishini aytib, sizdan soʻraydi.", "Ulangan ilovalar va ular qilgan har bir amal [CLI va MCP](/settings/mcp) sahifasida koʻrinadi; koʻp amallarni bir tugma bilan qaytarasiz, ilovani istalgan vaqtda uzasiz.", "OAuth’ni qoʻllamaydigan ilova uchun shu sahifada token yarating, yoki istalgan MCP mijozida buyruq sifatida `torex mcp` ni bering.", "CI uchun: `TOREX_URL` va `TOREX_TOKEN` muhit oʻzgaruvchilari bilan torex kirishsiz ishlaydi."] },
            { type: "tip", tone: "info", title: "TorexAi’dan farqi", text: "TorexAi panel ichidagi yordamchi va administrator ulagan model bilan ishlaydi. MCP orqali esa oʻz AI agentingiz (masalan, Claude Code) xuddi shu asboblar va skillar bilan ishlaydi." },
          ],
        },
        {
          id: "database-console",
          icon: "grid",
          title: "Maʼlumotlar bazasi konsoli",
          summary: "PostgreSQL, MySQL va MariaDB’ni pgAdmin kabi alohida sahifada boshqarish: jadvallar, SQL, tahrirlash, reja, seanslar va rollar.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Baza sahifasi → Bazani boshqarish", text: "Konsol alohida sahifada ochiladi: chapda obyektlar daraxti (baza, sxemalar, jadvallar, koʻrinishlar, ketma-ketliklar, funksiyalar, triggerlar), oʻngda tablar. Ochiq tablar va soʻrov matnlari shu brauzerda saqlanadi — sahifa yangilansa ham joyida qoladi." },
                { title: "Umumiy tab", text: "Server versiyasi, ishlash vaqti, hajm va ulanishlar; jonli grafiklar (seanslar, tranzaksiyalar yoki soʻrovlar soniyasiga, oʻqilgan va yozilgan qatorlar, kesh samarasi); bazalar roʻyxati — yaratish, oʻchirish, ochish; server sozlamalari." },
                { title: "Jadval → Maʼlumot", text: "Server tomonida sahifalash, ustun sarlavhasini bosib saralash (Shift bilan bir nechta ustun), filtrlar va erkin **WHERE** sharti. Katakni ikki marta bosib tahrirlang (JSON va uzun matn katta oynada, ENUM va mantiqiy qiymatlar roʻyxatdan, NULL/DEFAULT bir bosishda), qator qoʻshing yoki belgilab oʻchiring — oʻzgarishlar rang bilan belgilanadi va **Saqlash**da bitta tranzaksiyada yuboriladi: bittasi xato boʻlsa, hech biri qoʻllanmaydi." },
                { title: "Jadval → Tuzilma va DDL", text: "Ustunlar (tur, NULL, standart qiymat, kalitlar, bogʻlanishlar), indekslar va hajmi, cheklovlar, bu jadvalga bogʻlangan jadvallar, triggerlar va statistika. Ustun yoki indeks qoʻshish, nomini oʻzgartirish, oʻchirish, VACUUM/ANALYZE (MySQL’da OPTIMIZE/CHECK), TRUNCATE va DROP — har biri avval SQL’ni koʻrsatadi, siz tasdiqlaysiz." },
                { title: "Soʻrov tabi", text: "Ranglangan SQL muharriri jadval va ustun nomlarini taklif qiladi (Ctrl+Space). **Ctrl+Enter** — kursor turgan soʻrov yoki belgilangan qism, **Ctrl+Shift+Enter** yoki F5 — butun skript. Har natija alohida tabda, xato boʻlsa joyi muharrirda chiziladi. Natijani CSV/JSON qilib yuklab olish yoki jadval sifatida nusxalash mumkin; tarix va .sql fayl ochish/saqlash bor." },
                { title: "Reja (EXPLAIN)", text: "PostgreSQL rejasi daraxt koʻrinishida: har qadamning narx yoki vaqtdagi ulushi rang bilan, kutilgan va haqiqiy qatorlar yonma-yon (katta farq — ANALYZE kerakligi belgisi). **EXPLAIN ANALYZE** soʻrovni haqiqatan bajaradi." },
              ],
            },
            { type: "tip", tone: "info", title: "Tranzaksiyalar", text: "Har bir soʻrov tabining oʻz ulanishi bor: `BEGIN` dan keyingi oʻzgarishlar **Commit** yoki **Rollback** bosilguncha boshqalarga koʻrinmaydi — tab tepasidagi sariq panel shuni eslatadi. 20 daqiqa harakatsiz qolgan ulanish yopiladi va ochiq tranzaksiya bekor qilinadi. **Faqat oʻqish** kalitini yoqsangiz, tabdagi soʻrovlar maʼlumotni oʻzgartira olmaydi." },
            { type: "list", items: ["**Seanslar** tabi bazaga ulangan barcha seanslarni jonli koʻrsatadi: kim, qaysi bazadan, qaysi soʻrov va qancha vaqtdan beri. Uzoq soʻrovni **bekor qilish** yoki seansni **uzish** mumkin.", "**Rollar** (MySQL’da Foydalanuvchilar): huquqlar, aʼzolik, yangi rol yoki foydalanuvchi yaratish (parol avtomatik), parolni almashtirish va oʻchirish.", "Jadvalni CSV, JSON yoki INSERT skript sifatida yuklab olish mumkin (joriy filtr va saralash bilan); CSV faylni import qilsangiz, qatorlar avval yangi qator sifatida koʻrinadi — tekshirib saqlaysiz.", "Konsol **dasturchi** roli bilan ochiladi (kirish maʼlumotlarini koʻrish bilan bir xil huquq). Maʼlumotni oʻzgartiruvchi soʻrovlar, tahrirlangan qatorlar, eksport va seanslarni uzish audit jurnaliga yoziladi; soʻrov matni va qiymatlar yozilmaydi."] },
            { type: "tip", tone: "work", text: "Konsol bazaga ochiq port orqali emas, loyiha tarmogʻidagi vaqtinchalik yordamchi konteyner orqali ulanadi — tashqi port ochish shart emas va masofaviy (SSH) serverlarda ham ishlaydi." },
          ],
        },
        {
          id: "backups",
          icon: "archive",
          title: "Zaxira nusxalar",
          summary: "Qoʻlda yoki jadval boʻyicha; serverda, S3’da yoki oʻz fayl omboringizda; bir bosishda tiklash.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Baza → Zaxira nusxalar → Zaxira nusxa yaratish", text: "PostgreSQL, MySQL, MariaDB, MongoDB, Redis, ClickHouse va MinIO uchun. Nusxa roʻyxatda hajmi va vaqti bilan chiqadi; **yuklab olish** yoki **tiklash** mumkin." },
                { title: "Baza → Zaxira nusxalar → Jonli nusxa", text: "Faqat PostgreSQL uchun. Baza zaxira serverda (server sahifasidagi **Server ishlamay qolsa** boʻlimida tanlanadi) uzluksiz takrorlanadi. Server oʻlsa, baza oʻsha nusxada davom etadi, koʻpi bilan oxirgi soniyalar yoʻqoladi. Zaxira nusxalar baribir kerak: adashib oʻchirilgan maʼlumot jonli nusxadan ham oʻchadi." },
                { title: "Avtomatik jadval", text: "Cron ifodasi (server mintaqasida) va saqlash soni (1–365): eskilari oʻzi oʻchiriladi." },
                { title: "Tashqi manzil", text: "[Sozlamalar → S3 manzillar](/settings/storage)da AWS S3, Cloudflare R2, MinIO… yoki loyihadagi **Fayl ombori**ni tanlang — har bir nusxa oʻsha yerga ham yuboriladi." },
              ],
            },
            { type: "tip", tone: "bad", title: "Tiklash", text: "Tiklash bazadagi joriy maʼlumotlarni nusxadagi holat bilan almashtiradi. Avval yangi nusxa oling." },
            { type: "list", items: ["**Ilova disklari** — Ilova → Kengaytirilgan → Disklar → **Zaxiralar**: diskdagi fayllar (yuklamalar, SQLite) `.tar.gz` arxiv sifatida olinadi, egalari va ruxsatlari bilan. Jadval (har 6 soatda, har kuni, har hafta yoki oʻz cron ifodangiz), saqlash soni va S3 manzil bazalardagi kabi.", "Faylga yozib turgan dastur uchun **Zaxira paytida ilovani pauza qilish**ni yoqing: ilova bir necha soniya muzlatiladi, soʻrovlar uzilmaydi, nusxa esa toʻliq mos chiqadi.", "Diskni tiklashda ilova toʻxtatiladi, avval hozirgi holatning nusxasi olinadi (“Tiklashdan oldingi holat”), fayllar almashtiriladi va ilova qayta ishga tushadi. Biror narsa notoʻgʻri ketsa, oʻsha nusxadan orqaga qaytish mumkin."] },
          ],
        },
        {
          id: "transfer",
          icon: "download",
          title: "Loyihani boshqa panelga koʻchirish",
          summary: "Loyihani ilovalari, sozlamalari, maʼlumotlar bazalari, fayllari va kodi bilan bitta shifrlangan arxivga eksport qilib, boshqa TorexPloy panelga import qilish.",
          to: "/transfers",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Eksport", text: "Loyiha sahifasida **⋯ → Eksport qilish**. Nimalar kirishini tanlang: maʼlumotlar bazalari (dump), fayl omborlari, volumelar, ilovalar kodi va xohlasangiz tayyor imagelar. Sozlamalar, oʻzgaruvchilar, domenlar, cron vazifalar va kalitlar har doim kiradi." },
                { title: "Parolni saqlang", text: "Arxiv AES-256 bilan shifrlanadi. Panel kuchli parol yaratadi (yoki oʻzingiznikini kiritasiz) va uni eksport sahifasida koʻrsatadi. Parolsiz arxivni hech kim ocha olmaydi." },
                { title: "Arxivni olib oʻting", text: "Uch yoʻl bor: **.torexploy** faylni yuklab olish; **koʻchirish havolasi** (boshqa panel arxivni toʻgʻridan-toʻgʻri tortib oladi, parol havolaning # qismida); yoki **S3** manziliga nusxa." },
                { title: "Import", text: "Yangi panelda [Koʻchirish → Import](/transfers/import): faylni yuklang, havolani qoʻying yoki S3 dan tanlang. Parol bilan oching." },
                { title: "Rejani tasdiqlang", text: "Server, loyiha nomi va har bir ilovaning kod manbaini tanlang. Bu panelda band domen va portlar oldindan koʻrsatiladi. **Importni boshlash**ni bosing: arxiv tekshiriladi, servislar yaratilib maʼlumotlari tiklanadi, volumelar toʻldiriladi va ilovalar joylashtiriladi." },
              ],
            },
            {
              type: "table",
              head: ["Ilova manbai", "Import qilingan joyda"],
              rows: [
                ["GitHub, oʻsha hisob ulangan", "Repozitoriyga avtomatik bogʻlanadi (repo nomi boʻyicha), push bilan deploy va preview ishlaydi."],
                ["GitHub ulanmagan", "Arxivdagi koddan (ishlab turgan commit) ishga tushadi; keyin repozitoriyni ulash mumkin."],
                ["GitLab, Bitbucket", "Shu turdagi ulanish boʻlsa, repozitoriyga bogʻlanadi; boʻlmasa arxivdagi koddan."],
                ["Ochiq git manzil, SSH deploy kalit", "Manzil va deploy kalit oʻzi bilan keladi."],
                ["Yuklangan kod (upload)", "Arxivdagi zip yuklangan kod sifatida tiklanadi."],
                ["Tayyor image tanlansa", "Qayta yigʻmasdan, oʻsha image bilan darhol ishga tushadi."],
              ],
            },
            { type: "list", items: ["Maʼlumotlar bazalari **bir xil foydalanuvchi va parollar** bilan yaratiladi, servis nomlari ham saqlanadi: ilovalardagi ulanish manzillari oʻzgarmaydi.", "Fayl omborlari bucketlari, fayllari va **oʻsha kirish kalitlari** bilan tiklanadi.", "Import toʻxtab qolsa (masalan, server uzilsa), **Qayta urinish** uni toʻxtagan joyidan davom ettiradi, hech narsa ikki marta yaratilmaydi.", "Terminaldan: `torex export SHOP --link` va boshqa panelda `torex import <havola>`.", "Koʻchirish faqat jamoa **administratorlari** uchun; token ishlatilsa, u toʻliq ruxsatli boʻlishi kerak."] },
            { type: "tip", tone: "work", title: "DNS", text: "Import qilingandan keyin domenlarning DNS yozuvlarini yangi server IP manziliga yoʻnaltiring: HTTPS sertifikati oʻzi chiqariladi." },
          ],
        },
        {
          id: "filestore",
          icon: "hard-drive",
          title: "Fayl ombori (S3)",
          summary: "Rasmlar, hujjatlar va zaxira nusxalar uchun S3 bilan mos ombor — AWS SDK, rclone, s3cmd bilan ishlaydi.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Loyiha → Yaratish → Fayl ombori", text: "Bir bosishda SeaweedFS koʻtariladi; Umumiy tabida endpoint va root kalitlar." },
                { title: "Bucket va kalitlar", text: "**Fayllar** tabida bucket yarating, fayl yuklang, ochiq havola oling. **Kalitlar** tabida har bir ilova uchun alohida access key (faqat kerakli bucket’larga ruxsat)." },
                { title: "Ilovaga ulash", text: "Oʻzgaruvchilar → Ulanish qoʻshish: ilova `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `AWS_*` oʻzgaruvchilarini oladi. Tashqi ilovalar, SDK namunalari (Node, Python, PHP, Go, Java, .NET, Ruby, Django, CLI) va vaqtinchalik havolalar — omborning **Hujjatlar** tabida, aynan shu ombor uchun toʻldirilgan." },
                { title: "Domen", text: "**Domenlar** tabida `files.example.uz` kabi manzil bersangiz, fayllar HTTPS orqali toʻgʻridan-toʻgʻri tarqatiladi." },
              ],
            },
          ],
        },
        {
          id: "templates",
          icon: "grid",
          title: "Shablonlar",
          summary: "130+ tayyor ilova (n8n, WordPress, Nextcloud, Gitea, Grafana, Open WebUI…) — kerakli baza, disk va sozlamalar bilan bir bosishda.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Loyiha → Yaratish → Shablondan", text: "Toifalar yoki qidiruv orqali tanlang; kartada qaysi baza kerakligi va taxminiy xotira koʻrsatilgan." },
                { title: "Nom, server, domen", text: "Oʻng tomonda nimalar yaratilishi roʻyxati. Domen boʻsh qolsa, avtomatik manzil." },
                { title: "Birinchi kirish", text: "Oʻrnatilgach ilovaning Umumiy tabida **Birinchi kirish** kartasi: login/parol qayerda (Oʻzgaruvchilar, log yoki sozlash sahifasi) aniq yozilgan." },
              ],
            },
            { type: "tip", tone: "info", text: "Shablondan yaratilgan ilova oddiy ilova: oʻzgaruvchilar, domen, baza, zaxira — hammasi tahrirlanadi." },
          ],
        },
      ],
    },
    {
      id: "team",
      title: "Jamoa va xavfsizlik",
      sections: [
        {
          id: "roles",
          icon: "users",
          title: "Jamoa va rollar",
          summary: "Aʼzolarni havola bilan taklif qiling; har kimga kerakli darajadagi ruxsat bering.",
          to: "/settings/team",
          blocks: [
            {
              type: "table",
              head: ["Rol", "Nima qila oladi"],
              rows: [
                ["Kuzatuvchi", "Hammasini koʻradi (loglar, metrikalar, tarix), lekin oʻzgartira olmaydi."],
                ["Dasturchi", "Ilova va baza yaratadi, joylashtiradi, oʻzgaruvchilar va domenlarni boshqaradi, zaxira oladi."],
                ["Administrator", "Qoʻshimcha: registrlar, S3 manzillar, bildirishnomalar, serverlar, Docker va Proksi, xizmatlarni oʻchirish."],
                ["Egasi", "Jamoa egasi: aʼzolar va rollar, jamoani oʻchirish."],
                ["Instansiya administratori", "Platforma sozlamalari (domen, vaqt mintaqasi, image saqlash), yangilash. Panelni uning jamoasidagi admin va egalar ham yangilay oladi."],
              ],
            },
            { type: "p", text: "**Taklif**: Sozlamalar → Jamoa → Taklif qilish → havolani nusxalab yuboring (kutilayotgan takliflar roʻyxatidan qayta nusxalash mumkin). Bir kishi bir nechta jamoada boʻlishi mumkin — yon panel yuqorisidan almashtiriladi." },
          ],
        },
        {
          id: "security",
          icon: "shield",
          title: "Xavfsizlik",
          summary: "Passkey, ikki bosqichli tasdiqlash, API tokenlar, deploy hook, audit jurnali.",
          to: "/settings/security",
          blocks: [
            {
              type: "list",
              items: [
                "**Passkey** — Sozlamalar → Xavfsizlik → **Passkey qoʻshish**: barmoq izi, yuz yoki qurilma PIN-kodi bilan kirasiz, parol ham, kod ham soʻralmaydi. Kirish sahifasida **Passkey bilan kirish** tugmasi chiqadi, email maydonining tavsiyalarida ham koʻrinadi. Passkey faqat panelning HTTPS domenida ishlaydi (IP manzilda emas) va oʻsha domenga bogʻlanadi: domen oʻzgarsa, passkey’larni qaytadan qoʻshish kerak. Parol zaxira yoʻl sifatida qoladi.",
                "**2FA** — Sozlamalar → Xavfsizlik: autentifikator ilovasi (TOTP) va zaxira kodlar.",
                "**Parol esdan chiqsa** — panelga kirgan boʻlsangiz (masalan, GitHub yoki passkey bilan), Sozlamalar → Xavfsizlikda parol maydoni ostidagi **Parolni unutdingizmi?** havolasini bosing va oʻzingizni hisobingizga bogʻlangan GitHub hisobi yoki passkey bilan tasdiqlang. Shundan soʻng 10 daqiqa davomida joriy parol soʻralmaydi: yangi parol oʻrnatish, passkey qoʻshish yoki 2FA’ni oʻchirish mumkin. Panelga umuman kira olmasangiz, serverda `reset-password` buyrugʻi bor (README’ga qarang).",
                "**API tokenlar** — [Sozlamalar → API tokenlar](/settings/tokens): CI yoki skriptlar uchun; har bir token jamoaga bogʻlangan, muddatini belgilash mumkin.",
                "**Deploy hook** — Ilova → Joylashtirishlar pastida: maxfiy URL, unga `POST` yuborilsa joylashtirish boshlanadi (masalan, GitLab CI’dan). Havolani istalgan vaqt yangilash mumkin.",
                "**Audit jurnali** — [kim, qachon, nima qilgani](/settings/audit): kirishlar, oʻzgarishlar, parollarni koʻrish.",
                "Barcha maxfiy maʼlumotlar (parollar, tokenlar, GitHub kalitlari) serverda shifrlangan holda saqlanadi (`PLOY_SECRET_KEY`).",
              ],
            },
          ],
        },
        {
          id: "notifications",
          icon: "bell",
          title: "Bildirishnomalar",
          summary: "Telegram, Discord, Slack yoki imzolangan webhook — xato joylashtirish, ilova qulashi, zaxira xatosi, server uzilishi haqida.",
          to: "/settings/notifications",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Kanal qoʻshish", text: "Tur (Telegram bot tokeni va chat ID; Discord/Slack webhook URL; oʻz webhook’ingiz) va xabar tili." },
                { title: "Hodisalar", text: "Qaysi hodisalar kelsin: joylashtirish muvaffaqiyatli/xato, ilova qulagan (crash-loop), zaxira nusxa xatosi, server uzildi, server resurslari tugayapti (disk, xotira, protsessor)." },
                { title: "Sinash", text: "«Saqlash va sinash» test xabar yuboradi; oxirgi yuborish holati roʻyxatda koʻrinadi." },
              ],
            },
          ],
        },
      ],
    },
    {
      id: "platform",
      title: "Platforma",
      sections: [
        {
          id: "servers",
          icon: "server",
          title: "Serverlar",
          summary: "Panel turgan `main` serverdan tashqari SSH orqali boshqa serverlarni ulang; ilovalar va bazalar istalganida ishlaydi.",
          to: "/servers",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Serverlar → Server qoʻshish", text: "Nom, `user@host`, port va serverga kirish usuli: SSH parol (bir marta, panel kalitini oʻrnatish uchun; saqlanmaydi), oʻz shaxsiy kalitingiz yoki panel kalitini qoʻlda qoʻshish. Platforma ulanadi, Docker’ni tekshiradi (kerak boʻlsa oʻrnatadi) va proksini koʻtaradi." },
                { title: "Tekshirish", text: "Holat **Tayyor** boʻlgach, ilova yaratishda shu serverni tanlash mumkin. Muammo boʻlsa «Qayta tekshirish» sababini koʻrsatadi." },
                { title: "Ommaviy IP", text: "Avtomatik aniqlanadi; tashqi portlar va DNS tekshiruvi shu IP’ga tayanadi. Aniqlanmagan boʻlsa — «Qayta tekshirish»." },
              ],
            },
            { type: "p", text: "[Docker](/docker) sahifasida serverdagi konteynerlar, image’lar va disklar; [Proksi](/proxy)da marshrutlar va Caddy holati (administrator)." },
          ],
        },
        {
          id: "kubernetes",
          icon: "layers",
          title: "Kubernetes",
          summary: "Ilovalarni bir nechta mashinaga yoyish va yuklamaga qarab koʻpaytirish uchun klaster ulang. Koʻpchilikka Docker server yetadi.",
          to: "/servers",
          blocks: [
            { type: "p", text: "Kubernetes klasteri serverlar roʻyxatidagi yana bir server: ilova yaratishda uni oddiy server kabi tanlaysiz. Uni ilova bir nechta mashinada ishlashi, bitta mashina oʻchganda ham toʻxtamasligi yoki yuklama oshganda oʻzi koʻpayishi kerak boʻlganda tanlang. Bitta-ikkita server yetadigan boʻlsa, Docker server soddaroq va tavsiya etiladi." },
            {
              type: "steps",
              items: [
                { title: "Tayyor klasterni ulash", text: "[Serverlar](/servers) → Server qoʻshish → Kubernetes → Tayyor klaster. Klasterning kubeconfig faylini toʻliq holda qoʻying: uni `kubectl config view --minify --flatten --raw` buyrugʻi chiqaradi. Bulutdagi klasterlar (GKE, EKS, AKS) uchun oynadagi “Boshqariladigan bulut” boʻlimidagi skriptdan foydalaning: u panel uchun alohida kirish yaratadi." },
                { title: "Yoki k3s oʻrnatish", text: "Server qoʻshish → Kubernetes → k3s oʻrnatish. Panel boʻsh mashinaga SSH orqali kirib, k3s oʻrnatadi. Mashinada kamida 2 GB xotira boʻlsin, 80 va 443 portlar boʻsh boʻlsin. Panel turgan mashina ham, Docker server ham yaramaydi." },
                { title: "Registrni tanlash", text: "Koddan yigʻiladigan ilovalar uchun klaster sahifasidagi “Image’lar qayerga yuboriladi” kartasida registr va repozitoriyani tanlang. Registrni avval [Sozlamalar → Registrlar](/settings/registries) sahifasida ulang. Uning logini yozish (push) huquqiga ega boʻlishi kerak." },
                { title: "Mashina qoʻshish", text: "k3s klasterida “Mashina qoʻshish” yangi mashinaga bir marta kirib, uni klasterga ulaydi. Mashinalar orasida UDP 51820 hamda TCP 6443 va 10250 portlar ochiq boʻlishi kerak. Tayyor klasterga mashinalarni uning oʻz vositalari bilan qoʻshasiz." },
              ],
            },
            {
              type: "table",
              head: ["Klasterda ishlaydi", "Docker serverlarda qoladi"],
              rows: [
                ["Veb-ilovalar va fon ishchilari: git, image yoki arxivdan", "Bazalar va fayl ombori"],
                ["Joylashtirish, orqaga qaytarish, qayta ishga tushirish", "Compose steklari va shablonlar"],
                ["Oʻzgaruvchilar, domenlar va HTTPS", "Disklar va ularning zaxira nusxalari"],
                ["Loglar, terminal, monitoring", "Cron vazifalar"],
                ["Replikalar va yuklamaga qarab avtomatik kengayish", "Zaxira server va loyihani import qilish"],
              ],
            },
            { type: "tip", tone: "work", title: "Image klasterga faqat registr orqali yetadi", text: "Klasterning oʻzida yigʻilmaydi: ilova Docker serverda (odatda panel serverida) yigʻiladi, registrga yuboriladi va klaster uni oʻsha yerdan tortadi. Registr tanlanmagan boʻlsa, faqat tayyor image’li ilovalar ishlaydi. Qisqa muddatli tokenlar (masalan, AWS ECR’niki) qoʻllab-quvvatlanmaydi, yuborilgan teglar esa registrdan oʻchirilmaydi." },
            {
              type: "list",
              items: [
                "Klasterdagi ilovani bazaga bir bosishda ulab boʻlmaydi: bazaning tashqi kirishini yoqing va manzilini oʻzgaruvchi sifatida kiriting. Bunday ulanish shifrlanmagan boʻladi.",
                "Ilovaga disk ulanmaydi: ilova yozgan fayllar pod almashganda yoʻqoladi.",
                "Bitta klaster bitta panelga tegishli: uni ikkinchi panelga ulab boʻlmaydi.",
                "Avtomatik kengayish protsessor sarfiga qaraydi, chegarasi 70 foiz qilib belgilangan. Buning uchun klasterda metrics API (`metrics-server`) boʻlishi kerak.",
                "Klasterdagi 80 va 443 portlarni boshqa ingress egallagan boʻlsa, domenlar ochilmaydi. HTTP/3 klasterda ishlamaydi.",
              ],
            },
          ],
        },
        {
          id: "settings",
          icon: "settings",
          title: "Platforma sozlamalari",
          summary: "Panel domeni, ilovalar domeni, vaqt mintaqasi, image saqlash, registrlar va S3 manzillar.",
          to: "/settings/platform",
          blocks: [
            {
              type: "list",
              items: [
                "**Veb-server** — panel domeni (HTTPS), ilovalar uchun wildcard domen, Proksi holati.",
                "**Vaqt mintaqasi** — butun instansiya uchun bitta IANA zonasi: paneldagi sanalar, cron va zaxira jadvallari, konteynerlarning `TZ` oʻzgaruvchisi. Yuqoridagi soatdan ham oʻzgartiriladi.",
                "**Image saqlash** — har bir ilova uchun nechta oxirgi image saqlansin (orqaga qaytish uchun).",
                "**Registrlar** — Docker Hub, GHCR va xususiy registr loginlari: xususiy image’larni tortish uchun.",
                "**DNS** — Cloudflare hisobi: server ishlamay qolib, ilovalar zaxira serverga koʻchsa, domenlar ham oʻzi oʻtadi.",
                "**S3 manzillar** — zaxira nusxalar yuboriladigan tashqi omborlar.",
                "**Git** — GitHub App: bir bosishda yaratiladi, webhook va ruxsatlar avtomatik. GitLab (gitlab.com yoki oʻz serveringiz) va Bitbucket access token bilan ulanadi; token shifrlangan holda saqlanadi va brauzerga qaytarilmaydi.",
              ],
            },
          ],
        },
        {
          id: "updates",
          icon: "refresh",
          title: "Yangilash",
          summary: "Panel oʻzini oʻzi yangilaydi: yangi versiya chiqsa yon panelda tugma paydo boʻladi; ilovalar va bazalar toʻxtamaydi.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Xabar", text: "Har 6 soatda (`PLOY_UPDATE_INTERVAL_SEC`, kamida 600) kuzatilayotgan branch tekshiriladi; yangi commit boʻlsa yon panelda **Yangilanish mavjud**, Sozlamalar → Veb-server’da oʻzgarishlar roʻyxati." },
                { title: "Yangilash", text: "Instansiya administratori yoki uning jamoasidagi admin tugmani bosadi (yon paneldagi **Yangilanish mavjud** tugmasi yoki pastdagi versiya yozuvi orqali): vaqtinchalik `ploy-updater` konteyneri yangi image’ni tayyorlab, panelni xuddi shu portlar va disklar bilan qayta yaratadi, sogʻlomligini tekshiradi." },
                { title: "Xato boʻlsa", text: "Eski versiya avtomatik qaytariladi va sabab paneldagi holatda koʻrinadi. Qoʻlda yangilash — oʻrnatish buyrugʻining `update` rejimi:" },
                { title: "Qoʻlda yangilash buyrugʻi", text: "`curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git sh -s update`" },
              ],
            },
          ],
        },
        {
          id: "troubleshooting",
          icon: "wrench",
          title: "Muammolarni hal qilish",
          summary: "Eng koʻp uchraydigan vaziyatlar va ularning oddiy yechimlari.",
          blocks: [
            {
              type: "faq",
              items: [
                { q: "Oʻrnatishda «port 80 is already used by another container»", a: "Serverda boshqa veb-server (nginx, apache, traefik) yoki eski proksi 80-portni band qilgan. Uni toʻxtating (`docker ps`, `sudo ss -ltnp | grep :80`) va skriptni qayta ishga tushiring — Caddy 80/443 ni oʻzi boshqaradi." },
                { q: "Ilova bazaga ulanolmayapti (timeout, connection refused)", a: "`localhost` yoki tashqi IP emas, **ichki manzil**dan foydalaning: baza nomi va porti (`postgres:5432`). Eng osoni — ilovani bazaga **ulash** va `${DB_DATABASE_URL}` oʻzgaruvchisini ishlatish. Baza va ilova bir loyihada boʻlishi shart." },
                { q: "Yigʻish xato bilan tugadi", a: "Joylashtirish logini oching — qaysi bosqichda toʻxtagani koʻrinadi. Koʻpincha: notoʻgʻri root papka, yetishmayotgan start buyrugʻi, Node/Python versiyasi. Umumiy → Yigʻish kartasida usulni va buyruqlarni aniq belgilang yoki Dockerfile ishlating; **Rejani koʻrish** nima aniqlanganini koʻrsatadi." },
                { q: "Domen ochilmayapti yoki sertifikat yoʻq", a: "Ilova → Domenlar’da DNS holatiga qarang: A yozuv server IP’siga qaramagan yoki hali tarqalmagan. 80 va 443 portlar ochiq boʻlishi shart. Proksi sahifasida marshrut borligini tekshiring." },
                { q: "Oldingi versiyaga qaytib boʻlmayapti («Image oʻchirilgan»)", a: "Image saqlash chegarasidan tashqarida qolgan versiyalar diskdan oʻchiriladi. Sozlamalar → Veb-server’da sonni oshiring; kerakli commit’ni qayta joylashtirish ham mumkin." },
                { q: "Joylashtirish «Navbatda» turibdi", a: "Shu ilovaning boshqa joylashtirishi ishlayapti yoki server band. Joylashtirishlar sahifasida jonli jarayonni koʻring; kerak boʻlsa bekor qiling." },
                { q: "«Docker is not reachable»", a: "Serverda Docker toʻxtagan: `sudo systemctl status docker`, keyin `sudo systemctl start docker`. SSH serverlarda — Serverlar → Qayta tekshirish." },
                { q: "Tashqi URL’da host yoʻq, faqat `:5432`", a: "Serverning ommaviy IP’si aniqlanmagan. Serverlar → server → **Qayta tekshirish**; shundan soʻng toʻliq manzil chiqadi. Firewall’da portni ochishni unutmang." },
              ],
            },
          ],
        },
      ],
    },
  ],
};
