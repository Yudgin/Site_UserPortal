#!/usr/bin/env node
// Журнал настільного телефона (deskPhones/{mac} і calls) — ЛИШЕ ЧИТАННЯ, для перевірки на телефоні (заявка «Испытаниям»).
// Креди — ADC (gcloud auth application-default login), проєкт droidmaps-runferry.
//
//   node scripts/deskphone-calls.mjs                 # телефони і 10 останніх дзвінків кожного
//   node scripts/deskphone-calls.mjs 30              # 30 останніх
//   node scripts/deskphone-calls.mjs 10 --since 2026-12-15T14:00:00Z
//   node scripts/deskphone-calls.mjs 10 --full       # номери повністю (типово — останні 4 цифри)
//
// Для кожного дзвінка: події з часом надходження на сервер (мс), сирий $remote і $call_id від телефона, хто це за базою,
// чи переведено від бота (via 901). Токен телефона тут не з'являється.
import { initializeApp, applicationDefault } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'

const args = process.argv.slice(2)
const limit = Number(args.find((a) => /^\d+$/.test(a)) || 10)
const full = args.includes('--full')
const sinceArg = args[args.indexOf('--since') + 1]
const since = args.includes('--since') && sinceArg ? new Date(sinceArg).toISOString() : null
const db = getFirestore(initializeApp({ credential: applicationDefault(), projectId: process.env.FIREBASE_PROJECT_ID || 'droidmaps-runferry' }))
const mask = (v) => {
  const s = String(v ?? '')
  if (full) return s
  return s.replace(/\d{5,}/g, (d) => `…${d.slice(-4)}`)
}
const t = (iso) => (iso ? String(iso).replace('T', ' ').replace('Z', '') : '—')

const phones = await db.collection('deskPhones').get()
if (phones.empty) console.log('Телефонів ще немає (жоден не надсилав подій).')
for (const p of phones.docs) {
  const d = p.data()
  console.log(`\n=== ${p.id} ${d.model || ''} ${d.firmware || ''} · остання подія ${d.lastEvent || '—'} ${t(d.lastSeenAt)} · DND ${d.dnd === true ? 'увімк.' : 'вимк.'}`)
  if (d.lastRaw) console.log(`    сира остання подія: ${mask(JSON.stringify(d.lastRaw))}`)
  let q = p.ref.collection('calls')
  if (since) q = q.where('startedAt', '>=', since)
  const calls = (await q.get()).docs.map((x) => x.data()).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit)
  for (const c of calls) {
    const who = c.client?.name ? `${c.client.name}${c.client.requestNo ? ` №${c.client.requestNo}` : ''}` : c.clientLoaded ? 'не з бази' : 'ще шукаю'
    console.log(`\n  ${c.direction === 'out' ? '→' : '←'} ${mask(c.phone || c.raw || c.internal || '?')}${c.via ? ` (перевів ${c.via})` : ''} · ${who} · ${c.state}/${c.outcome || '—'}`)
    console.log(`    почався ${t(c.startedAt)} · відповідь ${t(c.answeredAt)} · кінець ${t(c.endedAt)}`)
    if (c.raw) console.log(`    сире: remote=${mask(c.raw.remote)} cid=${mask(c.raw.cid)} display=${mask(c.raw.display)} local=${mask(c.raw.local)}`)
    for (const e of c.events || []) console.log(`      ${t(e.at)}  ${e.e}`)
  }
}
process.exit(0)
