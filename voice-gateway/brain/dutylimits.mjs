// Ліміти термінових з'єднань у неробочий час (записка runferry-briefs/telephony/after-hours-menu-2026-12-02.md, розділ 8):
//   на номер — не більше attemptsPerHour спроб за годину і connectionsPer12h з'єднань за 12 год (вікна ковзні);
//   на чергового — не більше dutyCallsPer12h дзвінків за 12 год і «зайнятий» busyMin хв після з'єднання (шлюз виходить із
//   розмови після REFER і не бачить, коли вона скінчиться).
// Спроба — друга «1» або явне «так» ШІ (не кожен набір). Явна небезпека, про яку клієнт сказав ШІ, ліміт номера обходить
// (рахує flow.mjs), ліміт чергового — ні (тоді шлюз пробує наступного чергового).
//   <dataDir>/duty-limits.json  {v:1, numbers:{<E.164 | hidden>:{attempts:[ms], connections:[ms]}}, duty:{<ключ>:{calls:[ms], busyUntil}}}
// Номери клієнтів тут — ключі (інакше не порахувати), як у callbacks.json: тека 0700, файл 0600, запис атомарний (тимчасовий
// файл поруч + rename), старше 12 год прибирається при кожному записі. Без dataDir (тести) — у пам'яті.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensurePrivateDir, FILE_MODE } from './storage.mjs'
import { strictPhone } from './callbacks.mjs'

export const LIMITS_FILE = 'duty-limits.json'
const HOUR = 3600000
const KEEP_MS = 12 * HOUR

// Ключ номера: E.164, інакше — спільний кошик «hidden» (прихований / іноземний / без номера)
export const numberKey = (n) => strictPhone(n) || 'hidden'

export function makeDutyLimits({ dataDir = null, attemptsPerHour = 2, connectionsPer12h = 1, dutyCallsPer12h = 6, busyMin = 10, now = Date.now, log = () => {} } = {}) {
  const file = dataDir ? path.join(dataDir, LIMITS_FILE) : null
  let mem = { numbers: {}, duty: {} }

  const clean = (j) => {
    const t = now()
    const fresh = (list, ms) => (Array.isArray(list) ? list.map(Number).filter((x) => Number.isFinite(x) && t - x < ms) : [])
    const numbers = {}
    for (const [k, v] of Object.entries(j?.numbers && typeof j.numbers === 'object' ? j.numbers : {})) {
      const e = { attempts: fresh(v?.attempts, HOUR), connections: fresh(v?.connections, KEEP_MS) }
      if (e.attempts.length || e.connections.length) numbers[k] = e
    }
    const duty = {}
    for (const [k, v] of Object.entries(j?.duty && typeof j.duty === 'object' ? j.duty : {})) {
      const e = { calls: fresh(v?.calls, KEEP_MS), ...(Number(v?.busyUntil) > t ? { busyUntil: Number(v.busyUntil) } : {}) }
      if (e.calls.length || e.busyUntil) duty[k] = e
    }
    return { numbers, duty }
  }

  function read() {
    if (!file) return clean(JSON.parse(JSON.stringify(mem)))
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (e) {
      if (e.code !== 'ENOENT') log(`лимиты дежурного: не прочитан ${LIMITS_FILE}: ${e.code || e.message}`)
      return clean({})
    }
    try {
      return clean(JSON.parse(raw))
    } catch {
      log(`лимиты дежурного: ${LIMITS_FILE} не JSON — начинаю с пустого`)
      return clean({})
    }
  }

  function write(all) {
    if (!file) {
      mem = JSON.parse(JSON.stringify(all))
      return
    }
    ensurePrivateDir(dataDir)
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tmp, `${JSON.stringify({ v: 1, ...all }, null, 1)}\n`, { mode: FILE_MODE })
      fs.renameSync(tmp, file)
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch { /* не створився */ }
      throw e
    }
    try { fs.chmodSync(file, FILE_MODE) } catch { /* уже немає */ }
  }

  const lim = (v) => (Number(v) > 0 ? Number(v) : Infinity)

  const store = {
    // Чи можна запропонувати / виконати з'єднання цьому номеру: {ok, why: attempts_hour | connection_12h}
    numberCheck(n) {
      const e = read().numbers[numberKey(n)]
      if ((e?.attempts.length || 0) >= lim(attemptsPerHour)) return { ok: false, why: 'attempts_hour' }
      if ((e?.connections.length || 0) >= lim(connectionsPer12h)) return { ok: false, why: 'connection_12h' }
      return { ok: true, why: null }
    },
    noteAttempt(n) {
      const all = read()
      const k = numberKey(n)
      const e = all.numbers[k] || { attempts: [], connections: [] }
      e.attempts.push(now())
      all.numbers[k] = e
      write(all)
      return e.attempts.length
    },
    noteConnection(n) {
      const all = read()
      const k = numberKey(n)
      const e = all.numbers[k] || { attempts: [], connections: [] }
      e.connections.push(now())
      all.numbers[k] = e
      write(all)
      return e.connections.length
    },
    // Черговий: {ok, why: busy | calls_12h}
    dutyCheck(key) {
      if (!key) return { ok: false, why: 'no_key' }
      const e = read().duty[key]
      if (Number(e?.busyUntil) > now()) return { ok: false, why: 'busy' }
      if ((e?.calls.length || 0) >= lim(dutyCallsPer12h)) return { ok: false, why: 'calls_12h' }
      return { ok: true, why: null }
    },
    noteDutyCall(key) {
      if (!key) return 0
      const all = read()
      const e = all.duty[key] || { calls: [] }
      e.calls.push(now())
      all.duty[key] = e
      write(all)
      return e.calls.length
    },
    // Після з'єднання: черговий зайнятий busyMin хв (або до untilMs)
    setDutyBusy(key, untilMs = null) {
      if (!key) return false
      const all = read()
      const e = all.duty[key] || { calls: [] }
      e.busyUntil = Number(untilMs) || now() + Math.max(0, Number(busyMin) || 0) * 60000
      all.duty[key] = e
      write(all)
      return true
    },
    get(n) {
      return read().numbers[numberKey(n)] || null
    },
    file,
  }
  return store
}

export default makeDutyLimits
