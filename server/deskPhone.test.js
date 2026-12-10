import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { Readable } from 'node:stream'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import {
  normMac, remoteNumber, parseEvent, applyEvent, callKeyOf, quickClient, callerNameText, buildProvisionConfig,
  buildHome, staleCurrent, templateText, registerDeskPhone, DEFAULT_SMS_TEMPLATES, reminderText, pickTransferred, botState,
} from './deskPhone.js'
import { pickConversation, makeDeskSummary } from './deskPhoneSummary.js'

// Firestore у пам'яті за шляхами: doc/collection (і підколекції), get/set(merge)/update, where(==, >=), транзакції.
function memDb(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]))
  const docRef = (path) => ({
    id: path.split('/').pop(),
    path,
    get: async () => snapOf(path),
    set: async (v, opts) => { write(path, v, opts) },
    update: async (v) => { if (!store.has(path)) throw new Error(`no doc ${path}`); write(path, v, { merge: true }) },
    collection: (name) => col(`${path}/${name}`),
  })
  const snapOf = (path) => {
    const v = store.get(path)
    return { id: path.split('/').pop(), exists: v !== undefined, data: () => (v === undefined ? undefined : structuredClone(v)), ref: docRef(path) }
  }
  const write = (path, v, opts) => {
    const val = structuredClone(v)
    store.set(path, opts && opts.merge ? { ...(store.get(path) || {}), ...val } : val)
  }
  const query = (cpath, filters) => ({
    where: (f, op, want) => query(cpath, [...filters, [f, op, want]]),
    limit: () => query(cpath, filters),
    orderBy: () => query(cpath, filters),
    get: async () => {
      const prefix = `${cpath}/`
      const docs = [...store.keys()]
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .filter((k) => filters.every(([f, op, want]) => {
          const got = store.get(k)[f]
          if (op === '==') return got === want
          if (op === '>=') return got != null && got >= want
          if (op === 'in') return want.includes(got)
          throw new Error(`op ${op}`)
        }))
        .map((k) => snapOf(k))
      return { docs, empty: !docs.length, size: docs.length }
    },
  })
  const col = (cpath) => ({ doc: (id) => docRef(`${cpath}/${id || `auto${Math.random().toString(36).slice(2, 8)}`}`), ...query(cpath, []) })
  return {
    collection: (name) => col(name),
    runTransaction: async (fn) => fn({
      get: async (ref) => ref.get(),
      set: (ref, v, opts) => write(ref.path, v, opts),
      update: (ref, v) => write(ref.path, v, { merge: true }),
      delete: (ref) => store.delete(ref.path),
    }),
    _get: (path) => store.get(path),
    _keys: (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix)),
  }
}

const TOKEN = 'tok_0123456789abcdefghij'
const PBX = 'pbx_0123456789abcdefghij'
const MAC = '805ec0a1b2c3'
const PHONE = '+380661112233'
const NOW = Date.parse('2026-12-10T10:00:00Z')
const LOOKUP = {
  requests: [
    { id: 'sr-old', clientName: 'Петренко Іван', status: 'done', stage: 'handed_over', onec: { number: '0000501' }, boat: 'Solo V2', createdAt: '2025-05-01T10:00:00Z', updatedAt: '2025-05-10T10:00:00Z' },
    { id: 'sr-new', clientName: 'Петренко Іван', status: 'in_work', stage: 'diagnosed', onec: { number: '0000558', guid: '0f8e3a52-1c3b-11ef-9c6a-005056b6a1b2' }, boat: 'Runferry X', complaint: 'GPS губить сигнал', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-08T10:00:00Z', clientCityName: 'Буча', clientWarehouseName: 'Відділення №3' },
  ],
  profile: null,
  orders: [{ id: 'bo-1', status: 'done', soldAt: '2026-05-13T10:00:00Z', serialNumber: 'RF-1234', model: 'Solo V3' }],
}

// Сервер на unix-сокеті, а не на TCP-порту: тести інших файлів ідуть паралельно, і на macOS сервер на 127.0.0.1 може
// зайняти порт сервера, що слухає всі адреси (SO_REUSEADDR) — запити тоді йдуть не туди. Наші тести в цю лотерею не грають:
// глобальний fetch цього файлу для адрес http://127.0.0.1:<n> наших серверів іде в їхній сокет.
const sockets = new Map() // host → шлях сокета
const realFetch = globalThis.fetch
globalThis.fetch = (url, opts = {}) => {
  const u = new URL(url)
  const sock = sockets.get(u.host)
  if (!sock) return realFetch(url, opts)
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: u.pathname + u.search, method: opts.method || 'GET', headers: { host: u.host, ...(opts.headers || {}) } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({ status: res.statusCode, ok: res.statusCode < 400, headers: { get: (k) => res.headers[String(k).toLowerCase()] ?? null }, text: async () => buf.toString('utf8'), json: async () => JSON.parse(buf.toString('utf8')) })
      })
    })
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}
let sockN = 0
async function serve(deps) {
  const app = express()
  app.use(express.json())
  const mod = registerDeskPhone(app, deps)
  const n = ++sockN
  const sock = path.join(os.tmpdir(), `deskphone-test-${process.pid}-${n}.sock`)
  try { fs.unlinkSync(sock) } catch { /* немає — добре */ }
  const server = await new Promise((r) => { const s = app.listen(sock, () => r(s)) })
  const host = `127.0.0.1:${40000 + n}`
  sockets.set(host, sock)
  return { mod, base: `http://${host}`, close: () => { server.close(); sockets.delete(host); try { fs.unlinkSync(sock) } catch { /* уже прибрано */ } } }
}
const env = (extra = {}) => ({ DESKPHONE_TOKEN: TOKEN, DESKPHONE_PBX_TOKEN: PBX, PAYMENTS_ADMIN_TOKEN: 'adm', OWNER_TELEGRAM_CHAT_ID: '555', ...extra })
const owner = { uid: 'owner-uid', email: 'admin@runferry.de', role: 'owner', centers: [] }
const ev = (e, extra = '') => `e=${e}&mac=80:5E:C0:A1:B2:C3&cid=1234567@10.0.0.5${extra}`

test('розбір: MAC, номер із SIP URI, внутрішня лінія, подія', () => {
  assert.equal(normMac('80:5E:C0:A1:B2:C3'), MAC)
  assert.equal(normMac('000000000000'), '')
  assert.equal(normMac('xyz'), '')
  assert.deepEqual(remoteNumber('sip:0661112233@sip.runferry.com'), { raw: '0661112233', phone: PHONE, internal: '' })
  assert.deepEqual(remoteNumber('"Іван" <sip:380661112233@sip.runferry.com;transport=tls>'), { raw: '380661112233', phone: PHONE, internal: '' })
  assert.deepEqual(remoteNumber('sip:901@sip.runferry.com'), { raw: '901', phone: '', internal: '901' })
  assert.equal(remoteNumber('tel:+380661112233').phone, PHONE)
  const e = parseEvent({ e: 'incoming_call', mac: 'aa:bb:cc:dd:ee:ff', cid: 'x1', remote: 'sip:0661112233@h', display: '0661112233' }, NOW)
  assert.equal(e.event, 'incoming_call')
  assert.equal(e.mac, 'aabbccddeeff')
  assert.equal(e.remote.phone, PHONE)
  assert.equal(e.display, '', 'display = номер — не дублюємо')
  assert.equal(parseEvent({ e: 'hack', mac: MAC }).event, '')
  assert.equal(parseEvent({ e: 'incoming_call', mac: MAC, display: '$display_remote' }).display, '', 'неперекладена змінна — порожньо')
})

test('стан дзвінка: вхідний → розмова → кінець; без відповіді — пропущений; запізнілі події не відкочують кінець', () => {
  const e = (name, cid = 'c1', remote = 'sip:0661112233@h') => parseEvent({ e: name, mac: MAC, cid, remote }, NOW)
  let r = applyEvent({ cur: null, log: null, ev: e('incoming_call'), nowMs: NOW })
  assert.equal(r.started, true)
  assert.equal(r.current.state, 'ringing')
  assert.equal(r.current.direction, 'in')
  assert.equal(r.current.phone, PHONE)
  assert.equal(r.key, callKeyOf('c1'))
  let cur = r.current
  let log = r.log
  r = applyEvent({ cur, log, ev: e('call_established'), nowMs: NOW + 5000 })
  assert.equal(r.current.state, 'talking')
  assert.ok(r.current.answeredAt)
  cur = r.current; log = r.log
  r = applyEvent({ cur, log, ev: e('call_terminated'), nowMs: NOW + 65000 })
  assert.equal(r.current.state, 'ended')
  assert.equal(r.current.outcome, 'done')
  cur = r.current; log = r.log
  // Запізнілий «встановлено» після кінця — ігноруємо.
  r = applyEvent({ cur, log, ev: e('call_established'), nowMs: NOW + 66000 })
  assert.equal(r.current, undefined)
  assert.equal(r.log, null)
  // Пропущений.
  r = applyEvent({ cur: null, log: null, ev: e('incoming_call', 'c2'), nowMs: NOW })
  r = applyEvent({ cur: r.current, log: r.log, ev: e('call_remote_canceled', 'c2'), nowMs: NOW + 20000 })
  assert.equal(r.current.outcome, 'missed')
  // Вихідний, скасований до відповіді.
  r = applyEvent({ cur: null, log: null, ev: e('outgoing_call', 'c3'), nowMs: NOW })
  assert.equal(r.current.state, 'dialing')
  r = applyEvent({ cur: r.current, log: r.log, ev: e('cancel_callout', 'c3'), nowMs: NOW + 3000 })
  assert.equal(r.current.outcome, 'cancelled')
  // Без $call_id — подія до поточного дзвінка.
  const noId = (name) => parseEvent({ e: name, mac: MAC, remote: 'sip:0661112233@h' }, NOW)
  r = applyEvent({ cur: null, log: null, ev: noId('incoming_call'), nowMs: NOW })
  const k = r.key
  r = applyEvent({ cur: r.current, log: r.log, ev: noId('call_established'), nowMs: NOW + 1000 })
  assert.equal(r.key, k)
  assert.equal(r.current.state, 'talking')
  // Подія іншого (не поточного) дзвінка поточний не змінює.
  const other = applyEvent({ cur: r.current, log: { ...r.log, key: 'other', state: 'talking' }, ev: e('hold', 'zzz'), nowMs: NOW + 2000 })
  assert.equal(other.current, undefined)
  assert.equal(other.log.held, true)
  // Перевід.
  r = applyEvent({ cur: r.current, log: r.log, ev: noId('blind_transfer_call'), nowMs: NOW + 9000 })
  assert.equal(r.current.outcome, 'transferred')
})

test('застиглий дзвінок: «дзвонить» > 3 хв або розмова > 3 год без подій', () => {
  assert.equal(staleCurrent({ state: 'ringing', updatedAt: new Date(NOW - 4 * 60000).toISOString() }, NOW), true)
  assert.equal(staleCurrent({ state: 'ringing', updatedAt: new Date(NOW - 60000).toISOString() }, NOW), false)
  assert.equal(staleCurrent({ state: 'talking', updatedAt: new Date(NOW - 2 * 3600000).toISOString() }, NOW), false)
  assert.equal(staleCurrent({ state: 'talking', updatedAt: new Date(NOW - 4 * 3600000).toISOString() }, NOW), true)
  assert.equal(staleCurrent({ state: 'ended' }, NOW), false)
})

test('хто дзвонить: ім\'я, відкрита заявка і етап; рядок для Asterisk ≤ 40 символів', () => {
  const q = quickClient({ e164: PHONE, lookup: LOOKUP, siteUrl: 'https://my.runferry.com', nowMs: NOW })
  assert.equal(q.name, 'Петренко Іван')
  assert.equal(q.requestNo, '558')
  assert.equal(q.requestOpen, true)
  assert.equal(q.stageUk, 'Діагностовано')
  assert.equal(q.known, true)
  assert.equal(callerNameText(q), 'Петренко Іван · №558')
  assert.equal(callerNameText(quickClient({ e164: '+380671234567', lookup: { requests: [], orders: [], profile: null }, nowMs: NOW })), '')
  assert.ok(callerNameText({ name: 'Дуже-дуже довге ім\'я клієнта, що не влазить', requestOpen: true, requestNo: '123456' }).length <= 40)
})

test('файл автонастройки: застосунок, робочий стіл, Action URL з токеном і змінними Yealink', () => {
  const cfg = buildProvisionConfig({ base: 'https://api.example/', token: TOKEN, apkFile: 'runferry-crm-1.0.1.apk', appVersion: '1.0.1' })
  assert.match(cfg, /^#!version:1\.0\.0\.1\n/)
  assert.match(cfg, new RegExp(`static\\.auto_provision\\.server\\.url = https://api\\.example/api/deskphone/p/${TOKEN}/\\n`))
  assert.match(cfg, new RegExp(`app\\.install_url = https://api\\.example/api/deskphone/p/${TOKEN}/runferry-crm-1\\.0\\.1\\.apk`))
  assert.match(cfg, /features\.launcher_default = com\.runferry\.deskphone\/com\.runferry\.deskphone\.MainActivity/)
  assert.match(cfg, /features\.action_uri_limit_ip = 127\.0\.0\.1/)
  assert.match(cfg, /pm\.version = special/)
  const inc = cfg.split('\n').find((l) => l.startsWith('action_url.incoming_call = '))
  assert.ok(inc.includes(`/api/deskphone/e/${TOKEN}?e=incoming_call&mac=$mac&cid=$call_id&remote=$remote`))
  assert.ok(inc.endsWith('&display=$display_remote'), 'ім\'я — останнім (може містити &)')
  for (const l of cfg.split('\n').filter((x) => x.startsWith('action_url.'))) assert.ok(l.length - l.indexOf('= ') - 2 <= 511, 'Yealink: до 511 символів')
  assert.doesNotMatch(buildProvisionConfig({ base: 'https://a', token: TOKEN, pmSpecial: false }), /pm\.version/)
})

test('маршрут події: токен, стан у deskPhones/{mac}, журнал, хто дзвонить', async () => {
  const db = memDb()
  const { base, close } = await serve({ adminDb: db, env: env(), now: () => NOW, lookupClient: async (p) => (p === PHONE ? LOOKUP : { requests: [], orders: [], profile: null }), verify: async () => owner })
  try {
    assert.equal((await fetch(`${base}/api/deskphone/e/wrong?${ev('incoming_call')}`)).status, 403)
    assert.equal((await fetch(`${base}/api/deskphone/e/${TOKEN}?e=incoming_call&mac=zz`)).status, 400)
    assert.equal((await fetch(`${base}/api/deskphone/e/${TOKEN}?e=evil&mac=${MAC}`)).status, 400)
    const r = await fetch(`${base}/api/deskphone/e/${TOKEN}?${ev('incoming_call', '&remote=sip:0661112233@sip.runferry.com&display=Петренко')}`)
    assert.equal(r.status, 200)
    assert.equal(await r.text(), 'OK')
    const d = db._get(`deskPhones/${MAC}`)
    assert.equal(d.current.state, 'ringing')
    assert.equal(d.current.phone, PHONE)
    assert.equal(d.current.client.name, 'Петренко Іван')
    assert.equal(d.current.client.requestNo, '558')
    assert.equal(d.current.clientLoaded, true)
    assert.equal(d.lastEvent, 'incoming_call')
    const logKey = `deskPhones/${MAC}/calls/${callKeyOf('1234567@10.0.0.5')}`
    assert.equal(db._get(logKey).state, 'ringing')
    await fetch(`${base}/api/deskphone/e/${TOKEN}?${ev('call_established')}`)
    await fetch(`${base}/api/deskphone/e/${TOKEN}?${ev('call_terminated')}`)
    assert.equal(db._get(`deskPhones/${MAC}`).current.state, 'ended')
    assert.equal(db._get(`deskPhones/${MAC}`).current.outcome, 'done')
    assert.equal(db._get(logKey).events.length, 3)
    // Подія пристрою — без дзвінка.
    assert.equal((await fetch(`${base}/api/deskphone/e/${TOKEN}?e=registered&mac=${MAC}`)).status, 200)
    assert.equal(db._get(`deskPhones/${MAC}`).lastEvent, 'registered')
  } finally { close() }
  // Без токена в env — 503.
  const s2 = await serve({ adminDb: memDb(), env: {}, now: () => NOW })
  try { assert.equal((await fetch(`${s2.base}/api/deskphone/e/${TOKEN}?${ev('incoming_call')}`)).status, 503) } finally { s2.close() }
})

test('автонастройка й APK: будь-який *.cfg — той самий файл, MAC реєструється; <mac>-local.cfg — 404', async () => {
  const db = memDb({ 'system/deskPhone': { apkVersion: '1.0.3' } })
  let asked = null
  const getApk = async (object) => { asked = object; return { stream: Readable.from([Buffer.from('APKDATA')]), size: 7 } }
  const { base, close } = await serve({ adminDb: db, env: env(), now: () => NOW, getApk })
  try {
    const r = await fetch(`${base}/api/deskphone/p/${TOKEN}/${MAC}.cfg`)
    assert.equal(r.status, 200)
    const text = await r.text()
    assert.match(text, /runferry-crm-1\.0\.3\.apk/)
    assert.match(text, new RegExp(`http://127\\.0\\.0\\.1:\\d+/api/deskphone/e/${TOKEN}\\?e=incoming_call`))
    assert.ok(db._get(`deskPhones/${MAC}`).lastProvisionAt)
    assert.equal((await fetch(`${base}/api/deskphone/p/${TOKEN}/y000000000110.cfg`)).status, 200)
    assert.equal((await fetch(`${base}/api/deskphone/p/${TOKEN}/${MAC}-local.cfg`)).status, 404)
    assert.equal((await fetch(`${base}/api/deskphone/p/bad/${MAC}.cfg`)).status, 403)
    const apk = await fetch(`${base}/api/deskphone/p/${TOKEN}/runferry-crm-1.0.3.apk`)
    assert.equal(apk.status, 200)
    assert.equal(apk.headers.get('content-type'), 'application/vnd.android.package-archive')
    assert.equal(await apk.text(), 'APKDATA')
    assert.equal(asked, 'deskphone/runferry-crm.apk')
  } finally { close() }
})

test('caller-name для Asterisk: лише з токеном посередника; ім\'я і номер відкритої заявки', async () => {
  const { base, close } = await serve({ adminDb: memDb(), env: env(), now: () => NOW, lookupClient: async (p) => (p === PHONE ? LOOKUP : { requests: [], orders: [], profile: null }) })
  try {
    const get = (n, auth = `Bearer ${PBX}`) => fetch(`${base}/api/deskphone/caller-name?number=${encodeURIComponent(n)}`, { headers: { authorization: auth } })
    assert.equal((await get('0661112233', `Bearer ${TOKEN}`)).status, 403, 'токен телефона тут не діє')
    const r = await get('0661112233')
    assert.equal(r.status, 200)
    assert.equal(await r.text(), 'Петренко Іван · №558')
    assert.equal(await (await get('+380671234567')).text(), '')
    assert.equal(await (await get('901')).text(), '')
    // Номер у заголовку (адреса без номера); заголовок важливіший за ?number=.
    const byHeader = (n, q = '') => fetch(`${base}/api/deskphone/caller-name${q}`, { headers: { authorization: `Bearer ${PBX}`, 'x-caller-number': n } }).then((x) => x.text())
    assert.equal(await byHeader('0661112233'), 'Петренко Іван · №558')
    assert.equal(await byHeader('0661112233', '?number=0671234567'), 'Петренко Іван · №558')
    assert.equal(await byHeader('0671234567'), '')
  } finally { close() }
})

test('головний екран: пропущені без пізнішої розмови, передзвони з ШІ і пошти, нагадування за часом', () => {
  const at = (min) => new Date(NOW - min * 60000).toISOString()
  const feed = [
    { type: 'call', gcid: '1', direction: 'in', kind: 'missed', at: at(30), phoneKey: '+380661112233', client: { name: 'Петренко Іван', phone: '+380 66 111 22 33' } },
    { type: 'call', gcid: '2', direction: 'in', kind: 'missed', at: at(50), phoneKey: '+380661112233' },
    { type: 'call', gcid: '3', direction: 'in', kind: 'missed', at: at(120), phoneKey: '+380671234567' },
    { type: 'call', gcid: '4', direction: 'out', kind: 'talk', billSec: 40, at: at(130), phoneKey: '+380671234567' }, // розмова раніше за пропущений — пропущений лишається
    { type: 'call', gcid: '5', direction: 'in', kind: 'missed', at: at(200), phoneKey: '+380501112233' },
    { type: 'call', gcid: '6', direction: 'out', kind: 'talk', billSec: 20, at: at(10), phoneKey: '+380501112233' }, // передзвонили — закрито
    { type: 'call', gcid: '7', direction: 'in', kind: 'bot', summary: true, at: at(15), phoneKey: '+380931112233', client: { name: 'Олег' } },
    { type: 'call', gcid: '8', direction: 'in', kind: 'voicemail', vmStatus: 'done', at: at(40), phoneKey: '+380971112233' },
    { type: 'call', gcid: '9', state: 'skipped', at: at(5) },
  ]
  const aiCards = { 7: { summary: 'Суть: не заряджається акумулятор.\nДалі: Передзвонити клієнту.' } }
  const voicemails = [{ gcid: '8', status: 'done', ai: { callback: true, gist: 'Просить передзвонити щодо замовлення' } }]
  const tasks = [
    { id: 'dp-a', status: 'open', kind: 'reminder', title: 'Оплата', dueAt: at(-60), phone: '+380661112233' },
    { id: 'dp-b', status: 'open', kind: 'reminder', title: 'Прострочене', dueAt: at(5) },
    { id: 'dp-c', status: 'open', kind: 'task', callback: true, title: 'Передзвонити після 14:00', phone: '+380631112233', clientName: 'Марія', createdAt: at(20) },
    { id: 'x', status: 'open', kind: 'task', title: 'Не передзвін' },
  ]
  const h = buildHome({ feed, tasks, voicemails, aiCards, nowMs: NOW })
  assert.deepEqual(h.missed.map((m) => [m.phone, m.count]), [['+380661112233', 2], ['+380971112233', 1], ['+380671234567', 1]])
  assert.equal(h.missed[0].name, 'Петренко Іван')
  assert.deepEqual(h.callbacks.map((c) => c.source).sort(), ['ai', 'task', 'voicemail'])
  assert.ok(h.callbacks.find((c) => c.source === 'ai').reason.includes('Передзвонити'))
  assert.deepEqual(h.reminders.map((r) => [r.id, r.overdue]), [['dp-b', true], ['dp-a', false]])
  assert.equal(h.recent.length, 8)
  // Журналу компанії немає — пропущені з телефона.
  const h2 = buildHome({ feed: [], desk: [{ direction: 'in', outcome: 'missed', phone: PHONE, startedAt: at(3) }], nowMs: NOW })
  assert.equal(h2.missed[0].source, 'desk')
})

test('шаблони SMS: ТТН із заявки, реквізити з налаштувань, помилка без даних', () => {
  const T = (id) => DEFAULT_SMS_TEMPLATES.find((t) => t.id === id)
  assert.match(templateText(T('ttn_in'), { sr: { waybillNumber: '20450000000001' } }).text, /20450000000001/)
  assert.ok(templateText(T('ttn_out'), { sr: {} }).error)
  assert.equal(templateText(T('requisites'), { settings: { requisitesText: 'IBAN UA00 0000' } }).text, 'IBAN UA00 0000')
  assert.ok(templateText(T('requisites'), { settings: {} }).error)
  assert.ok(templateText(T('link')).error, 'посилання — окрема дія')
  assert.match(reminderText({ title: 'Оплата <тест>', phone: PHONE, clientName: 'Іван' }), /&lt;тест&gt;.*\n.*Іван · \+380661112233\n.*\/client\/380661112233/s)
})

// Підробка агента (staffAgent.js): що підготувати і скільки разів виконано.
function fakeAgent() {
  const applied = []
  return {
    applied,
    loadCenters: async () => [{ id: 'c1', name: 'Буча' }],
    historyBrief: async () => ({ total: 1, entries: [{ at: '01.12.2026 10:00', kind: 'note', text: 'Нотатка' }] }),
    prepareNote: async (p, session) => (p.text ? { type: 'add_client_note', params: { entryId: 'hn_12345678', phone: PHONE, text: p.text, chatId: session?.id }, summary: 'Записати нотатку' } : { error: 'Порожня нотатка.' }),
    prepareSms: async (p) => (p.text ? { type: 'send_sms', params: { phone: PHONE, text: p.text, segments: 1, requestId: p.requestId || null }, summary: `Надіслати SMS: «${p.text}»` } : { error: 'Порожній текст SMS.' }),
    prepareRepair: async (p) => (p.centerId ? { type: 'create_repair', params: { requestId: 'sr-dp-261210-ABCD', phone: PHONE, centerId: p.centerId, complaint: p.complaint }, summary: 'Створити ремонт' } : { error: 'Невідомий сервісний центр.' }),
    applyAgentAction: async (staff, action) => {
      applied.push(action)
      if (action.type === 'create_repair' && applied.filter((a) => a.type === 'create_repair').length === 1) return { ok: false, code: 'TTN_FAILED', text: '⛔ ТТН не створено', retryable: true }
      return { ok: true, code: action.type === 'send_sms' ? 'SENT' : 'CREATED', text: '✅ Готово' }
    },
  }
}

test('дії з підтвердженням: SMS виконується один раз; чужий, прострочений — відмова; ремонт без ТТН можна повторити', async () => {
  const db = memDb({ 'serviceRequests/sr-new': { ...LOOKUP.requests[1] } })
  const agent = fakeAgent()
  let t = NOW
  let who = owner
  const { base, close } = await serve({ adminDb: db, env: env(), now: () => t, agent, verify: async () => who })
  const post = (path, body) => fetch(`${base}/api/deskphone/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  try {
    let r = await post('prepare', { type: 'sms', phone: PHONE, templateId: 'ttn_in', requestId: 'sr-new' })
    assert.equal(r.status, 400, 'у заявки немає ТТН до сервісу')
    r = await post('prepare', { type: 'sms', phone: PHONE, text: 'Добрий день' })
    assert.equal(r.status, 200)
    const id = r.body.data.actionId
    assert.match(r.body.data.summary, /Добрий день/)
    assert.equal(agent.applied.length, 0, 'до підтвердження нічого не надіслано')
    who = { ...owner, uid: 'other' }
    assert.equal((await post('confirm', { actionId: id })).status, 403)
    who = owner
    r = await post('confirm', { actionId: id })
    assert.equal(r.body.data.ok, true)
    r = await post('confirm', { actionId: id })
    assert.equal(r.body.data.repeated, true)
    assert.equal(agent.applied.length, 1, 'повтор не надсилає вдруге')
    // Прострочена дія.
    r = await post('prepare', { type: 'sms', phone: PHONE, text: 'Ще раз' })
    t = NOW + 16 * 60000
    assert.equal((await post('confirm', { actionId: r.body.data.actionId })).status, 410)
    t = NOW
    // Ремонт: перша спроба — ТТН не створено (retryable) → та сама дія вдруге.
    r = await post('prepare', { type: 'repair', phone: PHONE, centerId: 'c1', complaint: 'Не працює руль' })
    const rid = r.body.data.actionId
    r = await post('confirm', { actionId: rid })
    assert.equal(r.body.data.ok, false)
    assert.equal(r.body.data.retryable, true)
    r = await post('confirm', { actionId: rid })
    assert.equal(r.body.data.ok, true)
    // Посилання: у заявки є GUID 1С.
    const sent = []
    const s2 = await serve({ adminDb: db, env: env(), now: () => NOW, agent, verify: async () => owner, resendRequestLink: async (a) => { sent.push(a); return { channel: 'sms', repeated: false } } })
    try {
      const p2 = (body) => fetch(`${s2.base}/api/deskphone/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json())
      const prep = await p2({ type: 'link', requestId: 'sr-new' })
      assert.match(prep.data.summary, /№558/)
      const c = await fetch(`${s2.base}/api/deskphone/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actionId: prep.data.actionId }) }).then((x) => x.json())
      assert.equal(c.data.ok, true)
      assert.equal(sent[0].serviceRequestId, 'sr-new')
      assert.equal(sent[0].key, `dp-${prep.data.actionId}`)
    } finally { s2.close() }
  } finally { close() }
})

test('нотатка, нагадування, передзвін; Telegram власнику в строк — один раз; закриття задачі', async () => {
  const db = memDb()
  const agent = fakeAgent()
  let t = NOW
  const tg = []
  const telegram = { send: async (chat, thread, text) => { tg.push({ chat, text }); return { ok: true, result: { message_id: 1 } } } }
  const { base, close, mod } = await serve({ adminDb: db, env: env(), now: () => t, agent, verify: async () => owner, telegram })
  const post = (path, body, headers = {}) => fetch(`${base}/api/deskphone/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  try {
    let r = await post('note', { phone: PHONE, text: 'Чекає дзвінка', mac: MAC })
    assert.equal(r.body.data.ok, true)
    assert.equal(agent.applied[0].type, 'add_client_note')
    assert.equal(agent.applied[0].params.chatId, MAC, 'джерело нотатки — цей телефон')
    assert.equal((await post('task', { kind: 'reminder', title: 'Без часу' })).status, 400)
    r = await post('task', { kind: 'reminder', title: 'Нагадати про оплату', phone: '0661112233', clientName: 'Іван', dueAt: new Date(NOW + 3600000).toISOString(), mac: MAC })
    const id = r.body.data.id
    assert.match(id, /^dp-/)
    const doc = db._get(`botTasks/${id}`)
    assert.equal(doc.kind, 'reminder')
    assert.equal(doc.phone, PHONE)
    assert.equal(doc.status, 'open')
    assert.equal(doc.telegram.state, 'waiting')
    r = await post('task', { kind: 'callback', title: 'Передзвонити', phone: PHONE })
    assert.equal(db._get(`botTasks/${r.body.data.id}`).callback, true)
    assert.equal((await post('tick', {}, { 'x-admin-token': 'bad' })).status, 403)
    assert.deepEqual((await post('tick', {}, { 'x-admin-token': 'adm' })).body.data.sent, 0, 'ще не час')
    t = NOW + 3600000 + 1000
    assert.equal((await post('tick', {}, { 'x-admin-token': 'adm' })).body.data.sent, 1)
    assert.equal((await mod.tick()).sent, 0, 'другий тік не надсилає вдруге')
    assert.equal(tg.length, 1)
    assert.equal(tg[0].chat, '555')
    assert.match(tg[0].text, /Нагадати про оплату/)
    assert.equal(db._get(`botTasks/${id}`).telegram.state, 'sent')
    r = await post(`task/${id}/done`, { result: 'Оплатив' })
    assert.equal(db._get(`botTasks/${id}`).status, 'done')
  } finally { close() }
})

test('доступ: маршрути застосунку — лише власник; картка, пошук і меню', async () => {
  const db = memDb({ 'system/deskPhone': { requisitesText: 'IBAN' } })
  let who = null
  const { base, close } = await serve({
    adminDb: db, env: env(), now: () => NOW, agent: fakeAgent(), verify: async () => who,
    lookupClient: async (p) => (p === PHONE ? LOOKUP : { requests: [], orders: [], profile: null }),
    loadCard: async (e164) => ({ phone: e164, name: 'Петренко Іван', requests: [{ id: 'sr-new', number: '558', status: 'in_work' }], calls: [], orders: [] }),
    findRequests: async (staff, q) => ({ requests: q.name || q.number === '558' ? [{ id: 'sr-new', number: '0000558', clientName: 'Петренко Іван', clientPhone: '380661112233', boat: 'Runferry X', statusLabel: 'В роботі', createdAt: '2026-12-01' }] : [] }),
  })
  const post = (path, body) => fetch(`${base}/api/deskphone/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  try {
    assert.equal((await post('card', { phone: PHONE })).status, 403)
    assert.equal((await fetch(`${base}/api/deskphone/meta`)).status, 403)
    who = owner
    let r = await post('card', { phone: '0661112233' })
    assert.equal(r.status, 200)
    const d = r.body.data
    assert.equal(d.card.requests[0].open, true)
    assert.equal(d.card.requests[0].clientPage, true)
    assert.equal(d.lastAddress.city, 'Буча')
    assert.deepEqual(d.boats.map((b) => b.model), ['Runferry X', 'Solo V2', 'Solo V3'])
    assert.deepEqual(d.boats.map((b) => b.source), ['request', 'request', 'order'], 'різні моделі — обидва записи')
    assert.equal(d.quick.requestNo, '558')
    assert.equal(d.history.total, 1)
    r = await post('search', { q: 'Петренко' })
    assert.equal(r.body.data.results[0].phone, PHONE)
    r = await post('search', { q: '№558' })
    assert.equal(r.body.data.results[0].requestNo, '558', 'номер заявки — без нулів')
    r = await post('search', { q: '066 111 22 33' })
    assert.equal(r.body.data.results[0].name, 'Петренко Іван')
    r = await fetch(`${base}/api/deskphone/meta`).then((x) => x.json())
    assert.equal(r.data.requisitesSet, true)
    assert.ok(r.data.smsTemplates.find((x) => x.id === 'invite'))
    assert.deepEqual(r.data.centers, [{ id: 'c1', name: 'Буча' }])
    assert.ok(r.data.companyNumbers.includes('+380679278039') && r.data.companyNumbers.includes('901'), 'номери компанії й бота — для попередження перед набором')
    assert.equal(r.data.transferTargets.some((t) => t.number === '901'), false, 'бота серед швидких цілей переводу немає')
    assert.ok(r.data.dialBlocks[0].numbers.includes('+380679278039'), 'номери компанії зі стола не набираються')
    assert.deepEqual(r.data.dialBlocks[1].numbers, ['901', '906'])
    assert.match(r.data.dialBlocks[1].text, /iPhone/)
    assert.equal(r.data.transferEnabled, false, 'перевід на посереднику вимкнено')
    Object.assign(db._get('system/deskPhone'), { dialBlocks: [{ numbers: ['0501112233', ''], text: ' Не можна\n ' }, { numbers: [] }], transferEnabled: true })
    r = await fetch(`${base}/api/deskphone/meta`).then((x) => x.json())
    assert.deepEqual(r.data.dialBlocks, [{ numbers: ['0501112233'], text: 'Не можна' }], 'власний перелік; порожні — геть')
    assert.equal(r.data.transferEnabled, true)
    assert.equal((await post('settings', { requisitesText: 'Счёт' })).status, 400, 'лише українською')
    assert.equal((await post('settings', { requisitesText: 'ФОП Іваненко, IBAN UA00' })).status, 200)
  } finally { close() }
})

test('резюме розмови: остання розмова з людиною на 906; запис не готовий — pending; готовий — розшифровка, ШІ, кеш', async () => {
  const sec = (iso) => String(Math.floor(Date.parse(iso) / 1000))
  const ANS = (gcid, startIso, rec = 'uploaded') => ({
    generalCallID: gcid, startTime: sec(startIso), callType: '0', internalNumber: '906', externalNumber: '0661112233',
    waitsec: '5', billsec: '95', disposition: 'ANSWER', recordingStatus: rec, pbxNumberData: { number: '0679278039' },
    historyData: [{ waitsec: '5', billsec: '95', disposition: 'ANSWER', internalNumber: '906' }],
  })
  const BOT = { ...ANS('9', '2026-12-10T09:58:00Z'), internalNumber: '901', historyData: [{ billsec: '60', disposition: 'ANSWER', internalNumber: '901' }] }
  const hit = pickConversation([ANS('1', '2026-12-10T09:00:00Z'), ANS('2', '2026-12-10T09:50:00Z'), BOT, { ...ANS('3', '2026-12-10T09:55:00Z'), billsec: '3' }], { nowMs: NOW })
  assert.equal(hit.rec.generalCallID, '2')
  assert.equal(pickConversation([ANS('1', '2026-12-09T09:00:00Z')], { nowMs: NOW }), null, 'старша за 6 год')

  const db = memDb()
  let rec = 'none'
  const calls = []
  const binotel = async (method, body) => {
    calls.push(method)
    if (method === 'stats/history-by-external-number') return { callDetails: { a: ANS('2', '2026-12-10T09:50:00Z', rec) } }
    if (method === 'stats/call-record') return { url: 'https://rec.example/2.mp3' }
    throw new Error(method)
  }
  let stt = 0
  const transcribe = async (buf, opts) => {
    stt += 1
    assert.equal(opts.multiChannel, true)
    return { text: '', durationSec: 95, engine: 'x', costUsd: 0.01, words: [
      { text: 'Добрий', start: 0, channel_index: 0 }, { text: 'день,', start: 0.5, channel_index: 0 },
      { text: 'у', start: 1, channel_index: 1 }, { text: 'мене', start: 1.2, channel_index: 1 }, { text: 'Solo', start: 1.4, channel_index: 1 }, { text: 'не', start: 1.6, channel_index: 1 }, { text: 'їде', start: 1.8, channel_index: 1 }, { text: 'вперед', start: 2, channel_index: 1 },
    ] }
  }
  let prompt = ''
  const anthropic = { beta: { messages: { create: async (req) => {
    prompt = req.messages[0].content
    return { stop_reason: 'end_turn', model: 'claude-opus-5-5', usage: { input_tokens: 500, output_tokens: 100 }, content: [{ type: 'text', text: JSON.stringify({ gist: 'Не їде вперед', complaint: 'Кораблик Solo не їде вперед', boat: 'Solo', next: 'Відправити на ремонт', repair: true }) }] }
  } } } }
  const sum = makeDeskSummary({ adminDb: db, getBinotel: () => binotel, transcribe, anthropic, fetchAudio: async () => Buffer.from('mp3'), now: () => NOW, log: () => {} })
  let r = await sum.forPhone({ phone: '0661112233' })
  assert.equal(r.status, 'pending')
  rec = 'uploaded'
  r = await sum.forPhone({ phone: PHONE })
  assert.equal(r.status, 'done')
  assert.equal(r.complaint, 'Кораблик Solo не їде вперед')
  assert.equal(r.boat, 'Solo')
  assert.match(prompt, /Сторона 1: Добрий день,\nСторона 2: у мене Solo не їде вперед/)
  r = await sum.forPhone({ phone: PHONE })
  assert.equal(r.status, 'done')
  assert.equal(stt, 1, 'з кешу — без повторної розшифровки')
  assert.equal(db._get('callSummaries/2').ai.repair, true)
  assert.equal((await sum.forPhone({ phone: '123' })).status, 'none')
})

test('кораблики в картці: модель із заявки і та сама модель із покупки — один запис із серійним номером', async () => {
  const lookup = { ...LOOKUP, orders: [{ id: 'bo-2', status: 'done', soldAt: '2025-04-01T10:00:00Z', serialNumber: 'RF-777', model: 'solo v2' }] }
  const { base, close } = await serve({
    adminDb: memDb(), env: env(), now: () => NOW, agent: fakeAgent(), verify: async () => owner,
    lookupClient: async () => lookup, loadCard: async (e164) => ({ phone: e164, requests: [], calls: [], orders: [] }),
  })
  try {
    const r = await fetch(`${base}/api/deskphone/card`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: PHONE }) }).then((x) => x.json())
    assert.deepEqual(r.data.boats.map((b) => [b.model, b.serial, b.source]), [['Runferry X', null, 'request'], ['solo v2', 'RF-777', 'order']])
  } finally { close() }
})


test('перевід від бота 901: клієнт — з Binotel online-calls (дзвінок на лінії стола 906, інакше єдиний на 901)', () => {
  const online = [
    { generalCallID: '1', externalNumber: '0661112233', internalNumber: '906', startTime: String(NOW / 1000 - 60), disposition: 'CALLING' },
    { generalCallID: '2', externalNumber: '0671234567', internalNumber: '901', startTime: String(NOW / 1000 - 30), disposition: 'ONLINE' },
  ]
  assert.deepEqual(pickTransferred(online, { internal: '901', nowMs: NOW }), { phone: PHONE, gcid: '1', via: '901' })
  assert.deepEqual(pickTransferred(online.slice(1), { internal: '901', nowMs: NOW }), { phone: '+380671234567', gcid: '2', via: '901' })
  assert.equal(pickTransferred([...online.slice(1), { ...online[1], generalCallID: '3', externalNumber: '0501112233' }], { internal: '901', nowMs: NOW }), null, 'двоє на 901 — не вгадуємо')
  assert.equal(pickTransferred([], { internal: '901', nowMs: NOW }), null)
})

test('стіл: вхідний від 901 — сервер знаходить клієнта; caller-name на 901 — те саме; DND з телефона — стан і журнал', async () => {
  const db = memDb()
  const online = [{ generalCallID: '7777', externalNumber: '0661112233', internalNumber: '906', startTime: String(NOW / 1000 - 40), disposition: 'CALLING' }]
  let calls = 0
  const binotel = async (method, body, opts) => { calls += 1; assert.equal(method, 'stats/online-calls'); assert.equal(opts.priority, 1); return { callDetails: online } }
  const { base, close } = await serve({
    adminDb: db, env: env(), now: () => NOW, getBinotel: () => binotel, sleep: async () => {},
    lookupClient: async (p) => (p === PHONE ? LOOKUP : { requests: [], orders: [], profile: null }),
  })
  try {
    const r = await fetch(`${base}/api/deskphone/e/${TOKEN}?e=incoming_call&mac=${MAC}&cid=t901&remote=sip:901@sip.runferry.com&display=901`)
    assert.equal(r.status, 200)
    const cur = db._get(`deskPhones/${MAC}`).current
    assert.equal(cur.phone, PHONE)
    assert.equal(cur.via, '901')
    assert.equal(cur.gcid, '7777')
    assert.equal(cur.client.name, 'Петренко Іван')
    assert.equal(cur.clientLoaded, true)
    const name = await fetch(`${base}/api/deskphone/caller-name?number=901`, { headers: { authorization: `Bearer ${PBX}` } }).then((x) => x.text())
    assert.equal(name, 'Петренко Іван · №558')
    assert.equal(calls, 1, 'online-calls — з кешу 3 с')
    // DND з телефона.
    await fetch(`${base}/api/deskphone/e/${TOKEN}?e=dnd_on&mac=${MAC}`)
    await fetch(`${base}/api/deskphone/e/${TOKEN}?e=dnd_on&mac=${MAC}`)
    assert.equal(db._get(`deskPhones/${MAC}`).dnd, true)
    assert.equal(db._keys('switchLog/').length, 1, 'той самий стан — без другого запису')
    await fetch(`${base}/api/deskphone/e/${TOKEN}?e=dnd_off&mac=${MAC}`)
    assert.equal(db._get(`deskPhones/${MAC}`).dnd, false)
    assert.equal(db._keys('switchLog/').length, 2)
  } finally { close() }
})

test('дії в одне натискання: нагадати через годину і передзвонити — одразу; реквізити і заявка з розмови — через «Підтвердити»', async () => {
  const db = memDb({ 'serviceRequests/sr-new': { ...LOOKUP.requests[1] } })
  const agent = fakeAgent()
  let summary = { status: 'pending' }
  const { base, close } = await serve({
    adminDb: db, env: env(), now: () => NOW, agent, verify: async () => owner,
    lookupClient: async () => LOOKUP, summary: { forPhone: async () => summary },
  })
  const q = (body) => fetch(`${base}/api/deskphone/quick`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: PHONE, mac: MAC, ...body }) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  try {
    let r = await q({ action: 'remind_1h' })
    assert.equal(r.body.data.done, true)
    const t1 = db._get(`botTasks/${r.body.data.taskId}`)
    assert.equal(t1.kind, 'reminder')
    assert.equal(t1.dueAt, new Date(NOW + 3600000).toISOString())
    assert.match(t1.title, /Петренко Іван/)
    r = await q({ action: 'callback_later' })
    assert.equal(db._get(`botTasks/${r.body.data.taskId}`).callback, true)
    r = await q({ action: 'sms_requisites' })
    assert.equal(r.status, 400)
    assert.equal(r.body.error.code, 'NO_REQUISITES')
    await db.collection('system').doc('deskPhone').set({ requisitesText: 'ФОП Іваненко, IBAN UA00' }, { merge: true })
    r = await q({ action: 'sms_requisites' })
    assert.ok(r.body.data.pending.actionId)
    assert.match(r.body.data.pending.summary, /IBAN UA00/)
    assert.equal(agent.applied.length, 0, 'до «Підтвердити» нічого не надіслано')
    // Заявка з розмови: резюме ще готується → «pending»; готове, центр один → дія на підтвердження.
    r = await q({ action: 'repair_from_call' })
    assert.equal(r.body.data.status, 'pending')
    summary = { status: 'none' }
    r = await q({ action: 'repair_from_call' })
    assert.deepEqual(r.body.data.needs, ['complaint'])
    assert.equal(r.body.data.draft.centerId, 'c1')
    assert.equal(r.body.data.draft.clientName, 'Петренко Іван')
    summary = { status: 'done', complaint: 'Не працює кермо', boat: 'Solo V2', gist: 'Кермо' }
    r = await q({ action: 'repair_from_call' })
    assert.ok(r.body.data.pending.actionId)
    assert.equal(r.body.data.draft.complaint, 'Не працює кермо')
    assert.equal(r.body.data.draft.boat, 'Solo V2')
    assert.equal((await q({ action: 'hack' })).status, 400)
  } finally { close() }
})

test('перемикачі: бот 901 — стан, «Підтвердити», журнал, той самий сценарій назад; шлюз — лише коли він читає; DND — команда телефону', async () => {
  const ROUTING = { enabled: true, scope: 'all', mode: 'route', routeId: 124749, routeType: 'route', knownRoutes: { 124749: 'бот' } }
  assert.equal(botState(ROUTING).on, true)
  assert.equal(botState({ ...ROUTING, mode: 'passthrough' }).on, false)
  assert.equal(botState({ ...ROUTING, scope: 'test' }).on, false)
  assert.equal(botState({ ...ROUTING, enabled: false }).available, false)
  assert.equal(botState(null).available, false)
  const db = memDb({ 'system/binotelRouting': ROUTING, [`deskPhones/${MAC}`]: { mac: MAC, dnd: false } })
  const { base, close } = await serve({ adminDb: db, env: env(), now: () => NOW, agent: fakeAgent(), verify: async () => owner })
  const post = (path, body) => fetch(`${base}/api/deskphone/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  const state = async () => (await fetch(`${base}/api/deskphone/switches?mac=${MAC}`).then((x) => x.json())).data
  try {
    let st = await state()
    assert.deepEqual(st.switches.map((x) => [x.id, x.on, x.available]), [['bot901', true, true], ['forward', false, false], ['night', false, false], ['dnd', false, true]])
    assert.equal((await post('switches/prepare', { id: 'bot901', on: true })).body.error.code, 'SAME')
    let r = await post('switches/prepare', { id: 'bot901', on: false, mac: MAC })
    assert.match(r.body.data.summary, /Вимкнути бота 901/)
    assert.equal(db._get('system/binotelRouting').mode, 'route', 'до «Підтвердити» нічого не змінено')
    r = await post('confirm', { actionId: r.body.data.actionId })
    assert.equal(r.body.data.ok, true)
    const off = db._get('system/binotelRouting')
    assert.equal(off.mode, 'passthrough')
    assert.equal(off.scope, 'all')
    assert.equal(off.knownRoutes[124749], 'бот', 'інші поля документа не чіпаємо')
    assert.match(off.updatedBy, /^deskphone:admin@runferry\.de$/)
    assert.equal(db._get('system/deskPhone').botOnConfig.routeId, 124749)
    st = await state()
    assert.equal(st.switches[0].on, false)
    assert.equal(st.log[0].switch, 'bot901')
    assert.equal(st.log[0].to, false)
    assert.equal(st.log[0].by, 'admin@runferry.de')
    r = await post('switches/prepare', { id: 'bot901', on: true })
    await post('confirm', { actionId: r.body.data.actionId })
    const on = db._get('system/binotelRouting')
    assert.deepEqual([on.scope, on.mode, on.routeId], ['all', 'route', 124749])
    // Шлюз ще не читає перемикачі — відмова без змін.
    assert.equal((await post('switches/prepare', { id: 'night', on: true })).status, 409)
    assert.equal(st.switches[2].text, 'Чекає оновлення шлюзу 901')
    // Шлюз оновлено, але нічне меню в ньому не налаштоване — причина інша.
    await db.collection('system').doc('voiceGateway').set({ readsSwitches: ['forwardToMobile', 'ownerDnd'], gatewayAt: new Date(NOW).toISOString(), switches: { forwardToMobile: true } })
    st = await state()
    assert.match(st.switches[2].text, /немає чергового/)
    await db.collection('system').doc('voiceGateway').set({ readsSwitches: [], gatewayAt: new Date(NOW).toISOString() }, { merge: true })
    assert.equal((await state()).switches[1].text, 'Шлюз 901 зупинено')
    await db.collection('system').doc('voiceGateway').set({ readsSwitches: ['afterHoursMenu', 'forwardToMobile', 'ownerDnd'] }, { merge: true })
    st = await state()
    assert.deepEqual(st.switches.slice(1, 3).map((x) => [x.id, x.on, x.available]), [['forward', true, true], ['night', false, true]])
    r = await post('switches/prepare', { id: 'forward', on: false })
    assert.match(r.body.data.summary, /лінію 906/)
    assert.match(r.body.data.summary, /з'єднати не вдалося/)
    // Нічне меню: поки T-259 не прийнята — лише тестовим номерам.
    r = await post('switches/prepare', { id: 'night', on: true })
    assert.match(r.body.data.summary, /лише для тестових номерів/)
    await post('confirm', { actionId: r.body.data.actionId })
    assert.equal(db._get('system/voiceGateway').switches.afterHoursMenu, 'test')
    assert.equal(db._get('system/voiceGateway').switches.forwardToMobile, true, 'сусідній перемикач не стерто')
    assert.equal((await state()).switches[2].text, 'Лише тестовим номерам')
    await db.collection('system').doc('voiceGateway').set({ switches: { forwardToMobile: true, afterHoursMenu: 'off' } }, { merge: true })
    await db.collection('system').doc('deskPhone').set({ nightMenuFull: true }, { merge: true })
    r = await post('switches/prepare', { id: 'night', on: true })
    assert.match(r.body.data.summary, /для ВСІХ/)
    await post('confirm', { actionId: r.body.data.actionId })
    assert.equal(db._get('system/voiceGateway').switches.afterHoursMenu, 'on')
    // DND: дія повертає команду телефону; шлюз отримує ownerDnd.
    r = await post('switches/prepare', { id: 'dnd', on: true, mac: MAC })
    assert.match(r.body.data.summary, /не набиратиме ні 906, ні ваш мобільний/)
    r = await post('confirm', { actionId: r.body.data.actionId })
    assert.equal(r.body.data.local, 'DNDOn')
    assert.equal(db._get('system/voiceGateway').switches.ownerDnd, true)
    assert.equal(db._get(`deskPhones/${MAC}`).dndWanted, true)
    assert.equal(db._keys('switchLog/').length, 5)
  } finally { close() }
})

test('аварійні режими автонастройки: nolauncher — штатний робочий стіл; rollback — прибрати застосунок і події; режим тримається', async () => {
  const n = buildProvisionConfig({ base: 'https://a', token: TOKEN, mode: 'nolauncher' })
  assert.match(n, new RegExp(`static\\.auto_provision\\.server\\.url = https://a/api/deskphone/p/${TOKEN}/nolauncher/\\n`))
  assert.match(n, /\nfeatures\.launcher_default = \n/)
  assert.match(n, /app\.install_url = /)
  assert.match(n, /action_url\.incoming_call = https:/)
  const r = buildProvisionConfig({ base: 'https://a', token: TOKEN, mode: 'rollback' })
  assert.match(r, new RegExp(`static\\.auto_provision\\.server\\.url = https://a/api/deskphone/p/${TOKEN}/rollback/\\n`))
  assert.match(r, /\napp\.uninstall = com\.runferry\.deskphone\n/)
  assert.doesNotMatch(r, /app\.install_url|pm\.version/)
  assert.match(r, /\naction_url\.incoming_call = \n/)
  assert.match(buildProvisionConfig({ base: 'https://a', token: TOKEN, mode: 'rollback', stockLauncher: 'com.yealink.launcher/com.yealink.launcher.Main' }), /\nfeatures\.launcher_default = com\.yealink\.launcher\/com\.yealink\.launcher\.Main\n/)
  assert.match(buildProvisionConfig({ base: 'https://a', token: TOKEN, mode: 'nolauncher', stockLauncher: 'bad value; rm' }), /\nfeatures\.launcher_default = \n/, 'сміття — порожнє значення')
  const db = memDb({ 'system/deskPhone': { provisionMode: 'rollback' } })
  const { base, close } = await serve({ adminDb: db, env: env(), now: () => NOW })
  try {
    assert.match(await (await fetch(`${base}/api/deskphone/p/${TOKEN}/y000000000000.cfg`)).text(), /app\.uninstall/, 'режим із документа — для звичайної адреси')
    assert.match(await (await fetch(`${base}/api/deskphone/p/${TOKEN}/nolauncher/${MAC}.cfg`)).text(), /режим nolauncher/)
    assert.equal((await fetch(`${base}/api/deskphone/p/${TOKEN}/evil/${MAC}.cfg`)).status, 404)
    assert.equal((await fetch(`${base}/api/deskphone/p/bad/rollback/${MAC}.cfg`)).status, 403)
    // Сирі значення події — для перевірки на телефоні.
    await fetch(`${base}/api/deskphone/e/${TOKEN}?e=incoming_call&mac=${MAC}&cid=abc@1.2.3.4&remote=sip:0661112233@sip.runferry.com&display=Ivan`)
    assert.equal(db._get(`deskPhones/${MAC}`).lastRaw.remote, 'sip:0661112233@sip.runferry.com')
    assert.equal(db._get(`deskPhones/${MAC}/calls/${callKeyOf('abc@1.2.3.4')}`).raw.cid, 'abc@1.2.3.4')
  } finally { close() }
})
