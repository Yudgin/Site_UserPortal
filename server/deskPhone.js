// Настільний телефон власника Yealink SIP-T88W Pro: «міні-CRM» — серверна частина застосунку runferry-deskphone
// (приватний репозиторій Runferry/runferry-deskphone). Опис — docs/service-requirements.md §42, бриф
// runferry-briefs telephony/t88w-deskphone-app-brief-2026-12-09.md.
//
// Як застосунок дізнається про дзвінок. Публічного API дзвінків для своїх застосунків у Yealink немає, тому:
//   1. Телефон сам шле Action URL (HTTPS GET) на GET /api/deskphone/e/<DESKPHONE_TOKEN>?e=<подія>&mac=$mac&cid=$call_id
//      &remote=$remote&…&display=$display_remote (рядки — у файлі автонастройки, buildProvisionConfig).
//   2. Сервер веде стан: deskPhones/{mac}.current — поточний дзвінок (ringing → talking → ended) з коротким «хто це»
//      (ім'я, відкрита заявка, етап), журнал — deskPhones/{mac}/calls/{key}.
//   3. Застосунок на телефоні слухає deskPhones/{mac} (Firestore, вхід власника; правила — лише власник) і показує
//      картку клієнта: POST /api/deskphone/card.
// Автонастройка: GET /api/deskphone/p/<DESKPHONE_TOKEN>/<будь-яка назва>.cfg — однаковий вміст (y0000000000xx.cfg,
// <mac>.cfg), APK — /api/deskphone/p/<токен>/runferry-crm-<версія>.apk з Cloud Storage (DESKPHONE_APK_OBJECT).
// Ім'я клієнта для Asterisk посередника лінії 906: GET /api/deskphone/caller-name, номер — заголовок X-Caller-Number
// (або ?number=…), Bearer DESKPHONE_PBX_TOKEN.
// Застосунок (лише власник — Firebase ID-токен, verifyFirebaseStaff(['owner'])): phones, home, card, search, summary,
// note, task, task/:id/done, prepare + confirm (SMS, ремонт, посилання на заявку, запрошення в чат — лише після
// «Підтвердити», як у агента в Telegram), ttn, meta, settings.
// Нагадування — botTasks (журнал /calls) і Telegram власнику в строк: POST /api/deskphone/tick (Cloud Scheduler,
// x-admin-token = PAYMENTS_ADMIN_TOKEN).
//
// Безпека: без DESKPHONE_TOKEN маршрути телефона відповідають 503, без DESKPHONE_PBX_TOKEN — caller-name 503.
// Токени порівнюємо за сталий час; MAC — 12 hex, документ deskPhones/{mac} створюється лише запитом із токеном.
// Номери клієнтів і тексти в журнал сервера не пишемо — лише MAC, подію і коди.
import crypto from 'node:crypto'
import { normPhone } from './phone.js'
import { verifyFirebaseStaff, verifyFirebaseAdmin } from './adminAuth.js'
import { rateLimit, clientIp } from './rateLimit.js'
import { makeClientLookup } from './clientLookup.js'
import { clientInfo, makeTelegram, esc, phoneShown, classifyCall, normalizeFeedSettings } from './callFeed.js'
import { pickRequests, isOpen, STAGE_UK, STATUS_UK, normalizeRouting } from './binotelWebhook.js'
import { clientPageLink } from './requestLink.js'
import { smsSegments } from './chatInvitePrompt.js'

export const PHONES = 'deskPhones'
export const ACTIONS = 'deskPhoneActions'
export const SETTINGS_DOC = ['system', 'deskPhone']
export const APP_PACKAGE = 'com.runferry.deskphone'
export const APP_LAUNCHER = `${APP_PACKAGE}/${APP_PACKAGE}.MainActivity`
export const DEFAULT_APK_OBJECT = 'deskphone/runferry-crm.apk'
const OWNER_ONLY = ['owner']
const HOME_DAYS = 3 // пропущені й передзвони — за стільки діб
const STALE_CALL_MS = 3 * 3600000 // «дзвінок триває» довше — вважаємо, що кінець загубився
const RINGING_STALE_MS = 3 * 60000 // «дзвонить» довше 3 хв без жодної події — кінець загубився
const ACTION_TTL_MS = 15 * 60000 // підготовлена дія чекає «Підтвердити» стільки
const TASK_TITLE_MAX = 300
const NOTE_PHRASES = [
  'Клієнт передзвонить сам',
  'Чекає на дзвінок майстра',
  'Домовились про відправку кораблика',
  'Потрібна консультація з налаштування',
  'Уточнити модель кораблика',
  'Незадоволений ремонтом — розібратися',
]
// Чернетки шаблонів SMS (власник може змінити в system/deskPhone.smsTemplates). {ttn}, {request}, {phone} — підстановки.
export const DEFAULT_SMS_TEMPLATES = [
  { id: 'link', title: 'Посилання на сторінку заявки', kind: 'link' },
  { id: 'ttn_in', title: 'ТТН для відправки кораблика до сервісу', kind: 'text', needs: 'waybill', text: 'RunFerry: ТТН для відправки кораблика Новою Поштою до сервісу: {ttn}.' },
  { id: 'ttn_out', title: 'ТТН повернення кораблика', kind: 'text', needs: 'returnTtn', text: 'RunFerry: ваш кораблик відправлено, ТТН {ttn}. Відстежити: https://novaposhta.ua/tracking/?cargo_number={ttn}' },
  { id: 'requisites', title: 'Реквізити для оплати', kind: 'text', needs: 'requisites', text: '{requisites}' },
  { id: 'missed', title: 'Ми вам телефонували', kind: 'text', text: 'RunFerry: ми вам телефонували, але не додзвонилися. Передзвоніть, будь ласка, коли буде зручно: 0679278039.' },
  { id: 'invite', title: 'Запрошення в чат з ШІ', kind: 'invite' },
  { id: 'custom', title: 'Свій текст', kind: 'text', text: '' },
]

// Події Action URL (назви — як параметри action_url.* у Yealink, розділ «Remote Control» документації T88W).
// start — починає дзвінок (напрям), state — новий стан, end — кінцева подія.
export const CALL_EVENTS = {
  incoming_call: { start: 'in', state: 'ringing' },
  outgoing_call: { start: 'out', state: 'dialing' },
  answer_new_incoming_call: { start: 'in', state: 'talking' },
  call_established: { state: 'talking' },
  call_terminated: { end: 'done' },
  missed_call: { end: 'missed' },
  call_remote_canceled: { end: 'missed' },
  reject_incoming_call: { end: 'rejected' },
  cancel_callout: { end: 'cancelled' },
  remote_busy: { end: 'busy' },
  forward_incoming_call: { end: 'forwarded' },
  transfer_call: { end: 'transferred' },
  blind_transfer_call: { end: 'transferred' },
  attended_transfer_call: { end: 'transferred' },
  transfer_finished: { end: 'transferred' },
  transfer_failed: { flag: { transferFailed: true } },
  hold: { flag: { held: true } },
  unhold: { flag: { held: false } },
  held: { flag: { held: true } },
  unheld: { flag: { held: false } },
}
export const DEVICE_EVENTS = new Set(['setup_completed', 'registered', 'unregistered', 'register_failed', 'ip_change', 'setup_autop_finish', 'dnd_on', 'dnd_off'])
export const SWITCH_LOG = 'switchLog'
// «Бот 901 увімкнено» — як було на 2026-12-09: усі вхідні → сценарій 124749 «ШІ-бот 901 → оператор 906 → голосова пошта».
export const BOT_ON_DEFAULT = { scope: 'all', mode: 'route', routeId: 124749, routeType: 'route' }
// Перемикачі шлюзу 901 — system/voiceGateway.switches (шлюз читає документ без перезапуску — це його код і викладка;
// поки шлюз не записав їх у readsSwitches, перемикач показується «чекає оновлення шлюзу»).
export const GATEWAY_DOC = ['system', 'voiceGateway']
export const SWITCHES = {
  bot901: { label: 'Бот 901' },
  forward: { label: 'Переадресація на мій мобільний', gw: 'forwardToMobile' },
  night: { label: 'Нічне меню', gw: 'afterHoursMenu' },
  dnd: { label: 'Не турбувати', gw: 'ownerDnd' },
}
export const QUICK_ACTIONS = ['remind_1h', 'callback_later', 'sms_requisites', 'repair_from_call']
// Лінії компанії (усі три — на бота 901 з 02.12); перелік можна змінити в system/deskPhone.companyNumbers.
export const DEFAULT_COMPANY_NUMBERS = ['+380679278039', '+380443338049', '+380679468531']
// Що посередник 906 не пускає (повідомлення його сесії 2026-12-10): номери компанії — з усіх телефонів (шлюз 901 прийняв
// би дзвінок з 906 за передзвін менеджера); 901 і 906 — зі столів, тимчасово до рішення власника (питання 8 записки).
// Застосунок такий набір зупиняє одразу, з цим поясненням. Змінити без нової збірки — system/deskPhone.dialBlocks:
// [{ numbers: [...] | 'company', text }], 'company' — лінії компанії (companyNumbers + лінії журналу дзвінків).
export const DEFAULT_DIAL_BLOCKS = [
  { numbers: 'company', text: 'Номери компанії з лінії 906 не набираються ні зі стола, ні з iPhone: бот 901 прийняв би дзвінок за ваш передзвін і з\'єднав би з іншим клієнтом.' },
  { numbers: ['901', '906'], text: 'Зі стола 901 і 906 зараз не набираються (посередник 906, до вашого рішення). Бота 901 можна набрати з iPhone.' },
]
const ALL_EVENTS = [...Object.keys(CALL_EVENTS), ...DEVICE_EVENTS]

const nowIso = () => new Date().toISOString()
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [])
const strv = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const msOf = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : Date.parse(strv(v)) || 0)
const clip = (s, max) => { const t = strv(s).trim(); return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…` }
const oneLine = (s, max) => clip(strv(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' '), max)
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const newId = (n = 10) => crypto.randomBytes(16).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, n)
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y)
}

// ---------- чисті функції (тести) ----------

// MAC у будь-якому записі → 12 hex малими літерами; інакше ''.
export const normMac = (v) => {
  const d = strv(v).toLowerCase().replace(/[^0-9a-f]/g, '')
  return /^[0-9a-f]{12}$/.test(d) && d !== '000000000000' ? d : ''
}
export const macShown = (mac) => (mac ? mac.match(/.{2}/g).join(':').toUpperCase() : '')

// Номер співрозмовника з $remote / $display_remote Yealink: «sip:0671234567@sip.runferry.com», «"Ім'я" <sip:…>»,
// «tel:+380…», «0671234567» → {raw: «0671234567», phone: «+380671234567» | '', internal: «901» | ''}.
export function remoteNumber(raw) {
  let s = strv(raw).trim()
  const angle = s.match(/<([^>]*)>/)
  if (angle) s = angle[1]
  const uri = s.match(/^(?:sips?|tel):([^@;>?]*)/i)
  if (uri) s = uri[1]
  try { s = decodeURIComponent(s) } catch { /* як є */ }
  s = s.replace(/[\s()-]/g, '')
  const digits = s.replace(/[^\d+*#]/g, '')
  if (/^\d{2,4}$/.test(digits)) return { raw: digits, phone: '', internal: digits }
  const phone = /^\+?\d{9,15}$/.test(digits) ? normPhone(digits) : ''
  return { raw: clip(digits || s, 40), phone, internal: '' }
}

// Запит Action URL → подія. q — req.query (рядки).
export function parseEvent(q = {}, nowMs = Date.now()) {
  const g = (k) => strv(Array.isArray(q[k]) ? q[k][0] : q[k])
  const event = g('e').trim().toLowerCase()
  const remote = remoteNumber(g('remote') || g('called'))
  const display = oneLine(g('display'), 80)
  return {
    event: ALL_EVENTS.includes(event) ? event : '',
    mac: normMac(g('mac')),
    callId: oneLine(g('cid'), 200),
    remote,
    display: display && !/^\$/.test(display) && display.replace(/\D/g, '') !== remote.raw.replace(/\D/g, '') ? display : '',
    local: remoteNumber(g('local')).raw,
    model: oneLine(g('model'), 40),
    firmware: oneLine(g('fw'), 60),
    ip: oneLine(g('ip'), 60),
    // Як прийшло (для перевірки на телефоні: вигляд $remote і $call_id від посередника 906).
    raw: { remote: oneLine(g('remote'), 120), display: oneLine(g('display'), 120), cid: oneLine(g('cid'), 120), local: oneLine(g('local'), 120), user: oneLine(g('user'), 60) },
    at: new Date(nowMs).toISOString(),
  }
}

// Ключ дзвінка в журналі: від $call_id (рядок SIP Call-ID або номер Yealink) — хеш, щоб не тягнути в id символи «@», «/».
export const callKeyOf = (callId) => (callId ? `c${sha(callId).slice(0, 20)}` : '')

// Номер заявки для людей: 1С — без провідних нулів, наша — як є.
export const requestNo = (sr) => strv(sr?.onec?.number).replace(/^0+/, '') || strv(sr?.id)

// Хто дзвонить — коротко для екрана дзвінка (deskPhones/{mac}.current.client).
export function quickClient({ e164, lookup, siteUrl, nowMs = Date.now() }) {
  if (!e164) return null
  const info = clientInfo({ phone: e164, lookup, siteUrl, nowMs })
  const reqs = (lookup?.requests || []).filter(Boolean)
  const { main, openCount } = pickRequests(reqs, nowMs)
  const orders = (lookup?.orders || []).filter((o) => o && !['lead', 'cancelled'].includes(o.status))
  return {
    name: info.name || null,
    line: info.line || null,
    icon: info.icon || 'ℹ️',
    known: reqs.length > 0 || orders.length > 0,
    requests: reqs.length,
    open: openCount,
    requestId: main?.id || null,
    requestNo: main ? requestNo(main) : null,
    requestOpen: !!main && isOpen(main, nowMs),
    statusUk: main ? STATUS_UK[main.status] || strv(main.status) : null,
    stageUk: main ? STAGE_UK[main.stage] || null : null,
    boat: main ? strv(main.boat) || null : null,
  }
}

// Ім'я для екрана вхідного (Asterisk ставить у CALLERID(name)): «Петренко Іван · №558», до 40 символів; '' — не наш.
export function callerNameText(q) {
  if (!q) return ''
  const no = q.requestOpen && q.requestNo ? `№${q.requestNo}` : ''
  const name = q.name || (no ? 'Клієнт' : '')
  const t = [name, no].filter(Boolean).join(' · ')
  return t.length <= 40 ? t : `${t.slice(0, 39)}…`
}

// Новий стан дзвінка за подією. cur — поточний (deskPhones/{mac}.current) або null; log — запис журналу цього дзвінка
// або null. → {key, log: patch|null, current: patch|null|undefined (undefined — не чіпати), started}
// Порядок запитів Action URL не гарантований (кожен — окремий HTTP): кінцевий стан не відкочується, «розмова» не
// повертається в «дзвонить».
export function applyEvent({ cur = null, log = null, ev, nowMs = Date.now() }) {
  const spec = CALL_EVENTS[ev.event]
  if (!spec) return { key: null, log: null, current: undefined, started: false }
  const at = new Date(nowMs).toISOString()
  const fromId = callKeyOf(ev.callId)
  const curLive = cur && cur.state !== 'ended'
  let key = fromId
  if (!key) {
    // Без $call_id — подія стосується поточного дзвінка (той самий номер або номер невідомий).
    if (spec.start) key = curLive && (!ev.remote.raw || cur.raw === ev.remote.raw) ? cur.key : `t${nowMs}${newId(4)}`
    else key = cur?.key || null
  }
  if (!key) return { key: null, log: null, current: undefined, started: false }
  const isCur = cur && cur.key === key
  const base = log || (isCur ? cur : null)
  const ended = base && base.state === 'ended'
  let next = null
  let started = false
  if (spec.start) {
    if (ended) return { key, log: null, current: undefined, started: false } // запізнілий «початок» після кінця
    if (!base) {
      started = true
      next = {
        key, callId: ev.callId || null, direction: spec.start, state: spec.state,
        phone: ev.remote.phone || null, raw: ev.remote.raw || null, internal: ev.remote.internal || null,
        display: ev.display || null, startedAt: at, answeredAt: spec.state === 'talking' ? at : null, endedAt: null,
        outcome: null, held: false, client: null, clientLoaded: !ev.remote.phone && !ev.remote.internal,
      }
    } else {
      next = { ...base }
      if (next.state === 'ringing' || next.state === 'dialing') next.state = spec.state
      if (spec.state === 'talking' && !next.answeredAt) next.answeredAt = at
      if (!next.phone && ev.remote.phone) next.phone = ev.remote.phone
      if (!next.display && ev.display) next.display = ev.display
    }
  } else {
    if (!base) return { key, log: null, current: undefined, started: false } // подія без відомого дзвінка
    next = { ...base }
    if (spec.state === 'talking') {
      if (ended) return { key, log: null, current: undefined, started: false }
      next.state = 'talking'
      if (!next.answeredAt) next.answeredAt = at
    } else if (spec.end) {
      if (!ended) {
        next.state = 'ended'
        next.endedAt = at
        // «missed» — лише якщо не відповідали; «done» без відповіді на вхідному — теж пропущений.
        const unanswered = !next.answeredAt
        next.outcome = spec.end === 'done' ? (unanswered ? (next.direction === 'in' ? 'missed' : 'unanswered') : 'done')
          : spec.end === 'missed' ? (unanswered ? 'missed' : 'done') : spec.end
      } else if (spec.end === 'transferred' && next.outcome !== 'transferred') {
        next.outcome = 'transferred'
      } else {
        return { key, log: null, current: undefined, started: false }
      }
    } else if (spec.flag) {
      Object.assign(next, spec.flag)
    }
  }
  next.updatedAt = at
  next.lastEvent = ev.event
  const events = Array.isArray(base?.events) ? base.events.slice(-19) : []
  next.events = [...events, { e: ev.event, at }]
  // Поточний: новий дзвінок стає поточним; подія іншого (не поточного) дзвінка поточний не змінює.
  const becomesCurrent = started ? true : isCur
  const { events: _ev, ...brief } = next
  void _ev
  return { key, log: next, current: becomesCurrent ? brief : undefined, started }
}

// Перевід від бота 901: дзвінок приходить на стіл із номером лінії (CALLERID 901), бо посередник 906 номера клієнта
// не знає (повідомлення сесії посередника 2026-12-09). Справжній номер — у Binotel stats/online-calls: зовнішній
// дзвінок, що зараз на лінії стола (906); якщо такого ще не видно — єдиний, що зараз на лінії, звідки прийшов (901).
export function pickTransferred(online, { internal = '', deskLines = ['906'], nowMs = Date.now() } = {}) {
  const list = asList(online)
    .map((c) => ({ c, int: strv(c?.internalNumber).trim(), startMs: num(c?.startTime) * 1000, phone: normPhone(strv(c?.externalNumber)) }))
    .filter((x) => x.phone && (!x.startMs || nowMs - x.startMs < 3 * 3600000))
    .sort((a, b) => b.startMs - a.startMs)
  const atDesk = list.filter((x) => deskLines.includes(x.int))
  if (atDesk.length) return { phone: atDesk[0].phone, gcid: strv(atDesk[0].c.generalCallID) || null, via: internal || null }
  const atFrom = internal ? list.filter((x) => x.int === internal) : []
  return atFrom.length === 1 ? { phone: atFrom[0].phone, gcid: strv(atFrom[0].c.generalCallID) || null, via: internal } : null
}

// Стан перемикача «Бот 901» за документом system/binotelRouting (як його бачить приймач Binotel).
export function botState(doc) {
  const r = normalizeRouting(doc)
  if (r.missing) return { on: false, available: false, text: 'Документа маршрутизації немає — усе як у 1С', routing: null }
  const routing = { scope: r.scope, mode: r.mode, routeId: r.routeId, routeType: r.routeType }
  if (!r.enabled) return { on: false, available: false, text: 'Приймач аварійно вимкнено (enabled=false) — лише скриптом', routing }
  if (r.mode === 'passthrough') return { on: false, available: true, text: 'Вимкнено: вхідні — за сценарієм лінії Binotel', routing }
  if (r.scope !== 'all') return { on: false, available: true, text: `Лише тестові номери (${r.testNumbers.length})`, routing }
  return { on: true, available: true, text: r.mode === 'route' ? `Усі вхідні → бот 901 (сценарій ${r.routeId})` : 'Усі вхідні — за категорією клієнта', routing }
}

// Поточний дзвінок «застиг» (загубилась подія кінця) — показувати як завершений.
export function staleCurrent(cur, nowMs = Date.now()) {
  if (!cur || cur.state === 'ended') return false
  const last = msOf(cur.updatedAt) || msOf(cur.startedAt)
  if (!last) return true
  if ((cur.state === 'ringing' || cur.state === 'dialing') && nowMs - last > RINGING_STALE_MS) return true
  return nowMs - last > STALE_CALL_MS
}

// Файл автонастройки телефона. base — адреса бекенда (https://…run.app), token — DESKPHONE_TOKEN.
// mode: 'normal' — застосунок і робочий стіл; 'nolauncher' — застосунок лишається, робочий стіл — штатний Yealink;
// 'rollback' — прибрати застосунок і події: телефон знову звичайний Yealink. Адреса автонастройки в кожному режимі
// вказує на той самий режим — щоденний повтор режим не скидає (повернутися — змінити адресу на звичайну).
export const PROVISION_MODES = ['normal', 'nolauncher', 'rollback']
// stockLauncher — штатний робочий стіл Yealink (packageName/className із вивантаженої до встановлення конфігурації
// телефона, system/deskPhone.stockLauncher); немає — порожнє значення (має повернути типовий — перевіряється в T-270).
export function buildProvisionConfig({ base, token, apkFile = 'runferry-crm.apk', appVersion = '', pmSpecial = true, extra = '', mode = 'normal', stockLauncher = '' }) {
  const stock = /^[\w.]+\/[\w.$]+$/.test(String(stockLauncher || '')) ? String(stockLauncher) : ''
  const root = `${String(base).replace(/\/+$/, '')}/api/deskphone`
  const ev = (name) => `${root}/e/${token}?e=${name}&mac=$mac&cid=$call_id&remote=$remote&local=$local&user=$active_user&display=$display_remote`
  const self = `${root}/p/${token}/${mode === 'normal' ? '' : `${mode}/`}`
  const eventNames = [...Object.keys(CALL_EVENTS), 'setup_completed', 'registered', 'dnd_on', 'dnd_off']
  const head = [
    '#!version:1.0.0.1',
    `## RunFerry CRM — автонастройка Yealink SIP-T88W Pro${mode === 'normal' ? '' : ` (режим ${mode})`}. Згенеровано сервером порталу ${nowIso().slice(0, 10)}.`,
    '## Секрет лише в адресах цього файлу — не пересилати й не викладати.',
    '',
    '## Звідки брати налаштування далі (той самий адрес; щодоби — оновлення застосунку).',
    `static.auto_provision.server.url = ${self}`,
    'static.auto_provision.repeat.enable = 1',
    'static.auto_provision.repeat.minutes = 1440',
    '',
  ]
  if (mode === 'rollback') {
    return `${[
      ...head,
      '## Відкат: прибрати RunFerry CRM, штатний робочий стіл, без подій на портал.',
      `app.uninstall = ${APP_PACKAGE}`,
      `features.launcher_default = ${stock}`,
      ...eventNames.map((n) => `action_url.${n} = `),
    ].join('\n')}\n`
  }
  const lines = [
    ...head,
    `## Застосунок RunFerry CRM${appVersion ? ` ${appVersion}` : ''}: встановлення і робочий стіл (SDK Yealink v1.4, §2.2.1, §10.2).`,
    ...(pmSpecial ? ['pm.version = special'] : []),
    `app.install_url = ${root}/p/${token}/${apkFile}`,
    mode === 'nolauncher' ? `## Режим nolauncher: робочий стіл — штатний Yealink, застосунок — в меню застосунків.\nfeatures.launcher_default = ${stock}` : `features.launcher_default = ${APP_LAUNCHER}`,
    '',
    '## Керування телефоном із застосунку (Action URI на 127.0.0.1) без запиту «Allow remote control?»; DND — командою.',
    'features.action_uri.enable = 1',
    'features.dnd.allow = 1',
    'features.action_uri_limit_ip = 127.0.0.1',
    'features.show_action_uri_option = 0',
    '',
    '## Події дзвінків → портал (Action URL).',
    ...eventNames.map((n) => `action_url.${n} = ${ev(n)}`),
  ]
  if (extra) lines.push('', strv(extra).trim())
  return `${lines.join('\n')}\n`
}

// Зведення головного екрана (без дзвінка). feed — callFeed за HOME_DAYS; tasks — відкриті botTasks; voicemails, aiCards
// ({gcid → callEvents/ai-<gcid>}); desk — журнал deskPhones/{mac}/calls. → {missed, callbacks, recent, reminders}
export function buildHome({ feed = [], tasks = [], voicemails = [], aiCards = {}, desk = [], nowMs = Date.now() }) {
  const calls = feed.filter((d) => d && d.type === 'call' && d.at && d.state !== 'skipped')
    .sort((a, b) => msOf(b.at) - msOf(a.at))
  const keyOf = (p) => normPhone(strv(p)) || strv(p).replace(/\D/g, '')
  // Остання розмова з номером (вхідна з людиною, вихідна з відповіддю, із застосунку) — що пізніше, те «закриває».
  const talkedAt = new Map()
  const markTalk = (k, ms) => { if (k && ms > (talkedAt.get(k) || 0)) talkedAt.set(k, ms) }
  for (const c of calls) {
    if (['answered', 'talk', 'app'].includes(c.kind) && (c.billSec || 0) > 0) markTalk(keyOf(c.phoneKey), msOf(c.at))
  }
  for (const d of desk) if (d && d.answeredAt && d.phone) markTalk(keyOf(d.phone), msOf(d.answeredAt))
  const MISSED = new Set(['missed', 'not-answered-in', 'voicemail', 'voicemail-empty', 'greeting-hangup', 'bot'])
  const missedBy = new Map()
  const addMissed = (k, item) => {
    if (!k) return
    const prev = missedBy.get(k)
    if (prev) { prev.count += 1; return }
    missedBy.set(k, { ...item, count: 1 })
  }
  for (const c of calls) {
    if (c.direction !== 'in') continue
    const k = keyOf(c.phoneKey)
    if (!k || (talkedAt.get(k) || 0) > msOf(c.at)) continue
    if (!MISSED.has(c.kind)) continue
    // Розмова лише з ботом — «пропущений» тільки якщо бот записав «передзвонити» (тоді він у передзвонах).
    if (c.kind === 'bot') continue
    addMissed(k, {
      phone: normPhone(k) || k, shown: c.client?.phone || phoneShown(k) || k, name: c.client?.name || null,
      at: c.at, kind: c.kind, gcid: c.gcid || null, voicemail: c.kind === 'voicemail' ? (c.vmStatus || 'pending') : null, source: 'feed',
    })
  }
  if (!calls.length) {
    // Журналу компанії немає (вимкнений) — пропущені з самого телефона.
    for (const d of desk) {
      if (!d || d.direction !== 'in' || d.outcome !== 'missed') continue
      const k = keyOf(d.phone || d.raw)
      if (!k || (talkedAt.get(k) || 0) > msOf(d.startedAt)) continue
      addMissed(k, { phone: d.phone || k, shown: phoneShown(d.phone) || d.raw, name: d.client?.name || null, at: d.startedAt, kind: 'missed', gcid: null, voicemail: null, source: 'desk' })
    }
  }
  const missed = [...missedBy.values()].sort((a, b) => msOf(b.at) - msOf(a.at)).slice(0, 30)

  const callbacks = []
  const seenCb = new Set()
  const pushCb = (k, item) => {
    if (!k || seenCb.has(k)) return
    seenCb.add(k)
    callbacks.push(item)
  }
  for (const t of tasks) {
    if (!t || t.status !== 'open' || t.callback !== true) continue
    const k = keyOf(t.phone) || `task-${t.id}`
    pushCb(k, { phone: normPhone(t.phone) || null, shown: phoneShown(t.phone) || null, name: t.clientName || null, reason: t.title || '', at: t.createdAt || null, dueAt: t.dueAt || null, source: 'task', taskId: t.id })
  }
  for (const c of calls) {
    if (c.direction !== 'in') continue
    const k = keyOf(c.phoneKey)
    if (!k || (talkedAt.get(k) || 0) > msOf(c.at)) continue
    const ai = aiCards[c.gcid]
    const vm = voicemails.find((v) => v && strv(v.gcid) === strv(c.gcid))
    let reason = ''
    if (ai && /Далі:\s*Передзвонити/i.test(strv(ai.summary))) reason = clip(strv(ai.summary).replace(/\s+/g, ' '), 300)
    else if (vm && vm.status === 'done' && vm.ai?.callback === true) reason = clip(strv(vm.ai?.gist) || 'Просить передзвонити (голосова пошта)', 300)
    if (!reason) continue
    pushCb(k, { phone: normPhone(k) || k, shown: c.client?.phone || phoneShown(k) || k, name: c.client?.name || null, reason, at: c.at, dueAt: null, source: ai ? 'ai' : 'voicemail', taskId: null })
  }
  callbacks.sort((a, b) => (msOf(a.dueAt) || msOf(a.at)) - (msOf(b.dueAt) || msOf(b.at)))

  const recent = calls.slice(0, 40).map((c) => ({
    phone: normPhone(c.phoneKey) || strv(c.phoneKey) || null, shown: c.client?.phone || phoneShown(c.phoneKey) || null,
    name: c.client?.name || null, at: c.at, direction: c.direction, kind: c.kind, billSec: c.billSec || 0, summary: !!c.summary,
  }))
  const reminders = tasks.filter((t) => t && t.status === 'open' && t.kind === 'reminder' && t.dueAt)
    .map((t) => ({ id: t.id, title: t.title || '', phone: normPhone(t.phone) || null, name: t.clientName || null, dueAt: t.dueAt, overdue: msOf(t.dueAt) <= nowMs }))
    .sort((a, b) => msOf(a.dueAt) - msOf(b.dueAt)).slice(0, 30)
  return { missed, callbacks: callbacks.slice(0, 30), recent, reminders }
}

// Текст нагадування для Telegram власнику.
export function reminderText(t, siteUrl = 'https://my.runferry.com') {
  const lines = [`⏰ <b>Нагадування</b>: ${esc(t.title || '')}`]
  if (t.clientName || t.phone) lines.push(`👤 ${esc([t.clientName, phoneShown(t.phone)].filter(Boolean).join(' · '))}`)
  const e164 = normPhone(t.phone)
  if (e164) lines.push(`<a href="${esc(`${String(siteUrl).replace(/\/+$/, '')}/client/${e164.slice(1)}`)}">картка клієнта</a>`)
  return lines.join('\n')
}

// Шаблон SMS → текст (або помилка). sr — заявка (для {ttn}), settings — system/deskPhone.
export function templateText(tpl, { sr = null, settings = {} } = {}) {
  if (!tpl) return { error: 'Невідомий шаблон.' }
  if (tpl.kind !== 'text') return { error: 'Цей шаблон надсилається окремою дією.' }
  let text = strv(tpl.text)
  if (tpl.needs === 'waybill') {
    const ttn = strv(sr?.waybillNumber).replace(/\D/g, '')
    if (!ttn) return { error: 'У заявки немає ТТН «до сервісу».' }
    text = text.replace(/\{ttn\}/g, ttn)
  }
  if (tpl.needs === 'returnTtn') {
    const ttn = strv(sr?.returnTtn).replace(/\D/g, '')
    if (!ttn) return { error: 'У заявки немає ТТН повернення.' }
    text = text.replace(/\{ttn\}/g, ttn)
  }
  if (tpl.needs === 'requisites') {
    const r = strv(settings?.requisitesText).trim()
    if (!r) return { error: 'Текст реквізитів ще не задано — збережіть його в налаштуваннях застосунку.' }
    text = text.replace(/\{requisites\}/g, r)
  }
  if (sr) text = text.replace(/\{request\}/g, requestNo(sr))
  return { text: text.trim() }
}

// ---------- модуль ----------

// deps: adminDb, siteUrl, env, verify(req) → staff|null (тести), now, log, lookupClient, loadCard(e164) (clientCard.js),
// agent (staffAgent.js: prepareNote/prepareSms/prepareRepair/applyAgentAction/historyBrief/loadCenters), findRequests,
// resendRequestLink (requestLink.js), invites (chatInvites actions), npRequest, telegram, summary (deskPhoneSummary.js),
// getApk() → {stream, size, contentType} | null, loadFeedSettings.
export function registerDeskPhone(app, deps = {}) {
  const { adminDb } = deps
  const env = deps.env || process.env
  const siteUrl = String(deps.siteUrl || 'https://my.runferry.com').replace(/\/+$/, '')
  const TOKEN = strv(env.DESKPHONE_TOKEN).trim()
  const PBX_TOKEN = strv(env.DESKPHONE_PBX_TOKEN).trim()
  const ADMIN_TOKEN = strv(env.PAYMENTS_ADMIN_TOKEN)
  const OWNER_CHAT = strv(env.OWNER_TELEGRAM_CHAT_ID).trim()
  const APK_VERSION = strv(env.DESKPHONE_APK_VERSION).trim()
  const PM_SPECIAL = strv(env.DESKPHONE_PM_SPECIAL).trim() !== '0'
  const now = deps.now || (() => Date.now())
  const log = deps.log || ((...a) => console.error(...a))
  const verify = deps.verify || ((req) => verifyFirebaseStaff(req, OWNER_ONLY))
  const lookupClient = deps.lookupClient || (adminDb ? makeClientLookup(adminDb) : null)
  const telegram = deps.telegram || makeTelegram({ token: strv(env.TELEGRAM_BOT_TOKEN) })
  const agent = deps.agent || null
  const getBinotel = deps.getBinotel || (() => null)
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const col = (name) => adminDb.collection(name)
  const phoneRef = (mac) => col(PHONES).doc(mac)
  const settingsRef = () => col(SETTINGS_DOC[0]).doc(SETTINGS_DOC[1])
  if (!TOKEN) console.warn('⚠️  DESKPHONE_TOKEN not set — /api/deskphone/p|e (настільний телефон) answer 503')

  const loadSettings = async () => {
    try {
      const s = await settingsRef().get()
      return s.exists ? s.data() || {} : {}
    } catch (e) {
      log('deskPhone settings:', e?.message || e)
      return {}
    }
  }
  // Версія застосунку в автонастройці (ім'я файлу APK змінюється — телефон ставить нову): system/deskPhone.apkVersion,
  // інакше env DESKPHONE_APK_VERSION. Нова версія = новий файл у Cloud Storage + apkVersion/apkObject у документі.
  const apkVersionOf = (settings) => {
    const v = strv(settings?.apkVersion).trim() || APK_VERSION
    return /^[\d.]{1,20}$/.test(v) ? v : ''
  }
  const templatesOf = (settings) => {
    const custom = Array.isArray(settings?.smsTemplates) ? settings.smsTemplates : []
    const byId = new Map(DEFAULT_SMS_TEMPLATES.map((t) => [t.id, t]))
    for (const t of custom) {
      if (t && /^[a-z0-9_-]{1,32}$/.test(strv(t.id)) && strv(t.title)) {
        byId.set(t.id, { ...(byId.get(t.id) || { kind: 'text' }), ...t, kind: byId.get(t.id)?.kind || 'text' })
      }
    }
    return [...byId.values()]
  }

  // ---------- телефон: подія Action URL ----------
  // Хто насправді дзвонить, коли на стіл переводить внутрішня лінія (бот 901): Binotel online-calls. Відповідь
  // кешуємо на 3 с — запити до Binotel ідуть спільною чергою (≤ 1 на 3 с), а Asterisk чекає ім'я ≤ 1,5 с.
  const deskLinesOf = (settings) => (Array.isArray(settings?.deskLines) && settings.deskLines.length
    ? settings.deskLines.map((x) => strv(x).trim()).filter(Boolean) : ['906'])
  let onlineCache = null
  const onlineCalls = async () => {
    if (onlineCache && now() - onlineCache.at < 3000) return onlineCache.list
    const binotel = getBinotel()
    if (!binotel) return null
    const r = await binotel('stats/online-calls', {}, { priority: 1 })
    onlineCache = { at: now(), list: asList(r?.callDetails) }
    return onlineCache.list
  }
  const resolveTransfer = async (internal, { retries = 1, waitMs = 1500 } = {}) => {
    if (!getBinotel()) return null
    const settings = await loadSettings()
    for (let i = 0; i <= retries; i++) {
      try {
        const hit = pickTransferred(await onlineCalls(), { internal, deskLines: deskLinesOf(settings), nowMs: now() })
        if (hit) return hit
      } catch (e) {
        log('deskPhone online-calls:', e?.message || e)
        return null
      }
      if (i < retries) { onlineCache = null; await sleep(waitMs) }
    }
    return null
  }
  const enrich = async (mac, key, e164, extra = {}) => {
    let client = null
    try {
      const lookup = e164 && lookupClient ? await lookupClient(e164) : null
      client = e164 ? quickClient({ e164, lookup, siteUrl, nowMs: now() }) : null
    } catch (e) {
      log('deskPhone lookup:', e?.message || e)
    }
    const patch = { ...extra, client, clientLoaded: true }
    await adminDb.runTransaction(async (tx) => {
      const ref = phoneRef(mac)
      const s = await tx.get(ref)
      const cur = s.exists ? s.data().current : null
      tx.set(ref.collection('calls').doc(key), patch, { merge: true })
      if (cur && cur.key === key) tx.set(ref, { current: { ...cur, ...patch } }, { merge: true })
    })
  }

  const handleEvent = async (ev, meta = {}) => {
    const ref = phoneRef(ev.mac)
    const nowMs = now()
    const out = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      const d = snap.exists ? snap.data() : null
      const device = {
        mac: ev.mac, lastSeenAt: ev.at, lastEvent: ev.event, lastIp: meta.ip || null, lastRaw: { e: ev.event, ...ev.raw, at: ev.at },
        ...(ev.model ? { model: ev.model } : {}), ...(ev.firmware ? { firmware: ev.firmware } : {}),
        ...(ev.local ? { line: ev.local } : {}),
        ...(d ? {} : { createdAt: ev.at, name: 'Yealink T88W', current: null }),
      }
      if (!CALL_EVENTS[ev.event]) {
        // «Не турбувати» змінили на самому телефоні (кнопка DND або наша команда) — стан і журнал.
        if (ev.event === 'dnd_on' || ev.event === 'dnd_off') {
          const on = ev.event === 'dnd_on'
          Object.assign(device, { dnd: on, dndAt: ev.at })
          if (!d || d.dnd !== on) tx.set(col(SWITCH_LOG).doc(), { switch: 'dnd', label: SWITCHES.dnd.label, from: d ? d.dnd === true : null, to: on, by: 'телефон', via: 'phone', mac: ev.mac, at: ev.at })
        }
        tx.set(ref, device, { merge: true })
        return { key: null }
      }
      let cur = d?.current || null
      if (staleCurrent(cur, nowMs)) cur = { ...cur, state: 'ended', outcome: cur.outcome || 'lost' }
      const key0 = callKeyOf(ev.callId) || cur?.key || null
      const logRef = key0 ? ref.collection('calls').doc(key0) : null
      const logSnap = logRef ? await tx.get(logRef) : null
      const logDoc = logSnap && logSnap.exists ? logSnap.data() : null
      const r = applyEvent({ cur, log: logDoc, ev, nowMs })
      if (r.log) tx.set(ref.collection('calls').doc(r.key), { ...r.log, ...(r.started ? { raw: ev.raw } : {}) }, { merge: true })
      tx.set(ref, { ...device, ...(r.current !== undefined ? { current: r.current } : {}) }, { merge: true })
      return r
    })
    if (out.started && out.log?.phone) await enrich(ev.mac, out.key, out.log.phone)
    else if (out.started && out.log?.internal) {
      // Перевід із внутрішньої лінії (бот 901): шукаємо клієнта в Binotel online-calls.
      const t = await resolveTransfer(out.log.internal)
      await enrich(ev.mac, out.key, t?.phone || null, t ? { phone: t.phone, via: t.via, gcid: t.gcid } : {})
    }
    return out
  }

  // ---------- застосунок: допоміжне ----------
  const requireOwner = async (req, res) => {
    const staff = await verify(req)
    if (!staff) {
      res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Доступ лише для власника' } })
      return null
    }
    return staff
  }
  const route = (handler) => async (req, res) => {
    if (!adminDb) return res.status(503).json({ success: false, error: { code: 'NO_DB', message: 'Firestore не налаштовано' } })
    const staff = await requireOwner(req, res)
    if (!staff) return
    try {
      const r = await handler(req, staff)
      if (r && r.error) return res.status(r.status || 400).json({ success: false, error: { code: r.code || 'BAD_REQUEST', message: r.error } })
      res.json({ success: true, data: r })
    } catch (e) {
      log(`deskPhone ${req.path}:`, e?.message || e)
      res.status(500).json({ success: false, error: { code: 'DESKPHONE', message: 'Не вдалося виконати запит' } })
    }
  }
  const phoneArg = (v) => {
    const e164 = normPhone(strv(v))
    return /^\+380\d{9}$/.test(e164) ? e164 : ''
  }
  const loadCenters = async () => {
    if (agent?.loadCenters) return agent.loadCenters().catch(() => [])
    return []
  }

  // ---------- застосунок: маршрути ----------
  const phones = async () => {
    const snap = await col(PHONES).get()
    const nowMs = now()
    return {
      phones: snap.docs.map((x) => ({ id: x.id, ...x.data() })).filter((p) => normMac(p.id))
        .map((p) => ({
          mac: p.id, macShown: macShown(p.id), name: p.name || 'Yealink', model: p.model || null, firmware: p.firmware || null,
          line: p.line || null, lastSeenAt: p.lastSeenAt || null, lastEvent: p.lastEvent || null,
          current: p.current && !staleCurrent(p.current, nowMs) ? p.current : null,
        }))
        .sort((a, b) => msOf(b.lastSeenAt) - msOf(a.lastSeenAt)),
    }
  }

  const home = async (body) => {
    const mac = normMac(body?.mac)
    const nowMs = now()
    const since = new Date(nowMs - HOME_DAYS * 86400000).toISOString()
    const [feed, tasks, voicemails, desk] = await Promise.all([
      col('callFeed').where('at', '>=', since).get().then((q) => q.docs.map((x) => x.data())).catch((e) => { log('deskPhone feed:', e?.message || e); return [] }),
      col('botTasks').where('status', '==', 'open').get().then((q) => q.docs.map((x) => ({ id: x.id, ...x.data() }))).catch(() => []),
      col('voicemails').where('at', '>=', since).get().then((q) => q.docs.map((x) => x.data())).catch(() => []),
      mac ? phoneRef(mac).collection('calls').where('startedAt', '>=', since).get().then((q) => q.docs.map((x) => x.data())).catch(() => []) : [],
    ])
    const botGcids = feed.filter((c) => c && c.type === 'call' && c.kind === 'bot' && c.summary && c.gcid)
      .sort((a, b) => msOf(b.at) - msOf(a.at)).slice(0, 40).map((c) => strv(c.gcid))
    const aiDocs = await Promise.all(botGcids.map((g) => col('callEvents').doc(`ai-${g}`).get().catch(() => null)))
    const aiCards = Object.fromEntries(aiDocs.filter((x) => x && x.exists).map((x) => [x.id.replace(/^ai-/, ''), x.data()]))
    let current = null
    if (mac) {
      const s = await phoneRef(mac).get().catch(() => null)
      const c = s && s.exists ? s.data().current : null
      current = c && !staleCurrent(c, nowMs) ? c : null
    }
    return { ...buildHome({ feed, tasks, voicemails, aiCards, desk, nowMs }), current, at: new Date(nowMs).toISOString() }
  }

  const card = async (body) => {
    const e164 = phoneArg(body?.phone)
    if (!e164) return { error: 'Невірний номер телефону', code: 'BAD_PHONE' }
    if (!deps.loadCard) return { error: 'Картка клієнта не налаштована', code: 'NO_CARD', status: 503 }
    const [c, history, lookup] = await Promise.all([
      deps.loadCard(e164),
      agent?.historyBrief ? agent.historyBrief(e164, 30).catch(() => null) : null,
      lookupClient ? lookupClient(e164).catch(() => null) : null,
    ])
    const full = (lookup?.requests || []).slice().sort((a, b) => msOf(b.createdAt) - msOf(a.createdAt))
    const addr = full.find((r) => r.clientCityName && r.clientWarehouseName)
    const nowMs = now()
    const boats = []
    const seen = new Set()
    for (const r of full) {
      const b = strv(r.boat).trim()
      if (b && !seen.has(b.toLowerCase())) { seen.add(b.toLowerCase()); boats.push({ model: b, serial: null, source: 'request', at: r.createdAt || null }) }
    }
    for (const o of lookup?.orders || []) {
      if (!o || ['lead', 'cancelled'].includes(o.status)) continue
      const model = strv(o.model || o.boat || o.title).trim()
      const label = [model, strv(o.serialNumber).trim()].filter(Boolean).join(' · ') || 'Кораблик (покупка)'
      // Та сама модель із заявки — це, найпевніше, цей самий кораблик: лишаємо запис покупки (із серійним номером).
      const dup = model ? boats.findIndex((x) => x.source === 'request' && x.model.toLowerCase() === model.toLowerCase()) : -1
      if (dup >= 0) boats.splice(dup, 1)
      boats.push({ model: model || null, serial: strv(o.serialNumber).trim() || null, source: 'order', at: o.soldAt || o.createdAt || null, label })
    }
    const requests = (c?.requests || []).map((r) => {
      const fullR = full.find((x) => x.id === r.id)
      return { ...r, open: fullR ? isOpen(fullR, nowMs) : false, clientPage: fullR ? !!clientPageLink(fullR, siteUrl) : false }
    })
    return {
      card: { ...c, requests },
      history: history || { total: 0, entries: [] },
      boats,
      quick: quickClient({ e164, lookup, siteUrl, nowMs }),
      lastAddress: addr ? { city: addr.clientCityName, warehouse: addr.clientWarehouseName, fromRequest: addr.id } : null,
      clientNames: [...new Set(full.map((r) => strv(r.clientName).trim()).filter(Boolean))].slice(0, 5),
      url: `${siteUrl}/client/${e164.slice(1)}`,
    }
  }

  const search = async (body, staff) => {
    const q = oneLine(body?.q, 80)
    if (q.length < 2) return { error: 'Введіть щонайменше 2 символи', code: 'SHORT' }
    const digits = q.replace(/\D/g, '')
    const byPhone = new Map()
    const add = (phone, item) => {
      const e164 = normPhone(phone)
      if (!e164) return
      const prev = byPhone.get(e164)
      if (!prev || msOf(item.at) > msOf(prev.at)) byPhone.set(e164, { phone: e164, shown: phoneShown(e164), ...item })
    }
    if (digits.length >= 9) {
      const e164 = phoneArg(digits)
      if (e164 && lookupClient) {
        const lookup = await lookupClient(e164).catch(() => null)
        const qc = quickClient({ e164, lookup, siteUrl, nowMs: now() })
        add(e164, { name: qc?.name || null, line: qc?.line || null, at: null, requestNo: qc?.requestNo || null, known: !!qc?.known })
        if (!qc?.known) byPhone.get(e164).unknown = true
      }
    } else if (deps.findRequests) {
      // Лише цифри (номер заявки 1С «558» чи наш) — пошук за номером; інакше — за ПІБ.
      const r = await deps.findRequests(staff, /^\d+$/.test(q.replace(/[\s№#-]/g, '')) ? { number: digits } : { name: q })
      for (const x of r?.requests || []) add(x.clientPhone, { name: x.clientName || null, line: [x.boat, x.statusLabel].filter(Boolean).join(' · ') || null, at: x.createdAt || null, requestNo: strv(x.number).replace(/^0+(?=\d)/, '') || null, known: true })
    }
    return { results: [...byPhone.values()].slice(0, 20) }
  }

  const note = async (body, staff) => {
    if (!agent) return { error: 'Нотатки не налаштовані', code: 'NO_AGENT', status: 503 }
    const mac = normMac(body?.mac)
    const prep = await agent.prepareNote({ phone: strv(body?.phone), requestId: strv(body?.requestId) || undefined, text: strv(body?.text) }, { id: mac || 'deskphone' })
    if (prep.error) return { error: prep.error, code: 'BAD_NOTE' }
    const r = await agent.applyAgentAction(staff, { id: newId(8), type: prep.type, params: prep.params, summary: prep.summary })
    return { ok: r.ok, code: r.code || null, text: r.text }
  }

  const task = async (body) => {
    const kind = body?.kind === 'callback' ? 'callback' : body?.kind === 'reminder' ? 'reminder' : ''
    if (!kind) return { error: 'kind: reminder | callback', code: 'BAD_KIND' }
    const title = oneLine(body?.title, TASK_TITLE_MAX + 1)
    if (!title) return { error: 'Опишіть, про що нагадати', code: 'NO_TITLE' }
    if (title.length > TASK_TITLE_MAX) return { error: `Задовгий текст (до ${TASK_TITLE_MAX} символів)`, code: 'TOO_LONG' }
    const rawPhone = strv(body?.phone).trim()
    const phone = rawPhone ? phoneArg(rawPhone) : ''
    if (rawPhone && !phone) return { error: 'Невірний номер телефону', code: 'BAD_PHONE' }
    const nowMs = now()
    let dueAt = null
    if (body?.dueAt) {
      const t = Date.parse(strv(body.dueAt))
      if (!Number.isFinite(t) || t < nowMs - 3600000 || t > nowMs + 90 * 86400000) return { error: 'Невірний час нагадування', code: 'BAD_DUE' }
      dueAt = new Date(t).toISOString()
    }
    if (kind === 'reminder' && !dueAt) return { error: 'Вкажіть час нагадування', code: 'NO_DUE' }
    const id = `dp-${newId(12)}`
    const at = new Date(nowMs).toISOString()
    const doc = {
      id, kind: kind === 'reminder' ? 'reminder' : 'task', callback: kind === 'callback', title,
      phone: phone || null, clientName: oneLine(body?.clientName, 120) || null, callId: null,
      assigneeUserId: null, assigneeName: 'Власник', creatorName: 'Власник (настільний телефон)',
      dueAt, status: 'open', result: null, doneAt: null, doneByName: null,
      source: 'deskphone', mac: normMac(body?.mac) || null, telegram: dueAt ? { state: 'waiting', sentAt: null } : null,
      createdAt: at, updatedAt: at,
    }
    await col('botTasks').doc(id).set(doc)
    return { id, task: doc }
  }

  const taskDone = async (req, staff) => {
    const id = strv(req.params.id)
    if (!/^[\w.:-]{1,128}$/.test(id)) return { error: 'Невірний id', code: 'BAD_ID' }
    const ref = col('botTasks').doc(id)
    const s = await ref.get()
    if (!s.exists) return { error: 'Задачу не знайдено', code: 'NOT_FOUND', status: 404 }
    const at = nowIso()
    await ref.set({ status: 'done', doneAt: at, doneByName: 'Власник', result: oneLine(req.body?.result, 500) || s.data().result || null, updatedAt: at, closedVia: 'deskphone', closedByUid: staff.uid }, { merge: true })
    return { id, status: 'done' }
  }

  // Підготовка дії «з підтвердженням»: SMS (шаблон або свій текст), ремонт, посилання на сторінку заявки, запрошення в чат.
  const prepare = async (body, staff) => {
    const type = strv(body?.type)
    const mac = normMac(body?.mac)
    let action = null
    if (type === 'sms') {
      if (!agent) return { error: 'SMS не налаштовано', code: 'NO_AGENT', status: 503 }
      let text = strv(body?.text)
      let sr = null
      const requestId = strv(body?.requestId).trim()
      if (requestId) {
        const s = await col('serviceRequests').doc(requestId).get()
        sr = s.exists ? { id: s.id, ...s.data() } : null
        if (!sr) return { error: 'Заявку не знайдено', code: 'NO_SR', status: 404 }
      }
      if (body?.templateId && body.templateId !== 'custom') {
        const settings = await loadSettings()
        const tpl = templatesOf(settings).find((t) => t.id === body.templateId)
        const r = templateText(tpl, { sr, settings })
        if (r.error) return { error: r.error, code: 'TEMPLATE' }
        text = r.text
      }
      const prep = await agent.prepareSms({ phone: strv(body?.phone), requestId: sr ? sr.id : undefined, text }, null)
      if (prep.error) return { error: prep.error, code: 'BAD_SMS' }
      action = { type: prep.type, params: prep.params, summary: prep.summary, segments: prep.params.segments }
    } else if (type === 'repair') {
      if (!agent) return { error: 'Створення ремонту не налаштовано', code: 'NO_AGENT', status: 503 }
      const p = body || {}
      const prep = await agent.prepareRepair({
        phone: strv(p.phone), clientName: strv(p.clientName), centerId: strv(p.centerId), parcelSize: p.parcelSize,
        complaint: strv(p.complaint), boat: strv(p.boat), city: strv(p.city), area: strv(p.area), warehouse: strv(p.warehouse),
        noClientAddress: p.noClientAddress === true, declaredValue: p.declaredValue, notifyClient: p.notifyClient !== false,
      })
      if (prep.error) return { error: prep.error, code: 'BAD_REPAIR' }
      action = { type: prep.type, params: prep.params, summary: prep.summary }
    } else if (type === 'link') {
      if (!deps.resendRequestLink) return { error: 'Надсилання посилань не налаштовано', code: 'NO_LINK', status: 503 }
      const id = strv(body?.requestId).trim()
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return { error: 'Оберіть заявку', code: 'NO_SR' }
      const s = await col('serviceRequests').doc(id).get()
      const sr = s.exists ? { id: s.id, ...s.data() } : null
      if (!sr) return { error: 'Заявку не знайдено', code: 'NO_SR', status: 404 }
      if (!clientPageLink(sr, siteUrl)) return { error: 'У заявки немає сторінки клієнта (немає GUID ремонту 1С)', code: 'NO_CLIENT_PAGE' }
      action = {
        type: 'request_link', params: { requestId: id },
        summary: `Надіслати клієнту посилання на сторінку заявки №${requestNo(sr)}${sr.clientName ? ` (${sr.clientName})` : ''}.\nКанал обере сервер: Telegram / Viber, якщо клієнт там на зв'язку, інакше SMS.`,
      }
    } else if (type === 'invite') {
      if (!deps.invites?.createInvite) return { error: 'Запрошення не налаштовані', code: 'NO_INVITES', status: 503 }
      const phone = phoneArg(body?.phone)
      if (!phone) return { error: 'Невірний номер телефону', code: 'BAD_PHONE' }
      const params = {
        topic: strv(body?.topic), name: strv(body?.name), phone, mode: 'knowledge', source: 'phone', deliver: 'sms',
        serviceRequestId: strv(body?.requestId) || null, details: strv(body?.details), dryRun: true,
      }
      const r = await deps.invites.createInvite(staff, params)
      if (!r.ok) return { error: r.message || 'Не вдалося підготувати запрошення', code: r.code || 'INVITE', status: r.status === 429 ? 429 : 400 }
      const d = r.data || {}
      action = {
        type: 'chat_invite', params: { ...params, topic: d.topic || params.topic, topicConfirmed: true, dryRun: false },
        summary: `Запросити клієнта в чат з ШІ на тему «${d.topic || params.topic}».\nSMS (${d.smsSegments || smsSegments(d.smsText || '')} шт.):\n«${d.smsText || ''}»`,
      }
    } else {
      return { error: 'Невідома дія', code: 'BAD_TYPE' }
    }
    const id = `${newId(16)}`
    const at = now()
    await col(ACTIONS).doc(id).set({
      id, type: action.type, params: action.params, summary: action.summary, mac: mac || null, uid: staff.uid,
      status: 'pending', createdAt: new Date(at).toISOString(), expiresAt: new Date(at + ACTION_TTL_MS).toISOString(),
      result: null, expireAt: new Date(at + 30 * 86400000),
    })
    return { actionId: id, type: action.type, summary: action.summary, segments: action.segments || null, expiresAt: new Date(at + ACTION_TTL_MS).toISOString() }
  }

  const confirm = async (body, staff) => {
    const id = strv(body?.actionId)
    if (!/^[A-Za-z0-9]{8,40}$/.test(id)) return { error: 'Невірна дія', code: 'BAD_ID' }
    const ref = col(ACTIONS).doc(id)
    const claim = await adminDb.runTransaction(async (tx) => {
      const s = await tx.get(ref)
      if (!s.exists) return { error: 'Дію не знайдено — підготуйте її ще раз', code: 'NOT_FOUND', status: 404 }
      const a = s.data()
      if (a.uid !== staff.uid) return { error: 'Дію підготував інший користувач', code: 'FORBIDDEN', status: 403 }
      if (a.status === 'done' || a.status === 'failed') return { replay: a }
      if (a.status === 'running') return { error: 'Дія вже виконується', code: 'RUNNING', status: 409 }
      if (msOf(a.expiresAt) < now()) return { error: 'Час на підтвердження минув — підготуйте дію ще раз', code: 'EXPIRED', status: 410 }
      tx.set(ref, { status: 'running', startedAt: nowIso() }, { merge: true })
      return { action: a }
    })
    if (claim.error) return claim
    if (claim.replay) return { ...(claim.replay.result || {}), repeated: true }
    const a = claim.action
    let result
    try {
      if (a.type === 'send_sms' || a.type === 'create_repair') {
        result = await agent.applyAgentAction(staff, { id: a.id, type: a.type, params: a.params, summary: a.summary })
      } else if (a.type === 'request_link') {
        try {
          const r = await deps.resendRequestLink({ serviceRequestId: a.params.requestId, key: `dp-${a.id}`, by: staff.email || staff.uid, meta: { source: 'deskphone' } })
          const ch = { sms: 'SMS', telegram: 'Telegram', viber: 'Viber' }[r.channel] || r.channel || ''
          result = { ok: true, code: r.repeated ? 'DUPLICATE' : 'SENT', text: r.repeated ? 'ℹ️ Посилання вже надіслано.' : `✅ Посилання надіслано${ch ? ` (${ch})` : ''}.` }
        } catch (e) {
          result = { ok: false, code: e?.code || 'ERROR', text: `⛔ ${e?.expose ? e.message : 'Не вдалося надіслати посилання'}` }
        }
      } else if (a.type === 'switch') {
        result = await applySwitch(a.params, staff)
      } else if (a.type === 'chat_invite') {
        const r = await deps.invites.createInvite(staff, { ...a.params, clientKey: `dp-${a.id}` })
        result = r.ok
          ? { ok: true, code: 'SENT', text: `✅ Запрошення в чат надіслано${r.data?.sms?.status === 'sent' ? ' (SMS)' : ''}.` }
          : { ok: false, code: r.code || 'ERROR', text: `⛔ ${r.message || 'Не вдалося надіслати запрошення'}` }
      } else {
        result = { ok: false, code: 'UNKNOWN', text: '⛔ Невідома дія.' }
      }
    } catch (e) {
      log('deskPhone confirm:', a.type, e?.message || e)
      result = { ok: false, code: 'ERROR', text: '⛔ Технічна помилка. Перевірте результат на порталі, перш ніж повторювати.' }
    }
    // Ремонт, де нічого не створено (retryable), можна підтвердити ще раз тією ж дією.
    const status = result.ok ? 'done' : result.retryable ? 'pending' : 'failed'
    await ref.set({ status, result: { ok: !!result.ok, code: result.code || null, text: strv(result.text), local: result.local || null }, finishedAt: nowIso() }, { merge: true })
    return { ok: !!result.ok, code: result.code || null, text: strv(result.text), retryable: !!result.retryable, local: result.local || null }
  }

  const ttn = async (body) => {
    const n = strv(body?.ttn).replace(/\D/g, '')
    if (!/^\d{8,20}$/.test(n)) return { error: 'Невірний номер ТТН', code: 'BAD_TTN' }
    if (!deps.npRequest) return { error: 'Нова Пошта не налаштована', code: 'NO_NP', status: 503 }
    const phone = phoneArg(body?.phone)
    const r = await deps.npRequest('TrackingDocument', 'getStatusDocuments', { Documents: [{ DocumentNumber: n, ...(phone ? { Phone: phone.slice(1) } : {}) }] })
    const d = Array.isArray(r?.data) ? r.data[0] : null
    if (!d) return { ttn: n, found: false, status: 'Нова Пошта не відповіла' }
    return {
      ttn: n, found: !/не знайдено|not found/i.test(strv(d.Status)), status: strv(d.Status), code: strv(d.StatusCode),
      city: strv(d.CityRecipient) || null, warehouse: strv(d.WarehouseRecipient) || null,
      scheduled: strv(d.ScheduledDeliveryDate) || null, received: strv(d.RecipientDateTime) || null,
    }
  }

  const meta = async () => {
    const [settings, centers, feedS] = await Promise.all([
      loadSettings(), loadCenters(),
      deps.loadFeedSettings ? deps.loadFeedSettings().catch(() => normalizeFeedSettings(null)) : normalizeFeedSettings(null),
    ])
    const labels = feedS?.labels || {}
    const botLines = (feedS?.botLines || ['901']).map((x) => strv(x).trim()).filter(Boolean)
    // Бота 901 серед швидких цілей переводу немає: перевід зі стола може виглядати для шлюзу як «передзвін менеджера»
    // (повідомлення сесії шлюзу 2026-12-09) — доки посередник 906 і шлюз не погодять, як виглядає перевід.
    const transfer = Array.isArray(settings.transferTargets) && settings.transferTargets.length
      ? settings.transferTargets.filter((t) => t && strv(t.number)).map((t) => ({ number: strv(t.number), label: strv(t.label) || strv(t.number) }))
      : Object.entries(labels).filter(([k]) => /^\d{3,4}$/.test(k) && k !== '906' && !botLines.includes(k)).map(([k, v]) => ({ number: k, label: strv(v) }))
    // Номери, дзвінок на які зі стола шлюз 901 вважає передзвоном менеджера: одразу набирає клієнта зі своєї черги або
    // «останнього клієнта» (повідомлення сесії шлюзу 2026-12-09). Застосунок перед набором попереджає.
    const company = [...new Set([
      ...(Array.isArray(settings.companyNumbers) ? settings.companyNumbers : DEFAULT_COMPANY_NUMBERS),
      ...(feedS?.lines || []),
    ].map((x) => normPhone(strv(x))).filter(Boolean))]
    return {
      centers,
      smsTemplates: templatesOf(settings).map(({ id, title, kind, needs, text }) => ({ id, title, kind, needs: needs || null, text: kind === 'text' ? strv(text) : null })),
      requisitesSet: !!strv(settings.requisitesText).trim(),
      notePhrases: Array.isArray(settings.notePhrases) && settings.notePhrases.length ? settings.notePhrases.map((x) => oneLine(x, 120)).filter(Boolean) : NOTE_PHRASES,
      transferTargets: transfer,
      companyNumbers: [...company, ...botLines],
      dialBlocks: (Array.isArray(settings.dialBlocks) ? settings.dialBlocks : DEFAULT_DIAL_BLOCKS)
        .map((b) => ({
          numbers: [...new Set((b?.numbers === 'company' ? company : asList(b?.numbers)).map((x) => strv(x).trim()).filter(Boolean))],
          text: oneLine(b?.text, 300).trim() || 'Цей номер зі стола не набирається.',
        }))
        .filter((b) => b.numbers.length),
      // Перевід (REFER) посередник 906 відхиляє на всіх телефонах (603, 2026-12-10) — застосунок кнопку переводу ховає.
      // Коли посередник увімкне перевід для стола — system/deskPhone.transferEnabled = true.
      transferEnabled: settings.transferEnabled === true,
      apkVersion: apkVersionOf(settings) || null,
      defaultCenterId: strv(settings.defaultCenterId) || null,
      defaultParcelSize: ['small', 'big'].includes(settings.defaultParcelSize) ? settings.defaultParcelSize : null,
      siteUrl,
    }
  }

  const saveSettings = async (body, staff) => {
    const patch = {}
    if (body?.requisitesText !== undefined) {
      const t = strv(body.requisitesText).replace(/\r/g, '').trim()
      if (t.length > 300) return { error: 'Реквізити задовгі (до 300 символів — це SMS)', code: 'TOO_LONG' }
      if (/[ыэъё]/i.test(t)) return { error: 'Текст реквізитів має бути українською', code: 'NOT_UK' }
      patch.requisitesText = t
    }
    if (body?.defaultCenterId !== undefined) {
      const id = strv(body.defaultCenterId).trim()
      if (id && !(await loadCenters()).some((c) => c.id === id)) return { error: 'Невідомий сервісний центр', code: 'BAD_CENTER' }
      patch.defaultCenterId = id || null
    }
    if (body?.defaultParcelSize !== undefined) patch.defaultParcelSize = ['small', 'big'].includes(body.defaultParcelSize) ? body.defaultParcelSize : null
    if (!Object.keys(patch).length) return { error: 'Нічого зберігати', code: 'EMPTY' }
    await settingsRef().set({ ...patch, updatedAt: nowIso(), updatedBy: staff.email || staff.uid }, { merge: true })
    return { saved: Object.keys(patch) }
  }

  // ---------- дії в одне натискання по поточному клієнту (слово власника 2026-12-09) ----------
  // «Нагадати через годину» і «Перезвонити пізніше» — внутрішні, виконуються одразу (у застосунку — «Скасувати»).
  // «SMS: реквізити» і «Створити заявку з розмови» — лише готують дію; виконує «Підтвердити» (confirm), як агент у Telegram.
  const quick = async (body, staff) => {
    const action = strv(body?.action)
    if (!QUICK_ACTIONS.includes(action)) return { error: 'Невідома дія', code: 'BAD_ACTION' }
    const e164 = phoneArg(body?.phone)
    if (!e164) return { error: 'Невірний номер телефону', code: 'BAD_PHONE' }
    const mac = normMac(body?.mac)
    const nowMs = now()
    const lookup = lookupClient ? await lookupClient(e164).catch(() => null) : null
    const q = quickClient({ e164, lookup, siteUrl, nowMs })
    const who = q?.name || phoneShown(e164)
    if (action === 'remind_1h' || action === 'callback_later') {
      const reminder = action === 'remind_1h'
      const r = await task({
        kind: reminder ? 'reminder' : 'callback', title: reminder ? `Зв'язатися: ${who}` : `Передзвонити: ${who}`,
        phone: e164, clientName: q?.name || null, dueAt: reminder ? new Date(nowMs + 3600000).toISOString() : null, mac,
      })
      if (r.error) return r
      return { done: true, kind: reminder ? 'reminder' : 'callback', taskId: r.id, dueAt: r.task.dueAt, text: reminder ? `Нагадування через годину: ${who}` : `У черзі передзвонів: ${who}` }
    }
    const settings = await loadSettings()
    if (action === 'sms_requisites') {
      if (!strv(settings.requisitesText).trim()) return { error: 'Текст реквізитів ще не задано — введіть його один раз (SMS → «Реквізити для оплати»).', code: 'NO_REQUISITES' }
      const r = await prepare({ type: 'sms', phone: e164, templateId: 'requisites', mac }, staff)
      return r.error ? r : { pending: r }
    }
    // Заявка з розмови: суть поломки — з резюме ІІ останньої розмови на 906; центр — типовий (system/deskPhone.defaultCenterId)
    // або єдиний; ПІБ — із заявок/профілю; відділення НП — з останньої заявки (робить сам prepareRepair).
    const summary = deps.summary ? await deps.summary.forPhone({ phone: e164, atMs: msOf(body?.at) || null }) : { status: 'off' }
    if (summary.status === 'pending') return { status: 'pending', text: 'Готую резюме розмови…' }
    const centers = await loadCenters()
    const centerId = (centers.find((c) => c.id === strv(settings.defaultCenterId)) || (centers.length === 1 ? centers[0] : null))?.id || null
    const full = (lookup?.requests || []).slice().sort((a, b) => msOf(b.createdAt) - msOf(a.createdAt))
    const clientName = strv((full.find((r) => strv(r.clientName).trim()) || {}).clientName).trim() || strv(lookup?.profile?.name).trim() || q?.name || ''
    const draft = {
      phone: e164, clientName, centerId, parcelSize: ['small', 'big'].includes(settings.defaultParcelSize) ? settings.defaultParcelSize : null,
      complaint: strv(summary.complaint).trim(), boat: strv(summary.boat).trim() || q?.boat || '', notifyClient: true,
      summary: { status: summary.status, gist: summary.gist || null },
    }
    const needs = [...(!draft.complaint ? ['complaint'] : []), ...(!draft.centerId ? ['center'] : []), ...(!draft.clientName ? ['clientName'] : [])]
    if (needs.length) return { needs, draft }
    const r = await prepare({ type: 'repair', ...draft, mac }, staff)
    if (r.error) return { needs: ['form'], draft, error: r.error }
    return { pending: r, draft }
  }

  // ---------- перемикачі (слово власника 2026-12-09): стан видно, зміна — лише після «Підтвердити», журнал ----------
  const gatewayRef = () => col(GATEWAY_DOC[0]).doc(GATEWAY_DOC[1])
  const routingRef = () => col('system').doc('binotelRouting')
  const switchState = async (mac) => {
    const [rs, gs, ps, settings] = await Promise.all([
      routingRef().get().catch(() => null), gatewayRef().get().catch(() => null),
      mac ? phoneRef(mac).get().catch(() => null) : null, loadSettings(),
    ])
    const routingDoc = rs && rs.exists ? rs.data() : null
    const gw = gs && gs.exists ? gs.data() || {} : {}
    const reads = Array.isArray(gw.readsSwitches) ? gw.readsSwitches : []
    const sw = gw.switches && typeof gw.switches === 'object' ? gw.switches : {}
    const phone = ps && ps.exists ? ps.data() : null
    const bot = botState(routingDoc)
    // readsSwitches пише сам шлюз (договір із сесією шлюзу 2026-12-09): при старті — що вміє (лише те, що налаштовано в env),
    // при штатній зупинці — []. gatewayAt — коли шлюз його записав.
    const NOT_SET = { forwardToMobile: 'Шлюз 901 не налаштований на переадресацію (немає мобільного й 906)', afterHoursMenu: 'Нічне меню в шлюзі ще не готове (немає чергового, T-259)', ownerDnd: 'Шлюз 901 не налаштований' }
    const whyNot = (key) => (!gw.gatewayAt ? 'Чекає оновлення шлюзу 901' : !reads.length ? 'Шлюз 901 зупинено' : NOT_SET[key])
    const gwItem = (id, onText, offText) => {
      const key = SWITCHES[id].gw
      const v = sw[key]
      const on = key === 'afterHoursMenu' ? v === 'on' || v === 'test' : v === true
      return {
        id, label: SWITCHES[id].label, on, available: reads.includes(key),
        text: !reads.includes(key) ? whyNot(key) : v == null ? 'Як у налаштуваннях шлюзу' : key === 'afterHoursMenu' && v === 'test' ? 'Лише тестовим номерам' : on ? onText : offText,
        updatedAt: gw.updatedAt || null, updatedBy: gw.updatedBy || null,
      }
    }
    const dndOn = phone?.dnd === true
    return {
      routingDoc,
      list: [
        { id: 'bot901', label: SWITCHES.bot901.label, on: bot.on, available: bot.available, text: bot.text, updatedAt: routingDoc?.updatedAt || null, updatedBy: routingDoc?.updatedBy || null },
        gwItem('forward', 'Шлюз переводить на мобільний власника', 'Шлюз не переводить на мобільний'),
        gwItem('night', 'Увімкнено: «натисніть 1» у неробочий час', 'Вимкнено'),
        {
          id: 'dnd', label: SWITCHES.dnd.label, on: dndOn, available: !!mac,
          text: !mac ? 'Телефон не обрано' : dndOn ? `Телефон не дзвонить${reads.includes('ownerDnd') ? ', шлюз не переводить на власника' : ''}` : 'Телефон дзвонить',
          updatedAt: phone?.dndAt || null, updatedBy: null,
        },
      ],
      botOnConfig: settings.botOnConfig || null,
    }
  }
  const switches = async (query) => {
    const mac = normMac(query?.mac)
    const st = await switchState(mac)
    const logSnap = await col(SWITCH_LOG).where('at', '>=', new Date(now() - 30 * 86400000).toISOString()).get().catch(() => null)
    const logList = (logSnap ? logSnap.docs.map((x) => x.data()) : []).sort((a, b) => msOf(b.at) - msOf(a.at)).slice(0, 20)
      .map((x) => ({ switch: x.switch, label: x.label || SWITCHES[x.switch]?.label || x.switch, to: x.to, by: x.by || null, at: x.at, via: x.via || null }))
    return { switches: st.list, log: logList }
  }
  const SWITCH_TEXT = {
    bot901: (on, st) => on
      ? `Увімкнути бота 901 для ВСІХ вхідних.\nЛінії компанії: кожен вхідний спершу приймає ШІ-бот 901 (${(st.botOnConfig?.routeId || BOT_ON_DEFAULT.routeId)}), далі — оператор 906 і голосова пошта.\nДіє з наступного дзвінка.`
      : 'Вимкнути бота 901 для ВСІХ вхідних.\nВхідні підуть за сценарієм лінії в Binotel (без бота), як до 02.12. Імена клієнтів у Binotel лишаються.\nДіє з наступного дзвінка.',
    forward: (on) => (on
      ? 'Шлюз 901 переводитиме клієнтів на ваш мобільний.'
      : 'Шлюз 901 переводитиме клієнтів на лінію 906 (настільний телефон і iPhone через посередник), а не на мобільний.\nПоки 906 не зареєстрована в посереднику, шлюз ~10 с пробуватиме з\'єднати й скаже «з\'єднати не вдалося» — тоді краще «Не турбувати».'),
    night: (on, st, gwReads, full) => (on
      ? (full ? 'Увімкнути нічне меню шлюзу 901 для ВСІХ: у неробочий час клієнт може натиснути «1» і дійти до чергового.' : 'Увімкнути нічне меню шлюзу 901 лише для тестових номерів (поки «Испытания» не приймуть T-259).')
      : 'Вимкнути нічне меню шлюзу 901: у неробочий час відповідає лише ШІ.'),
    dnd: (on, st, gwReads) => (on
      ? `Увімкнути «Не турбувати» на настільному телефоні: він не дзвонитиме (iPhone — дзвонитиме).${gwReads ? '\nШлюз 901 не набиратиме ні 906, ні ваш мобільний — ШІ запише питання і передзвін. Уночі — і чергового, якщо черговий — ваш мобільний.' : ''}`
      : `Вимкнути «Не турбувати»: настільний телефон знову дзвонить.${gwReads ? '\nШлюз 901 знову переводить клієнтів на вас.' : ''}`),
  }
  const prepareSwitch = async (body, staff) => {
    const id = strv(body?.id)
    if (!SWITCHES[id]) return { error: 'Невідомий перемикач', code: 'BAD_SWITCH' }
    const on = body?.on === true
    const mac = normMac(body?.mac)
    const st = await switchState(mac)
    const cur = st.list.find((x) => x.id === id)
    if (!cur.available) return { error: `${cur.label}: ${cur.text}`, code: 'UNAVAILABLE', status: 409 }
    if (cur.on === on) return { error: `${cur.label} уже ${on ? 'увімкнено' : 'вимкнено'}`, code: 'SAME' }
    const gwReads = await gatewayRef().get().then((g) => (g.exists && Array.isArray(g.data().readsSwitches) ? g.data().readsSwitches.includes('ownerDnd') : false)).catch(() => false)
    const actionId = newId(16)
    const at = now()
    const summary = SWITCH_TEXT[id](on, st, gwReads, (await loadSettings()).nightMenuFull === true)
    await col(ACTIONS).doc(actionId).set({
      id: actionId, type: 'switch', params: { id, on, mac: mac || null }, summary, mac: mac || null, uid: staff.uid,
      status: 'pending', createdAt: new Date(at).toISOString(), expiresAt: new Date(at + ACTION_TTL_MS).toISOString(),
      result: null, expireAt: new Date(at + 30 * 86400000),
    })
    return { actionId, type: 'switch', summary, expiresAt: new Date(at + ACTION_TTL_MS).toISOString() }
  }
  const switchLogEntry = (staff, id, from, to, mac) => ({
    switch: id, label: SWITCHES[id].label, from, to, by: staff.email || staff.uid, uid: staff.uid, via: 'deskphone', mac: mac || null, at: nowIso(),
  })
  const applySwitch = async (p, staff) => {
    const { id, on, mac } = p || {}
    if (!SWITCHES[id]) return { ok: false, code: 'BAD_SWITCH', text: '⛔ Невідомий перемикач.' }
    const by = `deskphone:${staff.email || staff.uid}`
    if (id === 'bot901') {
      const r = await adminDb.runTransaction(async (tx) => {
        const s = await tx.get(routingRef())
        const doc = s.exists ? s.data() : null
        const st = botState(doc)
        if (!st.available) return { ok: false, code: 'UNAVAILABLE', text: `⛔ ${st.text}` }
        if (st.on === on) return { ok: true, code: 'SAME', text: `ℹ️ Бот 901 уже ${on ? 'увімкнено' : 'вимкнено'}.` }
        let patch
        if (on) {
          const settingsSnap = await tx.get(settingsRef())
          const saved = settingsSnap.exists ? settingsSnap.data().botOnConfig : null
          const cfg = saved && saved.mode && saved.mode !== 'passthrough' ? saved : BOT_ON_DEFAULT
          patch = { scope: 'all', mode: cfg.mode, routeId: cfg.routeId || BOT_ON_DEFAULT.routeId, routeType: cfg.routeType || 'route' }
        } else {
          // Запам'ятати, як було «увімкнено» — щоб «Увімкнути» повернуло той самий сценарій.
          if (st.routing && st.routing.mode !== 'passthrough') tx.set(settingsRef(), { botOnConfig: { ...st.routing, scope: 'all' }, updatedAt: nowIso() }, { merge: true })
          patch = { mode: 'passthrough' }
        }
        tx.set(routingRef(), { ...patch, updatedAt: nowIso(), updatedBy: by }, { merge: true })
        tx.set(col(SWITCH_LOG).doc(), { ...switchLogEntry(staff, id, st.routing, { ...st.routing, ...patch }, mac), to: on })
        return { ok: true, code: 'SWITCHED', text: on ? '✅ Бот 901 увімкнено: усі вхідні — через бота (з наступного дзвінка).' : '✅ Бот 901 вимкнено: вхідні — за сценарієм лінії (з наступного дзвінка).' }
      })
      return r
    }
    const key = SWITCHES[id].gw
    const r = await adminDb.runTransaction(async (tx) => {
      const g = await tx.get(gatewayRef())
      const gw = g.exists ? g.data() || {} : {}
      const reads = Array.isArray(gw.readsSwitches) ? gw.readsSwitches : []
      const sw = gw.switches && typeof gw.switches === 'object' ? gw.switches : {}
      if (id !== 'dnd' && !reads.includes(key)) return { ok: false, code: 'UNAVAILABLE', text: '⛔ Шлюз 901 ще не читає цей перемикач — нічого не змінено.' }
      // Нічне меню — «test» (лише тестовим номерам), поки власник не дозволив усім (system/deskPhone.nightMenuFull після T-259).
      const full = id === 'night' && on ? (await tx.get(settingsRef())).data()?.nightMenuFull === true : false
      const value = key === 'afterHoursMenu' ? (on ? (full ? 'on' : 'test') : 'off') : on
      if (id !== 'dnd' || reads.includes(key)) tx.set(gatewayRef(), { switches: { ...sw, [key]: value }, updatedAt: nowIso(), updatedBy: by }, { merge: true })
      if (id === 'dnd' && mac) tx.set(phoneRef(mac), { dndWanted: on, dndWantedAt: nowIso() }, { merge: true })
      tx.set(col(SWITCH_LOG).doc(), { ...switchLogEntry(staff, id, sw[key] ?? null, value, mac), to: on })
      return { ok: true, code: 'SWITCHED', text: id === 'dnd' ? (on ? '✅ «Не турбувати» увімкнено.' : '✅ «Не турбувати» вимкнено.') : `✅ ${SWITCHES[id].label}: ${on ? 'увімкнено' : 'вимкнено'}.` }
    })
    // DND самого телефона вмикає застосунок командою Action URI (DNDOn/DNDOff) — підказка йому.
    return id === 'dnd' && r.ok ? { ...r, local: on ? 'DNDOn' : 'DNDOff' } : r
  }

  // ---------- нагадування в Telegram і прибирання ----------
  let ticking = false
  const tick = async () => {
    if (ticking) return { skipped: 'busy' }
    ticking = true
    const st = { reminders: 0, sent: 0, failed: 0, staleCalls: 0 }
    try {
      const nowMs = now()
      const snap = await col('botTasks').where('status', '==', 'open').get()
      const due = snap.docs.map((x) => ({ id: x.id, ref: x.ref, ...x.data() }))
        .filter((t) => t.source === 'deskphone' && t.dueAt && msOf(t.dueAt) <= nowMs && t.telegram && t.telegram.state === 'waiting')
      st.reminders = due.length
      for (const t of due.slice(0, 10)) {
        // Захоплення: інший інстанс / тік не надішле те саме.
        const claimed = await adminDb.runTransaction(async (tx) => {
          const s = await tx.get(t.ref)
          const d = s.exists ? s.data() : null
          if (!d || d.status !== 'open' || d.telegram?.state !== 'waiting') return false
          tx.set(t.ref, { telegram: { state: 'sending', at: new Date(nowMs).toISOString() } }, { merge: true })
          return true
        })
        if (!claimed) continue
        let state = 'skipped'
        let error = null
        if (OWNER_CHAT) {
          const r = await telegram.send(OWNER_CHAT, null, reminderText(t, siteUrl))
          state = r.ok ? 'sent' : 'failed'
          error = r.ok ? null : `${r.code} ${r.description}`
        } else {
          error = 'OWNER_TELEGRAM_CHAT_ID not set'
        }
        if (state === 'sent') st.sent += 1
        else st.failed += 1
        await t.ref.set({ telegram: { state, sentAt: state === 'sent' ? nowIso() : null, error } }, { merge: true })
      }
      // Застиглі «поточні» дзвінки — закрити, щоб застосунок не показував вічний дзвінок.
      const ph = await col(PHONES).get()
      for (const x of ph.docs) {
        const c = x.data().current
        if (c && staleCurrent(c, nowMs)) {
          st.staleCalls += 1
          await x.ref.set({ current: { ...c, state: 'ended', outcome: c.outcome || 'lost', endedAt: c.endedAt || new Date(nowMs).toISOString() } }, { merge: true })
        }
      }
    } finally {
      ticking = false
    }
    return st
  }

  const adminOk = (req) => {
    const given = Buffer.from(strv(req.get('x-admin-token')))
    const want = Buffer.from(ADMIN_TOKEN)
    return want.length > 0 && given.length === want.length && crypto.timingSafeEqual(given, want)
  }

  if (app) {
    const phoneLimiter = rateLimit({ name: 'deskphone-dev', windowMs: 60000, max: 240 })
    const appLimiter = rateLimit({ name: 'deskphone-app', windowMs: 60000, max: 120, keyFn: (req) => strv(req.get('authorization')).slice(-24) || clientIp(req) })
    const tokenGate = (req, res, next) => {
      if (!TOKEN) return res.status(503).type('text/plain').send('not configured')
      if (!safeEqual(req.params.token, TOKEN)) return res.status(403).type('text/plain').send('forbidden')
      if (!adminDb) return res.status(503).type('text/plain').send('no db')
      next()
    }

    // Подія з телефона (Action URL). Відповідь — коротким текстом: телефон її не показує.
    app.get('/api/deskphone/e/:token', phoneLimiter, tokenGate, async (req, res) => {
      const ev = parseEvent(req.query, now())
      if (!ev.mac) return res.status(400).type('text/plain').send('bad mac')
      if (!ev.event) return res.status(400).type('text/plain').send('bad event')
      try {
        const r = await handleEvent(ev, { ip: clientIp(req) })
        res.type('text/plain').send(r.key ? 'OK' : 'OK-')
      } catch (e) {
        log(`deskPhone event ${ev.event} ${macShown(ev.mac)}:`, e?.message || e)
        res.status(500).type('text/plain').send('error')
      }
    })

    // Автонастройка: будь-який *.cfg — однаковий вміст; APK — з Cloud Storage. /p/<токен>/<режим>/<файл> — аварійні
    // режими (nolauncher, rollback); system/deskPhone.provisionMode — те саме для звичайної адреси (без участі власника).
    const provision = async (req, res, pathMode) => {
      const file = strv(req.params.file)
      const base = `${/^localhost|^127\./.test(strv(req.get('host'))) ? 'http' : 'https'}://${req.get('host')}`
      if (/^[\w.-]{1,80}\.cfg$/i.test(file)) {
        const mac = normMac(file.replace(/\.cfg$/i, '').replace(/-.*$/, ''))
        if (/-/.test(file)) return res.status(404).type('text/plain').send('not found') // <mac>-local.cfg тощо — не наші
        if (mac) {
          await phoneRef(mac).set({
            mac, lastProvisionAt: nowIso(), lastSeenAt: nowIso(), lastIp: clientIp(req),
          }, { merge: true }).catch((e) => log('deskPhone provision mark:', e?.message || e))
        }
        const settings = await loadSettings()
        const ver = apkVersionOf(settings)
        const apkFile = `runferry-crm${ver ? `-${ver}` : ''}.apk`
        const docMode = PROVISION_MODES.includes(settings.provisionMode) ? settings.provisionMode : 'normal'
        const mode = pathMode || docMode
        res.set('Cache-Control', 'no-store')
        return res.type('text/plain').send(buildProvisionConfig({ base, token: TOKEN, apkFile, appVersion: ver, pmSpecial: PM_SPECIAL, extra: mode === 'rollback' ? '' : strv(settings.provisionExtra), mode, stockLauncher: strv(settings.stockLauncher) }))
      }
      if (/^runferry-crm(-[\d.]+)?\.apk$/.test(file)) {
        if (!deps.getApk) return res.status(404).type('text/plain').send('no apk')
        try {
          const settings = await loadSettings()
          const object = strv(settings.apkObject).trim() || strv(env.DESKPHONE_APK_OBJECT).trim() || DEFAULT_APK_OBJECT
          const apk = await deps.getApk(object)
          if (!apk) return res.status(404).type('text/plain').send('no apk')
          res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="${file}"` })
          if (apk.size) res.set('Content-Length', String(apk.size))
          apk.stream.on('error', (e) => { log('deskPhone apk stream:', e?.message || e); if (!res.headersSent) res.status(502).end(); else res.end() })
          return apk.stream.pipe(res)
        } catch (e) {
          log('deskPhone apk:', e?.message || e)
          return res.status(502).type('text/plain').send('apk error')
        }
      }
      return res.status(404).type('text/plain').send('not found')
    }
    app.get('/api/deskphone/p/:token/:file', phoneLimiter, tokenGate, (req, res) => provision(req, res, null))
    app.get('/api/deskphone/p/:token/:mode/:file', phoneLimiter, tokenGate, (req, res) => {
      const mode = strv(req.params.mode)
      if (!['nolauncher', 'rollback'].includes(mode)) return res.status(404).type('text/plain').send('not found')
      return provision(req, res, mode)
    })

    // Ім'я для Asterisk (посередник лінії 906): text/plain, '' — номер не наш.
    const pbxLimiter = rateLimit({ name: 'deskphone-pbx', windowMs: 60000, max: 120 })
    app.get('/api/deskphone/caller-name', pbxLimiter, async (req, res) => {
      if (!PBX_TOKEN) return res.status(503).type('text/plain').send('')
      const m = strv(req.get('authorization')).match(/^Bearer\s+(\S+)$/i)
      if (!m || !safeEqual(m[1], PBX_TOKEN)) return res.status(403).type('text/plain').send('')
      // Номер — із заголовка X-Caller-Number: тоді в адресі його немає, і журнали (Asterisk при помилці CURL, запити
      // Cloud Run) номера клієнта не бачать. ?number= — для сумісності.
      const rn = remoteNumber(strv(req.get('x-caller-number')).trim() || req.query.number)
      try {
        // Перевід від бота (номер = внутрішня лінія) — клієнт, який зараз іде на стіл (Binotel online-calls).
        const e164 = rn.phone || normPhone(rn.raw) || (rn.internal ? (await resolveTransfer(rn.internal, { retries: 0 }))?.phone || '' : '')
        if (!e164 || !lookupClient) return res.type('text/plain; charset=utf-8').send('')
        const lookup = await lookupClient(e164)
        res.type('text/plain; charset=utf-8').send(callerNameText(quickClient({ e164, lookup, siteUrl, nowMs: now() })))
      } catch (e) {
        log('deskPhone caller-name:', e?.message || e)
        res.type('text/plain; charset=utf-8').send('')
      }
    })

    app.get('/api/deskphone/phones', appLimiter, route(() => phones()))
    app.post('/api/deskphone/home', appLimiter, route((req) => home(req.body)))
    app.post('/api/deskphone/card', appLimiter, route((req) => card(req.body)))
    app.post('/api/deskphone/search', appLimiter, route((req, staff) => search(req.body, staff)))
    app.post('/api/deskphone/summary', appLimiter, route((req) => (deps.summary ? deps.summary.forPhone({ phone: phoneArg(req.body?.phone), atMs: msOf(req.body?.at) || null, force: req.body?.force === true }) : { status: 'off' })))
    app.post('/api/deskphone/note', appLimiter, route((req, staff) => note(req.body, staff)))
    app.post('/api/deskphone/task', appLimiter, route((req) => task(req.body)))
    app.post('/api/deskphone/task/:id/done', appLimiter, route((req, staff) => taskDone(req, staff)))
    app.post('/api/deskphone/prepare', appLimiter, route((req, staff) => prepare(req.body, staff)))
    app.post('/api/deskphone/confirm', appLimiter, route((req, staff) => confirm(req.body, staff)))
    app.post('/api/deskphone/ttn', appLimiter, route((req) => ttn(req.body)))
    app.get('/api/deskphone/meta', appLimiter, route(() => meta()))
    app.post('/api/deskphone/settings', appLimiter, route((req, staff) => saveSettings(req.body, staff)))
    app.post('/api/deskphone/quick', appLimiter, route((req, staff) => quick(req.body, staff)))
    app.get('/api/deskphone/switches', appLimiter, route((req) => switches(req.query)))
    app.post('/api/deskphone/switches/prepare', appLimiter, route((req, staff) => prepareSwitch(req.body, staff)))

    // Cloud Scheduler щохвилини (x-admin-token = PAYMENTS_ADMIN_TOKEN) або власник.
    app.post('/api/deskphone/tick', async (req, res) => {
      if (!adminOk(req) && !(await verifyFirebaseAdmin(req).catch(() => false))) return res.status(403).json({ success: false })
      if (!adminDb) return res.status(503).json({ success: false })
      try {
        res.json({ success: true, data: await tick() })
      } catch (e) {
        log('deskPhone tick:', e?.message || e)
        res.status(500).json({ success: false, error: { code: 'DESKPHONE_TICK', message: strv(e?.message).slice(0, 200) } })
      }
    })
  }

  return { handleEvent, tick, home, card, prepare, confirm, task, note, search, meta, phones, quick, switches, prepareSwitch }
}

export default registerDeskPhone
