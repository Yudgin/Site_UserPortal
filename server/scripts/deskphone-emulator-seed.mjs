// Вигадані дані для перевірки застосунку настільного телефона (runferry-deskphone) на ЕМУЛЯТОРАХ Firebase — не в бою.
// Запуск (з теки server/, емулятори Auth і Firestore уже працюють, проєкт demo-runferry):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIREBASE_PROJECT_ID=demo-runferry \
//   DESKPHONE_SEED_PASSWORD=<пароль для входу в емуляторі> node scripts/deskphone-emulator-seed.mjs
// Без адрес емуляторів і без проєкту demo-* скрипт нічого не робить (захист від запису в бій).
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { getAuth } from 'firebase-admin/auth'

const project = process.env.FIREBASE_PROJECT_ID || ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !project.startsWith('demo-')) {
  console.error('Лише для емуляторів: потрібні FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST і FIREBASE_PROJECT_ID=demo-…')
  process.exit(1)
}
const password = process.env.DESKPHONE_SEED_PASSWORD || ''
if (password.length < 8) {
  console.error('Задайте DESKPHONE_SEED_PASSWORD (≥ 8 символів) — пароль власника в емуляторі Auth')
  process.exit(1)
}
initializeApp({ projectId: project })
const db = getFirestore()
const now = Date.now()
const ago = (min) => new Date(now - min * 60000).toISOString()

const IVAN = '+380661112233'
const MARIA = '+380671234567'
const OLEG = '+380931112233'
const PETRO = '+380971112233'
const BOT = '+380501112233'

const docs = {
  'serviceCenters/c-bucha': { name: 'Буча', active: true },
  'serviceCenters/c-obolon': { name: 'Київ, Оболонь', active: true },
  'serviceRequests/sr-demo-1': {
    clientPhone: IVAN, clientName: 'Петренко Іван Олегович', status: 'in_work', stage: 'diagnosed',
    onec: { number: '0000558', guid: '0f8e3a52-1c3b-11ef-9c6a-005056b6a1b2' }, boat: 'Solo V2',
    complaint: 'Не тримає курс на автопілоті, тягне вліво', createdAt: ago(3 * 1440), updatedAt: ago(1440),
    waybillNumber: '20450000000001', clientCityName: 'Буча', clientWarehouseName: 'Відділення №3', serviceCenterId: 'c-bucha',
  },
  'serviceRequests/sr-demo-0': {
    clientPhone: IVAN, clientName: 'Петренко Іван Олегович', status: 'done', stage: 'handed_over', onec: { number: '0000501' },
    boat: 'Solo V2', complaint: 'Не вмикається ехолот', createdAt: ago(200 * 1440), updatedAt: ago(190 * 1440), returnTtn: '20450000000002',
    doneAt: ago(190 * 1440), serviceCenterId: 'c-bucha',
  },
  'serviceRequests/sr-demo-2': {
    clientPhone: MARIA, clientName: 'Коваленко Марія', status: 'new', boat: 'Камарад', complaint: 'Не заряджається акумулятор',
    createdAt: ago(240), updatedAt: ago(240), serviceCenterId: 'c-obolon',
  },
  'boatOrders/bo-demo-1': { clientPhone: IVAN, status: 'done', soldAt: '2025-05-13T10:00:00Z', serialNumber: 'RF-1234', model: 'Solo V2' },
  'callFeed/g-9001': { type: 'call', gcid: '9001', direction: 'in', kind: 'missed', at: ago(25), phoneKey: OLEG, state: 'done', billSec: 0, client: { name: null, phone: OLEG } },
  'callFeed/g-9002': { type: 'call', gcid: '9002', direction: 'in', kind: 'missed', at: ago(70), phoneKey: MARIA, state: 'done', billSec: 0, client: { name: 'Коваленко Марія', phone: MARIA } },
  'callFeed/g-9003': { type: 'call', gcid: '9003', direction: 'in', kind: 'missed', at: ago(95), phoneKey: MARIA, state: 'done', billSec: 0, client: { name: 'Коваленко Марія', phone: MARIA } },
  'callFeed/g-9004': { type: 'call', gcid: '9004', direction: 'in', kind: 'voicemail', vmStatus: 'done', at: ago(140), phoneKey: PETRO, state: 'done', billSec: 0, summary: true, client: { name: null, phone: PETRO } },
  'callFeed/g-9005': { type: 'call', gcid: '9005', direction: 'in', kind: 'bot', at: ago(50), phoneKey: BOT, state: 'done', billSec: 95, summary: true, client: { name: 'Сидоренко Олександр', phone: BOT } },
  'callFeed/g-9006': { type: 'call', gcid: '9006', direction: 'in', kind: 'answered', at: ago(300), phoneKey: IVAN, state: 'done', billSec: 184, client: { name: 'Петренко Іван Олегович', phone: IVAN } },
  'callFeed/g-9007': { type: 'call', gcid: '9007', direction: 'out', kind: 'talk', at: ago(330), phoneKey: '+380631112233', state: 'done', billSec: 61, client: { name: null, phone: '+380631112233' } },
  'voicemails/9004': { gcid: '9004', phone: PETRO, at: ago(140), status: 'done', transcript: { text: 'Добрий день, це Петро. Потрібен гвинт до Камарада, передзвоніть.', durationSec: 9 }, ai: { kind: 'message', gist: 'Петро просить передзвонити щодо гвинта до Камарада', next: 'Передзвонити', callback: true } },
  'callEvents/ai-9005': { summary: 'Суть: клієнт питає, чи можна замінити гвинт самому.\nДалі: Передзвонити клієнту до 17:00.', phone: BOT, at: ago(50) },
  'botTasks/dp-demo-1': { id: 'dp-demo-1', kind: 'reminder', title: 'Нагадати Петренку про оплату діагностики', phone: IVAN, clientName: 'Петренко Іван', dueAt: ago(-120), status: 'open', source: 'deskphone', telegram: { state: 'waiting' }, createdAt: ago(60) },
  'botTasks/dp-demo-2': { id: 'dp-demo-2', kind: 'task', callback: true, title: 'Передзвонити після 14:00 — уточнити адресу НП', phone: '+380631112233', clientName: 'Марія Шевчук', dueAt: null, status: 'open', source: 'deskphone', createdAt: ago(90) },
  'botTasks/dp-demo-3': { id: 'dp-demo-3', kind: 'reminder', title: 'Перевірити, чи приїхав кораблик Коваленко', phone: MARIA, clientName: 'Коваленко Марія', dueAt: ago(10), status: 'open', source: 'deskphone', telegram: { state: 'sent' }, createdAt: ago(600) },
  'clientHistory/hn_demo1': { phone: IVAN, at: ago(1440), kind: 'note', sub: 'staff', text: 'Клієнт просив дзвонити після 18:00', author: { name: 'Власник' }, source: { sys: 'staffbot' }, visibility: 'staff', hidden: null },
  'clientHistory/nt_demo2': { phone: IVAN, at: ago(2 * 1440), kind: 'message', sub: 'sms', text: 'SMS: RunFerry: ТТН для відправки кораблика Новою Поштою до сервісу: 20450000000001.', author: { name: 'Власник' }, source: { sys: 'notify' }, visibility: 'staff', hidden: null },
  'callResults/cr-demo-1': { phone: IVAN, resultText: 'Домовились: відправить кораблик у понеділок', operatorName: 'Оператор', createdAt: ago(296) },
  // Маршрутизація Binotel як у бою на 2026-12-09 (бот 901 для всіх) — для перемикача «Бот 901».
  'system/binotelRouting': { enabled: true, scope: 'all', mode: 'route', routeId: 124749, routeType: 'route', testNumbers: [], knownRoutes: { 124749: 'ШІ-бот 901 → оператор 906 → голосова пошта' } },
}

const batch = db.batch()
for (const [path, data] of Object.entries(docs)) batch.set(db.doc(path), data)
await batch.commit()
try {
  await getAuth().createUser({ uid: 'owner-demo', email: 'admin@runferry.de', password, emailVerified: true, displayName: 'Власник' })
} catch (e) {
  if (!/already exists/i.test(String(e?.message))) throw e
  await getAuth().updateUser('owner-demo', { password, emailVerified: true })
}
console.log(`ok: ${Object.keys(docs).length} документів, власник admin@runferry.de (емулятор ${project})`)
console.log(`дзвінки з номерів: ${[IVAN, MARIA, OLEG, PETRO, BOT].join(', ')} — вигадані`)
