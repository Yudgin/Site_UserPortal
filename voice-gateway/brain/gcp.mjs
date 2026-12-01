// Доступ до Google Cloud без SDK: токен доступу і Secret Manager через REST. Звідки токен (за порядком):
//   1) ключ сервісного акаунта з GOOGLE_APPLICATION_CREDENTIALS (VPS поза GCP): JWT RS256 → oauth2.googleapis.com/token;
//   2) метадані ВМ GCE;
//   3) `gcloud auth application-default print-access-token` (Mac).
// Значення секретів, токени й ключ ніде не логуємо — лише назви і коди помилок.
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'

const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token'
// Адресу обміну беремо свою, а не token_uri з файлу ключа: підмінений файл не відправить підписаний JWT кудись іще
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

const execText = (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (e, stdout) => {
    if (e) reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${e.code ?? e.signal ?? 'failed'}`))
    else resolve(String(stdout).trim())
  })
})

const b64url = (s) => Buffer.from(s).toString('base64url')

// Ключ сервісного акаунта (JSON із консолі / API). Помилка — без вмісту файлу (там приватний ключ).
export function readServiceAccountKey(file, readFile = fs.readFileSync) {
  let key
  try {
    key = JSON.parse(readFile(file, 'utf8'))
  } catch (e) {
    throw new Error(`ключ сервисного аккаунта ${file}: ${e.code || 'не JSON'}`)
  }
  if (key?.type !== 'service_account' || !key.client_email || !key.private_key) {
    throw new Error(`ключ сервисного аккаунта ${file}: нужен JSON type=service_account с client_email и private_key`)
  }
  return key
}

// Обмін підписаного JWT на токен доступу (OAuth 2.0 JWT bearer, RFC 7523).
export async function serviceAccountToken({ key, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 }) {
  const iat = Math.floor(now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(key.private_key_id ? { kid: key.private_key_id } : {}) }))
  const claims = b64url(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 }))
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), key.private_key).toString('base64url')
  const r = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!r.ok) throw new Error(`токен сервисного аккаунта: HTTP ${r.status}`)
  const j = await r.json()
  if (!j?.access_token) throw new Error('токен сервисного аккаунта: пустой ответ')
  return { token: j.access_token, expiresIn: Number(j.expires_in || 3600) }
}

// Кешуємо токен до закінчення строку (з запасом 2 хв), щоб не смикати Google / gcloud на кожен секрет.
export function makeTokenSource({ fetchImpl = globalThis.fetch, exec = execText, now = Date.now, env = process.env, readFile = fs.readFileSync } = {}) {
  let cached = null
  const keep = (token, expiresInSec, source) => {
    cached = { token, until: now() + Math.max(60, expiresInSec - 120) * 1000, source }
    return token
  }
  return async function getAccessToken() {
    if (cached && cached.until > now()) return cached.token
    const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS
    if (keyFile) {
      // Задано явно — лише цей шлях: помилка ключа має бути видна, а не тихо підмінена gcloud власника
      const { token, expiresIn } = await serviceAccountToken({ key: readServiceAccountKey(keyFile, readFile), fetchImpl, now })
      return keep(token, expiresIn, 'service_account')
    }
    try {
      const r = await fetchImpl(METADATA_TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(1000) })
      if (r.ok) {
        const j = await r.json()
        if (j?.access_token) return keep(j.access_token, Number(j.expires_in || 300), 'metadata')
      }
    } catch { /* не GCE — далі gcloud */ }
    const token = await exec('gcloud', ['auth', 'application-default', 'print-access-token'], 20000)
    if (!token) throw new Error('gcloud: порожній токен (потрібен gcloud auth application-default login)')
    return keep(token, 42 * 60, 'gcloud')
  }
}

// Остання (або задана) версія секрету як рядок UTF-8.
export async function accessSecret({ project, name, version = 'latest', getAccessToken, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const token = await getAccessToken()
  const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}:access`
  const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`Secret Manager ${name}: HTTP ${r.status}`)
  const j = await r.json()
  const data = j?.payload?.data
  if (!data) throw new Error(`Secret Manager ${name}: порожнє значення`)
  return Buffer.from(data, 'base64').toString('utf8')
}
