// Агент ВЛАДЕЛЬЦА в Telegram-боте сотрудников (staffBotCore.js): заметка про клиента, SMS клиенту, создание
// ремонта и сводка по клиенту. Слова владельца: «могу написать просто комментарий про клиента, могу написать
// мол надо отправить смс с такой-то информацией, могу написать создай ремонт на Бучу, маленькая посылка, не
// работает руль». Решения владельца 2026-12-01: новые действия — только роль «власник» (AGENT_ROLES), для
// остальных сотрудников бот работает как раньше; ремонт — НАША заявка и НАША ТТН, без 1С (repair_NEW 1С не
// умеет размер посылки: ТТН делает по шаблону основного специалиста центра).
//
// Как и всё в боте, изменения двухфазные: ИИ лишь ПРЕДЛАГАЕТ (propose_*), запись — после «Підтвердити»
// (applyAgentAction), с повторной проверкой роли, шаблона и лимитов. Неудача SMS не возвращает дію с кнопками
// (коды не из RETRYABLE staffBot.js): повтор мог бы послать второе SMS. Ремонт возвращает кнопку (retryable) только
// когда ТТН точно нет и свежая заявка откачена; исход «неизвестно» (ответ НП потерян) — без кнопки, с меткой npAttempt.
//
// Где что хранится:
//  • заметка — лента клиента clientHistory/hn_<uuid> (схема — runferry-briefs/onec/client-history-migration-
//    2026-10-18.md, раздел 3: kind 'note', sub 'staff'); в 1С не пишется;
//  • SMS — существующий notifyClient (журнал notifications, smsOnly — без мессенджеров) + отметка
//    clientHistory/nt_<id журнала> (kind 'message', sub 'sms'); одна отправка на дію — claimPending; дневные
//    лимиты — staffBotCounters; «неизвестно, ушло ли» (таймаут шлюза) не выдаётся за «не отправлено»;
//  • ремонт — заявка serviceRequests/sr-tg-<ггммдд>-<XXXX> и ТТН «до сервісу» модулем НП (saveInternetDocument)
//    по шаблону центра npTemplates (scenario 'incoming', size small|big) → waybillNumber; отметка
//    clientHistory/np_<ТТН> (kind 'ttn', sub 'to_us'); по желанию — SMS клиенту с номером ТТН.
// Тексты записей ленты в лог сервера не пишем — только id и коды.
import crypto from 'crypto'
import { normPhone } from './phone.js'
import { smsSegments } from './chatInvitePrompt.js'
import { npCall, npErr, saveInternetDocument, normalizeCost, DEFAULT_COST } from './novaPoshtaTtn.js'
import { getFop } from './fops.js'
import { clip, newId, nowIso } from './estimateEngine.js'

export const AGENT_ROLES = ['owner']
export const agentAllowed = (staff) => !!staff && AGENT_ROLES.includes(staff.role)

// Лимиты (платные SMS и настоящие накладные): на весь бот за киевские сутки и на один номер.
export const LIMITS = { smsPerDay: 30, smsPerPhoneDay: 3, repairsPerDay: 20 }
export const SMS_MAX_LEN = 300 // как «вільний текст» /api/notify (NOTIFY_CUSTOM_MAX_LEN): до 5 сегментів кирилицею
export const NOTE_MAX_LEN = 2000
export const COMPLAINT_MAX_LEN = 2000
const HISTORY_SHOWN = 15
const POSTOMAT_TYPE = '95dc212d-479c-4ffb-a8ab-8c1b9073d0bc' // поштомати — не для корабликів (як у порталі)
const RU_ONLY = /[ыэъё]/i // літери, яких немає в українській: клієнтський текст — українською
// Помилки, за яких шлюз міг уже прийняти SMS (немає відповіді): таймаут, обрив звʼязку, 5xx.
const UNKNOWN_SEND = /timeout|timed out|ECONNRESET|ECONNABORTED|ETIMEDOUT|socket hang up|network|aborted|status code 5\d\d/i
export const SIZE_LABELS = { small: 'мала', big: 'велика' }
// Текст SMS клієнту після створення ТТН ({ttn} — номер). Показується власнику в картці перед підтвердженням.
export const REPAIR_SMS_TEMPLATE = 'RunFerry: заявку на ремонт прийнято. ТТН для відправки кораблика Новою Поштою: {ttn}.'
export const AGENT_ACTION_TYPES = ['add_client_note', 'send_sms', 'create_repair']

// Київська доба «2026-12-01» — ключ денних лічильників.
export const kyivDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
const kyivTime = (iso) => {
  const t = Date.parse(iso || '')
  if (!Number.isFinite(t)) return ''
  const p = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t))
  const g = (k) => (p.find((x) => x.type === k) || {}).value || ''
  return `${g('day')}.${g('month')}.${g('year')} ${g('hour')}:${g('minute')}`
}
// «+380673833000» → «+380 67 383 30 00».
export const fmtPhone = (p) => {
  const m = /^\+380(\d{2})(\d{3})(\d{2})(\d{2})$/.exec(String(p || ''))
  return m ? `+380 ${m[1]} ${m[2]} ${m[3]} ${m[4]}` : String(p || '')
}
// Номер нашої заявки з бота: sr-tg-261201-K7QX (дата за Києвом + 4 знаки) — читається вголос і в SMS.
// З настільного телефона (deskPhone.js) — префікс sr-dp.
export const repairRequestId = (d = new Date(), prefix = 'sr-tg') => {
  const ymd = kyivDay(d).replace(/-/g, '').slice(2)
  const tail = crypto.randomBytes(4).readUInt32BE(0).toString(36).toUpperCase().padStart(4, '0').slice(-4)
  return `${prefix}-${ymd}-${tail}`
}
const norm = (s) => String(s || '').toLowerCase().replace(/[ʼ’'`]/g, '').replace(/\s+/g, ' ').trim()
const oneText = (v, max) => String(v ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max + 1)
const isUaMobile = (p) => /^\+380\d{9}$/.test(String(p || ''))

// deps: { adminDb, notifyClient?, siteUrl, findRequests, phoneVariants, resolveFop?, np? } і звідки дії (типово — бот
// співробітників): via (createdVia заявки), idPrefix (номер заявки), keyPrefix (ключ SMS у журналі), smsSource
// (meta.source SMS), noteSource(params) → source нотатки в стрічці. Настільний телефон власника (deskPhone.js) —
// via 'deskphone', idPrefix 'sr-dp', keyPrefix 'dp', smsSource 'deskphone', source {sys: 'deskphone', coll: 'deskPhones', id: mac}.
export function createStaffAgent(deps) {
  const { adminDb, findRequests, phoneVariants } = deps
  const VIA = deps.via || 'telegram-bot'
  const ID_PREFIX = deps.idPrefix || 'sr-tg'
  const ID_RE = new RegExp(`^${ID_PREFIX}-\\d{6}-[0-9A-Z]{4}$`)
  const KEY_PREFIX = deps.keyPrefix || 'tg'
  const SMS_SOURCE = deps.smsSource || 'staff-bot'
  // sys 'staffbot' — бот співробітників (схема стрічки); path у схемі — лише шлях до документа-джерела, тут його немає.
  const noteSource = deps.noteSource || ((p) => ({ sys: 'staffbot', coll: 'staffBotSessions', id: p.chatId || null }))
  const notifyClient = typeof deps.notifyClient === 'function' ? deps.notifyClient : null
  const resolveFop = deps.resolveFop || getFop
  const np = deps.np || npCall
  const siteUrl = String(deps.siteUrl || 'https://my.runferry.com').replace(/\/$/, '')
  const col = (name) => adminDb.collection(name)
  const getDoc = async (name, id) => {
    if (!id) return null
    const s = await col(name).doc(String(id)).get()
    return s.exists ? { id: s.id, ...s.data() } : null
  }
  const requestLink = (id) => `${siteUrl}/service-request/${id}`
  const fail = (code, message) => ({ ok: false, code, text: `⛔ ${message}` })

  // ---- Сервісні центри (для інструкції ІІ: «на Бучу» → id центру) ----
  let centersCache = null
  const loadCenters = async () => {
    if (centersCache && Date.now() - centersCache.at < 10 * 60 * 1000) return centersCache.list
    const snap = await col('serviceCenters').get()
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .filter((c) => c.name && c.active !== false)
      .map((c) => ({ id: c.id, name: String(c.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'uk'))
    centersCache = { at: Date.now(), list }
    return list
  }

  // ---- Клієнт: телефон, заявки, стрічка історії ----

  // Наші заявки з цим номером (точний запит за варіантами запису) — повні документи (адреса НП, ПІБ), новіші спершу.
  const requestsByPhone = async (phone) => {
    const digits = String(phone || '').replace(/\D/g, '')
    if (!/^380\d{9}$/.test(digits)) return []
    const q = await col('serviceRequests').where('clientPhone', 'in', phoneVariants(digits).slice(0, 30)).get()
    return q.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  }

  // Клієнт дії: явний телефон і/або явна заявка (разом мають збігатися) → поточна заявка розмови (з номером — лише якщо
  // це той самий клієнт) → поточний клієнт розмови (session.currentClientPhone).
  const resolveClient = async (p, session) => {
    const rawPhone = String(p.phone || '').trim()
    let phone = rawPhone ? normPhone(rawPhone) : ''
    if (rawPhone && !phone) return { error: 'Не вдалося розпізнати номер телефону. Вкажіть його як 067 123 45 67.' }
    const explicitReq = String(p.requestId || '').trim()
    let sr = null
    if (explicitReq) {
      sr = await getDoc('serviceRequests', explicitReq)
      if (!sr && !phone) return { error: 'Заявку не знайдено.' }
    } else if (session && session.currentRequestId) {
      const cur = await getDoc('serviceRequests', String(session.currentRequestId))
      if (cur && (!phone || normPhone(cur.clientPhone) === phone)) sr = cur
    }
    const srPhone = sr ? normPhone(sr.clientPhone) : ''
    if (phone && explicitReq && sr && srPhone && srPhone !== phone) return { error: `Телефон ${fmtPhone(phone)} не збігається з телефоном заявки (${fmtPhone(srPhone)}). Уточніть, про якого клієнта йдеться.` }
    if (!phone) phone = srPhone
    // Поточний клієнт розмови (get_client без заявок, попередня дія агента) — коли немає ні номера, ні заявки.
    if (!phone && !sr && session && session.currentClientPhone) phone = normPhone(session.currentClientPhone)
    if (!phone) return { error: sr ? 'У заявки немає телефону клієнта — вкажіть номер.' : 'Вкажіть телефон клієнта або заявку.' }
    return { phone, sr, requestId: sr ? sr.id : null }
  }
  const nameFor = async (who) => {
    if (who.sr && who.sr.clientName) return String(who.sr.clientName)
    const reqs = await requestsByPhone(who.phone)
    const r = reqs.find((x) => x.clientName)
    return r ? String(r.clientName) : ''
  }

  // Стрічка клієнта (clientHistory за телефоном): лише рівність по phone — без складеного індексу, сортуємо тут.
  const loadHistory = async (phone, limit = HISTORY_SHOWN) => {
    const snap = await col('clientHistory').where('phone', '==', phone).get()
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => !r.hidden)
    rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    return {
      total: rows.length,
      entries: rows.slice(0, limit).map((r) => ({
        at: kyivTime(r.at), kind: r.kind || null, sub: r.sub || null, text: clip(r.text, 300),
        by: (r.author && r.author.name) || null, requestId: r.requestId || null,
      })),
    }
  }

  // Запис у стрічку — за правилом для всіх писачів (записка історії клієнта, розділ 3.3): перший створює запис цілком,
  // повторний з тим самим id (наш повтор, проєкція іншого джерела, звірка) оновлює лише вміст і НЕ чіпає службові поля
  // createdAt, links, onec, importBatch, hidden, expireAt, visibility (інакше прихована запис знову стала б видимою).
  const HISTORY_CONTENT = ['phone', 'at', 'kind', 'sub', 'direction', 'text', 'author', 'source', 'requestId', 'callId', 'refs', 'updatedAt']
  const historyEntry = (fields) => {
    const now = nowIso()
    return {
      phone: fields.phone, at: fields.at || now, atPrecision: 'second',
      kind: fields.kind, sub: fields.sub || null, direction: fields.direction || null,
      text: clip(fields.text, 4000), author: fields.author || null, source: fields.source,
      requestId: fields.requestId || null, callId: null, links: [], refs: fields.refs || {},
      visibility: 'staff', onec: null, createdAt: now, updatedAt: now, hidden: null, expireAt: null,
    }
  }
  const writeHistorySoft = async (id, fields) => {
    try {
      const ref = col('clientHistory').doc(id)
      const entry = historyEntry(fields)
      await adminDb.runTransaction(async (tx) => {
        const s = await tx.get(ref)
        if (!s.exists) { tx.set(ref, entry); return }
        // update замінює поля верхнього рівня цілком (source/refs/author — без змішування з чужими ключами).
        const patch = {}
        for (const k of HISTORY_CONTENT) patch[k] = entry[k]
        tx.update(ref, patch)
      })
    } catch (e) {
      console.error('staffAgent history', id, e && e.message) // лише id: тексти — персональні дані
    }
  }
  const authorOf = (staff) => ({ uid: staff.uid, name: staff.name || staff.email || staff.uid, role: staff.role })

  const getClient = async (staff, p, session) => {
    const who = await resolveClient(p, session)
    if (who.error) return { error: who.error }
    const [found, full, history] = await Promise.all([
      findRequests(staff, { phone: who.phone }),
      requestsByPhone(who.phone),
      loadHistory(who.phone),
    ])
    const reqs = found && !found.error ? found.requests : []
    const names = [...new Set([...reqs.map((r) => r.clientName), ...full.map((r) => r.clientName)].filter(Boolean))]
    const addr = full.find((r) => r.clientCityRef && r.clientWarehouseRef)
    // Тепер розмова — про цього клієнта: «йому», «запиши» без номера стосуються його (і його останньої заявки).
    if (session) {
      session.currentRequestId = who.requestId || (reqs[0] && reqs[0].id) || null
      session.currentClientPhone = who.phone
    }
    return {
      phone: who.phone,
      phoneFormatted: fmtPhone(who.phone),
      names,
      requestsTotal: found && !found.error ? found.total : 0,
      requests: reqs.slice(0, 5).map((r) => ({ id: r.id, number: r.number, createdAt: r.createdAt, status: r.statusLabel, boat: r.boat, complaint: r.complaint })),
      lastNpAddress: addr ? { city: addr.clientCityName || '', warehouse: addr.clientWarehouseName || '', fromRequest: addr.id } : null,
      history,
    }
  }
  // Коротка стрічка до get_request (власнику): нотатки й останні події клієнта заявки.
  const historyBrief = async (phoneRaw, limit = 5) => {
    const phone = normPhone(phoneRaw)
    if (!phone) return null
    try { return await loadHistory(phone, limit) } catch (e) { console.error('staffAgent history brief:', e && e.message); return null }
  }

  // ---- Лічильники (staffBotCounters/{ключ}): атомарно зайняти місце або повернути його ----
  const counterRef = (key) => col('staffBotCounters').doc(key)
  const smsKeys = (phone, day = kyivDay()) => [`sms_${day}`, `smsphone_${String(phone).replace(/\D/g, '')}_${day}`]
  const readCount = async (key) => { const d = await getDoc('staffBotCounters', key); return d ? Number(d.count) || 0 : 0 }
  const smsLimitProblem = async (phone) => {
    const [g, ph] = smsKeys(phone)
    const [ng, nph] = await Promise.all([readCount(g), readCount(ph)])
    if (ng >= LIMITS.smsPerDay) return `Денний ліміт SMS через бота (${LIMITS.smsPerDay}) вичерпано.`
    if (nph >= LIMITS.smsPerPhoneDay) return `На цей номер сьогодні вже надіслано ${nph} SMS — ліміт ${LIMITS.smsPerPhoneDay} на добу.`
    return null
  }
  const reserve = async (keys, limits) => adminDb.runTransaction(async (tx) => {
    const refs = keys.map(counterRef)
    const snaps = []
    for (const r of refs) snaps.push(await tx.get(r))
    const counts = snaps.map((s) => (s.exists ? Number(s.data().count) || 0 : 0))
    const over = counts.findIndex((n, i) => n >= limits[i])
    if (over >= 0) return { ok: false, over }
    refs.forEach((r, i) => tx.set(r, { count: counts[i] + 1, updatedAt: nowIso() }, { merge: true }))
    return { ok: true }
  })
  const release = async (keys) => adminDb.runTransaction(async (tx) => {
    const refs = keys.map(counterRef)
    const snaps = []
    for (const r of refs) snaps.push(await tx.get(r))
    refs.forEach((r, i) => { const n = snaps[i].exists ? Number(snaps[i].data().count) || 0 : 0; tx.set(r, { count: Math.max(0, n - 1), updatedAt: nowIso() }, { merge: true }) })
  }).catch((e) => console.error('staffAgent release:', e && e.message))

  // SMS клієнту: ліміт → notifyClient (лише SMS) → відмітка в стрічці. Не кидає винятків. Одна відправка на дію —
  // за рахунок claimPending (дію застосовує рівно один обробник); clientKey робить журнал ідемпотентним лише для SMS
  // із заявкою (notifyClient будує стабільний id журналу тільки за наявності serviceRequestId).
  // unknown — шлюз не відповів (таймаут, обрив) або журнал упав уже після відправки: SMS могло піти. Тоді місце в
  // ліміті не звільняємо, а власнику кажемо перевірити, а не «можна ще раз» — інакше клієнт отримав би друге платне SMS.
  const sendSmsNow = async ({ staff, phone, text, requestId, clientKey }) => {
    if (!notifyClient) return { status: 'failed', error: 'SMS не налаштовано на сервері' }
    const keys = smsKeys(phone)
    let res
    try { res = await reserve(keys, [LIMITS.smsPerDay, LIMITS.smsPerPhoneDay]) } catch (e) { return { status: 'failed', error: 'не вдалося перевірити ліміт SMS' } }
    if (!res.ok) return { status: 'limit', error: res.over === 0 ? `денний ліміт SMS через бота (${LIMITS.smsPerDay}) вичерпано` : `ліміт ${LIMITS.smsPerPhoneDay} SMS на добу на цей номер вичерпано` }
    let rec
    let threw = false
    try {
      rec = await notifyClient({ event: 'custom', smsOnly: true, phone, text, serviceRequestId: requestId || null, by: staff.email || staff.uid, clientKey, meta: { source: SMS_SOURCE } })
    } catch (e) {
      threw = true
      rec = { status: 'failed', error: (e && e.message) || 'помилка надсилання' }
    }
    rec = rec || { status: 'failed', error: 'порожня відповідь' }
    const sentNow = rec.status === 'sent' && !rec.skipped
    rec.unknown = !sentNow && !rec.skipped && (threw || UNKNOWN_SEND.test(String(rec.error || '')))
    if (!sentNow && !rec.unknown) await release(keys)
    if (sentNow && rec.id) {
      await writeHistorySoft(`nt_${rec.id}`, {
        phone, kind: 'message', sub: 'sms', direction: 'out', text: `SMS: ${text}`, author: authorOf(staff),
        source: { sys: 'notify', coll: 'notifications', id: rec.id }, requestId, refs: { notificationId: rec.id },
      })
    }
    return rec
  }

  // ---- Нова Пошта: населений пункт і відділення клієнта ----
  // Відмова самої НП (ключ ФОП, збій) — окремим текстом, а не «не знайдено», щоб не виправляли назву міста даремно.
  const npRefused = (r, what) => `Нова Пошта не відповіла на ${what} (${npErr(r, 'немає відповіді')}). Перевірте ключ НП у ФОП шаблону або спробуйте пізніше.`
  const resolveNpAddress = async (apiKey, { city, area, warehouse }) => {
    const r = await np(apiKey, 'Address', 'searchSettlements', { CityName: city, Limit: 20 })
    if (!r || r.success !== true) return { error: npRefused(r, 'пошук населеного пункту') }
    const all = (Array.isArray(r.data) && r.data[0] && Array.isArray(r.data[0].Addresses)) ? r.data[0].Addresses : []
    let list = all.filter((a) => a && a.DeliveryCity)
    // «Київська область», «Київська обл.» → «київська» (у НП Area — лише назва). \b у JS не працює з кирилицею.
    const areaKey = norm(area).replace(/област[ьіи]|обл\./g, '').trim()
    if (areaKey) list = list.filter((a) => norm(a.Area).includes(areaKey) || norm(a.Present).includes(areaKey))
    const exact = list.filter((a) => norm(a.MainDescription) === norm(city))
    const cands = (exact.length ? exact : list).slice().sort((a, b) => (Number(b.Warehouses) || 0) - (Number(a.Warehouses) || 0))
    if (!cands.length) return { error: `Нова Пошта не знайшла населений пункт «${city}»${area ? ` (${area})` : ''} з відділеннями.` }
    const c = cands[0]
    const others = cands.slice(1, 4).map((x) => x.Present).filter(Boolean)
    const w = await np(apiKey, 'Address', 'getWarehouses', { CityRef: c.DeliveryCity, FindByString: '', Limit: 5000 })
    if (!w || w.success !== true) return { error: npRefused(w, 'запит відділень') }
    const whs = (Array.isArray(w.data) ? w.data : []).filter((x) => x
      && String(x.TypeOfWarehouse || '') !== POSTOMAT_TYPE && !/поштомат|почтомат/i.test(`${x.Description || ''} ${x.DescriptionRu || ''}`))
    const num = (String(warehouse).match(/\d+/) || [])[0]
    const wh = num ? whs.find((x) => String(x.Number) === num) : whs.find((x) => norm(x.Description).includes(norm(warehouse)))
    if (!wh) {
      const sample = whs.slice(0, 6).map((x) => `№${x.Number}`).join(', ')
      return { error: `У «${c.Present || c.MainDescription}» не знайдено відділення ${num ? `№${num}` : `«${warehouse}»`} (поштомати не підходять).${sample ? ` Є, наприклад: ${sample}.` : ''}` }
    }
    return { cityRef: c.DeliveryCity, cityName: c.Present || c.MainDescription || city, warehouseRef: wh.Ref, warehouseName: wh.Description || `Відділення №${wh.Number}`, otherCities: others }
  }

  // ---- Шаблон посилки «до сервісу» центру ----
  // Як кнопка «ТТН: на ремонт» у картці заявки: першим — шаблон, призначений центру (serviceCenters.incomingTtnTemplateId,
  // його обирають з усіх шаблонів), далі — шаблони «до сервісу» з цим центром. Розмір фільтрує обидва.
  const pickTemplate = async (center, size) => {
    const usable = (t) => !!t && (t.scenario || 'incoming') === 'incoming' && t.active !== false
    const designated = center.incomingTtnTemplateId ? await getDoc('npTemplates', center.incomingTtnTemplateId) : null
    const snap = await col('npTemplates').where('serviceCenterId', '==', center.id).get()
    const own = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((t) => usable(t) && (!designated || t.id !== designated.id))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'uk'))
    const all = [...(usable(designated) ? [designated] : []), ...own]
    const page = `${siteUrl}/np-templates`
    if (!all.length) return { error: `Для центру «${center.name}» немає шаблону посилки «до сервісу». Заведіть його на порталі — «Шаблони посилок» (сценарій «Приймання кораблика», центр ${center.name}, розмір мала або велика, ФОП з ключем НП): ${page}` }
    const pool = size ? all.filter((t) => t.size === size) : all
    if (size && !pool.length) return { error: `Для центру «${center.name}» немає шаблону розміру «${SIZE_LABELS[size]}». Є: ${all.map((t) => `«${t.name}» (${SIZE_LABELS[t.size] || t.size})`).join(', ')}. Додати: ${page}` }
    const sizes = [...new Set(pool.map((t) => t.size))]
    if (!size && sizes.length > 1) return { error: 'Уточніть розмір посилки: мала чи велика?' }
    return { tpl: pool[0], others: pool.slice(1) }
  }
  const npOfTemplate = (tpl) => {
    const fop = tpl.fopId ? resolveFop(tpl.fopId) : null
    const npc = fop && fop.novaPoshta
    if (!npc || !npc.apiKey) return { error: `У шаблону «${tpl.name}» немає ФОП із ключем Нової Пошти — налаштуйте «ФОПи та ключі» або ФОП у шаблоні.` }
    if (!npc.senderRef || !npc.contactRef || !npc.cityRef || !npc.warehouseRef) return { error: `У ФОП шаблону «${tpl.name}» не заповнені дані відправника НП (Sender/Contact/City/Warehouse).` }
    return { fop, npc }
  }

  // ---- Інструменти ----

  const TOOLS = [
    {
      name: 'get_client',
      description: 'Клієнт за телефоном (або за заявкою): імена, останні заявки, останнє відоме відділення Нової Пошти і стрічка історії клієнта (нотатки, SMS, ТТН, дзвінки — що є в нашій базі). Викликай, коли питають про клієнта, і перед створенням ремонту — щоб не перепитувати відоме.',
      input_schema: {
        type: 'object', additionalProperties: false,
        properties: {
          phone: { type: 'string', description: 'Телефон клієнта у будь-якому форматі' },
          requestId: { type: 'string', description: 'id заявки, якщо телефону немає' },
        },
      },
    },
    {
      name: 'propose_add_client_note',
      description: 'ЗАПРОПОНУВАТИ записати нотатку про клієнта (коментар власника: домовленості, побажання, факти). Зберігається в нашій стрічці історії клієнта; у 1С не потрапляє. Клієнт — за телефоном або за заявкою (без них — поточна заявка розмови). Виконається після підтвердження.',
      input_schema: {
        type: 'object', additionalProperties: false,
        properties: {
          phone: { type: 'string', description: 'Телефон клієнта' },
          requestId: { type: 'string', description: 'id заявки клієнта' },
          text: { type: 'string', description: 'Текст нотатки — зміст слів власника, без вигадок, до 2000 символів' },
        },
        required: ['text'],
      },
    },
    {
      name: 'propose_send_sms',
      description: 'ЗАПРОПОНУВАТИ надіслати клієнту SMS (платно). Текст складай УКРАЇНСЬКОЮ (навіть якщо власник пише російською), ввічливо і коротко — до 300 символів, лише факти від власника, без посилань, якщо їх не просили; відправник SMS уже «RUNFERRY», підпис не потрібен. Клієнт — за телефоном або за заявкою. Сервер покаже номер, текст і кількість SMS; надішле лише після підтвердження.',
      input_schema: {
        type: 'object', additionalProperties: false,
        properties: {
          phone: { type: 'string', description: 'Телефон клієнта' },
          requestId: { type: 'string', description: 'id заявки клієнта' },
          text: { type: 'string', description: 'Готовий текст SMS українською' },
        },
        required: ['text'],
      },
    },
    {
      name: 'propose_create_repair',
      description: 'ЗАПРОПОНУВАТИ створити ремонт: НАША заявка (без 1С) і ТТН Нової Пошти «до сервісу» за шаблоном посилки центру. Потрібні: телефон, ПІБ, центр, скарга; розмір посилки — якщо в центру є і мала, і велика; населений пункт і номер відділення НП клієнта, звідки він відправить кораблик (або noClientAddress, якщо власник сказав, що невідомо). Спершу виклич get_client — там ПІБ і останнє відділення. Чого бракує — спитай. Виконається після підтвердження.',
      input_schema: {
        type: 'object', additionalProperties: false,
        properties: {
          phone: { type: 'string', description: 'Телефон клієнта' },
          clientName: { type: 'string', description: 'ПІБ клієнта (прізвище, імʼя, по батькові — що відомо)' },
          centerId: { type: 'string', description: 'id сервісного центру зі списку в інструкції' },
          parcelSize: { type: 'string', enum: ['small', 'big'], description: 'small — мала посилка, big — велика' },
          complaint: { type: 'string', description: 'Несправність / скарга українською, як описав власник' },
          boat: { type: 'string', description: 'Модель кораблика, якщо відома' },
          city: { type: 'string', description: 'Населений пункт клієнта для Нової Пошти — українською, у називному відмінку («Буча», «Ірпінь»)' },
          area: { type: 'string', description: 'Область українською («Київська») — лише щоб розрізнити однакові назви' },
          warehouse: { type: 'string', description: 'Номер відділення НП клієнта («3») або його назва' },
          noClientAddress: { type: 'boolean', description: 'true — власник сказав, що відділення клієнта невідоме: ТТН піде від адреси з шаблону' },
          declaredValue: { type: 'number', description: 'Оголошена вартість, грн (1–20000); не вказано — 300' },
          notifyClient: { type: 'boolean', description: 'SMS клієнту з номером ТТН (типово так); false — якщо власник сказав «без SMS»' },
        },
        required: ['phone', 'centerId', 'complaint'],
      },
    },
  ]
  const TOOL_NAMES = new Set(TOOLS.map((t) => t.name))
  const handles = (name) => TOOL_NAMES.has(name)
  const isAgentType = (type) => AGENT_ACTION_TYPES.includes(type)

  // Блок системної інструкції для власника (центри — щоб «на Бучу» стало centerId).
  const promptBlock = async () => {
    let centers = []
    try { centers = await loadCenters() } catch (e) { console.error('staffAgent centers:', e && e.message) }
    return [
      'ДІЇ ВЛАСНИКА (доступні лише власнику; інші співробітники їх не мають). Для них заявка не обовʼязкова — досить телефону клієнта (правило «спершу потрібна конкретна заявка» стосується лише змін у заявках). Як і решта змін — через propose_*, з підтвердженням кнопкою.',
      '• Нотатка про клієнта — propose_add_client_note. Зберігається в нашій стрічці історії клієнта, у 1С не потрапляє.',
      '• SMS клієнту — propose_send_sms. Текст українською, коротко, лише факти від власника. Покажи текст у відповіді.',
      '• Ремонт — propose_create_repair: наша заявка без 1С + ТТН «до сервісу» за шаблоном центру. Спершу get_client за телефоном (ПІБ і останнє відділення звідти). «На Бучу», «в Бучу» — центр Буча. «Маленька/мала посилка» — parcelSize small, «велика» — big.',
      '• «Що по клієнту…», «які нотатки», «що ми йому писали» — get_client; стисло перелічи нотатки й останні події.',
      `Сервісні центри (centerId): ${centers.length ? centers.map((c) => `${c.name} — ${c.id}`).join('; ') : 'не вдалося завантажити'}.`,
    ].join('\n')
  }

  // ---- Підготовка дій (propose_*) ----

  const prepareNote = async (p, session) => {
    const text = oneText(p.text, NOTE_MAX_LEN)
    if (!text) return { error: 'Порожня нотатка.' }
    if (text.length > NOTE_MAX_LEN) return { error: `Нотатка задовга (до ${NOTE_MAX_LEN} символів).` }
    const who = await resolveClient(p, session)
    if (who.error) return who
    const name = await nameFor(who)
    return {
      type: 'add_client_note', requestId: who.requestId,
      params: { entryId: `hn_${crypto.randomUUID()}`, phone: who.phone, requestId: who.requestId, text, clientName: name || null, chatId: session ? String(session.id) : null },
      summary: `Записати нотатку про клієнта ${fmtPhone(who.phone)}${name ? ` (${name})` : ''}: «${clip(text, 300)}${text.length > 300 ? '…' : ''}»`,
    }
  }

  const prepareSms = async (p, session) => {
    const text = oneText(p.text, SMS_MAX_LEN)
    const len = [...text].length
    if (!text) return { error: 'Порожній текст SMS.' }
    if (len > SMS_MAX_LEN) return { error: `Текст задовгий: максимум ${SMS_MAX_LEN} символів — скоротіть.` }
    if (RU_ONLY.test(text)) return { error: 'Текст SMS має бути українською (у ньому є літери ы/э/ъ/ё). Перепиши українською.' }
    if (!notifyClient) return { error: 'Надсилання SMS не налаштовано на сервері.' }
    const who = await resolveClient(p, session)
    if (who.error) return who
    if (!isUaMobile(who.phone)) return { error: 'SMS — лише на український номер +380…' }
    const limit = await smsLimitProblem(who.phone)
    if (limit) return { error: limit }
    const name = await nameFor(who)
    const segments = smsSegments(text)
    return {
      type: 'send_sms', requestId: who.requestId,
      params: { phone: who.phone, requestId: who.requestId, text, segments, clientName: name || null },
      summary: `Надіслати SMS на ${fmtPhone(who.phone)}${name ? ` (${name})` : ''} — ${segments} SMS:\n«${text}»`,
    }
  }

  const prepareRepair = async (p) => {
    const phone = normPhone(p.phone)
    if (!isUaMobile(phone)) return { error: 'Вкажіть мобільний телефон клієнта (+380…).' }
    const centers = await loadCenters()
    const center = await getDoc('serviceCenters', String(p.centerId || ''))
    if (!center || center.active === false || !center.name) return { error: `Невідомий сервісний центр. Є: ${centers.map((c) => c.name).join(', ')}.` }
    const complaint = oneText(p.complaint, COMPLAINT_MAX_LEN)
    if (!complaint) return { error: 'Опишіть несправність (скаргу клієнта).' }
    if (complaint.length > COMPLAINT_MAX_LEN) return { error: `Скарга задовга (до ${COMPLAINT_MAX_LEN} символів).` }
    const size = p.parcelSize === 'small' || p.parcelSize === 'big' ? p.parcelSize : null
    const picked = await pickTemplate(center, size)
    if (picked.error) return picked
    const tpl = picked.tpl
    const npOk = npOfTemplate(tpl)
    if (npOk.error) return npOk

    const prev = await requestsByPhone(phone)
    const clientName = oneText(p.clientName, 120) || (prev.find((r) => r.clientName) || {}).clientName || ''
    if (!clientName) return { error: 'Вкажіть ПІБ клієнта (прізвище та імʼя) — у нас його ще немає.' }

    const senderIsClient = (tpl.senderTarget || 'service') === 'client'
    let addr = null
    if (String(p.city || '').trim()) {
      if (!String(p.warehouse || '').trim()) return { error: `Вкажіть номер відділення Нової Пошти клієнта в «${p.city}».` }
      try {
        addr = await resolveNpAddress(npOk.npc.apiKey, { city: String(p.city).trim(), area: String(p.area || '').trim(), warehouse: String(p.warehouse).trim() })
      } catch (e) {
        console.error('staffAgent np address:', e && e.message)
        return { error: 'Не вдалося звернутися до Нової Пошти для пошуку відділення. Спробуйте ще раз.' }
      }
      if (addr.error) return addr
    } else if (!p.noClientAddress) {
      const r = prev.find((x) => x.clientCityRef && x.clientWarehouseRef)
      if (r) addr = { cityRef: r.clientCityRef, cityName: r.clientCityName || '', warehouseRef: r.clientWarehouseRef, warehouseName: r.clientWarehouseName || '', fromRequest: r.id }
    }
    if (senderIsClient && !addr && !p.noClientAddress) {
      return { error: 'Вкажіть населений пункт і номер відділення Нової Пошти клієнта, звідки він відправить кораблик (або скажіть, що невідомо — тоді ТТН піде від адреси з шаблону).' }
    }

    const notify = p.notifyClient !== false && !!notifyClient
    if (notify) {
      const limit = await smsLimitProblem(phone)
      if (limit) return { error: `${limit} Можна створити ремонт без SMS (notifyClient=false).` }
    }
    if (await readCount(`repairs_${kyivDay()}`) >= LIMITS.repairsPerDay) return { error: `Денний ліміт створення ремонтів через бота (${LIMITS.repairsPerDay}) вичерпано.` }

    const cost = normalizeCost(p.declaredValue)
    const payerIsSender = senderIsClient || tpl.payerType === 'sender'
    const boat = oneText(p.boat, 120)
    const requestId = repairRequestId(new Date(), ID_PREFIX)
    const smsPreview = REPAIR_SMS_TEMPLATE.replace('{ttn}', '<номер ТТН>')
    const route = senderIsClient && addr
      ? `відправник — клієнт: ${addr.cityName}, ${addr.warehouseName}${addr.fromRequest ? ` (з заявки ${addr.fromRequest})` : ''}`
      : senderIsClient ? 'відділення клієнта невідоме — адреса відправника з шаблону' : 'адреса відправника — з шаблону'
    const lines = [
      'Створити ремонт (наша заявка, без 1С):',
      `• центр: ${center.name}`,
      `• клієнт: ${clientName}, ${fmtPhone(phone)}`,
      `• скарга: ${clip(complaint, 300)}${complaint.length > 300 ? '…' : ''}`,
      boat ? `• кораблик: ${boat}` : null,
      `• посилка: ${SIZE_LABELS[tpl.size] || tpl.size} (шаблон «${tpl.name}»${npOk.fop && npOk.fop.name ? `, ${npOk.fop.name}` : ''}${picked.others && picked.others.length ? `; є ще: ${picked.others.map((t) => `«${t.name}»`).join(', ')}` : ''})`,
      `• ТТН до сервісу: ${route}; доставку оплачує ${payerIsSender ? 'відправник' : 'отримувач (сервіс)'}`,
      addr && addr.otherCities && addr.otherCities.length ? `  (є й інші населені пункти з такою назвою: ${addr.otherCities.join('; ')} — якщо не той, назвіть область)` : null,
      `• оголошена вартість: ${cost} грн`,
      notify ? `• SMS клієнту з номером ТТН: «${smsPreview}» (${smsSegments(REPAIR_SMS_TEMPLATE.replace('{ttn}', '20450000000000'))} SMS)` : '• SMS клієнту: не надсилати',
    ].filter(Boolean)
    return {
      type: 'create_repair', requestId: null,
      params: {
        requestId, phone, clientName: clip(clientName, 120), centerId: center.id, centerName: center.name,
        templateId: tpl.id, templateName: tpl.name || '', size: tpl.size || null, complaint, boat: boat || null,
        client: addr ? { cityRef: addr.cityRef, cityName: addr.cityName, warehouseRef: addr.warehouseRef, warehouseName: addr.warehouseName } : null,
        declaredValue: cost, notify, smsTemplate: REPAIR_SMS_TEMPLATE,
      },
      summary: lines.join('\n'),
    }
  }

  // Виконати інструмент агента. ctx: { staff, session, pending: {value} } — як у staffBotCore.runTool.
  const runTool = async (name, input, ctx) => {
    const { staff, session } = ctx
    const p = input || {}
    if (!agentAllowed(staff)) return { error: 'Ця дія доступна лише власнику.' }
    if (name === 'get_client') return getClient(staff, p, session)
    if (ctx.pending.value) return { error: 'Інша дія вже очікує підтвердження. Спочатку підтвердіть або скасуйте її.' }
    let prep
    if (name === 'propose_add_client_note') prep = await prepareNote(p, session)
    else if (name === 'propose_send_sms') prep = await prepareSms(p, session)
    else if (name === 'propose_create_repair') prep = await prepareRepair(p)
    else return { error: `Невідомий інструмент ${name}` }
    if (prep.error) return { error: prep.error }
    const id = newId(8)
    const action = {
      id, type: prep.type, params: prep.params,
      // Після створення ремонту поточною стає нова заявка (staffBot.applyPending бере action.requestId).
      requestId: prep.type === 'create_repair' ? prep.params.requestId : (prep.requestId || null),
      summary: prep.summary, createdAt: nowIso(),
    }
    ctx.pending.value = action
    // Фокус розмови — на цьому клієнті: заявка дії (якщо є) або лише номер. Заявка іншого клієнта перестає бути
    // поточною, щоб наступне «надішли йому» не пішло не тому. Новий ремонт стане поточним після підтвердження.
    session.currentRequestId = prep.requestId || null
    session.currentClientPhone = prep.params.phone
    return { ok: true, pendingConfirmation: true, summary: action.summary, note: 'Дію підготовлено. Власник має підтвердити її кнопкою під повідомленням.' }
  }

  // ---- Виконання після підтвердження ----

  const applyNote = async (staff, action) => {
    const p = action.params || {}
    if (!/^hn_[\w-]{8,64}$/.test(String(p.entryId || '')) || !p.phone || !p.text) return fail('INVALID', 'Пошкоджена дія — опишіть нотатку ще раз.')
    const ref = col('clientHistory').doc(p.entryId)
    const entry = historyEntry({
      phone: p.phone, kind: 'note', sub: 'staff', text: p.text, author: authorOf(staff),
      source: noteSource(p), requestId: p.requestId,
    })
    const created = await adminDb.runTransaction(async (tx) => {
      const s = await tx.get(ref)
      if (s.exists) return false
      tx.set(ref, entry)
      return true
    })
    const who = `${fmtPhone(p.phone)}${p.clientName ? ` (${p.clientName})` : ''}`
    if (!created) return { ok: true, code: 'DUPLICATE', text: `ℹ️ Цю нотатку про клієнта ${who} уже збережено.` }
    return { ok: true, code: 'CREATED', text: `✅ Нотатку збережено: клієнт ${who}.` }
  }

  const applySms = async (staff, action) => {
    const p = action.params || {}
    if (!isUaMobile(p.phone) || !p.text) return fail('INVALID', 'Пошкоджена дія — опишіть SMS ще раз.')
    const rec = await sendSmsNow({ staff, phone: p.phone, text: p.text, requestId: p.requestId, clientKey: `${KEY_PREFIX}-${action.id}` })
    if (rec.status === 'limit') return fail('LIMIT', `SMS не надіслано: ${rec.error}.`)
    // Той самий ключ уже надіслано або саме надсилається іншим викликом (журнал notifications ідемпотентний).
    if (rec.skipped) return { ok: true, code: 'DUPLICATE', text: 'ℹ️ Це SMS уже надіслано (або саме надсилається) — повторно не надсилаю.' }
    if (rec.unknown) {
      return { ok: false, code: 'SMS_UNKNOWN', text: `⚠️ Невідомо, чи пішло SMS: шлюз не відповів (${rec.error}). Перевірте журнал оповіщень${p.requestId ? ' у картці заявки' : ''}, перш ніж надсилати ще раз.` }
    }
    if (rec.status !== 'sent') return fail('SMS_FAILED', `SMS не надіслано: ${rec.error || 'помилка шлюзу'}. Можна попросити надіслати ще раз.`)
    return { ok: true, code: 'SENT', text: `✅ SMS надіслано на ${fmtPhone(p.phone)}${p.clientName ? ` (${p.clientName})` : ''}, ${p.segments || smsSegments(p.text)} SMS.` }
  }

  const applyRepair = async (staff, action) => {
    const p = action.params || {}
    const id = String(p.requestId || '')
    if (!ID_RE.test(id) || !isUaMobile(p.phone) || !p.centerId || !p.templateId) return fail('INVALID', 'Пошкоджена дія — опишіть ремонт ще раз.')
    const link = requestLink(id)
    // Шаблон і ФОП — свіжі: між пропозицією й підтвердженням їх могли вимкнути.
    const tpl = await getDoc('npTemplates', p.templateId)
    if (!tpl || tpl.active === false || (tpl.scenario || 'incoming') !== 'incoming') return fail('NO_TEMPLATE', `Шаблон посилки «${p.templateName}» більше недоступний — нічого не створено. Опишіть ремонт ще раз.`)
    const npOk = npOfTemplate(tpl)
    if (npOk.error) return fail('NO_NP_KEY', `${npOk.error} Нічого не створено.`)
    const { fop, npc } = npOk

    // 1) Заявка + місце в денному ліміті — однією транзакцією (повтор тієї ж дії заявку не дублює).
    const srRef = col('serviceRequests').doc(id)
    const cRef = counterRef(`repairs_${kyivDay()}`)
    const now = nowIso()
    const addr = p.client || null
    const doc = {
      id, createdAt: now, updatedAt: now, createdBy: staff.email || staff.uid, createdVia: VIA, createdByUid: staff.uid,
      status: 'new', sessionId: null, externalRequestId: null,
      clientName: p.clientName, clientPhone: p.phone, serviceCenterId: p.centerId,
      ...(addr ? { clientCityRef: addr.cityRef, clientCityName: addr.cityName, clientWarehouseRef: addr.warehouseRef, clientWarehouseName: addr.warehouseName } : {}),
      ...(p.boat ? { boat: p.boat } : {}),
      complaint: p.complaint, parcelSize: p.size || null, npTemplateId: tpl.id,
    }
    let step
    try {
      step = await adminDb.runTransaction(async (tx) => {
        const s = await tx.get(srRef)
        if (s.exists) return { existing: s.data() }
        const c = await tx.get(cRef)
        const n = c.exists ? Number(c.data().count) || 0 : 0
        if (n >= LIMITS.repairsPerDay) return { limit: true }
        tx.set(cRef, { count: n + 1, updatedAt: now }, { merge: true })
        tx.set(srRef, doc)
        return { created: true }
      })
    } catch (e) {
      // До Нової Пошти не дійшли: повтор тієї ж дії безпечний (та сама заявка, той самий id).
      console.error('staffAgent repair create:', id, e && e.message)
      return { ...fail('ERROR', 'Не вдалося записати заявку (збій бази). ТТН не створювалась.'), retryable: true }
    }
    if (step.limit) return fail('LIMIT', `Денний ліміт створення ремонтів через бота (${LIMITS.repairsPerDay}) вичерпано — нічого не створено.`)
    // Чужа заявка з тим самим номером (збіг випадкового хвоста) — не «дубль», а відмова без змін.
    if (step.existing && (step.existing.createdVia !== VIA || step.existing.clientPhone !== p.phone)) {
      return fail('ID_COLLISION', 'Номер заявки збігся з іншою заявкою — нічого не створено. Опишіть ремонт ще раз.')
    }
    if (step.existing) {
      if (step.existing.waybillNumber) return { ok: true, code: 'DUPLICATE', text: `ℹ️ Ремонт уже створено: заявка ${id}, ТТН ${step.existing.waybillNumber}. Повторно не створюю.\n${link}` }
      if (step.existing.npAttempt) return fail('TTN_UNKNOWN', `Заявку ${id} створено, але чи створилась ТТН — невідомо (попередня спроба обірвалась). Перевірте кабінет Нової Пошти; ТТН можна створити в картці заявки.\n${link}`)
      // Заявка є, а ТТН точно не створена (попередній відкат не вдався) — пробуємо ТТН ще раз.
    }
    // Відкат свіжої заявки, коли ТТН ТОЧНО немає: прибрати заявку (лише нашу і без ТТН) і повернути місце в ліміті —
    // щоб відмова НП не лишала заявки-сироти «нова, без ТТН», а повтор тією ж кнопкою створив усе з нуля.
    const rollback = async () => {
      try {
        await adminDb.runTransaction(async (tx) => {
          const s = await tx.get(srRef)
          const c = await tx.get(cRef)
          const cur = s.exists ? s.data() : null
          if (!cur || cur.createdVia !== VIA || cur.waybillNumber) return
          tx.delete(srRef)
          if (step.created && c.exists) tx.set(cRef, { count: Math.max(0, (Number(c.data().count) || 0) - 1), updatedAt: nowIso() }, { merge: true })
        })
        return true
      } catch (e) {
        console.error('staffAgent repair rollback:', id, e && e.message)
        return false
      }
    }

    // 2) ТТН «до сервісу». Мітка спроби: якщо відповідь НП загубиться, повтор не створить другу накладну.
    try {
      await srRef.set({ npAttempt: { at: nowIso(), by: staff.email || staff.uid }, updatedAt: nowIso() }, { merge: true })
    } catch (e) {
      console.error('staffAgent repair mark:', id, e && e.message)
      const rb = await rollback()
      return rb
        ? { ...fail('ERROR', 'Не вдалося підготувати ТТН (збій бази). Заявку не створено.'), retryable: true }
        : fail('ERROR', `Не вдалося підготувати ТТН (збій бази). Заявка ${id} лишилась без ТТН — створіть ТТН у картці заявки.\n${link}`)
    }
    let out
    try {
      out = await saveInternetDocument({
        np, apiKey: npc.apiKey, npc, tpl, scenario: 'incoming',
        description: `${tpl.description || 'Прикормочний кораблик'} №${id}`.trim().slice(0, 500),
        cost: Number(p.declaredValue) || DEFAULT_COST,
        client: { cityRef: (addr && addr.cityRef) || '', warehouseRef: (addr && addr.warehouseRef) || '', phone: p.phone, name: p.clientName },
        codAmount: 0,
      })
    } catch (e) {
      out = { problem: { message: (e && e.message) || 'збій звʼязку з Новою Поштою', noDocument: !!(e && e.noDocument) } }
    }
    if (out.problem || !out.ttn) {
      const sure = !!(out.problem && out.problem.noDocument)
      console.error('staffAgent ttn:', id, out.problem ? out.problem.code || 'problem' : 'no number')
      const why = out.problem ? out.problem.message : 'Нова Пошта не повернула номер'
      if (!sure) return fail('TTN_UNKNOWN', `Заявку ${id} створено, але відповідь Нової Пошти не отримано (${why}). Перевірте кабінет НП, перш ніж створювати ТТН повторно; ТТН можна створити в картці заявки.\n${link}`)
      // Накладної точно немає: відкат заявки, і та сама кнопка повторить усе (з тим самим номером заявки).
      if (await rollback()) {
        return { ...fail('TTN_FAILED', `ТТН не створено: ${why}. Заявку теж не створено — нічого не змінилось. Якщо причина в шаблоні «${tpl.name}», виправте його на порталі й повторіть.`), retryable: true }
      }
      await srRef.set({ npAttempt: null, updatedAt: nowIso() }, { merge: true }).catch(() => {})
      return fail('TTN_FAILED', `ТТН не створено: ${why}. Заявка ${id} лишилась без ТТН — створіть ТТН у картці заявки.\n${link}`)
    }
    const ttn = String(out.ttn)
    try {
      const t = nowIso()
      await srRef.set({
        waybillNumber: ttn, npDocRef: out.doc.Ref || null, npScenario: 'incoming',
        npCostOnSite: out.doc.CostOnSite || null, npEstimatedDelivery: out.doc.EstimatedDeliveryDate || null,
        npCodAmount: 0, npFopId: fop.id || null, npCreatedBy: staff.email || staff.uid || null, npCreatedAt: t,
        npAttempt: null, updatedAt: t,
      }, { merge: true })
    } catch (e) {
      console.error('staffAgent ttn save:', id, e && e.message)
      return fail('PARTIAL', `ТТН ${ttn} створено, але не записано в заявку ${id} — впишіть її в картці заявки.\n${link}`)
    }
    await writeHistorySoft(`np_${ttn}`, {
      phone: p.phone, kind: 'ttn', sub: 'to_us', text: `ТТН ${ttn} до сервісу (${p.centerName}) створено — заявка ${id}`,
      author: authorOf(staff), source: { sys: 'np', coll: 'serviceRequests', id }, requestId: id, refs: { ttn },
    })

    // 3) SMS клієнту з номером ТТН (за бажанням). Невдача SMS ремонт не скасовує.
    let smsLine = ''
    if (p.notify) {
      const rec = await sendSmsNow({ staff, phone: p.phone, text: String(p.smsTemplate || REPAIR_SMS_TEMPLATE).replace('{ttn}', ttn), requestId: id, clientKey: `${KEY_PREFIX}-${action.id}-ttn` })
      smsLine = rec.status === 'sent'
        ? (rec.skipped ? '\nSMS клієнту з номером ТТН уже надсилалось.' : '\nSMS клієнту з номером ТТН надіслано.')
        : rec.unknown
          ? `\n⚠️ Невідомо, чи пішло SMS клієнту (шлюз не відповів: ${rec.error}) — перевірте журнал оповіщень у картці заявки, перш ніж повідомляти номер ТТН ще раз.`
          : `\n⚠️ SMS клієнту не надіслано: ${rec.error || 'помилка'} — повідомте номер ТТН іншим способом.`
    }
    return {
      ok: true, code: 'CREATED',
      text: `✅ Ремонт створено: заявка ${id}, центр ${p.centerName}.\nТТН до сервісу: ${ttn} (${SIZE_LABELS[p.size] || 'посилка'}${p.size ? ' посилка' : ''}).${smsLine}\nУ 1С цього ремонту немає.\n${link}`,
    }
  }

  // Повертає { ok, code, text }. Технічна помилка нотатки — без коду (повтор безпечний: id нотатки фіксований);
  // SMS і ремонт — з кодом ERROR, щоб бот не пропонував повтор тією ж кнопкою (могли піти SMS чи накладна).
  const applyAgentAction = async (staff, action) => {
    if (!agentAllowed(staff)) return fail('FORBIDDEN', 'Ця дія доступна лише власнику.')
    try {
      if (action.type === 'add_client_note') return await applyNote(staff, action)
      if (action.type === 'send_sms') return await applySms(staff, action)
      if (action.type === 'create_repair') return await applyRepair(staff, action)
      return fail('UNKNOWN', 'Невідома дія.')
    } catch (e) {
      console.error('staffAgent apply', action.type, e && e.message)
      if (action.type === 'add_client_note') return { ok: false, text: '⛔ Технічна помилка під час збереження нотатки. Спробуйте ще раз.' }
      return fail('ERROR', `Технічна помилка${action.type === 'create_repair' ? ` (заявка ${action.params && action.params.requestId})` : ''}. Перевірте результат у порталі, перш ніж повторювати.`)
    }
  }

  // prepare* — для настільного телефона (deskPhone.js): та сама перевірка й текст картки, без ІІ і сесії бота.
  return { TOOLS, handles, isAgentType, runTool, applyAgentAction, promptBlock, getClient, historyBrief, loadCenters, prepareNote, prepareSms, prepareRepair }
}

export default createStaffAgent
