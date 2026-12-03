// Неробочий час зі своїм меню «натисніть один» (записка runferry-briefs/telephony/after-hours-menu-2026-12-02.md) на
// підробленому рушії, годиннику й сесії ШІ: 79 + 84а → меню → ШІ; «1» → 18а/18б → друга «1» → 85 → сигнал → запис 8 с і
// набір чергового → картка зі словами клієнта → «1» → REFER; черговий не взяв → 86 + 86б → ШІ; ліміти; ШІ недоступний →
// 83/83б; без чергового — без меню; прихований номер; повторний дзвінок; «1» до першого звуку ШІ; голосовий шлях через ШІ;
// клієнт поклав на картці чергового; VG_ANSWER_SCOPE; ранковий/нічний передзвін через 901.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDispatcher } from './flow.mjs'
import { makeCallbackStore, resolveManagers } from './callbacks.mjs'
import { makeDutyLimits } from './dutylimits.mjs'
import { firstMessageFor, buildInstructions } from './aiprompt.mjs'
import { parseHours, parseDuty } from './hours.mjs'
import { buildCard } from './card.mjs'

const MGR = 'sip:907@sip14.binotel.com;transport=udp'
const DUTY_URI = 'sip:0500000002@sip14.binotel.com;transport=udp'
const P = {
  confirm: '/p/confirm.wav', busy: '/p/busy.wav', cbNone: '/p/cb-none.wav', cbNoneNight: '/p/cb-none-night.wav', cbGreeting: '/p/89.wav',
  cbNoAnswer: '/p/cb-no-answer.wav', cbConnecting: '/p/cb-connecting.wav', mgrJoinGone: '/p/gone.wav',
  brandGreeting: '/p/79.wav', afterHoursOpen: '/p/84a.wav', dutyMenu: '/p/84.wav', dutyMenuShort: '/p/84s.wav', dutyWarn: '/p/18a.wav',
  dutyConfirm: '/p/18b.wav', dutyConnecting: '/p/85.wav', dutyFailed: '/p/86.wav', markedUrgent: '/p/86b.wav', dutyUnavailable: '/p/87.wav',
  nightCallback: '/p/83.wav', nightNoCallback: '/p/83b.wav',
}
const CONFIG = {
  managerUri: MGR,
  fallbackUri: '',
  fallbackMode: 'consult',
  noAnswerMode: 'busy',
  answerMode: 'ai',
  greetingMode: 'brand',
  afterHoursMenu: true,
  answerScope: 'test',
  confirmEnabled: true,
  confirmTimeoutSec: 10,
  confirmRepeats: 1,
  confirmDigit: '1',
  declineDigit: '2',
  dtmfSupported: true,
  prompts: P,
  managers: resolveManagers('907;0500000002', MGR),
  sipServer: 'sip14.binotel.com',
  clientUriTemplate: 'sip:{national}@{server};transport=udp',
  allowedCallers: ['+380500000001'],
  maxCalls: 2,
  greetingFile: '/p/greeting.wav',
  holdFile: '/p/hold.wav',
  ringbackFile: '/p/ringback.wav',
  holdTone: 'ringback',
  beepFile: '/p/beep.wav',
  genericCardFile: null,
  dialDelayMs: 1000,
  dialRetryWindowSec: 12,
  dialRetryIntervalMs: 2000,
  dialRetries: null,
  retryCodes: [503, 408, 480],
  managerTimeoutSec: 25,
  mediaGraceMs: 1000,
  ttsWaitMs: 6000,
  afterCardMs: 700,
  cardMaxSec: 20,
  xferTimeoutMs: 8000,
  xferClearMs: 4000,
  bridgeMaxMin: 60,
  lateEventsMs: 60000,
  allowedInternal: [],
  aiTransferMax: 1,
  aiStatusDetail: 'minimal',
  timeZone: 'Europe/Kyiv',
  workHours: parseHours('mon-fri 09:00-18:00'),
  duty: parseDuty('mon-fri 17:00-20:00=0500000002; sat-sun 10:00-20:00=0500000002'),
  dutyTz: 'Europe/Berlin',
  dutyRingSec: 25,
  dutyMaxWaitSec: 60,
  dutyConfirmSec: 7,
  dutyRecordSec: 8,
  dutyPressSec: 10,
  dutyBusyMin: 10,
  menuShortHours: 12,
  callbackPromiseHour: 12,
}
// 2026-10-16 — п'ятниця. 15:30 UTC = 18:30 Київ = 17:30 Берлін: неробочий час, черговий є; 20:00 UTC = 23:00 Київ =
// 22:00 Берлін — чергового немає; 10:00 UTC = 13:00 Київ — робочий час
const EVENING = Date.parse('2026-10-16T15:30:00Z')
const LATE = Date.parse('2026-10-16T20:00:00Z')
const DAY = Date.parse('2026-10-16T10:00:00Z')
// понеділок 19.10, 12:00 Київ (EEST) — обіцянка тим, хто дзвонив у п'ятницю ввечері
const MONDAY_NOON = Date.parse('2026-10-19T09:00:00Z')

function fakeClock(start) {
  let now = start
  let seq = 0
  const timers = new Map()
  const flush = () => new Promise((r) => setImmediate(r))
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms), fn }); return id },
    clearTimeout: (id) => { timers.delete(id) },
    flush,
    async advance(ms) {
      const target = now + ms
      await flush()
      for (;;) {
        let next = null
        for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next[1].at || (t.at === next[1].at && id < next[0]))) next = [id, t]
        if (!next) break
        timers.delete(next[0])
        now = next[1].at
        next[1].fn()
        await flush()
      }
      now = target
      await flush()
    },
  }
}

function fakeAi({ startFails = false } = {}) {
  const sessions = []
  const factory = (opts) => {
    const s = {
      opts,
      ended: false,
      stopped: null,
      start() {
        if (startFails) return null
        return { cmd: 'audio_start', call: opts.call, sock: '/tmp/rf-vg/ai.sock', token: `tok${sessions.length}`, rate: 8000 }
      },
      stop(reason) {
        if (s.ended) return
        s.ended = true
        s.stopped = reason
        opts.onEnd({ reason })
      },
      result() {
        return { provider: 'fake', model: 'fake-1', durationMs: 4000, end: null, turns: [], toolCalls: [], usage: {}, costUsd: 0, errors: [] }
      },
      end(info) {
        s.ended = true
        opts.onEnd(info)
      },
      tool: (name, args = {}) => opts.onTool(name, args),
      speak: () => opts.onSpeaking(),
    }
    sessions.push(s)
    return s
  }
  factory.sessions = sessions
  return factory
}

const SR_OPEN = {
  id: 'sr1', status: 'diagnostics', stage: 'diagnosed', clientName: 'Петренко Іван', clientPhone: '+380500000001', boat: 'Runferry R3', complaint: 'Не крутиться правий гвинт',
  onec: { number: '000123' }, createdAt: '2026-10-10T10:00:00Z',
}

function harness({ config = {}, ai = fakeAi(), start = EVENING, lookup, stt, store, limits, clock: clk } = {}) {
  const cmds = []
  const journal = []
  const logs = []
  const clock = clk || fakeClock(start)
  const callbacks = store || makeCallbackStore({ now: clock.now })
  const dutyLimits = limits || makeDutyLimits({ now: clock.now })
  const ttsTexts = []
  const sttFiles = []
  const d = createDispatcher({
    config: { ...CONFIG, ...config },
    send: (c) => cmds.push(c),
    clock,
    lookup: lookup === undefined ? async () => ({ requests: [SR_OPEN], profile: null, orders: [] }) : lookup,
    buildCard: (res, o) => buildCard(res, { ...o, nowMs: clock.now() }),
    tts: async (text) => { ttsTexts.push(text); return { file: `/cache/card-${ttsTexts.length}.wav`, cached: false } },
    voicemailPath: () => '/data/vm.wav',
    callbacks,
    ai,
    dutyLimits,
    stt: stt === undefined ? async (file) => { sttFiles.push(file); return 'Кораблик не повертається, я на воді' } : stt,
    dutyRecordPath: () => '/data/duty-rec/2026-10-16/rec.wav',
    log: (m) => logs.push(m),
    onDone: (e) => journal.push(e),
  })
  const ev = async (e) => { d.handle(e); await clock.flush() }
  const sent = (name) => cmds.filter((c) => c.cmd === name)
  const plays = (call = 1) => cmds.filter((c) => c.cmd === 'play' && c.call === call)
  return { d, cmds, journal, logs, clock, ev, sent, plays, ai, callbacks, dutyLimits, ttsTexts, sttFiles }
}

const INCOMING = { ev: 'incoming', call: 1, from: 'sip:0500000001@45.91.130.64', number: '0500000001', name: 'RUN Call Test', gcid: '6929148313', to: 'sip:901@sip14.binotel.com' }

async function answered(h, inc = INCOMING) {
  await h.ev(inc)
  await h.ev({ ev: 'media', call: inc.call, active: true })
  await h.ev({ ev: 'state', call: inc.call, state: 'CONFIRMED', code: 200 })
}

// 79 і 84а дограли; повертає, що грає далі
async function greeted(h) {
  await answered(h)
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/79.wav', loop: false, tag: 'night' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/84a.wav', loop: false, tag: 'night' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  return h.plays().at(-1)
}

// «1» посеред меню → 18а → 18б → друга «1» → 85 → сигнал → набір чергового (ref mgr-1-1) і запис
async function toDuty(h) {
  const menu = await greeted(h)
  assert.equal(menu.file, '/p/84.wav')
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
  assert.deepEqual(h.cmds.slice(-2), [{ cmd: 'stop', call: 1 }, { cmd: 'play', call: 1, file: '/p/18a.wav', loop: false, tag: 'dutyWarn' }])
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' }) // під час 18а не рахується
  assert.equal(h.plays().at(-1).tag, 'dutyWarn')
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyWarn' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/18b.wav', loop: false, tag: 'dutyConfirm' })
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'info' }) // друга «1» (SIP INFO) — ще під час 18б
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/85.wav', loop: false, tag: 'dutyConn' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyConn' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/beep.wav', loop: false, tag: 'dutyBeep' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyBeep' })
  assert.deepEqual(h.sent('dial').at(-1), { cmd: 'dial', ref: 'mgr-1-1', uri: DUTY_URI })
  assert.deepEqual(h.sent('record').at(-1), { cmd: 'record', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav' })
}

test('ніч, черговий є, нічого не натиснув: 79 → 84а → меню 84 → ШІ (нічна перша фраза); перезвін одразу з обіцянкою до понеділка 12:00', async () => {
  const h = harness()
  const menu = await greeted(h)
  assert.deepEqual(menu, { cmd: 'play', call: 1, file: '/p/84.wav', loop: false, tag: 'night' })
  const pend = h.callbacks.listPending()
  assert.equal(pend.length, 1, 'перезвін записано одразу після відповіді')
  assert.equal(pend[0].clientNumber, '+380500000001')
  assert.equal(pend[0].promisedBy, MONDAY_NOON, 'обіцянка — до 12:00 найближчого робочого дня (понеділок)')
  assert.equal(h.ai.sessions.length, 0, 'поки грає меню, ШІ немає')
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  assert.equal(h.ai.sessions.length, 1)
  const s = h.ai.sessions[0]
  assert.equal(s.opts.kind, 'after_hours')
  assert.equal(s.opts.greeting, 'brand')
  assert.equal(s.opts.urgentOnly, false)
  assert.equal(s.opts.transferAllowed, true, 'клієнт може сказати голосом, що питання не може зачекати')
  assert.deepEqual(s.opts.night, { opened: true, menuPlayed: true, failedDuty: false, numberKind: null, dutyOffer: 'offer', dutyState: 'unavailable' })
  assert.equal(s.opts.promise, null, 'точний строк — лише з VG_CALLBACK_PROMISE_EXACT=1')
  const first = firstMessageFor({ ...s.opts })
  assert.equal(first, 'Бачу, що за вашим номером є відкрита заявка. Розкажіть, будь ласка, з яким питанням ви телефонуєте.')
  const ins = buildInstructions({ ...s.opts, kind: 'after_hours', hoursText: 'з понеділка до п’ятниці, з дев’ятої до вісімнадцятої' })
  assert.match(ins, /Шлюз уже привітав клієнта.*запропонував натиснути «1»/)
  assert.match(ins, /3\. Оператор \(черговий\) — transfer_to_manager/)
  assert.doesNotMatch(ins, /сто дванадцять|вимкнути живлення/)
  s.speak()
  await s.tool('save_question_for_manager', { question: 'Коли буде готовий ремонт?', topic: 'repair', callback: true })
  s.end({ reason: 'tool', action: 'end' })
  await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
  const e = h.journal[0]
  assert.equal(e.outcome, 'ai_noted')
  assert.equal(e.reason, 'after_hours')
  assert.deepEqual(e.route, { branch: 'after_hours', why: 'menu', dataMs: null, decidedBy: null })
  assert.deepEqual(e.night.menu, { ok: true, why: null, short: false, played: true })
  assert.equal(e.night.agreed, null)
  assert.deepEqual(e.night.duty, [])
  assert.equal(e.dials.length, 0)
  assert.ok(e.t.nightGreeting != null && e.t.nightOpen != null && e.t.menu != null && e.t.menuDone != null)
  assert.equal(h.callbacks.listPending()[0].note.question, 'Коли буде готовий ремонт?')
})

test('«1» → 18а (цифри не рахуються) → 18б → друга «1» → 85 → сигнал → запис 8 с і набір чергового → картка зі словами клієнта → «1» → REFER; ліміти пораховано', async () => {
  const h = harness()
  await toDuty(h)
  // поки йде запис — гудків немає; перезвін тепер невідкладний
  assert.equal(h.plays().filter((c) => c.tag === 'hold').length, 0)
  assert.equal(h.callbacks.listPending()[0].afterHoursUrgent, true)
  assert.equal(h.dutyLimits.get('+380500000001').attempts.length, 1)
  await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
  await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
  await h.clock.advance(8000) // запис 8 с скінчився
  assert.deepEqual(h.sent('record_stop').at(-1), { cmd: 'record_stop', call: 1 })
  await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 7.9, reason: 'stop', final: true })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/ringback.wav', loop: true, tag: 'hold' }, 'після запису — гудки')
  await h.ev({ ev: 'state', call: 2, state: 'CONFIRMED', code: 200 })
  await h.ev({ ev: 'media', call: 2, active: true })
  await h.clock.flush()
  assert.deepEqual(h.sttFiles, ['/data/duty-rec/2026-10-16/rec.wav'])
  assert.match(h.ttsTexts.at(-1), /^Звернення в неробочий час\. Клієнт каже: Кораблик не повертається, я на воді\. /)
  assert.doesNotMatch(h.ttsTexts.at(-1), /0500000001|380500000001/)
  assert.deepEqual(h.plays(2).at(-1), { cmd: 'play', call: 2, file: `/cache/card-${h.ttsTexts.length}.wav`, loop: false, tag: 'card' })
  await h.ev({ ev: 'play_done', call: 2, tag: 'card' })
  await h.clock.advance(700)
  assert.deepEqual(h.plays(2).at(-1), { cmd: 'play', call: 2, file: '/p/confirm.wav', loop: false, tag: 'confirm' })
  await h.ev({ ev: 'dtmf', call: 2, digit: '1', method: 'rfc2833' })
  assert.deepEqual(h.cmds.at(-1), { cmd: 'xfer_replaces', call: 1, dest: 2 })
  await h.ev({ ev: 'xfer', call: 1, code: 200, final: true })
  await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
  await h.ev({ ev: 'state', call: 2, state: 'DISCONNECTED', code: 200 })
  const e = h.journal[0]
  assert.equal(e.outcome, 'connected')
  assert.equal(e.afterHoursUrgent, true)
  assert.equal(e.night.agreed, 'dtmf')
  assert.equal(e.night.warnPlayed, true)
  assert.equal(e.night.duty.length, 1)
  assert.ok(!JSON.stringify(e.night).includes('0500000002'), 'ключ чергового в журналі — маскою')
  assert.deepEqual({ sec: e.night.rec.sec, stop: e.night.rec.stop, text: e.night.rec.text }, { sec: 7.9, stop: 'max', text: true })
  assert.equal(h.callbacks.listPending().length, 0, 'з’єднали — передзвін знято')
  assert.equal(h.dutyLimits.get('+380500000001').connections.length, 1)
  assert.deepEqual(h.dutyLimits.dutyCheck('+380500000002'), { ok: false, why: 'busy' }, 'черговий «зайнятий» 10 хв після з’єднання')
  assert.ok(!JSON.stringify(e).includes('Кораблик не повертається'), 'слова клієнта не в журналі')
})

test('черговий відповів, поки клієнт ще говорить: картка чекає кінця запису; REFER зупиняє запис; «1» без повтору питання', async () => {
  const h = harness()
  await toDuty(h)
  await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
  await h.ev({ ev: 'state', call: 2, state: 'CONFIRMED', code: 200 })
  await h.ev({ ev: 'media', call: 2, active: true })
  await h.clock.advance(3000)
  assert.equal(h.plays(2).length, 0, 'картка чекає запису')
  await h.clock.advance(5000)
  await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 8, reason: 'stop', final: true })
  await h.clock.flush()
  assert.equal(h.plays(2).at(-1).tag, 'card')
  await h.ev({ ev: 'play_done', call: 2, tag: 'card' })
  await h.clock.advance(700)
  assert.equal(h.plays(2).at(-1).tag, 'confirm')
  await h.ev({ ev: 'play_done', call: 2, tag: 'confirm' })
  await h.clock.advance(7000) // dutyConfirmSec, без повтору
  assert.equal(h.plays(2).filter((c) => c.tag === 'confirm').length, 1)
  assert.ok(h.sent('hangup').some((c) => c.call === 2), 'без «1» — як не відповів')
  assert.equal(h.plays().at(-1).file, '/p/86.wav')
})

test('черговий не взяв: 25 с → 86 + 86б → ШІ «Розкажіть… я все докладно запишу»; передзвін невідкладний; ШІ оператора більше не пропонує', async () => {
  const h = harness()
  await toDuty(h)
  await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
  await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
  await h.clock.advance(8000)
  await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 6, reason: 'stop', final: true })
  await h.clock.advance(17000) // 25 с від 180
  assert.ok(h.sent('hangup').some((c) => c.call === 2))
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/86.wav', loop: false, tag: 'nightNote' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'nightNote' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/86b.wav', loop: false, tag: 'nightNote' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'nightNote' })
  assert.equal(h.ai.sessions.length, 1)
  const s = h.ai.sessions[0]
  assert.equal(s.opts.night.failedDuty, true)
  assert.equal(s.opts.night.dutyOffer, null)
  assert.equal(s.opts.transferAllowed, false)
  assert.equal(firstMessageFor({ ...s.opts }), 'Розкажіть, будь ласка, у чому ваше питання, — я все докладно запишу.')
  assert.equal(h.callbacks.listPending()[0].afterHoursUrgent, true)
  assert.equal(h.callbacks.listPending()[0].note.question, 'Кораблик не повертається, я на воді', 'суть із запису — для ранкового зведення')
  const tr = await s.tool('transfer_to_manager', { reason: 'дуже треба' })
  assert.equal(tr.ok, false)
  assert.match(tr.note, /На жаль, зараз я не можу з’єднати вас з оператором/)
  s.end({ reason: 'tool', action: 'end' })
  const e = h.journal[0]
  assert.equal(e.night.failed, 'manager_timeout')
  assert.equal(e.night.agreed, 'dtmf')
})

test('межа гудків 60 с від першого набору: черговий не відповідає (повтори 503) — 86; відповів на 59-й с — картку не обриває', async () => {
  {
    const h = harness({ config: { dutyRingSec: 50 } })
    await toDuty(h)
    await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
    await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
    await h.clock.advance(8000)
    await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 6, reason: 'stop', final: true })
    await h.clock.advance(52000)
    assert.equal(h.plays().at(-1).file, '/p/86.wav', 'межа dutyMaxWaitSec спрацювала раніше за 50 с дзвінка')
    h.ai.sessions.forEach((s) => s.end({ reason: 'tool', action: 'end' }))
  }
  {
    const h = harness({ config: { dutyRingSec: 70 } })
    await toDuty(h)
    await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
    await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
    await h.clock.advance(8000)
    await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 6, reason: 'stop', final: true })
    await h.clock.advance(51000) // 59-та секунда
    await h.ev({ ev: 'state', call: 2, state: 'CONFIRMED', code: 200 })
    await h.ev({ ev: 'media', call: 2, active: true })
    await h.clock.flush()
    await h.clock.advance(3000) // минули 60 с — картка грає далі
    assert.equal(h.plays(2).at(-1).tag, 'card')
    assert.equal(h.plays().filter((c) => c.file === '/p/86.wav').length, 0)
    await h.ev({ ev: 'dtmf', call: 2, digit: '1', method: 'rfc2833' })
    assert.deepEqual(h.cmds.at(-1), { cmd: 'xfer_replaces', call: 1, dest: 2 })
  }
})

test('«1» під час привітання — запам’ятовується: після 84а одразу 18а (меню не грає); друга «1» не прийшла за 10 с — ШІ', async () => {
  const h = harness()
  await answered(h)
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
  assert.equal(h.sent('stop').length, 0, 'привітання не обриваємо')
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/18a.wav', loop: false, tag: 'dutyWarn' })
  assert.equal(h.plays().filter((c) => c.file === '/p/84.wav').length, 0)
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyWarn' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyConfirm' })
  await h.clock.advance(9900)
  assert.equal(h.ai.sessions.length, 0)
  await h.clock.advance(200)
  assert.equal(h.ai.sessions.length, 1, 'другої «1» немає — відповідає ШІ')
  assert.equal(h.ai.sessions[0].opts.night.dutyOffer, 'offer', 'спроби не було — ШІ ще може запропонувати оператора')
  h.ai.sessions[0].end({ reason: 'tool', action: 'end' })
  const e = h.journal[0]
  assert.equal(e.night.earlyOne, true)
  assert.equal(e.night.warnPlayed, true)
  assert.equal(e.night.agreed, null)
  assert.equal(h.dutyLimits.get('+380500000001'), null, 'одна «1» — не спроба')
  assert.notEqual(h.callbacks.listPending()[0].afterHoursUrgent, true)
})

test('«1» після меню, поки ШІ не заговорив: сесію ШІ закрито (menu_digit), 18а; після першого звуку ШІ (+0,3 с) цифри — до ШІ', async () => {
  {
    const h = harness()
    await greeted(h)
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    const s = h.ai.sessions[0]
    await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
    assert.equal(s.stopped, 'menu_digit')
    assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/18a.wav', loop: false, tag: 'dutyWarn' })
  }
  {
    const h = harness()
    await greeted(h)
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    const s = h.ai.sessions[0]
    s.speak()
    await h.clock.advance(400)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
    assert.equal(s.stopped, null, 'ШІ вже говорить — «1» нічого не змінює (номер заявки «1234»)')
    assert.equal(h.plays().filter((c) => c.tag === 'dutyWarn').length, 0)
  }
})

test('без чергового за розкладом (22:00 за Берліном): 79 → 84а → ШІ без меню; ШІ: «оператора на зв’язку немає», голосом не з’єднує; «1» нічого не робить', async () => {
  const h = harness({ start: LATE })
  await greeted(h)
  assert.equal(h.ai.sessions.length, 1, 'одразу ШІ')
  assert.equal(h.plays().filter((c) => c.file === '/p/84.wav').length, 0)
  const s = h.ai.sessions[0]
  assert.deepEqual(s.opts.night, { opened: true, menuPlayed: false, failedDuty: false, numberKind: null, dutyOffer: null, dutyState: 'none' })
  assert.equal(s.opts.transferAllowed, false)
  const ins = buildInstructions({ ...s.opts, kind: 'after_hours', hoursText: 'з понеділка до п’ятниці' })
  assert.match(ins, /На жаль, зараз оператора на зв’язку немає\. Я позначу ваше звернення як невідкладне/)
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
  assert.equal(s.stopped, null)
  const tr = await s.tool('transfer_to_manager', { reason: 'на воді' })
  assert.equal(tr.ok, false)
  assert.match(tr.note, /оператора на зв’язку немає/)
  assert.equal(h.callbacks.listPending()[0].afterHoursUrgent, true, 'не може зачекати — невідкладне')
  s.end({ reason: 'tool', action: 'end' })
  assert.deepEqual(h.journal[0].night.menu, { ok: false, why: 'no_duty', short: false, played: false })
})

test('ліміт номера: після з’єднання за 12 год меню не грає (connection_12h); ШІ — лише явна небезпека (danger), інше — «не можу з’єднати»', async () => {
  const h = harness()
  h.dutyLimits.noteConnection('+380500000001')
  await greeted(h)
  assert.equal(h.ai.sessions.length, 1)
  const s = h.ai.sessions[0]
  assert.equal(s.opts.night.dutyOffer, 'danger')
  assert.equal(s.opts.transferAllowed, true)
  const ins = buildInstructions({ ...s.opts, kind: 'after_hours', hoursText: 'з понеділка до п’ятниці' })
  assert.match(ins, /лише тоді, коли клієнт сам каже про явну небезпеку/)
  const no = await s.tool('transfer_to_manager', { reason: 'хочу людину', topic: 'other' })
  assert.equal(no.ok, false)
  assert.equal(no.reason, 'limit')
  const yes = await s.tool('transfer_to_manager', { reason: 'горить акумулятор', topic: 'safety' })
  assert.deepEqual(yes, { ok: true })
  s.end({ reason: 'tool', action: 'transfer' })
  assert.deepEqual(h.sent('dial').at(-1), { cmd: 'dial', ref: 'mgr-1-1', uri: DUTY_URI })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/ringback.wav', loop: true, tag: 'hold' })
  assert.equal(h.journal.length, 0)
  assert.equal(h.dutyLimits.get('+380500000001').attempts.length, 1)
})

test('ліміти чергового: 6 дзвінків за 12 год або «зайнятий» — меню не грає; 2 спроби за годину з номера — меню не грає', async () => {
  {
    const h = harness()
    for (let i = 0; i < 6; i++) h.dutyLimits.noteDutyCall('+380500000002')
    await greeted(h)
    assert.equal(h.ai.sessions.length, 1)
    assert.equal(h.ai.sessions[0].opts.night.dutyOffer, null)
    h.ai.sessions[0].end({ reason: 'tool', action: 'end' })
    assert.deepEqual(h.journal[0].night.menu, { ok: false, why: 'duty_calls_12h', short: false, played: false })
  }
  {
    const h = harness()
    h.dutyLimits.noteAttempt('+380500000001')
    h.dutyLimits.noteAttempt('+380500000001')
    await greeted(h)
    assert.equal(h.ai.sessions.length, 1)
    h.ai.sessions[0].end({ reason: 'tool', action: 'end' })
    assert.equal(h.journal[0].night.menu.why, 'attempts_hour')
  }
})

test('ШІ недоступний: меню й черговий працюють; без натискання — 83 «Вам обов’язково передзвонять» і відбій', async () => {
  {
    const h = harness({ ai: null })
    const menu = await greeted(h)
    assert.equal(menu.file, '/p/84.wav', 'меню не залежить від ШІ')
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    await h.clock.advance(1900)
    assert.equal(h.plays().at(-1).file, '/p/84.wav', 'ще 2 с чекаємо «1» після меню')
    await h.clock.advance(100)
    assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/83.wav', loop: false, tag: 'nightCallback' })
    await h.ev({ ev: 'play_done', call: 1, tag: 'nightCallback' })
    assert.deepEqual(h.cmds.at(-1), { cmd: 'hangup', call: 1 })
    await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
    const e = h.journal[0]
    assert.equal(e.outcome, 'ai_failed_callback')
    assert.equal(e.night.aiDown, 'no_ai')
  }
  {
    const h = harness({ ai: fakeAi({ startFails: true }) })
    await greeted(h)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
    assert.equal(h.plays().at(-1).file, '/p/18a.wav')
  }
  {
    // ШІ немає, «1» за секунду після кінця меню — 18а, а не 83
    const h = harness({ ai: null })
    await greeted(h)
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    await h.clock.advance(1000)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
    assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/18a.wav', loop: false, tag: 'dutyWarn' })
    await h.clock.advance(5000)
    assert.equal(h.plays().filter((c) => c.file === '/p/83.wav').length, 0)
  }
})

test('прихований номер (VG_ANSWER_SCOPE=night): без меню й без передзвону; ШІ: «Ваш номер не визначився…»; у журналі — маска', async () => {
  const h = harness({ config: { answerScope: 'night' } })
  await answered(h, { ...INCOMING, number: 'anonymous', from: 'sip:anonymous@45.91.130.64' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  assert.equal(h.plays().filter((c) => c.file === '/p/84.wav').length, 0)
  assert.equal(h.ai.sessions.length, 1)
  const s = h.ai.sessions[0]
  assert.equal(s.opts.night.numberKind, 'hidden')
  assert.equal(s.opts.callbackStored, false)
  assert.equal(firstMessageFor({ ...s.opts }), 'Ваш номер не визначився, тож передзвонити ми не зможемо, але я запишу ваше питання для менеджера. Розкажіть, будь ласка, з яким питанням ви телефонуєте.')
  assert.equal(h.callbacks.listPending().length, 0)
  s.end({ reason: 'tool', action: 'end' })
  assert.equal(h.journal[0].night.menu.why, 'hidden')
})

test('VG_ANSWER_SCOPE: test — чужий номер 486; night — уночі приймаємо (номер маскою), удень 486; all — і вдень', async () => {
  const stranger = { ...INCOMING, number: '0670000009', from: 'sip:0670000009@45.91.130.64' }
  {
    const h = harness()
    await h.ev(stranger)
    assert.deepEqual(h.cmds.at(-1), { cmd: 'hangup', call: 1, code: 486 })
  }
  {
    const h = harness({ config: { answerScope: 'night' } })
    await answered(h, stranger)
    assert.equal(h.plays().at(-1).file, '/p/79.wav')
    await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
    const e = h.journal[0]
    assert.equal(e.outcome, 'client_hangup')
    assert.ok(!String(e.number).includes('0670000009'), 'номер клієнта в журналі — маскою')
    assert.equal(e.night.hungUp, 'brandGreeting')
    assert.equal(h.callbacks.listPending().length, 1, 'поклав на привітанні — перезвін уже стоїть')
  }
  {
    const h = harness({ config: { answerScope: 'night' }, start: DAY })
    await h.ev(stranger)
    assert.deepEqual(h.cmds.at(-1), { cmd: 'hangup', call: 1, code: 486 })
  }
  {
    const h = harness({ config: { answerScope: 'all' }, start: DAY })
    await answered(h, stranger)
    assert.equal(h.sent('answer').length, 1)
    assert.equal(h.plays().filter((c) => c.tag === 'night').length, 0, 'удень нічного меню немає')
  }
})

test('повторний дзвінок за 12 год: короткий варіант меню; питання з першого дзвінка в передзвоні зберігається', async () => {
  const clock = fakeClock(EVENING)
  const store = makeCallbackStore({ now: clock.now })
  const limits = makeDutyLimits({ now: clock.now })
  {
    const h = harness({ clock, store, limits })
    await greeted(h)
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    const s = h.ai.sessions[0]
    await s.tool('save_question_for_manager', { question: 'Не працює ехолот', topic: 'repair', callback: true })
    s.end({ reason: 'tool', action: 'end' })
  }
  await clock.advance(20 * 60000)
  {
    const h = harness({ clock, store, limits })
    const menu = await greeted(h)
    assert.equal(menu.file, '/p/84s.wav', 'повторний дзвінок — коротке меню')
    const p = store.listPending()
    assert.equal(p.length, 1)
    assert.equal(p[0].note.question, 'Не працює ехолот', 'повторний дзвінок не стер питання')
    await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
    assert.equal(h.journal[0].night.menu.short, true)
    assert.equal(h.journal[0].night.hungUp, 'dutyMenuShort')
  }
})

test('голосовий шлях: «так» на AI-DUTY-OFFER → гудки й набір чергового, картка «Звернення в неробочий час: {суть}»; черговий не взяв — ШІ знову з AI-DUTY-FAILED', async () => {
  const h = harness()
  await greeted(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  const s = h.ai.sessions[0]
  s.speak()
  await s.tool('save_question_for_manager', { question: 'Кораблик зупинився посеред озера', topic: 'repair', urgent: true, callback: true })
  const tr = await s.tool('transfer_to_manager', { reason: 'на воді, потрібна порада' })
  assert.deepEqual(tr, { ok: true })
  assert.equal(h.dutyLimits.get('+380500000001').attempts.length, 1, '«так» — спроба')
  s.end({ reason: 'tool', action: 'transfer' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/ringback.wav', loop: true, tag: 'hold' })
  assert.deepEqual(h.sent('dial').at(-1), { cmd: 'dial', ref: 'mgr-1-1', uri: DUTY_URI })
  await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
  await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
  await h.clock.advance(25000)
  assert.equal(h.ai.sessions.length, 2)
  const s2 = h.ai.sessions[1]
  assert.equal(s2.opts.kind, 'transfer_failed')
  assert.equal(firstMessageFor({ ...s2.opts }), 'На жаль, оператор зараз не відповідає. Ваше звернення позначено як невідкладне — вам передзвонять найближчого робочого дня.')
  assert.equal(s2.opts.transferAllowed, false)
  s2.end({ reason: 'tool', action: 'end' })
  const e = h.journal[0]
  assert.equal(e.night.agreed, 'voice')
  assert.equal(e.night.failed, 'manager_timeout')
  assert.equal(e.afterHoursUrgent, true)
  assert.equal(h.sent('record').length, 0, 'голосовий шлях — без запису 8 с')
  assert.match(h.ttsTexts.at(-1), /^Звернення в неробочий час: Кораблик зупинився посеред озера\./)
})

test('клієнт поклав, поки черговий слухав картку: черговому «Клієнт поклав слухавку.», відбій; поклав на меню — перезвін лишається', async () => {
  {
    const h = harness()
    await toDuty(h)
    await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
    await h.clock.advance(8000)
    await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 8, reason: 'stop', final: true })
    await h.ev({ ev: 'state', call: 2, state: 'CONFIRMED', code: 200 })
    await h.ev({ ev: 'media', call: 2, active: true })
    await h.clock.flush()
    assert.equal(h.plays(2).at(-1).tag, 'card')
    await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
    assert.deepEqual(h.cmds.slice(-2), [{ cmd: 'stop', call: 2 }, { cmd: 'play', call: 2, file: '/p/gone.wav', loop: false, tag: 'dutyGone' }])
    await h.ev({ ev: 'play_done', call: 2, tag: 'dutyGone' })
    assert.deepEqual(h.cmds.at(-1), { cmd: 'hangup', call: 2 })
    assert.equal(h.journal[0].outcome, 'client_hangup')
  }
  {
    const h = harness()
    await greeted(h)
    await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
    const e = h.journal[0]
    assert.equal(e.outcome, 'client_hangup')
    assert.equal(e.night.hungUp, 'dutyMenu')
    assert.equal(h.callbacks.listPending().length, 1)
  }
})

test('передзвін через 901 у неробочий час: лише невідкладні із загального списку, «останнього клієнта» не набирає; немає — «лише невідкладним»', async () => {
  const MGR_CALL = { ev: 'incoming', call: 10, from: 'sip:907@sip14.binotel.com', number: '907', name: '', gcid: null, to: 'sip:901@sip14.binotel.com' }
  {
    const h = harness({ start: LATE })
    h.callbacks.addPending({ managerKey: '907', clientNumber: '+380500000003', ts: LATE - 60000 })
    h.callbacks.setLastClient('907', { number: '+380500000004', ts: LATE - 3600000 })
    await answered(h, MGR_CALL)
    assert.equal(h.sent('dial').length, 0, 'звичайний (не невідкладний) і останній клієнт уночі не набираються')
    assert.deepEqual(h.plays(10).at(-1), { cmd: 'play', call: 10, file: '/p/cb-none-night.wav', loop: false, tag: 'cbNoneNight' })
  }
  {
    const h = harness({ start: LATE })
    h.callbacks.addPending({ managerKey: '907', clientNumber: '+380500000003', ts: LATE - 60000 })
    h.callbacks.addPending({ managerKey: '+380500000002', clientNumber: '+380500000005', afterHoursUrgent: true, ts: LATE - 3600000 })
    await answered(h, MGR_CALL)
    assert.deepEqual(h.sent('dial').at(-1).uri, 'sip:0500000005@sip14.binotel.com;transport=udp', 'невідкладний з іншої групи')
  }
  {
    // удень (9:00+) — як завжди: черга групи, невідкладні першими
    const h = harness({ start: DAY })
    h.callbacks.addPending({ managerKey: '907', clientNumber: '+380500000003', ts: DAY - 60000 })
    h.callbacks.addPending({ managerKey: '907', clientNumber: '+380500000006', afterHoursUrgent: true, ts: DAY - 7200000 })
    await answered(h, MGR_CALL)
    assert.deepEqual(h.sent('dial').at(-1).uri, 'sip:0500000006@sip14.binotel.com;transport=udp')
  }
})

// ---------- находки независимої перевірки 2026-12-02 (кожен тест падає без свого виправлення) ----------

test('R2: клієнт перебив «З’єдную…», модель кличе transfer_to_manager знову — знову ok, спроба одна, черговому дзвонимо', async () => {
  const h = harness()
  await greeted(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  const s = h.ai.sessions[0]
  s.speak()
  assert.deepEqual(await s.tool('transfer_to_manager', { reason: 'на воді' }), { ok: true })
  assert.deepEqual(await s.tool('transfer_to_manager', { reason: 'на воді' }), { ok: true }, 'повторний виклик після перебивання')
  assert.equal(h.dutyLimits.get('+380500000001').attempts.length, 1)
  s.end({ reason: 'tool', action: 'transfer' })
  assert.deepEqual(h.sent('dial').at(-1), { cmd: 'dial', ref: 'mgr-1-1', uri: DUTY_URI })
})

test('R5: два невідкладних підряд — другий, поки перший слухає 85, чує 87, черговому дзвонимо один раз', async () => {
  const h = harness({ config: { allowedCallers: ['+380500000001', '+380500000003'] } })
  const B = { ...INCOMING, call: 11, number: '0500000003', from: 'sip:0500000003@45.91.130.64', gcid: '6929148399' }
  const toConfirm = async (inc) => {
    await answered(h, inc)
    await h.ev({ ev: 'play_done', call: inc.call, tag: 'night' })
    await h.ev({ ev: 'play_done', call: inc.call, tag: 'night' })
    await h.ev({ ev: 'dtmf', call: inc.call, digit: '1' })
    await h.ev({ ev: 'play_done', call: inc.call, tag: 'dutyWarn' })
  }
  await toConfirm(INCOMING)
  await toConfirm(B)
  await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
  assert.equal(h.plays(1).at(-1).tag, 'dutyConn')
  await h.ev({ ev: 'dtmf', call: 11, digit: '1' })
  assert.deepEqual(h.plays(11).at(-1), { cmd: 'play', call: 11, file: '/p/87.wav', loop: false, tag: 'nightNote' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyConn' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyBeep' })
  assert.equal(h.sent('dial').length, 1)
})

test('R1: номер чергового не в журналі й не «останній клієнт»; перезвін після невдалого голосового з’єднання — у загальній групі', async () => {
  {
    const h = harness()
    await toDuty(h)
    await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
    await h.ev({ ev: 'state', call: 2, state: 'CONFIRMED', code: 200 })
    await h.ev({ ev: 'media', call: 2, active: true })
    await h.clock.advance(8000)
    await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 8, reason: 'stop', final: true })
    await h.clock.flush()
    await h.ev({ ev: 'dtmf', call: 2, digit: '1', method: 'rfc2833' })
    await h.ev({ ev: 'xfer', call: 1, code: 200, final: true })
    await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
    await h.ev({ ev: 'state', call: 2, state: 'DISCONNECTED', code: 200 })
    const e = h.journal[0]
    assert.equal(e.outcome, 'connected')
    assert.equal(e.lastClientFor, null)
    assert.ok(!JSON.stringify(e).includes('380500000002'), 'повного номера чергового в журналі немає')
    assert.equal(h.callbacks.getLastClient(['+380500000002']), null)
  }
  {
    const h = harness()
    await greeted(h)
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    const s = h.ai.sessions[0]
    s.speak()
    await s.tool('save_question_for_manager', { question: 'Порада щодо ехолота', topic: 'other', callback: false })
    assert.equal(h.callbacks.listPending().length, 0)
    await s.tool('transfer_to_manager', { reason: 'на воді' })
    s.end({ reason: 'tool', action: 'transfer' })
    await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
    await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
    await h.clock.advance(25000)
    assert.deepEqual(h.callbacks.listPending().map((x) => x.managerKey), ['907'], 'відновлений перезвін — у загальній групі')
    h.ai.sessions[1].end({ reason: 'tool', action: 'end' })
    assert.equal(h.journal[0].callback.managerKey, '907')
  }
})

test('R3: ШІ впав після меню, нічого не сказавши, — ще 2 с чекаємо «1» (18а), а не одразу 83', async () => {
  const h = harness()
  await greeted(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  h.ai.sessions[0].end({ reason: 'ai_error' })
  await h.clock.advance(500)
  assert.notEqual(h.plays().at(-1).file, '/p/83.wav')
  await h.clock.advance(200)
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
  assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/18a.wav', loop: false, tag: 'dutyWarn' })
  // без «1» — 83 через 2 с
  const h2 = harness()
  await greeted(h2)
  await h2.ev({ ev: 'play_done', call: 1, tag: 'night' })
  h2.ai.sessions[0].end({ reason: 'ai_error' })
  await h2.clock.advance(2600)
  assert.equal(h2.plays().at(-1).file, '/p/83.wav')
})

test('R7: повторний дзвінок — ШІ знає попереднє питання; нове питання записується разом зі старим', async () => {
  const clock = fakeClock(EVENING)
  const store = makeCallbackStore({ now: clock.now })
  const limits = makeDutyLimits({ now: clock.now })
  {
    const h = harness({ clock, store, limits })
    await greeted(h)
    await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
    await h.ai.sessions[0].tool('save_question_for_manager', { question: 'Не працює ехолот', topic: 'repair', callback: true })
    h.ai.sessions[0].end({ reason: 'tool', action: 'end' })
  }
  await clock.advance(20 * 60000)
  const h = harness({ clock, store, limits })
  await greeted(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  const s = h.ai.sessions[0]
  assert.equal(s.opts.night.prevQuestion, 'Не працює ехолот')
  assert.match(buildInstructions({ ...s.opts, kind: 'after_hours' }), /уже дзвонив раніше й питав: «Не працює ехолот»/)
  await s.tool('save_question_for_manager', { question: 'Коли доставка?', topic: 'delivery', callback: true })
  assert.equal(store.listPending()[0].note.question, 'Коли доставка? (раніше: Не працює ехолот)')
  s.end({ reason: 'tool', action: 'end' })
})

test('R6: повторна сесія після невдалого голосового з’єднання знає, що з’єднати не вдалося, і що питання вже записане', async () => {
  const h = harness()
  await greeted(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  const s = h.ai.sessions[0]
  s.speak()
  await s.tool('save_question_for_manager', { question: 'Кораблик зупинився посеред озера', topic: 'repair', urgent: true, callback: true })
  await s.tool('transfer_to_manager', { reason: 'на воді' })
  s.end({ reason: 'tool', action: 'transfer' })
  await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
  await h.ev({ ev: 'state', call: 2, state: 'EARLY', code: 180 })
  await h.clock.advance(25000)
  const o = h.ai.sessions[1].opts
  const ins = buildInstructions({ ...o, hoursText: 'з понеділка до п’ятниці' })
  const why = ins.split('\n').find((l) => l.startsWith('Чому ти на лінії'))
  assert.match(why, /намагався з'єднати його з оператором, але ніхто не прийняв дзвінок/)
  assert.match(why, /Уже записане питання: «Кораблик зупинився посеред озера»/)
  assert.match(why, /позначено як невідкладне/)
})

test('R4: «1», поки ШІ підключався, а потім знову ШІ — у журналі обидві сесії', async () => {
  const h = harness()
  await greeted(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  await h.ev({ ev: 'dtmf', call: 1, digit: '1', method: 'rfc2833' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyWarn' })
  await h.ev({ ev: 'play_done', call: 1, tag: 'dutyConfirm' })
  await h.clock.advance(10000)
  assert.equal(h.ai.sessions.length, 2)
  h.ai.sessions[1].end({ reason: 'tool', action: 'end' })
  assert.equal(h.journal[0].ai.sessions.length, 2)
})

test('зміна діє для дзвінків, початих у її межах, плюс 5 хв: друга «1» о 20:04 за Берліном — черговий; о 20:06 — 87', async () => {
  // п'ятниця 17:58Z = 19:58 Берлін (CEST), 20:58 Київ — неробочий час
  const start = Date.parse('2026-10-16T17:58:00Z')
  for (const [wait, expect] of [[6 * 60000, 'dutyConn'], [8 * 60000, 'nightNote']]) {
    const h = harness({ start, config: { dutyPressSec: 600 } })
    await greeted(h)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
    await h.ev({ ev: 'play_done', call: 1, tag: 'dutyWarn' })
    await h.ev({ ev: 'play_done', call: 1, tag: 'dutyConfirm' })
    await h.clock.advance(wait)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
    assert.equal(h.plays().at(-1).tag, expect, `через ${wait / 60000} хв`)
    if (expect === 'nightNote') assert.equal(h.plays().at(-1).file, '/p/87.wav')
  }
})

test('VG_AFTER_HOURS_MENU=test: меню лише тестовим номерам; решта (VG_ANSWER_SCOPE=night) — як раніше, ШІ неробочого часу', async () => {
  const h = harness({ config: { afterHoursMenu: 'test', answerScope: 'night' } })
  await answered(h)
  assert.equal(h.plays().at(-1).file, '/p/79.wav', 'тестовий номер — меню')
  const h2 = harness({ config: { afterHoursMenu: 'test', answerScope: 'night' } })
  await answered(h2, { ...INCOMING, number: '0670000009', from: 'sip:0670000009@45.91.130.64' })
  assert.equal(h2.plays().filter((c) => c.tag === 'night').length, 0, 'інший клієнт — без меню')
})

test('85 без запису: VG_DUTY_RECORD_SEC=0 — свій варіант фрази, без сигналу й запису; варіанта немає — без фрази, одразу гудки', async () => {
  {
    const h = harness({ config: { dutyRecordSec: 0, prompts: { ...P, dutyConnectingNoRec: '/p/85n.wav' } } })
    await greeted(h)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
    await h.ev({ ev: 'play_done', call: 1, tag: 'dutyWarn' })
    await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
    assert.deepEqual(h.plays().at(-1), { cmd: 'play', call: 1, file: '/p/85n.wav', loop: false, tag: 'dutyConn' })
    await h.ev({ ev: 'play_done', call: 1, tag: 'dutyConn' })
    assert.equal(h.sent('record').length, 0)
    assert.equal(h.plays().filter((c) => c.tag === 'dutyBeep').length, 0)
    assert.equal(h.sent('dial').length, 1)
    assert.equal(h.plays().at(-1).tag, 'hold')
  }
  {
    const h = harness({ config: { dutyRecordSec: 0 } })
    await greeted(h)
    await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
    await h.ev({ ev: 'play_done', call: 1, tag: 'dutyWarn' })
    await h.ev({ ev: 'dtmf', call: 1, digit: '1' })
    assert.equal(h.plays().filter((c) => c.file === '/p/85.wav').length, 0, '85 з проханням «після сигналу» не грає')
    assert.equal(h.sent('dial').length, 1)
  }
})

test('VG_ALLOW_ALL: шлюз бере всіх, але номер не тестового клієнта в журналі — маскою; VG_AFTER_HOURS_MENU=test — меню йому не грає', async () => {
  const stranger = { ...INCOMING, number: '0670000009', from: 'sip:0670000009@45.91.130.64' }
  const h = harness({ config: { allowAll: true, afterHoursMenu: 'test' } })
  await answered(h, stranger)
  assert.equal(h.sent('answer').length, 1, 'прийнято')
  assert.equal(h.plays().filter((c) => c.tag === 'night').length, 0, 'не тестовий — без нічного меню')
  await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
  const e = h.journal[0]
  assert.ok(!String(e.number).includes('0670000009') && !JSON.stringify(e).includes('670000009'), 'повного номера в журналі немає')
  assert.ok(!h.logs.join('\n').includes('670000009'), 'і в рядках стану')
  const t = harness({ config: { allowAll: true, afterHoursMenu: 'test' } })
  await answered(t)
  assert.equal(t.plays().at(-1).file, '/p/79.wav', 'тестовий номер — меню')
})

// Бойова схема VPS (2026-12-03): VG_MANAGER — мобільний власника, VG_MANAGERS=906=<той самий мобільний>, і цей самий номер
// — черговий у VG_DUTY. Набираємо сам мобільний (URI лінії менеджера), ліміти й «зайнятий» рахуються під ключем групи
// (906); дзвінок із цього мобільного на лінію вночі — 486 (зовнішній номер менеджера), а не нічне меню.
test('черговий = мобільний із VG_MANAGER у групі 906: набір на сам мобільний, ліміти під ключем 906; дзвінок із нього на лінію — 486', async () => {
  const h = harness({ config: { managerUri: DUTY_URI, managers: resolveManagers('906=0500000002', DUTY_URI), afterHoursMenu: 'test', allowAll: true } })
  await toDuty(h) // набір — на DUTY_URI (= лінія менеджера)
  await h.ev({ ev: 'dialing', ref: 'mgr-1-1', call: 2 })
  await h.ev({ ev: 'state', call: 2, state: 'CONFIRMED', code: 200 })
  await h.ev({ ev: 'media', call: 2, active: true })
  await h.clock.advance(8000)
  await h.ev({ ev: 'record_done', call: 1, file: '/data/duty-rec/2026-10-16/rec.wav', sec: 8, reason: 'stop', final: true })
  await h.clock.flush()
  assert.equal(h.plays(2).at(-1).tag, 'card')
  await h.ev({ ev: 'play_done', call: 2, tag: 'card' })
  await h.clock.advance(700)
  await h.ev({ ev: 'dtmf', call: 2, digit: '1', method: 'rfc2833' })
  assert.deepEqual(h.cmds.at(-1), { cmd: 'xfer_replaces', call: 1, dest: 2 })
  await h.ev({ ev: 'xfer', call: 1, code: 200, final: true })
  await h.ev({ ev: 'state', call: 1, state: 'DISCONNECTED', code: 200 })
  await h.ev({ ev: 'state', call: 2, state: 'DISCONNECTED', code: 200 })
  const e = h.journal[0]
  assert.equal(e.outcome, 'connected')
  assert.ok(!JSON.stringify(e).includes('0500000002'), 'мобільний чергового в журналі — маскою')
  assert.deepEqual(h.dutyLimits.dutyCheck('906'), { ok: false, why: 'busy' }, 'черговий «зайнятий» — під ключем групи 906')
  assert.deepEqual(h.dutyLimits.dutyCheck('+380500000002'), { ok: true, why: null }, 'під самим номером лімітів немає')
  // той самий мобільний дзвонить на лінію (зі сценарію Binotel, з GCID): менеджер зовні без VG_MANAGERS_EXTERNAL — 486
  await h.ev({ ...INCOMING, call: 7, from: 'sip:0500000002@45.91.130.64', number: '0500000002', gcid: '6929148399' })
  assert.deepEqual(h.cmds.at(-1), { cmd: 'hangup', call: 7, code: 486 })
  const r = h.journal.at(-1)
  assert.deepEqual([r.kind, r.outcome, r.reason, r.number], ['callback', 'rejected', 'manager_external', '…0002'])
})
