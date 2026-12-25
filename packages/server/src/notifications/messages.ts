/**
 * Notification texts, per channel language. Kept short: a notification is
 * read on a phone lock screen, the details are one tap away in the panel.
 */
import type { Locale } from '@ploy/shared';
import { toUzbekCyrillic, toUzbekNewLatin, transliterateTree } from '@ploy/shared/transliterate';
import { TRANSLATED } from './languages.ts';

export interface MessageTexts {
  deploySucceeded: string;
  deployFailed: string;
  previousServing: string;
  appCrashed: string;
  crashedHint: string;
  backupFailed: string;
  liveCopyBehind: string;
  serverOffline: string;
  serverRecovered: string;
  panelTookOver: string;
  panelTookOverHint: string;
  serverMoved: string;
  serverNotMoved: string;
  movedFromBackup: string;
  movedLive: string;
  movedNot: string;
  movedDns: string;
  dnsSwitched: string;
  diskFull: string;
  diskFilling: string;
  diskHint: string;
  memoryBusy: string;
  cpuBusy: string;
  project: string;
  open: string;
  testTitle: string;
  testText: string;
  /** Localized reasons for the most common deployment failures; others fall back to the technical message. */
  reasons: Record<string, string>;
}

const WRITTEN: Record<'uz' | 'ru' | 'en', MessageTexts> = {
  uz: {
    deploySucceeded: '✅ {app}: yangi versiya ishga tushdi',
    deployFailed: '❌ {app}: joylashtirish muvaffaqiyatsiz tugadi',
    previousServing: 'Oldingi versiya ishlashda davom etmoqda.',
    appCrashed: '⚠️ {app}: konteyner qayta-qayta toʻxtab qolmoqda',
    crashedHint: 'Sababini ilova loglarida koʻring.',
    backupFailed: '❌ {service}: zaxira nusxa olinmadi',
    liveCopyBehind: '⚠️ {service}: jonli nusxa ortda qoldi, server oʻlsa oxirgi maʼlumot yoʻqolishi mumkin',
    serverOffline: '🔌 {server} serveri bilan aloqa uzildi',
    serverRecovered: '✅ {server} serveri yana aloqada',
    panelTookOver: '🛟 Panel turgan {server} serveri ishlamay qoldi, panel endi {target} serverida ishlayapti',
    panelTookOverHint: 'Yangi manzil: {url}. Panel domenini DNS’da {ip} manziliga yoʻnaltiring.',
    serverMoved: '🚚 {server} serveri ishlamay qoldi, {target} serveriga koʻchirildi: {names}',
    serverNotMoved: '⚠️ {server} serveri ishlamay qoldi, hech narsa koʻchirilmadi',
    movedFromBackup: 'Maʼlumoti oxirgi zaxira nusxadan, undan keyingi oʻzgarishlar yoʻq: {names}',
    movedLive: 'Maʼlumoti jonli nusxadan, oxirgi soniyalargacha: {names}',
    movedNot: 'Koʻchirilmadi (diski yoki bazasining zaxira nusxasi yoʻq yoki tiklash yoqilmagan): {names}',
    movedDns: 'DNS’da bu domenlarni {ip} manziliga yoʻnaltiring: {hosts}',
    dnsSwitched: 'DNS yozuvi {ip} manziliga oʻzi almashtirildi: {hosts}',
    diskFull: '💽 {server}: disk {percent}% toʻldi, {free} GB qoldi',
    diskFilling: '📈 {server}: disk shu surʼatda taxminan {days} kunda toʻladi (hozir {percent}%)',
    diskHint: 'Ishlatilmayotgan image va build keshini server sahifasidagi “Tozalash” oʻchiradi.',
    memoryBusy: '🧠 {server}: xotira {minutes} daqiqadan beri {percent}% band',
    cpuBusy: '🔥 {server}: protsessor {minutes} daqiqadan beri {percent}% band',
    project: 'Loyiha: {project}',
    open: 'Panelda ochish',
    testTitle: '🔔 TorexPloy: sinov xabari',
    testText: 'Bu kanal ishlayapti. Tanlangan hodisalar haqida xabarlar shu yerga keladi.',
    reasons: {
      build_failed: 'Yigʻish muvaffaqiyatsiz tugadi.',
      build_timeout: 'Yigʻish vaqt chegarasidan oshib ketdi.',
      health_timeout: 'Ilova belgilangan vaqtda javob bermadi.',
      crash: 'Ilova ishga tushish paytida toʻxtab qoldi.',
      oom: 'Ilovaga xotira yetmadi.',
      pull_failed: 'Image’ni yuklab boʻlmadi.',
      push_failed: 'Image’ni registrga yuborib boʻlmadi.',
      unschedulable: 'Klasterda bu ilova uchun joy yoʻq.',
      kube_registry_missing: 'Klasterga registr ulanmagan.',
      kube_arch_mismatch: 'Yigʻish serverining protsessor turi klasternikiga mos emas.',
      kube_unreachable: 'Klasterga ulanib boʻlmadi.',
      git: 'Repozitoriyadan kodni olib boʻlmadi.',
      git_auth: 'Repozitoriyaga kirish rad etildi.',
      git_branch: 'Branch topilmadi.',
      server_not_ready: 'Server tayyor emas.',
      docker_unreachable: 'Docker’ga ulanib boʻlmadi.',
      proxy: 'Trafikni yangi versiyaga oʻtkazib boʻlmadi.',
      interrupted: 'Boshqaruv serveri qayta ishga tushdi.',
    },
  },
  ru: {
    deploySucceeded: '✅ {app}: новая версия запущена',
    deployFailed: '❌ {app}: развёртывание не удалось',
    previousServing: 'Предыдущая версия продолжает работать.',
    appCrashed: '⚠️ {app}: контейнер постоянно падает',
    crashedHint: 'Причина — в логах приложения.',
    backupFailed: '❌ {service}: резервная копия не создана',
    liveCopyBehind: '⚠️ {service}: живая копия отстала, при отказе сервера последние данные могут пропасть',
    serverOffline: '🔌 Сервер {server} перестал отвечать',
    serverRecovered: '✅ Сервер {server} снова на связи',
    panelTookOver: '🛟 Сервер панели {server} вышел из строя, панель теперь работает на {target}',
    panelTookOverHint: 'Новый адрес: {url}. Направьте домен панели в DNS на {ip}.',
    serverMoved: '🚚 Сервер {server} вышел из строя, на {target} перенесены: {names}',
    serverNotMoved: '⚠️ Сервер {server} вышел из строя, ничего не перенесено',
    movedFromBackup: 'Данные из последней резервной копии, более поздних изменений нет: {names}',
    movedLive: 'Данные из живой копии, вплоть до последних секунд: {names}',
    movedNot: 'Не перенесены (у диска или базы нет резервной копии либо восстановление не включено): {names}',
    movedDns: 'Направьте в DNS эти домены на {ip}: {hosts}',
    dnsSwitched: 'Записи DNS уже переключены на {ip}: {hosts}',
    diskFull: '💽 {server}: диск заполнен на {percent}%, осталось {free} ГБ',
    diskFilling: '📈 {server}: при таком темпе диск заполнится примерно через {days} дн. (сейчас {percent}%)',
    diskHint: 'Неиспользуемые образы и кэш сборки удаляет «Очистить» на странице сервера.',
    memoryBusy: '🧠 {server}: память занята на {percent}% уже {minutes} мин.',
    cpuBusy: '🔥 {server}: процессор загружен на {percent}% уже {minutes} мин.',
    project: 'Проект: {project}',
    open: 'Открыть в панели',
    testTitle: '🔔 TorexPloy: тестовое сообщение',
    testText: 'Канал работает. Уведомления о выбранных событиях будут приходить сюда.',
    reasons: {
      build_failed: 'Сборка завершилась ошибкой.',
      build_timeout: 'Сборка превысила лимит времени.',
      health_timeout: 'Приложение не ответило вовремя.',
      crash: 'Приложение упало при запуске.',
      oom: 'Приложению не хватило памяти.',
      pull_failed: 'Не удалось скачать образ.',
      push_failed: 'Не удалось отправить образ в реестр.',
      unschedulable: 'В кластере нет места для этого приложения.',
      kube_registry_missing: 'К кластеру не подключён реестр.',
      kube_arch_mismatch: 'Тип процессора сервера сборки не подходит кластеру.',
      kube_unreachable: 'Не удалось подключиться к кластеру.',
      git: 'Не удалось получить код из репозитория.',
      git_auth: 'Доступ к репозиторию запрещён.',
      git_branch: 'Ветка не найдена.',
      server_not_ready: 'Сервер не готов.',
      docker_unreachable: 'Не удалось подключиться к Docker.',
      proxy: 'Не удалось переключить трафик на новую версию.',
      interrupted: 'Управляющий сервер перезапустился.',
    },
  },
  en: {
    deploySucceeded: '✅ {app}: new version is live',
    deployFailed: '❌ {app}: deployment failed',
    previousServing: 'The previous version keeps serving.',
    appCrashed: '⚠️ {app}: the container keeps crashing',
    crashedHint: 'The cause is in the app logs.',
    backupFailed: '❌ {service}: backup failed',
    liveCopyBehind: '⚠️ {service}: the live copy has fallen behind, and the latest data would be lost with the server',
    serverOffline: '🔌 Server {server} stopped responding',
    serverRecovered: '✅ Server {server} is back',
    panelTookOver: '🛟 The panel’s server {server} is down, the panel now runs on {target}',
    panelTookOverHint: 'New address: {url}. Point the panel’s domain to {ip} in DNS.',
    serverMoved: '🚚 Server {server} is down, moved to {target}: {names}',
    serverNotMoved: '⚠️ Server {server} is down and nothing could be moved',
    movedFromBackup: 'Data is from the last backup, changes made after it are missing: {names}',
    movedLive: 'Data is from the live copy, up to the last seconds: {names}',
    movedNot: 'Not moved (a volume or database has no backup, or restoring is off): {names}',
    movedDns: 'Point these domains to {ip} in DNS: {hosts}',
    dnsSwitched: 'DNS records already switched to {ip}: {hosts}',
    diskFull: '💽 {server}: the disk is {percent}% full, {free} GB left',
    diskFilling: '📈 {server}: at this pace the disk will be full in about {days} days (now {percent}%)',
    diskHint: '“Clean up” on the server’s page removes unused images and build cache.',
    memoryBusy: '🧠 {server}: memory has been {percent}% in use for {minutes} minutes',
    cpuBusy: '🔥 {server}: the processor has been {percent}% busy for {minutes} minutes',
    project: 'Project: {project}',
    open: 'Open in the panel',
    testTitle: '🔔 TorexPloy: test message',
    testText: 'This channel works. Notifications for the selected events will arrive here.',
    reasons: {
      build_failed: 'The build failed.',
      build_timeout: 'The build ran out of time.',
      health_timeout: 'The app did not respond in time.',
      crash: 'The app crashed while starting.',
      oom: 'The app ran out of memory.',
      pull_failed: 'The image could not be pulled.',
      push_failed: 'The image could not be pushed to the registry.',
      unschedulable: 'No machine of the cluster has room for the app.',
      kube_registry_missing: 'The cluster has no registry.',
      kube_arch_mismatch: 'The build server’s processor type does not match the cluster’s.',
      kube_unreachable: 'The cluster could not be reached.',
      git: 'The code could not be fetched from the repository.',
      git_auth: 'Access to the repository was denied.',
      git_branch: 'The branch was not found.',
      server_not_ready: 'The server is not ready.',
      docker_unreachable: 'Docker is not reachable.',
      proxy: 'Traffic could not be switched to the new version.',
      interrupted: 'The control plane restarted.',
    },
  },
};

export function fill(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => params[key] ?? match);
}

/** Every interface language: Uzbek in its other two alphabets is the Latin converted; the rest are translations. */
export const MESSAGES: Record<Locale, MessageTexts> = {
  ...WRITTEN,
  'uz-new': transliterateTree(WRITTEN.uz, toUzbekNewLatin),
  'uz-cyrl': transliterateTree(WRITTEN.uz, toUzbekCyrillic),
  ...TRANSLATED,
};
