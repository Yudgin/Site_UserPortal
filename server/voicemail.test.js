import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeVoicemail, VM_TERMINAL } from './voicemail.js'

// Firestore у пам'яті: collection(..).doc(id).get/set(merge) + runTransaction (без ізоляції).
function memDb(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]))
  const docRef = (path) => ({
    id: path.split('/').pop(),
    get: async () => ({ exists: store.has(path), data: () => (store.has(path) ? structuredClone(store.get(path)) : undefined) }),
    set: async (v, opts) => { store.set(path, opts?.merge ? { ...(store.get(path) || {}), ...structuredClone(v) } : structuredClone(v)) },
  })
  return {
    store,
    collection: (name) => ({ doc: (id) => docRef(`${name}/${id}`) }),
    runTransaction: async (fn) => fn({ get: (ref) => ref.get(), set: (ref, v, opts) => ref.set(v, opts) }),
  }
}

const NOW = Date.parse('2026-12-02T12:00:00Z')
const AT = '2026-12-02T11:58:00Z'
const MSG = 'Вітаю! Вчора домовлялися, що сьогодні мене наберуть о другій. Я замовляв Solo V2. Буду чекати дзвінка.'

// Підробки зовнішніх сервісів; лічильники викликів — для перевірок.
const setup = ({ db = memDb(), text = MSG, sttFail = null, ai = { kind: 'message', gist: 'Чекає дзвінка щодо Solo V2.', next: 'Передзвонити о 14:00', callback: true }, refusal = false, url = 'https://pbx.example/rec.mp3', now = NOW } = {}) => {
  const calls = { binotel: [], fetch: [], stt: [], ai: [] }
  const vm = makeVoicemail({
    adminDb: db,
    now: () => now,
    log: () => {},
    getBinotel: () => async (method, body) => { calls.binotel.push({ method, body }); return { status: 'success', ...(url ? { url } : {}) } },
    fetchAudio: async (u) => { calls.fetch.push(u); return Buffer.from('mp3-bytes') },
    transcribe: async (buf, opts) => {
      calls.stt.push(opts)
      if (sttFail) throw new Error(sttFail)
      return { text, lang: 'uk', durationSec: 13.6, engine: 'elevenlabs/scribe_v2', costUsd: 0.0008 }
    },
    anthropic: {
      beta: {
        messages: {
          create: async (req) => {
            calls.ai.push(req)
            if (refusal) return { stop_reason: 'refusal', content: [] }
            return { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(ai) }], usage: { input_tokens: 500, output_tokens: 120 } }
          },
        },
      },
    },
  })
  return { vm, db, calls }
}

test('голосова пошта: повідомлення → розшифровка і резюме, запит до Claude зі структурованою відповіддю', async () => {
  const { vm, db, calls } = setup()
  const d = await vm.step({ gcid: '7031895346', phone: '+380661112233', at: AT, waitSec: 24, line: '+380679278039', recordingStatus: 'uploaded' })
  assert.equal(d.status, 'done')
  assert.equal(d.transcript.text, MSG)
  assert.equal(d.transcript.durationSec, 13.6)
  assert.deepEqual({ kind: d.ai.kind, gist: d.ai.gist, next: d.ai.next, callback: d.ai.callback }, { kind: 'message', gist: 'Чекає дзвінка щодо Solo V2.', next: 'Передзвонити о 14:00', callback: true })
  assert.equal(d.ai.costUsd, 0.0044) // 500 × $4 + 120 × $20 за млн
  assert.deepEqual(calls.binotel, [{ method: 'stats/call-record', body: { generalCallID: '7031895346' } }])
  assert.equal(calls.stt[0].mime, 'audio/mpeg')
  const req = calls.ai[0]
  assert.equal(req.model, 'claude-opus-5-5')
  assert.equal(req.output_config.effort, 'low')
  assert.equal(req.output_config.format.type, 'json_schema')
  assert.deepEqual(req.output_config.format.schema.required, ['kind', 'gist', 'next', 'callback'])
  assert.equal(req.fallbacks, 'default')
  assert.match(req.messages[0].content, /Solo V2/)
  // у базі — номер, лінія, без замка
  const saved = db.store.get('voicemails/7031895346')
  assert.equal(saved.phone, '+380661112233')
  assert.equal(saved.lockUntil, null)
  // кінцевий стан: повторний виклик нічого не робить
  const again = await vm.step({ gcid: '7031895346', recordingStatus: 'uploaded' })
  assert.equal(again.status, 'done')
  assert.equal(calls.binotel.length, 1)
  assert.equal(calls.ai.length, 1)
})

test('голосова пошта: тиша і автовідповідь оператора — «порожньо»; без слів Claude не кличемо', async () => {
  const silent = setup({ text: '' })
  const a = await silent.vm.step({ gcid: '7032054675', at: AT, recordingStatus: 'uploaded' })
  assert.equal(a.status, 'empty')
  assert.equal(a.ai, null)
  assert.equal(silent.calls.ai.length, 0)

  const auto = setup({ text: 'Виклик отримано співрозмовником. Дзвонять…', ai: { kind: 'auto', gist: '', next: 'немає', callback: false } })
  const b = await auto.vm.step({ gcid: '7032040019', at: AT, recordingStatus: 'uploaded' })
  assert.equal(b.status, 'empty')
  assert.equal(b.ai.kind, 'auto')
})

test('голосова пошта: запис ще не викладено — чекаємо без спроби; за годину — «запису немає»', async () => {
  const { vm, calls } = setup()
  const d = await vm.step({ gcid: '7033450059', at: AT, recordingStatus: '' })
  assert.equal(d.status, 'pending')
  assert.equal(d.attempts, 0)
  assert.equal(calls.binotel.length, 0)
  const late = setup({ now: NOW + 70 * 60000 })
  const e = await late.vm.step({ gcid: '7033450059', at: AT, recordingStatus: '' })
  assert.equal(e.status, 'no-recording')
  assert.ok(VM_TERMINAL.has(e.status))
})

test('голосова пошта: збій розпізнавання — повтор наступним тіком, після 4 спроб — failed', async () => {
  const db = memDb()
  for (let i = 1; i <= 4; i++) {
    const { vm } = setup({ db, sttFail: 'ElevenLabs HTTP 503' })
    const d = await vm.step({ gcid: '7031000001', at: AT, recordingStatus: 'uploaded' })
    assert.equal(d.attempts, i)
    assert.equal(d.lastError, 'ElevenLabs HTTP 503')
    assert.equal(d.status, i < 4 ? 'pending' : 'failed')
  }
})

test('голосова пошта: чужий замок — нічого не робимо; відмова Claude — лише розшифровка', async () => {
  const db = memDb({ 'voicemails/7031000002': { gcid: '7031000002', status: 'pending', attempts: 0, lockUntil: new Date(NOW + 60000).toISOString(), lockToken: 'other' } })
  const busy = setup({ db })
  const d = await busy.vm.step({ gcid: '7031000002', at: AT, recordingStatus: 'uploaded' })
  assert.equal(d.status, 'pending')
  assert.equal(busy.calls.binotel.length, 0)

  const refused = setup({ refusal: true })
  const r = await refused.vm.step({ gcid: '7031000003', at: AT, recordingStatus: 'uploaded' })
  assert.equal(r.status, 'done')
  assert.equal(r.ai, null)
  assert.equal(r.transcript.text, MSG)
})

test('голосова пошта: невірний ідентифікатор і без бази — null', async () => {
  const { vm } = setup()
  assert.equal(await vm.step({ gcid: 'abc' }), null)
  assert.equal(await makeVoicemail({}).step({ gcid: '1' }), null)
})
