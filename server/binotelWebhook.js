// Загальний приймач вебхуків АТС Binotel на runferry-backend (контракт узгоджено з сесією «1С телефонія
// міграція», 2026-10-16). Зараз тут лише API CALL SETTINGS; apiCallCompleted і API PUSH додає та сесія
// в цей самий модуль (шляхи /api/binotel/call-completed і /api/binotel/push).
//
//   POST /api/binotel/call-settings
//     Хто шле: сьогодні — 1С як проксі (Binotel → 1С bot:/binotel → тіло байт-у-байт сюди, заголовок
//     x-binotel-via: 1c; наш JSON 1С повертає Binotel як свій), пізніше — сам Binotel (URL перемкне
//     підтримка Binotel). Авторизація: заголовок x-binotel-token АБО ?k= (Binotel заголовків не задає),
//     значення = env BINOTEL_WEBHOOK_TOKEN (Secret Manager binotel-webhook-token). Немає env → 503,
//     невірний токен → 403.
//     Тіло: application/x-www-form-urlencoded (як шле Binotel; вкладені поля в PHP-нотації a[b][0][c])
//     або JSON. Поля apiCallSettings: requestType, externalNumber, pbxNumber (вхідний) / internalNumber
//     (вихідний), companyID, callType (0 — вхідний, 1 — вихідний).
//     Відповідь: завжди HTTP 200 і JSON — {customerData?, routeData?} або {} («нам нічого сказати» —
//     1С тоді відповідає Binotel по-старому; сам Binotel на {} іде за сценарієм лінії).
//     Критичний шлях — лише Firestore (4 читання паралельно: маршрутизація, заявки, профіль, замовлення корабликів;
//     бюджет LOOKUP_BUDGET_MS), без зовнішніх викликів; запис журналу стартує до відповіді, чекаємо його
//     ≤ JOURNAL_BUDGET_MS (на Cloud Run з троттлінгом CPU фонова запис після res.send ненадійна).
//
// Маршрутизацію перемикає документ Firestore system/binotelRouting (без деплою; див. DEFAULT_ROUTING і
// normalizeRouting): поза scope (за замовчуванням — лише testNumbers) відповідаємо {}, тож реальні клієнти
// живуть на логіці 1С, поки сесія дзвінків не скаже scope:'all'. Порядок для вхідного: персональний override →
// mode ('route' — один сценарій; 'byClient' — S2 «Відкрита заявка» / S1 «Відомий клієнт» / без routeData → S0
// лінії, див. isOpen і clientCategory). Вихідний (callType 1) — ніколи без routeData. Поки працює 1С-проксі,
// персональний Клиенты.Сценарий 1С важливіший за наш routeData (так зроблено у фрагменті 1С).
// Журнал: binotelEvents/{autoId} (kind 'call-settings'; сире тіло, наша відповідь, рішення, затримка),
// expireAt = +180 днів (TTL-політика Firestore). У callEvents (операторська дошка) — лише прапорцем
// mirrorCallEvents і лише вхідні, на які ми відповіли по суті: туди вже пише call.incoming старий
// операторський бот, інакше картки задвоюються.
//
// Пересилання в 1С (bot:/binotel2, власник 2026-12-01). Власник розділив обробку в 1С надвоє: bot:/binotel лише питає
// нас і одразу відповідає Binotel, а реєстрацію дзвінка (документ ВходящийТелефонныйЗвонок, «Звонив …» у Telegram,
// подія старому операторському боту, «Входящий звонок» в історії) робить новий bot:/binotel2 — його викликаємо МИ
// після відповіді, тим самим тілом байт у байт (так 1С більше не тримає Binotel 8–30 с і routeData встигає).
// Лише справжній apiCallSettings (requestType саме такий): вхідні, вихідні, приховані номери — за будь-яких
// enabled/scope/рішення маршрутизації — і лише невелика плоска форма, як шле Binotel (forwardRejectReason).
// Вмикач — system/binotelRouting.forwardTo1C (без деплою; документ читаємо на кожен apiCallSettings, і для прихованого
// номера); документа немає → env BINOTEL_FORWARD_1C ('1'/'true'); документ не прочитався → останній прочитаний у цьому
// інстансі; холодний інстанс без жодного прочитаного — ще до FORWARD_COLD_WAIT_MS чекаємо читання, інакше той самий env.
// Вмикати РАЗОМ із розділенням у 1С: поки bot:/binotel робить усе сам, пересилання задвоїть картки й записи.
// Рішення приймається ДО відповіді: якщо пересилаємо, відповідь несе заголовок X-Runferry-Forward: binotel2 («реєстрацію
// беремо на себе» — обіцянка, не підтвердження), а журнал — forward.status 'pending'; сам виклик 1С — одразу після
// відповіді, обробник чекає його до кінця. Cloud Run зараз без троттлінгу CPU (cpu-throttling: false), тож фонова
// робота не голодує; якщо троттлінг увімкнуть, виклик 1С запізнюватиметься. Зупинка інстансу посеред виклику лишає
// 'pending' назавжди — надійного повтору з журналу поки немає.
// Адреса — ONEC_BINOTEL2_URL, інакше з ONEC_BOT_BASE_URL (…/hs/bot/bot → …/hs/bot/binotel2); Basic — ONEC_BOT_USERNAME/
// ONEC_BOT_PASSWORD (ті самі, що в calls.js). Тайм-аут BINOTEL_FORWARD_TIMEOUT_MS (60 с). Повтор — один, через 3 с, і лише
// коли запит, найімовірніше, не дійшов (502/503 від IIS, немає з'єднання): тайм-аут чи 500 можуть означати, що дзвінок
// уже зареєстровано, повтор задвоїв би (1С може відсіяти повтор за X-Runferry-Event-Id — він той самий). Одночасних
// викликів ≤ FORWARD_MAX_INFLIGHT. Захист від петлі — FORWARD_LOOP_*. Перевірки curl-ом — із заголовком
// X-Runferry-No-Forward: 1. Результат — у журналі: binotelEvents.forward {status, toggle, reason?, httpStatus, ms,
// attempts, error, reply, at}.
//
// Журнал дзвінків у Telegram-групу (2026-12-02, callFeed.js, §41): після відповіді кличемо deps.onCallSettings з тим, що вже
// знайшли (клієнт, рішення, id запису журналу) — повідомлення «дзвонить». Відповідь і маршрут від цього не залежать.
import express from 'express'
import { timingSafeEqual, createHash } from 'node:crypto'
import { normPhone } from './phone.js'

const nowIso = () => new Date().toISOString()
const LOOKUP_BUDGET_MS = Number(process.env.BINOTEL_LOOKUP_BUDGET_MS || 1200) // 1С чекає нас ≤ 2 с
// Журнал пишемо ДО відповіді, але чекаємо його не довше цього: після res.send інстансу Cloud Run з троттлінгом CPU
// (економія з 2026-10-14) майже не дають процесора, фонова запис могла б загубитися. Не встиг — відповідаємо однаково.
const JOURNAL_BUDGET_MS = Number(process.env.BINOTEL_JOURNAL_BUDGET_MS || 300)
const RAW_MAX_STORE = 8 * 1024 // скільки сирого тіла кладемо в журнал
const JOURNAL_TTL_DAYS = 180
const SR_SCAN_LIMIT = 100 // заявок одного телефону (у найактивнішого номера вже 24; без orderBy — беремо з запасом)
const ORDER_SCAN_LIMIT = 10 // замовлень корабликів одного телефону
export const NAME_MAX = 43 // Binotel: довше обрізає плагін/телефон
export const DESC_MAX = 70

// Підписи для картки дзвінка (укр.) — дзеркало src/types/serviceRequest.ts
const STAGE_UK = {
  received: 'Отримано', diagnosed: 'Діагностовано', waiting_parts: 'Чекаємо запчастини',
  repaired: 'Відремонтовано', packed: 'Запаковано', shipped: 'Відправлено', handed_over: 'Видано клієнту',
}
const STATUS_UK = {
  new: 'Нова', diagnostics: 'Діагностика', offered: 'Запропоновано', approved: 'Погоджено',
  in_work: 'В роботі', done: 'Виконано', cancelled: 'Скасовано',
}

// ---------- розбір тіла ----------

// Вкладені form-поля як у qs/PHP: a[b][0][c]=v → {a:{b:[{c:v}]}}. Обмеження проти зловмисного тіла (ревʼю 2026-10-16):
// ≤ MAX_FORM_PARTS пар (як parameterLimit у qs), глибина ≤ 6, індекси й довжина масивів ≤ 200, «a[]» лише для масивів
// (на об'єкті порожній ключ коштував би Object.keys на кожну пару — квадратичний розбір), ключі
// __proto__/constructor/prototype відкидаються, наявність ключа — лише власна (успадкований toString тощо не рахується).
// Повтор простого ключа → масив значень.
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_FORM_PARTS = 1000
const MAX_ARRAY = 200
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const decode = (s) => {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')) } catch { return s }
}
export function parseNestedForm(raw) {
  const out = {}
  if (!raw) return out
  for (const part of String(raw).split('&', MAX_FORM_PARTS)) {
    if (!part) continue
    const eq = part.indexOf('=')
    const key = decode(eq === -1 ? part : part.slice(0, eq))
    const val = eq === -1 ? '' : decode(part.slice(eq + 1))
    const m = /^([^[\]]+)((?:\[[^[\]]*\])*)$/.exec(key)
    const path = m ? [m[1], ...[...m[2].matchAll(/\[([^[\]]*)\]/g)].map((x) => x[1])] : [key]
    if (path.length > 7 || path.some((k) => BAD_KEYS.has(k))) continue
    let node = out
    for (let i = 0; i < path.length; i++) {
      let k = path[i]
      const last = i === path.length - 1
      if (k === '') {
        if (!Array.isArray(node)) break // a[]= лише в масив
        k = node.length
      }
      if (Array.isArray(node) && (!/^\d+$/.test(String(k)) || Number(k) >= MAX_ARRAY)) break
      const cur = own(node, k) ? node[k] : undefined
      if (last) {
        if (cur === undefined) node[k] = val
        else if (Array.isArray(cur)) { if (cur.length < MAX_ARRAY) cur.push(val) }
        else if (typeof cur !== 'object' || cur === null) node[k] = [cur, val]
      } else {
        if (cur === undefined || cur === null || typeof cur !== 'object') node[k] = /^\d+$/.test(path[i + 1]) || path[i + 1] === '' ? [] : {}
        node = node[k]
      }
    }
  }
  return out
}

// Значення поля АТС як рядок: лише рядок або скінченне число; об'єкти/масиви (externalNumber[toString]=1 тощо) → ''.
// Інакше String(obj) у normPhone кидав би TypeError і (поза try) валив процес.
export const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')

// Сире тіло → об'єкт. JSON — за Content-Type або якщо тіло починається з «{»; інакше form-urlencoded.
export function parseBinotelBody(rawBuf, contentType = '') {
  const raw = Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8') : typeof rawBuf === 'string' ? rawBuf : '' // без тіла body-parser лишає {}
  const trimmed = raw.trim()
  const looksJson = /json/i.test(contentType) || trimmed.startsWith('{')
  if (looksJson) {
    try {
      const j = JSON.parse(trimmed || '{}')
      return { raw, format: 'json', data: j && typeof j === 'object' && !Array.isArray(j) ? j : {} }
    } catch { /* не JSON — пробуємо як форму */ }
  }
  return { raw, format: 'form', data: parseNestedForm(trimmed) }
}

// ---------- документ system/binotelRouting ----------

export const DEFAULT_ROUTING = {
  enabled: true, // false → завжди {} (повністю логіка 1С)
  scope: 'test', // 'test' — відповідаємо лише номерам з testNumbers; 'all' — усім
  testNumbers: [],
  // Білий список ліній Runferry (pbxNumber вхідного). Решта ліній АТС → {} 'bypass-line': інакше наш routeData перебив
  // би сценарій чужої лінії. [] у документі — без фільтра. 0679468531 (колишня лінія Camarad, ≈ чверть вхідних) — теж
  // Runferry: слово власника 2026-12-02 «сайта Camarad уже давно нету и все входящие обрабатывает ранферри».
  lines: ['+380679278039', '+380443338049', '+380679468531'],
  // 'passthrough' — routeData не віддаємо (сценарій лінії); 'route' — routeId; 'byClient' — сценарій за категорією
  // клієнта з categoryRoutes (схема сесії «Голосові заглушки для сценаріїв Binotel», 2026-10-16)
  mode: 'passthrough',
  routeId: null,
  routeType: 'route', // або 'routeWithTime' (ID у двох списках Binotel можуть збігатися)
  overrides: {}, // {телефон: routeId | {id, type} | 0} — діє за будь-якого mode; 0/null → без routeData
  // mode 'byClient': {openRequest: S2, knownClient: S1, unknown: —} — routeId | {id, type}; тип за замовчуванням
  // routeWithTime (робочий час рахує Binotel); категорії немає або id порожній → без routeData (сценарій лінії S0)
  categoryRoutes: {},
  // Пороги «незакритої» заявки (днів від останньої справжньої дії) — див. isOpen. 180 — страховка: на 2026-10-16
  // усі 17 заявок з відкритим статусом молодші (найстарша жива in_work — 65 днів), 60 відрізало б її.
  openMaxAgeDays: 180,
  doneGraceDays: 14, // днів ПІСЛЯ отримання кораблика клієнтом (правило власника 2026-10-17)
  transitMaxDays: 21, // відправлено, а отримання невідоме: ≈ до 7 днів доставки + 14 днів після отримання
  awaitingMaxDays: 90, // кораблик ще не в нас (чекаємо посилку або що клієнт привезе сам): страховка від забутих заявок
  sendCustomerData: true,
  assignedToEmployeeNumber: null, // 1С зараз завжди шле 906
  mirrorCallEvents: false,
  // Пересилати apiCallSettings у 1С bot:/binotel2 (реєстрація дзвінка в 1С) — див. «Пересилання в 1С» вгорі файлу.
  // Діє незалежно від enabled/scope/mode. Документа немає → env BINOTEL_FORWARD_1C.
  forwardTo1C: false,
}

const posInt = (v) => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}
const routeTypeOf = (t) => (t === 'routeWithTime' ? 'routeWithTime' : 'route')
// Запис маршруту: число або {id|routeId, type|routeType}; тип за замовчуванням — defaultType.
const routeEntry = (v, defaultType) => (v && typeof v === 'object'
  ? { id: posInt(v.id ?? v.routeId), type: routeTypeOf(v.type ?? v.routeType ?? defaultType) }
  : { id: posInt(v), type: routeTypeOf(defaultType) })
export const CATEGORIES = ['openRequest', 'knownClient', 'unknown']

export function normalizeRouting(doc) {
  const d = doc && typeof doc === 'object' ? doc : null
  if (!d) return { ...DEFAULT_ROUTING, enabled: false, missing: true }
  const testNumbers = (Array.isArray(d.testNumbers) ? d.testNumbers : []).map(normPhone).filter(Boolean)
  const overrides = {}
  const src = d.overrides && typeof d.overrides === 'object' ? d.overrides : d.override && typeof d.override === 'object' ? d.override : {}
  for (const [k, v] of Object.entries(src)) {
    const p = normPhone(k)
    if (!p) continue
    // force: true — наш routeData важливіший за Клиенты.Сценарий 1С (заголовок X-Runferry-Route-Priority: override)
    overrides[p] = { ...routeEntry(v, d.routeType), ...(v && typeof v === 'object' && v.force === true ? { force: true } : {}) }
  }
  const categoryRoutes = {}
  const cr = d.categoryRoutes && typeof d.categoryRoutes === 'object' ? d.categoryRoutes : {}
  for (const c of CATEGORIES) if (cr[c] != null) categoryRoutes[c] = routeEntry(cr[c], 'routeWithTime')
  // Синонім у термінах сценаріїв Binotel (S2 «Відкрита заявка», S1 «Відомий клієнт»); categoryRoutes важливіший.
  const sc = d.scenarioIds && typeof d.scenarioIds === 'object' ? d.scenarioIds : {}
  if (categoryRoutes.openRequest == null && sc.S2 != null) categoryRoutes.openRequest = routeEntry(sc.S2, 'routeWithTime')
  if (categoryRoutes.knownClient == null && sc.S1 != null) categoryRoutes.knownClient = routeEntry(sc.S1, 'routeWithTime')
  const days = (v, def) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : def)
  const assigned = d.assignedToEmployeeNumber == null ? '' : String(d.assignedToEmployeeNumber).trim()
  // lines: [] — свідомо без фільтра; непорожній масив без жодного валідного номера (опечатка, «a, b» одним рядком)
  // — НЕ вимикає фільтр, а лишає типовий список (інакше чужа лінія отримала б наш routeData).
  let lines = DEFAULT_ROUTING.lines
  if (Array.isArray(d.lines)) {
    const parsed = d.lines.flatMap((x) => str(x).split(/[,;]/)).map((x) => normPhone(x)).filter(Boolean)
    lines = d.lines.length === 0 ? [] : parsed.length ? parsed : DEFAULT_ROUTING.lines
  }
  return {
    enabled: d.enabled !== false,
    scope: d.scope === 'all' ? 'all' : 'test',
    testNumbers,
    lines,
    mode: d.mode === 'route' || d.mode === 'byClient' ? d.mode : 'passthrough',
    routeId: posInt(d.routeId),
    routeType: routeTypeOf(d.routeType),
    overrides,
    categoryRoutes,
    openMaxAgeDays: days(d.openMaxAgeDays, DEFAULT_ROUTING.openMaxAgeDays),
    doneGraceDays: days(d.doneGraceDays, DEFAULT_ROUTING.doneGraceDays),
    transitMaxDays: days(d.transitMaxDays, DEFAULT_ROUTING.transitMaxDays),
    awaitingMaxDays: days(d.awaitingMaxDays, DEFAULT_ROUTING.awaitingMaxDays),
    sendCustomerData: d.sendCustomerData !== false,
    assignedToEmployeeNumber: assigned === '' ? null : /^\d+$/.test(assigned) ? Number(assigned) : assigned, // числом, як шле 1С
    mirrorCallEvents: d.mirrorCallEvents === true,
    forwardTo1C: d.forwardTo1C === true,
  }
}

// ---------- відповідь ----------

export const clip = (s, max) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + '…'
}
const nationalPretty = (e164) => {
  const d = String(e164 || '').replace(/\D/g, '').slice(-9) // 671234567
  return d.length === 9 ? `0${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 7)} ${d.slice(7)}` : ''
}
const numberOf = (sr) => String(sr?.onec?.number || '').replace(/^0+/, '')
const ddmmyyyy = (iso) => {
  const t = Date.parse(iso || '')
  if (!Number.isFinite(t)) return ''
  const d = new Date(t)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`
}
// Дата за Києвом «ДД.ММ», з роком, якщо не поточний (дата отримання з 1С — за Києвом; UTC-день зсунув би нічні).
const KYIV_DATE = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric' })
const kyivDayMonth = (iso, nowMs = Date.now()) => {
  const t = Date.parse(iso || '')
  if (!Number.isFinite(t)) return ''
  const [dd, mm, yyyy] = KYIV_DATE.format(new Date(t)).split('.')
  const curYear = KYIV_DATE.format(new Date(nowMs)).split('.')[2]
  return yyyy === curYear ? `${dd}.${mm}` : `${dd}.${mm}.${yyyy}`
}
// Ім'я, схоже на номер телефону (в імпорті продажів трапляється), іменем не вважаємо.
const realName = (s) => (s && String(s).replace(/\D/g, '').length < 7 ? String(s) : '')

// ---------- клієнт: заявки, покупки, категорія ----------

const DAY_MS = 86400 * 1000
// Записи stageHistory, які пишуться автоматично з часом прогону, а не події: синхронізація 1С і бекфіл.
// np-ttn (рух посилки Новою Поштою) — справжня подія, її рахуємо.
const AUTO_STAGE_BY = new Set(['1c-sync', 'backfill'])
// Виняток: перехід у 'shipped' від 1c-sync (НЕ перший запис історії) — справжня подія. Щоденна синхронізація пише його,
// коли в 1С з'являється нова зворотна ТТН (onecSync.js, rtKnown), а np-ttn тоді вже нічого не додає. Перший запис
// 'shipped' ставлять масові прогони старим ремонтам — його не рахуємо. На 2026-10-16 таких записів 1c-sync немає.
const isRealStageEvent = (h, i) => !!h && (!AUTO_STAGE_BY.has(h.by) || (h.by === '1c-sync' && h.stage === 'shipped' && i > 0))
const msOf = (iso) => {
  const t = Date.parse(iso || '')
  return Number.isFinite(t) ? t : 0
}
// Остання справжня дія по заявці. updatedAt НЕ беремо: масові прогони синхронізації 1С (2026-09-21, 10-06, 10-13,
// 10-14) і бекфіл оновили його майже всім заявкам. createdAt у заявок з 1С = дата документа 1С (parse1cDate).
// doneAt / statusChangedAt / paidAt — якщо колись їх почнуть ставити записувачі статусу (зараз payments.js,
// estimateEngine і хаб час завершення не пишуть, тож doneGraceDays рахується від останньої дії людини).
export const lastActivityMs = (sr) => Math.max(
  msOf(sr?.createdAt),
  msOf(sr?.diagnostics?.at),
  msOf(sr?.doneAt),
  msOf(sr?.statusChangedAt),
  msOf(sr?.paidAt),
  ...(Array.isArray(sr?.stageHistory) ? sr.stageHistory : []).filter(isRealStageEvent).map((h) => msOf(h.at)),
)
// Заявка відкрита, доки клієнт не отримав кораблик, і ще doneGraceDays (14) днів після отримання (правило власника
// 2026-10-17, runferry-briefs/telephony/ai-first-discussion-join-2026-10-17.md, розділ 12, п. 4). Скасована — ніколи.
//   1. Отримання відоме (returnDelivery.deliveredAt — перше «Відправлення отримано» останньої посилки з історії НП у
//      1С, кладе синхронізація) → відкрита ≤ doneGraceDays після нього.
//   2. Відправлено, отримання невідоме → відкрита ≤ transitMaxDays (21 ≈ доставка + 14 днів) від найпізнішої
//      відправки: returnDelivery.shippedAt, справжній запис 'shipped' (np-ttn, людина, перехід 1c-sync), інакше
//      остання дія.
//   3. Виконана, а про відправку нічого (оплата/хаб без ТТН, самовивіз, старий імпорт 1С) → ≤ transitMaxDays від
//      завершення (doneAt / paidAt / statusChangedAt, інакше остання дія) — наближення з брифу власника.
//   4. Інакше кораблик у нас → ≤ openMaxAgeDays (180) від останньої дії — страховка від покинутих ремонтів з 1С.
// Коли фаз кілька, перемагає найпізніша: відправка, повернення в роботу (гарантія, етап після завершення) чи
// завершення. returnDelivery НЕ беремо, якщо після нього є нова відправка порталом/людиною або повернення в роботу.
// Записи 1c-sync 'shipped' доставку не перекривають: це той самий сигнал із тієї ж 1С, записаний часом прогону.
// Номер ТТН заявки з returnDelivery не звіряємо: returnTtn у заявці пишеться лише раз і застаріває, коли 1С
// відправляє повторно з новим номером (ревʼю 2026-10-17).
const stageEvents = (sr) => (Array.isArray(sr?.stageHistory) ? sr.stageHistory : []).filter(isRealStageEvent)
// Етапи, коли кораблик пішов від нас: відправлено або видано клієнту ('handed_over', відмітка людини з 2026-10-18).
const LEFT_US = new Set(['shipped', 'handed_over'])
const shippedEventMs = (sr, skip1c = false) => Math.max(0, ...stageEvents(sr)
  .filter((h) => h.stage === 'shipped' && !(skip1c && h.by === '1c-sync')).map((h) => msOf(h.at)))
// Робота з корабликом (він у нас): справжній етап, крім 'shipped'/'handed_over', діагностика, зміна статусу не на 'done'.
const reopenEventMs = (sr) => Math.max(0, ...stageEvents(sr).filter((h) => !LEFT_US.has(h.stage)).map((h) => msOf(h.at)),
  msOf(sr?.diagnostics?.at), sr?.status !== 'done' ? msOf(sr?.statusChangedAt) : 0)
// Кораблик повернули до нас (гарантія тощо): останній справжній 'received' новіший за завершення (doneAt/paidAt), за
// будь-який запис 'shipped' в історії (навіть 1c-sync/backfill — верхня межа відправки старого імпорту) або за
// справжній робочий етап перед ним. Перший 'received' звичайного ремонту (до нього нічого) — не повернення.
const boatReceivedBack = (sr) => {
  const evs = stageEvents(sr)
  const rAt = Math.max(0, ...evs.filter((h) => h.stage === 'received').map((h) => msOf(h.at)))
  if (!rAt) return false
  const anyShipped = (Array.isArray(sr?.stageHistory) ? sr.stageHistory : []).some((h) => h && LEFT_US.has(h.stage) && msOf(h.at) && msOf(h.at) < rAt)
  const workBefore = evs.some((h) => !LEFT_US.has(h.stage) && h.stage !== 'received' && msOf(h.at) < rAt)
  const doneMs = Math.max(msOf(sr?.doneAt), msOf(sr?.paidAt))
  // Старий імпорт 'done' без часу завершення: будь-який справжній 'received' — уже після нього (п'яте коло ревʼю).
  const legacyDone = sr?.status === 'done' && doneMs === 0
  return (doneMs > 0 && rAt > doneMs) || legacyDone || anyShipped || workBefore
}
// Верхня межа часу відправки, коли справжньої дати немає: найпізніший запис 'shipped' в історії будь-якого походження
// (1c-sync, backfill пишуть його тоді, коли відправку вже видно).
const shippedBoundMs = (sr) => Math.max(0, ...(Array.isArray(sr?.stageHistory) ? sr.stageHistory : [])
  .filter((h) => h && h.stage === 'shipped').map((h) => msOf(h.at)))
const normTtnDigits = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d && d !== '0' ? d : '' }
// Посилки запчастин/купівлі (npScenario parts/purchase) — не повернення кораблика.
const boatShipStage = (sr) => sr?.stage === 'shipped' && !['parts', 'purchase'].includes(sr?.npScenario)
// «Видано клієнту» людиною (хаб, застосунок): кораблик у клієнта з цього моменту, як підтверджене отримання. Не
// враховується, якщо потім кораблик повернули в роботу (гарантія) або відправили знову.
export function handedOverMs(sr) {
  const h = Math.max(0, ...stageEvents(sr).filter((e) => e.stage === 'handed_over').map((e) => msOf(e.at)))
  if (!h) return 0
  return reopenEventMs(sr) > h || shippedEventMs(sr) > h ? 0 : h
}
export function currentDelivery(sr) {
  const rd = sr?.returnDelivery
  if (!rd || typeof rd !== 'object') return null
  const anchor = msOf(rd.deliveredAt) || msOf(rd.shippedAt)
  if (!anchor) return null
  if (shippedEventMs(sr, true) > anchor || reopenEventMs(sr) > anchor) return null
  return rd
}
// Третє джерело отримання — пряме опитування НП (returnTracking.js → npDelivery): для зворотних ТТН, яких 1С не знає
// (створені порталом чи застосунком; у 1С номер майже завжди 0) і після вимкнення 1С. Лише для поточної returnTtn і
// якщо після отримання не було нової відправки чи повернення в роботу — як у currentDelivery. Запис 'shipped' ТІЄЇ Ж
// посилки (note «ТТН <№>», так пишуть застосунок і np-ttn) не перекриває: номер часто вносять пізніше, ніж посилка
// пішла, іноді вже після отримання (сесія «Обратная доставка в приложении сервиса», 2026-10-18).
export function npDeliveredMs(sr) {
  const nd = sr?.npDelivery
  const at = msOf(nd?.deliveredAt)
  const ttn = normTtnDigits(nd?.ttn)
  if (!at || !ttn || ttn !== normTtnDigits(sr.returnTtn)) return 0
  const otherShipMs = Math.max(0, ...stageEvents(sr)
    .filter((h) => h.stage === 'shipped' && h.by !== '1c-sync' && normTtnDigits(h.note) !== ttn).map((h) => msOf(h.at)))
  if (otherShipMs > at || reopenEventMs(sr) > at) return 0
  return at
}
// Кораблик уже потрапляв до нас: є етап або історія етапів (будь-якого походження, і 1c-sync), вхідна посилка
// отримана (incomingDelivery.arrivedAt), або вже щось відправляли клієнту.
export const boatArrived = (sr) => !!sr?.stage || (Array.isArray(sr?.stageHistory) && sr.stageHistory.length > 0)
  || !!msOf(sr?.incomingDelivery?.arrivedAt) || !!normTtnDigits(sr?.returnTtn) || !!sr?.returnDelivery
export function isOpen(sr, nowMs, cfg = DEFAULT_ROUTING) {
  if (!sr || sr.status === 'cancelled') return false
  const days = (t) => (nowMs - t) / DAY_MS
  // 0. Кораблик ще не в нас (власник 2026-10-18): з ТТН — відкрита, поки посилка жива («Номер не знайдено» або
  //    видалена — клієнт не відправив → закрита); без ТТН — клієнт привезе сам, відкрита до ручної відмітки
  //    «Отримано». В обох випадках страховка awaitingMaxDays (90) від останньої дії.
  if (sr.status !== 'done' && !boatArrived(sr)) {
    if (sr.incomingDelivery?.notFound) return false
    return days(lastActivityMs(sr)) <= cfg.awaitingMaxDays
  }
  const rd = currentDelivery(sr)
  // Отримання: перше «отримано» останньої посилки з 1С, пряме опитування НП або відмітка «Видано клієнту» — що пізніше.
  const deliveredMs = Math.max(msOf(rd?.deliveredAt), npDeliveredMs(sr), handedOverMs(sr))
  if (deliveredMs) return days(deliveredMs) <= cfg.doneGraceDays
  const reopenMs = reopenEventMs(sr)
  // Дата відправки — і з перекритої доставки: вона відома, просто старша за подальшу роботу (четверте коло ревʼю).
  const shipMs = Math.max(msOf(sr.returnDelivery?.shippedAt), msOf(rd?.shippedAt), shippedEventMs(sr))
  const shipped = !!rd || boatShipStage(sr) || (!!normTtnDigits(sr.returnTtn) && sr.status === 'done')
  if (shipped) {
    // Дата відправки відома і новіша за роботу з корабликом → у дорозі.
    if (shipMs > 0 && shipMs >= reopenMs) return days(shipMs) <= cfg.transitMaxDays
    // Дата невідома (returnTtn без запису 'shipped'): у дорозі від останньої дії, якщо тільки кораблик не повернули
    // до нас (тоді він знову в нас; ревʼю 2026-10-17, третє й четверте коло).
    if (shipMs === 0) {
      const bound = shippedBoundMs(sr)
      const back = boatReceivedBack(sr) || (bound > 0 && reopenMs > bound)
      if (!back) return days(lastActivityMs(sr)) <= cfg.transitMaxDays
    }
  }
  if (sr.status === 'done') {
    const doneMs = Math.max(msOf(sr.doneAt), msOf(sr.paidAt), msOf(sr.statusChangedAt))
    // Після завершення (або старого імпорту без часу) кораблик повернули в роботу — він у нас.
    if (reopenMs > doneMs) return days(lastActivityMs(sr)) <= cfg.openMaxAgeDays
    return days(doneMs || lastActivityMs(sr)) <= cfg.transitMaxDays
  }
  return days(lastActivityMs(sr)) <= cfg.openMaxAgeDays
}
// Справжня історія з клієнтом: будь-яка заявка, крім скасованої без жодної ТТН; або купівля кораблика (не лід і не
// скасоване замовлення). Самого clientProfiles НЕ досить: профіль створюється автоматично з будь-якої форми чи чату.
// returnTtn буває й накладною купівлі/запчастин (npScenario purchase/parts), а не поверненням — для «справжньої
// історії» це однаково: щось фізично їхало цьому клієнту.
const isHistory = (sr) => !!sr && !(sr.status === 'cancelled' && !sr.waybillNumber && !sr.returnTtn)
const isPurchase = (o) => !!o && !['lead', 'cancelled'].includes(o.status)
// Дата купівлі — лише soldAt: у імпорту продажів 18.07 createdAt = дата імпорту, а не продажу. createdAt — тільки
// для порядку, коли soldAt немає.
const purchaseTs = (o) => msOf(o.soldAt) || msOf(o.createdAt)

// Головна заявка: спершу незакриті, серед них — з найсвіжішою дією; інакше найсвіжіша будь-яка.
export function pickRequests(list, nowMs = Date.now(), cfg = DEFAULT_ROUTING) {
  const arr = (list || []).filter(Boolean)
  const byActivity = (a, b) => lastActivityMs(b) - lastActivityMs(a)
  const open = arr.filter((x) => isOpen(x, nowMs, cfg)).sort(byActivity)
  const rest = arr.filter((x) => !isOpen(x, nowMs, cfg)).sort(byActivity)
  return { main: open[0] || rest[0] || null, mainOpen: open.length > 0, openCount: open.length, total: arr.length }
}

// Категорія клієнта для mode 'byClient': незакрита заявка → openRequest (S2); справжня історія → knownClient (S1);
// інакше unknown (сценарій лінії S0). Картки, які 1С створює на кожен дзвінок, сюди не потрапляють — у нашій базі
// їх немає. Пошук не встиг → null (маршрут не віддаємо).
export function clientCategory(lookup, nowMs = Date.now(), cfg = DEFAULT_ROUTING) {
  if (!lookup) return null
  const reqs = (lookup.requests || []).filter(Boolean)
  if (reqs.some((x) => isOpen(x, nowMs, cfg))) return 'openRequest'
  if (reqs.some(isHistory) || (lookup.orders || []).some(isPurchase)) return 'knownClient'
  return 'unknown'
}

export function buildCustomerData({ phone, requests, orders, profile, siteUrl, assignedToEmployeeNumber, nowMs = Date.now(), cfg = DEFAULT_ROUTING }) {
  const { main, mainOpen, openCount, total } = pickRequests(requests, nowMs, cfg)
  const purchase = (orders || []).filter(isPurchase).sort((a, b) => purchaseTs(b) - purchaseTs(a))[0] || null
  const name = clip(realName(main?.clientName) || realName(profile?.name) || realName(purchase?.clientName) || nationalPretty(phone) || 'Невідомий номер', NAME_MAX)
  const base = String(siteUrl || 'https://my.runferry.com').replace(/\/+$/, '')
  let description
  let linkToCrmUrl = `${base}/service-requests`
  let linkToCrmTitle = 'Заявки'
  if (main) {
    const no = numberOf(main)
    const head = `${mainOpen ? 'Ремонт' : 'Останній ремонт'}${no ? ` №${no}` : ''}`
    // Закритий ремонт показуємо статусом («Виконано»/«Скасовано»), а не етапом: синхронізація 1С поставила
    // 'received' сотням виконаних ремонтів, і «Отримано» читалося б як «кораблик у нас». Виняток — «Відправлено».
    const alive = main.status !== 'cancelled'
    const deliveredMs = alive ? Math.max(msOf(currentDelivery(main)?.deliveredAt), npDeliveredMs(main)) : 0
    const handedMs = alive ? handedOverMs(main) : 0
    const awaiting = alive && main.status !== 'done' && !boatArrived(main)
    const state = awaiting && mainOpen
      ? normTtnDigits(main.waybillNumber) ? 'Чекаємо посилку' : 'Чекаємо кораблик (привезе сам)'
      : handedMs && handedMs >= deliveredMs
      ? `Видано клієнту ${kyivDayMonth(new Date(handedMs).toISOString(), nowMs)}`
      : deliveredMs
        ? `Клієнт отримав ${kyivDayMonth(new Date(deliveredMs).toISOString(), nowMs)}`
        : mainOpen
          ? STAGE_UK[main.stage] || STATUS_UK[main.status] || ''
          : LEFT_US.has(main.stage) && alive ? STAGE_UK[main.stage] : STATUS_UK[main.status] || ''
    const more = openCount > 1 ? ` (+${openCount - 1})` : ''
    const parts = [head + more, state, main.boat, main.complaint].filter(Boolean)
    description = clip(parts.join(' · '), DESC_MAX)
    linkToCrmUrl = `${base}/service-request/${encodeURIComponent(main.id)}`
    linkToCrmTitle = clip(`Заявка${no ? ` №${no}` : ''}${total > 1 ? ` (усього ${total})` : ''}`, DESC_MAX)
  } else if (purchase) {
    const date = ddmmyyyy(purchase.soldAt)
    description = clip(`Купив кораблик${date ? ` ${date}` : ''}, ремонтів у базі немає`, DESC_MAX)
    if (purchase.id) {
      linkToCrmUrl = `${base}/boat-orders/${encodeURIComponent(purchase.id)}`
      linkToCrmTitle = 'Замовлення кораблика'
    }
  } else {
    // База порталу бачить лише з 2025-06: «новий» номер може бути давнім власником — тому «немає в базі».
    description = profile ? 'Звертався, заявок у базі немає' : 'Немає в базі порталу'
  }
  const cd = { name, description, linkToCrmUrl, linkToCrmTitle }
  if (assignedToEmployeeNumber) cd.assignedToEmployeeNumber = assignedToEmployeeNumber
  return cd
}

// Рішення: що відповісти на apiCallSettings. Повертає {response, decision, routeId, category}.
export function decideCallSettings({ fields, routing, lookup, siteUrl, nowMs = Date.now() }) {
  const phone = normPhone(str(fields.externalNumber))
  const requestType = str(fields.requestType)
  if (requestType && requestType !== 'apiCallSettings') return { response: {}, decision: 'not-call-settings' }
  if (!phone) return { response: {}, decision: 'no-phone' }
  if (!routing || !routing.enabled) return { response: {}, decision: routing?.missing ? 'no-routing-doc' : 'disabled' }
  const incoming = str(fields.callType).trim() !== '1'
  // Чужа лінія АТС (не з білого списку) — нічого не відповідаємо, навіть customerData.
  if (incoming && routing.lines.length && !routing.lines.includes(normPhone(str(fields.pbxNumber)))) return { response: {}, decision: 'bypass-line' }
  if (routing.scope === 'test' && !routing.testNumbers.includes(phone)) return { response: {}, decision: 'out-of-scope' }
  const response = {}
  if (routing.sendCustomerData && lookup) {
    response.customerData = buildCustomerData({
      phone, requests: lookup.requests, orders: lookup.orders, profile: lookup.profile, siteUrl,
      assignedToEmployeeNumber: routing.assignedToEmployeeNumber, nowMs, cfg: routing,
    })
  }
  let routeId = null
  let category = null
  // Пріоритет нашого routeData над Клиенты.Сценарий 1С: відповідь несе заголовок X-Runferry-Route-Priority, фрагмент 1С
  // тоді не підміняє маршрут своїм. Значення: 'override' (ручний виняток з force), 'discussion' (режим обговорення,
  // runferry-briefs/telephony/discussion-mode-2026-10-16.md, розділ 5.6 — його додасть сесія «Режим обговорення»).
  let priority = null
  let routeType = routing.routeType
  let decision = incoming ? 'passthrough' : 'outgoing'
  if (incoming) {
    const ov = routing.overrides[phone]
    if (ov) {
      routeId = ov.id
      routeType = ov.type
      decision = routeId ? 'override' : 'override-none'
      if (routeId && ov.force) priority = 'override'
    } else if (routing.mode === 'route' && routing.routeId) {
      routeId = routing.routeId
      decision = 'route'
    } else if (routing.mode === 'byClient') {
      category = clientCategory(lookup, nowMs, routing)
      const entry = category ? routing.categoryRoutes[category] : null
      if (entry?.id) {
        routeId = entry.id
        routeType = entry.type
      }
      decision = `byClient:${category || 'no-lookup'}${entry?.id ? '' : '-none'}`
    }
  }
  if (routeId) response.routeData = { type: routeType, id: routeId }
  if (!lookup && routing.sendCustomerData) decision += '+lookup-timeout'
  return { response, decision, routeId, category, ...(priority && response.routeData ? { priority } : {}) }
}

// ---------- пересилання в 1С bot:/binotel2 ----------

// 1С реєструє дзвінок 8–30 с; чекаємо з запасом, але не вічно (обробник уже відповів, це лише фонова робота).
// Ціле число мс; «60s», «0» тощо → 60 с (NaN обривав би кожне пересилання за мілісекунди — ревʼю 2026-12-01).
const FORWARD_TIMEOUT_MS = posInt(process.env.BINOTEL_FORWARD_TIMEOUT_MS) ?? 60000
const FORWARD_RETRY_DELAY_MS = 3000
// Захист від петлі (якщо bot:/binotel2 колись сам покличе нас тим самим тілом; у apiCallSettings немає id дзвінка, тож
// ключ — саме тіло): те саме тіло частіше ніж раз на 5 с — 'skipped-duplicate'; більше 3 разів за 3 хв — 'skipped-loop'
// (повільна петля, якщо 1С кличе нас наприкінці своєї обробки). На журналі 2026-10-16…12-01 (239 справжніх вхідних і
// вихідних через 1С, без тестових номерів) перше правило не зачепило б жодного дзвінка, друге — один.
const FORWARD_LOOP_WINDOW_MS = 5000
const FORWARD_LOOP_SLOW_MS = 180000
const FORWARD_LOOP_SLOW_MAX = 3
const FORWARD_RECENT_MAX = 500 // скільки відбитків тіл тримаємо для захисту від петлі
// Одночасних викликів 1С не більше цього (реально 1–3): решта — 'skipped-busy', щоб токен вебхука не міг завалити
// 1С і пам'ять інстансу (ревʼю безпеки 2026-12-01).
const FORWARD_MAX_INFLIGHT = 20
// Холодний інстанс, документ маршрутизації ще жодного разу не прочитано: стільки ще чекаємо його до відповіді, щоб
// вмикач не взявся з env (лише перші дзвінки інстансу; відповідь тоді й так {} 'routing-timeout').
const FORWARD_COLD_WAIT_MS = 1500
// Справжній apiCallSettings від Binotel — плоска форма на ~200 байт (найбільше в журналі — 205).
const FORWARD_MAX_BYTES = 8 * 1024
const FORM_CT = /^application\/x-www-form-urlencoded\s*(;\s*charset="?[\w-]+"?\s*)?$/i
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9_]*$/
const FORWARD_REPLY_MAX = 500 // скільки відповіді 1С кладемо в журнал
const FORWARD_REPLY_READ_MAX = 4096 // більше з відповіді 1С не читаємо (решту потоку скасовуємо)
// Повтор — лише коли запит точно не дійшов до 1С: IIS/шлюз відповів 502/503 або з'єднання не встановилося.
const RETRY_HTTP = new Set([502, 503])
const RETRY_NET = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const safeDecode = (s) => {
  try { return decodeURIComponent(s) } catch { return s }
}

// Адреса й облікові дані bot:/binotel2. ONEC_BINOTEL2_URL — як є; інакше з ONEC_BOT_BASE_URL: корінь HTTP-сервісу
// (…/hs/<корінь>/<шаблон> → …/hs/<корінь>/binotel2; сьогодні …/hs/bot/bot → …/hs/bot/binotel2). Лише https (http —
// тільки localhost для тестів). Логін/пароль з адреси (user:pass@) прибираються з неї (fetch таку адресу не приймає,
// а в журнал і логи адреса не потрапляє взагалі) і беруться, лише якщо ONEC_BOT_USERNAME порожній.
// Немає адреси або вона некоректна → null (пересилання 'not-configured').
export function resolveBinotel2Target(env = process.env) {
  let raw = String(env.ONEC_BINOTEL2_URL || '').trim()
  if (!raw) {
    const base = String(env.ONEC_BOT_BASE_URL || '').trim()
    if (!base) return null
    try {
      const u = new URL(base)
      const seg = u.pathname.replace(/\/+$/, '').split('/')
      const hs = seg.indexOf('hs')
      const keep = hs >= 0 && seg.length > hs + 1 ? seg.slice(0, hs + 2) : seg.slice(0, -1)
      u.pathname = [...keep, 'binotel2'].join('/')
      u.search = ''
      u.hash = ''
      raw = u.toString()
    } catch { return null }
  }
  let u
  try { u = new URL(raw) } catch { return null }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) return null
  const urlUser = safeDecode(u.username)
  const urlPass = safeDecode(u.password)
  u.username = ''
  u.password = ''
  const envUser = String(env.ONEC_BOT_USERNAME || '')
  return { url: u.toString(), user: envUser || urlUser, pass: envUser ? String(env.ONEC_BOT_PASSWORD || '') : urlPass }
}
export const resolveBinotel2Url = (env = process.env) => resolveBinotel2Target(env)?.url || ''

const envOn = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim())
// Чи пересилати: документ маршрутизації прочитано → його forwardTo1C; документа немає → env BINOTEL_FORWARD_1C;
// не прочитався (тайм-аут, помилка) → останній прочитаний у цьому інстансі, інакше env.
export function forwardToggle(routing, cached, envValue) {
  if (routing) return routing.missing ? { on: envOn(envValue), source: 'env' } : { on: routing.forwardTo1C === true, source: 'doc' }
  if (cached && !cached.missing) return { on: cached.forwardTo1C === true, source: 'cache' }
  return { on: envOn(envValue), source: 'env' }
}

// Відповідь 1С — не більше maxBytes (решту потоку скасовуємо): у журнал іде 500 символів, а res.text() прочитав би
// хоч 300 МБ (ревʼю безпеки 2026-12-01).
const readCapped = async (res, maxBytes) => {
  const stream = res?.body
  if (!stream || typeof stream.getReader !== 'function') return String(await res.text())
  const reader = stream.getReader()
  const chunks = []
  let size = 0
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
      size += value.length
    }
  } finally {
    reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8')
}

// POST тіла як є (байт у байт) з тим самим Content-Type; Basic — облікові дані bot-контуру 1С. Один повтор через
// retryDelayMs і лише коли запит точно не дійшов (RETRY_HTTP / RETRY_NET): тайм-аут чи 500 можуть означати, що 1С уже
// зареєструвала дзвінок, — повтор задвоїв би картку в Telegram і документ. Ніколи не кидає.
// → {status: 'ok'|'http-error'|'timeout'|'network-error', httpStatus, ms, attempts, error, reply}
export async function forwardToOnec({
  url, user = '', pass = '', body, contentType = '', eventId = '',
  fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = FORWARD_TIMEOUT_MS, retryDelayMs = FORWARD_RETRY_DELAY_MS,
}) {
  const started = Date.now()
  const headers = {
    'Content-Type': contentType || 'application/x-www-form-urlencoded',
    'X-Binotel-Via': 'runferry',
  }
  if (eventId) headers['X-Runferry-Event-Id'] = String(eventId)
  if (user) headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
  const once = async () => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      // redirect 'manual': 301/302 перетворили б POST на GET (і понесли б Basic на іншу адресу) — 3xx це помилка налаштування
      const res = await fetchImpl(url, { method: 'POST', headers, body, signal: ac.signal, redirect: 'manual' })
      let text = ''
      let bodyError = null
      // Статус 1С уже віддала — тіло відповіді необов'язкове; тайм-аут на ньому лише позначаємо.
      try { text = await readCapped(res, FORWARD_REPLY_READ_MAX) } catch { bodyError = ac.signal.aborted ? 'reply body timeout' : 'reply body error' }
      const reply = text.slice(0, FORWARD_REPLY_MAX) || null
      if (res.status >= 200 && res.status < 300) return { status: 'ok', httpStatus: res.status, reply, error: bodyError }
      return { status: 'http-error', httpStatus: res.status, reply, error: bodyError, retry: RETRY_HTTP.has(res.status) }
    } catch (e) {
      if (ac.signal.aborted) return { status: 'timeout', error: `no answer in ${timeoutMs} ms` }
      const code = String(e?.cause?.code || e?.code || '')
      // Без коду (напр. «bad port») — причина з cause, а не загальне «fetch failed».
      const detail = code || String(e?.cause?.message || e?.message || e)
      return { status: 'network-error', error: detail.slice(0, 200), retry: RETRY_NET.has(code) }
    } finally {
      clearTimeout(timer)
    }
  }
  let attempts = 0
  let r
  for (;;) {
    attempts++
    try { r = await once() } catch (e) { r = { status: 'network-error', error: String(e?.message || e).slice(0, 200) } }
    if (!r.retry || attempts >= 2) break
    await sleep(retryDelayMs)
  }
  return {
    status: r.status,
    httpStatus: r.httpStatus ?? null,
    ms: Date.now() - started,
    attempts,
    error: r.error ?? null,
    reply: r.reply ?? null,
  }
}

// ---------- маршрут ----------

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}
const TIMEOUT = Symbol('timeout')
const withBudget = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(TIMEOUT), ms)
  p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(TIMEOUT) })
})

export function registerBinotelWebhook(app, deps) {
  const { adminDb, siteUrl } = deps
  const TOKEN = process.env.BINOTEL_WEBHOOK_TOKEN || ''
  if (!TOKEN) console.warn('⚠️  BINOTEL_WEBHOOK_TOKEN not set — /api/binotel/* answers 503')
  // Пересилання в 1С bot:/binotel2. deps.forward — лише для тестів (адреса, fetch, таймінги без env).
  const fwdCfg = deps.forward || {}
  const fwdTarget = fwdCfg.target !== undefined ? fwdCfg.target : resolveBinotel2Target(process.env)
  const fwdEnv = fwdCfg.envDefault !== undefined ? fwdCfg.envDefault : process.env.BINOTEL_FORWARD_1C
  const fwdDedupMs = fwdCfg.dedupMs ?? FORWARD_LOOP_WINDOW_MS
  const fwdSlowMs = fwdCfg.loopSlowMs ?? FORWARD_LOOP_SLOW_MS
  const fwdSlowMax = fwdCfg.loopSlowMax ?? FORWARD_LOOP_SLOW_MAX
  const fwdMaxInflight = fwdCfg.maxInflight ?? FORWARD_MAX_INFLIGHT
  const fwdColdWaitMs = fwdCfg.coldWaitMs ?? FORWARD_COLD_WAIT_MS
  const fwdOpts = {
    ...(fwdCfg.fetchImpl ? { fetchImpl: fwdCfg.fetchImpl } : {}),
    ...(fwdCfg.sleep ? { sleep: fwdCfg.sleep } : {}),
    ...(fwdCfg.timeoutMs != null ? { timeoutMs: fwdCfg.timeoutMs } : {}),
    ...(fwdCfg.retryDelayMs != null ? { retryDelayMs: fwdCfg.retryDelayMs } : {}),
  }
  let fwdInflight = 0
  // Захист від петлі (див. FORWARD_LOOP_*): sha256 тіла → часи пересилань за останні fwdSlowMs. Map зберігає порядок
  // вставки, а запис перевставляємо — спереду ті, кого давно не пересилали; прибирання до першого свіжого.
  // Пам'ять інстансу: при кількох інстансах (maxScale 3) петля зупиниться трохи пізніше.
  const recentForwards = new Map()
  const loopGuard = (hash, now) => {
    for (const [k, ts] of recentForwards) {
      if (now - ts[ts.length - 1] < fwdSlowMs && recentForwards.size <= FORWARD_RECENT_MAX) break
      recentForwards.delete(k)
    }
    const ts = (recentForwards.get(hash) || []).filter((t) => now - t < fwdSlowMs)
    if (ts.length && now - ts[ts.length - 1] < fwdDedupMs) return 'skipped-duplicate'
    if (ts.length >= fwdSlowMax) return 'skipped-loop'
    ts.push(now)
    recentForwards.delete(hash)
    recentForwards.set(hash, ts)
    return null
  }

  // Тіло читаємо самі (глобальні парсери пропускають /api/binotel/ — див. index.js): потрібні сирі байти
  // для журналу і власний розбір вкладених полів.
  const rawBody = express.raw({ type: () => true, limit: '256kb' })
  const guard = (req, res, next) => {
    if (!TOKEN) return res.status(503).json({ ok: false, error: 'BINOTEL_WEBHOOK_TOKEN not set' })
    const given = req.get('x-binotel-token') || (typeof req.query.k === 'string' ? req.query.k : '')
    if (!safeEqual(given, TOKEN)) return res.status(403).json({ ok: false })
    next()
  }

  // Варіанти запису одного номера (+380…, 380…, 0…): заявки з вхідних менеджера і ручні замовлення корабликів
  // зберігають телефон як є. Один запит 'in' на колекцію, як у мобільному застосунку.
  const phoneVariants = (e164) => [e164, e164.slice(1), '0' + e164.slice(4)]
  const lookupClient = async (phone) => {
    const digits = phone.replace(/\D/g, '')
    const variants = phoneVariants(phone)
    const [srSnap, profSnap, orderSnap] = await Promise.all([
      adminDb.collection('serviceRequests').where('clientPhone', 'in', variants).limit(SR_SCAN_LIMIT).get(),
      adminDb.collection('clientProfiles').doc(digits).get(),
      adminDb.collection('boatOrders').where('clientPhone', 'in', variants).limit(ORDER_SCAN_LIMIT).get(),
    ])
    return {
      requests: srSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      profile: profSnap.exists ? profSnap.data() : null,
      orders: orderSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    }
  }
  // Останній прочитаний документ — для вмикача пересилання, коли свіжого читання не вийшло. Повільне старіше читання
  // не перезаписує новіше (лічильник запитів).
  let lastRouting = null
  let routingSeq = 0
  let lastRoutingSeq = 0
  const loadRouting = async () => {
    const seq = ++routingSeq
    const s = await adminDb.collection('system').doc('binotelRouting').get()
    const r = normalizeRouting(s.exists ? s.data() : null)
    if (seq > lastRoutingSeq) {
      lastRoutingSeq = seq
      lastRouting = r
    }
    return r
  }
  // Прогрів gRPC-каналу Firestore на старті інстансу: перше читання після холодного старту ~0,5–1 с,
  // а 1С чекає нас ≤ 2 с — нехай цю ціну заплатить старт, а не перший дзвінок.
  if (adminDb) loadRouting().catch(() => {})

  // Тіло: зазвичай Buffer від express.raw. Якщо глобальний парсер усе ж з'їв тіло (шлях в іншому регістрі тощо) —
  // беремо req.rawBody (його зберігає глобальний express.json) або вже розібраний об'єкт.
  const readBody = (req) => {
    const ct = req.get('content-type') || ''
    if (Buffer.isBuffer(req.body)) return parseBinotelBody(req.body, ct)
    if (Buffer.isBuffer(req.rawBody)) return parseBinotelBody(req.rawBody, ct)
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) return { raw: '', format: 'preparsed', data: req.body }
    return parseBinotelBody('', ct)
  }

  // Тіло для 1С — ті самі байти, що прийшли (express.raw або req.rawBody). Якщо тіло з'їв глобальний парсер — плоскі
  // поля назад у форму. Порожнє → null. Content-Type — той самий, якщо це форма, інакше форма без charset.
  const forwardBody = (req) => {
    const ct = String(req.get('content-type') || '')
    const contentType = FORM_CT.test(ct) ? ct : 'application/x-www-form-urlencoded'
    if (Buffer.isBuffer(req.body) && req.body.length) return { buf: req.body, contentType }
    if (Buffer.isBuffer(req.rawBody) && req.rawBody.length) return { buf: req.rawBody, contentType }
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      const p = new URLSearchParams()
      for (const [k, v] of Object.entries(req.body)) if (typeof v === 'string') p.append(k, v)
      const s = p.toString()
      if (s) return { buf: Buffer.from(s, 'utf8'), contentType: 'application/x-www-form-urlencoded' }
    }
    return null
  }
  // Пересилаємо лише те, що схоже на справжній apiCallSettings від Binotel: невелика плоска форма з полями-словами,
  // callType 0/1 і числовим companyID. Інакше токен вебхука дозволяв би слати в 1С від імені бота будь-яке тіло
  // (XML, multipart, вкладені поля — ревʼю безпеки 2026-12-01). Усі 303 справжні запити через 1С (журнал
  // 2026-10-16…12-01) перевірку проходять; не проходять лише ручні тести curl. → причина відмови або null.
  const forwardRejectReason = (req, parsed, f, body) => {
    const ct = String(req.get('content-type') || '')
    if (ct && !FORM_CT.test(ct)) return 'content-type'
    if (parsed.format === 'json') return 'json'
    if (body.buf.length > FORWARD_MAX_BYTES) return 'too-big'
    const entries = Object.entries(f)
    if (!entries.length || entries.some(([k, v]) => !FIELD_KEY.test(k) || typeof v !== 'string')) return 'fields'
    if (!/^[01]$/.test(str(f.callType).trim()) || !/^\d+$/.test(str(f.companyID).trim())) return 'fields'
    return null
  }

  // Рішення про пересилання — ДО відповіді: заголовок X-Runferry-Forward і поле журналу мають збігатися з тим, що
  // зробимо після. → {entry: {status, toggle, reason?}, body | null}; body є лише коли справді пересилаємо (тоді
  // місце в лічильнику одночасних викликів уже зайняте — звільняє runForward).
  const planForward = (req, parsed, f, routing) => {
    const toggle = forwardToggle(routing, lastRouting, fwdEnv)
    const entry = (status, extra = {}) => ({ status, toggle: toggle.source, ...extra })
    if (!toggle.on) return { entry: entry('off'), body: null }
    // Перевірки curl-ом (з токеном) при ввімкненому пересиланні інакше реєстрували б у 1С вигадані дзвінки й картки
    // «Звонив …» у Telegram сервісу. 1С і Binotel цей заголовок не шлють.
    if (envOn(req.get('x-runferry-no-forward'))) return { entry: entry('suppressed'), body: null }
    if (!fwdTarget) return { entry: entry('not-configured'), body: null }
    const body = forwardBody(req)
    if (!body) return { entry: entry('no-body'), body: null }
    const bad = forwardRejectReason(req, parsed, f, body)
    if (bad) return { entry: entry('rejected-body', { reason: bad }), body: null }
    if (fwdInflight >= fwdMaxInflight) return { entry: entry('skipped-busy'), body: null }
    const skip = loopGuard(createHash('sha256').update(body.buf).digest('hex'), Date.now())
    if (skip) return { entry: entry(skip), body: null }
    fwdInflight++
    return { entry: entry('pending'), body }
  }

  // Сам виклик 1С — після відповіді; результат дописуємо в журнал (merge). Ніколи не кидає.
  const runForward = async (plan, journalRef, write, expireAt) => {
    let r
    try {
      r = await forwardToOnec({
        url: fwdTarget.url, user: fwdTarget.user, pass: fwdTarget.pass,
        body: plan.body.buf, contentType: plan.body.contentType, eventId: journalRef?.id || '', ...fwdOpts,
      })
    } catch (e) {
      r = { status: 'error', httpStatus: null, ms: null, attempts: null, error: String(e?.message || e).slice(0, 200), reply: null }
    } finally {
      fwdInflight--
    }
    // У лог — лише статус і код помилки: ні тіла (номер клієнта), ні облікових даних, ні відповіді 1С.
    if (r.status !== 'ok') {
      console.error(`binotel/forward→1C: ${r.status}${r.httpStatus ? ` HTTP ${r.httpStatus}` : ''}${r.error ? ` (${r.error})` : ''}, attempts ${r.attempts}, event ${journalRef?.id || '-'}`)
    }
    if (!journalRef) return
    // Основний запис журналу має лягти першим: його set без merge затер би поле forward.
    if (write) await write.catch(() => {})
    try {
      // await у try: Firestore на невалідних даних кидає синхронно, .catch промісу цього не ловить
      await journalRef.set({ forward: { ...plan.entry, ...r, at: nowIso() }, ...(expireAt ? { expireAt } : {}) }, { merge: true })
    } catch (e) {
      console.error('binotel/forward journal:', e?.message || e)
    }
  }

  const handleCallSettings = async (req, reply) => {
    const started = Date.now()
    const parsed = readBody(req)
    const f = parsed.data && typeof parsed.data === 'object' ? parsed.data : {}
    const phone = normPhone(str(f.externalNumber)) || null
    const requestType = str(f.requestType)
    const isCallSettings = requestType === 'apiCallSettings'
    let result = { response: {}, decision: 'error' }
    let routing = null
    let routingP = null // читання документа маршрутизації цього запиту (бюджет не скасовує його — для холодного старту)
    let lookup = null
    if (!adminDb) {
      result = { response: {}, decision: 'no-db' }
    } else if (!phone || (requestType && !isCallSettings)) {
      // Порожній, прихований, короткий номер або не apiCallSettings — {} без пошуку клієнта. Для apiCallSettings
      // читаємо лише документ маршрутизації: свіжий вмикач пересилання в 1С (прихований номер — теж дзвінок для 1С).
      if (isCallSettings) {
        routingP = loadRouting()
        const r = await withBudget(routingP, LOOKUP_BUDGET_MS)
        routing = r === TIMEOUT ? null : r
      }
      result = decideCallSettings({ fields: f, routing: null, lookup: null, siteUrl })
    } else {
      try {
        routingP = loadRouting()
        const [r, l] = await Promise.all([
          withBudget(routingP, LOOKUP_BUDGET_MS),
          withBudget(lookupClient(phone), LOOKUP_BUDGET_MS),
        ])
        routing = r === TIMEOUT ? null : r
        lookup = l === TIMEOUT ? null : l
        result = routing ? decideCallSettings({ fields: f, routing, lookup, siteUrl }) : { response: {}, decision: 'routing-timeout' }
      } catch (e) {
        console.error('binotel/call-settings:', e.message)
        result = { response: {}, decision: 'error' }
      }
    }
    const latencyMs = Date.now() - started // час до рішення; журнал нижче — окремо

    // ---- пересилання в 1С bot:/binotel2: лише справжній apiCallSettings (вхідний, вихідний, прихований номер), за
    // будь-яких enabled/scope/рішення — реєстрація дзвінка в 1С не залежить від того, що ми відповіли ----
    let fwdRouting = routing
    if (isCallSettings && fwdTarget && !fwdRouting && !lastRouting && routingP) {
      // Холодний інстанс: документ ще жодного разу не прочитано — чекаємо ще трохи (лише перші дзвінки інстансу; відповідь
      // тоді й так {}), інакше вмикач узявся б з env і дзвінок не потрапив би в 1С (ревʼю 2026-12-01).
      const r = await withBudget(routingP, fwdColdWaitMs)
      if (r !== TIMEOUT) fwdRouting = r
    }
    const fwdPlan = isCallSettings ? planForward(req, parsed, f, fwdRouting) : null

    // ---- журнал: запис стартує до відповіді, чекаємо його ≤ JOURNAL_BUDGET_MS ----
    let journalRef = null
    let main = null
    let write = null
    let expireAt = null
    const at = nowIso()
    const field = (v, max = 64) => str(v).slice(0, max) || null
    if (adminDb) {
      try {
        journalRef = adminDb.collection('binotelEvents').doc()
        const nowMs = Date.now()
        expireAt = new Date(nowMs + JOURNAL_TTL_DAYS * DAY_MS)
        main = lookup ? pickRequests(lookup.requests, nowMs, routing || DEFAULT_ROUTING).main : null
        const callTypeStr = str(f.callType).trim()
        const entry = {
          kind: 'call-settings',
          via: String(req.get('x-binotel-via') || 'direct').slice(0, 32),
          format: parsed.format,
          contentType: String(req.get('content-type') || '').slice(0, 100) || null,
          requestType: field(f.requestType),
          callType: /^\d+$/.test(callTypeStr) ? Number(callTypeStr) : null,
          externalNumber: phone,
          externalNumberRaw: field(f.externalNumber, 32),
          pbxNumber: field(f.pbxNumber, 32),
          internalNumber: field(f.internalNumber, 32),
          companyID: field(f.companyID, 32),
          generalCallID: field(f.generalCallID, 64),
          raw: parsed.raw.length > RAW_MAX_STORE ? parsed.raw.slice(0, RAW_MAX_STORE) : parsed.raw,
          rawTruncated: parsed.raw.length > RAW_MAX_STORE,
          parsed: parsed.raw.length <= RAW_MAX_STORE ? f : null,
          response: result.response,
          decision: result.decision,
          routingMode: routing?.mode || null,
          routeId: result.routeId || null,
          priority: result.priority || null,
          category: result.category || null,
          serviceRequestId: main?.id || null,
          latencyMs,
          // Пересилання в 1С: 'pending' (результат допишемо після), 'off', 'not-configured', 'no-body', 'skipped-duplicate'
          forward: fwdPlan ? fwdPlan.entry : null,
          at,
          expireAt,
        }
        // Ключі розібраного тіла — від АТС. Firestore відкидає порожні імена, __x__, вкладені масиви, глибину > 20 —
        // інколи синхронним винятком, тому перша спроба загорнута в then: запасний запис без parsed спрацює завжди.
        write = Promise.resolve()
          .then(() => journalRef.set(entry))
          .catch(() => journalRef.set({ ...entry, parsed: null, parsedRejected: true }))
        write.catch((e) => console.error('binotel/call-settings journal:', e.message))
        await withBudget(write, JOURNAL_BUDGET_MS)
      } catch (e) {
        console.error('binotel/call-settings journal:', e.message)
      }
    }
    const headers = {}
    if (result.priority && result.response.routeData) headers['X-Runferry-Route-Priority'] = result.priority
    // «Реєстрацію в 1С (bot:/binotel2) беремо на себе» — 1С за цим заголовком може вирішувати, чи реєструвати самій.
    if (fwdPlan?.body) headers['X-Runferry-Forward'] = 'binotel2'
    reply(result.response, Object.keys(headers).length ? headers : null)

    // Пересилання стартує одразу після відповіді (паралельно з дзеркалом), чекаємо його в кінці обробника.
    // .catch одразу: якщо обробник вийде з винятком раніше за await нижче, відхилення не стане необробленим (Node 20
    // на ньому завершує процес).
    const forwarding = fwdPlan?.body ? runForward(fwdPlan, journalRef, write, expireAt).catch((e) => console.error('binotel/forward:', e?.message || e)) : null
    // Журнал дзвінків у Telegram-групу (callFeed.js): повідомлення «дзвонить» — після відповіді, паралельно з пересиланням;
    // на відповідь АТС і маршрут не впливає, помилки ковтає сам. Перевірки curl-ом (X-Runferry-No-Forward) — не дзвінки.
    const feeding = deps.onCallSettings && isCallSettings
      ? Promise.resolve().then(() => deps.onCallSettings({
        eventId: journalRef?.id || null, at, fields: f, phone, lookup, routing, decision: result.decision,
        routeId: result.routeId || null, test: envOn(req.get('x-runferry-no-forward')),
      })).catch((e) => console.error('binotel/call-feed:', e?.message || e))
      : null

    // Дзеркало в callEvents — некритичне, після відповіді; лише для вхідних, на які ми відповіли по суті (інакше
    // дублювали б картки старого бота).
    if (adminDb && journalRef && routing?.mirrorCallEvents && phone && str(f.callType).trim() !== '1' && Object.keys(result.response).length) {
      const callId = `binotel-cs-${journalRef.id}`
      await adminDb.collection('callEvents').doc(callId).set({
        callId, source: 'binotel-settings', kind: 'incoming', phone,
        clientName: result.response.customerData?.name || null,
        line: field(f.pbxNumber, 32),
        serviceRequestId: main?.id || null, routeId: result.routeId || null, binotelEventId: journalRef.id,
        direction: 'inbound', at, lastType: 'call.incoming', updatedAt: at,
      }, { merge: true }).catch((e) => console.error('binotel/call-settings mirror:', e.message))
    }
    if (forwarding) await forwarding
    if (feeding) await feeding
  }

  // Обгортка: будь-який виняток після авторизації → 200 {} (1С тоді відповідає по-старому), і ніколи не
  // необроблене відхилення промісу (Express 4 не ловить async-обробники, Node 20 на ньому завершує процес).
  app.post('/api/binotel/call-settings', guard, rawBody, async (req, res) => {
    let sent = false
    const reply = (body, headers = null) => {
      if (sent) return
      sent = true
      if (headers) res.set(headers)
      res.status(200).json(body)
    }
    try {
      await handleCallSettings(req, reply)
    } catch (e) {
      console.error('binotel/call-settings fatal:', e?.message || e)
      reply({})
    }
  })
}

export default registerBinotelWebhook
