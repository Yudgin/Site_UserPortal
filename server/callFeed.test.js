import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import {
  normalizeFeedSettings, classifyCall, renderStart, renderFinal, clientInfo, fmtDur, kyivTime, phoneShown, esc,
  internalLabel, makeTelegram, registerCallFeed, historyFrom, historyLines,
} from './callFeed.js'
import { registerTelegramBot } from './telegram.js'

// ---------- підробки ----------

// Firestore у пам'яті: шляхи 'a/b/c/d', get/set(merge)/create, where(==, >=, in).limit().get().
function memDb(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]))
  const writes = []
  const docRef = (path) => ({
    id: path.split('/').pop(),
    path,
    get: async () => ({ id: path.split('/').pop(), exists: store.has(path), data: () => (store.has(path) ? structuredClone(store.get(path)) : undefined) }),
    set: async (v, opts) => {
      writes.push({ path, v: structuredClone(v), merge: !!opts?.merge })
      if (opts?.merge) {
        const cur = store.get(path) || {}
        const deep = (a, b) => {
          const out = { ...a }
          for (const [k, x] of Object.entries(b)) out[k] = x && typeof x === 'object' && !Array.isArray(x) && !(x instanceof Date) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k]) ? deep(a[k], x) : x
          return out
        }
        store.set(path, deep(cur, structuredClone(v)))
      } else store.set(path, structuredClone(v))
    },
    create: async (v) => {
      if (store.has(path)) throw Object.assign(new Error('6 ALREADY_EXISTS: Document already exists'), { code: 6 })
      writes.push({ path, v: structuredClone(v), create: true })
      store.set(path, structuredClone(v))
    },
    collection: (name) => col(`${path}/${name}`),
  })
  const query = (cpath, filters) => ({
    where: (f, op, want) => query(cpath, [...filters, [f, op, want]]),
    limit: () => query(cpath, filters),
    get: async () => {
      const prefix = `${cpath}/`
      const docs = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .filter(([, v]) => filters.every(([f, op, want]) => (op === '==' ? v[f] === want : op === '>=' ? v[f] != null && v[f] >= want : op === 'in' ? want.includes(v[f]) : false)))
        .map(([k, v]) => ({ id: k.split('/').pop(), exists: true, data: () => structuredClone(v) }))
      return { docs, size: docs.length, empty: !docs.length }
    },
  })
  const col = (cpath) => ({ doc: (id) => docRef(`${cpath}/${id || `auto${Math.random().toString(36).slice(2, 8)}`}`), ...query(cpath, []) })
  // Транзакція без ізоляції — достатньо для одного процесу тестів (voicemail.js: захоплення й збереження).
  const runTransaction = async (fn) => fn({ get: (ref) => ref.get(), set: (ref, v, opts) => ref.set(v, opts) })
  return { collection: (name) => col(name), store, writes, get: (p) => store.get(p), runTransaction }
}

// Telegram: записує виклики; sendMessage → message_id по черзі.
function fakeTg({ fail = null } = {}) {
  const calls = []
  let mid = 100
  const call = async (method, body) => {
    calls.push({ method, body })
    if (fail && fail(method, body)) return { ok: false, code: 400, description: 'Bad Request: test failure' }
    if (method === 'sendMessage') return { ok: true, result: { message_id: ++mid, chat: { id: body.chat_id } } }
    if (method === 'createForumTopic') return { ok: true, result: { message_thread_id: body.name === 'Вхідні' ? 11 : 12 } }
    if (method === 'getMe') return { ok: true, result: { username: 'RunferryAssistance_Bot' } }
    return { ok: true, result: true }
  }
  return {
    calls,
    call,
    send: async (chatId, threadId, text) => call('sendMessage', { chat_id: chatId, text, ...(threadId ? { message_thread_id: threadId } : {}) }),
    edit: async (chatId, messageId, text) => call('editMessageText', { chat_id: chatId, message_id: messageId, text }),
  }
}

const ENV = { TELEGRAM_BOT_TOKEN: 'TG-TOKEN', PAYMENTS_ADMIN_TOKEN: 'ADM', OWNER_TELEGRAM_CHAT_ID: '777000111' }
const NOW = Date.parse('2026-12-02T08:45:00Z') // 10:45 за Києвом
const sec = (iso) => String(Math.floor(Date.parse(iso) / 1000))
const FEED = { enabled: true, chatId: '-1001234567890', threads: { incoming: 11, outgoing: 12 }, since: '2026-12-02T06:00:00Z' }

// Записи статистики Binotel у справжньому вигляді (list-of-calls-for-period, 2026-12-01/02; номери вигадані)
const REC_BOT = {
  companyID: '18017', generalCallID: '7032292574', callID: '7032292574', startTime: sec('2026-12-02T08:30:04Z'), callType: '0',
  internalNumber: '901', externalNumber: '0671234567', waitsec: '0', billsec: '134', disposition: 'ANSWER', recordingStatus: 'uploaded',
  employeeData: { name: 'Yevhen' }, pbxNumberData: { number: '0679278039', name: 'runferry.com.ua' },
  historyData: [{ waitsec: '0', billsec: '134', disposition: 'ANSWER', internalNumber: '901', employeeData: { name: 'Yevhen' } }],
}
const REC_VM = {
  generalCallID: '7032286394', startTime: sec('2026-12-02T08:20:54Z'), callType: '0', internalNumber: '', externalNumber: '0505550011',
  waitsec: 58, billsec: 0, disposition: 'VM-SUCCESS', pbxNumberData: { number: '0679278039' }, employeeData: [],
  historyData: [
    { waitsec: '58', billsec: '0', disposition: 'VM-SUCCESS', internalNumber: '', employeeData: [] },
    { waitsec: '0', billsec: '0', disposition: 'CHANUNAVAIL', internalNumber: '906', employeeData: { name: 'Call' } },
    { waitsec: '0', billsec: '0', disposition: 'CHANUNAVAIL', internalNumber: '901', employeeData: { name: 'Yevhen' } },
  ],
}
const REC_OUT = {
  generalCallID: '7027910317', startTime: sec('2026-12-02T08:23:17Z'), callType: '1', internalNumber: '906', externalNumber: '0951234575',
  waitsec: '21', billsec: '60', disposition: 'ANSWER', pbxNumberData: { number: '0679278039' }, employeeData: { name: 'Call' },
  historyData: [{ waitsec: '21', billsec: '60', disposition: 'ANSWER', pbxNumberData: { number: '0679278039' } }],
}
const SR = { clientName: 'Петренко Іван', clientPhone: '+380671234567', status: 'in_work', stage: 'diagnosed', onec: { number: '0000558' }, boat: 'Runferry X', complaint: 'Не крутиться правий гвинт', createdAt: '2026-11-28T10:00:00Z' }

// Binotel: list-of-calls — list; history-by-external-number — history[номер]; online-calls — online().
const mount = (db, { tg = fakeTg(), list = [], history = {}, online = () => [], env = ENV, extra = {} } = {}) => {
  const binotelCalls = []
  const byId = (arr) => Object.fromEntries(arr.map((x) => [x.generalCallID, x]))
  const feed = registerCallFeed(null, {
    adminDb: db, env, telegram: tg, now: () => NOW, log: () => {}, siteUrl: 'https://my.runferry.com', liveTimers: false,
    voicemail: null, // розшифровку голосової пошти тестуємо окремо (підробка через extra)
    binotel: async (method, body) => {
      binotelCalls.push({ method, body })
      if (method === 'stats/history-by-external-number') return { status: 'success', callDetails: byId(history[body.externalNumbers[0]] || []) }
      if (method === 'stats/online-calls') return { status: 'success', callDetails: online() }
      return { status: 'success', callDetails: byId(typeof list === 'function' ? list() : list) }
    },
    ...extra,
  })
  return { feed, tg, binotelCalls, listCalls: () => binotelCalls.filter((c) => c.method === 'stats/list-of-calls-for-period') }
}

// ---------- чисті функції ----------

test('налаштування: типові значення, власник з env, лінії, since', () => {
  const s = normalizeFeedSettings(null, { OWNER_TELEGRAM_CHAT_ID: '777000111' })
  assert.equal(s.enabled, false)
  assert.equal(s.chatId, null)
  assert.deepEqual(s.lines, ['+380679278039', '+380443338049'])
  assert.deepEqual(s.ownerIds, ['777000111'])
  const t = normalizeFeedSettings({ enabled: true, chatId: -100123, threads: { incoming: '7', outgoing: 'x' }, lines: ['0679278039', 'сміття'], ownerIds: ['42'], since: '2026-12-02T06:00:00Z', windowMin: 99999 }, {})
  assert.equal(t.chatId, '-100123')
  assert.deepEqual(t.threads, { incoming: 7, outgoing: null })
  assert.deepEqual(t.lines, ['+380679278039'])
  assert.deepEqual(t.ownerIds, ['42'])
  assert.equal(t.sinceMs, Date.parse('2026-12-02T06:00:00Z'))
  assert.equal(t.windowMin, 1380)
  assert.deepEqual(normalizeFeedSettings({ lines: [] }).lines, []) // [] — свідомо всі лінії
  assert.deepEqual(normalizeFeedSettings({ lines: ['сміття'] }).lines, ['+380679278039', '+380443338049'])
})

test('формат: тривалість, час за Києвом, номер, екранування, підписи ліній', () => {
  assert.equal(fmtDur(45), '45 с')
  assert.equal(fmtDur(134), '2 хв 14 с')
  assert.equal(fmtDur(120), '2 хв')
  assert.equal(fmtDur(3725), '1 год 2 хв')
  assert.equal(kyivTime(Date.parse('2026-12-02T08:30:04Z'), NOW), '10:30')
  assert.equal(kyivTime(Date.parse('2026-12-01T21:12:54Z'), NOW), '01.12 23:12')
  assert.equal(phoneShown('0671234567'), '+380671234567')
  assert.equal(phoneShown('4915112345678'), '+4915112345678')
  assert.equal(phoneShown(''), '')
  assert.equal(esc('<b>&</b>'), '&lt;b&gt;&amp;&lt;/b&gt;')
  const s = normalizeFeedSettings({})
  assert.equal(internalLabel('901', 'Yevhen', s), 'ШІ-бот 901')
  assert.equal(internalLabel('904', 'Олег', s), 'внутр. 904 (Олег)')
  assert.equal(internalLabel('0677000002', '', s), '+380677000002 (переадресація)')
  assert.equal(internalLabel('Стандартне привітання в робочий час', '', s), '«Стандартне привітання в робочий час»')
})

test('класифікація: бот, голосова пошта через 901/906, привітання, оператор, вихідні, SMS', () => {
  const s = normalizeFeedSettings({})
  assert.equal(classifyCall(REC_BOT, s).kind, 'bot')
  const vm = classifyCall(REC_VM, s)
  assert.equal(vm.kind, 'voicemail')
  assert.deepEqual(vm.legs.map((l) => l.internal), ['901', '906', '']) // хронологічно
  assert.equal(classifyCall({ ...REC_VM, disposition: 'VM' }, s).kind, 'voicemail-empty')
  assert.equal(classifyCall({ callType: '0', internalNumber: 'Стандартне привітання в робочий час', disposition: 'CANCEL', waitsec: 8, historyData: [{ internalNumber: 'Стандартне привітання в робочий час', disposition: 'CANCEL' }] }, s).kind, 'greeting-hangup')
  const op = classifyCall({ callType: '0', internalNumber: '906', disposition: 'ANSWER', billsec: 81, waitsec: 12, historyData: [{ internalNumber: '906', disposition: 'ANSWER', billsec: '81' }] }, s)
  assert.equal(op.kind, 'answered')
  assert.equal(op.by.internal, '906')
  // бот переадресував на оператора
  const tr = classifyCall({ callType: '0', internalNumber: '906', disposition: 'ANSWER', billsec: 200, historyData: [{ internalNumber: '906', disposition: 'ANSWER', billsec: '120' }, { internalNumber: '901', disposition: 'TRANSFER', billsec: '80' }] }, s)
  assert.equal(tr.kind, 'answered')
  assert.equal(tr.viaBot, true)
  assert.equal(classifyCall({ callType: '0', disposition: 'NOANSWER', waitsec: 30, historyData: [{ internalNumber: '906', disposition: 'NOANSWER' }] }, s).kind, 'missed')
  assert.equal(classifyCall(REC_OUT, s).kind, 'talk')
  assert.equal(classifyCall({ ...REC_OUT, disposition: 'BUSY', billsec: 0 }, s).kind, 'not-answered')
  assert.equal(classifyCall({ callType: '0', disposition: 'SMS-SUCCESS' }, s).kind, 'skip')
  assert.equal(classifyCall({ callType: '0', disposition: 'ONLINE' }, s).kind, 'in-progress')
})

test('текст: початок і підсумок вхідного з заявкою, голосова пошта, вихідний', () => {
  const s = normalizeFeedSettings({})
  const client = clientInfo({ phone: '+380671234567', lookup: { requests: [{ id: 'sr-1', ...SR }], profile: null, orders: [] }, nowMs: NOW })
  assert.equal(client.name, 'Петренко Іван')
  assert.equal(client.url, 'https://my.runferry.com/service-request/sr-1')
  assert.equal(client.serviceRequestId, 'sr-1')
  const start = renderStart({ direction: 'in', atMs: Date.parse('2026-12-02T08:30:04Z'), nowMs: NOW, line: '+380679278039', routeId: 124749, client, s })
  assert.match(start, /^⏳ <b>Вхідний<\/b> · 10:30 · гаряча лінія/)
  assert.match(start, /👤 <b>Петренко Іван<\/b> · \+380671234567/)
  assert.match(start, /🔧 <a href="https:\/\/my\.runferry\.com\/service-request\/sr-1">Ремонт №558/)
  assert.match(start, /↪️ Йде на: ШІ-бот 901 → оператор 906 → голосова пошта/)

  const done = renderFinal({ rec: REC_BOT, client, s, nowMs: NOW, ai: { summary: 'Суть: питає про <гвинт>\nДомовилися: менеджер передзвонить.\nДалі: Передзвонити клієнту.', callback: true, serviceRequestId: 'sr-1', hasTranscript: true } })
  assert.match(done, /^🤖 <b>Вхідний<\/b> · 10:30/)
  assert.match(done, /⏱ Розмова з ШІ-ботом 901 — 2 хв 14 с/)
  assert.match(done, /<blockquote>Суть: питає про &lt;гвинт&gt;/)
  assert.match(done, /🔁 Потрібен передзвін/)
  assert.match(done, /🎧 Розшифровка і запис — <a href="https:\/\/my\.runferry\.com\/service-request\/sr-1">у заявці<\/a>/)
  assert.match(done, /#передзвонити$/)

  const unknown = clientInfo({ phone: '+380505550011', lookup: { requests: [], profile: null, orders: [] }, nowMs: NOW })
  const vm = renderFinal({ rec: REC_VM, client: unknown, s, nowMs: NOW })
  assert.match(vm, /^📼 <b>Вхідний<\/b> · 10:20 · гаряча лінія/)
  assert.match(vm, /👤 \+380505550011 · <a href="https:\/\/my\.runferry\.com\/client\/380505550011">картка клієнта<\/a>\nℹ️ Немає в базі порталу/)
  assert.match(vm, /⏱ Голосова пошта: залишив повідомлення · чекав 58 с/)
  assert.match(vm, /↪️ ШІ-бот 901 — недоступний → оператор 906 — недоступний → голосова пошта/)
  assert.match(vm, /#голосова_пошта/)

  const out = renderFinal({ rec: REC_OUT, client: { phone: '+380951234575', name: 'Сидоренко Олег', line: 'Останній ремонт №501 · Виконано', url: null, icon: '🔧' }, s, nowMs: NOW })
  assert.match(out, /^✅ <b>Вихідний<\/b> · 10:23 · оператор 906/)
  assert.match(out, /⏱ Розмова 1 хв · гудки 21 с/)
  assert.doesNotMatch(out, /#/)
  const busy = renderFinal({ rec: { ...REC_OUT, disposition: 'BUSY', billsec: 0 }, client: { phone: '+380951234575' }, s, nowMs: NOW })
  assert.match(busy, /^❌ <b>Вихідний/)
  assert.match(busy, /⏱ Зайнято · гудки 21 с/)
  // прихований номер
  assert.match(renderStart({ direction: 'in', atMs: NOW, nowMs: NOW, line: '+380679278039', client: clientInfo({ phone: '' }), s }), /👤 Прихований номер/)
})

// ---------- голосова пошта: розшифровка (voicemail.js) ----------

const VM_DONE = {
  gcid: '7032286394', status: 'done',
  transcript: { text: 'Вітаю! Вчора домовлялися, що сьогодні мене наберуть о другій. Я замовляв Solo V2 <520>.', durationSec: 13.6 },
  ai: { kind: 'message', gist: 'Чекає дзвінка щодо замовлення Solo V2.', next: 'Передзвонити до 14:00', callback: true },
}

test('голосова пошта: суть, дослівно, передзвін і посилання на картку; тиша й автовідповідь — пропущений', () => {
  const s = normalizeFeedSettings({})
  const client = clientInfo({ phone: '+380505550011', lookup: { requests: [], profile: null, orders: [] }, nowMs: NOW })
  assert.equal(client.card, 'https://my.runferry.com/client/380505550011')
  const done = renderFinal({ rec: REC_VM, client, s, nowMs: NOW, vm: VM_DONE })
  assert.match(done, /^📼 <b>Вхідний<\/b>/)
  assert.match(done, /⏱ Голосова пошта: залишив повідомлення · чекав 58 с/)
  assert.match(done, /<blockquote>Суть: Чекає дзвінка щодо замовлення Solo V2\.\nДалі: Передзвонити до 14:00<\/blockquote>/)
  assert.match(done, /🗒 Дослівно \(14 с\):\n<blockquote expandable>Вітаю! .*Solo V2 &lt;520&gt;\.<\/blockquote>/)
  assert.match(done, /🔁 Потрібен передзвін/)
  assert.match(done, /🎧 Прослухати — <a href="https:\/\/my\.runferry\.com\/client\/380505550011">у картці клієнта<\/a>/)
  assert.match(done, /#голосова_пошта #передзвонити$/)

  const auto = renderFinal({ rec: REC_VM, client, s, nowMs: NOW, vm: { status: 'empty', ai: { kind: 'auto' }, transcript: { text: 'Виклик отримано' } } })
  assert.match(auto, /^❌ <b>Вхідний<\/b>/)
  assert.match(auto, /⏱ Голосова пошта: нічого не залишив · чекав 58 с/)
  assert.match(auto, /🔇 Людина нічого не сказала — лише автовідповідь оператора зв’язку/)
  assert.match(auto, /#пропущений$/)
  assert.doesNotMatch(auto, /#голосова_пошта|Дослівно/)
  assert.match(renderFinal({ rec: REC_VM, client, s, nowMs: NOW, vm: { status: 'empty', ai: null } }), /🔇 У повідомленні немає слів/)
  assert.match(renderFinal({ rec: REC_VM, client, s, nowMs: NOW, vm: { status: 'pending' } }), /🎙 Розшифровую повідомлення…/)
  assert.match(renderFinal({ rec: REC_VM, client, s, nowMs: NOW, vm: { status: 'failed' } }), /⚠️ Розшифрувати повідомлення не вдалося\n🎧 Прослухати/)
  assert.match(renderFinal({ rec: REC_VM, client, s, nowMs: NOW, vm: { status: 'timeout' } }), /⚠️ АТС не віддала запис повідомлення/)
  // прихований номер — без посилання на картку
  assert.equal(clientInfo({ phone: '' }).card, null)
  assert.doesNotMatch(renderFinal({ rec: REC_VM, client: clientInfo({ phone: '' }), s, nowMs: NOW, vm: VM_DONE }), /картц|картка/)
})

test('тік: голосова пошта чекає розшифровку (awaiting), потім те саме повідомлення доповнюється текстом', async () => {
  const db = memDb({ 'system/telegramCallFeed': { ...FEED, summaryWaitMin: 60 } }) // дзвінок скінчився 23 хв тому
  const tg = fakeTg()
  let vmState = { gcid: REC_VM.generalCallID, status: 'pending' }
  const steps = []
  const voicemail = { step: async (a) => { steps.push(a); return vmState } }
  const { feed } = mount(db, { tg, list: [REC_VM], extra: { voicemail } })
  const r1 = await feed.tick()
  assert.equal(r1.posted, 1)
  assert.equal(db.get('callFeed/g-7032286394').state, 'awaiting')
  assert.equal(db.get('callFeed/g-7032286394').vmStatus, 'pending')
  assert.match(tg.calls[0].body.text, /🎙 Розшифровую повідомлення…/)
  assert.deepEqual({ gcid: steps[0].gcid, phone: steps[0].phone, recordingStatus: steps[0].recordingStatus, line: steps[0].line }, { gcid: '7032286394', phone: '+380505550011', recordingStatus: '', line: '+380679278039' })
  vmState = VM_DONE
  const r2 = await feed.tick()
  assert.equal(r2.edited, 1)
  const edit = tg.calls.at(-1)
  assert.equal(edit.method, 'editMessageText')
  assert.equal(edit.body.message_id, 101)
  assert.match(edit.body.text, /Суть: Чекає дзвінка/)
  assert.equal(db.get('callFeed/g-7032286394').state, 'done')
  // розшифровка так і не прийшла за summaryWaitMin — підсумок без тексту, більше не чекаємо
  const db2 = memDb({ 'system/telegramCallFeed': { ...FEED, summaryWaitMin: 1 } })
  const m2 = mount(db2, { list: [REC_VM], extra: { voicemail: { step: async () => ({ status: 'pending' }) } } })
  await m2.feed.tick()
  assert.equal(db2.get('callFeed/g-7032286394').state, 'done')
  assert.match(m2.tg.calls[0].body.text, /⚠️ АТС не віддала запис повідомлення/)
})

// ---------- початок дзвінка ----------

test('початок: повідомлення в тему «Вхідні», документ cs-<id події>; вимкнено / тест / чужа лінія / до since — нічого', async () => {
  const db = memDb({ 'system/telegramCallFeed': FEED })
  const { feed, tg } = mount(db)
  const ev = {
    eventId: 'EVT1', at: '2026-12-02T08:30:04.500Z', phone: '+380671234567', routeId: 124749, decision: 'route',
    fields: { requestType: 'apiCallSettings', externalNumber: '0671234567', pbxNumber: '0679278039', callType: '0' },
    lookup: { requests: [{ id: 'sr-1', ...SR }], profile: null, orders: [] },
  }
  assert.equal(await feed.onCallSettings(ev), 'cs-EVT1')
  assert.equal(tg.calls.length, 1)
  assert.equal(tg.calls[0].body.chat_id, '-1001234567890')
  assert.equal(tg.calls[0].body.message_thread_id, 11)
  assert.match(tg.calls[0].body.text, /Петренко Іван/)
  const doc = db.get('callFeed/cs-EVT1')
  assert.equal(doc.type, 'start')
  assert.equal(doc.phoneKey, '+380671234567')
  assert.equal(doc.messageId, 101)
  assert.equal(doc.state, 'sent')

  assert.equal(await feed.onCallSettings({ ...ev, eventId: 'T', test: true }), null)
  assert.equal(await feed.onCallSettings({ ...ev, eventId: 'C', fields: { ...ev.fields, pbxNumber: '0679468531' } }), null) // camarad
  assert.equal(await feed.onCallSettings({ ...ev, eventId: 'O', at: '2026-12-02T05:00:00Z' }), null) // до прив'язки групи
  assert.equal(await feed.onCallSettings({ ...ev, eventId: 'A', fields: { ...ev.fields, callType: '1', internalNumber: 'Звонок 6101233', trunkNumber: '0443338049' } }), null) // застосунок
  // вихідний — у тему «Вихідні» за trunkNumber
  assert.equal(await feed.onCallSettings({ ...ev, eventId: 'OUT', fields: { requestType: 'apiCallSettings', externalNumber: '0951234575', internalNumber: '906', trunkNumber: '0679278039', callType: '1' }, lookup: null }), 'cs-OUT')
  assert.equal(tg.calls.at(-1).body.message_thread_id, 12)
  assert.match(tg.calls.at(-1).body.text, /⏳ <b>Вихідний<\/b> · 10:30 · оператор 906/)
  assert.equal(tg.calls.length, 2)

  const off = memDb({ 'system/telegramCallFeed': { ...FEED, enabled: false } })
  const m2 = mount(off)
  assert.equal(await m2.feed.onCallSettings(ev), null)
  assert.equal(m2.tg.calls.length, 0)
})

// ---------- тік ----------

test('тік: підсумок редагує те саме повідомлення; без «початку» — нове; повторний тік нічого не робить', async () => {
  const db = memDb({
    'system/telegramCallFeed': FEED,
    'serviceRequests/sr-1': SR,
  })
  const tg = fakeTg()
  const { feed, listCalls } = mount(db, { tg, list: [REC_VM, REC_OUT], extra: { lookupClient: async () => ({ requests: [], profile: null, orders: [] }) } })
  // «початок» вихідного прийшов з apiCallSettings
  await feed.onCallSettings({
    eventId: 'OUT', at: '2026-12-02T08:23:18Z', phone: '+380951234575',
    fields: { requestType: 'apiCallSettings', externalNumber: '0951234575', internalNumber: '906', trunkNumber: '0679278039', callType: '1' },
  })
  assert.equal(tg.calls.length, 1)
  const r = await feed.tick()
  assert.equal(listCalls().length, 1)
  assert.equal(listCalls()[0].body.startTime, Math.floor((NOW - 120 * 60000) / 1000)) // вікно — останні windowMin хвилин
  assert.equal(listCalls()[0].body.stopTime, Math.floor(NOW / 1000))
  assert.equal(r.calls, 2)
  assert.equal(r.posted, 1) // голосова пошта — нове повідомлення
  assert.equal(r.edited, 1) // вихідний — правка «початку»
  const edit = tg.calls.find((c) => c.method === 'editMessageText')
  assert.equal(edit.body.message_id, 101)
  assert.match(edit.body.text, /^✅ <b>Вихідний<\/b>/)
  const post = tg.calls.filter((c) => c.method === 'sendMessage')[1]
  assert.equal(post.body.message_thread_id, 11)
  assert.match(post.body.text, /^📼/)
  assert.equal(db.get('callFeed/g-7027910317').state, 'done')
  assert.equal(db.get('callFeed/g-7027910317').messageId, 101)
  assert.equal(db.get('callFeed/cs-OUT').matchedGcid, '7027910317')

  const before = tg.calls.length
  const r2 = await feed.tick()
  assert.equal(tg.calls.length, before)
  assert.equal(r2.posted + r2.edited, 0)

  // новий інстанс (порожній кеш) — теж нічого: стан у базі
  const m3 = mount(db, { tg, list: [REC_VM, REC_OUT] })
  await m3.feed.tick()
  assert.equal(tg.calls.length, before)
})

test('тік: розмова з ботом чекає резюме шлюзу, потім дописує його; без резюме — закривається після summaryWaitMin', async () => {
  const db = memDb({ 'system/telegramCallFeed': FEED, 'serviceRequests/sr-1': SR })
  let nowMs = NOW
  const tg = fakeTg()
  const feed = registerCallFeed(null, {
    adminDb: db, env: ENV, telegram: tg, now: () => nowMs, log: () => {},
    binotel: async () => ({ callDetails: { [REC_BOT.generalCallID]: REC_BOT } }),
    lookupClient: async () => ({ requests: [{ id: 'sr-1', ...SR }], profile: null, orders: [] }),
  })
  const r1 = await feed.tick()
  assert.equal(r1.posted, 1)
  assert.equal(db.get('callFeed/g-7032292574').state, 'awaiting')
  assert.doesNotMatch(tg.calls[0].body.text, /blockquote/)
  // шлюз записав картку і документ дзвінка в заявку
  await db.collection('callEvents').doc('ai-7032292574').set({ source: 'voice-gateway', serviceRequestId: 'sr-1', summary: 'Суть: коротко' })
  await db.collection('serviceRequests').doc('sr-1').collection('calls').doc('ai-7032292574').set({
    summary: { text: 'Суть: питає про гвинт.\nДомовилися: менеджер передзвонить.\nДалі: Передзвонити клієнту.' },
    ai: { callbackStored: true }, transcript: { turns: [{ speaker: 'client', text: 'Добрий день' }] },
  })
  nowMs += 60000
  const r2 = await feed.tick()
  assert.equal(r2.edited, 1)
  const ed = tg.calls.at(-1)
  assert.equal(ed.method, 'editMessageText')
  assert.equal(ed.body.message_id, 101)
  assert.match(ed.body.text, /<blockquote>Суть: питає про гвинт\./)
  assert.match(ed.body.text, /🔁 Потрібен передзвін/)
  assert.equal(db.get('callFeed/g-7032292574').state, 'done')

  // інший дзвінок з ботом, резюме так і не з'явилося
  const db2 = memDb({ 'system/telegramCallFeed': FEED })
  let t2 = NOW
  const tg2 = fakeTg()
  const f2 = registerCallFeed(null, { adminDb: db2, env: ENV, telegram: tg2, now: () => t2, log: () => {}, binotel: async () => ({ callDetails: [REC_BOT] }), lookupClient: async () => null })
  await f2.tick()
  assert.equal(db2.get('callFeed/g-7032292574').state, 'awaiting')
  t2 += 25 * 60000
  await f2.tick()
  assert.equal(db2.get('callFeed/g-7032292574').state, 'done')
  assert.equal(tg2.calls.length, 1) // текст не змінився — без правки
})

test('тік: дзвінок із застосунку — одне повідомлення (клієнт із заявки), друге плече пропущено; чужа лінія, SMS, до since — пропущено', async () => {
  const leg1 = { generalCallID: '6932438356', startTime: sec('2026-12-02T08:40:00Z'), callType: '1', internalNumber: 'Звонок 6101233', externalNumber: '0670000111', waitsec: 5, billsec: 95, disposition: 'ANSWER', pbxNumberData: { number: '0443338049' }, historyData: [] }
  const leg2 = { ...leg1, generalCallID: '6932438360', externalNumber: '0671234567' }
  const camarad = { ...REC_VM, generalCallID: '7000000001', pbxNumberData: { number: '0679468531' } }
  const sms = { ...REC_VM, generalCallID: '7000000002', disposition: 'SMS-SUCCESS', historyData: [] }
  const old = { ...REC_VM, generalCallID: '7000000003', startTime: sec('2026-12-02T05:00:00Z') }
  const db = memDb({
    'system/telegramCallFeed': FEED,
    'callEvents/binotel-6932438356': { source: 'binotel-originate', serviceRequestId: 'sr-1', employee: 'Олег Майстер', phone: '+380671234567', clientName: 'Петренко Іван' },
    'serviceRequests/sr-1': SR,
    'serviceRequests/sr-1/calls/binotel-6932438356': { status: 'summarized', employeeName: 'Олег Майстер', clientPhone: '+380671234567', clientName: 'Петренко Іван', durationSec: 95, summary: { text: 'Суть: домовилися про відправку.' }, recording: { path: 'x.mp3' } },
  })
  const { feed, tg } = mount(db, { list: [leg1, leg2, camarad, sms, old], extra: { lookupClient: async (p) => (p === '+380671234567' ? { requests: [{ id: 'sr-1', ...SR }], profile: null, orders: [] } : null) } })
  const r = await feed.tick()
  assert.equal(r.posted, 1)
  const msg = tg.calls.find((c) => c.method === 'sendMessage')
  assert.equal(msg.body.message_thread_id, 12)
  assert.match(msg.body.text, /^✅ <b>Дзвінок із застосунку<\/b> · 10:40 · Олег Майстер/)
  assert.match(msg.body.text, /👤 <b>Петренко Іван<\/b> · \+380671234567/) // не номер співробітника з першого плеча
  assert.match(msg.body.text, /⏱ Розмова 1 хв 35 с/)
  assert.match(msg.body.text, /🎧 Запис і розшифровка — <a href="https:\/\/my\.runferry\.com\/service-request\/sr-1">у заявці<\/a>/)
  assert.equal(db.get('callFeed/g-6932438360').skip, 'app-second-leg')
  assert.equal(db.get('callFeed/g-7000000001').skip, 'line')
  assert.equal(db.get('callFeed/g-7000000002').skip, 'not-a-call')
  assert.equal(db.get('callFeed/g-7000000003').skip, 'before-since')
})

test('тік: збій Telegram — документ лишається для повтору, наступний тік надсилає; міграція групи оновлює chat_id', async () => {
  const db = memDb({ 'system/telegramCallFeed': FEED })
  let failing = true
  const tg = fakeTg({ fail: (m) => failing && m === 'sendMessage' })
  const { feed } = mount(db, { tg, list: [REC_OUT], extra: { lookupClient: async () => null } })
  const r1 = await feed.tick()
  assert.equal(r1.errors, 1)
  assert.equal(db.get('callFeed/g-7027910317').state, 'claim')
  assert.equal(db.get('callFeed/g-7027910317').lockUntil, null)
  failing = false
  const r2 = await feed.tick()
  assert.equal(r2.posted, 1)
  assert.equal(db.get('callFeed/g-7027910317').state, 'done')

  // група стала супергрупою: Telegram відповідає migrate_to_chat_id
  const db2 = memDb({ 'system/telegramCallFeed': { ...FEED, threads: {} } })
  const calls = []
  const tg2 = makeTelegram({
    token: 'T',
    post: async (url, body) => {
      calls.push(body)
      if (body.chat_id === '-1001234567890') return { status: 400, data: { ok: false, error_code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1009999 } } }
      return { status: 200, data: { ok: true, result: { message_id: 7 } } }
    },
  })
  const m2 = mount(db2, { tg: tg2, list: [REC_OUT], extra: { lookupClient: async () => null } })
  const r3 = await m2.feed.tick()
  assert.equal(r3.posted, 1)
  assert.equal(calls.at(-1).chat_id, '-1009999')
  assert.equal(db2.get('system/telegramCallFeed').chatId, '-1009999')
  assert.equal(db2.get('callFeed/g-7027910317').chatId, '-1009999')
})

test('тік: вимкнено або група не прив’язана — Binotel не опитуємо', async () => {
  const db = memDb({})
  const { feed, binotelCalls } = mount(db)
  assert.equal((await feed.tick()).disabled, 'no-chat')
  const db2 = memDb({ 'system/telegramCallFeed': { ...FEED, enabled: false } })
  const m2 = mount(db2)
  assert.equal((await m2.feed.tick()).disabled, 'off')
  assert.equal(binotelCalls.length + m2.binotelCalls.length, 0)
})

test('Telegram: тему видалено — пишемо в загальну стрічку; «not modified» — успіх; токена немає — без запиту', async () => {
  const bodies = []
  const tg = makeTelegram({
    token: 'T',
    post: async (url, body) => {
      bodies.push({ url, body })
      if (body.message_thread_id) return { status: 400, data: { ok: false, error_code: 400, description: 'Bad Request: message thread not found' } }
      if (url.endsWith('/editMessageText')) return { status: 400, data: { ok: false, error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' } }
      return { status: 200, data: { ok: true, result: { message_id: 5 } } }
    },
  })
  const r = await tg.send('-1', 11, 'x')
  assert.equal(r.ok, true)
  assert.equal(r.threadLost, true)
  assert.equal(bodies.length, 2)
  assert.equal((await tg.edit('-1', 5, 'x')).ok, true)
  const none = makeTelegram({ token: '', post: async () => { throw new Error('не має кликатися') } })
  assert.equal((await none.send('-1', null, 'x')).ok, false)
})

// ---------- група ----------

const groupMsg = (o = {}) => ({ message_id: 1, chat: { id: -1001234567890, type: 'supergroup', title: 'Дзвінки Runferry', is_forum: true }, from: { id: 777000111, first_name: 'Євген' }, text: '/callfeed', ...o })

test('група: власник прив’язує /callfeed (теми створює бот), чужим — мовчимо, in/out/off/status, кандидати', async () => {
  const db = memDb({})
  const { feed, tg } = mount(db)
  await feed.onGroupMessage(groupMsg({ from: { id: 555, first_name: 'Чужий' } }))
  assert.equal(db.get('system/telegramCallFeed').chatId, undefined)
  assert.equal(db.get('system/telegramCallFeed').candidates['-1001234567890'].title, 'Дзвінки Runferry')
  assert.equal(tg.calls.length, 0)

  await feed.onGroupMessage(groupMsg())
  const s = db.get('system/telegramCallFeed')
  assert.equal(s.enabled, true)
  assert.equal(s.chatId, '-1001234567890')
  assert.deepEqual(s.threads, { incoming: 11, outgoing: 12 })
  assert.ok(s.since)
  assert.deepEqual(tg.calls.filter((c) => c.method === 'createForumTopic').map((c) => c.body.name), ['Вхідні', 'Вихідні'])
  assert.match(tg.calls.at(-1).body.text, /✅ Журнал дзвінків прив’язано/)

  // власник перепризначає вихідні в тему 77
  await feed.onGroupMessage(groupMsg({ text: '/callfeed out', is_topic_message: true, message_thread_id: 77 }))
  assert.deepEqual(db.get('system/telegramCallFeed').threads, { incoming: 11, outgoing: 77 })
  assert.equal(tg.calls.at(-1).body.message_thread_id, 77)
  // команда іншому боту — не наша
  const n = tg.calls.length
  await feed.onGroupMessage(groupMsg({ text: '/callfeed@OtherBot off' }))
  assert.equal(db.get('system/telegramCallFeed').enabled, true)
  assert.equal(tg.calls.filter((c) => c.method !== 'getMe').length, n)
  await feed.onGroupMessage(groupMsg({ text: '/callfeed@RunferryAssistance_Bot off' }))
  assert.equal(db.get('system/telegramCallFeed').enabled, false)
  await feed.onGroupMessage(groupMsg({ text: '/callfeed status' }))
  assert.match(tg.calls.at(-1).body.text, /вимкнено/)
  // звичайна розмова в групі — без відповіді
  const k = tg.calls.length
  await feed.onGroupMessage(groupMsg({ text: 'Привіт усім' }))
  assert.equal(tg.calls.length, k)
  // міграція прив'язаної групи
  await feed.onGroupMessage(groupMsg({ text: undefined, migrate_to_chat_id: -1007777 }))
  assert.equal(db.get('system/telegramCallFeed').chatId, '-1007777')
})

test('група без тем: прив’язка без тем; повторна прив’язка тієї ж групи не зсуває since', async () => {
  const db = memDb({})
  const { feed, tg } = mount(db)
  await feed.onGroupMessage(groupMsg({ chat: { id: -100555, type: 'supergroup', title: 'Без тем', is_forum: false } }))
  const s1 = db.get('system/telegramCallFeed')
  assert.deepEqual(s1.threads, { incoming: null, outgoing: null })
  assert.equal(tg.calls.filter((c) => c.method === 'createForumTopic').length, 0)
  await feed.onGroupMessage(groupMsg({ chat: { id: -100555, type: 'supergroup', title: 'Без тем', is_forum: false } }))
  assert.equal(db.get('system/telegramCallFeed').since, s1.since)
})

// ---------- маршрути ----------

test('маршрут тіку: без токена 403, з x-admin-token — результат', async () => {
  const db = memDb({})
  const app = express()
  app.use(express.json())
  registerCallFeed(app, { adminDb: db, env: ENV, telegram: fakeTg(), now: () => NOW, log: () => {} })
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)) })
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    assert.equal((await fetch(`${base}/api/telegram/call-feed/tick`, { method: 'POST' })).status, 403)
    assert.equal((await fetch(`${base}/api/telegram/call-feed/tick`, { method: 'POST', headers: { 'x-admin-token': 'wrong' } })).status, 403)
    const r = await fetch(`${base}/api/telegram/call-feed/tick`, { method: 'POST', headers: { 'x-admin-token': 'ADM' } })
    assert.equal(r.status, 200)
    assert.equal((await r.json()).data.disabled, 'no-chat')
    const st = await fetch(`${base}/api/telegram/call-feed/status`, { headers: { 'x-admin-token': 'ADM' } })
    const j = await st.json()
    assert.equal(j.data.token, true)
    assert.equal(j.data.settings.ownerIds, undefined) // id власника не віддаємо
  } finally {
    server.close()
  }
})

// ---------- клієнтський бот: групи не потрапляють у логіку клієнтів ----------

test('telegram.js: повідомлення групи → лише onGroupMessage, ІІ і chatSessions не чіпаються', async () => {
  const handlers = {}
  const app = { post: (p, h) => { handlers[p] = h }, get: () => {} }
  const touched = []
  const adminDb = { collection: (name) => { touched.push(name); throw new Error(`не має читати ${name}`) } }
  const seen = []
  const prevToken = process.env.TELEGRAM_BOT_TOKEN
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET
  process.env.TELEGRAM_BOT_TOKEN = 'TG'
  delete process.env.TELEGRAM_WEBHOOK_SECRET
  try {
    registerTelegramBot(app, { adminDb, anthropic: null, senders: {}, onGroupMessage: async (m) => { seen.push(m) } })
    const res = { sendStatus: () => {} }
    const req = (body) => ({ body, get: () => undefined })
    await handlers['/api/telegram/webhook'](req({ update_id: 1, message: groupMsg({ text: 'Привіт, бот' }) }), res)
    await handlers['/api/telegram/webhook'](req({ update_id: 2, message: groupMsg({ text: undefined, new_chat_members: [{ id: 8628470637, is_bot: true }] }) }), res)
    await handlers['/api/telegram/webhook'](req({ update_id: 3, channel_post: { message_id: 1, chat: { id: -100777, type: 'channel', title: 'Канал' }, text: 'пост' } }), res)
    await handlers['/api/telegram/webhook'](req({ update_id: 4, my_chat_member: { chat: { id: -100777, type: 'channel' } } }), res)
    assert.equal(seen.length, 3)
    assert.deepEqual(touched, [])
  } finally {
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prevToken
    if (prevSecret !== undefined) process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret
  }
})

test('тік: «початок» без запису статистики довше за вікно — дописуємо «підсумку немає» і більше не чекаємо', async () => {
  const db = memDb({
    'system/telegramCallFeed': FEED,
    'callFeed/cs-OLD': { type: 'start', startAt: new Date(NOW - 125 * 60000).toISOString(), direction: 'in', phoneKey: '+380671234567', line: '+380679278039', client: { phone: '+380671234567', name: 'Петренко Іван' }, chatId: '-1001234567890', messageId: 55, state: 'sent', matchedGcid: null, createdAt: new Date(NOW - 125 * 60000).toISOString() },
    'callFeed/cs-NEW': { type: 'start', startAt: new Date(NOW - 5 * 60000).toISOString(), direction: 'in', phoneKey: '+380501112233', line: '+380679278039', client: { phone: '+380501112233' }, chatId: '-1001234567890', messageId: 56, state: 'sent', matchedGcid: null, createdAt: new Date(NOW - 5 * 60000).toISOString() },
  })
  const { feed, tg } = mount(db, { list: [] })
  const r = await feed.tick()
  assert.equal(r.stale, 1)
  assert.equal(tg.calls.length, 1)
  assert.equal(tg.calls[0].body.message_id, 55)
  assert.match(tg.calls[0].body.text, /Підсумку від АТС немає/)
  assert.equal(db.get('callFeed/cs-OLD').state, 'stale')
  assert.equal(db.get('callFeed/cs-NEW').matchedGcid, null) // свіжий — ще чекаємо
})

// ---------- історія спілкування і стан «бот розмовляє» ----------

// Як у справжнього клієнта 02.12 (номер вигаданий): 906 двічі у вересні, переадресації на мобільний навесні.
const H = (gcid, iso, internal, billsec, extra = {}) => ({
  generalCallID: gcid, startTime: sec(iso), callType: '0', internalNumber: internal, externalNumber: '0661112233', waitsec: '10',
  billsec: String(billsec), disposition: 'ANSWER', pbxNumberData: { number: '0679278039' },
  historyData: [{ internalNumber: internal, disposition: 'ANSWER', billsec: String(billsec) }], ...extra,
})
const HIST = [
  H('6882513114', '2026-09-25T13:59:11Z', '906', 93),
  H('6855663366', '2026-09-14T08:14:36Z', '906', 69),
  H('6581550942', '2026-05-13T14:11:14Z', '0677000001', 185),
  H('6581519205', '2026-05-13T14:00:37Z', '0677000001', 223),
  H('6454594844', '2026-03-16T14:38:54Z', '0677000001', 45),
  H('6423956193', '2026-03-03T10:47:59Z', '0677000001', 213, { isNewCall: '1' }),
]
const RESULTS = [
  { phone: '+380661112233', resultText: 'Автопілот не працює, губить сигнал через 100м GPS', createdAt: '2026-09-25T14:01:30.344Z' },
  { phone: '+380661112233', resultText: 'купляв кораблик у квітні, на водоймі робив заплив на короткі дистанції, на 130 м йде вбік', createdAt: '2026-09-14T08:16:14.193Z' },
]

test('історія: останні 5 дзвінків з підсумками оператора, підписи, кількість і дата першого', () => {
  const s = normalizeFeedSettings({ labels: { '0677000001': 'мобільний власника' } })
  const h = historyFrom({ calls: [...HIST, { ...REC_BOT, externalNumber: '0661112233' }], results: RESULTS, beforeMs: Date.parse('2026-12-02T08:30:04Z'), nowMs: NOW, s })
  assert.equal(h.total, 6) // поточний дзвінок (REC_BOT, той самий час) не рахується
  assert.equal(h.items.length, 5)
  assert.equal(h.items[0].text, '25.09 — оператор 906, 1 хв 33 с: «Автопілот не працює, губить сигнал через 100м GPS»')
  assert.match(h.items[1].text, /^14\.09 — оператор 906, 1 хв 9 с: «купляв кораблик у квітні/)
  assert.equal(h.items[2].text, '13.05 — мобільний власника, 3 хв 5 с')
  const lines = historyLines(h, NOW)
  assert.equal(lines[0], '🕘 Раніше: 6 дзвінків з 03.03.2026')
  assert.match(lines[1], /^<blockquote expandable>25\.09/)
  // нового номера
  assert.deepEqual(historyLines(historyFrom({ calls: [], beforeMs: NOW, nowMs: NOW, s }), NOW), ['🕘 Раніше не дзвонив'])
  // Binotel не відповів — лише підсумки оператора
  const off = historyFrom({ calls: null, results: RESULTS, beforeMs: NOW, nowMs: NOW, s })
  assert.equal(off.loaded, false)
  assert.equal(historyLines(off, NOW)[0], '🕘 Раніше (підсумки оператора):')
  // резюме ШІ до минулого дзвінка з ботом
  const withAi = historyFrom({ calls: [H('7000000009', '2026-11-30T09:00:00Z', '901', 70)], aiCards: { 7000000009: { summary: 'Суть: Не працює GPS на кораблику. Домовилися: Менеджер передзвонить. Далі: Передзвонити клієнту.' } }, beforeMs: NOW, nowMs: NOW, s })
  assert.equal(withAi.items[0].text, '30.11 — ШІ-бот 901, 1 хв 10 с: «Не працює GPS на кораблику.»')
  // кілька заявок — рядок заявок
  const reqs = historyFrom({ calls: [], requests: [{ onec: { number: '0000558' }, status: 'in_work', createdAt: '2026-11-28T10:00:00Z' }, { onec: { number: '0000501' }, status: 'done', createdAt: '2026-09-01T10:00:00Z' }], beforeMs: NOW, nowMs: NOW, s })
  assert.match(historyLines(reqs, NOW).at(-1), /📋 Заявки: №558 — В роботі \(28\.11\); №501 — Виконано \(01\.09\)/)
})

const EV_BOT = {
  eventId: 'EVB', at: '2026-12-02T08:30:04.500Z', phone: '+380661112233', routeId: 124749, decision: 'route',
  fields: { requestType: 'apiCallSettings', externalNumber: '0661112233', pbxNumber: '0679278039', callType: '0' },
  lookup: { requests: [], profile: null, orders: [] },
}

test('початок: історія номера в першому повідомленні (Binotel + підсумки оператора)', async () => {
  const db = memDb({
    'system/telegramCallFeed': { ...FEED, labels: { '0677000001': 'мобільний власника' } },
    'callResults/r1': RESULTS[0], 'callResults/r2': RESULTS[1],
  })
  const { feed, tg, binotelCalls } = mount(db, { history: { '0661112233': HIST } })
  await feed.onCallSettings(EV_BOT)
  assert.deepEqual(binotelCalls[0], { method: 'stats/history-by-external-number', body: { externalNumbers: ['0661112233'] } })
  const text = tg.calls[0].body.text
  assert.match(text, /🕘 Раніше: 6 дзвінків з 03\.03\.2026/)
  assert.match(text, /25\.09 — оператор 906, 1 хв 33 с: «Автопілот не працює/)
  assert.match(text, /13\.05 — мобільний власника, 3 хв 43 с/)
  assert.match(text, /📞 Дзвонить…$/)
  assert.equal(db.get('callFeed/cs-EVB').history.total, 6)
})

test('початок: історія запізнилася — повідомлення одразу без неї, потім дописується правкою', async () => {
  const db = memDb({ 'system/telegramCallFeed': FEED })
  const tg = fakeTg()
  let release
  const gate = new Promise((r) => { release = r })
  const feed = registerCallFeed(null, {
    adminDb: db, env: ENV, telegram: tg, now: () => NOW, log: () => {}, liveTimers: false, historyBudgetMs: 5,
    binotel: async (method) => {
      if (method === 'stats/history-by-external-number') { await gate; return { callDetails: HIST } }
      return { callDetails: [] }
    },
  })
  await feed.onCallSettings(EV_BOT)
  assert.equal(tg.calls.length, 1)
  assert.doesNotMatch(tg.calls[0].body.text, /Раніше/)
  release()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(tg.calls.length, 2)
  assert.equal(tg.calls[1].method, 'editMessageText')
  assert.match(tg.calls[1].body.text, /🕘 Раніше: 6 дзвінків/)
  assert.equal(db.get('callFeed/cs-EVB').history.total, 6)
})

test('стан «бот розмовляє»: online-calls → правка «🤖 Розмовляє з ШІ-ботом 901…»; після підсумку тіку — не чіпаємо', async () => {
  const db = memDb({ 'system/telegramCallFeed': FEED })
  let online = []
  const atIso = new Date(NOW - 20000).toISOString() // дзвінок почався 20 с тому
  const rec = { ...REC_BOT, externalNumber: '0661112233', startTime: sec(atIso), billsec: '15', historyData: [{ internalNumber: '901', disposition: 'ANSWER', billsec: '15' }] }
  let list = []
  const { feed, tg } = mount(db, { online: () => online, list: () => list, extra: { lookupClient: async () => null } })
  await feed.onCallSettings({ ...EV_BOT, at: atIso })
  assert.equal(tg.calls.length, 1)
  // бот ще не відповів — без змін
  online = [{ generalCallID: rec.generalCallID, startTime: rec.startTime, callType: '0', externalNumber: '0661112233', internalNumber: '901', disposition: 'CALLING' }]
  await feed.pollLive()
  assert.equal(tg.calls.length, 1)
  // бот відповів
  online = [{ ...online[0], disposition: 'ONLINE' }]
  await feed.pollLive()
  assert.equal(tg.calls.length, 2)
  assert.match(tg.calls[1].body.text, /🤖 Розмовляє з ШІ-ботом 901…$/)
  assert.doesNotMatch(tg.calls[1].body.text, /Йде на:/)
  assert.equal(db.get('callFeed/cs-EVB').live.kind, 'bot')
  assert.equal(db.get('callFeed/cs-EVB').gcid, rec.generalCallID)
  await feed.pollLive() // той самий стан — без правки
  assert.equal(tg.calls.length, 2)
  // бот переадресував на оператора
  online = [{ ...online[0], internalNumber: '906' }]
  await feed.pollLive()
  assert.match(tg.calls.at(-1).body.text, /🗣 Розмовляє оператор 906…$/)
  // дзвінок скінчився, тік пише підсумок у те саме повідомлення
  online = []
  list = [rec]
  await feed.tick()
  const fin = tg.calls.at(-1)
  assert.equal(fin.method, 'editMessageText')
  assert.equal(fin.body.message_id, 101)
  assert.match(fin.body.text, /^🤖 <b>Вхідний<\/b>/)
  const n = tg.calls.length
  online = [{ generalCallID: rec.generalCallID, startTime: rec.startTime, callType: '0', externalNumber: '0661112233', internalNumber: '901', disposition: 'ONLINE' }]
  await feed.pollLive() // запізніле online-calls після підсумку — не перезаписує
  assert.equal(tg.calls.length, n)
})
