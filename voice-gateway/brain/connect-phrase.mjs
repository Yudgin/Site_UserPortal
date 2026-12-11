// Фраза з'єднання в тексті звуку моделі (вирівнювання ElevenLabs, alignment.chars): чи модель уже сказала клієнтові, що
// з'єднує його з людиною. Потрібно TRANSFER_GATE (agent.mjs): після виклику transfer_to_manager фразу не повторювати, набір
// починати, щойно її дограно (рішення власника 2026-12-11).
//
// Текст ділимо на речення (. ! ? …), голосові теги ([slow]) прибираємо. Рівень речення:
//   2 — фраза з'єднання: дія з'єднання від першої особи — «з'єдную», «з'єднаю», «перемикаю», «переводжу вас», «передаю
//       ваш дзвінок», «спробую з'єднати», «очікуйте з'єднання» (і рос., англ., нім.), або «залишайтеся … на лінії» разом
//       із тим, з ким з'єднують («…— з'єдную з оператором», «…— спробую з'єднати»);
//   1 — лише «залишайтеся на лінії» / «не кладіть слухавку» без мети на кшталт «я перевірю…»;
//   0 — решта. Зокрема пропозиція й умова («можу з'єднати», «якщо хочете — з'єднаю», «скажіть, і я з'єднаю»,
//       «з'єдную … лише тоді, коли…»), питання («З'єднати вас?»), невдача («з'єднати не вдалося»), передзвін, перемикання
//       мови («перемикаю на українську»), «з'єднання» й «перемикач» без дії.
// Рівень 2 шлюз рахує й через відповіді (фраза «нещодавно», перебивання фрази до виклику), рівень 1 — лише в тій самій
// відповіді, що й виклик. Хибна фраза гірша за пропущену: фраза з'єднання тоді не звучить зовсім, а пропущена означає
// лише повтор чи до 3 с очікування — тож за сумніву речення фразою не вважаємо. Таблиця випадків — connect-phrase.test.mjs.
const A = "['’ʼ`‘´]?" // апостроф будь-який або без нього
const NL = '(?<!\\p{L})' // перед словом — не літера
const NR = '(?!\\p{L})' // після слова — не літера
const word = (s) => `${NL}(?:${s})${NR}`
const any = (parts) => new RegExp(parts.join('|'), 'u')

// Дія з'єднання від першої особи (зараз)
const ACT = any([
  word(`з${A}[єе]дн(?:ую|аю|уємо|аємо)`),
  word('перемика(?:ю|ємо)|переключа(?:ю|ємо|ем)|переводжу|перевожу|переведу'),
  word('передаю(?: ваш)? (?:дзвінок|виклик|звонок)'),
  word(`спробую з${A}[єе]днати`),
  `${NL}(?:очікуйте|чекайте|зачекайте|триває|йде|іде)${NR}[^.!?…]{0,24}${NL}з${A}[єе]днанн[яі]${NR}`,
  word(`з${A}[єе]днання (?:триває|встановлюється)`),
  word('соедин(?:яю|ю|яем|им)|ожидайте соединения|ид[её]т соединение'),
  word('connecting you|transferring you|putting you through'),
  word("(?:i'?ll|i will|i'?m|i am|let me|now)\\s+(?:connect|transfer|put)(?:ing)?\\s+you"),
  word('verbinde (?:sie|dich)|stelle (?:sie|dich) durch|leite (?:sie|dich|ihren anruf) weiter'),
])
// «Залишайтеся на лінії» та подібне
const HOLD = any([
  `${NL}(?:залишайтес[яь]|лишайтес[яь]|зачекайте|почекайте|оставайтесь|оставайтеся|подождите)${NR}[^.!?…]{0,40}${NL}на (?:лінії|зв${A}язку|линии|связи)${NR}`,
  word('не кладіть (?:слухавку|трубку)|не кладите трубку'),
  word("stay on the line|hold the line|please hold|stay on hold|don'?t hang up"),
  word('bleiben sie (?:bitte )?(?:dran|am apparat|in der leitung)|legen sie nicht auf'),
])
// З ким з'єднують — тоді «залишайтеся на лінії» вже фраза з'єднання
const TARGET = any([`з${A}[єе]дн|оператор|менеджер|чергов|фахів|майстр|спеціаліст|колег|соедин|дежурн|operator|manager|agent|specialist|colleague|mitarbeiter|kollege|verbind`])
// Мета утримання — не з'єднання («залишайтеся на лінії, я перевірю заявку»)
const HOLD_FOR = any([`${NL}(?:перевір|подивл|уточн|знайд|пошук|шука|переглян|провер|посмотр|найд|check|look|find|prüf|schau|such)`])
// Пропозиція, умова, обмеження, невдача, передзвін, мова — речення не фраза з'єднання
const NOT = any([
  word('можу|можемо|можна|можете|могли|міг|могла|якщо|коли|лише|тільки|скажіть|хочете|бажаєте|чи|спершу|спочатку|на жаль|не вдалося|не вийшло|не можу|не зможу|не можемо'),
  `${NL}(?:передзвон|перезвон|мов[уиіо]|українськ|англійськ|російськ|німецьк|язык|английск|русск|украинск)`,
  word('могу|можно|если|когда|только|скажите|хотите|сначала|к сожалению|не удалось'),
  word('can|could|would|if|want|shall|should|unfortunately|language|call you back|call back'),
  word('kann|können|möchten|wenn|soll|zuerst|leider|sprache|zurückrufen|rückruf'),
])

// Речення тексту по порядку: {text — без тегів, мала літера; done — є знак кінця; q — питання}. Порожні пропускаємо.
export function sentences(text) {
  const s = String(text || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/\s+/gu, ' ')
  const out = []
  for (const m of s.matchAll(/[^.!?…]+(?:[.!?…]+|$)/gu)) {
    const term = m[0].match(/[.!?…]+$/u)?.[0] || ''
    const body = m[0].slice(0, m[0].length - term.length).trim()
    if (body) out.push({ text: body, done: term !== '', q: term.includes('?') })
  }
  return out
}

export function sentenceLevel({ text, q }) {
  if (q || !text || NOT.test(text)) return 0
  if (ACT.test(text)) return 2
  if (!HOLD.test(text)) return 0
  if (TARGET.test(text)) return 2
  return HOLD_FOR.test(text) ? 0 : 1
}

// Фраза з'єднання в тексті (відповіді моделі): level — найвищий рівень речень; strongIdx — номер останнього речення
// рівня 2 (−1 — немає); done — речення рівня ≥ 1 договорено до знака кінця; sentences — речення з їхнім level
export function connectPhrase(text) {
  const list = sentences(text)
  let level = 0
  let strongIdx = -1
  let done = false
  list.forEach((s, i) => {
    s.level = sentenceLevel(s)
    if (s.level > level) level = s.level
    if (s.level === 2) strongIdx = i
    if (s.level >= 1 && s.done) done = true
  })
  return { level, strongIdx, done, sentences: list }
}

export default connectPhrase
