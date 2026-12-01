// node --test: агент владельца в Telegram-боте сотрудников (server/staffAgent.js через staffBotCore.js и staffBot.js) —
// заметка в ленту клиента, SMS через notifyClient, ремонт без 1С (наша заявка + ТТН «до сервісу» по шаблону центра).
// Фейковые Firestore (в памяти, транзакции по очереди), Нова Пошта, SMS и Claude — без сети и firebase-admin.
import test from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import { createStaffBotCore } from './staffBotCore.js'
import { registerStaffBot } from './staffBot.js'
import { LIMITS, kyivDay, REPAIR_SMS_TEMPLATE, repairRequestId } from './staffAgent.js'

// ---------- запросы к Telegram: никакой сети ----------
const tgSent = []
axios.post = async (url, payload) => { tgSent.push({ method: String(url).split('/').pop(), payload }); return { data: { ok: true, result: { message_id: 1 } } } }
axios.get = async () => ({ data: { ok: true, result: { username: 'rf_staff_bot' } } })
const lastText = () => (tgSent.filter((x) => x.method === 'sendMessage').pop() || {}).payload?.text || ''
const lastKeyboard = () => (tgSent.filter((x) => x.method === 'sendMessage').pop() || {}).payload?.reply_markup

// ---------- фейковый Firestore ----------
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const deepMerge = (dst, src) => {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) deepMerge(dst[k], v)
    else dst[k] = clone(v)
  }
  return dst
}
class FakeDb {
  constructor() { this.data = {}; this.chain = Promise.resolve() }
  col(name) { if (!this.data[name]) this.data[name] = {}; return this.data[name] }
  set(name, id, v, opts) {
    const c = this.col(name)
    if (opts && opts.merge && c[id]) deepMerge(c[id], v)
    else c[id] = clone(v)
  }
  get(name, id) { return clone(this.col(name)[id]) }
  ref(name, id) {
    const db = this
    return {
      id, _col: name,
      async get() { const d = db.col(name)[id]; return { id, exists: !!d, ref: db.ref(name, id), data: () => clone(d) } },
      async set(v, opts) { db.set(name, id, v, opts) },
    }
  }
  collection(name) {
    const db = this
    const q = (filters = [], order = null, lim = null, sel = null) => ({
      where: (f, op, v) => q([...filters, { f, op, v }], order, lim, sel),
      orderBy: (f, dir) => q(filters, { f, dir }, lim, sel),
      limit: (n) => q(filters, order, n, sel),
      select: (...fields) => q(filters, order, lim, fields),
      doc: (id) => db.ref(name, id),
      async get() {
        let rows = Object.entries(db.col(name)).map(([id, d]) => ({ id, d }))
        for (const { f, op, v } of filters) rows = rows.filter(({ d }) => (op === '==' ? d[f] === v : op === 'in' ? v.includes(d[f]) : false))
        rows.sort((a, b) => (order ? String(a.d[order.f] || '').localeCompare(String(b.d[order.f] || '')) * (order.dir === 'desc' ? -1 : 1) : a.id.localeCompare(b.id)))
        if (lim) rows = rows.slice(0, lim)
        const docs = rows.map(({ id, d }) => ({
          id, exists: true, ref: db.ref(name, id),
          data: () => { const c = clone(d); if (!sel) return c; const o = {}; for (const k of sel) if (k in c) o[k] = c[k]; return o },
        }))
        return { empty: !docs.length, docs }
      },
    })
    return q()
  }
  async runTransaction(fn) {
    const prev = this.chain
    let release
    this.chain = new Promise((r) => { release = r })
    await prev
    try {
      return await fn({
        get: (ref) => ref.get(),
        set: (ref, v, opts) => this.set(ref._col, ref.id, v, opts),
        // как Firestore update: документ должен существовать, поля верхнего уровня заменяются целиком
        update: (ref, v) => { const c = this.col(ref._col); if (!c[ref.id]) throw new Error(`no doc ${ref._col}/${ref.id}`); Object.assign(c[ref.id], clone(v)) },
        delete: (ref) => { delete this.col(ref._col)[ref.id] },
      })
    } finally { release() }
  }
}

// ---------- подменённый Claude ----------
const anthropic = { queue: [], messages: { create: async (req) => {
  const next = anthropic.queue.shift()
  if (!next) throw new Error('no scripted response')
  return typeof next === 'function' ? next(req) : next
} } }
const toolCall = (name, input, id = 't1') => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 10, output_tokens: 5 } })
const endTurn = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } })
const buildUsage = (u = {}) => ({ model: 'test', inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.001 })

// ---------- подменённые SMS (notifyClient), Нова Пошта и ФОП ----------
const notifyCalls = []
let notifyMode = 'sent'
const notifyClient = async (args) => {
  notifyCalls.push(args)
  if (notifyMode === 'throw') throw new Error('journal write failed')
  const id = args.serviceRequestId && args.clientKey ? `ntf-${args.serviceRequestId}-custom-${args.clientKey}` : `ntf-auto-${notifyCalls.length}`
  if (notifyMode === 'timeout') return { id, status: 'failed', channel: 'sms', error: 'timeout of 15000ms exceeded' }
  return notifyMode === 'sent' ? { id, status: 'sent', channel: 'sms', via: 'sms', error: null } : { id, status: 'failed', channel: 'sms', error: 'NOT_ENOUGH_CREDITS' }
}
const POSTOMAT = '95dc212d-479c-4ffb-a8ab-8c1b9073d0bc'
const npCalls = []
let npMode = 'ok'
let npAddrMode = 'ok'
let ttnSeq = 0
const np = async (apiKey, model, method, props) => {
  npCalls.push({ apiKey, model, method, props })
  if (model === 'Address' && npAddrMode === 'fail') return { success: false, errors: ['API key expired'] }
  if (model === 'Address' && method === 'searchSettlements') {
    return { success: true, data: [{ Addresses: [
      { Present: 'с. Буча, Інша обл.', MainDescription: 'Буча', Area: 'Інша', DeliveryCity: 'city-bucha-v', Warehouses: 1 },
      { Present: 'м. Буча, Бучанський р-н, Київська обл.', MainDescription: 'Буча', Area: 'Київська', DeliveryCity: 'city-bucha', Warehouses: 12 },
      { Present: 'смт Без НП', MainDescription: 'Буча', Area: 'Нічия', DeliveryCity: '', Warehouses: 0 },
    ] }] }
  }
  if (model === 'Address' && method === 'getWarehouses') {
    return { success: true, data: [
      { Ref: 'wh-3', Number: '3', Description: 'Відділення №3 (до 30 кг): вул. Тестова, 1', TypeOfWarehouse: 'branch' },
      { Ref: 'pm-33', Number: '33', Description: 'Поштомат №33', TypeOfWarehouse: POSTOMAT },
    ] }
  }
  if (model === 'InternetDocument' && method === 'save') {
    if (npMode === 'reject') return { success: false, errors: ['Weight is invalid'] }
    if (npMode === 'timeout') throw new Error('timeout of 20000ms exceeded')
    ttnSeq++
    return { success: true, data: [{ Ref: `doc-${ttnSeq}`, IntDocNumber: `2045000000000${ttnSeq}`, CostOnSite: 85, EstimatedDeliveryDate: '03.12.2026' }] }
  }
  return { success: false, errors: [`unexpected ${model}.${method}`] }
}
const saves = () => npCalls.filter((c) => c.method === 'save')
const FOPS = {
  'fop-1': { id: 'fop-1', name: 'ФОП Тест', novaPoshta: { apiKey: 'np-key', senderRef: 'snd', contactRef: 'cnt', cityRef: 'city-fop', warehouseRef: 'wh-fop', senderPhone: '380500000000' } },
  'fop-nokey': { id: 'fop-nokey', name: 'ФОП без ключа', novaPoshta: {} },
}
const resolveFop = (id) => FOPS[id] || null

// ---------- данные ----------
const db = new FakeDb()
const seedDoc = (name, id, d) => db.set(name, id, { id, ...d })
const now = new Date().toISOString()
for (const [id, u] of Object.entries({
  'u-owner': { email: 'admin@runferry.de', displayName: 'Власник', role: 'owner', active: true, centers: [], telegramUserId: 111 },
  'u-dir': { email: 'dir@x', displayName: 'Директор', role: 'director', active: true, centers: [{ centerId: 'cBucha', perms: [] }], telegramUserId: 222 },
  'u-master': { email: 'master@x', displayName: 'Майстер', role: 'master', active: true, centers: [{ centerId: 'cBucha', perms: ['view', 'actual'] }], telegramUserId: 333 },
})) seedDoc('users', id, u)
seedDoc('serviceCenters', 'cBucha', { name: 'Буча', active: true, externalId: '000000001' })
seedDoc('serviceCenters', 'cKat', { name: 'Катрина', active: true })
seedDoc('serviceCenters', 'cEmpty', { name: 'Харків', active: true })
seedDoc('serviceCenters', 'cOld', { name: 'Закритий', active: false })
const tplBase = { scenario: 'incoming', senderTarget: 'client', recipientTarget: 'service', fopId: 'fop-1', weight: 5, seatsAmount: 1, description: 'Кораблик на ремонт', payerType: 'sender', cod: false, active: true }
seedDoc('npTemplates', 'tpl-small', { ...tplBase, name: 'Буча мала', serviceCenterId: 'cBucha', size: 'small' })
seedDoc('npTemplates', 'tpl-big', { ...tplBase, name: 'Буча велика', serviceCenterId: 'cBucha', size: 'big', weight: 20 })
seedDoc('npTemplates', 'tpl-ret', { ...tplBase, name: 'Буча повернення', serviceCenterId: 'cBucha', size: 'small', scenario: 'return' })
seedDoc('npTemplates', 'tpl-kat', { ...tplBase, name: 'Катрина мала', serviceCenterId: 'cKat', size: 'small', fopId: 'fop-nokey' })
seedDoc('serviceRequests', 'sr-1', {
  createdAt: '2026-10-01T10:00:00.000Z', clientName: 'Петренко Іван', clientPhone: '+380673833000', boat: 'Solo V3', complaint: 'не працює мотор',
  status: 'in_work', serviceCenterId: 'cBucha', clientCityRef: 'city-irpin', clientCityName: 'м. Ірпінь', clientWarehouseRef: 'wh-7', clientWarehouseName: 'Відділення №7',
})

const core = createStaffBotCore({ adminDb: db, anthropic, AI_MODEL: 'test', buildUsage, siteUrl: 'https://my.runferry.com', notifyClient, resolveFop, np })
const agent = core.agent
const S = {}
const ctxOf = (staff, session) => ({ staff, session, pending: { value: null } })
const propose = async (staff, name, input, session = { id: 'chat-x', messages: [], currentRequestId: null }) => {
  const ctx = ctxOf(staff, session)
  const r = await agent.runTool(name, input, ctx)
  return { r, action: ctx.pending.value, session }
}
const day = kyivDay()

test('setup: owner, director, master resolved by Telegram id', async () => {
  S.owner = await core.resolveStaffByTelegram(111)
  S.dir = await core.resolveStaffByTelegram(222)
  S.master = await core.resolveStaffByTelegram(333)
  assert.deepEqual([S.owner.role, S.dir.role, S.master.role], ['owner', 'director', 'master'])
})

test('only the owner gets the agent tools and the owner block; others keep the old bot', async () => {
  anthropic.queue.push((req) => {
    const names = req.tools.map((t) => t.name)
    for (const n of ['get_client', 'propose_add_client_note', 'propose_send_sms', 'propose_create_repair']) assert.ok(names.includes(n), n)
    assert.match(req.system, /ДІЇ ВЛАСНИКА/)
    assert.match(req.system, /Буча — cBucha/)
    assert.doesNotMatch(req.system, /Закритий/, 'неактивний центр не показуємо')
    return endTurn('Привіт!')
  })
  await core.aiTurn({ session: await core.loadSession('chat-own'), staff: S.owner, text: 'привіт' })
  anthropic.queue.push((req) => {
    assert.ok(!req.tools.some((t) => t.name === 'propose_send_sms' || t.name === 'get_client'))
    assert.doesNotMatch(req.system, /ДІЇ ВЛАСНИКА/)
    return endTurn('Привіт!')
  })
  await core.aiTurn({ session: await core.loadSession('chat-dir'), staff: S.dir, text: 'привіт' })
  // Навіть якщо модель «вигадає» інструмент агента — відмова, нічого не готується.
  const { r, action } = await propose(S.dir, 'propose_send_sms', { phone: '0673833000', text: 'Добрий день' })
  assert.match(r.error, /лише власнику/)
  assert.equal(action, null)
  const forged = { id: 'forged-1', type: 'add_client_note', params: { entryId: 'hn_forged-0000', phone: '+380673833000', text: 'x' } }
  assert.equal((await core.applyAction(S.master, forged)).code, 'FORBIDDEN')
  assert.equal(db.get('clientHistory', 'hn_forged-0000'), undefined)
})

test('note: client by phone; apply writes the clientHistory entry of the shared schema; repeat is a duplicate', async () => {
  const { r, action } = await propose(S.owner, 'propose_add_client_note', { phone: '067 383 3000', text: 'Просив дзвонити після 18:00' })
  assert.ok(r.pendingConfirmation, r.error)
  assert.match(action.summary, /\+380 67 383 30 00 \(Петренко Іван\).*Просив дзвонити після 18:00/)
  assert.equal(db.get('clientHistory', action.params.entryId), undefined, 'до підтвердження нічого не записано')
  const a = await core.applyAction(S.owner, action)
  assert.ok(a.ok, a.text)
  const e = db.get('clientHistory', action.params.entryId)
  assert.match(action.params.entryId, /^hn_[0-9a-f-]{36}$/)
  assert.equal(e.phone, '+380673833000')
  assert.deepEqual([e.kind, e.sub, e.direction, e.visibility, e.atPrecision], ['note', 'staff', null, 'staff', 'second'])
  assert.equal(e.text, 'Просив дзвонити після 18:00')
  assert.deepEqual(e.author, { uid: 'u-owner', name: 'Власник', role: 'owner' })
  assert.deepEqual(e.source, { sys: 'staffbot', coll: 'staffBotSessions', id: 'chat-x' })
  assert.equal(e.requestId, null)
  assert.equal((await core.applyAction(S.owner, action)).code, 'DUPLICATE')
})

test('note: the current request of the conversation gives the phone; a phone that does not match the request is refused', async () => {
  const session = { id: 'chat-n2', messages: [], currentRequestId: 'sr-1' }
  const { action } = await propose(S.owner, 'propose_add_client_note', { text: 'Гарантійний випадок' }, session)
  assert.equal(action.params.phone, '+380673833000')
  assert.equal(action.params.requestId, 'sr-1')
  assert.ok((await core.applyAction(S.owner, action)).ok)
  assert.equal(db.get('clientHistory', action.params.entryId).requestId, 'sr-1')
  const bad = await propose(S.owner, 'propose_add_client_note', { phone: '0501112233', requestId: 'sr-1', text: 'x' })
  assert.match(bad.r.error, /не збігається/)
  assert.match((await propose(S.owner, 'propose_add_client_note', { phone: '12345', text: 'x' })).r.error, /розпізнати номер/)
  assert.match((await propose(S.owner, 'propose_add_client_note', { phone: '0673833000', text: '   ' })).r.error, /Порожня/)
})

test('get_client: names, requests, last NP address and the client feed; get_request adds the feed for the owner only', async () => {
  const c = await agent.runTool('get_client', { phone: '+38 (067) 383-30-00' }, ctxOf(S.owner, { id: 'c', messages: [] }))
  assert.equal(c.phone, '+380673833000')
  assert.deepEqual(c.names, ['Петренко Іван'])
  assert.equal(c.requests[0].id, 'sr-1')
  assert.deepEqual(c.lastNpAddress, { city: 'м. Ірпінь', warehouse: 'Відділення №7', fromRequest: 'sr-1' })
  assert.equal(c.history.total, 2)
  assert.ok(c.history.entries.some((x) => x.kind === 'note' && /18:00/.test(x.text)))
  assert.match(c.history.entries[0].at, /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/, 'київський час, а не UTC-рядок')
  // прихована помилкова запис не показується
  db.set('clientHistory', 'hn_hidden-0001', { phone: '+380673833000', at: now, kind: 'note', text: 'помилка', hidden: { at: now, by: 'x' } })
  assert.equal((await agent.runTool('get_client', { phone: '0673833000' }, ctxOf(S.owner, { id: 'c', messages: [] }))).history.total, 2)
  // get_request: власнику — стрічка клієнта, майстру — ні
  const ownerReq = await (async () => {
    anthropic.queue.push(toolCall('get_request', { requestId: 'sr-1' }), (req) => {
      const res = JSON.parse(req.messages[req.messages.length - 1].content[0].content)
      assert.equal(res.clientHistory.total, 2)
      return endTurn('ok')
    })
    return core.aiTurn({ session: await core.loadSession('chat-gr1'), staff: S.owner, text: 'що по заявці' })
  })()
  assert.equal(ownerReq.reply, 'ok')
  anthropic.queue.push(toolCall('get_request', { requestId: 'sr-1' }), (req) => {
    const res = JSON.parse(req.messages[req.messages.length - 1].content[0].content)
    assert.equal(res.clientHistory, undefined)
    return endTurn('ok')
  })
  await core.aiTurn({ session: await core.loadSession('chat-gr2'), staff: S.master, text: 'що по заявці' })
})

test('SMS: Ukrainian only, length cap, preview with the number of SMS; sending goes through notifyClient as SMS only', async () => {
  assert.match((await propose(S.owner, 'propose_send_sms', { phone: '0673833000', text: 'Ваша посылка уже в Буче' })).r.error, /українською/)
  assert.match((await propose(S.owner, 'propose_send_sms', { phone: '0673833000', text: 'а'.repeat(301) })).r.error, /максимум 300/)
  assert.match((await propose(S.owner, 'propose_send_sms', { phone: '+48 600 000 000', text: 'Добрий день' })).r.error, /розпізнати номер/, 'лише українські номери')
  const { r, action } = await propose(S.owner, 'propose_send_sms', { phone: '0673833000', text: 'Добрий день! Ваша посилка вже в Бучі, завтра почнемо ремонт.' })
  assert.ok(r.pendingConfirmation, r.error)
  assert.match(action.summary, /Надіслати SMS на \+380 67 383 30 00 \(Петренко Іван\) — 1 SMS:\n«Добрий день!/)
  assert.equal(notifyCalls.length, 0, 'до підтвердження нічого не надіслано')
  const a = await core.applyAction(S.owner, action)
  assert.equal(a.code, 'SENT', a.text)
  const call = notifyCalls[notifyCalls.length - 1]
  assert.deepEqual([call.event, call.smsOnly, call.phone, call.clientKey, call.serviceRequestId], ['custom', true, '+380673833000', `tg-${action.id}`, null])
  assert.equal(call.meta.source, 'staff-bot')
  const mark = db.get('clientHistory', 'nt_ntf-auto-1')
  assert.deepEqual([mark.kind, mark.sub, mark.direction], ['message', 'sms', 'out'])
  assert.match(mark.text, /^SMS: Добрий день!/)
  assert.deepEqual(mark.source, { sys: 'notify', coll: 'notifications', id: 'ntf-auto-1' })
  assert.equal(db.get('staffBotCounters', `sms_${day}`).count, 1)
  assert.equal(db.get('staffBotCounters', `smsphone_380673833000_${day}`).count, 1)
})

test('SMS: a failed send returns the counter and is NOT offered again with the same button', async () => {
  const env = { ...process.env }
  process.env.TELEGRAM_STAFF_BOT_TOKEN = 'tok'; process.env.TELEGRAM_STAFF_WEBHOOK_SECRET = 'sec'
  let bot
  try { bot = registerStaffBot({ post() {}, get() {} }, { adminDb: db, anthropic, AI_MODEL: 'test', buildUsage, siteUrl: 'https://my.runferry.com', notifyClient, resolveFop, np }) } finally { process.env = env }
  const chat = 9101
  anthropic.queue.push(toolCall('propose_send_sms', { requestId: 'sr-1', text: 'Добрий день! Кораблик готовий.' }), endTurn('Надсилаю SMS. Підтвердіть.'))
  await bot.handleMessage({ chat: { id: chat, type: 'private' }, from: { id: 111 }, text: 'отправь ему смс что кораблик готов' })
  assert.match(lastText(), /🔸 Надіслати SMS/)
  const pa = db.get('staffBotSessions', String(chat)).pendingAction
  assert.equal(pa.params.requestId, 'sr-1')
  notifyMode = 'failed'
  try {
    await bot.handleCallback({ id: 'cb1', from: { id: 111 }, data: `sb:ok:${pa.id}`, message: { message_id: 5, chat: { id: chat, type: 'private' } } })
  } finally { notifyMode = 'sent' }
  assert.match(lastText(), /SMS не надіслано/)
  assert.equal(lastKeyboard(), undefined, 'без кнопок повтору')
  assert.equal(db.get('staffBotSessions', String(chat)).pendingAction, null)
  assert.equal(db.get('staffBotSessions', String(chat)).currentRequestId, 'sr-1')
  assert.equal(db.get('staffBotCounters', `smsphone_380673833000_${day}`).count, 1, 'невдала спроба місце в ліміті не займає')
})

test('SMS: per-number daily limit blocks the proposal', async () => {
  db.set('staffBotCounters', `smsphone_380671112233_${day}`, { count: LIMITS.smsPerPhoneDay })
  assert.match((await propose(S.owner, 'propose_send_sms', { phone: '0671112233', text: 'Добрий день' })).r.error, /ліміт 3 на добу/)
})

test('/help: the owner sees the owner block, the director does not', async () => {
  const env = { ...process.env }
  process.env.TELEGRAM_STAFF_BOT_TOKEN = 'tok'; process.env.TELEGRAM_STAFF_WEBHOOK_SECRET = 'sec'
  let bot
  try { bot = registerStaffBot({ post() {}, get() {} }, { adminDb: db, anthropic, AI_MODEL: 'test', buildUsage, notifyClient, resolveFop, np }) } finally { process.env = env }
  await bot.handleMessage({ chat: { id: 9201, type: 'private' }, from: { id: 111 }, text: '/help' })
  assert.match(lastText(), /Лише для власника:[\s\S]*створи ремонт на Бучу/)
  await bot.handleMessage({ chat: { id: 9202, type: 'private' }, from: { id: 222 }, text: '/help' })
  assert.doesNotMatch(lastText(), /Лише для власника/)
})

test('repair: template by center and size; ambiguous size, a center without templates and a FOP without NP key are explained', async () => {
  const base = { phone: '0673833000', centerId: 'cBucha', complaint: 'не працює кермо', city: 'Буча', warehouse: '3' }
  assert.match((await propose(S.owner, 'propose_create_repair', base)).r.error, /мала чи велика/)
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, centerId: 'cEmpty', parcelSize: 'small' })).r.error, /немає шаблону посилки «до сервісу»[\s\S]*np-templates/)
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, centerId: 'cKat', parcelSize: 'small' })).r.error, /ключем Нової Пошти/)
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, centerId: 'cOld', parcelSize: 'small' })).r.error, /Невідомий сервісний центр/)
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, parcelSize: 'small', warehouse: '33' })).r.error, /не знайдено відділення №33.*поштомати/)
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, parcelSize: 'small', warehouse: '' })).r.error, /номер відділення/)
})

test('repair: proposal resolves the client, NP branch (no postomats) and shows the full card; nothing is written before confirmation', async () => {
  const { r, action } = await propose(S.owner, 'propose_create_repair', { phone: '067 383 30 00', centerId: 'cBucha', parcelSize: 'small', complaint: 'не працює кермо', city: 'Буча', warehouse: 'відділення 3' })
  assert.ok(r.pendingConfirmation, r.error)
  const p = action.params
  assert.match(p.requestId, /^sr-tg-\d{6}-[0-9A-Z]{4}$/)
  assert.equal(action.requestId, p.requestId)
  assert.deepEqual([p.clientName, p.phone, p.centerId, p.templateId, p.size, p.declaredValue, p.notify], ['Петренко Іван', '+380673833000', 'cBucha', 'tpl-small', 'small', 300, true])
  assert.deepEqual(p.client, { cityRef: 'city-bucha', cityName: 'м. Буча, Бучанський р-н, Київська обл.', warehouseRef: 'wh-3', warehouseName: 'Відділення №3 (до 30 кг): вул. Тестова, 1' })
  for (const re of [/наша заявка, без 1С/, /центр: Буча/, /Петренко Іван, \+380 67 383 30 00/, /посилка: мала \(шаблон «Буча мала», ФОП Тест\)/,
    /відправник — клієнт: м\. Буча.*Відділення №3/, /оплачує відправник/, /інші населені пункти.*с\. Буча, Інша обл\./, /SMS клієнту з номером ТТН: «RunFerry: заявку на ремонт прийнято/]) {
    assert.match(action.summary, re)
  }
  assert.equal(db.get('serviceRequests', p.requestId), undefined)
  assert.equal(saves().length, 0)
  S.repairAction = action
})

test('repair: confirmation creates our request, the incoming TTN by the template, the feed mark and the SMS with the TTN; a repeat does not create a second TTN', async () => {
  const action = S.repairAction
  const id = action.params.requestId
  const a = await core.applyAction(S.owner, action)
  assert.equal(a.code, 'CREATED', a.text)
  const sr = db.get('serviceRequests', id)
  assert.deepEqual([sr.status, sr.serviceCenterId, sr.clientPhone, sr.clientName, sr.createdVia, sr.createdBy, sr.externalRequestId, sr.parcelSize],
    ['new', 'cBucha', '+380673833000', 'Петренко Іван', 'telegram-bot', 'admin@runferry.de', null, 'small'])
  assert.deepEqual([sr.clientCityRef, sr.clientWarehouseRef, sr.complaint], ['city-bucha', 'wh-3', 'не працює кермо'])
  assert.deepEqual([sr.waybillNumber, sr.npScenario, sr.npFopId, sr.npAttempt, sr.npCodAmount], ['20450000000001', 'incoming', 'fop-1', null, 0])
  const save = saves()[0]
  assert.equal(save.apiKey, 'np-key')
  assert.deepEqual([save.props.CitySender, save.props.SenderAddress, save.props.Sender, save.props.PayerType, save.props.Cost, save.props.Weight],
    ['city-bucha', 'wh-3', 'snd', 'Sender', '300', '5'])
  assert.deepEqual([save.props.CityRecipient, save.props.RecipientAddress], ['city-fop', 'wh-fop'])
  assert.equal(save.props.Description, `Кораблик на ремонт №${id}`)
  const mark = db.get('clientHistory', 'np_20450000000001')
  assert.deepEqual([mark.kind, mark.sub, mark.requestId, mark.refs.ttn, mark.source.sys], ['ttn', 'to_us', id, '20450000000001', 'np'])
  const sms = notifyCalls[notifyCalls.length - 1]
  assert.equal(sms.text, REPAIR_SMS_TEMPLATE.replace('{ttn}', '20450000000001'))
  assert.deepEqual([sms.serviceRequestId, sms.clientKey, sms.smsOnly], [id, `tg-${action.id}-ttn`, true])
  assert.ok(db.get('clientHistory', `nt_ntf-${id}-custom-tg-${action.id}-ttn`))
  assert.match(a.text, /Ремонт створено: заявка sr-tg-[\s\S]*ТТН до сервісу: 20450000000001 \(мала посилка\)[\s\S]*SMS клієнту з номером ТТН надіслано[\s\S]*У 1С цього ремонту немає[\s\S]*\/service-request\/sr-tg-/)
  assert.equal(db.get('staffBotCounters', `repairs_${day}`).count, 1)
  // повтор тієї ж дії (подвійне натискання, інший інстанс) — без другої накладної і другого SMS
  const before = notifyCalls.length
  const again = await core.applyAction(S.owner, action)
  assert.equal(again.code, 'DUPLICATE')
  assert.equal(saves().length, 1)
  assert.equal(notifyCalls.length, before)
})

test('repair: NP refusal rolls the fresh request back (no orphan) and the same action retries; a lost NP answer blocks a blind retry', async () => {
  const mk = async () => (await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'big', complaint: 'не світить фара', notifyClient: false })).action
  const savesBefore = saves().length
  // відмова НП (накладної точно немає)
  const a1 = await mk()
  const lastRepair = S.repairAction.params.requestId // найновіша заявка клієнта з відділенням — щойно створений ремонт
  assert.ok(a1.summary.includes(`з заявки ${lastRepair}`), 'відділення взято з останньої заявки клієнта')
  assert.match(a1.summary, /SMS клієнту: не надсилати/)
  npMode = 'reject'
  const countBefore = db.get('staffBotCounters', `repairs_${day}`).count
  let r = await core.applyAction(S.owner, a1)
  npMode = 'ok'
  assert.equal(r.code, 'TTN_FAILED')
  assert.equal(r.retryable, true)
  assert.match(r.text, /Weight is invalid[\s\S]*Заявку теж не створено/)
  assert.equal(db.get('serviceRequests', a1.params.requestId), undefined, 'заявки-сироти немає')
  assert.equal(db.get('staffBotCounters', `repairs_${day}`).count, countBefore, 'місце в ліміті повернуто')
  r = await core.applyAction(S.owner, a1)
  assert.equal(r.code, 'CREATED', r.text)
  assert.ok(db.get('serviceRequests', a1.params.requestId).waybillNumber)
  assert.equal(db.get('serviceRequests', a1.params.requestId).clientWarehouseRef, 'wh-3')
  // загублена відповідь НП (таймаут самого save): невідомо, чи є накладна — повтор не створює другу наосліп
  const a2 = await mk()
  npMode = 'timeout'
  r = await core.applyAction(S.owner, a2)
  npMode = 'ok'
  assert.equal(r.code, 'TTN_UNKNOWN')
  assert.ok(db.get('serviceRequests', a2.params.requestId).npAttempt)
  const n = saves().length
  assert.equal((await core.applyAction(S.owner, a2)).code, 'TTN_UNKNOWN')
  assert.equal(saves().length, n, 'другого save немає')
  assert.equal(n - savesBefore, 3)
})

test('repair: a new client needs a name and an address, or an explicit «address unknown» (TTN from the template sender)', async () => {
  const base = { phone: '0991234567', centerId: 'cBucha', parcelSize: 'small', complaint: 'не вмикається' }
  assert.match((await propose(S.owner, 'propose_create_repair', base)).r.error, /ПІБ/)
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, clientName: 'Коваль Олена' })).r.error, /населений пункт і номер відділення/)
  const { r, action } = await propose(S.owner, 'propose_create_repair', { ...base, clientName: 'Коваль Олена', noClientAddress: true, declaredValue: 5000 })
  assert.ok(r.pendingConfirmation, r.error)
  assert.match(action.summary, /відділення клієнта невідоме/)
  assert.match(action.summary, /оголошена вартість: 5000 грн/)
  const a = await core.applyAction(S.owner, action)
  assert.equal(a.code, 'CREATED', a.text)
  const save = saves()[saves().length - 1]
  assert.deepEqual([save.props.CitySender, save.props.SenderAddress, save.props.Cost], ['city-fop', 'wh-fop', '5000'])
  const sr = db.get('serviceRequests', action.params.requestId)
  assert.equal(sr.clientCityRef, undefined)
})

test('repair: daily limit and a template disabled between proposal and confirmation create nothing', async () => {
  const { action } = await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'тест', notifyClient: false })
  db.set('npTemplates', 'tpl-small', { active: false }, { merge: true })
  const r = await core.applyAction(S.owner, action)
  db.set('npTemplates', 'tpl-small', { active: true }, { merge: true })
  assert.equal(r.code, 'NO_TEMPLATE')
  assert.equal(db.get('serviceRequests', action.params.requestId), undefined)
  db.set('staffBotCounters', `repairs_${day}`, { count: LIMITS.repairsPerDay })
  assert.match((await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'тест' })).r.error, /ліміт створення ремонтів/)
  assert.equal((await core.applyAction(S.owner, action)).code, 'LIMIT')
  assert.equal(db.get('serviceRequests', action.params.requestId), undefined)
})

test('repair: the area picks between same-named settlements («Київська область» → Київська)', async () => {
  db.set('staffBotCounters', `repairs_${day}`, { count: 0 })
  const base = { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'тест', city: 'Буча', warehouse: '3', notifyClient: false }
  const kyiv = await propose(S.owner, 'propose_create_repair', { ...base, area: 'Київська область' })
  assert.equal(kyiv.action.params.client.cityRef, 'city-bucha')
  assert.doesNotMatch(kyiv.action.summary, /інші населені пункти/)
  const other = await propose(S.owner, 'propose_create_repair', { ...base, area: 'Інша обл.' })
  assert.equal(other.action.params.client.cityRef, 'city-bucha-v')
  assert.match((await propose(S.owner, 'propose_create_repair', { ...base, area: 'Львівська' })).r.error, /не знайшла населений пункт «Буча» \(Львівська\)/)
})

test('repair: a foreign request under the same id is never treated as «already created»', async () => {
  const { action } = await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'тест', notifyClient: false })
  seedDoc('serviceRequests', action.params.requestId, { createdAt: now, clientPhone: '+380501112233', status: 'new', waybillNumber: '20459999999999' })
  const n = saves().length
  const r = await core.applyAction(S.owner, action)
  assert.equal(r.code, 'ID_COLLISION')
  assert.equal(saves().length, n)
  assert.equal(db.get('serviceRequests', action.params.requestId).clientPhone, '+380501112233', 'чужу заявку не змінено')
})

// ---------- через транспорт бота (кнопки, повтор) ----------
const makeBot = () => {
  const env = { ...process.env }
  process.env.TELEGRAM_STAFF_BOT_TOKEN = 'tok'; process.env.TELEGRAM_STAFF_WEBHOOK_SECRET = 'sec'
  try { return registerStaffBot({ post() {}, get() {} }, { adminDb: db, anthropic, AI_MODEL: 'test', buildUsage, siteUrl: 'https://my.runferry.com', notifyClient, resolveFop, np }) } finally { process.env = env }
}
const msg = (chatId, fromId, text) => ({ chat: { id: chatId, type: 'private' }, from: { id: fromId }, text })
const cb = (chatId, fromId, data) => ({ id: `cb-${Math.random()}`, from: { id: fromId }, data, message: { message_id: 5, chat: { id: chatId, type: 'private' } } })

test('repair through the bot: an NP refusal brings back the SAME button; pressing it again gives one request with a TTN, no orphan', async () => {
  const bot = makeBot()
  const chat = 9301
  anthropic.queue.push(toolCall('propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'не працює кермо', notifyClient: false }), endTurn('Створюю ремонт. Підтвердіть.'))
  await bot.handleMessage(msg(chat, 111, 'создай ремонт на бучу маленькая посылка не работает руль 0673833000'))
  const pa = db.get('staffBotSessions', String(chat)).pendingAction
  assert.equal(pa.type, 'create_repair')
  const before = Object.keys(db.col('serviceRequests')).length
  npMode = 'reject'
  try { await bot.handleCallback(cb(chat, 111, `sb:ok:${pa.id}`)) } finally { npMode = 'ok' }
  assert.match(lastText(), /ТТН не створено[\s\S]*Заявку теж не створено[\s\S]*Можна повторити тією ж кнопкою/)
  assert.equal(lastKeyboard().inline_keyboard[0][0].callback_data, `sb:ok:${pa.id}`)
  assert.equal(Object.keys(db.col('serviceRequests')).length, before, 'після відмови НП заявок не додалось')
  await bot.handleCallback(cb(chat, 111, `sb:ok:${pa.id}`))
  assert.match(lastText(), /Ремонт створено/)
  assert.equal(Object.keys(db.col('serviceRequests')).length, before + 1)
  assert.ok(db.get('serviceRequests', pa.params.requestId).waybillNumber)
  assert.equal(db.get('staffBotSessions', String(chat)).currentRequestId, pa.params.requestId)
})

test('SMS: no answer from the gateway (timeout, journal failure) is «unknown»: no retry button, the limit slot stays taken', async () => {
  const key = `smsphone_380505550001_${day}`
  for (const mode of ['timeout', 'throw']) {
    const { action } = await propose(S.owner, 'propose_send_sms', { phone: '0505550001', text: 'Добрий день! Тест.' })
    const before = (db.get('staffBotCounters', key) || {}).count || 0
    notifyMode = mode
    let r
    try { r = await core.applyAction(S.owner, action) } finally { notifyMode = 'sent' }
    assert.equal(r.code, 'SMS_UNKNOWN', mode)
    assert.match(r.text, /Невідомо, чи пішло SMS[\s\S]*перш ніж надсилати ще раз/)
    assert.equal(r.retryable, undefined)
    assert.equal(db.get('staffBotCounters', key).count, before + 1, 'місце в ліміті не звільнено')
  }
  // а точна відмова шлюзу місце звільняє
  const { action } = await propose(S.owner, 'propose_send_sms', { phone: '0505550002', text: 'Добрий день!' })
  notifyMode = 'failed'
  let r
  try { r = await core.applyAction(S.owner, action) } finally { notifyMode = 'sent' }
  assert.equal(r.code, 'SMS_FAILED')
  assert.match(r.text, /NOT_ENOUGH_CREDITS/)
  assert.equal(db.get('staffBotCounters', `smsphone_380505550002_${day}`).count, 0)
})

test('repair: the template assigned to the center comes first, like the portal button; same-size alternatives are listed', async () => {
  seedDoc('npTemplates', 'tpl-shared', { ...tplBase, name: 'Загальний малий', serviceCenterId: 'cOther', size: 'small' })
  seedDoc('npTemplates', 'tpl-small-2', { ...tplBase, name: 'Буча мала 2', serviceCenterId: 'cBucha', size: 'small' })
  db.set('serviceCenters', 'cBucha', { incomingTtnTemplateId: 'tpl-shared' }, { merge: true })
  try {
    const { action } = await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'тест', notifyClient: false })
    assert.equal(action.params.templateId, 'tpl-shared')
    assert.match(action.summary, /шаблон «Загальний малий», ФОП Тест; є ще: «Буча мала», «Буча мала 2»/)
    const big = await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'big', complaint: 'тест', notifyClient: false })
    assert.equal(big.action.params.templateId, 'tpl-big', 'призначений шаблон іншого розміру не заважає')
  } finally {
    db.set('serviceCenters', 'cBucha', { incomingTtnTemplateId: null }, { merge: true })
    db.set('npTemplates', 'tpl-small-2', { active: false }, { merge: true })
  }
})

test('repair: an NP refusal during the branch lookup is reported as such, not as «not found»', async () => {
  npAddrMode = 'fail'
  try {
    const { r } = await propose(S.owner, 'propose_create_repair', { phone: '0673833000', centerId: 'cBucha', parcelSize: 'small', complaint: 'тест', city: 'Буча', warehouse: '3' })
    assert.match(r.error, /Нова Пошта не відповіла на пошук населеного пункту \(API key expired\)[\s\S]*ключ НП/)
  } finally { npAddrMode = 'ok' }
})

test('conversation focus: an action by another phone moves off the old request; get_client of a client without requests makes him current', async () => {
  const session = { id: 'chat-focus', messages: [], currentRequestId: 'sr-1' }
  const n1 = await propose(S.owner, 'propose_add_client_note', { phone: '0631112233', text: 'Новий клієнт' }, session)
  assert.equal(n1.action.params.requestId, null)
  assert.deepEqual([session.currentRequestId, session.currentClientPhone], [null, '+380631112233'])
  const s1 = await propose(S.owner, 'propose_send_sms', { text: 'Добрий день!' }, session)
  assert.equal(s1.action.params.phone, '+380631112233', '«йому» — новий клієнт, а не клієнт старої заявки')
  // номер клієнта поточної заявки — дія привʼязується до неї
  const s2 = { id: 'chat-focus2', messages: [], currentRequestId: 'sr-1' }
  assert.equal((await propose(S.owner, 'propose_add_client_note', { phone: '067 383 30 00', text: 'Той самий' }, s2)).action.params.requestId, 'sr-1')
  const s3 = { id: 'chat-focus3', messages: [], currentRequestId: 'sr-1' }
  await agent.runTool('get_client', { phone: '0631112233' }, ctxOf(S.owner, s3))
  assert.deepEqual([s3.currentRequestId, s3.currentClientPhone], [null, '+380631112233'])
  anthropic.queue.push((req) => { assert.match(req.system, /ПОТОЧНИЙ КЛІЄНТ \(контекст розмови\): телефон \+380631112233/); return endTurn('ok') })
  assert.equal((await core.aiTurn({ session: s3, staff: S.owner, text: 'що ще' })).reply, 'ok')
})

test('feed rule for all writers: a repeated id updates only the content, service fields stay (hidden, links, onec, createdAt…)', async () => {
  const { action } = await propose(S.owner, 'propose_send_sms', { requestId: 'sr-1', text: 'Добрий день! Повтор запису.' })
  const id = `nt_ntf-sr-1-custom-tg-${action.id}`
  // запис уже є: її створила й приховала інша сторона (проєкція журналу, звірка) і склеїла з копією 1С
  const service = { createdAt: '2020-01-01T00:00:00.000Z', links: [{ sys: 'onec', coll: 'history', id: 'oc_x' }], onec: { key9: '673833000' },
    importBatch: 'b-1', hidden: { at: '2020-01-02T00:00:00.000Z', by: 'u-owner', reason: 'дубль' }, expireAt: '2029-01-01T00:00:00.000Z', visibility: 'client' }
  db.set('clientHistory', id, { phone: '+380673833000', at: '2020-01-01T00:00:00.000Z', kind: 'message', sub: 'sms', text: 'старий текст',
    source: { sys: 'notify', coll: 'notifications', id: 'x', path: 'notifications/x' }, refs: { notificationId: 'x', extra: 1 }, ...service })
  const r = await core.applyAction(S.owner, action)
  assert.equal(r.code, 'SENT', r.text)
  const e = db.get('clientHistory', id)
  for (const [k, v] of Object.entries(service)) assert.deepEqual(e[k], v, `службове поле ${k} не змінилось`)
  assert.equal(e.text, 'SMS: Добрий день! Повтор запису.')
  assert.deepEqual(e.source, { sys: 'notify', coll: 'notifications', id: `ntf-sr-1-custom-tg-${action.id}` }, 'source замінено цілком, без чужого path')
  assert.deepEqual(e.refs, { notificationId: `ntf-sr-1-custom-tg-${action.id}` })
  assert.equal(e.requestId, 'sr-1')
})

test('repair ids are readable and dated by Kyiv time', () => {
  assert.match(repairRequestId(new Date('2026-12-31T22:30:00Z')), /^sr-tg-270101-[0-9A-Z]{4}$/)
})
