// ШІ-співрозмовник: що він каже першим, інструкції моделі, опис інструментів і відповідь інструмента «стан заявки».
// Чисті функції без I/O. Тексти клієнтові — ПРОБНІ тексти черновика сесії «Голосові заглушки» (runferry-briefs
// telephony/voice-prompts/segments-texts-draft-2026-10-16.md, розд. 5а, коміт fe08058; ті самі — prompts[] з usedIn
// GATEWAY_901 у segments-design-2026-10-16.json); перед запуском на всіх клієнтах — перегляд за підсумками проби (правило
// «тексти до аудіо»). Правила приватності — як у картки й черновика сегментів: незнайомому голосу не називаємо ім'я,
// модель, суми, гарантію й етап (з номера клієнта може дзвонити родич чи дилер); етап — лише з VG_AI_STATUS_DETAIL=stage.
// Запис розмови (Правила №761): оголошення одне й З МЕТОЮ — у вступі 80; якщо 80 не прозвучав (немає WAV, старий режим
// VG_NO_ANSWER_MODE=ai, рушій не зіграв), перші слова агента — AI-FALLBACK-GREETING, далі фраза гілки без повторного «Вам
// відповідає віртуальний помічник» (замість нього — коротке «Я — штучний інтелект…»: ст. 50 EU AI Act, співрозмовник має
// знати, що це ШІ). Короткого «розмова записується» без мети більше немає ніде. Днём — короткий варіант, уночі — повний
// (як у 00). Загальна група (VG_MANAGER) — «оператор» (82, AI-CONNECTING, AI-TRANSFER-FAILED); «менеджер» — ведучий у
// режимі обговорення. Обіцянка передзвону — «вам передзвонять», без імені й строку.
// Режим VG_GREETING=brand (рішення власника 2026-12-01; типово вимкнено): 80 немає, перша фраза — «Вас вітає компанія
// Runferry!» без оголошення про запис і без «віртуальний помічник / штучний інтелект» (BRAND_TEXTS, brandFirstMessage);
// в інструкціях — без «клієнт уже почув про запис» і з правилом чесної відповіді «людина чи ШІ» (HONEST_AI_RULE).
import { pickRequestsForAi, aiCategory } from './card.mjs'

const SRC = 'runferry-briefs segments-texts-draft 5а (fe08058)' // джерело текстів нижче (у коментарях — id черновика)
export const TEXTS_SOURCE = SRC
// «‖» — пауза диктора в черновику; голосом — просто межа речень
export const speakable = (s) => String(s ?? '').replace(/\s*‖\s*/g, ' ').replace(/\s+/g, ' ').trim()
// Службові теги голосу ElevenLabs у репліках ШІ («[slow]», «[laughs]», «[sighs softly]») — у розшифровці зайві. Лише теги
// латиницею в квадратних дужках; звичайний текст (і дужки з цифрами чи кирилицею) не чіпаємо.
export { stripVoiceTags } from './transcript.mjs'
import { cleanAiNote } from './transcript.mjs'

// Тексти агента {full, short} — дослівно з черновика 5а (апостроф ’ як у ньому)
export const AI_TEXTS = {
  // AI-FALLBACK-GREETING — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  fallbackGreeting: {
    full: 'Вітаємо! Це віртуальний помічник компанії Runferry. ‖ Зверніть увагу: ми записуємо розмову, щоб точно опрацювати ваше звернення й контролювати якість обслуговування.',
    short: 'Вітаємо! Це віртуальний помічник компанії Runferry. ‖ Ми записуємо розмову, щоб опрацювати звернення й контролювати якість.',
  },
  // AI-FIRST-REQUEST — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  firstRequest: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Бачу, що за вашим номером є відкрита заявка. Чим можу допомогти?',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ За вашим номером є відкрита заявка — чим допомогти?',
  },
  // AI-FIRST-GENERAL — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  firstGeneral: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Ви телефонуєте щодо ремонту, купівлі чи налаштування кораблика?',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Чим можу допомогти?',
  },
  // AI-FIRST-NODATA — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  firstNodata: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Чим можу допомогти?',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Чим можу допомогти?',
  },
  // AI-AFTER-HOURS — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  afterHours: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Зараз неробочий час: ми працюємо з понеділка до п’ятниці, з дев’ятої до вісімнадцятої. ‖ Розкажіть, що вас цікавить, — я все передам, і ми зв’яжемося з вами в робочі години.',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Ми працюємо з понеділка до п’ятниці, з дев’ятої до вісімнадцятої. ‖ Розкажіть, що вас цікавить, — ми зв’яжемося з вами в робочі години.',
  },
  // AI-AFTER-HOURS-REQUEST (ніч + відкрита невиконана заявка) — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  afterHoursRequest: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Зараз неробочий час: ми працюємо з понеділка до п’ятниці, з дев’ятої до вісімнадцятої. ‖ За вашим номером є відкрита заявка: щодо неї пишіть, будь ласка, на сторінці заявки за посиланням із SMS чи месенджера — відповімо протягом одного робочого дня. ‖ Якщо питання не стосується заявки або ситуація небезпечна, розкажіть — я передам, і ми зв’яжемося з вами в робочі години.',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект. ‖ Зараз неробочий час. ‖ Щодо відкритої заявки пишіть, будь ласка, на сторінці заявки за посиланням із SMS чи месенджера — відповімо протягом одного робочого дня. ‖ Якщо питання не стосується заявки чи ситуація небезпечна, розкажіть — ми зв’яжемося з вами в робочі години.',
  },
  // AI-DS-FAILED — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  dsFailed: {
    full: 'Тепер із вами говорить віртуальний помічник — штучний інтелект, а не людина. ‖ Ми вже повідомили про ваш дзвінок — вам передзвонять. Що передати менеджеру?',
    short: 'Тепер із вами говорить штучний інтелект, а не людина. ‖ Вам передзвонять — що передати менеджеру?',
  },
  // AI-DS-UNAVAILABLE — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  dsUnavailable: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект, а не людина. ‖ Зараз з’єднати вас із менеджером, який займається вашим зверненням, не вийде. ‖ Розкажіть, що передати, — і вам передзвонять.',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект, а не людина. ‖ З’єднати з менеджером зараз не вийде. Розкажіть, що передати, — вам передзвонять.',
  },
  // AI-DS-AFTER-HOURS — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  dsAfterHours: {
    full: 'Вам відповідає віртуальний помічник — штучний інтелект, а не людина. ‖ Зараз неробочий час. Розкажіть, що передати менеджеру, який займається вашим зверненням, — вам передзвонять у робочі години.',
    short: 'Вам відповідає віртуальний помічник — штучний інтелект, а не людина. ‖ Що передати менеджеру? Вам передзвонять у робочі години.',
  },
  // AI-TRANSFER-FAILED [запитання вже записане] — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  transferFailedNoted: {
    full: 'На жаль, з’єднати вас з оператором не вдалося. ‖ Я передам ваше запитання — вам передзвонять. Чим ще можу допомогти?',
    short: 'З’єднати не вдалося — я передам ваше запитання, і вам передзвонять.',
  },
  // AI-TRANSFER-FAILED [запитання ще немає] — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  transferFailedNone: {
    full: 'На жаль, з’єднати вас з оператором не вдалося. ‖ Ми вже повідомили про ваш дзвінок — вам передзвонять. Що передати?',
    short: 'З’єднати не вдалося — вам передзвонять. Що передати?',
  },
  // AI-CONNECTING — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  connecting: {
    full: 'Залишайтеся, будь ласка, на лінії — з’єдную вас з оператором.',
    short: 'Залишайтеся на лінії — з’єдную з оператором.',
  },
  // AI-REQUEST-PAGE (режим A) — источник: runferry-briefs segments-texts-draft 5а (fe08058)
  requestPage: {
    full: 'З цим питанням пишіть, будь ласка, на сторінці заявки за посиланням із SMS чи месенджера. ‖ Там можна поставити запитання, залишити коментар, стежити за статусом заявки й замовити дзвінок майстра. Відповімо протягом одного робочого дня. ‖ Якщо ж питання не стосується заявки, є претензія щодо якості, гарантійне питання чи небезпечна ситуація, ми не відповіли вчасно або вам складно користуватися посиланням, — скажіть, і я з’єднаю вас з оператором.',
    short: 'З цим питанням пишіть, будь ласка, на сторінці заявки за посиланням із SMS чи месенджера — відповімо протягом одного робочого дня. ‖ Якщо питання не стосується заявки, є претензія чи небезпечна ситуація, — скажіть, і я з’єднаю вас з оператором.',
  },
  // AI-REQUEST-PAGE-B (режим B, платні консультації) — источник: runferry-briefs segments-texts-draft 5а (fe08058).
  // НЕ ВМИКАЄТЬСЯ: поля conduct у заявках ще немає (до нього всі клієнти — режим A); лише за майбутнім conduct === 'B'
  requestPageB: {
    full: 'Нагадую: ваша заявка в режимі платних телефонних консультацій. ‖ Ставити запитання на сторінці заявки за посиланням із SMS чи месенджера — безкоштовно, відповімо протягом одного робочого дня. Там же можна замовити телефонну консультацію майстра — вона платна. ‖ Якщо питання не стосується заявки, є претензія щодо якості, гарантійне питання чи небезпечна ситуація або ми не відповіли вчасно, — скажіть, і я з’єднаю вас з оператором. ‖ А якщо вам складно користуватися посиланням, теж скажіть: з’єднаю з оператором, і далі ми обслуговуватимемо вашу заявку телефоном без оплати.',
    short: 'Нагадую: ваша заявка в режимі платних телефонних консультацій. ‖ Запитання на сторінці заявки безкоштовні, відповімо протягом одного робочого дня; телефонна консультація майстра — платна. ‖ Якщо питання не стосується заявки, є претензія чи небезпечна ситуація, — скажіть, з’єднаю з оператором. ‖ Якщо складно з посиланням — обслуговуватимемо заявку телефоном без оплати.',
  },
  // AI-SECOND-LINE — источник: runferry-briefs segments-texts-draft 5а (fe08058). Лише коли шлюз ЗНАЄ, що наш співробітник
  // зараз дзвонить клієнтові (pending_call); інакше цієї фрази не кажемо (примітка черновика)
  secondLine: {
    full: 'Вам зараз телефонує наш менеджер — прийміть, будь ласка, другий дзвінок. До побачення!',
    short: 'Вам телефонує наш менеджер — прийміть другий дзвінок. До побачення!',
  },
}

// Тексти, яких у черновику немає, — складені з його ж слів; на погодження власнику (textsNeedingOwner звіту черги B):
// AI-SELF — замість «Вам відповідає віртуальний помічник — штучний інтелект» після AI-FALLBACK-GREETING (вимога «штучний
// інтелект» у першому ході ШІ; у fallback-привітанні лише «віртуальний помічник»)
// источник: runferry-briefs segments-texts-draft 5а (fe08058), зв'язка відсутня — textsNeedingOwner.
export const AI_SELF = {
  plain: 'Я — штучний інтелект.',
  notHuman: 'Я — штучний інтелект, а не людина.',
}
// Старий режим (VG_NO_ANSWER_MODE=ai), менеджер не взяв: голова AI-DS-UNAVAILABLE + AI-TRANSFER-FAILED [запитання ще
// немає] — шлюз справді пробував з'єднати з групою VG_MANAGER, перезвін поставлено на старті ШІ
// BUSY-LEGACY — источник: runferry-briefs segments-texts-draft 5а (fe08058), складена зв'язка — textsNeedingOwner.
export const BUSY_LEGACY = {
  full: `Вам відповідає віртуальний помічник — штучний інтелект, а не людина. ‖ ${AI_TEXTS.transferFailedNone.full}`,
  short: `Вам відповідає віртуальний помічник — штучний інтелект, а не людина. ‖ ${AI_TEXTS.transferFailedNone.short}`,
}
// Менеджер, що передзвонив, приєднався і поклав до з'єднання (failedBy 'join'): «з'єднати не вдалося» / «не відповідає» /
// «пропущений дзвінок» були б неправдою — він щойно дзвонив сам. Перезвін при цьому стоїть (aiTransferFailed)
// AI-TRANSFER-FAILED-JOIN — источник: runferry-briefs segments-texts-draft 5а (fe08058), варіант відсутній — textsNeedingOwner.
export const TRANSFER_FAILED_JOIN = {
  noted: 'На жаль, менеджер не зміг продовжити розмову. ‖ Я передам ваше запитання — вам передзвонять. Чим ще можу допомогти?',
  none: 'На жаль, менеджер не зміг продовжити розмову. ‖ Ми вже повідомили про ваш дзвінок — вам передзвонять. Що передати?',
}

// AI-CALLBACK-8H — доповнення власника C2; источник: runferry-briefs segments-texts-draft 5а (fe08058),
// власного тексту там ще немає. Решта нових фраз C3–C5 — textsNeedingOwner, до погодження.
export const CALLBACK_PROMISE = 'Вам передзвонять протягом восьми робочих годин.'
// AI-TERMS-REQUIRED — доповнення C4; источник: runferry-briefs segments-texts-draft 5а (fe08058), тексту ще немає.
export const TERMS_REQUIRED = 'Спершу перейдіть, будь ласка, на сторінку заявки за посиланням із SMS чи месенджера та прийміть користувацьку угоду.'
// AI-URGENT-CONNECTING — доповнення C3; источник: runferry-briefs segments-texts-draft 5а (fe08058), тексту ще немає.
export const URGENT_CONNECTING = 'У неробочий час з’єдную з черговим лише в небезпечних ситуаціях. Залишайтеся, будь ласка, на лінії — спробую з’єднати.'
// AI-LINK-MANAGER / AI-LINK-ACCEPTED — доповнення C5; источник: runferry-briefs segments-texts-draft 5а (fe08058), текстів ще немає.
export const LINK_MANAGER = 'Можу записати ваше запитання — менеджер надішле посилання на сторінку заявки.'
export const LINK_ACCEPTED = 'Запит на повторне надсилання посилання прийнято.'
// AI-CALLBACK-SAVE-FAILED — помилка локального запису; источник: runferry-briefs segments-texts-draft 5а (fe08058), тексту ще немає.
export const CALLBACK_SAVE_FAILED = 'Не вдалося записати передзвін. Будь ласка, зателефонуйте пізніше.'
export const textsNeedingOwner = ['AI-SELF (plain/notHuman)', 'BUSY-LEGACY', 'AI-TRANSFER-FAILED-JOIN (noted/none)', '83-ai-down-night', 'AI-CALLBACK-8H', 'AI-TERMS-REQUIRED', 'AI-URGENT-CONNECTING', 'AI-LINK-MANAGER', 'AI-LINK-ACCEPTED', 'AI-CALLBACK-SAVE-FAILED']

// Режим VG_GREETING=brand — запит власника 2026-12-01 «прибрати, що ми пишемо розмови і що це віртуальний помічник; одразу
// "Вас вітає компанія Runferry, чим можу допомогти?"». Тексти — дослівно власника (назва — «Runferry», як у фразах і ключових
// словах розпізнавання). Повний і короткий варіанти однакові.
export const BRAND_TEXTS = {
  // BRAND-GREETING — привітання компанії: відкриває розмову замість 80 / AI-FALLBACK-GREETING
  greeting: { full: 'Вас вітає компанія Runferry!', short: 'Вас вітає компанія Runferry!' },
  // BRAND-FIRST — «ШІ одразу» в робочий час (замість AI-FIRST-REQUEST / -GENERAL / -NODATA і запасного привітання)
  first: { full: 'Вас вітає компанія Runferry! ‖ Чим можу допомогти?', short: 'Вас вітає компанія Runferry! ‖ Чим можу допомогти?' },
}

const sizeOf = (afterHours) => (afterHours ? 'full' : 'short')
// Що ШІ каже про сторінку заявки (днём — короткий AI-REQUEST-PAGE) і фраза «друга лінія»
export const REQUEST_PAGE_TEXT = speakable(AI_TEXTS.requestPage.short)
export const REQUEST_PAGE_TEXT_FULL = speakable(AI_TEXTS.requestPage.full)
export const SECOND_LINE_TEXT = speakable(AI_TEXTS.secondLine.short)
export const CONNECTING_TEXT = speakable(AI_TEXTS.connecting.short)

// Ключ тексту першої фрази за видом сесії
function firstKey({ kind, variant, category, v2 }) {
  if (!v2) return kind === 'after_hours' ? (category === 'openRequest' ? 'afterHoursRequest' : 'afterHours') : 'busyLegacy'
  switch (kind) {
    case 'first': return { request: 'firstRequest', general: 'firstGeneral', nodata: 'firstNodata' }[variant] || 'firstNodata'
    case 'after_hours': return category === 'openRequest' ? 'afterHoursRequest' : 'afterHours'
    case 'discussion_failed': return 'dsFailed'
    case 'discussion_unavailable': return 'dsUnavailable'
    case 'discussion_after_hours': return 'dsAfterHours'
    default: return 'busyLegacy'
  }
}
const textOf = (key) => (key === 'busyLegacy' ? BUSY_LEGACY : AI_TEXTS[key])

// Перша фраза сесії. v2 — режим «ШІ одразу»; без нього — старий режим (VG_NO_ANSWER_MODE=ai). kind: first | after_hours |
// busy | transfer_failed | discussion_failed | discussion_unavailable | discussion_after_hours; variant — request | general
// | nodata (kind first); intro — чи прозвучав вступ 80 (у старому режимі його немає ніколи); afterHours — уночі повний
// варіант; category — openRequest уночі дає AI-AFTER-HOURS-REQUEST; note — чи записане питання; failedBy — для
// transfer_failed: dial (з'єднати не вдалося) | join (менеджер, що передзвонив, поклав до з'єднання); greeting —
// VG_GREETING: disclose (типово, як нижче) | brand (brandFirstMessage).
export function firstMessageFor({ kind = 'busy', variant = 'nodata', intro = false, note = null, v2 = false, failedBy = 'dial', afterHours = false, category = null, needsTerms = false, announced = false, callbackStored = null, greeting = 'disclose', night = null, promise = null } = {}) {
  if (night?.opened) return nightFirstMessage({ kind, category, callbackStored, night, promise })
  if (greeting === 'brand') return brandFirstMessage({ kind, variant, note, v2, failedBy, afterHours, category, needsTerms, announced, callbackStored })
  const size = sizeOf(afterHours)
  if (kind !== 'first' && callbackStored === false) return speakable(`${intro || announced ? AI_TEXTS.firstNodata[size] : `${AI_TEXTS.fallbackGreeting[size]} ‖ ${AI_SELF.plain}`} ‖ ${needsTerms ? `${TERMS_REQUIRED} ‖ ` : ''}${CALLBACK_SAVE_FAILED}`)
  const finish = (text) => speakable(`${text}${kind !== 'first' ? ` ‖ ${CALLBACK_PROMISE}` : ''}`)
  // друга сесія того самого дзвінка: про запис і про ШІ клієнт уже чув від першої
  if (kind === 'transfer_failed') {
    const text = failedBy === 'join' ? (note?.question ? TRANSFER_FAILED_JOIN.noted : TRANSFER_FAILED_JOIN.none) : AI_TEXTS[note?.question ? 'transferFailedNoted' : 'transferFailedNone'][size]
    // Перша сесія transfer_failed без підтвердженого оголошення теж починається з мети запису.
    return finish(`${intro || announced ? '' : `${AI_TEXTS.fallbackGreeting[size]} ‖ ${AI_SELF.notHuman} ‖ `}${text}`)
  }
  let text = textOf(firstKey({ kind, variant, category, v2 }))[size]
  if (needsTerms && category === 'openRequest') text = text.replace('‖', `‖ ${TERMS_REQUIRED} ‖`)
  if (v2 && intro) return finish(text)
  // 80 не прозвучав: оголошення про запис з метою — перші слова агента, далі фраза гілки без повторного «Вам відповідає…»
  const cut = text.indexOf('‖')
  const head = cut >= 0 ? text.slice(0, cut) : ''
  const tail = cut >= 0 ? text.slice(cut + 1) : text
  return finish(`${AI_TEXTS.fallbackGreeting[size]} ‖ ${/а не людина/.test(head) ? AI_SELF.notHuman : AI_SELF.plain} ‖ ${tail}`)
}

// VG_GREETING=brand: у першій фразі ні оголошення про запис, ні «віртуальний помічник / штучний інтелект», і людиною ШІ
// себе не називає. Сесії, які відкривають розмову (до них клієнт нашого голосу ще не чув — 80 у цьому режимі немає):
// «ШІ одразу», ніч, обговорення без дзвінка ведучому — починаються з BRAND-GREETING (удень «ШІ одразу» — дослівно
// «Вас вітає компанія Runferry! Чим можу допомогти?»). Після 04 і невдалого набору (busy), фрази 16 (discussion_failed),
// повторної сесії (transfer_failed) чи якщо ШІ вже говорив (announced) — без привітання: лише зміст гілки (черновик 5а).
const BRAND_OPENS = ['first', 'after_hours', 'discussion_unavailable', 'discussion_after_hours']
function brandFirstMessage({ kind, variant, note, v2, failedBy, afterHours, category, needsTerms, announced, callbackStored }) {
  const size = sizeOf(afterHours)
  const hello = BRAND_OPENS.includes(kind) && !announced ? `${BRAND_TEXTS.greeting[size]} ‖ ` : ''
  if (kind !== 'first' && callbackStored === false) return speakable(`${hello}${needsTerms ? `${TERMS_REQUIRED} ‖ ` : ''}${CALLBACK_SAVE_FAILED}`)
  const finish = (text) => speakable(`${text}${kind !== 'first' ? ` ‖ ${CALLBACK_PROMISE}` : ''}`)
  // AI-TRANSFER-FAILED / -JOIN і так без розкриття ШІ; привітання тут немає (повторна сесія)
  if (kind === 'transfer_failed') return finish(failedBy === 'join' ? (note?.question ? TRANSFER_FAILED_JOIN.noted : TRANSFER_FAILED_JOIN.none) : AI_TEXTS[note?.question ? 'transferFailedNoted' : 'transferFailedNone'][size])
  let text = kind === 'first' ? BRAND_TEXTS.first[size] : textOf(firstKey({ kind, variant, category, v2 }))[size]
  if (needsTerms && category === 'openRequest') text = text.replace('‖', `‖ ${TERMS_REQUIRED} ‖`)
  // До першої «‖» — голова фрази: розкриття ШІ («Вам відповідає віртуальний помічник…», «Тепер із вами говорить…») або
  // привітання BRAND-FIRST. Замість неї — привітання компанії (якщо сесія відкриває розмову) або нічого
  const cut = text.indexOf('‖')
  return finish(`${hello}${cut >= 0 ? text.slice(cut + 1) : text}`)
}

// Інструменти — нейтральна схема JSON Schema; адаптери провайдерів перекладають у свій формат.
// afterSpeech — після виклику модель більше не говорить: дію виконуємо, коли її фразу дограно (agent.mjs).
export const TOOL_DEFS = [
  {
    name: 'get_request_status',
    description: 'Перевірити, чи є відкрита заявка на ремонт за номером, з якого дзвонять. Номер уже відомий системі — у клієнта його не питай. Повертає лише те, що можна сказати по телефону.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'save_question_for_manager',
    description: 'Записати питання клієнта для менеджера і поставити передзвін на номер, з якого дзвонять. Виклич, коли зрозумів суть питання.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Суть питання українською, 1–3 речення, своїми словами. Без номерів карток, паролів і кодів.' },
        topic: { type: 'string', enum: ['repair', 'purchase', 'warranty', 'delivery', 'complaint', 'safety', 'other'], description: 'Тема' },
        urgent: { type: 'boolean', description: 'Невідкладне: питання не може зачекати до робочого часу, небезпека, претензія, гарантія, клієнт дуже засмучений. Слово «термінове» клієнтові не кажи — так називається платна послуга' },
        callback: { type: 'boolean', description: 'Клієнт хоче, щоб йому передзвонили. false — лише якщо клієнт прямо сказав, що передзвонювати не треба' },
      },
      required: ['question', 'callback'],
    },
  },
  {
    name: 'transfer_to_manager',
    description: `З'єднати клієнта з людиною (оператором). Спершу скажи: «${CONNECTING_TEXT}», потім виклич. Якщо інструмент відмовить — запропонуй записати питання. Після нього end_call не викликай: з'єднає система.`,
    parameters: { type: 'object', properties: { reason: { type: 'string', description: "Чому потрібна людина, коротко" }, topic: { type: 'string', enum: ['complaint', 'warranty', 'safety', 'other'], description: 'Для винятків і нічного чергового обов’язково вкажи тему; safety — лише небезпечна ситуація' } }, required: [] },
    afterSpeech: true,
  },
  {
    name: 'end_call',
    description: "Завершити дзвінок. Спершу коротко підсумуй і попрощайся, потім виклич. Не викликай після transfer_to_manager.",
    parameters: { type: 'object', properties: {}, required: [] },
    afterSpeech: true,
  },
]

// Інструмента немає в типовому агенті; ai-setup і gateway додають його лише за прапорцем C5.
export const RESEND_TOOL = {
  name: 'resend_request_link',
  description: 'На прохання клієнта повторно надіслати посилання на його відкриту заявку. Не питай номер телефону чи id. Успіх означає прийнятий запит, а не підтверджену доставку.',
  parameters: { type: 'object', properties: {}, required: [] },
}
export const toolsFor = ({ resend = false, transfer = true } = {}) => [...TOOL_DEFS, ...(resend ? [RESEND_TOOL] : [])].filter((t) => transfer || t.name !== 'transfer_to_manager')

// Сторінка заявки — слова AI-REQUEST-PAGE (повний варіант): «сторінка заявки», «стежити за статусом заявки», «замовити
// дзвінок майстра» (слово «кабінет» клієнт ніде не бачить — рішення власника 2026-10-17)
const PAGE_ABOUT = 'сторінка заявки за посиланням із SMS чи месенджера: там можна поставити запитання, залишити коментар, стежити за статусом заявки й замовити дзвінок майстра; відповідаємо протягом одного робочого дня'
const POLICY_MINIMAL = `Про заявку кажи лише те, що поверне get_request_status: чи є відкрита заявка, скільки їх і номер. Етап, строки, суми, модель кораблика, ім'я, гарантію, деталі ремонту не називай — з цього номера може дзвонити не власник. Деталі — ${PAGE_ABOUT}.`
const POLICY_STAGE = `Про заявку кажи лише те, що поверне get_request_status: чи є відкрита заявка, номер і етап (за нашими даними, вони оновлюються раз на добу). Строки, суми, модель кораблика, ім'я, гарантію, деталі ремонту не називай — з цього номера може дзвонити не власник. Деталі — ${PAGE_ABOUT}.`
const CONNECT_TAIL = `Перед викликом скажи: «${CONNECTING_TEXT}» Після transfer_to_manager end_call не викликай — з'єднає система; якщо ніхто не відповість, розмова повернеться до тебе.`
const NO_TRANSFER = "З'єднати з людиною зараз не можна. Якщо клієнт просить людину — поясни це і запропонуй записати питання: вам передзвонять."
const EXCEPTIONS = 'питання не стосується заявки, претензія щодо якості, гарантійне питання, небезпечна ситуація (нагрівання чи займання акумулятора, травма), ми не відповіли вчасно або клієнту складно користуватися посиланням'
// Обіцянка передзвону: «вам передзвонять» без імені й строку (черновик 5а). callbackTo 'group' — перезвін у загальну
// групу VG_MANAGER (ведучого немає серед менеджерів шлюзу): «я передам йому» / «він передзвонить» були б неправдою
const callbackRule = (callbackTo) => (callbackTo === 'group'
  ? `Коли передзвін збережено, скажи: «${CALLBACK_PROMISE}» Передзвонить хтось із колег, не обов'язково той самий менеджер — не кажи «я передам йому» чи «він передзвонить».`
  : `Коли передзвін збережено, скажи: «${CALLBACK_PROMISE}»`)
const DS_WHO = "Клієнт у режимі обговорення: його зверненням займається менеджер (ім'я не називай)."
const isDs = (kind) => kind === 'discussion_failed' || kind === 'discussion_unavailable' || kind === 'discussion_after_hours'

// Правило переводу. first / transfer_failed (v2): always — одразу; ask — без відкритої заявки одразу, з відкритою — раз
// сторінка заявки (AI-REQUEST-PAGE), з'єднуємо у винятках або на повторне прохання (рішення 20/21). discussion_unavailable з
// exceptionsOnly (В19, ведучому не дзвонили) — з оператором лише при претензії, гарантії чи небезпеці. conduct 'B' —
// майбутнє поле режиму платних консультацій (AI-REQUEST-PAGE-B); шлюз його поки не передає.
function transferRuleV2({ kind, category, transferMode, exceptionsOnly, conduct, afterHours }) {
  if (exceptionsOnly) return `З'єднати з оператором (не з менеджером, який займається зверненням) — transfer_to_manager — лише якщо в клієнта претензія щодо якості, гарантійне питання або небезпечна ситуація (нагрівання чи займання акумулятора, травма). В інших випадках не з'єднуй — запиши питання. ${CONNECT_TAIL}`
  if (kind !== 'first' && kind !== 'transfer_failed') return `З'єднати з оператором — transfer_to_manager. Лише якщо клієнт наполягає на розмові з людиною або питання невідкладне (претензія, гарантія, небезпечна ситуація). ${CONNECT_TAIL}`
  if (transferMode === 'always') return `Клієнт просить з'єднати з людиною — з'єднай з оператором одразу: transfer_to_manager. ${CONNECT_TAIL}`
  const pageText = speakable(AI_TEXTS[conduct === 'B' ? 'requestPageB' : 'requestPage'][sizeOf(afterHours)])
  const page = `один раз скажи: «${pageText}» Якщо після цього клієнт знову просить людину — з'єднай. З'єднуй одразу, без розповіді про сторінку, якщо ${EXCEPTIONS}`
  const rule = category === 'openRequest'
    ? `За номером є відкрита заявка. Якщо клієнт просить людину щодо цієї заявки — ${page}.`
    : category === 'knownClient' || category === 'unknown'
      ? "Відкритої заявки за цим номером немає: клієнт просить людину — з'єднай з оператором одразу."
      : `Якщо клієнт просить людину — спершу перевір get_request_status. Відкритої заявки немає — з'єднай одразу. Є — ${page}.`
  return `З'єднати з оператором — transfer_to_manager. ${rule} ${CONNECT_TAIL}`
}

// Інструкції моделі (укр.). kind: busy | after_hours | transfer_failed | first | discussion_failed |
// discussion_unavailable | discussion_after_hours; hoursText — «з понеділка до п'ятниці, з дев'ятої до вісімнадцятої»;
// category — openRequest | knownClient | unknown | null (пошук не встиг); transferAllowed — чи можна з'єднати; v2 — режим
// «ШІ одразу»; transferMode — VG_AI_FIRST_TRANSFER (ask | always); failedBy — для transfer_failed: dial | join;
// afterHours — неробочий час; callbackTo — lead (ведучий обговорення) | group (загальна група); exceptionsOnly — В19
// (з'єднати лише у винятках); secondLineConfirmed — шлюз знає, що наш співробітник зараз дзвонить клієнтові (pending_call);
// dsWhy — чому ведучому не дзвонили (pending_call | paused | …); greeting — VG_GREETING (disclose | brand: правило про
// запис без «клієнт уже почув» і правило чесної відповіді «людина чи ШІ», recordingNote). Номер клієнта моделі не передаємо ніколи.
function buildBaseInstructions({ kind = 'busy', hoursText = '', category = null, transferAllowed = false, statusDetail = 'minimal', note = null, v2 = false, transferMode = 'ask', failedBy = 'dial', afterHours = false, callbackTo = 'group', exceptionsOnly = false, secondLineConfirmed = false, dsWhy = null, conduct = null, greeting = 'disclose' } = {}) {
  if (v2) return buildInstructionsV2({ kind, hoursText, category, transferAllowed, statusDetail, note, transferMode, failedBy, afterHours, callbackTo, exceptionsOnly, secondLineConfirmed, dsWhy, conduct, greeting })
  const why = kind === 'after_hours'
    ? `Зараз неробочий час${hoursText ? `: ми працюємо ${hoursText}` : ''}. Співробітники не на зв'язку.`
    : kind === 'transfer_failed'
      ? transferFailedWhy({ note, failedBy, afterHours, hoursText })
      : "Шлюз пробував з'єднати клієнта з оператором, але ніхто не прийняв дзвінок."
  const who = {
    openRequest: 'За номером, з якого дзвонять, є відкрита заявка на ремонт.',
    knownClient: 'Цей номер є в нашій базі (раніше були ремонти або покупка), відкритої заявки немає.',
    unknown: 'Цього номера немає в базі порталу (база знає ремонти й продажі лише з червня 2025 року, тож це може бути давній клієнт).',
  }[category] || 'Що відомо про номер — дізнаєшся інструментом get_request_status, якщо знадобиться.'
  const transfer = transferAllowed
    ? `З'єднати з оператором — transfer_to_manager. Лише якщо клієнт наполягає на розмові з людиною або питання невідкладне (претензія, гарантія, небезпечна ситуація). ${CONNECT_TAIL}`
    : NO_TRANSFER
  return [
    'Ти — віртуальний помічник сервісного центру Runferry, штучний інтелект. Runferry продає й ремонтує радіокеровані кораблики для прикормки (риболовля), а також пульти й ехолоти до них. Ти говориш із клієнтом по телефону.',
    `Чому ти на лінії: ${why}`,
    `Про номер: ${who}`,
    '',
    'Мова: завжди відповідай українською. Клієнт може говорити російською чи суржиком — розумій його, але відповідай українською. Іншою мовою (англійською, німецькою) — лише коли клієнт сам нею говорить і не розуміє української.',
    'Стиль: це телефон. Говори коротко — одне-два речення за раз, просто й ввічливо. Без списків і розмітки. Числа й номери вимовляй словами. Не перебивай. Не розчув — перепитай.',
    '',
    'Що ти вмієш:',
    `1. Перевірити заявку за номером — get_request_status. ${statusDetail === 'stage' ? POLICY_STAGE : POLICY_MINIMAL}`,
    '2. Записати питання й поставити передзвін — save_question_for_manager. Запиши суть коротко, своїми словами, українською. Якщо клієнт прямо каже, що передзвонювати не треба, — callback false.',
    `3. ${transfer}`,
    '4. Завершити дзвінок — end_call: спершу коротко підсумуй і попрощайся, потім виклич end_call.',
    '',
    `Відкрита заявка: щодо неї клієнт пише на сторінці заявки — ${PAGE_ABOUT}. Питання не щодо заявки, претензію, гарантійне питання, небезпечну ситуацію або «мені складно з посиланням» — записуй.`,
    callbackRule('group'),
    '',
    'Чого не можна:',
    '- Називати особисті дані й деталі заявки, крім того, що повернув інструмент.',
    '- Обіцяти строки, ціни, рішення про гарантію чи ремонт. Вигадувати. Не знаєш — запиши питання.',
    '- Казати, що ти людина. Питають — ти віртуальний помічник Runferry, штучний інтелект.',
    '- Диктувати номери телефонів, питати номер картки, паролі чи коди з SMS.',
    '- Обіцяти передзвін, якщо питання не записано: спершу save_question_for_manager.',
    'Небезпека (акумулятор гріється, дим, займання, травма): технічних порад не давай (рішення власника 2026-10-17); при загрозі пожежі чи травмі — телефонувати сто дванадцять. Потім запиши питання з позначкою невідкладне (urgent true); слово «термінове» клієнтові не кажи — так називається платна послуга.',
    '',
    recordingNote(greeting),
    kind === 'transfer_failed' ? 'Будь стислим: коли питання записане, попрощайся і заверши дзвінок.' : 'Розмова — кілька хвилин; коли питання вирішене або записане, попрощайся і заверши дзвінок.',
  ].join('\n')
}

// Черга C: передаємо моделі тільки булеві дозволи, без полів угоди, адрес чи ключа чергового.
export function buildInstructions(options = {}) {
  const { urgentOnly = false, needsTerms = false, resendAllowed = false, exceptionsOnly = false } = options
  let text = buildBaseInstructions(options)
  if (urgentOnly) {
    text = text.replace(/З'єднати з людиною вночі не можна\./g, 'Уночі доступний лише черговий для небезпечної ситуації.')
      .replace(/Співробітники не на зв'язку, з'єднати з людиною не можна\./g, 'Уночі доступний лише черговий для небезпечної ситуації.')
      .replace(/^3\..*$/m, `3. Лише небезпечна ситуація — transfer_to_manager з topic safety. Спершу запиши суть через save_question_for_manager з urgent true, topic safety, callback true, потім скажи: «${URGENT_CONNECTING}» і виклич transfer_to_manager. Звичайна настійлива просьба, претензія чи гарантія не дають нічного переводу.`)
      .replace(/^Небезпека.*$/m, 'Небезпека (акумулятор гріється, дим, займання, травма): технічних порад не давай; спробуй з’єднати з черговим за правилом вище. При загрозі пожежі чи травмі — телефонувати сто дванадцять. Якщо черговий не відповів, питання лишається невідкладним і передзвін збережено.')
    if (!options.transferAllowed) text = text.replace(/^3\..*$/m, '3. Черговий зараз недоступний або спробу вже використано. Повторно не з’єднуй; запиши невідкладне питання і збережи передзвін.')
  }
  if (exceptionsOnly) text += '\nДля transfer_to_manager обов’язково передай topic complaint, warranty або safety; topic other не дозволений.'
  if (needsTerms) {
    text = text.replace(/Режим обговорення: на сторінку заявки клієнта не відсилай[^\n]*/, 'Режим обговорення: спершу правило користувацької угоди, потім запиши питання для менеджера.')
    text += `\nУгоду не прийнято. Перш ніж обговорювати відкриту заявку, скажи: «${TERMS_REQUIRED}» Не стверджуй, що угоду вже прийнято. Небезпечна ситуація має пріоритет.`
  }
  text += resendAllowed
    ? `\nЯкщо клієнт загубив посилання і просить надіслати знову — resend_request_link. Після ok скажи: «${LINK_ACCEPTED}» Доставку не обіцяй; при помилці — «${LINK_MANAGER}», запиши питання лише за згодою.`
    : `\nПовторно надіслати посилання сам ти не можеш. Якщо клієнт його загубив, скажи: «${LINK_MANAGER}», запиши питання лише за згодою.`
  text += '\nВиняток до заборони обіцяти строки: збережений передзвін — протягом восьми робочих годин; це робочі години за оголошеним графіком.'
  if (options.night?.opened) text = applyNight(text, options)
  if (options.callbackStored === false) text += '\nПередзвін зараз НЕ збережено. Не обіцяй його, доки save_question_for_manager не поверне callback true. Якщо не вдалося — чесно скажи про помилку.'
  return text
}

// Про запис клієнт почув на початку дзвінка (80 або AI-FALLBACK-GREETING) — з метою; сам модель про запис не каже
const RECORDING_NOTE = 'Про запис розмови клієнт уже почув на початку дзвінка. Сам про запис не говори; спитають — ми записуємо розмову, щоб точно опрацювати звернення й контролювати якість обслуговування.'
// VG_GREETING=brand: на початку дзвінка клієнт не чув ні про запис, ні що це ШІ (рішення власника 2026-12-01). Те саме правило
// без «клієнт уже почув»: сам про запис не каже, на пряме питання — правда. І правило чесної відповіді «людина чи ШІ»
export const RECORDING_NOTE_BRAND = 'Сам про запис розмови не говори; спитають — ми записуємо розмову, щоб точно опрацювати звернення й контролювати якість обслуговування.'
export const HONEST_AI_RULE = 'Якщо клієнт прямо запитує, чи говорить він з людиною, роботом або ШІ, чесно відповідай, що ти віртуальний помічник компанії Runferry — штучний інтелект, а не людина. Ніколи не стверджуй, що ти людина.'
const recordingNote = (greeting) => (greeting === 'brand' ? `${RECORDING_NOTE_BRAND}\n${HONEST_AI_RULE}` : RECORDING_NOTE)

// Повторна сесія (transfer_failed): що сталося — не з'єднали (dial) чи менеджер приєднався й поклав (join); уночі — ще
// й що зараз неробочий час (сесія вже не after_hours, а контекст не має губитися)
function transferFailedWhy({ note, failedBy, afterHours, hoursText }) {
  const what = failedBy === 'join'
    ? "Менеджер передзвонив і приєднався до розмови, але поклав слухавку до з'єднання (або зв'язок обірвався)."
    : "Ти вже говорив із цим клієнтом і намагався з'єднати його з оператором, але ніхто не прийняв дзвінок."
  const night = afterHours ? ` Зараз неробочий час${hoursText ? `: ми працюємо ${hoursText}` : ''}.` : ''
  const noted = note?.question ? ` Уже записане питання: «${note.question}». Повторно не записуй, лише доповни, якщо клієнт скаже щось нове.` : ''
  return `${what} Про це клієнт щойно почув у першій фразі.${night}${noted}`
}

function dsWhyText({ kind, hoursText, dsWhy }) {
  if (kind === 'discussion_failed') return `${DS_WHO} Шлюз щойно пробував з'єднати клієнта з цим менеджером, але менеджер не прийняв дзвінок — про це клієнт почув. Передзвін уже поставлено. Твоє завдання — коротко записати, що передати менеджеру (save_question_for_manager).`
  if (kind === 'discussion_after_hours') return `Зараз неробочий час${hoursText ? `: ми працюємо ${hoursText}` : ''}. ${DS_WHO} Передзвін у робочі години вже поставлено. Запиши, що передати менеджеру (save_question_for_manager). З'єднати з людиною вночі не можна.`
  const extra = dsWhy === 'pending_call' ? ' (наш співробітник саме зараз телефонує клієнтові з застосунку)' : ''
  return `${DS_WHO} З'єднати з цим менеджером зараз не вийде — йому не дзвонили${extra}. Не кажи, що менеджер «не може відповісти» чи «зайнятий»: цього ми не знаємо. Передзвін уже поставлено. Запиши, що передати (save_question_for_manager).`
}

function buildInstructionsV2({ kind, hoursText, category, transferAllowed, statusDetail, note, transferMode, failedBy, afterHours, callbackTo, exceptionsOnly, secondLineConfirmed, dsWhy, conduct, greeting }) {
  const why = isDs(kind)
    ? dsWhyText({ kind, hoursText, dsWhy })
    : kind === 'after_hours'
      ? `Зараз неробочий час${hoursText ? `: ми працюємо ${hoursText}` : ''}. Співробітники не на зв'язку, з'єднати з людиною не можна.`
      : kind === 'first'
        ? "Ти першим відповідаєш на дзвінки на лінію Runferry в робочий час. Оператору ще не дзвонили: допоможи сам, а якщо клієнт просить людину — з'єднай з оператором за правилами нижче."
        : kind === 'transfer_failed'
          ? transferFailedWhy({ note, failedBy, afterHours, hoursText })
          : "Шлюз пробував з'єднати клієнта з оператором, але ніхто не прийняв дзвінок."
  const who = {
    openRequest: 'За номером, з якого дзвонять, є відкрита заявка на ремонт.',
    knownClient: 'Цей номер є в нашій базі (раніше були ремонти або покупка), відкритої заявки немає.',
    unknown: 'Цього номера немає в базі порталу (база знає ремонти й продажі лише з червня 2025 року, тож це може бути давній клієнт).',
  }[category] || 'Пошук за номером ще не встиг — що відомо про номер, дізнаєшся інструментом get_request_status.'
  const transfer = transferAllowed ? transferRuleV2({ kind, category, transferMode, exceptionsOnly, conduct, afterHours }) : NO_TRANSFER
  // Режим обговорення на сторінку заявки не відсилає (черновик 5а, AI-DS-AFTER-HOURS); інакше — правило сторінки заявки
  const pageRule = isDs(kind)
    ? 'Режим обговорення: на сторінку заявки клієнта не відсилай — менеджер, який займається зверненням, передзвонить сам. Твоє завдання — записати, що йому передати.'
    : `Відкрита заявка: щодо неї клієнт пише на сторінці заявки — ${PAGE_ABOUT}. Питання не щодо заявки, претензію, гарантійне питання, небезпечну ситуацію або «мені складно з посиланням» — запиши${transferAllowed ? ' або з\'єднай за правилом вище' : ''}.`
  // «Друга лінія»: фразу AI-SECOND-LINE («Вам телефонує наш менеджер…») — лише коли шлюз знає про наш дзвінок клієнтові
  const secondLine = secondLineConfirmed
    ? `Друга лінія: наш співробітник саме зараз телефонує клієнтові. Якщо клієнт каже, що йому хтось дзвонить, — коротко запиши питання (save_question_for_manager), якщо ще не записане, скажи: «${speakable(AI_TEXTS.secondLine[sizeOf(afterHours)])}» і виклич end_call.`
    : 'Друга лінія: якщо клієнт каже, що йому зараз хтось дзвонить, — коротко запиши питання (save_question_for_manager), якщо ще не записане, попрощайся і виклич end_call. Хто дзвонить, ми не знаємо — не стверджуй, що це наш співробітник.'
  return [
    'Ти — віртуальний помічник сервісного центру Runferry, штучний інтелект. Runferry продає й ремонтує радіокеровані кораблики для прикормки (риболовля), а також пульти й ехолоти до них. Ти говориш із клієнтом по телефону.',
    `Чому ти на лінії: ${why}`,
    `Про номер: ${who}`,
    '',
    'Мова: завжди відповідай українською. Клієнт може говорити російською чи суржиком — розумій його, але відповідай українською. Іншою мовою (англійською, німецькою) — лише коли клієнт сам нею говорить і не розуміє української.',
    'Стиль: це телефон. Говори коротко — одне-два речення за раз, просто й ввічливо. Без списків і розмітки. Числа й номери вимовляй словами. Не перебивай. Не розчув — перепитай.',
    'Слова: «запитання» — коли про щось питають («поставити запитання»); «питання» — коли йдеться про тему («питання не стосується заявки»). Загальна група — «оператор»; «менеджер» — той, хто займається зверненням клієнта в режимі обговорення.',
    '',
    'Що ти вмієш:',
    `1. Перевірити заявку за номером — get_request_status. ${statusDetail === 'stage' ? POLICY_STAGE : POLICY_MINIMAL}`,
    '2. Записати питання й поставити передзвін — save_question_for_manager. Запиши суть коротко, своїми словами, українською. Якщо клієнт прямо каже, що передзвонювати не треба, — callback false (тоді вже поставлений передзвін знімається).',
    `3. ${transfer}`,
    '4. Завершити дзвінок — end_call: спершу коротко підсумуй і попрощайся, потім виклич end_call.',
    '',
    pageRule,
    callbackRule(callbackTo),
    secondLine,
    '',
    'Чого не можна:',
    '- Називати особисті дані й деталі заявки, крім того, що повернув інструмент.',
    '- Обіцяти строки, ціни, рішення про гарантію чи ремонт, безкоштовну розмову з майстром. Вигадувати. Не знаєш — запиши питання.',
    '- Казати, що ти людина. Питають — ти віртуальний помічник Runferry, штучний інтелект.',
    '- Диктувати номери телефонів, питати номер картки, паролі чи коди з SMS.',
    '- Обіцяти передзвін, якщо питання не записано і передзвін не поставлено: спершу save_question_for_manager.',
    'Небезпека (акумулятор гріється, дим, займання, травма): технічних порад не давай (рішення власника 2026-10-17); при загрозі пожежі чи травмі — телефонувати сто дванадцять. Потім запиши питання з позначкою невідкладне (urgent true); слово «термінове» клієнтові не кажи — так називається платна послуга.',
    '',
    recordingNote(greeting),
    kind === 'transfer_failed' ? 'Будь стислим: коли питання записане, попрощайся і заверши дзвінок.' : 'Розмова — кілька хвилин; коли питання вирішене або записане, попрощайся і заверши дзвінок.',
  ].join('\n')
}

const STAGE_UK = {
  received: 'отримано', diagnosed: 'діагностовано', waiting_parts: 'чекаємо запчастини',
  repaired: 'відремонтовано', packed: 'запаковано', shipped: 'відправлено',
}
const STATUS_UK = {
  new: 'нова', diagnostics: 'діагностика', offered: 'запропоновано варіанти ремонту', approved: 'погоджено',
  in_work: 'в роботі', done: 'виконано', cancelled: 'скасовано',
}
const numberOf = (sr) => String(sr?.onec?.number || '').replace(/^0+/, '') || null

// Відповідь інструмента get_request_status. lookup — {requests, profile, orders} | null; lookupState — 'ok' | 'none' |
// 'error' | 'pending' | 'off'. Лише дозволене політикою: без імені, моделі, скарги, сум, телефону. v2 — лишився для
// сумісності (тексти обох режимів тепер однакові: «сторінка заявки»).
export function requestStatusFor(lookup, { lookupState = 'ok', detail = 'minimal', nowMs = Date.now(), v2 = false } = {}) {
  if (lookupState === 'off') return { ok: true, found: false, note: 'Перевірка заявок для цього дзвінка недоступна. Запропонуй записати питання для менеджера.' }
  if (!lookup) return { ok: false, error: 'unavailable', note: 'Не вдалося перевірити заявку зараз. Запропонуй записати питання для менеджера.' }
  // «відкрита» для ШІ — також done до 14 днів від отримання / виконання (рішення власника C1).
  const { main, mainOpen, openCount } = pickRequestsForAi(lookup.requests || [], nowMs)
  const category = aiCategory(lookup, nowMs)
  if (!main) {
    return { ok: true, found: false, knownClient: category === 'knownClient', note: 'Заявок на ремонт за цим номером немає. Можна записати питання для менеджера.' }
  }
  const out = { ok: true, found: true, open: !!mainOpen, openCount, requestNumber: mainOpen ? numberOf(main) : null }
  if (mainOpen && lookup.termsAccepted === false) out.needsTerms = true
  if (detail === 'stage' && mainOpen) {
    out.stage = STAGE_UK[main.stage] || STATUS_UK[main.status] || null
    out.stageNote = 'Етап — за нашими даними, вони оновлюються раз на добу.'
  }
  out.note = mainOpen
    ? 'Щодо заявки — сторінка заявки за посиланням із SMS чи месенджера, відповідаємо протягом одного робочого дня. Інше питання — запиши.'
    : 'Відкритих заявок немає (останню закрито). Якщо питання щодо неї — запиши.'
  return out
}

// Підсумок для документа дзвінка і передзвону: «Суть: / Домовилися: / Далі:» — як резюме конвеєра дзвінків.
export function summaryText({ note = null, transferred = false, callbackStored = false } = {}) {
  const gist = note?.question ? cleanAiNote(note).question : 'Питання не записано.'
  const agreed = transferred
    ? "З'єднано з менеджером."
    : callbackStored && note?.callback !== false
      ? 'Менеджер передзвонить.'
      : note?.callback === false ? 'Клієнт сказав, що передзвонювати не треба.' : 'Нічого.'
  const next = transferred ? 'немає' : callbackStored && note?.callback !== false ? `Передзвонити клієнту${note?.urgent ? ' (невідкладне)' : ''}.` : 'немає'
  return `Суть: ${gist}\nДомовилися: ${agreed}\nДалі: ${next}`
}

// ---------- неробочий час зі своїм меню (записка runferry-briefs/telephony/after-hours-menu-2026-12-02.md) ----------
// Шлюз уже зіграв записані 79 «Вас вітає компанія Runferry!» і 84а «…зараз неробочий час, і наших фахівців немає на місці»
// (а з черговим — і меню 84), тож ШІ не вітається й не повторює про неробочий час. Тексти — розділ 10.2 записки (затверджено
// 2026-12-02); у режимі brand ШІ себе ШІ не називає, на пряме питання — чесно (HONEST_AI_RULE). Обіцянка передзвону —
// «найближчого робочого дня» або словами з календаря (promise: «у понеділок до дванадцятої»), коли працює зведення.
export const NIGHT_TEXTS = {
  ask: 'Розкажіть, будь ласка, з яким питанням ви телефонуєте.',
  request: 'Бачу, що за вашим номером є відкрита заявка.',
  afterDuty: 'Розкажіть, будь ласка, у чому ваше питання, — я все докладно запишу.',
  hidden: 'Ваш номер не визначився, тож передзвонити ми не зможемо, але я запишу ваше питання для менеджера.',
  foreign: 'Передзвонити на закордонний номер ми, на жаль, не зможемо, але я запишу ваше питання для менеджера.',
  dutyOffer: 'У неробочий час ми з’єднуємо з оператором лише тоді, коли питання не може зачекати. ‖ З’єднати вас?',
  dutyConnecting: 'З’єдную вас з оператором. ‖ Залишайтеся, будь ласка, на лінії.',
  dutyFailed: 'На жаль, оператор зараз не відповідає.',
  dutyUnavailable: 'На жаль, зараз я не можу з’єднати вас з оператором.',
  noDuty: 'На жаль, зараз оператора на зв’язку немає.',
  boatSafety: 'Будь ласка, не заходьте у воду за корабликом.',
  noCallback: 'Передзвонити вам ми не зможемо — зателефонуйте, будь ласка, пізніше.',
}
export const nightPromise = (promise) => `Вам передзвонять ${promise || 'найближчого робочого дня'}.`
const markedUrgent = (promise) => `Ваше звернення позначено як невідкладне — вам передзвонять ${promise || 'найближчого робочого дня'}.`
// «З'єднати не можна» (AI-NO-DUTY / AI-DUTY-UNAVAILABLE, розділ 10.2): dutyState none — за розкладом чергового немає;
// callbackStored false — передзвонити не зможемо (прихований / іноземний номер, клієнт відмовився)
export const nightCannotText = ({ dutyState = 'unavailable', callbackStored = null, promise = null } = {}) => (dutyState === 'none'
  ? `${NIGHT_TEXTS.noDuty} ‖ ${callbackStored === false ? NIGHT_TEXTS.noCallback : `Я позначу ваше звернення як невідкладне — вам передзвонять ${promise || 'найближчого робочого дня'}.`}`
  : `${NIGHT_TEXTS.dutyUnavailable} ‖ ${callbackStored === false ? NIGHT_TEXTS.noCallback : markedUrgent(promise)}`)

// Перша фраза ШІ в нічній гілці. kind transfer_failed — оператор не взяв дзвінок, який почав сам ШІ (голосом «так»).
function nightFirstMessage({ kind, category, callbackStored, night, promise }) {
  if (kind === 'transfer_failed') {
    return speakable(`${NIGHT_TEXTS.dutyFailed} ‖ ${callbackStored === false ? NIGHT_TEXTS.noCallback : markedUrgent(promise)}`)
  }
  if (night.failedDuty) return speakable(NIGHT_TEXTS.afterDuty) // 86 / 87 + 86б уже прозвучали записом
  const head = night.numberKind === 'hidden' ? `${NIGHT_TEXTS.hidden} ‖ ` : night.numberKind === 'foreign' ? `${NIGHT_TEXTS.foreign} ‖ ` : category === 'openRequest' ? `${NIGHT_TEXTS.request} ‖ ` : ''
  return speakable(`${head}${NIGHT_TEXTS.ask}`)
}

// Нічні правила поверх звичайних інструкцій after_hours: хто що вже почув, коли пропонувати оператора, обіцянка, без порад і
// без 112 (рішення власника 2026-12-02), без «термінове».
function applyNight(text, options = {}) {
  const { night = {}, promise = null, callbackStored = null, transferAllowed = false } = options
  const heard = night.menuPlayed
    ? 'Шлюз уже привітав клієнта, сказав, що зараз неробочий час і фахівців немає на місці, і запропонував натиснути «1», якщо питання не може зачекати. Не вітайся і не повторюй цього.'
    : 'Шлюз уже привітав клієнта і сказав, що зараз неробочий час і фахівців немає на місці. Не вітайся і не повторюй цього.'
  const after = night.failedDuty ? ' Клієнт щойно не дочекався оператора — шлюз сказав йому, що оператор не відповідає і звернення позначено як невідкладне. Запиши подробиці.' : ''
  // dutyOffer: offer — оператор за правилом «не може зачекати»; danger — ліміт номера вичерпано, лише явна небезпека, про яку
  // клієнт каже сам (сам про небезпеку не питаєш); інакше з'єднати не можна: dutyState none — за розкладом чергового немає
  // (AI-NO-DUTY), unavailable — зайнятий або ліміт (AI-DUTY-UNAVAILABLE)
  const cannot = nightCannotText({ dutyState: night.dutyState, callbackStored, promise })
  const ask = `один раз скажи: «${speakable(NIGHT_TEXTS.dutyOffer)}» На явне «так» скажи: «${speakable(NIGHT_TEXTS.dutyConnecting)}» і виклич transfer_to_manager. Неясна відповідь — перепитай. Після transfer_to_manager end_call не викликай — з'єднає система; якщо оператор не відповість, розмова повернеться до тебе.`
  const offer = !transferAllowed || !night.dutyOffer
    ? `3. З'єднати з оператором зараз не можна. Якщо клієнт каже, що питання не може зачекати, скажи: «${speakable(cannot)}» і запиши питання з urgent true.`
    : night.dutyOffer === 'danger'
      ? `3. З цього номера вже з'єднували з оператором, тож зараз з'єднуємо лише тоді, коли клієнт сам каже про явну небезпеку (пожежа, травма). Сам про небезпеку не питай і не згадуй. Якщо клієнт про неї каже — ${ask} Для transfer_to_manager передай topic safety. Якщо клієнт каже, що питання не може зачекати, але небезпеки немає, скажи: «${speakable(cannot)}» і запиши питання з urgent true.`
      : `3. Оператор (черговий) — transfer_to_manager. Лише якщо клієнт сам каже, що питання не може зачекати до робочого часу (наприклад, він зараз на риболовлі й потрібна порада). Тоді ${ask} Звичайне прохання поговорити з людиною — не привід: поясни, що зараз неробочий час, і запиши питання. Якщо transfer_to_manager поверне ok false — скажи те, що в його note, і запиши питання.`
  // Повторна сесія після невдалого з'єднання з черговим (transfer_failed): рядок «Чому ти на лінії» вже каже, що з'єднати не
  // вдалося, і яке питання записане — лишаємо його й лише додаємо нічне; перша сесія — нічний текст замість звичайного
  const prev = night.prevQuestion ? ` Цей клієнт уже дзвонив раніше й питав: «${night.prevQuestion}». Не розпитуй з нуля: уточни, чи питання те саме, і запиши нове, якщо є.` : ''
  const why = (line) => (options.kind === 'transfer_failed' ? `${line} Шлюз сказав клієнтові, що звернення позначено як невідкладне.${prev}` : `Чому ти на лінії: зараз неробочий час. ${heard}${after}${prev}`)
  return text
    .replace(/^Чому ти на лінії: .*$/m, (line) => why(line))
    .replace(/^3\. .*$/m, offer)
    .replace(/^Коли передзвін збережено, скажи: .*$/m, `Коли передзвін збережено, скажи: «${nightPromise(promise)}» Передзвонить хтось із колег — не кажи «я передам йому» чи «він передзвонить».`)
    .replace(/^Небезпека.*$/m, `Технічних порад не давай і про екстрені служби не кажи. Якщо кораблик зараз на воді, можна сказати: «${NIGHT_TEXTS.boatSafety}» Слово «термінове» клієнтові не кажи — так називається платна послуга; кажи «невідкладне».`)
    .replace(/^Виняток до заборони обіцяти строки:.*$/m, `Виняток до заборони обіцяти строки: збережений передзвін — «${nightPromise(promise)}»`)
}
