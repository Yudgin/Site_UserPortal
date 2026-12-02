// Розшифровка голосової пошти для журналу дзвінків у Telegram-групі (callFeed.js, docs §41). Слово власника
// 2026-12-02: «да, расшифровку тоже делай».
//
// Що в записі. Binotel stats/call-record для дзвінка з disposition VM-SUCCESS віддає mp3 лише з повідомленням
// абонента (без нашого привітання): моно, 8 кГц. Перевірено на чотирьох записах 01.12: 0,7 с тиші, 8 с автовідповіді
// мобільного оператора («Виклик отримано співрозмовником…»), 14 с справжнього повідомлення і 47 с шуму без слів —
// тому ШІ розрізняє «повідомлення» / «автовідповідь» / «порожньо».
//
// Конвеєр — одним викликом step(): посилання Binotel (через спільну чергу запитів) → завантаження → ElevenLabs Scribe v2
// (stt.js) → коротке резюме Claude (структурований JSON). Стан — voicemails/{generalCallID}:
//   pending → done | empty | failed | no-recording.
// Блокування — транзакцією (кілька інстансів, тік щохвилини); невдача → attempts+1 і наступна спроба наступним тіком,
// після MAX_ATTEMPTS — failed. Сам mp3 не зберігаємо: прослухати — з картки клієнта (clientCard.js щоразу бере свіже
// посилання Binotel; посилання АТС живе ~1 год).
import axios from 'axios'
import { randomUUID } from 'node:crypto'
import { transcribeAudio } from './stt.js'

export const VOICEMAILS = 'voicemails'
export const VM_TERMINAL = new Set(['done', 'empty', 'failed', 'no-recording'])
const MAX_ATTEMPTS = 4
const LOCK_MS = 5 * 60000 // довше за найдовший прохід (черга Binotel 20 с + завантаження 60 с + розпізнавання 60 с + резюме 2 × 45 с)
const RECORDING_WAIT_MS = 60 * 60000 // скільки чекати, поки АТС викладе запис
const MAX_BYTES = 15 * 1024 * 1024
const MIN_WORDS = 2 // менше слів — «порожньо», без резюме
const TTL_DAYS = 365
const AI_PRICE = { input: 4, output: 20 } // $/млн токенів, claude-opus-5-5
const nowIso = () => new Date().toISOString()

const AI_SYSTEM = [
  'Ти — помічник сервісного центру RunFerry (прикормочні кораблики для риболовлі: продаж, ремонт, запчастини).',
  'Тобі дають автоматичну розшифровку голосового повідомлення, яке абонент залишив на автовідповідачі компанії.',
  'Розпізнавання буває з помилками, трапляються суржик і російська — відновлюй зміст за контекстом.',
  'Визнач поля:',
  '- kind: "message" — людина сказала щось по суті; "auto" — у записі лише автоматичне повідомлення оператора',
  '  зв\'язку чи чужого автовідповідача (наприклад «абонент не відповідає», «виклик отримано»), людина нічого не сказала;',
  '  "empty" — зрозумілих слів немає.',
  '- gist: для "message" — 1–2 речення українською: хто дзвонить (якщо назвався), чого хоче, деталі (модель кораблика,',
  '  несправність, замовлення, коли зручно передзвонити). Для "auto" і "empty" — порожній рядок.',
  '- next: що зробити сервісу (наприклад «Передзвонити сьогодні до 14:00») або «немає».',
  '- callback: true, якщо людина просить передзвонити або чекає відповіді.',
  'Не вигадуй того, чого немає в повідомленні.',
].join('\n')
const AI_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['message', 'auto', 'empty'] },
    gist: { type: 'string' },
    next: { type: 'string' },
    callback: { type: 'boolean' },
  },
  required: ['kind', 'gist', 'next', 'callback'],
  additionalProperties: false,
}

const words = (t) => String(t || '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
const clip = (t, max) => { const x = String(t ?? '').trim(); return x.length <= max ? x : `${x.slice(0, max - 1).trimEnd()}…` }

// deps: adminDb; getBinotel — () => fn(method, body) | null (черга binotelCalls.js з'являється пізніше за модуль);
// transcribe, anthropic, fetchAudio(url) → Buffer, model, now, log — для тестів.
export function makeVoicemail(deps = {}) {
  const { adminDb } = deps
  const getBinotel = deps.getBinotel || (() => null)
  const transcribe = deps.transcribe || transcribeAudio
  const anthropic = deps.anthropic || null
  const model = deps.model || process.env.CALLS_AI_MODEL || 'claude-opus-5-5'
  const now = deps.now || (() => Date.now())
  const log = deps.log || ((...a) => console.error(...a))
  const fetchAudio = deps.fetchAudio || (async (url) => {
    const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: MAX_BYTES })
    return Buffer.from(r.data)
  })
  const col = () => adminDb.collection(VOICEMAILS)

  // Коротке резюме: {kind, gist, next, callback, model, costUsd} або null (ШІ не налаштований / відмова / збій).
  const summarize = async (text, durationSec) => {
    if (!anthropic) return null
    const t0 = now()
    // Відмова основної моделі → той самий запит на резервній (server-side fallback, режим «default» за категорією).
    const message = await anthropic.beta.messages.create({
      model,
      max_tokens: 4096,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AI_SCHEMA } },
      system: AI_SYSTEM,
      messages: [{ role: 'user', content: `Голосове повідомлення (${Math.round(durationSec || 0)} с):\n"""\n${text}\n"""` }],
    }, { timeout: 45000, maxRetries: 1 })
    if (message.stop_reason === 'refusal') return null
    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let j
    try { j = JSON.parse(raw) } catch { return null }
    const u = message.usage || {}
    return {
      kind: ['message', 'auto', 'empty'].includes(j.kind) ? j.kind : 'message',
      gist: clip(j.gist, 600),
      next: clip(j.next, 300),
      callback: j.callback === true,
      model: message.model || model,
      costUsd: Math.round(((u.input_tokens || 0) * AI_PRICE.input + (u.output_tokens || 0) * AI_PRICE.output) / 1e6 * 10000) / 10000,
      elapsedMs: now() - t0,
    }
  }

  // Захопити документ (створити, якщо немає). → {data, token} | {data} (кінцевий стан або чужий замок).
  const claim = async ({ gcid, phone, at, waitSec, line }) => {
    const ref = col().doc(gcid)
    const token = randomUUID()
    return adminDb.runTransaction(async (tx) => {
      const s = await tx.get(ref)
      const d = s.exists ? s.data() : null
      if (d && VM_TERMINAL.has(d.status)) return { data: d }
      if (d && d.lockUntil && Date.parse(d.lockUntil) > now()) return { data: d }
      const lockUntil = new Date(now() + LOCK_MS).toISOString()
      if (!d) {
        const base = {
          gcid, phone: phone || null, at: at || null, line: line || null, waitSec: Number(waitSec) || 0,
          status: 'pending', attempts: 0, createdAt: nowIso(), expireAt: new Date(now() + TTL_DAYS * 86400000),
        }
        tx.set(ref, { ...base, lockUntil, lockToken: token, updatedAt: nowIso() })
        return { data: base, token }
      }
      tx.set(ref, { lockUntil, lockToken: token }, { merge: true })
      return { data: d, token }
    })
  }

  const save = async (gcid, token, patch) => {
    const ref = col().doc(gcid)
    await adminDb.runTransaction(async (tx) => {
      const s = await tx.get(ref)
      if (s.exists && s.data().lockToken && s.data().lockToken !== token) return // замок перехопили — не затираємо
      tx.set(ref, { ...patch, lockUntil: null, lockToken: null, updatedAt: nowIso() }, { merge: true })
    })
    return (await ref.get()).data()
  }

  // Один прохід для дзвінка з голосовою поштою. recordingStatus — з запису статистики Binotel ('uploaded' = запис є).
  // → документ voicemails/{gcid} (status: pending|done|empty|failed|no-recording). Не кидає.
  const step = async ({ gcid, phone = null, at = null, waitSec = 0, line = null, recordingStatus = '' }) => {
    if (!adminDb || !/^\d{1,20}$/.test(String(gcid || ''))) return null
    gcid = String(gcid)
    let c
    try { c = await claim({ gcid, phone, at, waitSec, line }) } catch (e) { log('voicemail claim:', e?.message || e); return null }
    if (!c.token) return c.data
    const d = c.data
    const attempts = Number(d.attempts) || 0
    try {
      const binotel = getBinotel()
      if (!binotel) return await save(gcid, c.token, { lastError: 'Binotel не налаштований' })
      const ageMs = now() - (Date.parse(at || d.at || '') || now())
      // АТС ще не виклала запис — чекаємо (спроба не рахується); надто довго — запису немає.
      if (recordingStatus !== 'uploaded') {
        if (ageMs > RECORDING_WAIT_MS) return await save(gcid, c.token, { status: 'no-recording', recordingStatus: recordingStatus || null })
        return await save(gcid, c.token, { recordingStatus: recordingStatus || null })
      }
      const rec = await binotel('stats/call-record', { generalCallID: gcid })
      const url = rec?.url || rec?.callRecord?.url || rec?.link
      if (!url) {
        if (ageMs > RECORDING_WAIT_MS) return await save(gcid, c.token, { status: 'no-recording' })
        throw new Error('stats/call-record без посилання')
      }
      const buf = await fetchAudio(url)
      if (!buf?.length) throw new Error('порожній файл запису')
      const stt = await transcribe(buf, { mime: 'audio/mpeg', filename: `${gcid}.mp3`, timeoutMs: 60000 })
      const text = String(stt?.text || '').trim()
      const transcript = {
        text: clip(text, 6000), lang: stt?.lang || null, durationSec: Number(stt?.durationSec) || 0,
        engine: stt?.engine || null, costUsd: Number(stt?.costUsd) || 0, bytes: buf.length,
      }
      if (words(text) < MIN_WORDS) return await save(gcid, c.token, { status: 'empty', transcript, ai: null, lastError: null })
      let ai = null
      try { ai = await summarize(text, transcript.durationSec) } catch (e) { log('voicemail AI:', e?.message || e) }
      const status = ai && ai.kind !== 'message' ? 'empty' : 'done'
      return await save(gcid, c.token, { status, transcript, ai, lastError: null })
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 300)
      log(`voicemail ${gcid}:`, msg)
      const n = attempts + 1
      return save(gcid, c.token, { attempts: n, lastError: msg, ...(n >= MAX_ATTEMPTS ? { status: 'failed' } : {}) })
        .catch((err) => { log('voicemail save:', err?.message || err); return { ...d, attempts: n, lastError: msg } })
    }
  }

  return { step }
}

export default makeVoicemail
