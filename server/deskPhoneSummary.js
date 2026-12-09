// Резюме ШІ розмови власника (лінія 906 → настільний телефон) для кнопки «Створити заявку на ремонт» застосунку
// runferry-deskphone (deskPhone.js, docs §42). Розмову записує Binotel; запис з'являється через 10–60 с після кінця.
//
// forPhone({phone, atMs}) — знайти в Binotel (history-by-external-number) найсвіжішу розмову цього номера з людиною
// (не з ботом 901), що почалась не раніше ніж за 6 год до atMs (або від зараз), → запис (stats/call-record) →
// розшифровка (stt.js, стерео: канал = сторона) → Claude (JSON: суть, скарга для заявки, модель, далі). Кеш —
// callSummaries/{generalCallID}: status pending | done | empty | failed. Повторний запит на ту саму розмову —
// з кешу; паралельний — бачить замок і отримує «pending». Не кидає винятків.
// Вартість: розпізнавання $0,22/год на канал (2 канали) + Claude ≈ $0,01 на розмову.
import axios from 'axios'
import { randomUUID } from 'node:crypto'
import { normPhone } from './phone.js'
import { transcribeAudio } from './stt.js'
import { classifyCall, normalizeFeedSettings } from './callFeed.js'

export const SUMMARIES = 'callSummaries'
const WINDOW_MS = 6 * 3600000 // розмова не старша за стільки від atMs
const RECORDING_WAIT_MS = 2 * 3600000 // скільки чекати, поки АТС викладе запис
const MIN_TALK_SEC = 8
const LOCK_MS = 4 * 60000
const MAX_BYTES = 40 * 1024 * 1024
const MAX_ATTEMPTS = 3
const AI_PRICE = { input: 4, output: 20 } // $/млн токенів, claude-opus-5-5
const strv = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [])
const clip = (t, max) => { const x = strv(t).trim(); return x.length <= max ? x : `${x.slice(0, max - 1).trimEnd()}…` }
const nowIso = () => new Date().toISOString()

export const AI_SYSTEM = [
  'Ти — помічник сервісного центру RunFerry (прикормочні кораблики для риболовлі: продаж, ремонт, запчастини).',
  'Тобі дають автоматичну розшифровку телефонної розмови власника сервісу з клієнтом. Мітки «Сторона 1» і «Сторона 2»',
  'розставлені за каналами запису й можуть бути переплутані — хто клієнт, визначай за змістом.',
  'Розпізнавання буває з помилками, трапляються суржик і російська — відновлюй зміст за контекстом.',
  'Поверни поля (усе українською, лише з того, що прозвучало, без вигадок):',
  '- gist: 1–3 речення — про що розмова і що з\'ясували.',
  '- complaint: несправність кораблика словами клієнта для заявки на ремонт (що не працює, коли, за яких умов) —',
  '  1–3 речення; якщо розмова не про несправність — порожній рядок.',
  '- boat: модель кораблика, якщо названа (Solo V2, Камарад, Optima…), інакше порожній рядок.',
  '- next: що домовились / що зробити сервісу, або «немає».',
  '- repair: true, якщо йдеться про ремонт або відправку кораблика в сервіс.',
].join('\n')
const AI_SCHEMA = {
  type: 'object',
  properties: {
    gist: { type: 'string' }, complaint: { type: 'string' }, boat: { type: 'string' }, next: { type: 'string' }, repair: { type: 'boolean' },
  },
  required: ['gist', 'complaint', 'boat', 'next', 'repair'],
  additionalProperties: false,
}

// Записи Binotel → розмова з людиною, найсвіжіша, у вікні. rec → {rec, kind} | null.
export function pickConversation(calls, { atMs = null, nowMs = Date.now(), s = normalizeFeedSettings(null), lines = ['906'] } = {}) {
  const ref = atMs || nowMs
  const list = asList(calls).filter((c) => /^\d{1,20}$/.test(strv(c?.generalCallID)))
    .map((rec) => ({ rec, k: classifyCall(rec, s), startMs: num(rec.startTime) * 1000 }))
    .filter(({ k, startMs }) => startMs >= ref - WINDOW_MS && startMs <= nowMs + 60000 && k.billSec >= MIN_TALK_SEC)
    .filter(({ k }) => (k.direction === 'in' && k.kind === 'answered' && (!lines.length || lines.includes(strv(k.by?.internal))))
      || (k.direction === 'out' && k.kind === 'talk' && (!lines.length || lines.includes(k.internal))))
    .sort((a, b) => b.startMs - a.startMs)
  return list[0] || null
}

// deps: adminDb, getBinotel() → fn | null, transcribe, anthropic, model, fetchAudio(url) → Buffer, now, log, lines.
export function makeDeskSummary(deps = {}) {
  const { adminDb } = deps
  const getBinotel = deps.getBinotel || (() => null)
  const transcribe = deps.transcribe || transcribeAudio
  const anthropic = deps.anthropic || null
  const model = deps.model || process.env.CALLS_AI_MODEL || 'claude-opus-5-5'
  const now = deps.now || (() => Date.now())
  const log = deps.log || ((...a) => console.error(...a))
  const lines = deps.lines || ['906']
  const loadFeedSettings = deps.loadFeedSettings || (async () => normalizeFeedSettings(null))
  const fetchAudio = deps.fetchAudio || (async (url) => {
    const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: MAX_BYTES })
    return Buffer.from(r.data)
  })
  const col = () => adminDb.collection(SUMMARIES)
  const view = (d) => ({
    status: d.status, gcid: d.gcid || null, at: d.at || null, durationSec: d.durationSec || null,
    gist: d.ai?.gist || null, complaint: d.ai?.complaint || null, boat: d.ai?.boat || null, next: d.ai?.next || null,
    repair: d.ai?.repair === true, error: d.status === 'failed' ? 'Не вдалося підготувати резюме' : null,
  })

  const summarize = async (dialog, durationSec) => {
    if (!anthropic) return null
    const message = await anthropic.beta.messages.create({
      model,
      max_tokens: 4096,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AI_SCHEMA } },
      system: AI_SYSTEM,
      messages: [{ role: 'user', content: `Розмова (${Math.round(durationSec || 0)} с):\n"""\n${dialog}\n"""` }],
    }, { timeout: 60000, maxRetries: 1 })
    if (message.stop_reason === 'refusal') return null
    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let j
    try { j = JSON.parse(raw) } catch { return null }
    const u = message.usage || {}
    return {
      gist: clip(j.gist, 700), complaint: clip(j.complaint, 1500), boat: clip(j.boat, 80), next: clip(j.next, 400), repair: j.repair === true,
      model: message.model || model,
      costUsd: Math.round(((u.input_tokens || 0) * AI_PRICE.input + (u.output_tokens || 0) * AI_PRICE.output) / 1e6 * 10000) / 10000,
    }
  }

  const dialogOf = (stt) => {
    const words = Array.isArray(stt?.words) ? stt.words.filter((w) => w && w.type !== 'spacing') : []
    if (!words.length) return strv(stt?.text)
    const turns = []
    for (const w of words.slice().sort((a, b) => num(a.start) - num(b.start))) {
      const who = num(w.channel_index) === 0 ? 'Сторона 1' : 'Сторона 2'
      const last = turns[turns.length - 1]
      if (last && last.who === who) last.text += ` ${strv(w.text)}`
      else turns.push({ who, text: strv(w.text) })
    }
    return turns.map((t) => `${t.who}: ${t.text.replace(/\s+([,.!?…:;])/g, '$1').trim()}`).join('\n')
  }

  // → {status: 'off'|'none'|'pending'|'done'|'empty'|'failed', …}
  const forPhone = async ({ phone, atMs = null, force = false } = {}) => {
    const e164 = normPhone(strv(phone))
    if (!adminDb || !/^\+380\d{9}$/.test(e164)) return { status: 'none', reason: 'bad-phone' }
    const binotel = getBinotel()
    if (!binotel) return { status: 'off', reason: 'no-binotel' }
    let calls
    try {
      const r = await binotel('stats/history-by-external-number', { externalNumbers: [`0${e164.slice(4)}`] }, { priority: 1 })
      calls = asList(r?.callDetails)
    } catch (e) {
      log('deskSummary history:', e?.message || e)
      return { status: 'failed', reason: 'binotel' }
    }
    const s = await loadFeedSettings().catch(() => normalizeFeedSettings(null))
    const nowMs = now()
    const hit = pickConversation(calls, { atMs, nowMs, s, lines })
    if (!hit) return { status: 'none', reason: 'no-conversation' }
    const gcid = strv(hit.rec.generalCallID)
    const ref = col().doc(gcid)
    const at = new Date(hit.startMs).toISOString()
    // Захоплення (кілька інстансів, повторні натискання).
    const token = randomUUID()
    const claim = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      const d = snap.exists ? snap.data() : null
      if (d && ['done', 'empty'].includes(d.status) && !force) return { data: d }
      if (d && d.status === 'failed' && num(d.attempts) >= MAX_ATTEMPTS && !force) return { data: d }
      if (d && d.lockUntil && Date.parse(d.lockUntil) > nowMs) return { data: { ...d, status: 'pending' } }
      tx.set(ref, {
        gcid, phone: e164, at, line: lines[0] || null, billSec: hit.k.billSec, status: 'pending',
        lockUntil: new Date(nowMs + LOCK_MS).toISOString(), lockToken: token, updatedAt: nowIso(),
        ...(d ? {} : { createdAt: nowIso(), attempts: 0, expireAt: new Date(nowMs + 365 * 86400000) }),
      }, { merge: true })
      return { data: d, token }
    })
    if (!claim.token) return view(claim.data)
    const save = async (patch) => {
      await adminDb.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        if (snap.exists && snap.data().lockToken && snap.data().lockToken !== token) return
        tx.set(ref, { ...patch, lockUntil: null, lockToken: null, updatedAt: nowIso() }, { merge: true })
      })
      return view({ gcid, at, ...(claim.data || {}), ...patch })
    }
    try {
      if (strv(hit.rec.recordingStatus) !== 'uploaded') {
        if (nowMs - hit.startMs > RECORDING_WAIT_MS) return await save({ status: 'failed', lastError: 'no-recording', attempts: MAX_ATTEMPTS })
        return await save({ status: 'pending', lastError: 'recording-not-ready' })
      }
      const rec = await binotel('stats/call-record', { generalCallID: gcid }, { priority: 1 })
      const url = rec?.url || rec?.callRecord?.url || rec?.link
      if (!url) return await save({ status: 'pending', lastError: 'no-record-url' })
      const buf = await fetchAudio(url)
      if (!buf?.length) throw new Error('порожній файл запису')
      const stt = await transcribe(buf, { mime: 'audio/mpeg', filename: `${gcid}.mp3`, multiChannel: true, timeoutMs: 120000 })
      const dialog = dialogOf(stt)
      const durationSec = num(stt?.durationSec)
      if (dialog.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length < 4) {
        return await save({ status: 'empty', durationSec, transcript: { text: clip(dialog, 8000), engine: stt?.engine || null, costUsd: num(stt?.costUsd) } })
      }
      let ai = null
      try { ai = await summarize(dialog, durationSec) } catch (e) { log('deskSummary AI:', e?.message || e) }
      if (!ai) return await save({ status: 'failed', attempts: num(claim.data?.attempts) + 1, lastError: 'ai', durationSec, transcript: { text: clip(dialog, 8000), engine: stt?.engine || null, costUsd: num(stt?.costUsd) } })
      return await save({ status: 'done', durationSec, ai, lastError: null, transcript: { text: clip(dialog, 8000), engine: stt?.engine || null, costUsd: num(stt?.costUsd) } })
    } catch (e) {
      const msg = clip(strv(e?.message || e), 300)
      log(`deskSummary ${gcid}:`, msg)
      const attempts = num(claim.data?.attempts) + 1
      return save({ status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', attempts, lastError: msg }).catch(() => ({ status: 'failed' }))
    }
  }

  return { forPhone }
}

export default makeDeskSummary
