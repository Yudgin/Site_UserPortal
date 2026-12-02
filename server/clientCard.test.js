import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { Readable } from 'node:stream'
import { buildCard, registerClientCard } from './clientCard.js'
import { normalizeFeedSettings } from './callFeed.js'

// Firestore у пам'яті: collection/doc/get, where('==').limit().get(), підколекції.
function memDb(seed = {}) {
  const store = new Map(Object.entries(seed))
  const docRef = (path) => ({
    id: path.split('/').pop(),
    get: async () => ({ id: path.split('/').pop(), exists: store.has(path), data: () => store.get(path) }),
    collection: (name) => col(`${path}/${name}`),
  })
  const query = (cpath, filters) => ({
    where: (f, op, want) => query(cpath, [...filters, [f, op, want]]),
    limit: () => query(cpath, filters),
    get: async () => {
      const prefix = `${cpath}/`
      const docs = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .filter(([, v]) => filters.every(([f, op, want]) => (op === '==' ? v[f] === want : op === 'in' ? want.includes(v[f]) : false)))
        .map(([k, v]) => ({ id: k.split('/').pop(), exists: true, data: () => v }))
      return { docs }
    },
  })
  const col = (cpath) => ({ doc: (id) => docRef(`${cpath}/${id}`), ...query(cpath, []) })
  return { collection: (name) => col(name) }
}

const NOW = Date.parse('2026-12-02T12:00:00Z')
const sec = (iso) => String(Math.floor(Date.parse(iso) / 1000))
const PHONE = '+380661112233'
const S = normalizeFeedSettings({ labels: { '0670000002': 'мобільний власника' } })

// Записи Binotel (history-by-external-number) — у справжньому вигляді, номери вигадані.
const BOT = {
  generalCallID: '7032940228', startTime: sec('2026-12-02T08:44:00Z'), callType: '0', internalNumber: '901', externalNumber: '0661112233',
  waitsec: '0', billsec: '128', disposition: 'ANSWER', recordingStatus: 'uploaded', pbxNumberData: { number: '0679278039' },
  historyData: [{ waitsec: '0', billsec: '128', disposition: 'ANSWER', internalNumber: '901' }],
}
const VM = {
  generalCallID: '7031895346', startTime: sec('2026-12-01T14:53:12Z'), callType: '0', internalNumber: '', externalNumber: '0661112233',
  waitsec: '24', billsec: '0', disposition: 'VM-SUCCESS', recordingStatus: 'uploaded', pbxNumberData: { number: '0679278039' },
  historyData: [{ disposition: 'VM-SUCCESS', internalNumber: '' }, { disposition: 'CHANUNAVAIL', internalNumber: '906' }],
}
const VM_SILENT = { ...VM, generalCallID: '7032054675', startTime: sec('2026-12-01T15:53:51Z') }
const ANSWERED = {
  generalCallID: '7020000001', startTime: sec('2026-09-25T09:00:00Z'), callType: '0', internalNumber: '906', externalNumber: '0661112233',
  waitsec: '12', billsec: '93', disposition: 'ANSWER', recordingStatus: 'uploaded', pbxNumberData: { number: '0679278039' },
  historyData: [{ waitsec: '12', billsec: '93', disposition: 'ANSWER', internalNumber: '906' }],
}
const APP_LEG = {
  generalCallID: '7025000002', startTime: sec('2026-11-20T10:00:05Z'), callType: '1', internalNumber: 'Звонок 6101233', externalNumber: '0661112233',
  waitsec: '8', billsec: '75', disposition: 'ANSWER', recordingStatus: 'uploaded', pbxNumberData: { number: '0443338049' }, historyData: [],
}
const SMS = { generalCallID: '7020000009', startTime: sec('2026-09-25T08:00:00Z'), callType: '1', disposition: 'SMS-SENT', externalNumber: '0661112233' }

const LOOKUP = {
  requests: [
    { id: 'sr-old', clientName: 'Петренко Іван', status: 'done', stage: 'handed_over', onec: { number: '0000501' }, boat: 'Solo V2', complaint: 'Не тримає курс', createdAt: '2026-05-01T10:00:00Z' },
    { id: 'sr-new', clientName: 'Петренко Іван', status: 'in_work', stage: 'diagnosed', onec: { number: '0000558' }, boat: 'Runferry X', complaint: 'GPS губить сигнал', createdAt: '2026-11-28T10:00:00Z' },
  ],
  profile: { name: 'Іван', email: 'ivan@example.com', authUids: ['u1'], boatIds: ['b1'], sessionIds: [] },
  orders: [{ id: 'bo-1', status: 'done', total: 25999, soldAt: '2026-05-13T10:00:00Z', serialNumber: 'RF-1234' }],
}

test('картка: заявки, покупки, профіль; дзвінки з резюме бота, розшифровкою пошти, підсумком оператора і дзвінком із застосунку', () => {
  const card = buildCard({
    e164: PHONE, lookup: LOOKUP, s: S, nowMs: NOW,
    calls: [VM, ANSWERED, BOT, APP_LEG, VM_SILENT, SMS],
    results: [
      { phone: PHONE, resultText: 'Автопілот не працює, губить сигнал', createdAt: '2026-09-25T09:03:00Z' },
      { phone: PHONE, resultText: 'Нагадати про оплату', createdAt: '2026-08-01T10:00:00Z' }, // без дзвінка поруч
    ],
    voicemails: [
      { gcid: '7031895346', status: 'done', transcript: { text: 'Вітаю! Чекаю дзвінка.', durationSec: 13.6 }, ai: { kind: 'message', gist: 'Чекає дзвінка.', next: 'Передзвонити', callback: true } },
      { gcid: '7032054675', status: 'empty', transcript: { text: '' }, ai: null },
    ],
    aiCards: { 7032940228: { summary: 'Суть: Не працює GPS. Домовилися: Менеджер передзвонить. Далі: Передзвонити клієнту.', serviceRequestId: 'sr-new' } },
    appCalls: [{ generalCallID: '7025000001', startedAt: '2026-11-20T10:00:00Z', summary: 'Суть: узгодили ремонт.', serviceRequestId: 'sr-new', employeeName: 'Майстер Олег', durationSec: 75 }],
  })
  assert.equal(card.phone, PHONE)
  assert.equal(card.name, 'Петренко Іван')
  assert.deepEqual(card.requests.map((r) => [r.id, r.number, r.statusUk, r.stageUk]), [['sr-new', '558', 'В роботі', 'Діагностовано'], ['sr-old', '501', 'Виконано', 'Видано клієнту']])
  assert.deepEqual(card.orders.map((o) => [o.id, o.statusUk, o.total, o.serial]), [['bo-1', 'Завершено', 25999, 'RF-1234']])
  assert.deepEqual(card.profile, { name: 'Іван', email: 'ivan@example.com', google: true, boats: 1, chats: 0, updatedAt: null })
  assert.equal(card.callsLoaded, true)
  assert.equal(card.totalCalls, 5) // SMS не дзвінок
  assert.deepEqual(card.calls.map((c) => c.gcid), ['7032940228', '7032054675', '7031895346', '7025000002', '7020000001'])
  const [bot, silent, vm, app, answered] = card.calls
  assert.equal(bot.kind, 'bot')
  assert.equal(bot.outcome, 'Розмова з ШІ-ботом 901 — 2 хв 8 с')
  assert.equal(bot.summary, 'Суть: Не працює GPS.\nДомовилися: Менеджер передзвонить.\nДалі: Передзвонити клієнту.')
  assert.equal(bot.callback, true)
  assert.equal(bot.requestId, 'sr-new')
  assert.equal(bot.recording, true)
  assert.equal(bot.line, 'гаряча лінія')
  assert.equal(app.kind, 'app') // друге плече ext2ext — за часом
  assert.equal(app.who, 'Майстер Олег')
  assert.equal(app.summary, 'Суть: узгодили ремонт.')
  assert.equal(silent.kind, 'voicemail-empty')
  assert.equal(silent.icon, '❌')
  assert.equal(vm.kind, 'voicemail')
  assert.deepEqual(vm.voicemail, { status: 'done', text: 'Вітаю! Чекаю дзвінка.', durationSec: 13.6, gist: 'Чекає дзвінка.', next: 'Передзвонити', kind: 'message' })
  assert.equal(vm.callback, true)
  assert.equal(vm.path, 'оператор 906 — недоступний → голосова пошта')
  assert.equal(answered.outcome, 'Відповів оператор 906 — розмова 1 хв 33 с · чекав 12 с')
  assert.equal(answered.note, 'Автопілот не працює, губить сигнал')
  assert.deepEqual(card.notes.map((n) => n.text), ['Нагадати про оплату'])
  assert.equal(card.firstCallAt, '2026-09-25T09:00:00.000Z')

  const offline = buildCard({ e164: PHONE, lookup: null, calls: null, s: S, nowMs: NOW })
  assert.equal(offline.callsLoaded, false)
  assert.deepEqual(offline.calls, [])
})

const serve = async (deps) => {
  const app = express()
  app.use(express.json())
  registerClientCard(app, { log: () => {}, now: () => NOW, ...deps })
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)) })
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

test('маршрут картки: без права — 403, невірний номер — 400, інакше картка; Binotel із пріоритетом', async () => {
  const db = memDb({
    'callResults/r1': { phone: PHONE, resultText: 'Автопілот не працює', createdAt: '2026-09-25T09:03:00Z' },
    'voicemails/7031895346': { gcid: '7031895346', phone: PHONE, status: 'done', transcript: { text: 'Чекаю дзвінка' }, ai: { kind: 'message', gist: 'Чекає', callback: true } },
    'callEvents/ai-7032940228': { summary: 'Суть: GPS. Далі: Передзвонити клієнту.', serviceRequestId: 'sr-new' },
  })
  const binotelCalls = []
  const binotel = async (method, body, opts) => {
    binotelCalls.push({ method, body, opts })
    return { status: 'success', callDetails: { a: BOT, b: VM, c: ANSWERED } }
  }
  let allowed = false
  const { base, close } = await serve({
    adminDb: db, getBinotel: () => binotel, verify: async () => (allowed ? { role: 'owner' } : null),
    lookupClient: async (p) => (p === PHONE ? LOOKUP : null), loadFeedSettings: async () => S,
  })
  try {
    const post = (body) => fetch(`${base}/api/clients/card`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await post({ phone: PHONE })).status, 403)
    allowed = true
    assert.equal((await post({ phone: '12345' })).status, 400)
    const r = await post({ phone: '380661112233' })
    assert.equal(r.status, 200)
    const { data } = await r.json()
    assert.equal(data.name, 'Петренко Іван')
    assert.equal(data.calls.length, 3)
    assert.equal(data.calls[0].summary, 'Суть: GPS.\nДалі: Передзвонити клієнту.')
    assert.equal(data.calls.find((c) => c.gcid === '7031895346').voicemail.text, 'Чекаю дзвінка')
    assert.equal(data.calls.find((c) => c.gcid === '7020000001').note, 'Автопілот не працює')
    assert.deepEqual(binotelCalls[0], { method: 'stats/history-by-external-number', body: { externalNumbers: ['0661112233'] }, opts: { priority: 1 } })
  } finally {
    close()
  }
})

test('маршрут запису: 403 / 400 / 404 без запису / mp3 потоком', async () => {
  let allowed = false
  let url = ''
  const fetched = []
  const { base, close } = await serve({
    adminDb: memDb(), verify: async () => (allowed ? { role: 'operator' } : null),
    getBinotel: () => async (method, body) => (method === 'stats/call-record' && url ? { status: 'success', url } : { status: 'success' }),
    fetchStream: async (u) => { fetched.push(u); return { stream: Readable.from([Buffer.from('ID3fake-mp3')]), headers: { 'content-type': 'audio/mpeg', 'content-length': '11' } } },
  })
  try {
    assert.equal((await fetch(`${base}/api/clients/recording/7032940228`)).status, 403)
    allowed = true
    assert.equal((await fetch(`${base}/api/clients/recording/abc`)).status, 400)
    assert.equal((await fetch(`${base}/api/clients/recording/7032940228`)).status, 404)
    url = 'https://pbx.example/rec.mp3'
    const r = await fetch(`${base}/api/clients/recording/7032940228`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'audio/mpeg')
    assert.equal(r.headers.get('cache-control'), 'private, no-store')
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'ID3fake-mp3')
    assert.deepEqual(fetched, ['https://pbx.example/rec.mp3'])
  } finally {
    close()
  }
})
