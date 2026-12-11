#!/usr/bin/env node
// Трасу голосового заміру (voice-bench.mjs --trace --tail-ms N) програємо через шлюз: справжній адаптер ElevenLabs
// (realtime-elevenlabs.mjs) на підробленому WebSocket, що віддає записані події в їхньому часі, ШІ-співрозмовник (agent.mjs)
// і рушій-підробка на справжньому сокеті звуку (audiosock.mjs), що грає чергу в реальному часі. Що почув би клієнт від
// останньої його репліки перед transfer_to_manager до з'єднання: які шматки звуку моделі прозвучали (за їхнім текстом з
// alignment), скільки разів — фраза з'єднання, чи була мова після неї, через скільки після кінця фрази почався б набір.
// --brain <тека> — інша версія мозку (git archive попереднього коміту): «до» і «після» на тих самих відповідях моделі.
//   node voice-gateway/brain/bench-replay.mjs --trace a.json[,b.json] [--brain <тека>] [--label after] [--out r.json]
//   node voice-gateway/brain/bench-replay.mjs --reanalyze r.json [--out r2.json] — лише перерахувати підсумки збереженого
// replayFrom у записі траси — з якої мс програвати (типово — LEAD_MS до останньої репліки клієнта перед
// transfer_to_manager).
// Звук трас — лише розмір і текст; тут він синтетичний: кожен семпл шматка несе його номер, рушій за ним рахує, що грало.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const arg = (name, def = null) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : def
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const here = path.dirname(fileURLToPath(import.meta.url))
const brain = path.resolve(arg('--brain', here))
const mod = (f) => import(pathToFileURL(path.join(brain, f)).href)
const { createAgent } = await mod('agent.mjs')
const { makeElevenLabsProvider } = await mod('realtime-elevenlabs.mjs')
const { startAudioServer } = await mod('audiosock.mjs')

// Фраза з'єднання для підрахунку — «з'єдную», «залишайтеся на лінії», «перемикаю», «триває з'єднання» (не пропозиція
// «можу з'єднати» / «я з'єднаю вас, якщо…» у тексті про сторінку заявки)
const PHRASE_RE = /з['’ʼ`]?[єе]дную|залишайтес|перемикаю|з['’ʼ`]?[єе]днання триває|триває з['’ʼ`]?[єе]днання|соединяю|оставайтес/
const LEAD_MS = 300 // з якого часу до останньої репліки клієнта програємо
// Речення почутого тексту — до кінцевих знаків (пробіл між реченнями буває відсутній: «…оператором.[slow] Залишайтеся…»)
const SENT_RE = /[^.!?…]*[.!?…]+["»”)\]]*|[^.!?…]+$/g

// Що почув клієнт: скільки разів фраза з'єднання (речень з PHRASE_RE), що після першої, через скільки після її кінця
// почався набір; набір після виклику інструмента (що від шлюзу) і виклик після кінця фрази (що від моделі й ElevenLabs)
function analyze({ heard, pieces, toolAt, endAt }) {
  let phraseCount = 0
  let phraseEndAt = null
  let afterPhrase = ''
  for (const m of heard.matchAll(SENT_RE)) {
    const s = m[0]
    if (!s.trim() || !PHRASE_RE.test(s.toLowerCase())) continue
    phraseCount += 1
    if (phraseCount > 1) continue
    const endIdx = m.index + s.length
    const p = pieces.find((x) => x.to >= endIdx && x.from < endIdx) || pieces.at(-1)
    phraseEndAt = p?.at ?? null
    afterPhrase = heard.slice(endIdx).trim()
  }
  return {
    phraseCount,
    afterPhrase,
    dialAfterPhraseMs: endAt && phraseEndAt ? endAt - phraseEndAt : null,
    dialAfterToolMs: endAt && toolAt ? endAt - toolAt : null,
    toolAfterPhraseMs: toolAt && phraseEndAt ? toolAt - phraseEndAt : null,
    phraseEndAt,
  }
}
const clock = { now: Date.now, setTimeout, clearTimeout }

// Події траси → повідомлення сервера ElevenLabs (як у AsyncAPI). Звук: семпли = номер шматка (1…), текст — alignment
function toMessages(trace, from) {
  const out = []
  let n = 0
  const audio = [] // номер → {t, bytes, chars}
  for (const e of trace) {
    if (e.t < from) continue
    const at = e.t - from + 150
    let msg = null
    if (e.ev === 'audio') {
      n += 1
      const pcm = Buffer.alloc(e.bytes - (e.bytes % 2))
      for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(n, i)
      audio[n] = { t: e.t, bytes: pcm.length, chars: e.chars || '' }
      msg = { type: 'audio', audio_event: { audio_base_64: pcm.toString('base64'), event_id: e.id, ...(e.chars != null ? { alignment: { chars: Array.from(e.chars) } } : {}) } }
    } else if (e.ev === 'agent_response') msg = { type: e.ev, agent_response_event: { agent_response: e.text, event_id: e.id } }
    else if (e.ev === 'agent_response_correction') msg = { type: e.ev, agent_response_correction_event: { corrected_agent_response: e.text, event_id: e.id } }
    else if (e.ev === 'interruption') msg = { type: e.ev, interruption_event: { event_id: e.id } }
    else if (e.ev === 'user_transcript') msg = { type: e.ev, user_transcription_event: { user_transcript: e.text } }
    else if (e.ev === 'client_tool_call') msg = { type: e.ev, client_tool_call: { tool_name: e.name, tool_call_id: `tc-${at}`, parameters: e.params || {}, expects_response: e.expects } }
    else if (e.raw) {
      try {
        const m = JSON.parse(e.raw)
        if (m.type === 'agent_response_complete' || m.type === 'tentative_user_transcript') msg = m
      } catch { /* обрізаний запис */ }
    }
    if (msg) out.push({ at, msg, ev: e })
  }
  return { out, audio }
}

function replayWS(messages) {
  return class ReplayWS {
    constructor() {
      this.readyState = 0
      this.ls = {}
      this.timers = []
      setTimeout(() => {
        this.readyState = 1
        this.emit('open', {})
        const meta = { type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: 'replay', agent_output_audio_format: 'pcm_8000', user_input_audio_format: 'pcm_8000' } }
        this.emit('message', { data: JSON.stringify(meta) })
        for (const { at, msg } of messages) this.timers.push(setTimeout(() => { if (this.readyState === 1) this.emit('message', { data: JSON.stringify(msg) }) }, at))
      }, 5)
    }

    addEventListener(type, fn) { (this.ls[type] ||= []).push(fn) }
    emit(type, ev) { for (const fn of this.ls[type] || []) fn(ev) }
    send() {}
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      for (const t of this.timers) clearTimeout(t)
      this.emit('close', { code: 1000, reason: 'closed' })
    }
  }
}

const frame = (type, data = Buffer.alloc(0)) => {
  const h = Buffer.alloc(5)
  h[0] = type.charCodeAt(0)
  h.writeUInt32LE(data.length, 1)
  return Buffer.concat([h, data])
}

// Рушій-підробка (як в agent.test.mjs, але з годинником): грає чергу в реальному часі за годинником, а не за кількістю
// тактів таймера (таймер Node запізнюється — відтворення відставало б від ElevenLabs); що й коли прозвучало — за номерами
// шматків
function fakeEngine(cmd) {
  const sock = net.connect(cmd.sock)
  const st = { q: [], qn: 0, played: 0, marks: [], closed: false, byTag: {}, lastAt: {}, cleared: 0, t0: Date.now(), clock: 0 }
  sock.on('connect', () => sock.write(`${JSON.stringify({ token: cmd.token, call: cmd.call, rate: 8000 })}\n`))
  let buf = Buffer.alloc(0)
  const sendMark = (id) => {
    const m = Buffer.alloc(8)
    m.writeUInt32LE(id, 0)
    m.writeUInt32LE(st.played >>> 0, 4)
    sock.write(frame('M', m))
  }
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    while (buf.length >= 5) {
      const len = buf.readUInt32LE(1)
      if (buf.length < 5 + len) break
      const type = String.fromCharCode(buf[0])
      const data = buf.subarray(5, 5 + len)
      buf = buf.subarray(5 + len)
      if (type === 'A') {
        for (let i = 0; i + 1 < data.length; i += 2) {
          const tag = data.readInt16LE(i)
          const last = st.q[st.q.length - 1]
          if (last && last.tag === tag) last.n++
          else st.q.push({ tag, n: 1 })
          st.qn++
        }
      } else if (type === 'C') {
        const k = Buffer.alloc(8)
        k.writeUInt32LE(st.played >>> 0, 0)
        k.writeUInt32LE(st.qn, 4)
        st.cleared += st.qn
        st.q = []
        st.qn = 0
        st.marks = []
        sock.write(frame('K', k))
      } else if (type === 'M') {
        const id = data.readUInt32LE(0)
        if (st.qn === 0) sendMark(id)
        else st.marks.push({ pos: st.played + st.qn, id })
      }
    }
  })
  st.timer = setInterval(() => {
    const due = Math.floor((Date.now() - st.t0) * 8) // семплів 8 кГц від початку
    const tick = due - st.clock
    st.clock = due
    let left = Math.min(tick, st.qn)
    while (left > 0 && st.q.length) {
      const s = st.q[0]
      const k = Math.min(left, s.n)
      s.n -= k
      left -= k
      st.qn -= k
      st.played += k
      st.byTag[s.tag] = (st.byTag[s.tag] || 0) + k
      st.lastAt[s.tag] = Date.now()
      if (!s.n) st.q.shift()
    }
    while (st.marks.length && st.marks[0].pos <= st.played) sendMark(st.marks.shift().id)
    if (!st.closed) sock.write(frame('A', Buffer.alloc(320)))
  }, 20)
  sock.on('close', () => { st.closed = true; clearInterval(st.timer) })
  sock.on('error', () => {})
  st.close = () => { clearInterval(st.timer); sock.destroy() }
  return st
}

async function replayOne(run) {
  const trace = run.trace || []
  const ti = trace.findIndex((e) => e.ev === 'client_tool_call' && e.name === 'transfer_to_manager')
  if (ti < 0) return { id: run.id, transfer: false }
  const toolT = trace[ti].t
  const lastUser = trace.slice(0, ti).filter((e) => e.ev === 'user_transcript').at(-1)
  const from = run.replayFrom ?? (lastUser ? lastUser.t : Math.max(0, toolT - 8000)) - LEAD_MS
  const { out, audio } = toMessages(trace, from)
  const server = await startAudioServer()
  const ends = []
  const logs = []
  let toolAt = null // коли до шлюзу дійшов перший transfer_to_manager
  const provider = makeElevenLabsProvider({ wsUrl: 'replay://trace', WebSocketImpl: replayWS(out) })
  const startedAt = Date.now()
  const agent = createAgent({
    call: 1, server, provider, clock, limits: { idleSec: 60 },
    connectOpts: { instructions: 'replay', firstMessage: '' },
    onTool: async (name) => {
      if (name === 'transfer_to_manager' && toolAt == null) toolAt = Date.now()
      return { ok: true }
    },
    onEnd: (i) => ends.push({ ...i, wall: Date.now() }),
    log: (m) => logs.push(m),
  })
  const cmd = agent.start()
  const eng = fakeEngine(cmd)
  const lastAt = Math.max(...out.map((x) => x.at), 0)
  const deadline = startedAt + lastAt + 3000
  while (!ends.length && Date.now() < deadline) await sleep(20)
  await sleep(60)
  eng.close()
  agent.stop('replay_end')
  server.close()
  // Що прозвучало: шматки за порядком, текст — пропорційно зіграному
  let heard = ''
  const pieces = [] // {n, from, to, at} — шматок звуку в почутому тексті й коли його дограно
  for (let n = 1; n < audio.length; n++) {
    const a = audio[n]
    const total = a.bytes / 2
    const got = eng.byTag[n] || 0
    if (!got) continue
    const chars = got >= total ? a.chars : a.chars.slice(0, Math.round((a.chars.length * got) / total))
    pieces.push({ n, from: heard.length, to: heard.length + chars.length, at: eng.lastAt[n] })
    heard += chars
  }
  const end = ends[0] || null
  const sum = analyze({ heard, pieces, toolAt, endAt: end?.wall ?? null })
  return {
    id: run.id,
    transfer: true,
    action: end?.action ?? null,
    endReason: end?.reason ?? 'no_end',
    heard,
    phraseCount: sum.phraseCount,
    afterPhrase: sum.afterPhrase,
    dialAfterPhraseMs: sum.dialAfterPhraseMs,
    dialAfterToolMs: sum.dialAfterToolMs,
    toolAfterPhraseMs: sum.toolAfterPhraseMs,
    times: { toolAt, endAt: end?.wall ?? null, phraseEndAt: sum.phraseEndAt, pieces },
    droppedMs: end?.droppedMs ?? 0,
    barged: end?.barged ?? false,
    bargedBefore: end?.bargedBefore ?? null,
    toolAtMs: toolAt ? toolAt - startedAt : null, // від початку програвання
    endAtMs: end ? end.wall - startedAt : null,
    clearedSamples: eng.cleared,
    logs: logs.filter((l) => /перебил|не проиграна|клиент просит/.test(l)),
  }
}

async function main() {
  if (arg('--reanalyze')) {
    const j = JSON.parse(fs.readFileSync(arg('--reanalyze'), 'utf8'))
    for (const r of j.results) {
      if (!r.transfer || !r.times) continue
      const sum = analyze({ heard: r.heard, pieces: r.times.pieces, toolAt: r.times.toolAt, endAt: r.times.endAt })
      Object.assign(r, { phraseCount: sum.phraseCount, afterPhrase: sum.afterPhrase, dialAfterPhraseMs: sum.dialAfterPhraseMs, dialAfterToolMs: sum.dialAfterToolMs, toolAfterPhraseMs: sum.toolAfterPhraseMs })
      r.times.phraseEndAt = sum.phraseEndAt
      process.stdout.write(`${JSON.stringify({ label: j.label, id: r.id, phraseCount: r.phraseCount, afterPhrase: r.afterPhrase.slice(0, 120), dialAfterPhraseMs: r.dialAfterPhraseMs, dialAfterToolMs: r.dialAfterToolMs, toolAfterPhraseMs: r.toolAfterPhraseMs })}\n`)
    }
    if (arg('--out')) fs.writeFileSync(arg('--out'), `${JSON.stringify(j, null, 1)}\n`)
    process.exit(0)
  }
  const label = arg('--label', path.basename(brain))
  const runs = []
  for (const f of String(arg('--trace', '')).split(',').filter(Boolean)) runs.push(...JSON.parse(fs.readFileSync(f, 'utf8')).results)
  const results = []
  for (const run of runs) {
    if (!run.trace) continue
    const r = await replayOne(run)
    results.push(r)
    process.stdout.write(`${JSON.stringify({ label, id: r.id, action: r.action, phraseCount: r.phraseCount, afterPhrase: r.afterPhrase ? r.afterPhrase.slice(0, 120) : '', dialAfterPhraseMs: r.dialAfterPhraseMs, dialAfterToolMs: r.dialAfterToolMs, toolAfterPhraseMs: r.toolAfterPhraseMs, barged: r.barged, bargedBefore: r.bargedBefore, droppedMs: r.droppedMs, transfer: r.transfer })}\n`)
  }
  const out = arg('--out')
  if (out) fs.writeFileSync(out, `${JSON.stringify({ label, brain, at: new Date().toISOString(), results }, null, 1)}\n`)
  process.exit(0)
}

main().catch((e) => {
  process.stdout.write(`ошибка: ${e.stack || e.message}\n`)
  process.exit(1)
})
