// Куди повернутися після входу: посилання з Telegram (картка клієнта /client/380…, заявка) відкриваються й тоді,
// коли в цьому браузері ще не увійшли — після входу людина потрапляє на ту саму сторінку, а не на головну.
// Лише внутрішні шляхи порталу (без «//» і схем), не сторінки входу.
const KEY = 'runferry.returnTo'

const safe = (p: string | null | undefined): string | null => {
  if (!p || !p.startsWith('/') || p.startsWith('//') || p.includes('\\')) return null
  if (/^\/(login|register)(\/|\?|$)/.test(p) || p === '/') return null
  return p
}

export const rememberReturnTo = (path: string): void => {
  const p = safe(path)
  if (!p) return
  try { sessionStorage.setItem(KEY, p) } catch { /* приватний режим — без повернення */ }
}

export const peekReturnTo = (): string | null => {
  try { return safe(sessionStorage.getItem(KEY)) } catch { return null }
}

export const takeReturnTo = (): string | null => {
  const p = peekReturnTo()
  try { sessionStorage.removeItem(KEY) } catch { /* немає сховища */ }
  return p
}

// Сторінку вже відкрито після входу — повертатися більше нікуди.
export const clearReturnToIf = (path: string): void => {
  if (peekReturnTo() === path) {
    try { sessionStorage.removeItem(KEY) } catch { /* немає сховища */ }
  }
}
