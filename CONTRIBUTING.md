# Hissa qoʻshish

TorexPloy’ga yordam bermoqchi boʻlganingiz uchun rahmat. Xato haqida xabar, taklif, tarjima tuzatishi va kod birdek qadrlanadi.

- Xato yoki taklif: [yangi issue](https://github.com/To-Rex/TorexPloy/issues/new/choose) oching.
- Xavfsizlik zaifligi: ochiq issue emas, [SECURITY.md](SECURITY.md) boʻyicha yopiq xabar yuboring.
- Katta oʻzgarish: kod yozishdan oldin issue’da kelishib oling, ishingiz bekor ketmasin.

## Ishga tushirish

Node.js 26 kerak. Deploy funksiyalari uchun lokal Docker ham kerak (Docker Desktop, OrbStack yoki Colima).

```sh
npm install
npm run dev        # API: http://localhost:3000
npm run dev:web    # panel: http://localhost:5173
npm run verify     # turlar tekshiruvi + testlar + build
```

Muhit oʻzgaruvchilari va boshqa tafsilotlar: [README, “Ishlab chiqish”](README.md#ishlab-chiqish). Tuzilma va dizayn qarorlari: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Loyiha tuzilishi

| Papka | Vazifasi |
|---|---|
| `packages/shared` | Server va panel uchun umumiy turlar, zod sxemalari, konstantalar |
| `packages/server` | API, deploy, Docker, proksi, TorexAi (Node TypeScript’ni build’siz ishga tushiradi) |
| `packages/web` | Panel (React) |
| `packages/cli` | `torex` buyruq qatori |
| `deploy/` | Serverga oʻrnatish va yangilash skripti |

## Qoidalar

- **Kam kod.** Mavjud yordamchi funksiya va komponentlardan foydalaning. Yangi bogʻliqlik (npm paketi) faqat jiddiy sabab boʻlsa qoʻshiladi.
- **Testlar.** Yangi mantiq oʻz testi bilan keladi (`*.test.ts`, fayl yonida, `node:test`). Xato tuzatilsa, avval uni takrorlaydigan test yoziladi.
- **Tillar.** Interfeysdagi har bir yangi matn `packages/web/src/i18n/uz.ts`ga va qolgan til fayllariga (`ru`, `en`, `kaa`, `ky`, `tg`, `kk`, `tk`) yoziladi. Oʻzbek kirill va yangi lotin avtomatik hosil boʻladi. `catalogs.test.ts` kalitlar va `{oʻrin}`lar bir xilligini tekshiradi.
- **Xavfsizlik.** Kiruvchi maʼlumot zod sxemasi bilan tekshiriladi, sirlar shifrlangan holda saqlanadi va loglarga tushmaydi, har bir amal foydalanuvchi roli bilan cheklanadi.
- **Bogʻliqlik qoʻshilsa** `npm run notices` ni ishga tushiring: u `THIRD_PARTY_NOTICES.md`ni yangilaydi va MIT bilan mos kelmaydigan litsenziyani rad etadi.
- **Izohlar va commit xabarlari ingliz tilida.** Commit sarlavhasi: `Soha: nima oʻzgardi` koʻrinishida, masalan `Domains: redirect www to the apex`.

## Pull request

1. Repozitoriyani fork qiling va `main`dan yangi branch oching.
2. Oʻzgarishni kiriting, `npm run verify` oʻtishiga ishonch hosil qiling.
3. `CHANGELOG.md`dagi “Kutilmoqda” boʻlimiga bir-ikki qator yozing.
4. Pull request oching va shablonni toʻldiring. Interfeys oʻzgargan boʻlsa, skrinshot qoʻshing.

Versiyani `npm run bump` bilan loyiha egasi oshiradi (tuzatish uchun `patch`, yangi imkoniyat uchun `minor`); pull request’da versiyaga tegmang.

## Litsenziya

Loyiha [MIT litsenziyasi](LICENSE) ostida. Pull request yuborish bilan hissangiz ham shu litsenziya ostida tarqatilishiga rozilik bildirasiz.
