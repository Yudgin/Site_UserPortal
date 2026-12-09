// Перемикачі з порталу (switches.mjs): розбір, які виконуються, копія налаштувань на дзвінок, підписка на
// system/voiceGateway (readsSwitches на старті й [] при виході) і сценарій: forwardToMobile — куди переводимо,
// ownerDnd — без з'єднання з власником (удень ШІ не пропонує, ШІ не піднявся — без набору; уночі черговий із групи
// власника — як відсутній).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDispatcher } from './flow.mjs'
import { makeCallbackStore, resolveManagers } from './callbacks.mjs'
import { makeDutyLimits } from './dutylimits.mjs'
import { parseHours, parseDuty } from './hours.mjs'
import { buildCard } from './card.mjs'
import { parseSwitches, supportedSwitches, switchesProblems, applySwitches, describeSwitches, makeSwitchesWatcher } from './switches.mjs'

const DESK = 'sip:906@sip14.binotel.com;transport=udp'
const MOBILE = 'sip:0500000009@sip14.binotel.com;transport=udp'

test('parseSwitches: лише відомі ключі з правильними типами', () => {
  assert.deepEqual(parseSwitches(null), {})
  assert.deepEqual(parseSwitches([true]), {})
  assert.deepEqual(parseSwitches({ forwardToMobile: true, afterHoursMenu: 'test', ownerDnd: false, extra: 1 }), { forwardToMobile: true, afterHoursMenu: 'test', ownerDnd: false })
  assert.deepEqual(parseSwitches({ forwardToMobile: 'true', afterHoursMenu: 'yes', ownerDnd: 1 }), {}, 'рядок/число — як «поля немає»')
  assert.deepEqual(parseSwitches({ afterHoursMenu: 'off' }), { afterHoursMenu: 'off' })
})

test('supportedSwitches / switchesProblems: forwardToMobile — обидві адреси в одній групі; afterHoursMenu — лише готове меню з чергами; ownerDnd — завжди з менеджером', () => {
  const base = { managerUri: DESK, managers: resolveManagers('906=0500000009', DESK) }
  assert.deepEqual(supportedSwitches(base), ['ownerDnd'])
  assert.equal(switchesProblems(base).length, 2)
  const both = { ...base, managerDeskUri: DESK, managerMobileUri: MOBILE }
  assert.deepEqual(supportedSwitches(both), ['forwardToMobile', 'ownerDnd'])
  const apart = { ...both, managers: resolveManagers('906;0500000009', DESK) }
  assert.deepEqual(supportedSwitches(apart), ['ownerDnd'], 'різні групи — перезвони розійшлися б')
  assert.match(switchesProblems(apart)[0], /одной группой/)
  const menuNoDuty = { ...both, afterHoursMenu: 'test', duty: [] }
  assert.deepEqual(supportedSwitches(menuNoDuty), ['forwardToMobile', 'ownerDnd'])
  assert.match(switchesProblems(menuNoDuty).join(';'), /VG_DUTY/)
  const menu = { ...both, afterHoursMenu: 'test', duty: parseDuty('mon-fri 17:00-20:00=0500000002') }
  assert.deepEqual(supportedSwitches(menu), ['forwardToMobile', 'afterHoursMenu', 'ownerDnd'])
  assert.deepEqual(switchesProblems(menu), [])
})

test('applySwitches: без значень — той самий об’єкт; значення — копія; непідтримувані ігнорує; switchesUsed — що застосовано', () => {
  const cfg = { managerUri: MOBILE, managerDeskUri: DESK, managerMobileUri: MOBILE, afterHoursMenu: 'test' }
  const all = ['forwardToMobile', 'afterHoursMenu', 'ownerDnd']
  assert.equal(applySwitches(cfg, {}, all), cfg)
  const off = applySwitches(cfg, { forwardToMobile: false }, all)
  assert.notEqual(off, cfg)
  assert.equal(off.managerUri, DESK)
  assert.equal(cfg.managerUri, MOBILE, 'спільні налаштування не змінились')
  assert.deepEqual(off.switchesUsed, { forwardToMobile: false })
  assert.equal(applySwitches(cfg, { forwardToMobile: true }, all).managerUri, MOBILE)
  assert.equal(applySwitches(cfg, { afterHoursMenu: 'on' }, all).afterHoursMenu, true)
  assert.equal(applySwitches(cfg, { afterHoursMenu: 'off' }, all).afterHoursMenu, false)
  assert.equal(applySwitches(cfg, { afterHoursMenu: 'test' }, all).afterHoursMenu, 'test')
  const dnd = applySwitches(cfg, { ownerDnd: true, forwardToMobile: false }, ['ownerDnd'])
  assert.equal(dnd.managerUri, MOBILE, 'forwardToMobile не підтримується — env')
  assert.deepEqual(dnd.switchesUsed, { ownerDnd: true })
  assert.equal(describeSwitches({ ownerDnd: true, forwardToMobile: false }), 'forwardToMobile=false, ownerDnd=true')
})

// Підроблений документ Firestore: set (merge) і onSnapshot з ручними знімками й помилками
function fakeDoc() {
  const writes = []
  const listeners = []
  let unsubs = 0
  const ref = {
    set: async (data, opts) => { writes.push({ data, opts }) },
    onSnapshot: (next, error) => {
      const l = { next, error, live: true }
      listeners.push(l)
      return () => { l.live = false; unsubs++ }
    },
  }
  const snap = (data) => ({ exists: data != null, get: (k) => (data ? data[k] : undefined) })
  return {
    db: { doc: (p) => { assert.equal(p, 'system/voiceGateway'); return ref } },
    writes,
    listeners,
    unsubs: () => unsubs,
    emit: (data) => listeners.filter((l) => l.live).forEach((l) => l.next(snap(data))),
    fail: (e) => listeners.filter((l) => l.live).forEach((l) => { l.live = false; l.error(e) }),
  }
}

test('makeSwitchesWatcher: старт — readsSwitches і gatewayAt (merge); знімки — поточні значення, у журнал лише джерело (без пошти); обрив — останні значення й переподписка; вихід — readsSwitches []', async () => {
  const f = fakeDoc()
  const logs = []
  const timers = []
  const w = makeSwitchesWatcher({ db: f.db, supported: ['forwardToMobile', 'ownerDnd'], log: (m) => logs.push(m), now: () => new Date('2026-12-09T15:00:00Z'), setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length }, clearTimer: () => {} })
  assert.deepEqual(w.current(), {})
  await w.start()
  assert.deepEqual(f.writes[0], { data: { readsSwitches: ['forwardToMobile', 'ownerDnd'], gatewayAt: '2026-12-09T15:00:00.000Z' }, opts: { merge: true } })
  f.emit(null)
  assert.deepEqual(w.current(), {})
  assert.match(logs.at(-1), /не заданы — как в env/)
  f.emit({ switches: { forwardToMobile: false, ownerDnd: 'x' }, updatedBy: 'deskphone:owner@example.com', updatedAt: '2026-12-09T15:01:00.000Z' })
  assert.deepEqual(w.current(), { forwardToMobile: false })
  assert.match(logs.at(-1), /forwardToMobile=false \(изменил deskphone, 2026-12-09T15:01:00\)/)
  assert.ok(logs.every((m) => !m.includes('@')), 'пошти в журналі немає')
  const n = logs.length
  f.emit({ switches: { forwardToMobile: false }, updatedBy: 'deskphone:owner@example.com' })
  assert.equal(logs.length, n, 'те саме значення — без рядка')
  f.fail(Object.assign(new Error('UNAVAILABLE: connection reset'), { code: 14 }))
  assert.deepEqual(w.current(), { forwardToMobile: false }, 'обрив — діють останні значення')
  assert.match(logs.at(-1), /подписка оборвалась/)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 30000)
  timers[0].fn()
  assert.equal(f.listeners.filter((l) => l.live).length, 1, 'підписались знову')
  f.fail(new Error('again'))
  assert.equal(timers[1].ms, 60000, 'вдруге — удвічі довше')
  timers[1].fn()
  f.emit({ switches: { ownerDnd: true } })
  assert.deepEqual(w.current(), { ownerDnd: true })
  f.fail(new Error('third'))
  assert.equal(timers[2].ms, 30000, 'після знімка — знову з початку')
  timers[2].fn()
  await w.stop()
  assert.equal(f.unsubs(), 1)
  assert.deepEqual(f.writes.at(-1).data.readsSwitches, [])
})

test('makeSwitchesWatcher: запис readsSwitches не вдався — підписка все одно працює', async () => {
  const f = fakeDoc()
  const logs = []
  const db = { doc: () => ({ set: async () => { throw new Error('PERMISSION_DENIED') }, onSnapshot: (next) => { next({ exists: true, get: (k) => (k === 'switches' ? { ownerDnd: true } : undefined) }); return () => {} } }) }
  const w = makeSwitchesWatcher({ db, supported: ['ownerDnd'], log: (m) => logs.push(m) })
  await w.start()
  assert.ok(logs.some((m) => /не записал readsSwitches/.test(m)))
  assert.deepEqual(w.current(), { ownerDnd: true })
  await w.stop()
  assert.ok(f)
})

// ---------- сценарій ----------

const PROMPTS = { confirm: '/p/confirm.wav', busy: '/p/busy.wav', intro: '/p/intro.wav', introShort: '/p/intro-s.wav', aiDown: '/p/ai-down.wav' }
const DAY_CONFIG = {
  managerUri: MOBILE,
  managerDeskUri: DESK,
  managerMobileUri: MOBILE,
  fallbackUri: '',
  fallbackMode: 'consult',
  noAnswerMode: 'ai',
  answerMode: 'ai',
  greetingMode: 'brand',
  confirmEnabled: true,
  confirmTimeoutSec: 10,
  confirmRepeats: 1,
  confirmDigit: '1',
  declineDigit: '2',
  dtmfSupported: true,
  prompts: PROMPTS,
  managers: resolveManagers('906=0500000009', MOBILE),
  sipServer: 'sip14.binotel.com',
  clientUriTemplate: 'sip:{national}@{server};transport=udp',
  allowedCallers: ['+380500000001'],
  maxCalls: 2,
  greetingFile: '/p/greeting.wav',
  holdFile: '/p/hold.wav',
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
  aiAfterHours: true,
}
const DAY = Date.parse('2026-10-16T10:00:00Z') // п'ятниця, 13:00 Київ
const EVENING = Date.parse('2026-10-16T15:30:00Z') // 18:30 Київ = 17:30 Берлін — черговий за розкладом є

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

function harness({ config = {}, sw = null, ai = fakeAi(), start = DAY, extra = {} } = {}) {
  const cmds = []
  const journal = []
  const logs = []
  const clock = fakeClock(start)
  const callbacks = makeCallbackStore({ now: clock.now })
  const cfg = { ...DAY_CONFIG, ...config }
  const switches = sw ? { current: () => sw, supported: supportedSwitches(cfg) } : null
  const d = createDispatcher({
    config: cfg,
    send: (c) => cmds.push(c),
    clock,
    lookup: async () => ({ requests: [SR_OPEN], profile: null, orders: [] }),
    buildCard: (res, o) => buildCard(res, { ...o, nowMs: clock.now() }),
    tts: async () => ({ file: '/cache/card.wav', cached: false }),
    voicemailPath: () => '/data/vm.wav',
    callbacks,
    ai,
    log: (m) => logs.push(m),
    onDone: (e) => journal.push(e),
    switches,
    ...(typeof extra === 'function' ? extra(clock) : extra),
  })
  const ev = async (e) => { d.handle(e); await clock.flush() }
  const sent = (name) => cmds.filter((c) => c.cmd === name)
  return { d, cmds, journal, logs, clock, ev, sent, ai, callbacks }
}

const INCOMING = { ev: 'incoming', call: 1, from: 'sip:0500000001@45.91.130.64', number: '0500000001', name: 'RUN Call Test', gcid: '6929148313', to: 'sip:901@sip14.binotel.com' }

async function answered(h) {
  await h.ev(INCOMING)
  await h.ev({ ev: 'media', call: 1, active: true })
  await h.ev({ ev: 'state', call: 1, state: 'CONFIRMED', code: 200 })
}

// ШІ одразу → клієнт просить менеджера → сесію закрито → набір; повертає перший dial
async function aiTransferDial(h) {
  await answered(h)
  const s = h.ai.sessions[0]
  assert.ok(s, 'ШІ одразу')
  assert.equal(s.opts.transferAllowed, true)
  s.speak()
  assert.deepEqual(await s.tool('transfer_to_manager', { reason: 'хоче менеджера' }), { ok: true })
  s.end({ reason: 'tool', action: 'transfer' })
  return h.sent('dial')[0]
}

test('forwardToMobile: true — переводимо на мобільний, false — на 906; поля немає — VG_MANAGER; у журналі дзвінка — які перемикачі діяли', async () => {
  {
    const h = harness({ sw: { forwardToMobile: false } })
    assert.deepEqual(await aiTransferDial(h), { cmd: 'dial', ref: 'mgr-1-1', uri: DESK })
    assert.ok(h.logs.some((m) => m.includes('переключатели: forwardToMobile=false')))
    h.d.abortAll('shutdown')
    assert.deepEqual(h.journal[0].switches, { forwardToMobile: false })
  }
  {
    const h = harness({ config: { managerUri: DESK }, sw: { forwardToMobile: true } })
    assert.deepEqual(await aiTransferDial(h), { cmd: 'dial', ref: 'mgr-1-1', uri: MOBILE })
    h.d.abortAll('shutdown')
  }
  {
    const h = harness({ sw: {} })
    assert.deepEqual(await aiTransferDial(h), { cmd: 'dial', ref: 'mgr-1-1', uri: MOBILE }, 'як у env')
    h.d.abortAll('shutdown')
    assert.equal('switches' in h.journal[0], false)
  }
  {
    const h = harness({ config: { managerDeskUri: '' }, sw: { forwardToMobile: false } })
    assert.deepEqual(await aiTransferDial(h), { cmd: 'dial', ref: 'mgr-1-1', uri: MOBILE }, 'без VG_MANAGER_DESK перемикач не виконується')
    h.d.abortAll('shutdown')
  }
})

test('ownerDnd удень: ШІ з’єднати не пропонує (transferAllowed false), запит — відмова not_available без набору; питання й передзвін — як завжди', async () => {
  const h = harness({ sw: { ownerDnd: true } })
  await answered(h)
  const s = h.ai.sessions[0]
  assert.equal(s.opts.transferAllowed, false)
  const r = await s.tool('transfer_to_manager', { reason: 'хоче менеджера' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'not_available')
  assert.match(r.note, /вам передзвонять/)
  await s.tool('save_question_for_manager', { question: 'Хоче поговорити з менеджером', topic: 'other', callback: true })
  s.end({ reason: 'tool', action: 'end' })
  assert.equal(h.sent('dial').length, 0, 'власнику не дзвонимо')
  assert.equal(h.callbacks.listPending('906').length, 1, 'передзвін у групі власника')
  assert.deepEqual(h.journal[0].switches, { ownerDnd: true })
  // ownerDnd=false — як завжди
  const n = harness({ sw: { ownerDnd: false } })
  assert.deepEqual(await aiTransferDial(n), { cmd: 'dial', ref: 'mgr-1-1', uri: MOBILE })
  n.d.abortAll('shutdown')
  assert.deepEqual(n.journal[0].switches, { ownerDnd: false })
})

test('ownerDnd, ШІ не піднявся: 82 «з’єднуємо» і набору немає — «лінія зайнята», передзвін; без перемикача — 82 і набір', async () => {
  const h = harness({ sw: { ownerDnd: true }, ai: fakeAi({ startFails: true }) })
  await answered(h)
  assert.equal(h.sent('dial').length, 0)
  assert.equal(h.sent('play').filter((c) => c.tag === 'aiDown').length, 0, '82 обіцяє оператора — не граємо')
  assert.deepEqual(h.sent('play').map((c) => c.tag), ['busy'])
  assert.equal(h.callbacks.listPending('906').length, 1)
  const n = harness({ ai: fakeAi({ startFails: true }), sw: {} })
  await answered(n)
  assert.deepEqual(n.sent('dial'), [{ cmd: 'dial', ref: 'mgr-1-1', uri: MOBILE }])
  n.d.abortAll('shutdown')
})

test('ownerDnd у старому режимі (спершу менеджер): INVITE немає — одразу як «не взяв» (manager_dnd), ШІ без з’єднання', async () => {
  const h = harness({ config: { answerMode: 'classic', greetingMode: '' }, sw: { ownerDnd: true } })
  await answered(h)
  await h.ev({ ev: 'play_done', call: 1, tag: 'greeting' })
  await h.clock.advance(1000)
  assert.equal(h.sent('dial').length, 0)
  assert.ok(h.logs.some((m) => m.includes('«Не турбувати»')))
  const s = h.ai.sessions[0]
  assert.ok(s, 'далі — ШІ за VG_NO_ANSWER_MODE=ai')
  assert.equal(s.opts.transferAllowed, false)
  s.end({ reason: 'tool', action: 'end' })
  assert.equal(h.journal[0].reason, 'manager_dnd')
})

// ---------- ніч ----------

const NIGHT_PROMPTS = {
  ...PROMPTS, brandGreeting: '/p/79.wav', afterHoursOpen: '/p/84a.wav', dutyMenu: '/p/84.wav', dutyMenuShort: '/p/84s.wav', dutyWarn: '/p/18a.wav',
  dutyConfirm: '/p/18b.wav', dutyConnecting: '/p/85.wav', dutyFailed: '/p/86.wav', markedUrgent: '/p/86b.wav', dutyUnavailable: '/p/87.wav',
  nightCallback: '/p/83.wav', nightNoCallback: '/p/83b.wav', cbGreeting: '/p/89.wav',
}
const NIGHT = {
  prompts: NIGHT_PROMPTS,
  noAnswerMode: 'busy',
  afterHoursMenu: true,
  answerScope: 'test',
  ringbackFile: '/p/ringback.wav',
  holdTone: 'ringback',
  beepFile: '/p/beep.wav',
  duty: parseDuty('mon-fri 17:00-20:00=0500000009; sat-sun 10:00-20:00=0500000009'),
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

async function nightGreeted(h) {
  await answered(h)
  assert.equal(h.sent('play').at(-1).file, '/p/79.wav')
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
  assert.equal(h.sent('play').at(-1).file, '/p/84a.wav')
  await h.ev({ ev: 'play_done', call: 1, tag: 'night' })
}

test('ownerDnd уночі: черговий — мобільний власника (та сама група) — меню без «1», ШІ не з’єднує; черговий з іншої групи — меню є; afterHoursMenu off — меню немає', async () => {
  const extra = (clock) => ({ dutyLimits: makeDutyLimits({ now: clock.now }), stt: async () => 'текст', dutyRecordPath: () => '/data/rec.wav' })
  {
    const h = harness({ config: NIGHT, sw: { ownerDnd: true }, start: EVENING })
    await nightGreeted(h)
    assert.equal(h.sent('play').filter((c) => c.file === '/p/84.wav').length, 0, 'меню «1» не звучить')
    const s = h.ai.sessions[0]
    assert.ok(s, 'одразу ШІ')
    assert.equal(s.opts.transferAllowed, false)
    s.end({ reason: 'tool', action: 'end' })
    assert.equal(h.journal[0].night.menu.why, 'no_duty')
    assert.equal(h.sent('dial').length, 0)
  }
  {
    // черговий — інша SIM в окремій групі: «Не турбувати» власника його не стосується
    const h = harness({ config: { ...NIGHT, managers: resolveManagers('906=0500000009;0500000002', MOBILE), duty: parseDuty('mon-fri 17:00-20:00=0500000002') }, sw: { ownerDnd: true }, start: EVENING, extra })
    await nightGreeted(h)
    assert.equal(h.sent('play').at(-1).file, '/p/84.wav', 'меню з «1»')
    h.d.abortAll('shutdown')
  }
  {
    const h = harness({ config: { ...NIGHT, afterHoursMenu: 'test' }, sw: { afterHoursMenu: 'off' }, start: EVENING })
    await answered(h)
    assert.equal(h.sent('play').filter((c) => c.file === '/p/79.wav').length, 0, 'меню вимкнено перемикачем — як без нічного режиму')
    h.d.abortAll('shutdown')
    assert.deepEqual(h.journal[0].switches, { afterHoursMenu: 'off' })
  }
})
