// Картка клієнта в порталі: /client/380XXXXXXXXX (ClientCardPage). Бажання власника 2026-12-02: «надо ссылку на
// клиента тоже в сообщении давать. Чтобы я мог кликнуть и увидеть более расширенную информацию». Посилання —
// у кожному повідомленні журналу дзвінків у Telegram-групі (callFeed.js). Опис — docs/service-requirements.md §41.
//
//   POST /api/clients/card {phone}        → усе про номер: заявки, покупки, профіль, дзвінки з Binotel (хто відповів,
//                                           тривалість, шлях, резюме ШІ-бота / дзвінка із застосунку, розшифровка
//                                           голосової пошти, підсумок оператора), підсумки оператора без дзвінка.
//   GET  /api/clients/recording/:gcid     → mp3 запису розмови: щоразу свіже посилання Binotel (stats/call-record живе
//                                           ~1 год), файл не зберігаємо.
// Доступ — власник і оператор дзвінків (як журнал /calls): verifyFirebaseStaff(['owner','operator']).
// Запити до Binotel — через спільну чергу binotelCalls.js з пріоритетом 1 (людина чекає на сторінці).
import axios from 'axios'
import { normPhone } from './phone.js'
import { verifyFirebaseStaff } from './adminAuth.js'
import { makeClientLookup } from './clientLookup.js'
import { rateLimit } from './rateLimit.js'
import { STAGE_UK, STATUS_UK, DEFAULT_ROUTING } from './binotelWebhook.js'
import {
  classifyCall, outcomeLine, pathText, internalLabel, lineLabel, ICON, formatSummary, normalizeFeedSettings,
  clientInfo, phoneShown, vmSilent,
} from './callFeed.js'
import { VOICEMAILS } from './voicemail.js'

const CARD_ROLES = ['owner', 'operator']
const CALLS_MAX = 150 // останніх дзвінків у картці
const AI_CARDS_MAX = 60 // скільки розмов з ботом підтягувати з резюме
const REQUESTS_WITH_CALLS = 10 // з кількох найсвіжіших заявок брати дзвінки із застосунку
const NOTE_WINDOW_MS = 3 * 3600000 // підсумок оператора — до дзвінка, що почався не раніше ніж за 3 год
const APP_MATCH_MS = 180000 // дзвінок із застосунку ↔ запис Binotel (друге плече ext2ext має інший generalCallID)
const BINOTEL_BUDGET_MS = 15000
const BOAT_ORDER_UK = {
  lead: 'Лід', confirmed: 'Підтверджено', assembly: 'Збірка', ready: 'Готово до відправки', shipped: 'Відправлено',
  delivered: 'Доставлено', done: 'Завершено', cancelled: 'Скасовано',
}

const strv = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [])
const plainObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const msOf = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : Date.parse(strv(v)) || 0)
const isoOf = (v) => { const ms = msOf(v); return ms ? new Date(ms).toISOString() : null }
const LATE = Symbol('late')
const withBudget = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(LATE), ms)
  p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(null) })
})

// Чиста функція: дані зібрані → картка. calls === null — Binotel не відповів (дзвінків у картці немає, callsLoaded false).
// aiCards: {gcid: callEvents/ai-<gcid>}; appCalls: [{generalCallID, startedAt, summary, serviceRequestId, employeeName,
// durationSec}]; voicemails: [voicemails/{gcid}]; results: [callResults].
export function buildCard({ e164, lookup = null, calls = null, results = [], voicemails = [], aiCards = {}, appCalls = [], s, siteUrl = 'https://my.runferry.com', nowMs = Date.now() }) {
  const client = clientInfo({ phone: e164, lookup, siteUrl, nowMs, cfg: DEFAULT_ROUTING })
  const reqs = (lookup?.requests || []).filter(Boolean)
    .sort((a, b) => msOf(b.createdAt) - msOf(a.createdAt))
    .map((r) => ({
      id: r.id, number: strv(r?.onec?.number).replace(/^0+/, '') || null,
      status: r.status || null, statusUk: STATUS_UK[r.status] || r.status || '',
      stage: r.stage || null, stageUk: STAGE_UK[r.stage] || '',
      boat: strv(r.boat) || null, complaint: strv(r.complaint) || null,
      clientName: strv(r.clientName) || null, createdAt: isoOf(r.createdAt), updatedAt: isoOf(r.updatedAt || r.statusChangedAt),
      waybill: strv(r.waybillNumber) || null, returnTtn: strv(r.returnTtn) || null,
    }))
  const orders = (lookup?.orders || []).filter(Boolean)
    .sort((a, b) => (msOf(b.soldAt) || msOf(b.createdAt)) - (msOf(a.soldAt) || msOf(a.createdAt)))
    .map((o) => ({
      id: o.id, status: o.status || null, statusUk: BOAT_ORDER_UK[o.status] || o.status || '',
      total: num(o.total) || null, soldAt: isoOf(o.soldAt), createdAt: isoOf(o.createdAt),
      serial: strv(o.serialNumber) || null, clientName: strv(o.clientName) || null,
    }))
  const p = lookup?.profile || null
  const profile = p ? {
    name: strv(p.name) || null, email: strv(p.email) || null, google: Array.isArray(p.authUids) && p.authUids.length > 0,
    boats: Array.isArray(p.boatIds) ? p.boatIds.length : 0, chats: Array.isArray(p.sessionIds) ? p.sessionIds.length : 0,
    updatedAt: isoOf(p.updatedAt),
  } : null

  const list = Array.isArray(calls)
    ? calls.filter((c) => /^\d{1,20}$/.test(strv(c?.generalCallID)) && classifyCall(c, s).kind !== 'skip')
      .sort((a, b) => num(b.startTime) - num(a.startTime))
    : []
  const vmBy = new Map((voicemails || []).filter(Boolean).map((v) => [strv(v.gcid), v]))
  // Підсумки оператора — до найближчого дзвінка, що почався раніше (≤ 3 год); кожен підсумок і кожен дзвінок — раз.
  const notes = new Map()
  const loose = []
  const res = [...(results || [])].filter((r) => r && strv(r.resultText).trim())
    .sort((a, b) => msOf(b.createdAt) - msOf(a.createdAt))
  for (const r of res) {
    const t = msOf(r.createdAt)
    const c = list.find((x) => num(x.startTime) * 1000 <= t && t - num(x.startTime) * 1000 <= NOTE_WINDOW_MS && !notes.has(strv(x.generalCallID)))
    if (c) notes.set(strv(c.generalCallID), strv(r.resultText).trim())
    else loose.push({ at: t ? new Date(t).toISOString() : null, text: strv(r.resultText).trim(), by: strv(r.operatorName || r.by) || null })
  }
  const usedApp = new Set()
  const appFor = (rec, k) => {
    if (k.direction !== 'out') return null
    const g = strv(rec.generalCallID)
    let a = appCalls.find((x) => strv(x.generalCallID) === g)
    if (!a && /^Звонок\s/i.test(strv(rec.internalNumber).trim())) {
      const t = num(rec.startTime) * 1000
      a = appCalls.find((x) => !usedApp.has(x) && Math.abs(msOf(x.startedAt) - t) <= APP_MATCH_MS)
    }
    if (a) usedApp.add(a)
    return a || null
  }
  const items = list.slice(0, CALLS_MAX).map((rec) => {
    const gcid = strv(rec.generalCallID)
    let k = classifyCall(rec, s)
    const vm = vmBy.get(gcid) || null
    if (k.kind === 'voicemail' && vmSilent(vm)) k = { ...k, kind: 'voicemail-empty' }
    const ai = aiCards[gcid] || null
    const app = appFor(rec, k)
    const line = normPhone(strv(plainObj(rec.pbxNumberData).number))
    return {
      gcid, at: new Date(num(rec.startTime) * 1000).toISOString(), direction: k.direction, kind: app ? 'app' : k.kind,
      icon: app ? (num(app.durationSec) > 0 ? '✅' : '❌') : ICON[k.kind] || '📞',
      outcome: app ? (num(app.durationSec) > 0 ? `Дзвінок із застосунку — розмова ${Math.round(num(app.durationSec))} с` : 'Дзвінок із застосунку — не відбувся') : outcomeLine(k, s),
      path: k.direction === 'in' && k.kind !== 'bot' ? pathText(k, s) : '',
      who: k.direction === 'out' ? (app ? strv(app.employeeName) : internalLabel(k.internal, k.employee, s)) || 'співробітник' : '',
      line: lineLabel(line, s) || null,
      billSec: k.billSec, waitSec: k.waitSec,
      recording: strv(rec.recordingStatus) === 'uploaded',
      summary: ai?.summary ? formatSummary(strv(ai.summary)) : strv(app?.summary) || null,
      callback: ai?.summary ? /Далі:\s*Передзвонити/i.test(strv(ai.summary)) : vm?.status === 'done' ? vm?.ai?.callback === true : false,
      voicemail: vm ? {
        status: vm.status || null, text: strv(vm.transcript?.text) || null, durationSec: num(vm.transcript?.durationSec) || null,
        gist: strv(vm.ai?.gist) || null, next: strv(vm.ai?.next) || null, kind: vm.ai?.kind || null,
      } : null,
      note: notes.get(gcid) || null,
      requestId: strv(ai?.serviceRequestId) || strv(app?.serviceRequestId) || null,
    }
  })
  return {
    phone: e164, shown: phoneShown(e164), name: client.name || null, line: client.line || null, icon: client.icon,
    profile, requests: reqs, orders, calls: items, callsLoaded: Array.isArray(calls), totalCalls: list.length,
    firstCallAt: list.length ? new Date(num(list[list.length - 1].startTime) * 1000).toISOString() : null,
    notes: loose,
  }
}

// deps: adminDb, siteUrl, getBinotel() → fn | null, loadFeedSettings() → налаштування журналу (підписи номерів),
// lookupClient, verify (для тестів), fetchStream(url) → {stream, headers}.
export function registerClientCard(app, deps = {}) {
  const { adminDb } = deps
  const siteUrl = String(deps.siteUrl || 'https://my.runferry.com').replace(/\/+$/, '')
  const getBinotel = deps.getBinotel || (() => null)
  const loadFeedSettings = deps.loadFeedSettings || (async () => normalizeFeedSettings(null))
  const lookupClient = deps.lookupClient || (adminDb ? makeClientLookup(adminDb) : null)
  const verify = deps.verify || ((req) => verifyFirebaseStaff(req, CARD_ROLES))
  const now = deps.now || (() => Date.now())
  const log = deps.log || ((...a) => console.error(...a))
  const fetchStream = deps.fetchStream || (async (url) => {
    const r = await axios.get(url, { responseType: 'stream', timeout: 60000 })
    return { stream: r.data, headers: r.headers || {} }
  })

  const getDocs = async (refs) => (await Promise.all(refs.map((r) => r.get().catch(() => null))))
    .filter((x) => x && x.exists).map((x) => ({ id: x.id, ...x.data() }))

  const loadCard = async (e164) => {
    const s = await loadFeedSettings().catch(() => normalizeFeedSettings(null))
    const binotel = getBinotel()
    const national = `0${e164.slice(4)}`
    const binP = binotel
      ? withBudget(binotel('stats/history-by-external-number', { externalNumbers: [national] }, { priority: 1 }), BINOTEL_BUDGET_MS)
      : Promise.resolve(null)
    const [lookup, bin, results, voicemails] = await Promise.all([
      lookupClient ? lookupClient(e164).catch((e) => { log('clientCard lookup:', e?.message || e); return null }) : null,
      binP.catch(() => null),
      adminDb.collection('callResults').where('phone', '==', e164).limit(200).get()
        .then((q) => q.docs.map((d) => d.data())).catch(() => []),
      adminDb.collection(VOICEMAILS).where('phone', '==', e164).limit(200).get()
        .then((q) => q.docs.map((d) => d.data())).catch(() => []),
    ])
    const calls = bin && bin !== LATE ? asList(bin.callDetails) : null
    // Резюме розмов з ботом — для найсвіжіших розмов з ботом.
    const botGcids = (calls || []).filter((c) => classifyCall(c, s).kind === 'bot')
      .sort((a, b) => num(b.startTime) - num(a.startTime)).slice(0, AI_CARDS_MAX).map((c) => strv(c.generalCallID))
    const aiDocs = await getDocs(botGcids.map((g) => adminDb.collection('callEvents').doc(`ai-${g}`)))
    const aiCards = Object.fromEntries(aiDocs.map((d) => [d.id.replace(/^ai-/, ''), d]))
    // Дзвінки із застосунку — із заявок клієнта (serviceRequests/{id}/calls, provider binotel).
    const reqIds = (lookup?.requests || []).filter(Boolean).sort((a, b) => msOf(b.createdAt) - msOf(a.createdAt))
      .slice(0, REQUESTS_WITH_CALLS).map((r) => r.id)
    const appCalls = (await Promise.all(reqIds.map((id) => adminDb.collection('serviceRequests').doc(String(id)).collection('calls').limit(30).get()
      .then((q) => q.docs.map((d) => ({ id: d.id, ...d.data() }))).catch(() => []))))
      .flat().filter((x) => x.provider === 'binotel' || /^binotel-/.test(x.id))
      .map((x) => ({
        generalCallID: strv(x.generalCallID), startedAt: x.startedAt || x.createdAt || null, summary: strv(x.summary?.text) || null,
        serviceRequestId: strv(x.serviceRequestId) || null, employeeName: strv(x.employeeName) || null, durationSec: num(x.durationSec),
      }))
    return buildCard({ e164, lookup, calls, results, voicemails, aiCards, appCalls, s, siteUrl, nowMs: now() })
  }

  if (app) {
    const limiter = rateLimit({ name: 'client-card', windowMs: 60000, max: 60 })
    app.post('/api/clients/card', limiter, async (req, res) => {
      const who = await verify(req)
      if (!who) return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Доступ лише для власника або оператора дзвінків' } })
      const e164 = normPhone(strv(req.body?.phone))
      if (!e164) return res.status(400).json({ success: false, error: { code: 'BAD_PHONE', message: 'Невірний номер телефону' } })
      try {
        res.json({ success: true, data: await loadCard(e164) })
      } catch (e) {
        log('clientCard:', e?.message || e)
        res.status(500).json({ success: false, error: { code: 'CLIENT_CARD', message: 'Не вдалося зібрати картку клієнта' } })
      }
    })
    const recLimiter = rateLimit({ name: 'client-rec', windowMs: 60000, max: 30 })
    app.get('/api/clients/recording/:gcid', recLimiter, async (req, res) => {
      const who = await verify(req)
      if (!who) return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Доступ лише для власника або оператора дзвінків' } })
      const gcid = strv(req.params.gcid)
      if (!/^\d{1,20}$/.test(gcid)) return res.status(400).json({ success: false, error: { code: 'BAD_ID', message: 'Невірний ідентифікатор дзвінка' } })
      const binotel = getBinotel()
      if (!binotel) return res.status(503).json({ success: false, error: { code: 'NO_PBX', message: 'АТС не налаштована' } })
      let url = ''
      try {
        const r = await binotel('stats/call-record', { generalCallID: gcid }, { priority: 1 })
        url = strv(r?.url || r?.callRecord?.url || r?.link)
      } catch (e) {
        log(`clientCard recording ${gcid}:`, e?.message || e)
      }
      if (!url) return res.status(404).json({ success: false, error: { code: 'NO_RECORDING', message: 'АТС не віддала запис цього дзвінка' } })
      try {
        const { stream, headers } = await fetchStream(url)
        res.set({ 'Content-Type': strv(headers['content-type']) || 'audio/mpeg', 'Cache-Control': 'private, no-store' })
        if (headers['content-length']) res.set('Content-Length', strv(headers['content-length']))
        stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.end() })
        stream.pipe(res)
      } catch (e) {
        log(`clientCard recording ${gcid} download:`, e?.message || e)
        res.status(502).json({ success: false, error: { code: 'DOWNLOAD', message: 'Не вдалося завантажити запис' } })
      }
    })
  }
  return { loadCard }
}

export default registerClientCard
