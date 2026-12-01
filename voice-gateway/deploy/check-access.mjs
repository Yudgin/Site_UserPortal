#!/usr/bin/env node
// Проверка шлюза на VPS БЕЗ регистрации линии (можно, пока шлюз работает где-то ещё): токен Google по ключу
// сервисного аккаунта, секреты линии и ElevenLabs, чтение Firestore, файлы агента/фраз/движка, запись в каталог данных.
// Значения секретов не печатает — только «есть / нет», длину и коды ошибок. Запуск от root с правами шлюза:
//   systemd-run --quiet --pipe --wait -p User=voicegw -p EnvironmentFile=/etc/runferry-voice-gateway/voice-gateway.env \
//     -p StateDirectory=runferry-voice-gateway /opt/node/bin/node /opt/runferry-voice-gateway/app/voice-gateway/deploy/check-access.mjs
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { loadConfig } from '../brain/config.mjs'
import { makeTokenSource, accessSecret } from '../brain/gcp.mjs'

const config = loadConfig()
let failed = 0
const ok = (what, note = '') => console.log(`ok    ${what}${note ? ` — ${note}` : ''}`)
const bad = (what, note) => { failed++; console.log(`FAIL  ${what} — ${note}`) }

console.log(`учётные данные Google: ${process.env.GOOGLE_APPLICATION_CREDENTIALS || '(не заданы — метаданные / gcloud)'}`)
const getAccessToken = makeTokenSource()
try {
  await getAccessToken()
  ok('токен Google')
} catch (e) {
  bad('токен Google', e.message)
}

for (const [name, check] of [
  // текст ошибки JSON.parse содержит кусок значения — его не показываем
  [config.lineSecret, (v) => { let j; try { j = JSON.parse(v) } catch { return null } return j?.user && j?.password ? `server ${j.server || '(по умолчанию)'}, логин и пароль есть` : null }],
  [config.ttsSecret, (v) => (v.trim().length >= 20 ? `длина ${v.trim().length}` : null)],
]) {
  if (!name) { bad('секрет линии', 'BINOTEL_LINE_SECRET не задан'); continue }
  try {
    const note = check(await accessSecret({ project: config.gcpProject, name, getAccessToken }))
    if (note) ok(`секрет ${name}`, note)
    else bad(`секрет ${name}`, 'значение не того вида')
  } catch (e) {
    bad(`секрет ${name}`, e.message)
  }
}

try {
  const req = createRequire(new URL('../../server/package.json', import.meta.url))
  const { initializeApp, applicationDefault } = req('firebase-admin/app')
  const { getFirestore } = req('firebase-admin/firestore')
  const db = getFirestore(initializeApp({ credential: applicationDefault(), projectId: config.firebaseProject }))
  const snap = await db.doc('system/binotelRouting').get()
  ok('Firestore (чтение)', `system/binotelRouting ${snap.exists ? 'есть' : 'нет'}`)
} catch (e) {
  bad('Firestore (чтение)', String(e?.code ?? '') + ' ' + String(e?.message || e).split('\n')[0].slice(0, 160))
}

const file = (what, p, mode) => {
  try {
    const st = fs.statSync(p)
    ok(what, `${p}${mode ? ` (права ${(st.mode & 0o777).toString(8)})` : ''}`)
  } catch {
    bad(what, `нет ${p}`)
  }
}
file('движок', config.enginePath)
file('агент ElevenLabs', path.join(config.dataDir, 'ai-elevenlabs.json'), true)
file('приветствие', config.greetingFile)
file('ожидание', config.holdFile)
try {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
  const probe = path.join(config.dataDir, `.check-${process.pid}`)
  fs.writeFileSync(probe, 'x', { mode: 0o600 })
  fs.unlinkSync(probe)
  ok('запись в каталог данных', config.dataDir)
} catch (e) {
  bad('запись в каталог данных', `${config.dataDir}: ${e.code || e.message}`)
}
console.log(failed ? `\nпроблем: ${failed}` : '\nвсё в порядке')
process.exit(failed ? 1 : 0)
