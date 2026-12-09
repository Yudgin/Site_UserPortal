// Перемикачі шлюзу з порталу (застосунок настільного телефону власника, сесія «Приложение для Yealink T88W Pro»):
// документ Firestore system/voiceGateway, поле switches — {forwardToMobile, afterHoursMenu, ownerDnd}. Поле є — важливіше
// за env; поля немає — працює env, як раніше. Шлюз підписаний на документ (onSnapshot) і бере значення з наступного
// дзвінка: режим фіксується на початку дзвінка (applySwitches → окрема копія config для сценарію).
//
// Пише документ портал (server/deskPhone.js: switches, updatedAt, updatedBy, журнал switchLog). Шлюз пише лише
// readsSwitches (які перемикачі він справді виконує з поточними налаштуваннями) і gatewayAt — при старті, а при
// виході — readsSwitches: [] (відкат на версію без перемикачів чи зупинка не лишають «робочий» перемикач у застосунку).
//
//   forwardToMobile: true — переводити клієнта на мобільний власника (VG_MANAGER_MOBILE), false — на настільну лінію
//     (VG_MANAGER_DESK, 906). Лише коли задані обидва й вони в одній групі VG_MANAGERS (перезвони — спільні).
//   afterHoursMenu: 'off' | 'test' | 'on' — як VG_AFTER_HOURS_MENU (вимкнено / лише тестовим номерам / всім). Лише коли
//     нічне меню підготовлене з env на старті (записи, розклад чергових VG_DUTY): перемикач не вмикає неготове меню.
//   ownerDnd: true — «Не турбувати»: шлюз не набирає жоден номер групи власника (група VG_MANAGER): ШІ не пропонує
//     з'єднання, записує питання й передзвін; уночі черговий із групи власника не набирається.
import { createRequire } from 'node:module'
import { managerGroupOf } from './callbacks.mjs'

export const SWITCH_KEYS = ['forwardToMobile', 'afterHoursMenu', 'ownerDnd']
export const SWITCHES_DOC = 'system/voiceGateway'
const MENU_VALUES = ['off', 'test', 'on']

// Лише відомі ключі з правильними типами; решта (і сміття) — як «поля немає»
export function parseSwitches(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  if (typeof s.forwardToMobile === 'boolean') out.forwardToMobile = s.forwardToMobile
  if (MENU_VALUES.includes(s.afterHoursMenu)) out.afterHoursMenu = s.afterHoursMenu
  if (typeof s.ownerDnd === 'boolean') out.ownerDnd = s.ownerDnd
  return out
}

// Які перемикачі шлюз виконує з цими налаштуваннями (після setupAfterHours: config.afterHoursMenu — уже «готове меню»)
export function supportedSwitches(config) {
  const out = []
  const desk = config.managerDeskUri
  const mobile = config.managerMobileUri
  if (desk && mobile) {
    const gd = managerGroupOf(desk, config.managers)
    if (gd && gd === managerGroupOf(mobile, config.managers)) out.push('forwardToMobile')
  }
  if (config.afterHoursMenu && (config.duty || []).length) out.push('afterHoursMenu')
  if (config.managerUri) out.push('ownerDnd')
  return out
}

// Причини, чому перемикач не виконується (рядок стану на старті); порожньо — усе виконується
export function switchesProblems(config) {
  const p = []
  const desk = config.managerDeskUri
  const mobile = config.managerMobileUri
  if (!desk || !mobile) p.push('forwardToMobile — нужны VG_MANAGER_DESK и VG_MANAGER_MOBILE')
  else {
    const gd = managerGroupOf(desk, config.managers)
    if (!gd || gd !== managerGroupOf(mobile, config.managers)) p.push('forwardToMobile — VG_MANAGER_DESK и VG_MANAGER_MOBILE должны быть одной группой в VG_MANAGERS (например 906=0500000002)')
  }
  if (!config.afterHoursMenu) p.push('afterHoursMenu — ночное меню не подготовлено из env (VG_AFTER_HOURS_MENU)')
  else if (!(config.duty || []).length) p.push('afterHoursMenu — нет расписания дежурных (VG_DUTY)')
  return p
}

// Налаштування одного дзвінка: config або його копія з перемикачами; switchesUsed — що саме застосовано (у журнал)
export function applySwitches(config, switches, supported = []) {
  const sw = parseSwitches(switches)
  const used = {}
  let c = config
  const set = (k, v) => {
    if (c === config) c = { ...config }
    c[k] = v
  }
  if (supported.includes('forwardToMobile') && 'forwardToMobile' in sw) {
    set('managerUri', sw.forwardToMobile ? config.managerMobileUri : config.managerDeskUri)
    used.forwardToMobile = sw.forwardToMobile
  }
  if (supported.includes('afterHoursMenu') && 'afterHoursMenu' in sw) {
    set('afterHoursMenu', sw.afterHoursMenu === 'on' ? true : sw.afterHoursMenu === 'test' ? 'test' : false)
    used.afterHoursMenu = sw.afterHoursMenu
  }
  if (supported.includes('ownerDnd') && 'ownerDnd' in sw) {
    set('ownerDnd', sw.ownerDnd)
    used.ownerDnd = sw.ownerDnd
  }
  if (Object.keys(used).length) set('switchesUsed', used)
  return c
}

export const describeSwitches = (s) => SWITCH_KEYS.filter((k) => k in (s || {})).map((k) => `${k}=${s[k]}`).join(', ')

function openFirestore(projectId) {
  const req = createRequire(new URL('../../server/package.json', import.meta.url))
  const { initializeApp, applicationDefault, getApps } = req('firebase-admin/app')
  const { getFirestore } = req('firebase-admin/firestore')
  const app = getApps()[0] || initializeApp({ credential: applicationDefault(), projectId })
  return getFirestore(app)
}

// Підписка на system/voiceGateway. Документа немає / подписка впала — діють останні відомі значення (на старті — env);
// після обриву підписуємося знову: retryMs, далі вдвічі довше, до 10 хв (перший знімок — знову retryMs). updatedBy у
// журнал — лише до «:» (джерело, без пошти).
export function makeSwitchesWatcher({ db = null, projectId = 'droidmaps-runferry', supported = [], log = () => {}, now = () => new Date(), retryMs = 30000, setTimer = setTimeout, clearTimer = clearTimeout, docPath = SWITCHES_DOC } = {}) {
  let current = {}
  let unsub = null
  let stopped = false
  let retry = null
  let seen = false
  let ref = null
  let fails = 0
  const later = (why) => {
    if (stopped) return
    const ms = Math.min(retryMs * 2 ** fails, 600000)
    fails++
    log(`переключатели: ${why} — действуют последние значения, переподписка через ${Math.round(ms / 1000)} с`)
    retry = setTimer(() => { retry = null; subscribe() }, ms)
  }
  const getRef = () => (ref = ref || (db || openFirestore(projectId)).doc(docPath))
  const source = (v) => (typeof v === 'string' ? v.split(':')[0].replace(/[^\w.-]/g, '').slice(0, 30) : '')
  const subscribe = () => {
    if (stopped) return
    try {
      unsub = getRef().onSnapshot((snap) => {
        fails = 0
        const next = parseSwitches(snap.exists ? snap.get('switches') : null)
        const changed = JSON.stringify(next) !== JSON.stringify(current)
        current = next
        if (changed || !seen) {
          const by = snap.exists ? source(snap.get('updatedBy')) : ''
          log(`переключатели: ${describeSwitches(next) || 'не заданы — как в env'}${by ? ` (изменил ${by}${snap.get('updatedAt') ? `, ${String(snap.get('updatedAt')).slice(0, 19)}` : ''})` : ''}`)
        }
        seen = true
      }, (e) => {
        unsub = null
        later(`подписка оборвалась (${e?.code ?? ''} ${String(e?.message || e).split('\n')[0].slice(0, 120)})`)
      })
    } catch (e) {
      later(`подписка не открылась (${String(e?.message || e).split('\n')[0].slice(0, 120)})`)
    }
  }
  const mark = (reads) => Promise.resolve()
    .then(() => getRef().set({ readsSwitches: reads, gatewayAt: now().toISOString() }, { merge: true }))
  return {
    supported,
    current: () => current,
    // Спершу підписка (значення потрібні з першого дзвінка), потім — readsSwitches
    async start() {
      subscribe()
      try {
        await mark(supported)
      } catch (e) {
        log(`переключатели: не записал readsSwitches (${String(e?.message || e).slice(0, 120)}) — приложение покажет «ждёт обновления шлюза»`)
      }
    },
    // При виході: відписатися і зняти readsSwitches (не довше, ніж дасть gateway.mjs)
    async stop() {
      stopped = true
      if (retry) clearTimer(retry)
      try { unsub?.() } catch { /* уже відписано */ }
      unsub = null
      try {
        await mark([])
      } catch (e) {
        log(`переключатели: не снял readsSwitches при выходе (${String(e?.message || e).slice(0, 120)})`)
      }
    },
  }
}
