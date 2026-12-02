// Частини нічного меню (записка runferry-briefs/telephony/after-hours-menu-2026-12-02.md): розклад чергувань за часом
// Німеччини, обіцяний строк передзвону й строк словами, ліміти (файл, ковзні вікна), черга передзвонів (невідкладні першими,
// повторний дзвінок не стирає питання, нічний вибір), тексти ШІ (перша фраза, правила, «не можемо з'єднати»), перевірки
// шлюзу на старті, розшифровка запису 8 с, шлях і строк зберігання записів.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseHours, parseDuty, dutyKeysAt, afterHoursPromiseMs, promiseWords } from './hours.mjs'
import { makeDutyLimits, LIMITS_FILE } from './dutylimits.mjs'
import { makeCallbackStore, resolveManagers } from './callbacks.mjs'
import { firstMessageFor, buildInstructions, nightCannotText, NIGHT_TEXTS, toolsFor } from './aiprompt.mjs'
import { loadConfig } from './config.mjs'
import { setupAfterHours, afterHoursLine } from './gateway.mjs'
import { makeStt } from './stt.mjs'
import { makeDutyRecordPath, pruneGatewayData } from './storage.mjs'

const WORK = parseHours('mon-fri 09:00-18:00')
const DUTY = parseDuty('mon-fri 17:00-20:00=0500000002; sat-sun 10:00-20:00=0500000002,907')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rf-night-'))

test('розклад чергувань: години за Берліном (у т. ч. вихідні й зміна через північ); помилки розбору', () => {
  // п'ятниця 16.10.2026: 15:30Z = 17:30 Берлін — черговий є; 18:00Z = 20:00 Берлін — уже ні
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-10-16T15:30:00Z')), ['0500000002'])
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-10-16T17:59:00Z')), ['0500000002'])
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-10-16T18:00:00Z')), [])
  // субота 17.10: 07:59Z = 09:59 Берлін — ще ні; 08:00Z = 10:00 — так, двоє по черзі
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-10-17T07:59:00Z')), [])
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-10-17T08:00:00Z')), ['0500000002', '907'])
  // узимку (CET, UTC+1): п'ятниця 04.12 18:30Z = 19:30 Берлін — так; 19:00Z = 20:00 — ні
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-12-04T18:30:00Z')), ['0500000002'])
  assert.deepEqual(dutyKeysAt(DUTY, new Date('2026-12-04T19:00:00Z')), [])
  // зміна через північ: п'ятниця 22:00 — субота 02:00
  const night = parseDuty('fri 22:00-02:00=907')
  assert.deepEqual(dutyKeysAt(night, new Date('2026-10-16T21:00:00Z')), ['907']) // пт 23:00 Берлін
  assert.deepEqual(dutyKeysAt(night, new Date('2026-10-16T23:30:00Z')), ['907']) // сб 01:30
  assert.deepEqual(dutyKeysAt(night, new Date('2026-10-17T00:30:00Z')), []) // сб 02:30
  assert.deepEqual(dutyKeysAt(night, new Date('2026-10-17T21:00:00Z')), []) // сб 23:00 — зміна лише з п'ятниці
  assert.deepEqual(dutyKeysAt([], new Date()), [])
  assert.throws(() => parseDuty('mon-fri 17:00=1'), /VG_DUTY/)
  assert.throws(() => parseDuty('xyz 10:00-11:00=907'), /VG_DUTY/)
  assert.throws(() => parseDuty('mon 10:00-10:00=907'), /VG_DUTY/)
  assert.throws(() => parseDuty('mon 10:00-11:00='), /VG_DUTY/)
  assert.deepEqual(parseDuty(''), [])
})

test('обіцянка «до 12:00 найближчого робочого дня» і строк словами', () => {
  const kyiv = (iso) => Date.parse(iso)
  // п'ятниця 18:30 Київ → понеділок 12:00
  const fri = kyiv('2026-10-16T15:30:00Z')
  const mon = afterHoursPromiseMs(WORK, fri, 12)
  assert.equal(mon, kyiv('2026-10-19T09:00:00Z'))
  assert.equal(promiseWords(mon, fri), 'у понеділок до дванадцятої')
  // четвер 19:00 → п'ятниця 12:00, «завтра»
  const thu = kyiv('2026-10-15T16:00:00Z')
  assert.equal(promiseWords(afterHoursPromiseMs(WORK, thu, 12), thu), 'завтра до дванадцятої')
  // понеділок 08:30 (робочий день ще не почався) → сьогодні 12:00
  const early = kyiv('2026-10-19T05:30:00Z')
  assert.equal(afterHoursPromiseMs(WORK, early, 12), kyiv('2026-10-19T09:00:00Z'))
  assert.equal(promiseWords(afterHoursPromiseMs(WORK, early, 12), early), 'сьогодні до дванадцятої')
  // субота → понеділок
  const sat = kyiv('2026-10-17T10:00:00Z')
  assert.equal(afterHoursPromiseMs(WORK, sat, 12), mon)
  // минуле, без годин — null
  assert.equal(promiseWords(fri - 1000, fri), null)
  assert.equal(afterHoursPromiseMs([], fri, 12), null)
})

test('ліміти: ковзні вікна (2 спроби/год, 1 з’єднання/12 год), черговий 6 дзвінків/12 год і «зайнятий» 10 хв; прихований номер — спільний кошик', () => {
  let now = Date.parse('2026-10-16T15:30:00Z')
  const l = makeDutyLimits({ now: () => now })
  const n = '0500000001'
  assert.deepEqual(l.numberCheck(n), { ok: true, why: null })
  l.noteAttempt(n)
  l.noteAttempt('+380500000001')
  assert.deepEqual(l.numberCheck(n), { ok: false, why: 'attempts_hour' })
  now += 61 * 60000
  assert.deepEqual(l.numberCheck(n), { ok: true, why: null }, 'година минула — спроби знову є')
  l.noteConnection(n)
  assert.deepEqual(l.numberCheck(n), { ok: false, why: 'connection_12h' })
  now += 12 * 3600000 - 60000
  assert.equal(l.numberCheck(n).ok, false)
  now += 120000
  assert.equal(l.numberCheck(n).ok, true, 'з’єднання 12 год тому — знову можна')
  l.noteAttempt('anonymous')
  l.noteAttempt(null)
  assert.deepEqual(l.numberCheck('Unknown'), { ok: false, why: 'attempts_hour' }, 'приховані — один кошик')
  const k = '+380500000002'
  for (let i = 0; i < 5; i++) l.noteDutyCall(k)
  assert.equal(l.dutyCheck(k).ok, true)
  l.noteDutyCall(k)
  assert.deepEqual(l.dutyCheck(k), { ok: false, why: 'calls_12h' })
  assert.deepEqual(l.dutyCheck(null), { ok: false, why: 'no_key' })
  const k2 = '907'
  l.setDutyBusy(k2)
  assert.deepEqual(l.dutyCheck(k2), { ok: false, why: 'busy' })
  now += 10 * 60000 + 1
  assert.equal(l.dutyCheck(k2).ok, true)
})

test('ліміти на диску: файл 0600, тека 0700, переживають перезапуск; пошкоджений JSON — з нуля; старе прибирається', () => {
  const dir = path.join(tmp(), 'data')
  let now = Date.parse('2026-10-16T15:30:00Z')
  const a = makeDutyLimits({ dataDir: dir, now: () => now })
  a.noteConnection('+380500000001')
  a.setDutyBusy('907')
  const file = path.join(dir, LIMITS_FILE)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  const b = makeDutyLimits({ dataDir: dir, now: () => now })
  assert.equal(b.numberCheck('+380500000001').why, 'connection_12h')
  assert.equal(b.dutyCheck('907').why, 'busy')
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [])
  now += 13 * 3600000
  b.noteAttempt('+380500000009')
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(j.numbers), ['+380500000009'], 'старі записи прибрано при записі')
  assert.deepEqual(j.duty, {})
  fs.writeFileSync(file, '{oops')
  const logs = []
  const c = makeDutyLimits({ dataDir: dir, now: () => now, log: (m) => logs.push(m) })
  assert.equal(c.numberCheck('+380500000009').ok, true)
  assert.match(logs[0], /не JSON/)
})

test('черга передзвонів: невідкладні першими; повторний дзвінок не стирає питання й «не дочекався», обіцянка — найраніша; нічний вибір без «останнього клієнта»', () => {
  let now = Date.parse('2026-10-16T15:30:00Z')
  const s = makeCallbackStore({ now: () => now })
  s.addPending({ managerKey: '907', clientNumber: '+380500000003', ts: now - 1000 })
  s.addPending({ managerKey: '907', clientNumber: '+380500000004', afterHoursUrgent: true, ts: now - 3600000 })
  assert.deepEqual(s.listPending('907').map((x) => x.clientNumber), ['+380500000004', '+380500000003'])
  // повторний дзвінок того самого клієнта: питання, missed і обіцянка лишаються
  s.addPending({ managerKey: '907', clientNumber: '+380500000005', note: { question: 'Ехолот', topic: 'repair', urgent: false }, missed: true, promisedBy: 2000, serviceRequestId: 'sr9', ts: now - 500 })
  s.addPending({ managerKey: '907', clientNumber: '+380500000005', promisedBy: 3000, ts: now })
  const e = s.listPending('907').find((x) => x.clientNumber === '+380500000005')
  assert.deepEqual(e.note, { question: 'Ехолот', topic: 'repair', urgent: false })
  assert.equal(e.missed, true)
  assert.equal(e.promisedBy, 2000)
  assert.equal(e.serviceRequestId, 'sr9')
  // нове питання замінює старе
  s.addPending({ managerKey: '907', clientNumber: '+380500000005', note: { question: 'Гвинт', topic: 'repair', urgent: true }, ts: now })
  assert.equal(s.listPending('907').find((x) => x.clientNumber === '+380500000005').note.question, 'Гвинт')
  // нічний вибір: лише невідкладні, з усіх груп; «останнього клієнта» — ні
  s.setLastClient('906', { number: '+380500000007', ts: now })
  assert.equal(s.pickTarget(null, { urgentOnly: true, noLast: true }).number, '+380500000004')
  assert.equal(s.pickTarget(['906'], { urgentOnly: true, noLast: true }), null)
  assert.equal(s.pickTarget(['906'], { noLast: true }), null)
  assert.equal(s.pickTarget(['906']).number, '+380500000007', 'удень — як було')
})

test('ШІ вночі: перша фраза (заявка, прихований, іноземний, після 86/87, AI-DUTY-FAILED); правила оператора; без «термінове», 112 і порад', () => {
  const night = { opened: true, menuPlayed: true, failedDuty: false, numberKind: null, dutyOffer: 'offer', dutyState: 'unavailable' }
  assert.equal(firstMessageFor({ kind: 'after_hours', night, category: 'general' }), 'Розкажіть, будь ласка, з яким питанням ви телефонуєте.')
  assert.equal(firstMessageFor({ kind: 'after_hours', night: { ...night, numberKind: 'foreign' } }), 'Передзвонити на закордонний номер ми, на жаль, не зможемо, але я запишу ваше питання для менеджера. Розкажіть, будь ласка, з яким питанням ви телефонуєте.')
  assert.equal(firstMessageFor({ kind: 'after_hours', night: { ...night, failedDuty: true } }), 'Розкажіть, будь ласка, у чому ваше питання, — я все докладно запишу.')
  assert.equal(firstMessageFor({ kind: 'transfer_failed', night, callbackStored: false }), 'На жаль, оператор зараз не відповідає. Передзвонити вам ми не зможемо — зателефонуйте, будь ласка, пізніше.')
  assert.equal(firstMessageFor({ kind: 'transfer_failed', night, promise: 'завтра до дванадцятої' }), 'На жаль, оператор зараз не відповідає. Ваше звернення позначено як невідкладне — вам передзвонять завтра до дванадцятої.')
  const opts = { kind: 'after_hours', afterHours: true, v2: true, greeting: 'brand', callbackStored: true, transferAllowed: true, hoursText: 'з понеділка до п’ятниці', night, promise: 'у понеділок до дванадцятої' }
  const ins = buildInstructions(opts)
  for (const bad of [/сто дванадцять/, /вимкнути живлення/, /Термінове/]) assert.doesNotMatch(ins, bad)
  assert.match(ins, /Вам передзвонять у понеділок до дванадцятої\./)
  assert.match(ins, /Слово «термінове» клієнтові не кажи/)
  assert.match(ins, /Не вітайся і не повторюй цього/)
  assert.equal(nightCannotText({ dutyState: 'none' }), 'На жаль, зараз оператора на зв’язку немає. ‖ Я позначу ваше звернення як невідкладне — вам передзвонять найближчого робочого дня.')
  assert.equal(nightCannotText({ dutyState: 'unavailable', callbackStored: false }), `${NIGHT_TEXTS.dutyUnavailable} ‖ ${NIGHT_TEXTS.noCallback}`)
  // удень — без порад «вимкнути живлення», «термінове» лише як заборона
  const day = buildInstructions({ kind: 'first', v2: true, greeting: 'brand', transferAllowed: true, hoursText: 'з понеділка до п’ятниці' })
  assert.doesNotMatch(day, /вимкнути живлення/)
  assert.doesNotMatch(day.replace(/слово «термінове» клієнтові не кажи/gi, ''), /терміно/i)
  const urgentDesc = toolsFor({}).find((t) => t.name === 'save_question_for_manager')
  assert.ok(JSON.stringify(urgentDesc).includes('Невідкладне'))
})

test('шлюз на старті: меню лише з ai + brand + записаними 79/84а/83/83б; без них — вимкнено й VG_ANSWER_SCOPE=test; 89 — привітання передзвону; рядок стану з маскою', () => {
  const dir = tmp()
  const files = {}
  for (const f of ['79-brand-greeting', '84a-after-hours', '84-duty-menu', '84-duty-menu-short', '18a-duty-warn', '18b-duty-confirm', '85-duty-connecting', '86-duty-failed', '86b-marked-urgent', '87-duty-unavailable', '83-ai-down', '83b-ai-down-nocb', '89-callback-greeting']) {
    files[f] = path.join(dir, `${f}.wav`)
    fs.writeFileSync(files[f], 'x')
  }
  const env = { VG_ANSWER_MODE: 'ai', VG_GREETING: 'brand', VG_AFTER_HOURS_MENU: '1', VG_ANSWER_SCOPE: 'night', VG_PROMPTS_DIR: dir, VG_WORK_HOURS: 'mon-fri 09:00-18:00', VG_DUTY: 'mon-fri 17:00-20:00=0500000002; sat-sun 10:00-20:00=0500000002', VG_MANAGERS: '907;0500000002' }
  {
    const c = loadConfig(env)
    c.managers = resolveManagers(c.managersSpec, 'sip:907@sip14.binotel.com;transport=udp')
    const warns = []
    const r = setupAfterHours(c, { warn: (m) => warns.push(m) })
    assert.equal(r.menu, true)
    assert.equal(c.afterHoursMenu, true)
    assert.equal(c.answerScope, 'night')
    assert.equal(c.prompts.brandGreeting, files['79-brand-greeting'])
    assert.equal(c.prompts.dutyMenuShort, files['84-duty-menu-short'])
    assert.equal(c.prompts.cbGreeting, files['89-callback-greeting'])
    assert.deepEqual(warns, [])
    const line = afterHoursLine(c, { stt: true })
    assert.match(line, /«1» → дежурный: пн,вт,ср,чт,пт 17:00–20:00/)
    assert.match(line, /принимаю: ночью — все клиенты/)
    assert.ok(!line.includes('0500000002'), 'номер чергового — маскою')
  }
  {
    fs.rmSync(files['84a-after-hours'])
    const c = loadConfig(env)
    c.managers = resolveManagers(c.managersSpec, 'sip:907@sip14.binotel.com;transport=udp')
    const warns = []
    const r = setupAfterHours(c, { warn: (m) => warns.push(m) })
    assert.equal(r.menu, false)
    assert.equal(c.afterHoursMenu, false)
    assert.equal(c.answerScope, 'test', 'без 84а — тільки тестові номери')
    assert.match(warns.join('\n'), /нет записей 84а/)
    fs.writeFileSync(files['84a-after-hours'], 'x')
  }
  {
    const c = loadConfig({ ...env, VG_GREETING: '' })
    const warns = []
    setupAfterHours(c, { warn: (m) => warns.push(m) })
    assert.equal(c.afterHoursMenu, false)
    assert.match(warns[0], /VG_GREETING=brand/)
  }
  {
    const c = loadConfig({ ...env, VG_AFTER_HOURS_MENU: '' })
    const warns = []
    setupAfterHours(c, { warn: (m) => warns.push(m) })
    assert.equal(c.answerScope, 'test')
    assert.match(warns[0], /без VG_AFTER_HOURS_MENU=1/)
  }
  {
    fs.rmSync(files['18a-duty-warn'])
    const c = loadConfig({ ...env, VG_DUTY: 'mon 17:00-20:00=0679999999' })
    c.managers = resolveManagers(c.managersSpec, 'sip:907@sip14.binotel.com;transport=udp')
    const warns = []
    const r = setupAfterHours(c, { warn: (m) => warns.push(m) })
    assert.equal(r.menu, true, 'без 18а нічний режим є, але без «1»')
    assert.match(warns.join('\n'), /не в VG_MANAGERS/)
    assert.match(warns.join('\n'), /без «1»/)
    assert.ok(!warns.join('\n').includes('0679999999'))
    assert.match(afterHoursLine(c), /79 \+ 84а, без «1»/)
  }
})

test('розшифровка запису 8 с: Scribe, українська, ключ із Secret Manager; порожній WAV — без запиту; помилка HTTP — виняток', async () => {
  const dir = tmp()
  const file = path.join(dir, 'rec.wav')
  fs.writeFileSync(file, Buffer.alloc(16044))
  const calls = []
  const stt = makeStt({
    getApiKey: async () => 'k-test',
    fetchImpl: async (url, init) => {
      calls.push({ url, key: init.headers['xi-api-key'], model: init.body.get('model_id'), lang: init.body.get('language_code') })
      return { ok: true, json: async () => ({ text: '  Кораблик   не їде ' }) }
    },
  })
  assert.equal(await stt(file), 'Кораблик не їде')
  assert.deepEqual(calls, [{ url: 'https://api.elevenlabs.io/v1/speech-to-text', key: 'k-test', model: 'scribe_v2', lang: 'ukr' }])
  const empty = path.join(dir, 'empty.wav')
  fs.writeFileSync(empty, Buffer.alloc(44))
  assert.equal(await stt(empty), '')
  assert.equal(calls.length, 1)
  const bad = makeStt({ getApiKey: async () => 'k', fetchImpl: async () => ({ ok: false, status: 401 }) })
  await assert.rejects(bad(file), /STT HTTP 401/)
})

test('записи для чергового: <data>/duty-rec/<дата>/<gcid>-<4 цифри>.wav, теки 0700; прибираються через 30 днів окремо від пошти', () => {
  const dataDir = tmp()
  const now = new Date('2026-10-16T15:30:00Z')
  const f = makeDutyRecordPath({ dataDir, gcid: '69291483/13', number: '+380500000001', now })
  assert.equal(f, path.join(dataDir, 'duty-rec', '2026-10-16', '6929148313-0001.wav'))
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700)
  fs.writeFileSync(f, 'x')
  assert.equal(makeDutyRecordPath({ dataDir, gcid: '6929148313', number: '+380500000001', now }), path.join(dataDir, 'duty-rec', '2026-10-16', '6929148313-0001-2.wav'))
  const old = Date.now() - 31 * 86400000
  fs.utimesSync(f, old / 1000, old / 1000)
  const n = pruneGatewayData({ dataDir, cacheDir: path.join(dataDir, 'cache'), retentionDays: { logs: 14, cache: 30, journal: 90, voicemail: 90, ai: 90, dutyRec: 30 } })
  assert.equal(n, 1)
  assert.equal(fs.existsSync(f), false)
})
