# Sozlash

[← README](../README.md) · [Oʻrnatish](INSTALLATION.md) · [Imkoniyatlar](FEATURES.md) · [Arxitektura](ARCHITECTURE.md)

Kundalik sozlamalarning deyarli hammasi panelning oʻzida (**Sozlamalar**). Bu sahifadagi oʻzgaruvchilar faqat oʻrnatish va panel jarayonining oʻzi uchun.

## Oʻrnatish skripti

`deploy/install.sh` ishga tushirilganda oʻqiladi.

| Oʻzgaruvchi | Default | Maʼnosi |
|---|---|---|
| `TORXPLOY_SOURCE` | skript turgan repozitoriya | Manba: papka yoki Git URL. `curl … \| sh` bilan oʻrnatganda berilishi shart (yoki `TORXPLOY_IMAGE`) |
| `TORXPLOY_REF` | `main` | `TORXPLOY_SOURCE` URL boʻlganda yigʻiladigan branch yoki teg |
| `TORXPLOY_IMAGE` | yoʻq | Serverda yigʻish oʻrniga tayyor image, masalan `ghcr.io/to-rex/torexploy:main` |
| `TORXPLOY_PORT` | `3000` | Domen sozlanguncha panel ochiladigan port; `0` boʻlsa port ochilmaydi |

## Panel jarayoni

`ploy-control` konteynerining muhit oʻzgaruvchilari. Ishlab chiqishda `npm run dev` oldidan beriladi.

| Oʻzgaruvchi | Default | Maʼnosi |
|---|---|---|
| `PLOY_DATA_DIR` | `/var/lib/torexploy` (prod), `./data` (dev) | Holat katalogi |
| `PLOY_PORT` | `3000` | HTTP port |
| `PLOY_PUBLIC_URL` | — | Panelning tashqi manzili (domen sozlamasidan ustun) |
| `PLOY_SECRET_KEY` | `data/secret.key` | Shifrlash kaliti (kamida 32 belgi) |
| `PLOY_DOCKER_SOCKET` | avtomatik | Lokal Docker soketi. Berilmasa: `DOCKER_HOST`, docker CLI'ning joriy konteksti, `/var/run/docker.sock`, Docker Desktop, OrbStack, Colima, Rancher Desktop |
| `PLOY_BUILD_TIMEOUT_MINUTES` | `30` | Bitta build uchun vaqt chegarasi |
| `PLOY_DRAIN_SECONDS` | `10` | Eski versiya trafikni yakunlashi uchun vaqt |
| `PLOY_FAILOVER_MINUTES` | `5` | Server shuncha daqiqa javob bermasa, ilovalari zaxira serverga koʻchadi (kamida 2). `install.sh` ga ham shu nom bilan beriladi |
| `PLOY_K3S_VERSION` | `v1.37.4+k3s1` | Panel mashinaga oʻrnatadigan va klasterga qoʻshiladigan mashinalarga qoʻyadigan k3s versiyasi |
| `PLOY_KUBE_ALLOW_LOCAL` | `false` | `kubeconfig`dagi manzil panel turgan mashinaning oʻzi (`127.0.0.1`) boʻlishiga ruxsat. Faqat sinov uchun |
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
