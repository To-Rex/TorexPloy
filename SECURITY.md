# Xavfsizlik siyosati

**English:** please report vulnerabilities privately through [GitHub Security Advisories](https://github.com/To-Rex/TorexPloy/security/advisories/new), not in a public issue. You can write in English or Russian.

TorexPloy serverda Docker soketi bilan, yaʼni root darajasidagi huquq bilan ishlaydi. Shu sababli zaifliklarga jiddiy qaraymiz va ularni ochiq muhokamadan oldin tuzatishga harakat qilamiz.

## Zaiflikni qanday xabar qilish

Zaiflikni **ochiq issue qilib yozmang**. Uni yopiq tarzda yuboring:

1. [Yangi xavfsizlik xabari](https://github.com/To-Rex/TorexPloy/security/advisories/new) sahifasini oching (repozitoriyada: Security → Report a vulnerability).
2. Quyidagilarni yozing:
   - muammo nimada va uning oqibati (kim nimaga erisha oladi);
   - qaysi versiya yoki commit (panelning pastki chap burchagida koʻrinadi);
   - takrorlash qadamlari yoki namuna kod;
   - agar boʻlsa, tuzatish boʻyicha taklifingiz.

Oʻzbek, rus yoki ingliz tilida yozishingiz mumkin.

## Nima kutish mumkin

- Xabaringizni 3 ish kuni ichida olganimizni tasdiqlaymiz.
- 7 kun ichida bahomizni va tuzatish rejasini aytamiz.
- Tuzatish chiqqach, xohlasangiz, ismingiz oʻzgarishlar tarixida va xavfsizlik xabarida koʻrsatiladi.
- Tuzatish chiqmaguncha tafsilotlarni oshkor qilmaslikni soʻraymiz.

## Qoʻllab-quvvatlanadigan versiyalar

Xavfsizlik tuzatishlari faqat oxirgi versiyaga (`main` branch) chiqariladi. Panelni Sozlamalar’dagi yangilash tugmasi yoki `sudo sh deploy/install.sh update` bilan yangilab turing.

## Nimalar zaiflik hisoblanadi

Masalan:

- tizimga kirmasdan yoki oʻz rolidan yuqori huquq bilan amal bajarish;
- bir jamoaning maʼlumoti, sirlari yoki konteynerlariga boshqa jamoadan kirish;
- ilova konteyneridan panelga, Docker soketiga yoki boshqa loyiha tarmogʻiga chiqish;
- sirlarning loglarda, API javoblarida, image tarixida yoki arxivlarda ochiq qolishi;
- TorexAi, MCP yoki `torex` orqali tasdiqsiz yoki ruxsatsiz amal bajartirish;
- webhook, yuklash yoki import orqali serverda buyruq bajarish.

Zaiflik emas: administrator oʻz serverida bajara oladigan amallar (administrator Docker orqali baribir toʻliq huquqqa ega), eskirgan brauzerlardagi muammolar, uchinchi tomon image’laridagi (bazalar, shablonlar) zaifliklar. Ularni tegishli loyihaga xabar qiling.

Panelni himoyalash boʻyicha tavsiyalar: [README, “Xavfsizlik” boʻlimi](README.md#xavfsizlik).
