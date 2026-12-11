// ШІ-співрозмовник (agent.mjs) на підробленому провайдері й підробленому рушії через справжній Unix-сокет
// (audiosock.mjs): привітання, звук в обидва боки, перебивання з обрізанням відповіді, інструменти, дія після фрази,
// помилки, тиша, межа часу. Рушій-підробка «грає» чергу в реальному часі (160 семплів на 20 мс), як справжній.
// Голос співрозмовника рушія-підробки — типово тиша (тиша рахується від клієнта, зокрема за VAD на його голосі).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { startAudioServer } from './audiosock.mjs'
import { createAgent } from './agent.mjs'
import { tone } from './pcm.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const clock = { now: Date.now, setTimeout, clearTimeout }

function fakeProvider({ selfPrompt = false } = {}) {
  const sessions = []
  return {
    name: 'fake', model: 'fake-1', engineRate: 8000, selfPrompt,
    inputFormat: { encoding: 'pcm16', rate: 8000 },
    outputFormat: { encoding: 'pcm16', rate: 8000 },
    cost: (u, ms) => Math.round((ms / 60000) * 0.08 * 10000) / 10000,
    sessions,
    connect(opts) {
      const s = new EventEmitter()
      Object.assign(s, { opts, sent: [], calls: [], closed: false })
      s.sendAudio = (b) => s.sent.push(b)
      s.respond = (o) => s.calls.push(['respond', o])
      s.toolResult = (r) => s.calls.push(['toolResult', r])
      s.truncate = (t) => s.calls.push(['truncate', t])
      s.greet = () => s.calls.push(['greet'])
      s.close = () => { s.closed = true }
      sessions.push(s)
      return s
    },
  }
}

const frame = (type, data = Buffer.alloc(0)) => {
  const h = Buffer.alloc(5)
  h[0] = type.charCodeAt(0)
  h.writeUInt32LE(data.length, 1)
  return Buffer.concat([h, data])
}
const kFrame = (played, dropped) => {
  const k = Buffer.alloc(8)
  k.writeUInt32LE(played, 0)
  k.writeUInt32LE(dropped, 4)
  return frame('K', k)
}

// Голос співрозмовника — кадр 20 мс: null — тиша, 'loud' — голос (RMS ≈ 2100), 'quiet' — шум нижче порога VAD (≈ 210)
const VOICE = { loud: tone(8000, 0.02, 300, 3000), quiet: tone(8000, 0.02, 300, 300) }
const SILENCE = Buffer.alloc(320)

// Рушій-підробка: під'єднується до сокета мозку з токеном, шле голос (st.voice можна міняти на ходу), грає чергу в
// реальному часі. kDelayMs — відповідь 'K' на скидання із запізненням (саме скидання — одразу, як у справжнього).
function fakeEngine(cmd, { voice = null, kDelayMs = 0 } = {}) {
  const sock = net.connect(cmd.sock)
  const st = { sock, queue: 0, played: 0, marks: [], frames: [], closed: false, timer: null, voice }
  sock.on('connect', () => sock.write(`${JSON.stringify({ token: cmd.token, call: cmd.call, rate: cmd.rate || 8000 })}\n`))
  let buf = Buffer.alloc(0)
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    while (buf.length >= 5) {
      const len = buf.readUInt32LE(1)
      if (buf.length < 5 + len) break
      const type = String.fromCharCode(buf[0])
      const data = buf.subarray(5, 5 + len)
      buf = buf.subarray(5 + len)
      st.frames.push(type)
      if (type === 'A') st.queue += len / 2
      else if (type === 'C') {
        const k = kFrame(st.played, st.queue)
        st.queue = 0
        st.marks = []
        if (kDelayMs > 0) setTimeout(() => { if (!st.closed) sock.write(k) }, kDelayMs)
        else sock.write(k)
      } else if (type === 'M') {
        const id = data.readUInt32LE(0)
        if (st.queue === 0) st.sendMark(id)
        else st.marks.push({ pos: st.played + st.queue, id })
      }
    }
  })
  st.sendMark = (id) => {
    const m = Buffer.alloc(8)
    m.writeUInt32LE(id, 0)
    m.writeUInt32LE(st.played, 4)
    sock.write(frame('M', m))
  }
  st.timer = setInterval(() => {
    const n = Math.min(160, st.queue)
    st.queue -= n
    st.played += n
    while (st.marks.length && st.marks[0].pos <= st.played) st.sendMark(st.marks.shift().id)
    if (!st.closed) sock.write(frame('A', VOICE[st.voice] || SILENCE)) // голос співрозмовника
  }, 20)
  sock.on('close', () => { st.closed = true; clearInterval(st.timer) })
  sock.on('error', () => {})
  st.close = () => { clearInterval(st.timer); sock.destroy() }
  return st
}

async function setup(t, { limits = {}, onTool = async () => ({ ok: true }), selfPrompt = false, voice = null, kDelayMs = 0 } = {}) {
  const server = await startAudioServer()
  const provider = fakeProvider({ selfPrompt })
  const events = { ends: [], speaking: 0, logs: [] }
  const agent = createAgent({
    call: 7, server, provider, connectOpts: { instructions: 'x' }, clock, limits,
    onTool, onSpeaking: () => events.speaking++, onEnd: (i) => events.ends.push(i), log: (m) => events.logs.push(m),
  })
  const cmd = agent.start()
  const eng = fakeEngine(cmd, { voice, kDelayMs })
  const p = provider.sessions[0]
  t.after(() => { eng.close(); agent.stop('test_end'); server.close() })
  return { server, provider, agent, cmd, eng, p, events }
}

const until = async (pred, ms = 3000, label = '') => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return
    await sleep(10)
  }
  throw new Error(`тайм-аут: ${label}`)
}

test('ШІ: audio_start з токеном, привітання один раз після ready і рушія, голос рушія → провайдер, звук моделі → рушій', async (t) => {
  const { cmd, eng, p, events, agent } = await setup(t)
  assert.equal(cmd.cmd, 'audio_start')
  assert.equal(cmd.call, 7)
  assert.match(cmd.token, /^[0-9a-f]{24}$/)
  assert.equal(cmd.rate, 8000)
  await sleep(100)
  assert.equal(p.calls.filter((c) => c[0] === 'greet').length, 0, 'без ready привітання немає')
  p.emit('ready')
  await until(() => p.calls.some((c) => c[0] === 'greet'), 1000, 'greet')
  await until(() => p.sent.length >= 5, 1000, 'голос до провайдера')
  assert.ok(p.sent.every((b) => b.length === 320))
  p.emit('audio', { data: tone(8000, 0.3), itemId: 'i1' })
  await until(() => eng.frames.filter((f) => f === 'A').length > 0, 1000, 'звук моделі в рушії')
  assert.equal(events.speaking, 1)
  p.emit('audio', { data: tone(8000, 0.1), itemId: 'i1' })
  await sleep(50)
  assert.equal(events.speaking, 1, 'onSpeaking — лише на перший звук')
  assert.equal(p.calls.filter((c) => c[0] === 'greet').length, 1)
  assert.equal(agent.state, 'live')
})

test('ШІ: звук моделі до під\'єднання рушія (привітання) не губиться', async (t) => {
  const server = await startAudioServer()
  const provider = fakeProvider()
  const agent = createAgent({ call: 3, server, provider, connectOpts: {}, clock, onTool: async () => ({}), onEnd: () => {} })
  const cmd = agent.start()
  const p = provider.sessions[0]
  p.emit('audio', { data: tone(8000, 0.5), itemId: 'g' }) // привітання раніше за рушій
  const eng = fakeEngine(cmd)
  t.after(() => { eng.close(); agent.stop('x'); server.close() })
  await until(() => eng.queue > 0 || eng.played > 0, 1000, 'раннє привітання дійшло до рушія')
  await sleep(50)
  assert.ok(eng.played + eng.queue >= 3900, `семплів ${eng.played + eng.queue}`)
})

test('ШІ: перебивання — скидання черги рушія й обрізання відповіді на тому місці, де клієнт перебив', async (t) => {
  const { eng, p } = await setup(t)
  p.emit('ready')
  await sleep(50)
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 2), itemId: 'long' })
  await sleep(520)
  p.emit('speech_started')
  await until(() => p.calls.some((c) => c[0] === 'truncate'), 1000, 'truncate')
  const tr = p.calls.find((c) => c[0] === 'truncate')[1]
  assert.equal(tr.itemId, 'long')
  assert.ok(tr.audioEndMs >= 400 && tr.audioEndMs <= 700, `обрізано на ${tr.audioEndMs} мс`)
  assert.equal(eng.queue, 0, 'черга рушія скинута')
  // наступна відповідь після скидання грає з правильної позиції; повторне перебивання обрізає вже її
  p.emit('audio', { data: tone(8000, 1), itemId: 'next' })
  await sleep(300)
  p.emit('speech_started')
  await until(() => p.calls.filter((c) => c[0] === 'truncate').length === 2, 1000, 'друге truncate')
  const tr2 = p.calls.filter((c) => c[0] === 'truncate')[1][1]
  assert.equal(tr2.itemId, 'next')
  assert.ok(tr2.audioEndMs >= 200 && tr2.audioEndMs <= 450, `друге обрізання на ${tr2.audioEndMs} мс`)
  // перебивання, коли нічого не грає, — без обрізання
  await sleep(100)
  p.emit('speech_started')
  await sleep(150)
  assert.equal(p.calls.filter((c) => c[0] === 'truncate').length, 2)
})

test('ШІ: перебивання від провайдера (interrupted) — лише скидання, без truncate', async (t) => {
  const { eng, p } = await setup(t)
  p.emit('ready')
  p.emit('audio', { data: tone(8000, 2), itemId: 'a' })
  await sleep(300)
  p.emit('interrupted')
  await until(() => eng.frames.includes('C'), 1000, 'C у рушії')
  await sleep(100)
  assert.equal(eng.queue, 0)
  assert.equal(p.calls.filter((c) => c[0] === 'truncate').length, 0)
})

test('ШІ: інструменти — результат провайдеру з continue; помилка інструмента — ok:false замість падіння', async (t) => {
  const calls = []
  const { p } = await setup(t, {
    onTool: async (name, args) => {
      calls.push([name, args])
      if (name === 'boom') throw new Error('kaput')
      return { ok: true, found: true, openCount: 1 }
    },
  })
  p.emit('ready')
  p.emit('tool_call', { callId: 'c1', name: 'get_request_status', args: {} })
  await until(() => p.calls.some((c) => c[0] === 'toolResult'), 1000, 'toolResult')
  const r = p.calls.find((c) => c[0] === 'toolResult')[1]
  assert.deepEqual(r, { callId: 'c1', name: 'get_request_status', output: { ok: true, found: true, openCount: 1 }, continue: true })
  p.emit('tool_call', { callId: 'c2', name: 'boom', args: { a: 1 } })
  await until(() => p.calls.filter((c) => c[0] === 'toolResult').length === 2, 1000, 'toolResult 2')
  const r2 = p.calls.filter((c) => c[0] === 'toolResult')[1][1]
  assert.equal(r2.output.ok, false)
  assert.equal(r2.continue, true)
  assert.deepEqual(calls, [['get_request_status', {}], ['boom', { a: 1 }]])
})

test('ШІ: end_call — завершення лише тоді, коли прощальну фразу дограно; transfer — так само, з action transfer', async (t) => {
  for (const [name, action] of [['end_call', 'end'], ['transfer_to_manager', 'transfer']]) {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 1), itemId: 'bye' })
    const sent = Date.now()
    p.emit('tool_call', { callId: 'e1', name, args: {} })
    await sleep(50)
    p.emit('response_done', {})
    await until(() => events.ends.length === 1, 3000, `onEnd ${name}`)
    const waited = Date.now() - sent
    assert.ok(waited >= 850, `${name}: завершено через ${waited} мс — раніше, ніж дограно фразу`)
    assert.equal(events.ends[0].reason, 'tool')
    assert.equal(events.ends[0].action, action)
    const tr = p.calls.find((c) => c[0] === 'toolResult')[1]
    assert.equal(tr.continue, false)
    assert.ok(p.closed, 'сесію провайдера закрито')
    await until(() => eng.closed, 1000, 'сокет рушія закрито')
  }
})

test('ШІ: transfer_to_manager, одразу за ним end_call (жива проба 17.10) — з\'єднання лишається; end_call потім transfer — з\'єднання', async (t) => {
  {
    const { p, events, agent } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 0.6), itemId: 'xfer' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(100)
    p.emit('tool_call', { callId: 'e1', name: 'end_call', args: {} })
    await sleep(20)
    p.emit('response_done', {})
    await until(() => events.ends.length === 1, 3000, 'onEnd')
    assert.equal(events.ends[0].action, 'transfer')
    const trs = p.calls.filter((c) => c[0] === 'toolResult').map((c) => c[1])
    assert.deepEqual(trs.map((r) => [r.callId, r.continue]), [['t1', false], ['e1', false]], 'обидва виклики підтверджено без нової відповіді')
    const tc = agent.result().toolCalls
    assert.deepEqual(tc.map((c) => [c.name, c.ignored || null]), [['transfer_to_manager', null], ['end_call', 'transfer_pending']])
  }
  {
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 0.6), itemId: 'bye' })
    p.emit('tool_call', { callId: 'e1', name: 'end_call', args: {} })
    await sleep(100)
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(20)
    p.emit('response_done', {})
    await until(() => events.ends.length === 1, 3000, 'onEnd')
    assert.equal(events.ends[0].action, 'transfer')
  }
})

// Рішення власника 2026-12-02 (дзвінок 7033777910): перебите прощання більше не скасовує відбій — інакше ШІ прощався тричі
test('ШІ: клієнт перебив прощальну фразу — дзвінок однаково завершено через 2 с, нова відповідь моделі не грає', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1.5), itemId: 'bye' })
  p.emit('tool_call', { callId: 'e1', name: 'end_call', args: {} })
  p.emit('response_done', {})
  await sleep(300)
  const bargedAt = Date.now()
  p.emit('speech_started')
  await until(() => eng.frames.includes('C'), 1000, 'C у рушії')
  await sleep(200)
  // модель відповідає на «до побачення» клієнта ще одним прощанням і end_call — звук не грає, end_call лише підтверджено
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1), itemId: 'bye2' })
  p.emit('tool_call', { callId: 'e2', name: 'end_call', args: {} })
  await sleep(400)
  assert.equal(events.ends.length, 0, 'ще не завершено — чекаємо 2 с')
  await until(() => events.ends.length === 1, 3000, 'завершено після перебитого прощання')
  const waited = Date.now() - bargedAt
  assert.equal(events.ends[0].reason, 'tool')
  assert.equal(events.ends[0].action, 'end')
  assert.ok(waited >= 1800 && waited < 3000, `завершено через ${waited} мс після перебивання`)
  assert.ok(events.logs.some((l) => /перебил прощание/.test(l)))
  const afterClear = eng.frames.slice(eng.frames.lastIndexOf('C') + 1)
  assert.ok(!afterClear.includes('A'), `після скидання звук моделі не грав: ${afterClear.join('')}`)
  assert.ok(p.calls.some((c) => c[0] === 'toolResult' && c[1].callId === 'e2' && c[1].continue === false), 'повторний end_call підтверджено')
})

// Рішення власника 2026-12-11 (дзвінок 7048941395: перебивання скасовувало з'єднання, модель про це не знала й 85 с
// повторювала «з'єдную з оператором» без з'єднання): як із прощанням — з'єднання одразу, фразу обірвано
test('ШІ: клієнт перебив фразу з’єднання — з’єднання одразу, фразу обірвано, нова мова моделі не грає', async (t) => {
  for (const ev of ['speech_started', 'interrupted']) {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'З’єднайте з оператором.' })
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 1.5), itemId: 'conn', text: 'Залишайтеся на лінії — з’єдную з оператором. ' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    p.emit('response_done', {})
    await sleep(300)
    const bargedAt = Date.now()
    p.emit(ev)
    await until(() => events.ends.length === 1, 1000, `onEnd після ${ev}`)
    assert.ok(Date.now() - bargedAt < 400, `${ev}: з’єднано через ${Date.now() - bargedAt} мс після перебивання — не одразу`)
    assert.equal(events.ends[0].action, 'transfer')
    assert.equal(events.ends[0].barged, true)
    await until(() => eng.frames.includes('C'), 1000, 'фразу обірвано (скидання черги)')
    p.emit('audio', { data: tone(8000, 1), itemId: 'conn2', text: 'Залишайтеся на лінії — з’єдную з оператором. ' })
    await sleep(100)
    const afterClear = eng.frames.slice(eng.frames.lastIndexOf('C') + 1)
    assert.ok(!afterClear.includes('A'), `після скидання звук моделі не грав: ${afterClear.join('')}`)
    assert.ok(eng.played < 12000, `фразу не дограно до кінця: ${eng.played} семплів`)
    assert.ok(events.logs.some((l) => /перебил фразу соединения/.test(l)))
  }
})

test('ШІ: провайдер закрився / фатальна помилка → onEnd ai_error; рушій закрив сокет → engine_closed', async (t) => {
  {
    const { p, events } = await setup(t)
    p.emit('ready')
    p.emit('close', { code: 1006, reason: 'gone' })
    await until(() => events.ends.length === 1, 1000, 'ai_error')
    assert.equal(events.ends[0].reason, 'ai_error')
  }
  {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(50)
    eng.close()
    await until(() => events.ends.length === 1, 1000, 'engine_closed')
    assert.equal(events.ends[0].reason, 'engine_closed')
    assert.ok(p.closed)
  }
  {
    const { p, events } = await setup(t)
    p.emit('error', Object.assign(new Error('bad'), { fatal: false }))
    await sleep(50)
    assert.equal(events.ends.length, 0, 'нефатальна помилка — розмова триває')
    p.emit('error', Object.assign(new Error('auth'), { fatal: true }))
    await until(() => events.ends.length === 1, 1000, 'фатальна')
    assert.equal(events.ends[0].reason, 'ai_error')
  }
})

test('ШІ: тиша — один раз перепитати, потім завершити; selfPrompt — не перепитувати самим', async (t) => {
  {
    const { p, events } = await setup(t, { limits: { idleSec: 0.3 } })
    p.emit('ready')
    await until(() => events.ends.length === 1, 2000, 'idle')
    assert.equal(events.ends[0].reason, 'idle')
    assert.equal(p.calls.filter((c) => c[0] === 'respond').length, 1)
  }
  {
    const { p, events } = await setup(t, { limits: { idleSec: 0.3 }, selfPrompt: true })
    p.emit('ready')
    await until(() => events.ends.length === 1, 2000, 'idle selfPrompt')
    assert.equal(p.calls.filter((c) => c[0] === 'respond').length, 0)
  }
})

test('ШІ: межа часу — спершу «час спливає» моделі, потім завершення max_duration; result() з розшифровкою за часом', async (t) => {
  const { p, events, agent } = await setup(t, { limits: { maxSec: 0.6, wrapSec: 0.3, idleSec: 10 } })
  p.emit('ready')
  p.emit('speech_started')
  p.emit('transcript', { role: 'user', text: 'Де мій кораблик?' })
  p.emit('audio', { data: tone(8000, 0.1), itemId: 'r1' })
  p.emit('transcript', { role: 'assistant', text: 'Зараз перевірю.', itemId: 'r1' })
  p.emit('usage', { inputAudio: 100, outputAudio: 50 })
  await until(() => events.ends.length === 1, 2000, 'max_duration')
  assert.equal(events.ends[0].reason, 'max_duration')
  assert.ok(p.calls.some((c) => c[0] === 'respond' && /спливає/.test(c[1].instructions)))
  const r = agent.result()
  assert.equal(r.provider, 'fake')
  assert.deepEqual(r.turns.map((x) => [x.speaker, x.text]), [['client', 'Де мій кораблик?'], ['ai', 'Зараз перевірю.']])
  assert.equal(r.usage.inputAudio, 100)
  assert.equal(r.wrapped, true)
  assert.equal(typeof r.costUsd, 'number')
})

const truncs = (p) => p.calls.filter((c) => c[0] === 'truncate').map((c) => c[1])

test('ШІ: дія після фрази — інструмент прийшов раніше за звук фрази: дія лише тоді, коли цей звук дограно', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  const calledAt = Date.now()
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
  await sleep(300)
  assert.equal(events.ends.length, 0, 'звуку фрази ще не було — дію не виконано')
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1), itemId: 'conn' })
  const audioAt = Date.now()
  await sleep(50)
  p.emit('response_done', {})
  await until(() => events.ends.length === 1, 4000, 'onEnd transfer')
  const afterAudio = Date.now() - audioAt
  assert.equal(events.ends[0].reason, 'tool')
  assert.equal(events.ends[0].action, 'transfer')
  assert.ok(afterAudio >= 900, `з'єднано через ${afterAudio} мс після звуку фрази — раніше, ніж її дограно`)
  assert.ok(Date.now() - calledAt >= 1200)
  assert.ok(eng.played >= 7800, `дограно семплів ${eng.played} з 8000`)
})

test('ШІ: дія після фрази — друге речення фрази прийшло вже після response_done: мітка переноситься, дія — коли дограно все', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 0.5), itemId: 'bye' })
  p.emit('tool_call', { callId: 'e1', name: 'end_call', args: {} })
  await sleep(20)
  p.emit('response_done', {})
  await sleep(200)
  p.emit('audio', { data: tone(8000, 1), itemId: 'bye' }) // друге речення — після response_done і вже поставленої мітки
  const secondAt = Date.now()
  await until(() => events.ends.length === 1, 4000, 'onEnd end')
  assert.equal(events.ends[0].action, 'end')
  assert.ok(Date.now() - secondAt >= 900, `завершено через ${Date.now() - secondAt} мс після другого речення — раніше, ніж його дограно`)
  assert.ok(eng.played >= 11800, `дограно семплів ${eng.played} з 12000`)
})

test('ШІ: дія без жодного звуку фрази — після вікна ACTION_SETTLE_MS, не одразу; кожен шматок звуку — вікно заново', async (t) => {
  {
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    const calledAt = Date.now()
    p.emit('tool_call', { callId: 't1', name: 'end_call', args: {} })
    await until(() => events.ends.length === 1, 3000, 'onEnd end')
    const waited = Date.now() - calledAt
    assert.equal(events.ends[0].action, 'end')
    assert.ok(waited >= 1100 && waited < 2500, `завершено через ${waited} мс`)
  }
  {
    // звук фрази шматками після виклику, без response_started/response_done (провайдер їх не шле)
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('tool_call', { callId: 't2', name: 'end_call', args: {} })
    for (let i = 0; i < 3; i++) {
      await sleep(i ? 500 : 20)
      p.emit('audio', { data: tone(8000, 0.3), itemId: 'bye' })
    }
    const lastAt = Date.now()
    await until(() => events.ends.length === 1, 4000, 'onEnd end (шматки)')
    const waited = Date.now() - lastAt
    assert.ok(waited >= 1100, `завершено через ${waited} мс після останнього шматка — вікно не перезапускалось`)
  }
})

test('ШІ: тиша рахується від співрозмовника — перепитування моделі (selfPrompt, звук кожні 0,4 с) дзвінок не тримають', async (t) => {
  const { p, events } = await setup(t, { limits: { idleSec: 1 }, selfPrompt: true })
  p.emit('ready')
  const t0 = Date.now()
  let n = 0
  const iv = setInterval(() => p.emit('audio', { data: tone(8000, 0.2), itemId: `rp${n++}` }), 400)
  t.after(() => clearInterval(iv))
  await until(() => events.ends.length === 1, 4000, 'idle при перепитуваннях моделі')
  clearInterval(iv)
  const waited = Date.now() - t0
  assert.equal(events.ends[0].reason, 'idle')
  assert.ok(waited >= 1900 && waited < 3000, `idle через ${waited} мс (чекали ≈ 2×idleSec)`)
  assert.ok(n >= 4, 'модель перепитувала')
  assert.equal(p.calls.filter((c) => c[0] === 'respond').length, 0, 'selfPrompt — самі не перепитуємо')
})

test('ШІ: голос співрозмовника (VAD на звуку рушія) тримає дзвінок; шум нижче порога — ні; до привітання відліку немає', async (t) => {
  const { p, events, eng } = await setup(t, { limits: { idleSec: 0.5 }, voice: 'loud' })
  await sleep(700)
  assert.equal(events.ends.length, 0, 'до привітання тишу не рахуємо')
  assert.equal(p.calls.filter((c) => c[0] === 'respond').length, 0)
  p.emit('ready')
  await sleep(1600)
  assert.equal(events.ends.length, 0, 'клієнт говорить — дзвінок триває')
  assert.equal(p.calls.filter((c) => c[0] === 'respond').length, 0, 'клієнт говорить — не перепитуємо')
  eng.voice = 'quiet'
  const quietAt = Date.now()
  await until(() => events.ends.length === 1, 3000, 'idle після того, як клієнт замовк')
  const waited = Date.now() - quietAt
  assert.equal(events.ends[0].reason, 'idle')
  assert.ok(waited >= 700 && waited < 2000, `idle через ${waited} мс після тиші`)
  assert.equal(p.calls.filter((c) => c[0] === 'respond').length, 1)
})

test('ШІ: interrupted скидає «відповідь триває» — наступна дія спрацьовує після своєї фрази, а не через ACTION_WAIT_MS', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 2), itemId: 'a' })
  await sleep(300)
  p.emit('interrupted') // як адаптер ElevenLabs: response_done на перебивання не приходить
  await until(() => eng.frames.includes('C'), 1000, 'C у рушії')
  await sleep(50)
  p.emit('tool_call', { callId: 't', name: 'transfer_to_manager', args: {} })
  p.emit('audio', { data: tone(8000, 0.5), itemId: 'b' }) // «з'єдную» без response_started / response_done
  const audioAt = Date.now()
  await until(() => events.ends.length === 1, 4000, 'transfer після своєї фрази')
  const waited = Date.now() - audioAt
  assert.equal(events.ends[0].action, 'transfer')
  assert.ok(waited >= 500, `з'єднано через ${waited} мс — раніше, ніж дограно фразу`)
})

test('ШІ: межа часу, коли фраза перед дією ще грає, — виконати дію (transfer / end), а не max_duration', async (t) => {
  for (const [name, action] of [['transfer_to_manager', 'transfer'], ['end_call', 'end']]) {
    const { p, events } = await setup(t, { limits: { maxSec: 0.8, idleSec: 10 } })
    p.emit('ready')
    await sleep(30)
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 3), itemId: 'long' })
    p.emit('tool_call', { callId: 'm', name, args: {} })
    await until(() => events.ends.length === 1, 2000, `onEnd ${name}`)
    assert.equal(events.ends[0].reason, 'tool')
    assert.equal(events.ends[0].action, action)
    assert.ok(events.logs.some((l) => /\(max\)/.test(l)), 'дію виконала межа часу')
  }
})

test('ШІ: result() після кінця — тривалість і вартість застигли', async (t) => {
  const { p, agent, events } = await setup(t)
  p.emit('ready')
  await sleep(80)
  agent.stop('client_hangup')
  const r1 = agent.result()
  await sleep(150)
  const r2 = agent.result()
  assert.equal(r1.durationMs, events.ends[0].at)
  assert.equal(r2.durationMs, r1.durationMs)
  assert.equal(r2.costUsd, r1.costUsd)
})

test('сокет звуку: два скидання до першої K — лічильник надісланого вирівнюється правильно', async (t) => {
  const server = await startAudioServer()
  const token = server.token()
  const pending = server.expect(token)
  const sock = net.connect(server.path)
  sock.on('error', () => {})
  t.after(() => { sock.destroy(); server.close() })
  sock.on('connect', () => sock.write(`${JSON.stringify({ token, call: 1, rate: 8000 })}\n`))
  const conn = await pending
  const got = []
  conn.play(Buffer.alloc(2000)) // 1000 семплів
  conn.clear((played, dropped, delta) => got.push({ played, dropped, delta })) // рушій скине при відтворено 200
  conn.play(Buffer.alloc(1000)) // ще 500
  conn.clear((played, dropped, delta) => got.push({ played, dropped, delta })) // рушій скине при відтворено 300
  assert.equal(conn.sentSamples, 1500)
  sock.write(kFrame(200, 800))
  await until(() => got.length === 1, 1000, 'перша K')
  assert.equal(conn.sentSamples, 700)
  sock.write(kFrame(300, 400))
  await until(() => got.length === 2, 1000, 'друга K')
  assert.equal(conn.sentSamples, 300)
  assert.deepEqual(got.map((x) => x.delta), [-800, -400])
})

test('ШІ: два перебивання до відповіді рушія на перше скидання — обидва обрізання й наступні позиції на своїх місцях', async (t) => {
  const { p } = await setup(t, { kDelayMs: 150 })
  p.emit('ready')
  await sleep(50)
  p.emit('audio', { data: tone(8000, 2), itemId: 'a' })
  await sleep(300)
  p.emit('speech_started') // скидання 1: 'K' прийде через 150 мс
  p.emit('audio', { data: tone(8000, 2), itemId: 'b' }) // нова відповідь ще до цієї 'K'
  await sleep(100)
  p.emit('speech_started') // скидання 2 — перша 'K' ще не прийшла
  await until(() => truncs(p).length === 2, 1500, 'два truncate')
  const [t1, t2] = truncs(p)
  assert.equal(t1.itemId, 'a')
  assert.ok(t1.audioEndMs >= 220 && t1.audioEndMs <= 450, `перше обрізання на ${t1.audioEndMs} мс`)
  assert.equal(t2.itemId, 'b')
  assert.ok(t2.audioEndMs >= 40 && t2.audioEndMs <= 250, `друге обрізання на ${t2.audioEndMs} мс`)
  // після обох 'K' лічильник надісланого збігається з рушієм: третя відповідь обрізається там, де перебили
  await sleep(250)
  p.emit('audio', { data: tone(8000, 2), itemId: 'c' })
  await sleep(200)
  p.emit('speech_started')
  await until(() => truncs(p).length === 3, 1500, 'третє truncate')
  const t3 = truncs(p)[2]
  assert.equal(t3.itemId, 'c')
  assert.ok(t3.audioEndMs >= 120 && t3.audioEndMs <= 350, `третє обрізання на ${t3.audioEndMs} мс`)
})

// Рішення власника 2026-12-11 «да, убери повтор» (TRANSFER_GATE в agent.mjs): після прийнятого transfer_to_manager клієнт
// чує фразу з'єднання один раз, набір — щойно її дограно, нова мова моделі після неї не грає. Текст шматків звуку — як
// у вирівнюванні ElevenLabs (alignment.chars), порядок подій — як на замірі 11.12 (виклик після фрази, повтор через 1,4 с).
const PHRASE = 'Залишайтеся на лінії — з’єдную з оператором. '
const received = (eng) => eng.played + eng.queue // семплів, що шлюз віддав рушію

test('ШІ: фраза з\'єднання прозвучала до виклику — з\'єднання, щойно її дограно; повтор і «триває з\'єднання» після виклику не грають', async (t) => {
  const { p, events, eng, agent } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Пульт не вмикається, з’єднайте з оператором.' })
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1.5), itemId: '78', text: PHRASE })
  const audioAt = Date.now()
  p.emit('transcript', { role: 'assistant', text: PHRASE.trim(), itemId: '78' })
  // як у ElevenLabs: виклик — коли фразу за його відліком майже дограно (звук давно прийшов увесь)
  await sleep(1000)
  p.emit('response_done', {})
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: { reason: 'пульт не вмикається' } })
  await sleep(100)
  // модель продовжує після виклику (expects_response=false): репліка, звук; і ще раз викликає інструмент
  p.emit('transcript', { role: 'assistant', text: "[neutral] Будь ласка, зачекайте кілька секунд, триває з'єднання.", itemId: '78' })
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1), itemId: '78', text: "[neutral] Будь ласка, зачекайте кілька секунд, триває з'єднання." })
  p.emit('tool_call', { callId: 't2', name: 'transfer_to_manager', args: { reason: 'клієнт чекає' } })
  await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
  const waited = Date.now() - audioAt
  assert.equal(events.ends[0].action, 'transfer')
  assert.ok(waited >= 1450 && waited < 1900, `з'єднано через ${waited} мс від початку фрази (1,5 с) — не одразу після неї`)
  assert.ok(Math.abs(received(eng) - 12000) <= 160, `рушію віддано ${received(eng)} семплів — лише фраза (12000)`)
  assert.equal(events.ends[0].droppedMs, 1000, 'речь після фрази не зіграна й порахована')
  assert.equal(events.ends[0].muted, 1)
  const r = agent.result()
  assert.deepEqual(r.turns.filter((x) => x.speaker === 'ai').map((x) => x.text), [PHRASE.trim()], 'у розшифровці — лише те, що клієнт чув')
  assert.deepEqual(r.toolCalls.map((c) => [c.name, c.ignored || null]), [['transfer_to_manager', null], ['transfer_to_manager', 'transfer_pending']])
  const trs = p.calls.filter((c) => c[0] === 'toolResult').map((c) => [c[1].callId, c[1].continue])
  assert.deepEqual(trs, [['t1', false], ['t2', false]], 'повторний виклик лише підтверджено')
})

test('ШІ: модель спершу викликала transfer, фраза прийшла після виклику — фразу грає, другу відповідь (дослівний повтор) — ні, у розшифровці фраза один раз', async (t) => {
  const { p, events, eng, agent } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Посилка не прийшла.' })
  // у цій відповіді до виклику — лише запитання, фрази з'єднання ще не було
  p.emit('audio', { data: tone(8000, 0.3), itemId: '5', text: 'Ви ще на лінії? ' })
  p.emit('transcript', { role: 'assistant', text: 'Ви ще на лінії?', itemId: '5' })
  await sleep(400)
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
  await sleep(1400) // як на замірі: відповідь після виклику — через 1,4 с
  assert.equal(events.ends.length, 0, 'фразу ще чекаємо — не з\'єднуємо без неї')
  p.emit('transcript', { role: 'assistant', text: PHRASE.trim(), itemId: '5' }) // текст раніше за звук, як у ElevenLabs
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 0.6), itemId: '5', text: PHRASE })
  const audioAt = Date.now()
  await sleep(50)
  p.emit('response_done', {})
  await sleep(100)
  p.emit('transcript', { role: 'assistant', text: PHRASE.trim(), itemId: '5' }) // повтор
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 0.8), itemId: '5', text: PHRASE })
  await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
  const waited = Date.now() - audioAt
  assert.equal(events.ends[0].action, 'transfer')
  assert.ok(waited >= 550 && waited < 1100, `з'єднано через ${waited} мс від початку фрази`)
  assert.ok(Math.abs(received(eng) - 2400 - 4800) <= 160, `рушію віддано ${received(eng)} семплів — запитання й одна фраза`)
  assert.equal(events.ends[0].droppedMs, 800)
  assert.equal(events.ends[0].muted, 1, 'дослівний повтор, якого клієнт не чув, — у лічильнику, не в розшифровці')
  assert.deepEqual(agent.result().turns.filter((x) => x.speaker === 'ai').map((x) => x.text), ['Ви ще на лінії?', PHRASE.trim()])
})

test('ШІ: звук фрази з\'єднання ще йшов, коли прийшов виклик, — догравається вся порція (зокрема шматок без тексту й ночна фраза з двох речень), нова після паузи — ні', async (t) => {
  {
    const { p, events, eng, agent } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'З’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 0.4), itemId: '9', text: 'Залишайтеся на лінії —' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(30)
    p.emit('audio', { data: tone(8000, 0.1), itemId: '9', text: '' }) // шматок із порожнім alignment посеред речення
    await sleep(30)
    p.emit('audio', { data: tone(8000, 1.2), itemId: '9', text: ' з’єдную з оператором. ' })
    p.emit('transcript', { role: 'assistant', text: 'Залишайтеся на лінії — з’єдную з оператором. Будь ласка, зачекайте.', itemId: '9' })
    await sleep(1000)
    p.emit('audio', { data: tone(8000, 0.5), itemId: '9', text: 'Будь ласка, зачекайте.' }) // нова порція після паузи
    await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
    assert.equal(events.ends[0].action, 'transfer')
    assert.ok(Math.abs(received(eng) - 13600) <= 160, `рушію віддано ${received(eng)} семплів — уся порція фрази (13600), без зайвого`)
    assert.equal(events.ends[0].droppedMs, 500)
    // текст репліки довший за почуте — у розшифровці лише почуте
    assert.deepEqual(agent.result().turns.filter((x) => x.speaker === 'ai').map((x) => x.text), ['Залишайтеся на лінії — з’єдную з оператором.'])
  }
  {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Кораблик горить!' })
    p.emit('audio', { data: tone(8000, 0.6), itemId: '11', text: 'У неробочий час з’єдную з черговим лише в небезпечних ситуаціях. ' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: { topic: 'safety' } })
    await sleep(300)
    p.emit('audio', { data: tone(8000, 1.5), itemId: '11', text: 'Залишайтеся, будь ласка, на лінії — спробую з’єднати.' })
    await sleep(1300)
    p.emit('audio', { data: tone(8000, 0.5), itemId: '11', text: 'Зачекайте.' })
    await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
    assert.ok(Math.abs(received(eng) - 16800) <= 160, `рушію віддано ${received(eng)} семплів — обидва речення ночної фрази (16800)`)
    assert.equal(events.ends[0].droppedMs, 500)
  }
})

test('ШІ: після виклику transfer фрази так і не було — з\'єднання без неї після вікна очікування; без тексту звуку — як до 11.12, з попередженням', async (t) => {
  {
    const { p, events } = await setup(t, { limits: { phraseWaitMs: 600 } })
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Оператора, будь ласка.' })
    const calledAt = Date.now()
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
    const waited = Date.now() - calledAt
    assert.equal(events.ends[0].action, 'transfer')
    assert.ok(waited >= 550 && waited < 1200, `з'єднано через ${waited} мс після виклику`)
  }
  {
    // провайдер без вирівнювання (text немає): фразу не розпізнати — будь-який звук фразою не вважаємо, усе як у e167d0f
    const { p, events, eng, agent } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Оператора.' })
    p.emit('audio', { data: tone(8000, 0.5), itemId: 'a' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(100)
    p.emit('audio', { data: tone(8000, 0.5), itemId: 'a' })
    p.emit('transcript', { role: 'assistant', text: 'Залишайтеся на лінії.', itemId: 'a' })
    await until(() => events.ends.length === 1, 4000, 'onEnd transfer')
    assert.equal(events.ends[0].action, 'transfer')
    assert.equal(events.ends[0].noText, true, 'попередження в журналі')
    assert.ok(Math.abs(received(eng) - 8000) <= 160, `рушію віддано ${received(eng)} семплів — увесь звук, як раніше`)
    assert.equal(events.ends[0].droppedMs, undefined)
    assert.ok(events.logs.some((l) => /нет текста/.test(l)))
    assert.deepEqual(agent.result().turns.filter((x) => x.speaker === 'ai').map((x) => x.text), ['Залишайтеся на лінії.'])
  }
})

test('ШІ: фраза «з\'єдную» прозвучала щойно, клієнт сказав «Добре», виклик — у наступній відповіді: удруге фразу не грає; пропозиція «можу з\'єднати» за фразу не йде', async (t) => {
  {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'З’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 0.4), itemId: '3', text: PHRASE })
    await sleep(500)
    p.emit('transcript', { role: 'user', text: 'Добре.' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    const calledAt = Date.now()
    await sleep(100)
    p.emit('audio', { data: tone(8000, 0.6), itemId: '4', text: PHRASE })
    await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
    assert.ok(Date.now() - calledAt < 400, 'з\'єднання одразу — фразу вже чули')
    assert.ok(Math.abs(received(eng) - 3200) <= 160, `рушію віддано ${received(eng)} семплів — фраза один раз`)
    assert.equal(events.ends[0].droppedMs, undefined, 'сесію закрито раніше, ніж модель заговорила знову')
  }
  {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Кораблик не плаває.' })
    p.emit('audio', { data: tone(8000, 0.4), itemId: '3', text: 'Можу з’єднати вас з оператором або записати питання. ' })
    await sleep(500)
    p.emit('transcript', { role: 'user', text: 'З’єднайте.' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(300)
    p.emit('audio', { data: tone(8000, 0.6), itemId: '4', text: PHRASE })
    await sleep(30)
    p.emit('response_done', {})
    await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
    assert.ok(Math.abs(received(eng) - 3200 - 4800) <= 160, `рушію віддано ${received(eng)} семплів — пропозиція й фраза`)
  }
})

test('ШІ: модель спершу викликала transfer, клієнт перебив фразу, що прийшла після виклику, — з\'єднання одразу', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Оператора.' })
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
  await sleep(200)
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 2), itemId: '7', text: PHRASE })
  await sleep(300)
  const bargedAt = Date.now()
  p.emit('interrupted')
  await until(() => events.ends.length === 1, 1000, 'onEnd transfer')
  assert.ok(Date.now() - bargedAt < 400, 'з\'єднано одразу після перебивання')
  assert.equal(events.ends[0].action, 'transfer')
  assert.equal(events.ends[0].barged, true)
  assert.ok(eng.played < 16000, `фразу обірвано: ${eng.played} семплів із 16000`)
})


// Замір 11.12 (9 з 9): клієнт перебив фразу з'єднання ще до виклику — ElevenLabs виклик скасовує, модель на слова клієнта
// знову каже фразу (часом із «Так, я тут.») і викликає інструмент, коли повтор за її відліком уже дограно. До виклику шлюз
// не з'єднує (рішення власника 2026-12-11 «оставить как есть»): повтор клієнт чує, набір — одразу після нього
test('ШІ: клієнт перебив фразу до виклику, модель повторила фразу (замір 11.12) — набір одразу після повтору, у журналі bargedBefore', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Претензія, з’єднайте з оператором.' })
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1.5), itemId: '88', text: PHRASE })
  await sleep(400)
  p.emit('interrupted') // клієнт: «Алло?» — виклику ще не було
  await sleep(300)
  assert.equal(events.ends.length, 0, 'виклику ще немає — не з’єднуємо')
  p.emit('transcript', { role: 'user', text: 'Алло?' })
  const before = received(eng)
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1.0), itemId: '103', text: `[slow] Так, я тут. ${PHRASE}` })
  await sleep(1150) // виклик — коли повтор дограно (на замірі +40…350 мс після кінця)
  const calledAt = Date.now()
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: { reason: 'претензія' } })
  await sleep(100)
  p.emit('audio', { data: tone(8000, 0.6), itemId: '103', text: "З'єдную вас." }) // продовження після виклику
  await until(() => events.ends.length === 1, 1000, 'onEnd transfer')
  const end = events.ends[0]
  assert.ok(Date.now() - calledAt < 400, `з’єднано через ${Date.now() - calledAt} мс після виклику`)
  assert.equal(end.action, 'transfer')
  assert.equal(end.barged, undefined, 'фразу прийнятого з’єднання не перебивали')
  assert.deepEqual({ count: end.bargedBefore.count, how: end.bargedBefore.how }, { count: 1, how: 'after_repeat' })
  assert.ok(end.bargedBefore.ms >= 1400 && end.bargedBefore.ms < 2000, `набір через ${end.bargedBefore.ms} мс після перебивання`)
  assert.ok(Math.abs(received(eng) - before - 8000) <= 160, `повтор віддано рушію повністю: ${received(eng) - before} із 8000`)
  assert.ok(events.logs.some((l) => /модель повторила фразу/.test(l)))
})

// Перебив фразу до виклику, а в першій відповіді моделі після того фрази немає («Добре.», мовчання): з'єднання одразу на
// виклику, без очікування фрази й без нової мови моделі (рішення власника 2026-12-11 «перебил — переводить сразу»)
test('ШІ: клієнт перебив фразу до виклику, у відповіді моделі фрази немає («Добре.») — з’єднання одразу на виклику, без нової мови', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Претензія, з’єднайте з оператором.' })
  p.emit('audio', { data: tone(8000, 1.5), itemId: '88', text: PHRASE })
  await sleep(400)
  p.emit('interrupted')
  await sleep(300)
  p.emit('transcript', { role: 'user', text: 'Добре, чекаю.' })
  p.emit('audio', { data: tone(8000, 1.0), itemId: '103', text: 'Добре. ' })
  await sleep(200)
  const calledAt = Date.now()
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: { reason: 'претензія' } })
  await sleep(100)
  p.emit('audio', { data: tone(8000, 1.0), itemId: '103', text: PHRASE }) // фраза після виклику — уже не грає
  await until(() => events.ends.length === 1, 1000, 'onEnd transfer')
  const end = events.ends[0]
  assert.ok(Date.now() - calledAt < 400, `з’єднано через ${Date.now() - calledAt} мс після виклику`)
  assert.equal(end.action, 'transfer')
  assert.equal(end.barged, undefined)
  assert.equal(end.bargedBefore.how, 'at_call')
  assert.equal(eng.frames.filter((f) => f === 'C').length, 2, 'чергу скинуто й на перебиванні, і на виклику')
  assert.ok(events.logs.some((l) => /модель фразу не повторила/.test(l)))
})

// Незалежна перевірка 11.12 (N1, L2): правило «перебив до виклику» — лише для першої відповіді моделі після перебивання
test('ШІ: перебивання фрази не діє на пізніший виклик — клієнт після відповіді моделі заговорив знову; перебили не фразу з’єднання', async (t) => {
  {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Претензія, з’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 1.5), itemId: '88', text: PHRASE })
    await sleep(500)
    p.emit('interrupted') // «Ні, зачекайте, не треба…» — ElevenLabs виклик скасував
    p.emit('transcript', { role: 'user', text: 'Ні, зачекайте, не треба. А скільки коштує діагностика?' })
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 1.0), itemId: '110', text: 'Двісті гривень. ' })
    await sleep(1500)
    p.emit('response_done', {})
    await sleep(500)
    p.emit('transcript', { role: 'user', text: 'А ні, все ж з’єднайте, про гарантію.' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: { reason: 'гарантія' } })
    const before = received(eng)
    await sleep(1300) // модель спершу викликала інструмент, фразу каже після (як X2 на замірі)
    p.emit('response_started', {})
    p.emit('audio', { data: tone(8000, 1.0), itemId: '120', text: PHRASE })
    await sleep(50)
    p.emit('response_done', {})
    await until(() => events.ends.length === 1, 4000, 'onEnd transfer')
    assert.equal(events.ends[0].action, 'transfer')
    assert.equal(events.ends[0].bargedBefore, undefined, 'перебивання — у попередній розмові')
    assert.ok(received(eng) - before >= 7840, `фразу після виклику віддано рушію: ${received(eng) - before} із 8000`)
  }
  {
    // «Залишайтеся на лінії, я перевірю вашу заявку» — не фраза з'єднання: її перебивання правила не вмикає
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Що з моєю заявкою? І з’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 1.5), itemId: '50', text: 'Залишайтеся на лінії, я перевірю вашу заявку. ' })
    await sleep(500)
    p.emit('interrupted')
    p.emit('audio', { data: tone(8000, 0.8), itemId: '51', text: 'Відкритих заявок за вашим номером немає. ' })
    await sleep(900)
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    const before = received(eng)
    await sleep(1300)
    p.emit('audio', { data: tone(8000, 1.0), itemId: '51', text: PHRASE })
    await sleep(50)
    p.emit('response_done', {})
    await until(() => events.ends.length === 1, 4000, 'onEnd transfer')
    assert.equal(events.ends[0].bargedBefore, undefined)
    assert.ok(received(eng) - before >= 7840, `фразу після виклику віддано рушію: ${received(eng) - before} із 8000`)
  }
})

// Незалежна перевірка 11.12 (N3): виправлення репліки, що прийшло, поки шлюз чекає 'K', стосується перебитої фрази
test('ШІ: клієнт перебив фразу після виклику, ElevenLabs прислав виправлення — питання про тему в розшифровці лишається, від фрази — почуте', async (t) => {
  const { p, events, agent } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Хочу купити запчастину, з’єднайте з менеджером.' })
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 1.0), itemId: '74', text: 'Підкажіть коротко, з якого питання? ' })
  p.emit('transcript', { role: 'assistant', text: 'Підкажіть коротко, з якого питання?', itemId: '74' })
  await sleep(1100)
  p.emit('response_done', {})
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: { reason: 'запчастина' } })
  await sleep(1300)
  p.emit('transcript', { role: 'assistant', text: PHRASE.trim(), itemId: '74' })
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 2.0), itemId: '74', text: PHRASE })
  await sleep(500)
  p.emit('interrupted')
  p.emit('transcript', { role: 'assistant', text: 'Залишайтеся на лінії —...', itemId: '74', correction: true })
  await until(() => events.ends.length === 1, 2000, 'onEnd transfer')
  assert.equal(events.ends[0].action, 'transfer')
  assert.equal(events.ends[0].barged, true)
  const ai = agent.result().turns.filter((x) => x.speaker === 'ai').map((x) => x.text)
  assert.deepEqual(ai, ['Підкажіть коротко, з якого питання?', 'Залишайтеся на лінії —...'])
})

// Незалежна перевірка 11.12 (N4): пауза генерації посеред недоговореної фрази — це ще та сама фраза
test('ШІ: модель спершу викликала transfer, генерація спіткнулась посеред фрази на 1 с — фразу дограно повністю', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'З’єднайте з оператором.' })
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 0.8), itemId: '74', text: 'З якого питання? ' })
  await sleep(900)
  p.emit('response_done', {})
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
  await sleep(1300)
  const before = received(eng)
  p.emit('response_started', {})
  p.emit('audio', { data: tone(8000, 0.5), itemId: '74', text: 'З’єдную в' })
  await sleep(1000)
  p.emit('audio', { data: tone(8000, 1.5), itemId: '74', text: 'ас з оператором.' })
  await until(() => events.ends.length === 1, 5000, 'onEnd transfer')
  assert.equal(events.ends[0].action, 'transfer')
  assert.ok(received(eng) - before >= 15840, `фрази віддано рушію ${received(eng) - before} із 16000 (droppedMs ${events.ends[0].droppedMs})`)
})

// Незалежна перевірка 11.12 (L7): поки шлюз після перебивання чекає 'K' рушія, ElevenLabs закрив сокет — з'єднання однаково
test('ШІ: клієнт перебив фразу прийнятого з’єднання, а провайдер закрився, поки чекаємо відповіді рушія, — з’єднання однаково', async (t) => {
  const { p, events } = await setup(t, { kDelayMs: 150 })
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Оператора.' })
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
  await sleep(200)
  p.emit('audio', { data: tone(8000, 2), itemId: '7', text: PHRASE })
  await sleep(300)
  p.emit('interrupted')
  await sleep(50)
  p.emit('close', { code: 1006, reason: '' })
  await until(() => events.ends.length === 1, 1000, 'onEnd')
  assert.equal(events.ends[0].action, 'transfer')
  assert.equal(events.ends[0].barged, true)
})

// Третя незалежна перевірка 11.12: журнал і правило «перебив до виклику» в рідших порядках подій
test('ШІ: перебивання до виклику — двічі перебили, потім «Добре.» і виклик; звук відповіді раніше за текст репліки; повтор перебили вже після виклику', async (t) => {
  {
    // двічі: фразу й повтор — набір по виклику одразу, у журналі count 2, how at_call (не «після повтору»)
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Претензія, з’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 1.5), itemId: '88', text: PHRASE })
    await sleep(300)
    p.emit('interrupted')
    p.emit('transcript', { role: 'user', text: 'Алло?' })
    p.emit('audio', { data: tone(8000, 1.5), itemId: '103', text: `Так, я тут. ${PHRASE}` })
    await sleep(300)
    p.emit('interrupted')
    p.emit('transcript', { role: 'user', text: 'Так-так, чекаю.' })
    p.emit('audio', { data: tone(8000, 0.4), itemId: '104', text: 'Добре. ' })
    await sleep(100)
    const calledAt = Date.now()
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await until(() => events.ends.length === 1, 1000, 'onEnd transfer')
    assert.ok(Date.now() - calledAt < 400, 'по виклику одразу')
    assert.deepEqual({ count: events.ends[0].bargedBefore.count, how: events.ends[0].bargedBefore.how }, { count: 2, how: 'at_call' })
    assert.equal(events.ends[0].barged, undefined)
  }
  {
    // звук першої відповіді після перебивання прийшов раніше за текст репліки-перебивання — правило не знімається
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Претензія, з’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 1.5), itemId: '88', text: PHRASE })
    await sleep(300)
    p.emit('interrupted')
    p.emit('audio', { data: tone(8000, 0.4), itemId: '103', text: 'Добре. ' })
    p.emit('transcript', { role: 'user', text: 'Алло?' })
    await sleep(100)
    const calledAt = Date.now()
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await until(() => events.ends.length === 1, 1000, 'onEnd transfer')
    assert.ok(Date.now() - calledAt < 400, 'по виклику одразу, не 3 с')
    assert.equal(events.ends[0].bargedBefore.how, 'at_call')
  }
  {
    // повтор перебили вже після виклику — один рядок журналу: barged_again
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Претензія, з’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 1.5), itemId: '88', text: PHRASE })
    await sleep(300)
    p.emit('interrupted')
    p.emit('transcript', { role: 'user', text: 'Алло?' })
    p.emit('audio', { data: tone(8000, 2), itemId: '103', text: PHRASE })
    await sleep(200)
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(300)
    p.emit('interrupted')
    await until(() => events.ends.length === 1, 1000, 'onEnd transfer')
    assert.equal(events.ends[0].barged, true)
    assert.equal(events.ends[0].bargedBefore.how, 'barged_again')
  }
})

// Третя незалежна перевірка 11.12 (D10): «Не кладіть слухавку.» перед перевіркою заявки — не фраза з'єднання для виклику
// в тій самій відповіді: фраза, що прийшла після виклику, звучить
test('ШІ: «Не кладіть слухавку.» і перевірка заявки, потім виклик раніше фрази — фраза після виклику звучить', async (t) => {
  const { p, events, eng } = await setup(t)
  p.emit('ready')
  await sleep(30)
  p.emit('transcript', { role: 'user', text: 'Що з моєю заявкою? З’єднайте з оператором.' })
  p.emit('audio', { data: tone(8000, 0.6), itemId: '20', text: 'Не кладіть слухавку. ' })
  await sleep(100)
  p.emit('tool_call', { callId: 's1', name: 'get_request_status', args: {} })
  await sleep(700)
  p.emit('audio', { data: tone(8000, 0.8), itemId: '21', text: 'Відкритої заявки за вашим номером немає. ' })
  await sleep(900)
  p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
  const before = received(eng)
  await sleep(1300)
  p.emit('audio', { data: tone(8000, 1.0), itemId: '21', text: PHRASE })
  await sleep(50)
  p.emit('response_done', {})
  await until(() => events.ends.length === 1, 4000, 'onEnd transfer')
  assert.equal(events.ends[0].action, 'transfer')
  assert.ok(received(eng) - before >= 7840, `фразу після виклику віддано рушію: ${received(eng) - before} із 8000`)
})

// Третя незалежна перевірка 11.12 (L1, L4): пересказ фрази зі словом-умовою в тій самій відповіді, що й виклик, — теж
// фраза: набір одразу, продовження після неї не грає (виклик сам показує намір)
test('ШІ: пересказ фрази з «коли» — до виклику: набір одразу; після виклику («сначала инструмент»): продовження після паузи не грає', async (t) => {
  {
    const { p, events } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Гарантійне питання, з’єднайте з оператором.' })
    p.emit('audio', { data: tone(8000, 0.8), itemId: '30', text: 'Зараз з’єдную з оператором, коли він звільниться — це недовго. ' })
    await sleep(950)
    const calledAt = Date.now()
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(100)
    p.emit('audio', { data: tone(8000, 0.6), itemId: '30', text: "З'єдную вас." })
    await until(() => events.ends.length === 1, 3000, 'onEnd transfer')
    assert.ok(Date.now() - calledAt < 400, `з'єднано через ${Date.now() - calledAt} мс після виклику — не 3 с`)
  }
  {
    const { p, events, eng } = await setup(t)
    p.emit('ready')
    await sleep(30)
    p.emit('transcript', { role: 'user', text: 'Коли буде готовий мій кораблик? З’єднайте з людиною.' })
    p.emit('tool_call', { callId: 't1', name: 'transfer_to_manager', args: {} })
    await sleep(1300)
    const before = received(eng)
    p.emit('audio', { data: tone(8000, 2.0), itemId: '31', text: 'Зрозумів, з’єдную вас з менеджером, він підкаже, коли буде готово. ' })
    await sleep(1100)
    p.emit('audio', { data: tone(8000, 1.0), itemId: '31', text: 'Будь ласка, зачекайте кілька секунд.' })
    await until(() => events.ends.length === 1, 5000, 'onEnd transfer')
    assert.ok(Math.abs(received(eng) - before - 16000) <= 160, `рушію віддано ${received(eng) - before} семплів — лише фраза (16000)`)
    assert.equal(events.ends[0].droppedMs, 1000)
  }
})
