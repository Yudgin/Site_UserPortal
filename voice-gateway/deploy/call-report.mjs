// Разбор звонка шлюза на VPS (последний или по gcid): отметки времени, итог, ИИ, расшифровка, Firestore.
// Номер клиента маскируется; текст реплик — только для тестовых номеров (VG_ALLOWED_CALLERS), у клиентов — лишь счёт.
// Запуск на VPS (от root, с правами и окружением шлюза):
//   systemd-run --quiet --pipe --wait -p User=voicegw -p EnvironmentFile=/etc/runferry-voice-gateway/voice-gateway.env \
//     /opt/node/bin/node /opt/runferry-voice-gateway/app/voice-gateway/deploy/call-report.mjs [gcid]
// Пауза до первого слова ИИ — отметка aiSpoke (мс от входящего); голос в обе стороны — по журналу движка не видно,
// для этого — заголовки пакетов (tcpdump) на портах шлюза.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const { loadConfig } = await import(new URL('../brain/config.mjs', import.meta.url))
const config = loadConfig()
const want = process.argv[2] || null
const digits = (s) => String(s ?? '').replace(/\D/g, '')
const mask = (s) => String(s ?? '').replace(/(\+?380|0)(\d{5})\d{4}/g, '$1$2XXXX')

const files = fs.readdirSync(config.dataDir).filter((f) => /^calls-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-2)
const entries = []
for (const f of files) {
  for (const line of fs.readFileSync(path.join(config.dataDir, f), 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { entries.push(JSON.parse(line)) } catch { /* битая строка */ }
  }
}
const e = want ? entries.find((x) => String(x.gcid) === want) : entries.at(-1)
if (!e) { console.log('звонков в журнале нет'); process.exit(0) }
const nd = digits(e.number)
const isTest = nd.length >= 9 && config.allowedCallers.some((t) => digits(t).endsWith(nd.replace(/^0/, '')))

const t = e.t || {}
const ms = (k) => (t[k] == null ? '—' : `${t[k]} мс`)
const d = (a, b) => (t[a] != null && t[b] != null ? `${t[b] - t[a]} мс` : '—')
console.log(`звонок gcid ${e.gcid ?? '—'}, ${e.startedAt ?? ''}, номер ${isTest ? e.number : mask(e.number)}${isTest ? ' (тестовый)' : ''}`)
console.log(`итог: ${e.outcome}${e.reason ? ` (${e.reason})` : ''}; вид ${e.kind}; длительность ${t.end != null ? `${(t.end / 1000).toFixed(1)} с` : '—'}`)
console.log(`отметки от входящего: answer ${ms('answer')}, route ${ms('route')}, lookupDone ${ms('lookupDone')}, ai ${ms('ai')}, aiStart ${ms('aiStart')}, aiSpoke ${ms('aiSpoke')}`)
console.log(`ПАУЗА: ответ → «ИИ на линии» ${d('answer', 'aiStart')}; ответ → первый звук ИИ ${d('answer', 'aiSpoke')}`)
if (e.ai) {
  const a = e.ai
  console.log(`ИИ: вид ${a.kind ?? '—'}, ошибка ${a.error ?? 'нет'}, переводов ${a.transfers ?? 0}, сессий ${(a.sessions || []).length}`)
  for (const s of a.sessions || []) {
    console.log(`  сессия: ${s.provider ?? ''} ${s.model ?? ''}, реплик ${s.turns ?? '—'}, ${s.durationMs != null ? `${(s.durationMs / 1000).toFixed(1)} с` : ''}, конец ${s.end?.reason ?? s.endReason ?? '—'}${s.end?.action ? `/${s.end.action}` : ''}${s.costUsd != null ? `, ≈$${Number(s.costUsd).toFixed(3)}` : ''}${s.cost != null ? `, кредитов ${s.cost}` : ''}`)
    // фраза соединения один раз (agent.mjs TRANSFER_GATE): речь модели после неё, которую клиент не услышал
    if (s.end?.droppedMs || s.end?.muted) console.log(`    после фразы соединения не проиграно: ${((s.end.droppedMs || 0) / 1000).toFixed(1)} с звука, реплик ${s.end.muted || 0}`)
    // перебивание (agent.mjs): barged — фразу уже принятого перевода / прощание, bargedBefore — фразу до вызова инструмента
    const sec = (v) => `${(Number(v) / 1000).toFixed(1)} с`
    const bb = s.end?.bargedBefore
    if (s.end?.barged && !bb) console.log(`    клиент перебил ${s.end.action === 'transfer' ? 'фразу соединения после вызова — соединено' : 'прощание — разговор завершён'}${s.end.bargeMs != null ? ` через ${sec(s.end.bargeMs)}` : ''}`)
    if (bb) {
      // how (с 11.12 вечера): after_repeat | at_call | barged_again; раньше — repeated true/false
      const how = bb.how || (bb.repeated ? 'after_repeat' : 'at_call')
      const what = {
        after_repeat: 'модель повторила фразу, набор — сразу после повтора',
        at_call: 'по вызову соединено сразу, без новой речи модели',
        barged_again: 'клиент перебил и повтор фразы после вызова — соединено сразу',
      }[how] || how
      console.log(`    клиент перебил фразу соединения до вызова${bb.count > 1 ? ` (${bb.count} раза)` : ''}: ${what}; набор через ${sec(bb.ms)} после первого перебивания`)
    }
    if (s.end?.noText) console.log('    у звука модели нет текста (alignment) — фраза соединения не распознана, перевод как до 11.12')
    const xt = (s.toolCalls || []).filter((c) => c.name === 'transfer_to_manager')
    if (xt.length) console.log(`    transfer_to_manager: ${xt.map((c) => `${(c.at / 1000).toFixed(1)} с${c.ignored ? ` (${c.ignored})` : ''}`).join(', ')}; конец сессии ${s.end?.at != null ? `${(s.end.at / 1000).toFixed(1)} с` : '—'}`)
  }
  if (a.note) console.log(`  вопрос записан: тема ${a.note.topic ?? '—'}, срочно ${a.note.urgent ?? '—'}, перезвон ${a.note.callback ?? '—'}`)
  if (a.transferReason) console.log(`  тема перед соединением (reason): тема инструмента ${a.transferReason.topic ?? '—'}, ${a.transferReason.chars} симв.`)
  if (a.transcriptFile) {
    try {
      const tr = JSON.parse(fs.readFileSync(a.transcriptFile, 'utf8'))
      const turns = tr.turns || (tr.sessions || []).flatMap((x) => x.turns || [])
      const cl = turns.filter((x) => x.speaker === 'client')
      const ai = turns.filter((x) => x.speaker === 'ai')
      console.log(`  расшифровка: реплик клиента ${cl.length}, ИИ ${ai.length}`)
      if (isTest) for (const x of turns) console.log(`    [${Number(x.start ?? 0).toFixed(1)} с] ${x.speaker === 'client' ? 'КЛИЕНТ' : 'ИИ    '}: ${x.text}`)
      else console.log(`    длины реплик клиента (символов): ${cl.map((x) => String(x.text || '').length).join(', ') || '—'}`)
    } catch (err) {
      console.log(`  расшифровка не прочитана: ${err.code || err.message}`)
    }
  }
}
if (config.aiSave === 'firestore' && e.gcid) {
  try {
    const req = createRequire(new URL('../../server/package.json', import.meta.url))
    const { initializeApp, applicationDefault } = req('firebase-admin/app')
    const { getFirestore } = req('firebase-admin/firestore')
    const db = getFirestore(initializeApp({ credential: applicationDefault(), projectId: config.firebaseProject }))
    const callId = `ai-${String(e.gcid).replace(/[^0-9A-Za-z_-]/g, '')}`
    const ev = await db.doc(`callEvents/${callId}`).get()
    console.log(`Firestore: callEvents/${callId} ${ev.exists ? `есть (lastType ${ev.get('lastType') ?? '—'}, at ${ev.get('at') ?? '—'})` : 'НЕТ'}`)
    if (e.serviceRequestId) {
      const c = await db.doc(`serviceRequests/${e.serviceRequestId}/calls/${callId}`).get()
      console.log(`Firestore: serviceRequests/${e.serviceRequestId}/calls/${callId} ${c.exists ? 'есть' : 'НЕТ'}`)
    } else console.log('Firestore: заявки у звонка нет — в заявку не пишется (это ожидаемо)')
  } catch (err) {
    console.log(`Firestore: ошибка чтения ${err.code ?? ''} ${String(err.message || err).split('\n')[0].slice(0, 120)}`)
  }
}
process.exit(0)
