// Журнал дзвінків компанії в закриту Telegram-групу сотрудників через клієнтського бота @RunferryAssistance_Bot
// (TELEGRAM_BOT_TOKEN). Слово власника 2026-12-02: «входящие и исходящие звонки туда писать в канал или группу».
// Опис — docs/service-requirements.md §41, записка runferry-briefs/telephony/calls-telegram-feed-2026-12-02.md.
//
// Як працює:
//   1. Початок дзвінка. Приймач Binotel (binotelWebhook.js, apiCallSettings через 1С) ПІСЛЯ відповіді АТС кличе
//      onCallSettings → повідомлення «⏳ Вхідний / Вихідний» (клієнт, заявка, куди йде дзвінок) і документ
//      callFeed/cs-<id події binotelEvents> з message_id. generalCallID у apiCallSettings немає.
//   2. Підсумок. Cloud Scheduler щохвилини: POST /api/telegram/call-feed/tick (x-admin-token = PAYMENTS_ADMIN_TOKEN) →
//      Binotel stats/list-of-calls-for-period за останні windowMin хвилин → для кожного завершеного дзвінка
//      callFeed/g-<generalCallID>: знаходимо його «початок» (той самий номер і напрям, різниця часу ≤ 3 хв) і
//      редагуємо те саме повідомлення; «початку» немає (1С не переслала, інша лінія) — нове повідомлення.
//   3. Резюме ШІ. Розмова з ботом 901 — картка шлюзу callEvents/ai-<gcid> (+ serviceRequests/{id}/calls/ai-<gcid>);
//      дзвінок із застосунку — callEvents/binotel-<gcid> → serviceRequests/{id}/calls/binotel-<gcid> (binotelCalls.js).
//      Поки резюме немає — документ 'awaiting', кожен тік перевіряє ще раз (до summaryWaitMin), потім 'done'.
//      Голосова пошта (VM-SUCCESS) — розшифровка й коротке резюме повідомлення (voicemail.js, voicemails/{gcid});
//      тиша чи автовідповідь оператора — як пропущений. У рядку клієнта — посилання «картка клієнта» (/client/380…).
//   4. Група. Налаштування — Firestore system/telegramCallFeed (див. DEFAULT_FEED і normalizeFeedSettings). Прив'язка —
//      командою власника в самій групі: /callfeed (група; якщо є теми — бот створює «Вхідні» і «Вихідні»),
//      /callfeed in | out у темі (ця тема для вхідних / вихідних), /callfeed off, /callfeed status. Власник —
//      env OWNER_TELEGRAM_CHAT_ID (= його id у Telegram) і ownerIds у документі; команди інших ігноруються, тож чужа
//      група, куди хтось додав бота, нічого не отримає. Повідомлення груп у клієнтську логіку бота не потрапляють
//      (telegram.js → onGroupMessage; ІІ у групах не відповідає ніколи).
//
// Ідемпотентність: документ дзвінка створюється create() (захоплення; другий тік/інстанс отримує ALREADY_EXISTS),
// відправка — після захоплення; невдала відправка лишає 'claim' з lockUntil — наступний тік повторить. Повідомлення
// редагуємо лише коли змінився текст (hash). Дзвінки до `since` (момент прив'язки групи) не публікуємо.
// Номери клієнтів — повністю (група лише для сотрудників, рішення власника 2026-12-02). Токен бота не логуємо.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import axios from 'axios'
import { normPhone } from './phone.js'
import { buildCustomerData, pickRequests, DEFAULT_ROUTING } from './binotelWebhook.js'
import { makeClientLookup } from './clientLookup.js'
import { verifyFirebaseAdmin } from './adminAuth.js'
import { makeVoicemail, VM_TERMINAL } from './voicemail.js'

const COLLECTION = 'callFeed'
const SETTINGS_DOC = ['system', 'telegramCallFeed']
const SETTINGS_TTL_MS = 20000 // кеш документа налаштувань для onCallSettings (тік читає свіжий)
const MATCH_WINDOW_SEC = 180 // «початок» і запис статистики — той самий дзвінок, якщо різниця часу не більша
const START_WAIT_MS = 120000 // «початок» ще без message_id (надсилається) — чекаємо стільки, потім пишемо нове
const HISTORY_BUDGET_MS = 4000 // скільки чекати історію номера перед першим повідомленням (далі — дописуємо правкою)
const LIVE_FAST_MS = 10000 // перевірка online-calls у першу хвилину дзвінка (однакові запити Binotel — не частіше ~10 с)
const LIVE_SLOW_MS = 20000
const LIVE_MAX_MS = 4 * 60000 // довше стан «триває» не відстежуємо — підсумок дасть тік
const STALE_BAND_MS = 30 * 60000 // «початки» читаємо ще на стільки раніше вікна — щоб устигнути позначити ті, що без підсумку
const LOCK_MS = 60000
const MAX_TG_OPS_PER_TICK = 12 // ліміт Telegram — ~20 повідомлень/хв у групу; решту добере наступний тік
const DONE_CACHE_MAX = 5000
const TTL_DAYS = 180 // поле expireAt — для TTL-політики Firestore (вмикається окремо)
const SUMMARY_MAX = 1500
const TELEGRAM_TEXT_MAX = 4000
const APP_TERMINAL = new Set(['summarized', 'skipped', 'no_answer', 'failed', 'no_recording', 'error'])
const TALK = new Set(['ANSWER', 'TRANSFER'])

export const DEFAULT_FEED = {
  enabled: false,
  chatId: null,
  chatTitle: null,
  isForum: false,
  threads: { incoming: null, outgoing: null }, // message_thread_id тем «Вхідні» / «Вихідні»; null — загальна стрічка
  // Лінії компанії (вхідний — pbxNumber, вихідний — trunkNumber / pbxNumberData). Інші лінії АТС (camarad 0679468531)
  // у журнал не йдуть. [] у документі — усі лінії.
  lines: ['+380679278039', '+380443338049'],
  lineLabels: { '+380679278039': 'гаряча лінія', '+380443338049': 'лінія 044' },
  outgoing: true,
  labels: { 901: 'ШІ-бот 901', 906: 'оператор 906' }, // внутрішні номери Binotel → як підписувати
  botLines: ['901'], // внутрішні лінії голосового бота (розмова з ними — «з ШІ-ботом», резюме з картки шлюзу)
  routeLabels: { 124749: 'ШІ-бот 901 → оператор 906 → голосова пошта' }, // сценарії Binotel (routeData)
  windowMin: 120, // скільки хвилин статистики Binotel переглядає кожен тік
  summaryWaitMin: 20, // скільки чекати резюме ШІ після кінця дзвінка
  ownerIds: [],
  since: null, // ISO: дзвінки раніше не публікуємо (ставиться при прив'язці групи)
}

const nowIso = () => new Date().toISOString()
const LATE = Symbol('late')
const withBudget = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(LATE), ms)
  t.unref?.()
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(null) })
})
const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [])
const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const strv = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 32)
const plainObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const chatIdOf = (v) => {
  const s = strv(v).trim()
  return /^-?\d{1,20}$/.test(s) ? s : null
}
const threadIdOf = (v) => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

export function normalizeFeedSettings(doc, env = process.env) {
  const d = plainObj(doc)
  const t = plainObj(d.threads)
  let lines = DEFAULT_FEED.lines
  if (Array.isArray(d.lines)) {
    const parsed = d.lines.map((x) => normPhone(strv(x))).filter(Boolean)
    lines = d.lines.length === 0 ? [] : parsed.length ? parsed : DEFAULT_FEED.lines
  }
  const ownerIds = new Set([...(Array.isArray(d.ownerIds) ? d.ownerIds : []), env.OWNER_TELEGRAM_CHAT_ID]
    .map((x) => strv(x).trim()).filter((x) => /^\d{1,20}$/.test(x)))
  const sinceMs = Date.parse(strv(d.since))
  const pos = (v, def) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : def)
  return {
    enabled: d.enabled === true,
    chatId: chatIdOf(d.chatId),
    chatTitle: strv(d.chatTitle) || null,
    isForum: d.isForum === true,
    threads: { incoming: threadIdOf(t.incoming), outgoing: threadIdOf(t.outgoing) },
    lines,
    lineLabels: { ...DEFAULT_FEED.lineLabels, ...plainObj(d.lineLabels) },
    outgoing: d.outgoing !== false,
    labels: { ...DEFAULT_FEED.labels, ...plainObj(d.labels) },
    botLines: (Array.isArray(d.botLines) ? d.botLines : DEFAULT_FEED.botLines).map((x) => strv(x).trim()).filter(Boolean),
    routeLabels: { ...DEFAULT_FEED.routeLabels, ...plainObj(d.routeLabels) },
    windowMin: Math.min(pos(d.windowMin, DEFAULT_FEED.windowMin), 1380), // Binotel не віддає період довший за добу
    summaryWaitMin: pos(d.summaryWaitMin, DEFAULT_FEED.summaryWaitMin),
    ownerIds: [...ownerIds],
    since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
    sinceMs: Number.isFinite(sinceMs) ? sinceMs : 0,
  }
}

// ---------- текст ----------

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escAttr = (s) => esc(s).replace(/"/g, '&quot;')
const KYIV_HM = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hour12: false })
const KYIV_DAY = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric' })
// «10:42», для не сьогоднішнього (за Києвом) — «01.12 10:42»
export function kyivTime(ms, nowMs = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const day = KYIV_DAY.format(new Date(ms))
  const hm = KYIV_HM.format(new Date(ms))
  return day === KYIV_DAY.format(new Date(nowMs)) ? hm : `${day.slice(0, 5)} ${hm}`
}
export function fmtDur(sec) {
  const s = Math.max(0, Math.round(num(sec)))
  if (s < 60) return `${s} с`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return h ? `${h} год ${m} хв` : r ? `${m} хв ${r} с` : `${m} хв`
}
const prettyNational = (e164) => {
  const d = String(e164 || '').replace(/\D/g, '').slice(-9)
  return d.length === 9 ? `0${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 7)} ${d.slice(7)}` : ''
}
// Номер для показу: український — +380XXXXXXXXX (Telegram робить його натисканим), закордонний — +цифри.
export function phoneShown(raw) {
  const p = normPhone(strv(raw))
  if (p) return p
  const d = strv(raw).replace(/\D/g, '')
  return d.length >= 7 ? `+${d}` : ''
}
// Ключ для зіставлення «початку» і запису статистики: канонічний номер або цифри; прихований — ''.
export const phoneKey = (raw) => normPhone(strv(raw)) || strv(raw).replace(/\D/g, '')
const realName = (s) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t && t.replace(/\D/g, '').length < 7 ? t : ''
}
export const lineLabel = (line, s) => (line ? s.lineLabels[line] || `лінія ${prettyNational(line)}` : '')
export function internalLabel(internal, employeeName, s) {
  const n = strv(internal).trim()
  if (!n) return ''
  if (s.labels[n]) return s.labels[n]
  if (/^\d{2,4}$/.test(n)) return `внутр. ${n}${realName(employeeName) ? ` (${realName(employeeName)})` : ''}`
  if (/^\+?\d{7,}$/.test(n)) return `${phoneShown(n) || n} (переадресація)`
  return `«${n}»` // назва голосового меню / привітання Binotel
}

// Клієнт для картки: з пошуку (заявки, профіль, замовлення) — як customerData для Binotel; fallbackName — ім'я з
// customerDataFromOutside статистики Binotel, якщо в нашій базі імені немає.
// Картка клієнта в порталі (ClientCardPage, бажання власника 2026-12-02: «ссылку на клиента … чтобы я мог кликнуть и
// увидеть более расширенную информацию»): /client/380XXXXXXXXX.
export const clientCardUrl = (e164, siteUrl = 'https://my.runferry.com') =>
  (/^\+380\d{9}$/.test(String(e164 || '')) ? `${String(siteUrl).replace(/\/+$/, '')}/client/${String(e164).slice(1)}` : null)

export function clientInfo({ phone, raw = '', lookup = null, siteUrl = 'https://my.runferry.com', nowMs = Date.now(), cfg = DEFAULT_ROUTING, fallbackName = '' }) {
  const shown = phoneShown(phone || raw)
  const card = clientCardUrl(normPhone(phone || raw), siteUrl)
  const out = { phone: shown || null, name: null, line: null, url: null, icon: 'ℹ️', serviceRequestId: null, card }
  if (!shown) return { ...out, name: null, line: 'Прихований номер' }
  if (!lookup) return { ...out, name: realName(fallbackName) || null }
  const e164 = normPhone(phone || raw)
  if (!e164) return { ...out, name: realName(fallbackName) || null }
  const cd = buildCustomerData({ phone: e164, requests: lookup.requests, orders: lookup.orders, profile: lookup.profile, siteUrl, nowMs, cfg })
  const { main } = pickRequests(lookup.requests, nowMs, cfg)
  const purchase = (lookup.orders || []).some((o) => o && !['lead', 'cancelled'].includes(o.status))
  const specific = /\/(service-request|boat-orders)\//.test(cd.linkToCrmUrl || '')
  return {
    ...out,
    name: realName(cd.name) && cd.name !== prettyNational(e164) ? cd.name : realName(fallbackName) || null,
    line: cd.description || null,
    url: specific ? cd.linkToCrmUrl : null,
    icon: main ? '🔧' : purchase ? '🚤' : 'ℹ️',
    serviceRequestId: main?.id || null,
  }
}

const clientLines = (c) => {
  const lines = []
  const who = c?.name ? `👤 <b>${esc(c.name)}</b>${c.phone ? ` · ${esc(c.phone)}` : ''}` : `👤 ${c?.phone ? esc(c.phone) : 'Прихований номер'}`
  lines.push(`${who}${c?.card && c?.phone ? ` · <a href="${escAttr(c.card)}">картка клієнта</a>` : ''}`)
  if (c?.line && c.phone) lines.push(`${c.icon || 'ℹ️'} ${c.url ? `<a href="${escAttr(c.url)}">${esc(c.line)}</a>` : esc(c.line)}`)
  return lines
}

const DISP_LEG = {
  ANSWER: 'відповів', TRANSFER: 'переадресував', BUSY: 'зайнятий', NOANSWER: 'не відповів', CANCEL: 'клієнт поклав',
  CHANUNAVAIL: 'недоступний', CONGESTION: 'не з’єднався', VM: 'голосова пошта', 'VM-SUCCESS': 'голосова пошта',
}

// Запис статистики Binotel → що сталося (без звернень до бази). legs — у хронологічному порядку (Binotel віддає
// historyData від останнього плеча до першого).
export function classifyCall(rec, s = normalizeFeedSettings({})) {
  const disposition = strv(rec?.disposition).toUpperCase()
  const direction = strv(rec?.callType).trim() === '1' ? 'out' : 'in'
  const billSec = num(rec?.billsec)
  const waitSec = num(rec?.waitsec)
  const internal = strv(rec?.internalNumber).trim()
  const legs = asList(rec?.historyData).slice().reverse().map((h) => ({
    internal: strv(h?.internalNumber).trim(),
    name: strv(plainObj(h?.employeeData).name),
    disposition: strv(h?.disposition).toUpperCase(),
    billSec: num(h?.billsec),
    waitSec: num(h?.waitsec),
  }))
  const base = { direction, disposition, billSec, waitSec, internal, employee: strv(plainObj(rec?.employeeData).name), legs }
  if (disposition.startsWith('SMS') || ['SUCCESS', 'FAILED'].includes(disposition)) return { ...base, kind: 'skip', skip: 'not-a-call' }
  if (['ONLINE', 'CALLING', ''].includes(disposition)) return { ...base, kind: 'in-progress' }
  const isBot = (n) => s.botLines.includes(n)
  if (direction === 'out') {
    if (TALK.has(disposition) && billSec > 0) return { ...base, kind: 'talk' }
    if (disposition === 'VM' || disposition === 'VM-SUCCESS') return { ...base, kind: 'remote-vm' }
    return { ...base, kind: 'not-answered' }
  }
  const talkLegs = legs.filter((l) => TALK.has(l.disposition) && l.billSec > 0 && l.internal)
  const human = talkLegs.filter((l) => !isBot(l.internal)).pop()
  const bot = talkLegs.find((l) => isBot(l.internal))
  if (TALK.has(disposition) && billSec > 0) {
    if (human) return { ...base, kind: 'answered', by: human, viaBot: !!bot }
    if (bot || isBot(internal)) return { ...base, kind: 'bot', by: bot || { internal, name: base.employee, billSec } }
    return { ...base, kind: 'answered', by: { internal, name: base.employee, billSec } }
  }
  if (disposition === 'VM-SUCCESS') return { ...base, kind: 'voicemail', viaBot: !!bot }
  if (disposition === 'VM') return { ...base, kind: 'voicemail-empty', viaBot: !!bot }
  if (bot && bot.billSec > 0) return { ...base, kind: 'bot', by: bot } // ШІ говорив, далі нікого не знайшов
  if (internal && !/^\+?\d+$/.test(internal) && disposition === 'CANCEL') return { ...base, kind: 'greeting-hangup' }
  return { ...base, kind: 'missed' }
}

// Шлях дзвінка по лініях простим текстом (картка клієнта) і рядком повідомлення.
export const pathText = (c, s) => {
  const legs = c.legs.filter((l) => l.internal || l.disposition === 'VM' || l.disposition === 'VM-SUCCESS')
  if (legs.length < 2 && c.kind !== 'missed') return ''
  return legs.map((l) => (l.internal
    ? `${internalLabel(l.internal, l.name, s)} — ${DISP_LEG[l.disposition] || l.disposition.toLowerCase()}${TALK.has(l.disposition) && l.billSec > 0 ? ` ${fmtDur(l.billSec)}` : ''}`
    : 'голосова пошта')).join(' → ')
}
const pathLine = (c, s) => {
  const t = pathText(c, s)
  return t ? `↪️ ${esc(t)}` : null
}

export function outcomeLine(c, s) {
  const wait = c.waitSec > 0 ? `чекав ${fmtDur(c.waitSec)}` : ''
  const rings = c.waitSec > 0 ? `гудки ${fmtDur(c.waitSec)}` : ''
  const j = (...a) => a.filter(Boolean).join(' · ')
  if (c.direction === 'out') {
    if (c.kind === 'talk') return j(`Розмова ${fmtDur(c.billSec)}`, rings)
    if (c.kind === 'remote-vm') return j('Автовідповідач / голосова пошта клієнта', rings)
    const why = { BUSY: 'Зайнято', NOANSWER: 'Не відповів', CANCEL: 'Поклали до відповіді', CHANUNAVAIL: 'Номер недоступний', CONGESTION: 'Не з’єдналося' }
    return j(why[c.disposition] || `Не відбувся (${c.disposition})`, rings)
  }
  if (c.kind === 'bot') return `Розмова з ${s.labels[c.by?.internal] ? s.labels[c.by.internal].replace(/^ШІ-бот/, 'ШІ-ботом') : 'ШІ-ботом'} — ${fmtDur(c.by?.billSec || c.billSec)}`
  if (c.kind === 'answered') return j(`Відповів ${internalLabel(c.by?.internal, c.by?.name, s) || c.employee || 'співробітник'}${c.viaBot ? ' (після ШІ-бота)' : ''} — розмова ${fmtDur(c.by?.billSec || c.billSec)}`, wait)
  if (c.kind === 'voicemail') return j('Голосова пошта: залишив повідомлення', wait)
  if (c.kind === 'voicemail-empty') return j('Голосова пошта: нічого не залишив', wait)
  if (c.kind === 'greeting-hangup') return j(`Поклав під час привітання ${internalLabel(c.internal, '', s)}`, c.waitSec ? fmtDur(c.waitSec) : '')
  return j('Ніхто не відповів', wait)
}

export const ICON = { talk: '✅', answered: '✅', bot: '🤖', voicemail: '📼', 'remote-vm': '❌', 'not-answered': '❌', 'voicemail-empty': '❌', 'greeting-hangup': '❌', missed: '❌' }
const TAG = { missed: '#пропущений', 'greeting-hangup': '#пропущений', 'voicemail-empty': '#пропущений', voicemail: '#голосова_пошта' }

// Голосова пошта: розшифровка повідомлення (voicemail.js) → рядки картки. vm — документ voicemails/{gcid} або
// {status:'timeout'} (тік більше не чекає). Без слів (тиша, автовідповідь оператора) — це по суті пропущений дзвінок.
const VM_TEXT_MAX = 1500
export const vmSilent = (vm) => !!vm && vm.status === 'empty'
export function voicemailLines(vm, card = null) {
  if (!vm) return []
  const listen = card ? `🎧 Прослухати — <a href="${escAttr(card)}">у картці клієнта</a>` : null
  if (vm.status === 'pending') return ['🎙 Розшифровую повідомлення…']
  if (vm.status === 'empty') {
    return [vm.ai?.kind === 'auto' ? '🔇 Людина нічого не сказала — лише автовідповідь оператора зв’язку' : '🔇 У повідомленні немає слів']
  }
  if (vm.status === 'failed') return ['⚠️ Розшифрувати повідомлення не вдалося', listen]
  if (vm.status === 'no-recording' || vm.status === 'timeout') return ['⚠️ АТС не віддала запис повідомлення']
  const t = vm.transcript || {}
  const out = []
  if (vm.ai?.gist) out.push(`<blockquote>${esc(`Суть: ${vm.ai.gist}${vm.ai.next ? `\nДалі: ${vm.ai.next}` : ''}`)}</blockquote>`)
  if (t.text) {
    out.push(`🗒 Дослівно${t.durationSec ? ` (${fmtDur(t.durationSec)})` : ''}:`)
    out.push(`<blockquote expandable>${esc(clipText(t.text, VM_TEXT_MAX))}</blockquote>`)
  }
  out.push(listen)
  return out
}

const header = ({ icon, direction, app, atMs, nowMs, line, who, s }) => {
  const title = app ? 'Дзвінок із застосунку' : direction === 'out' ? 'Вихідний' : 'Вхідний'
  const where = direction === 'out' || app ? who : lineLabel(line, s)
  return `${icon} <b>${title}</b>${atMs ? ` · ${kyivTime(atMs, nowMs)}` : ''}${where ? ` · ${esc(where)}` : ''}`
}

const clipText = (t, max) => {
  const x = String(t ?? '').replace(/\s+/g, ' ').trim()
  return x.length <= max ? x : `${x.slice(0, max - 1).trimEnd()}…`
}
// Резюме шлюзу в картці дошки — одним рядком («Суть: … Домовилися: … Далі: …»): повертаємо три рядки.
export const formatSummary = (text) => String(text ?? '').trim()
  .replace(/\s+(Домовилися:|Далі:)/g, '\n$1')
  .replace(/[ \t]+/g, ' ')
// Лише «Суть: …» з резюме — для історії.
export const summaryGist = (text) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  const m = /Суть:\s*(.*?)(?:\s*(?:Домовилися:|Далі:)|$)/i.exec(t)
  return (m ? m[1] : t).trim()
}
const summaryBlock = (text) => (text ? `<blockquote>${esc(formatSummary(String(text).slice(0, SUMMARY_MAX)))}</blockquote>` : null)
const finalize = (lines) => {
  const t = lines.filter(Boolean).join('\n')
  return t.length <= TELEGRAM_TEXT_MAX ? t : `${t.slice(0, TELEGRAM_TEXT_MAX - 1)}…`
}

// ---------- історія спілкування (бажання власника 2026-12-02: «история коммуникации с ним») ----------

const HISTORY_MAX = 5
const HISTORY_NOTE_MAX = 110
const KYIV_YEAR = (ms) => KYIV_DAY.format(new Date(ms)).slice(6)
const histDate = (ms, nowMs) => {
  const d = KYIV_DAY.format(new Date(ms))
  return KYIV_YEAR(ms) === KYIV_YEAR(nowMs) ? d.slice(0, 5) : d
}
const STATUS_UK = {
  new: 'Нова', diagnostics: 'Діагностика', offered: 'Запропоновано', approved: 'Погоджено',
  in_work: 'В роботі', done: 'Виконано', cancelled: 'Скасовано',
}

// Дзвінки номера з Binotel (history-by-external-number), підсумки оператора (callResults — операторський бот) і резюме
// ШІ (callEvents/ai-<gcid>) → до HISTORY_MAX останніх дотиків до beforeMs (поточний дзвінок не враховується).
// Чиста функція: дані збирає loadHistory. calls === null — Binotel не відповів (тоді лише підсумки оператора).
export function historyFrom({ calls, results = [], aiCards = {}, requests = [], beforeMs, nowMs = Date.now(), s, max = HISTORY_MAX }) {
  const list = Array.isArray(calls)
    ? calls.filter((c) => num(c?.startTime) * 1000 < beforeMs - 30000 && classifyCall(c, s).kind !== 'skip')
      .sort((a, b) => num(b.startTime) - num(a.startTime))
    : []
  // Підсумок оператора — до останнього дзвінка, що почався раніше за запис (≤ 3 год), кожен підсумок — один раз.
  const notes = new Map()
  const free = [...(results || [])].filter((r) => Date.parse(r?.createdAt || '') < beforeMs)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  for (const r of free) {
    const t = Date.parse(r.createdAt)
    const c = list.find((x) => num(x.startTime) * 1000 <= t && t - num(x.startTime) * 1000 <= 3 * 3600000 && !notes.has(strv(x.generalCallID)))
    if (c) notes.set(strv(c.generalCallID), { text: strv(r.resultText), by: 'operator' })
    else if (!Array.isArray(calls)) notes.set(`r-${t}`, { text: strv(r.resultText), by: 'operator', atMs: t }) // Binotel недоступний
  }
  const items = list.slice(0, max).map((c) => {
    const k = classifyCall(c, s)
    const gcid = strv(c.generalCallID)
    const ms = num(c.startTime) * 1000
    let what
    if (k.direction === 'out') {
      const who = internalLabel(k.internal, k.employee, s) || 'співробітник'
      what = k.kind === 'talk' ? `вихідний (${who}), ${fmtDur(k.billSec)}` : `вихідний (${who}) — не відповів`
    } else if (k.kind === 'bot') what = `${s.labels[k.by?.internal] || 'ШІ-бот'}, ${fmtDur(k.by?.billSec || k.billSec)}`
    else if (k.kind === 'answered') what = `${internalLabel(k.by?.internal, k.by?.name, s) || 'співробітник'}, ${fmtDur(k.by?.billSec || k.billSec)}`
    else if (k.kind === 'voicemail') what = 'голосова пошта (залишив повідомлення)'
    else what = 'пропущений'
    const ai = aiCards[gcid]?.summary ? summaryGist(aiCards[gcid].summary) : ''
    const note = notes.get(gcid)?.text || ai
    return { atMs: ms, text: `${histDate(ms, nowMs)} — ${what}${note ? `: «${clipText(note, HISTORY_NOTE_MAX)}»` : ''}` }
  })
  if (!Array.isArray(calls)) {
    for (const [, n] of notes) items.push({ atMs: n.atMs, text: `${histDate(n.atMs, nowMs)} — оператор: «${clipText(n.text, HISTORY_NOTE_MAX)}»` })
  }
  // Інші заявки (головна вже в рядку 🔧): номер, статус, дата.
  const reqs = (requests || []).filter(Boolean)
    .map((r) => ({ r, ms: Date.parse(r.createdAt || '') || 0 }))
    .sort((a, b) => b.ms - a.ms)
    .map(({ r, ms }) => `№${String(r?.onec?.number || '').replace(/^0+/, '') || '—'} — ${STATUS_UK[r.status] || r.status || '?'}${ms ? ` (${histDate(ms, nowMs)})` : ''}`)
  return {
    loaded: Array.isArray(calls),
    total: list.length,
    firstMs: list.length ? num(list[list.length - 1].startTime) * 1000 : 0,
    items: items.slice(0, max),
    requests: reqs.length > 1 ? reqs.slice(0, 3) : [],
  }
}

export function historyLines(h, nowMs = Date.now()) {
  if (!h || (!h.loaded && !(h.items || []).length)) return []
  const out = []
  if (h.loaded && !h.total) out.push('🕘 Раніше не дзвонив')
  else if (h.items.length) {
    const head = h.loaded
      ? `🕘 Раніше: ${h.total} ${h.total % 10 === 1 && h.total % 100 !== 11 ? 'дзвінок' : [2, 3, 4].includes(h.total % 10) && ![12, 13, 14].includes(h.total % 100) ? 'дзвінки' : 'дзвінків'}${h.firstMs ? ` з ${KYIV_DAY.format(new Date(h.firstMs))}` : ''}`
      : '🕘 Раніше (підсумки оператора):'
    out.push(head)
    out.push(`<blockquote expandable>${h.items.map((x) => esc(x.text)).join('\n')}</blockquote>`)
  }
  if ((h.requests || []).length) out.push(`📋 Заявки: ${esc(h.requests.join('; '))}`)
  return out
}

// Стан дзвінка, поки він триває (Binotel stats/online-calls): ONLINE з внутрішнім номером бота — розмова з ботом.
export function liveStateOf(m, s) {
  const disp = strv(m?.disposition).toUpperCase()
  const internal = strv(m?.internalNumber).trim()
  if (disp === 'ONLINE' || disp === 'ANSWER' || disp === 'TRANSFER') {
    if (internal && s.botLines.includes(internal)) return { kind: 'bot', internal }
    return { kind: 'talk', internal }
  }
  return { kind: 'ringing', internal }
}
const liveLine = (live, direction, s) => {
  if (live?.kind === 'bot') return `🤖 Розмовляє з ${(s.labels[live.internal] || 'ШІ-бот').replace(/^ШІ-бот/, 'ШІ-ботом')}…`
  if (live?.kind === 'talk') {
    const who = live.internal ? internalLabel(live.internal, '', s) : ''
    return direction === 'out' ? '🗣 Розмова триває…' : `🗣 Розмовляє ${who || 'співробітник'}…`
  }
  return direction === 'out' ? '📞 Набирає…' : '📞 Дзвонить…'
}

// Повідомлення на початку дзвінка (apiCallSettings) і поки він триває (live — стан з online-calls).
export function renderStart({ direction, atMs, nowMs = Date.now(), line, internal = '', routeId = null, client, history = null, live = null, s }) {
  const who = direction === 'out' ? internalLabel(internal, '', s) || 'співробітник' : ''
  const route = direction === 'in' && !(live && live.kind !== 'ringing')
    ? routeId ? s.routeLabels[String(routeId)] || `сценарій Binotel ${routeId}` : 'сценарій лінії Binotel'
    : null
  return finalize([
    header({ icon: '⏳', direction, atMs, nowMs, line, who, s }),
    ...clientLines(client),
    ...historyLines(history, nowMs),
    route ? `↪️ Йде на: ${esc(route)}` : null,
    esc(liveLine(live, direction, s)),
  ])
}

// Підсумок дзвінка: класифікація запису Binotel + клієнт + доповнення (ai — розмова з ботом, app — дзвінок із застосунку).
export function renderFinal({ rec, c = null, client, history = null, ai = null, app = null, vm = null, siteUrl = 'https://my.runferry.com', s, nowMs = Date.now() }) {
  c = c || classifyCall(rec, s)
  if (c.kind === 'voicemail' && vmSilent(vm)) c = { ...c, kind: 'voicemail-empty' } // тиша / автовідповідь = пропущений
  const atMs = num(rec?.startTime) * 1000
  const line = normPhone(strv(plainObj(rec?.pbxNumberData).number))
  const base = String(siteUrl).replace(/\/+$/, '')
  const srLink = (id, label) => `<a href="${escAttr(`${base}/service-request/${encodeURIComponent(id)}`)}">${esc(label)}</a>`
  const tags = []
  if (app) {
    const talked = app.durationSec > 0
    const status = talked
      ? `⏱ Розмова ${fmtDur(app.durationSec)}`
      : app.status && !APP_TERMINAL.has(app.status) ? '⏱ Дзвінок триває або ще обробляється' : `⏱ ${esc(app.failText || 'Розмова не відбулася')}`
    const sum = app.summary ? summaryBlock(app.summary) : null
    return finalize([
      header({ icon: talked ? '✅' : app.status && !APP_TERMINAL.has(app.status) ? '⏳' : '❌', direction: 'out', app: true, atMs, nowMs, who: app.employee || 'співробітник', s }),
      ...clientLines(client),
      ...historyLines(history, nowMs),
      status,
      sum,
      app.serviceRequestId && (app.hasRecording || app.summary) ? `🎧 Запис і розшифровка — ${srLink(app.serviceRequestId, 'у заявці')}` : null,
    ])
  }
  const who = c.direction === 'out' ? internalLabel(c.internal, c.employee, s) || realName(c.employee) || 'співробітник' : ''
  if (TAG[c.kind]) tags.push(TAG[c.kind])
  const lines = [
    header({ icon: ICON[c.kind] || '📞', direction: c.direction, atMs, nowMs, line, who, s }),
    ...clientLines(client),
    ...historyLines(history, nowMs),
    `⏱ ${esc(outcomeLine(c, s))}`,
    c.direction === 'in' && c.kind !== 'bot' ? pathLine(c, s) : null,
  ]
  if (ai) {
    lines.push(summaryBlock(ai.summary))
    if (ai.callback) {
      lines.push('🔁 Потрібен передзвін')
      tags.push('#передзвонити')
    }
    if (ai.serviceRequestId && ai.hasTranscript) lines.push(`🎧 Розшифровка і запис — ${srLink(ai.serviceRequestId, 'у заявці')}`)
  }
  if (vm && (c.kind === 'voicemail' || c.kind === 'voicemail-empty')) {
    lines.push(...voicemailLines(vm, client?.card || null))
    if (vm.status === 'done' && vm.ai?.callback) {
      lines.push('🔁 Потрібен передзвін')
      tags.push('#передзвонити')
    }
  }
  if (tags.length) lines.push(tags.join(' '))
  return finalize(lines)
}

// ---------- Telegram ----------

// → {ok, result} | {ok:false, code, description, migrateTo, retryAfter}. Ніколи не кидає; токен у логи не потрапляє.
export function makeTelegram({ token, post = (url, body) => axios.post(url, body, { timeout: 15000, validateStatus: () => true }) }) {
  const call = async (method, body) => {
    if (!token) return { ok: false, code: 0, description: 'no token' }
    try {
      const r = await post(`https://api.telegram.org/bot${token}/${method}`, body)
      const j = r && r.data && typeof r.data === 'object' ? r.data : { ok: false, description: `HTTP ${r?.status}` }
      if (j.ok) return { ok: true, result: j.result }
      return {
        ok: false, code: j.error_code || r?.status || 0, description: String(j.description || '').slice(0, 200),
        migrateTo: j.parameters?.migrate_to_chat_id ? String(j.parameters.migrate_to_chat_id) : null,
        retryAfter: j.parameters?.retry_after || null,
      }
    } catch (e) {
      return { ok: false, code: 0, description: String(e?.code || e?.message || e).slice(0, 200) }
    }
  }
  const opts = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }
  return {
    call,
    async send(chatId, threadId, text) {
      let r = await call('sendMessage', { chat_id: chatId, text, ...opts, ...(threadId ? { message_thread_id: threadId } : {}) })
      // Тему видалили — пишемо в загальну стрічку, щоб дзвінок не загубився.
      if (!r.ok && threadId && /thread not found|topic.*(closed|deleted)|TOPIC_/i.test(r.description)) {
        r = { ...(await call('sendMessage', { chat_id: chatId, text, ...opts })), threadLost: true }
      }
      return r
    },
    async edit(chatId, messageId, text) {
      const r = await call('editMessageText', { chat_id: chatId, message_id: messageId, text, ...opts })
      if (!r.ok && /message is not modified/i.test(r.description)) return { ok: true, result: null, unchanged: true }
      return r
    },
  }
}

// ---------- модуль ----------

export function registerCallFeed(app, deps = {}) {
  const { adminDb, env = process.env } = deps
  const siteUrl = String(deps.siteUrl || 'https://my.runferry.com').replace(/\/+$/, '')
  const now = deps.now || (() => Date.now())
  const TOKEN = env.TELEGRAM_BOT_TOKEN || ''
  const ADMIN_TOKEN = env.PAYMENTS_ADMIN_TOKEN || ''
  const tg = deps.telegram || makeTelegram({ token: TOKEN })
  const lookupClient = deps.lookupClient || (adminDb ? makeClientLookup(adminDb) : null)
  let binotel = deps.binotel || null
  const log0 = deps.log || ((...a) => console.error(...a))
  // Розшифровка голосової пошти (voicemail.js); у тестах — підробка або null.
  const voicemail = deps.voicemail !== undefined ? deps.voicemail
    : adminDb ? makeVoicemail({ adminDb, getBinotel: () => binotel, anthropic: deps.anthropic || null, log: log0 }) : null
  const col = () => adminDb.collection(COLLECTION)
  const settingsRef = () => adminDb.collection(SETTINGS_DOC[0]).doc(SETTINGS_DOC[1])
  const expireAt = () => new Date(now() + TTL_DAYS * 86400000)
  const log = deps.log || ((...a) => console.error(...a))

  let cached = null
  let cachedAt = 0
  const loadSettings = async (fresh = false) => {
    if (!adminDb) return normalizeFeedSettings(null, env)
    if (!fresh && cached && now() - cachedAt < SETTINGS_TTL_MS) return cached
    const snap = await settingsRef().get()
    cached = normalizeFeedSettings(snap.exists ? snap.data() : null, env)
    cachedAt = now()
    return cached
  }
  const saveSettings = async (patch, by) => {
    await settingsRef().set({ ...patch, updatedAt: nowIso(), updatedBy: by || 'callFeed' }, { merge: true })
    cached = null
  }
  const threadFor = (s, direction) => (direction === 'out' ? s.threads.outgoing : s.threads.incoming)

  // Надіслати з урахуванням міграції групи в супергрупу (новий chat_id) — один повтор.
  const sendTo = async (s, direction, text) => {
    let r = await tg.send(s.chatId, threadFor(s, direction), text)
    if (!r.ok && r.migrateTo) {
      await saveSettings({ chatId: r.migrateTo, migratedFrom: s.chatId }, 'telegram-migrate')
      s = { ...s, chatId: r.migrateTo }
      r = await tg.send(s.chatId, threadFor(s, direction), text)
    }
    if (r.ok && r.threadLost) log(`callFeed: тема ${threadFor(s, direction)} не знайдена — написали в загальну стрічку`)
    return { ...r, chatId: s.chatId, threadId: r.threadLost ? null : threadFor(s, direction) }
  }

  // ---------- 1. початок дзвінка (з binotelWebhook.js після відповіді АТС) ----------
  // ev: {eventId, at, fields, phone, callType, lookup, routing, decision, routeId, test}
  // Історія номера: дзвінки з Binotel, підсумки оператора, резюме ШІ, заявки з пошуку. Ніколи не кидає.
  const loadHistory = async ({ e164, beforeMs, lookup = null, s }) => {
    if (!e164) return null
    const national = `0${e164.slice(4)}`
    const [bin, results] = await Promise.all([
      binotel ? binotel('stats/history-by-external-number', { externalNumbers: [national] }).catch((e) => { log('callFeed history:', e?.message || e); return null }) : null,
      adminDb.collection('callResults').where('phone', '==', e164).limit(30).get()
        .then((q) => q.docs.map((d) => d.data())).catch(() => []),
    ])
    const calls = bin ? asList(bin.callDetails) : null
    const aiCards = {}
    if (calls) {
      const recent = calls.filter((c) => num(c?.startTime) * 1000 < beforeMs - 30000).sort((a, b) => num(b.startTime) - num(a.startTime)).slice(0, HISTORY_MAX)
      await Promise.all(recent.filter((c) => classifyCall(c, s).kind === 'bot').map(async (c) => {
        const g = strv(c.generalCallID)
        const x = await adminDb.collection('callEvents').doc(`ai-${g}`).get().catch(() => null)
        if (x?.exists) aiCards[g] = x.data()
      }))
    }
    return historyFrom({ calls, results, aiCards, requests: lookup?.requests || [], beforeMs, nowMs: now(), s })
  }

  // «Початки», що ще тривають, у пам'яті інстансу: поки дзвінок іде, стан з Binotel online-calls («🤖 Розмовляє з
  // ШІ-ботом 901…»). Правки одного повідомлення — по черзі (chain); після підсумку тіку (matchedGcid) — більше не чіпаємо.
  const liveCalls = new Map()
  let liveTimer = null
  const renderEntry = (e, s) => renderStart({
    direction: e.direction, atMs: e.atMs, nowMs: now(), line: e.line, internal: e.internal, routeId: e.routeId,
    client: e.client, history: e.history, live: e.live, s,
  })
  const editEntry = (e) => {
    e.chain = (e.chain || Promise.resolve()).then(async () => {
      if (!e.messageId) return
      const snap = await col().doc(e.id).get()
      if (!snap.exists || snap.data().matchedGcid) { e.closed = true; liveCalls.delete(e.id); return }
      const s = await loadSettings()
      const text = renderEntry(e, s)
      if (sha(text) === e.hash) return
      const r = await tg.edit(e.chatId, e.messageId, text)
      if (!r.ok) { log(`callFeed live edit: ${r.code} ${r.description}`); return }
      e.hash = sha(text)
      await col().doc(e.id).set({ history: e.history || null, live: e.live || null, ...(e.gcid ? { gcid: e.gcid } : {}), hash: e.hash, updatedAt: nowIso() }, { merge: true })
    }).catch((err) => log('callFeed live edit:', err?.message || err))
    return e.chain
  }
  const scheduleLive = () => {
    if (deps.liveTimers === false || liveTimer || !liveCalls.size || !binotel) return
    const youngest = Math.min(...[...liveCalls.values()].map((x) => now() - x.atMs))
    liveTimer = setTimeout(runLive, youngest < 60000 ? LIVE_FAST_MS : LIVE_SLOW_MS)
    liveTimer.unref?.()
  }
  const runLive = async () => {
    liveTimer = null
    try {
      for (const [id, x] of liveCalls) if (x.closed || now() - x.atMs > LIVE_MAX_MS) liveCalls.delete(id)
      if (!liveCalls.size) return
      const s = await loadSettings()
      const r = await binotel('stats/online-calls', {})
      const online = asList(r?.callDetails)
      for (const [id, x] of liveCalls) {
        const m = online.find((c) => phoneKey(c?.externalNumber) === x.phoneKey && (strv(c?.callType).trim() === '1' ? 'out' : 'in') === x.direction
          && Math.abs(num(c?.startTime) * 1000 - x.atMs) < MATCH_WINDOW_SEC * 1000)
        if (!m) {
          // Дзвінок уже скінчився (або ще не видно): двічі поспіль немає — більше не стежимо, підсумок дасть тік.
          x.misses = (x.misses || 0) + 1
          if (x.misses >= 2) liveCalls.delete(id)
          continue
        }
        x.misses = 0
        x.gcid = strv(m.generalCallID) || x.gcid || null
        const st = liveStateOf(m, s)
        if (x.live && x.live.kind === st.kind && x.live.internal === st.internal) continue
        x.live = st
        await editEntry(x)
      }
    } catch (e) {
      log('callFeed live:', e?.message || e)
    } finally {
      scheduleLive()
    }
  }

  const onCallSettings = async (ev) => {
    if (!adminDb || !TOKEN || !ev || ev.test) return null
    try {
      const s = await loadSettings()
      if (!s.enabled || !s.chatId) return null
      const f = plainObj(ev.fields)
      const direction = strv(f.callType).trim() === '1' || ev.callType === 1 ? 'out' : 'in'
      if (direction === 'out' && !s.outgoing) return null
      const line = normPhone(strv(direction === 'out' ? f.trunkNumber || f.pbxNumber : f.pbxNumber))
      if (s.lines.length && (!line || !s.lines.includes(line))) return null
      const atMs = Date.parse(ev.at || '') || now()
      if (s.sinceMs && atMs < s.sinceMs) return null
      // Вихідний, запущений через API АТС (мітка «Звонок …» замість внутрішнього номера) — це дзвінки із застосунку;
      // їх публікує тік одним повідомленням на обидва плечі.
      if (direction === 'out' && strv(f.internalNumber).trim() && !/^\d{1,6}$/.test(strv(f.internalNumber).trim())) return null
      const raw = strv(f.externalNumber)
      const e164 = normPhone(ev.phone || raw)
      const client = clientInfo({ phone: ev.phone || '', raw, lookup: ev.lookup || null, siteUrl, nowMs: now(), cfg: ev.routing || DEFAULT_ROUTING })
      const internal = strv(f.internalNumber).trim()
      const id = `cs-${String(ev.eventId || randomUUID()).replace(/[^\w-]/g, '').slice(0, 64)}`
      // Історія — чекаємо недовго: дзвінок уже йде. Не встигла — надсилаємо без неї і дописуємо, щойно прийде.
      const histP = e164 ? loadHistory({ e164, beforeMs: atMs, lookup: ev.lookup || null, s }) : Promise.resolve(null)
      const hist = await withBudget(histP, deps.historyBudgetMs ?? HISTORY_BUDGET_MS)
      const entry = {
        id, direction, atMs, line, internal, routeId: ev.routeId || null, client, phoneKey: phoneKey(ev.phone || raw),
        history: hist === LATE ? null : hist, live: null, gcid: null,
      }
      const ref = col().doc(id)
      await ref.create({
        type: 'start', startAt: new Date(atMs).toISOString(), direction, phoneKey: entry.phoneKey, line: line || null,
        internalNumber: internal || null, routeId: entry.routeId, decision: ev.decision || null, client, history: entry.history,
        binotelEventId: ev.eventId || null, matchedGcid: null, state: 'sending', createdAt: nowIso(), expireAt: expireAt(),
      })
      const text = renderEntry(entry, s)
      const r = await sendTo(s, direction, text)
      if (!r.ok) {
        await ref.set({ state: 'send-failed', lastError: `${r.code} ${r.description}`, updatedAt: nowIso() }, { merge: true })
        log(`callFeed start: Telegram ${r.code} ${r.description}`)
        return null
      }
      Object.assign(entry, { chatId: r.chatId, messageId: r.result.message_id, hash: sha(text) })
      await ref.set({ state: 'sent', chatId: r.chatId, threadId: r.threadId, messageId: entry.messageId, hash: entry.hash, updatedAt: nowIso() }, { merge: true })
      if (hist === LATE) histP.then((h) => { if (h) { entry.history = h; return editEntry(entry) } return null }).catch(() => {})
      if (binotel) {
        liveCalls.set(id, entry)
        scheduleLive()
      }
      return id
    } catch (e) {
      log('callFeed start:', e?.message || e)
      return null
    }
  }

  // ---------- 2. тік: статистика Binotel → підсумки ----------
  const doneCache = new Set()
  const markDone = (gcid) => {
    doneCache.add(gcid)
    if (doneCache.size > DONE_CACHE_MAX) doneCache.delete(doneCache.values().next().value)
  }
  let lastTick = null
  let ticking = false

  // Доповнення до запису: розмова з ботом (картка шлюзу) або дзвінок із застосунку (конвеєр binotelCalls.js).
  const enrich = async (rec, c, s, appFirstLegs) => {
    const gcid = strv(rec.generalCallID)
    if (c.direction === 'out') {
      if (appFirstLegs.has(gcid)) {
        const ev = appFirstLegs.get(gcid)
        let call = null
        if (ev.serviceRequestId) {
          const snap = await adminDb.collection('serviceRequests').doc(String(ev.serviceRequestId)).collection('calls').doc(`binotel-${gcid}`).get()
          call = snap.exists ? snap.data() : null
        }
        const terminal = !call || APP_TERMINAL.has(call.status)
        return {
          app: {
            employee: realName(call?.employeeName) || realName(ev.employee) || 'співробітник',
            // Номер клієнта — із заявки (у першому плечі ext2ext externalNumber — телефон співробітника).
            clientPhone: strv(call?.clientPhone) || strv(ev.phone) || '',
            clientName: realName(call?.clientName) || realName(ev.clientName) || null,
            serviceRequestId: ev.serviceRequestId || null,
            status: call?.status || null,
            durationSec: num(call?.durationSec),
            failText: call?.error?.message || null,
            summary: call?.summary?.text || null,
            hasRecording: !!call?.recording,
          },
          awaiting: !terminal,
        }
      }
      return {}
    }
    // Голосова пошта: розшифровка повідомлення (один прохід за тік; поки не готово — awaiting).
    let vmPart = {}
    if (c.kind === 'voicemail' && voicemail) {
      const v = await voicemail.step({
        gcid, phone: normPhone(strv(rec.externalNumber)) || null, at: new Date(num(rec.startTime) * 1000).toISOString(),
        waitSec: c.waitSec, line: normPhone(strv(plainObj(rec.pbxNumberData).number)) || null, recordingStatus: strv(rec.recordingStatus),
      })
      if (v) vmPart = { vm: v, awaiting: !VM_TERMINAL.has(v.status) }
    }
    const botTalk = c.legs.some((l) => s.botLines.includes(l.internal) && l.billSec > 0) || (c.kind === 'bot')
    if (!botTalk) return vmPart
    const evSnap = await adminDb.collection('callEvents').doc(`ai-${gcid}`).get()
    if (!evSnap.exists) return { ...vmPart, awaiting: true }
    const e = evSnap.data()
    let call = null
    if (e.serviceRequestId) {
      const snap = await adminDb.collection('serviceRequests').doc(String(e.serviceRequestId)).collection('calls').doc(`ai-${gcid}`).get()
      call = snap.exists ? snap.data() : null
    }
    const summary = call?.summary?.text || e.summary || null
    const callback = typeof call?.ai?.callbackStored === 'boolean' ? call.ai.callbackStored : /Далі:\s*Передзвонити/i.test(summary || '')
    return {
      ai: { summary, callback, serviceRequestId: e.serviceRequestId || null, hasTranscript: !!(call?.transcript?.turns?.length) },
      ...vmPart,
      awaiting: !!vmPart.awaiting,
    }
  }

  // Клієнт і історія для дзвінка без «початку» (тік): пошук у базі + історія номера.
  const clientFor = async (raw, fallbackName = '', { s, beforeMs } = {}) => {
    let lookup = null
    const e164 = normPhone(raw)
    if (e164 && lookupClient) {
      try { lookup = await lookupClient(e164) } catch (e) { log('callFeed lookup:', e?.message || e) }
    }
    const client = clientInfo({ phone: e164, raw, lookup, siteUrl, nowMs: now(), fallbackName })
    const history = e164 && s ? await loadHistory({ e164, beforeMs, lookup, s }) : null
    return { client, history }
  }

  // Найближчий незіставлений «початок» того самого напряму й номера (прихований — лише прихований, ≤ 60 с).
  const matchStart = (starts, rec, c, used) => {
    const t = num(rec.startTime) * 1000
    const key = phoneKey(rec.externalNumber)
    let best = null
    for (const st of starts) {
      if (used.has(st.id) || st.direction !== c.direction) continue
      if ((st.phoneKey || '') !== key) continue
      const d = Math.abs((Date.parse(st.startAt) || 0) - t)
      if (d > (key ? MATCH_WINDOW_SEC : 60) * 1000) continue
      if (!best || d < best.d) best = { ...st, d }
    }
    return best
  }

  const tick = async () => {
    if (!adminDb) return { disabled: 'no-db' }
    if (ticking) return { skipped: 'busy' }
    ticking = true
    const st = { calls: 0, posted: 0, edited: 0, awaiting: 0, done: 0, skipped: 0, errors: 0, deferred: 0, stale: 0 }
    try {
      const s = await loadSettings(true)
      if (!TOKEN) return { ...st, disabled: 'no-token' }
      if (!s.enabled || !s.chatId) return { ...st, disabled: s.chatId ? 'off' : 'no-chat' }
      if (!binotel) return { ...st, disabled: 'no-binotel' }
      const nowMs = now()
      const fromMs = Math.max(nowMs - s.windowMin * 60000, s.sinceMs || 0)
      const r = await binotel('stats/list-of-calls-for-period', { startTime: Math.floor(fromMs / 1000), stopTime: Math.floor(nowMs / 1000) })
      const list = asList(r?.callDetails).filter((x) => /^\d{1,20}$/.test(strv(x?.generalCallID)))
        .sort((a, b) => num(a.startTime) - num(b.startTime))
      st.calls = list.length
      const startSnap = await col().where('startAt', '>=', new Date(fromMs - Math.max(MATCH_WINDOW_SEC * 1000, STALE_BAND_MS)).toISOString()).get()
      const starts = startSnap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => x.type === 'start' && !x.matchedGcid)
      // Перші плечі дзвінків із застосунку (callEvents/binotel-<gcid>); друге плече ext2ext має ту саму мітку «Звонок …».
      const appFirstLegs = new Map()
      for (const rec of list) {
        if (strv(rec.callType).trim() !== '1') continue
        const gcid = strv(rec.generalCallID)
        if (doneCache.has(gcid)) continue
        const snap = await adminDb.collection('callEvents').doc(`binotel-${gcid}`).get()
        if (snap.exists && snap.data().source === 'binotel-originate') appFirstLegs.set(gcid, snap.data())
      }
      const appLabels = new Set(list.filter((x) => appFirstLegs.has(strv(x.generalCallID))).map((x) => strv(x.internalNumber).trim()).filter((x) => /^Звонок\s/i.test(x)))
      const used = new Set()
      let ops = 0
      for (const rec of list) {
        const gcid = strv(rec.generalCallID)
        if (doneCache.has(gcid)) continue
        if (ops >= MAX_TG_OPS_PER_TICK) { st.deferred++; continue }
        try {
          const res = await processRecord(rec, { s, starts, used, appFirstLegs, appLabels, nowMs })
          if (res.op) ops++
          st[res.stat] = (st[res.stat] || 0) + 1
        } catch (e) {
          st.errors++
          log(`callFeed tick ${gcid}:`, e?.message || e)
          await col().doc(`g-${gcid}`).set({ lastError: String(e?.message || e).slice(0, 300), lockUntil: null, updatedAt: nowIso() }, { merge: true }).catch(() => {})
          if (e?.retryAfter) break // Telegram просить зачекати — решту добере наступний тік
        }
      }
      // «Початки» без запису статистики довше за вікно — дописуємо, що підсумку немає, і більше не чекаємо.
      for (const x of starts) {
        if (used.has(x.id) || ops >= MAX_TG_OPS_PER_TICK) continue
        if (nowMs - (Date.parse(x.startAt) || nowMs) < s.windowMin * 60000) continue
        if (x.messageId && x.chatId) {
          const text = `${renderStartStale(x, s, nowMs)}`
          await tg.edit(x.chatId, x.messageId, text)
          ops++
        }
        await col().doc(x.id).set({ matchedGcid: 'none', state: 'stale', updatedAt: nowIso() }, { merge: true })
        st.stale++
      }
      return st
    } finally {
      ticking = false
      lastTick = { at: nowIso(), ...st }
    }
  }

  const renderStartStale = (x, s, nowMs) => finalize([
    header({ icon: '❔', direction: x.direction, atMs: Date.parse(x.startAt), nowMs, line: x.line, who: x.direction === 'out' ? internalLabel(x.internalNumber, '', s) : '', s }),
    ...clientLines(x.client),
    '⏱ Підсумку від АТС немає (дзвінка не знайдено в статистиці Binotel)',
  ])

  // → {stat, op}
  const processRecord = async (rec, { s, starts, used, appFirstLegs, appLabels, nowMs }) => {
    const gcid = strv(rec.generalCallID)
    const ref = col().doc(`g-${gcid}`)
    const snap = await ref.get()
    const d = snap.exists ? snap.data() : null
    if (d && (d.state === 'done' || d.state === 'skipped')) { markDone(gcid); return { stat: 'done' } }
    if (d && d.lockUntil && d.lockUntil > new Date(nowMs).toISOString()) return { stat: 'skipped' }
    const c = classifyCall(rec, s)
    const startMs = num(rec.startTime) * 1000
    const skip = async (why) => {
      await ref.set({ type: 'call', gcid, state: 'skipped', skip: why, at: new Date(startMs).toISOString(), updatedAt: nowIso(), expireAt: expireAt() }, { merge: true })
      markDone(gcid)
      return { stat: 'skipped' }
    }
    if (c.kind === 'in-progress') return { stat: 'skipped' }
    if (c.kind === 'skip') return skip(c.skip)
    const line = normPhone(strv(plainObj(rec.pbxNumberData).number))
    if (s.lines.length && (!line || !s.lines.includes(line))) return skip('line')
    if (c.direction === 'out' && !s.outgoing) return skip('outgoing-off')
    if (s.sinceMs && startMs < s.sinceMs) return skip('before-since')
    if (c.direction === 'out' && !appFirstLegs.has(gcid) && appLabels.has(strv(rec.internalNumber).trim())) return skip('app-second-leg')

    const extra = await enrich(rec, c, s, appFirstLegs)
    const endMs = startMs + (c.waitSec + c.billSec) * 1000
    const finished = !extra.awaiting || nowMs - endMs > s.summaryWaitMin * 60000
    if (finished && extra.vm && !VM_TERMINAL.has(extra.vm.status)) extra.vm = { ...extra.vm, status: 'timeout' } // більше не чекаємо

    let start = null
    if (!d) {
      start = matchStart(starts, rec, c, used)
      if (start && !start.messageId) {
        if (nowMs - (Date.parse(start.createdAt) || 0) < START_WAIT_MS && start.state === 'sending') return { stat: 'skipped' }
        used.add(start.id)
        start = null
      }
      if (start) used.add(start.id)
    }
    let client = d?.client || start?.client || null
    let history = d ? d.history || null : start ? start.history || null : null
    if (!client) {
      const got = extra.app
        ? await clientFor(extra.app.clientPhone, extra.app.clientName || '', { s, beforeMs: startMs })
        : await clientFor(strv(rec.externalNumber), strv(plainObj(rec.customerDataFromOutside).name) || strv(plainObj(rec.customerData).name), { s, beforeMs: startMs })
      client = got.client
      history = got.history
    }
    if (start) {
      const e = liveCalls.get(start.id)
      if (e) { e.closed = true; liveCalls.delete(start.id) } // підсумок пише тік — стан «триває» більше не потрібен
      if (e?.history && !history) history = e.history
    }
    const text = renderFinal({ rec, c, client, history, ai: extra.ai || null, app: extra.app || null, vm: extra.vm || null, siteUrl, s, nowMs })
    const hash = sha(text)
    const state = finished ? 'done' : 'awaiting'
    const lockUntil = new Date(nowMs + LOCK_MS).toISOString()
    const common = {
      type: 'call', gcid, direction: c.direction, kind: extra.app ? 'app' : c.kind, disposition: c.disposition,
      at: new Date(startMs).toISOString(), phoneKey: phoneKey(rec.externalNumber), line: line || null,
      billSec: c.billSec, waitSec: c.waitSec, client, history: history || null,
      summary: !!(extra.ai?.summary || extra.app?.summary || extra.vm?.ai?.gist), vmStatus: extra.vm?.status || null,
    }

    if (!d) {
      try {
        await ref.create({ ...common, state: 'claim', lockUntil, startId: start?.id || null, createdAt: nowIso(), expireAt: expireAt() })
      } catch (e) {
        if (e?.code === 6 || /already exists/i.test(e?.message || '')) return { stat: 'skipped' }
        throw e
      }
      if (start) await col().doc(start.id).set({ matchedGcid: gcid, state: 'matched', updatedAt: nowIso() }, { merge: true })
    }
    // Куди писати: повідомлення вже є (наше або «початок») — редагуємо; інакше нове.
    const target = d?.messageId ? { chatId: d.chatId, messageId: d.messageId }
      : start ? { chatId: start.chatId, messageId: start.messageId }
        : d?.startId ? await col().doc(d.startId).get().then((x) => (x.exists && x.data().messageId ? { chatId: x.data().chatId, messageId: x.data().messageId } : null))
          : null
    if (d && d.hash === hash && d.messageId) {
      await ref.set({ ...common, state, lockUntil: null, checks: num(d.checks) + 1, updatedAt: nowIso() }, { merge: true })
      if (state === 'done') markDone(gcid)
      return { stat: state === 'done' ? 'done' : 'awaiting' }
    }
    let r
    let stat
    if (target) {
      r = await tg.edit(target.chatId, target.messageId, text)
      stat = 'edited'
      if (!r.ok && /message to edit not found|MESSAGE_ID_INVALID/i.test(r.description)) {
        r = await sendTo(s, c.direction, text)
        stat = 'posted'
      } else if (r.ok) r = { ...r, chatId: target.chatId, messageId: target.messageId }
    } else {
      r = await sendTo(s, c.direction, text)
      stat = 'posted'
    }
    if (!r.ok) {
      await ref.set({ lastError: `${r.code} ${r.description}`, lockUntil: null, updatedAt: nowIso() }, { merge: true })
      throw Object.assign(new Error(`Telegram ${r.code} ${r.description}`), { retryAfter: r.retryAfter || (r.code === 429 ? 30 : null) })
    }
    const messageId = r.messageId || r.result?.message_id || target?.messageId
    const chatId = r.chatId || target?.chatId
    await ref.set({ ...common, state, chatId: chatId ?? null, threadId: r.threadId ?? d?.threadId ?? null, messageId: messageId ?? null, hash, lockUntil: null, checks: num(d?.checks) + 1, updatedAt: nowIso() }, { merge: true })
    if (state === 'done') markDone(gcid)
    return { stat: state === 'awaiting' && stat === 'posted' ? 'posted' : stat, op: true }
  }

  // ---------- 3. група: прив'язка командою власника, кандидати, міграція ----------
  let botUsername = null
  const getBotUsername = async () => {
    if (botUsername !== null) return botUsername
    const r = await tg.call('getMe', {})
    botUsername = r.ok ? String(r.result?.username || '') : null
    return botUsername || ''
  }
  const seenGroups = new Map() // chatId → ms останнього запису кандидата (не пишемо частіше за годину)
  const reply = (m, text) => tg.call('sendMessage', { chat_id: m.chat.id, text, ...(m.message_thread_id && m.is_topic_message ? { message_thread_id: m.message_thread_id } : {}), parse_mode: 'HTML', link_preview_options: { is_disabled: true } })

  const describe = (s) => [
    `Журнал дзвінків: <b>${s.enabled ? 'увімкнено' : 'вимкнено'}</b>`,
    s.chatId ? `Група: ${esc(s.chatTitle || s.chatId)}` : 'Група не прив’язана',
    `Вхідні: ${s.threads.incoming ? `тема ${s.threads.incoming}` : 'загальна стрічка'}; вихідні: ${s.outgoing ? s.threads.outgoing ? `тема ${s.threads.outgoing}` : 'загальна стрічка' : 'вимкнено'}`,
    `Лінії: ${s.lines.length ? s.lines.map((l) => esc(lineLabel(l, s))).join(', ') : 'усі'}`,
  ].join('\n')

  const onGroupMessage = async (m) => {
    if (!adminDb || !m || !m.chat || m.chat.type === 'private') return
    const chatId = String(m.chat.id)
    try {
      const s = await loadSettings(true)
      // Група стала супергрупою (увімкнули теми тощо) — новий chat_id.
      if (m.migrate_to_chat_id && s.chatId === chatId) {
        await saveSettings({ chatId: String(m.migrate_to_chat_id), migratedFrom: chatId }, 'telegram-migrate')
        return
      }
      const last = seenGroups.get(chatId) || 0
      if (now() - last > 3600000) {
        seenGroups.set(chatId, now())
        await saveSettings({
          candidates: {
            [chatId]: {
              title: strv(m.chat.title).slice(0, 120) || null, type: m.chat.type, isForum: m.chat.is_forum === true,
              lastAt: nowIso(), fromId: m.from?.id ? String(m.from.id) : null,
              fromName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ').slice(0, 80) || null,
            },
          },
        }, 'telegram-group')
      }
      const text = strv(m.text).trim()
      const cmd = /^\/callfeed(?:@([A-Za-z0-9_]+))?(?:\s+(\S+))?\s*$/i.exec(text)
      if (!cmd) return
      if (cmd[1]) {
        const me = await getBotUsername()
        if (me && cmd[1].toLowerCase() !== me.toLowerCase()) return
      }
      const fromId = m.from?.id ? String(m.from.id) : ''
      if (!fromId || !s.ownerIds.includes(fromId)) return // лише власник; іншим мовчимо
      const arg = (cmd[2] || '').toLowerCase()
      const by = `tg:${fromId}`
      const topic = m.is_topic_message && m.message_thread_id ? Number(m.message_thread_id) : null
      if (arg === 'off') {
        await saveSettings({ enabled: false }, by)
        await reply(m, 'Журнал дзвінків вимкнено. Увімкнути знову — /callfeed')
        return
      }
      if (arg === 'status') {
        await reply(m, describe(await loadSettings(true)))
        return
      }
      if (arg === 'in' || arg === 'вхідні' || arg === 'out' || arg === 'вихідні') {
        if (s.chatId !== chatId) {
          await reply(m, 'Спершу прив’яжіть цю групу: /callfeed')
          return
        }
        const key = arg === 'in' || arg === 'вхідні' ? 'incoming' : 'outgoing'
        await saveSettings({ threads: { ...s.threads, [key]: topic } }, by)
        await reply(m, `${key === 'incoming' ? 'Вхідні' : 'Вихідні'} дзвінки писатимуться ${topic ? 'в цю тему' : 'в загальну стрічку'}.`)
        return
      }
      if (arg && arg !== 'on') return
      // Прив'язка групи. Новій групі — since = зараз (старі дзвінки не вивалюються в групу), теми — якщо є форум.
      const patch = {
        enabled: true, chatId, chatTitle: strv(m.chat.title).slice(0, 120) || null, isForum: m.chat.is_forum === true,
      }
      const sameChat = s.chatId === chatId
      if (!sameChat || !s.since) patch.since = nowIso()
      let threads = sameChat ? { ...s.threads } : { incoming: null, outgoing: null }
      const notes = []
      if (m.chat.is_forum === true) {
        for (const [key, name] of [['incoming', 'Вхідні'], ['outgoing', 'Вихідні']]) {
          if (threads[key]) continue
          const r = await tg.call('createForumTopic', { chat_id: m.chat.id, name })
          if (r.ok && r.result?.message_thread_id) threads[key] = r.result.message_thread_id
          else notes.push(`тему «${name}» створити не вдалося (${esc(r.description || 'немає права «Керування темами»')}) — напишіть /callfeed ${key === 'incoming' ? 'in' : 'out'} у потрібній темі`)
        }
      } else threads = { incoming: null, outgoing: null }
      patch.threads = threads
      await saveSettings(patch, by)
      await reply(m, [`✅ Журнал дзвінків прив’язано до цієї групи.`, describe(await loadSettings(true)), ...notes].join('\n'))
    } catch (e) {
      log('callFeed group:', e?.message || e)
    }
  }

  // ---------- маршрути ----------
  const tokenOk = (req) => {
    const given = Buffer.from(String(req.get('x-admin-token') || ''))
    const want = Buffer.from(ADMIN_TOKEN)
    return want.length > 0 && given.length === want.length && timingSafeEqual(given, want)
  }
  const authorized = async (req) => tokenOk(req) || (await verifyFirebaseAdmin(req).catch(() => false))

  if (app) {
    // Cloud Scheduler щохвилини (x-admin-token = PAYMENTS_ADMIN_TOKEN) або власник із порталу.
    app.post('/api/telegram/call-feed/tick', async (req, res) => {
      if (!(await authorized(req))) return res.status(403).json({ success: false })
      try {
        res.json({ success: true, data: await tick() })
      } catch (e) {
        log('callFeed tick:', e?.message || e)
        res.status(500).json({ success: false, error: { code: 'CALL_FEED_TICK', message: String(e?.message || e).slice(0, 200) } })
      }
    })
    app.get('/api/telegram/call-feed/status', async (req, res) => {
      if (!(await authorized(req))) return res.status(403).json({ success: false })
      try {
        const s = await loadSettings(true)
        const { ownerIds, sinceMs, ...pub } = s
        res.json({ success: true, data: { settings: { ...pub, owners: ownerIds.length }, token: !!TOKEN, binotel: !!binotel, lastTick } })
      } catch (e) {
        res.status(500).json({ success: false, error: { code: 'CALL_FEED_STATUS', message: String(e?.message || e).slice(0, 200) } })
      }
    })
  }

  return {
    onCallSettings, onGroupMessage, tick, loadSettings,
    pollLive: runLive, // для тестів (у бою — власний таймер)
    setBinotel: (fn) => { binotel = fn || null },
  }
}

export default registerCallFeed
