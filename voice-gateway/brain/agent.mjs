// ШІ-співрозмовник одного дзвінка: міст між потоком звуку рушія (audiosock.mjs) і голосовою моделлю в реальному часі
// (провайдер — realtime-*.mjs). Тут: перетворення звуку, перебивання (співрозмовник заговорив — скидаємо чергу рушія і
// кажемо моделі, скільки її відповіді прозвучало), інструменти (їх виконує сценарій дзвінка через onTool), дії «після
// фрази» (з'єднати / завершити — коли фразу перед ними дограно до кінця), розшифровка, межі часу й тиші.
//
// Сценарій (flow.mjs) бачить лише:
//   const s = createAgent({...}); const cmd = s.start()   — команда audio_start для рушія (сценарій її шле)
//   s.stop(reason)          — кінець (клієнт поклав, помилка рушія, зупинка шлюзу); повторно — нічого
//   s.result()              — розшифровка, інструменти, токени, вартість (оцінка — лише голос), conversationId провайдера
//                             (за ним gateway.mjs після кінця читає фактичну ціну ElevenLabs) — для журналу і документа дзвінка
// Колбеки: onSpeaking() — перший звук моделі пішов у дзвінок (сценарій зупиняє музику утримання);
// onEnd({reason, action?}) — рівно один раз: action 'transfer' (модель попросила з'єднати з менеджером, фразу «з'єдную»
// дограно — сесію закрито, щоб не платити за тишу під час набору) або 'end' (попрощалась, фразу дограно); без action —
// reason 'ai_error' | 'max_duration' | 'idle' | 'engine_closed' | те, що передав stop().
// Тиша — лише з боку співрозмовника: його репліки, події провайдера про його голос і власна проста VAD на звуку рушія.
// Звук моделі тишу не перериває (ElevenLabs сам перепитує кожні кілька секунд — інакше дзвінок не скінчився б ніколи).
// З'єднання (transfer_to_manager) прийнято — клієнт чує фразу з'єднання один раз, набір починається, щойно її дограно, і
// нової мови моделі після неї не чує (рішення власника 2026-12-11 «да, убери повтор»): див. TRANSFER_GATE нижче. Клієнт
// перебив цю фразу — з'єднуємо одразу (рішення власника 2026-12-11, як із прощанням 02.12).
import { Resampler, encodeG711, decodeG711, pcmMs, rms } from './pcm.mjs'
import { cleanAiTranscript } from './transcript.mjs'
import { connectPhrase } from './connect-phrase.mjs'

// Інструменти, після яких модель більше не говорить: дію виконуємо, коли поточну фразу дограно
const AFTER_SPEECH = { transfer_to_manager: 'transfer', end_call: 'end' }
const ACTION_WAIT_MS = 15000 // фраза перед дією не закінчилась (мітка загубилась) — діємо все одно
// Після інструмента дії: стільки без нового звуку моделі (і без відповіді, що триває) — фразу вважаємо надісланою
// повністю й ставимо мітку. Звук фрази може прийти й після виклику інструмента, тож мітку одразу не ставимо.
const ACTION_SETTLE_MS = 1500
// Клієнт перебив прощання перед end_call (сам прощається): дзвінок однаково завершуємо через стільки, нову відповідь
// моделі не граємо — рішення власника 2026-12-02 (дзвінок 7033777910: ШІ прощався тричі, бо перебивання скасовувало відбій)
const END_BARGE_MS = 2000
// TRANSFER_GATE. ElevenLabs викликає transfer_to_manager, коли фразу перед ним за його відліком уже дограно, а після
// виклику (інструмент без відповіді, expects_response=false) модель буває, що говорить ще: повтор фрази, «Будь ласка,
// зачекайте…, триває з'єднання», «Перемикаю ваш дзвінок…» (дзвінки 7052219172, 7050985377, 7043552958; замір 11.12) —
// клієнт чув фразу двічі, а набір запізнювався на 2–4 с. Тепер після прийнятого з'єднання (рішення власника 2026-12-11
// «да, убери повтор»):
// - фраза з'єднання вже прозвучала в цій відповіді (від останньої репліки клієнта чи перебивання) або дограна не раніше
//   ніж за PHRASE_RECENT_MS до виклику — мітку ставимо одразу, нового звуку моделі не граємо (gate 'closed');
// - фразу почато, а звук цієї порції ще йде, коли прийшов виклик, — дограваємо порцію до паузи BURST_GAP_MS після
//   договореного речення фрази ('open');
// - фрази ще не було (модель спершу викликала інструмент) — граємо звук після виклику, чекаючи його не довше
//   PHRASE_WAIT_MS, доки фразу не договорено; після неї порцію, що прийшла після паузи, — ні ('open');
// - тексту звуку немає (провайдер чи ElevenLabs без alignment) — фразу не розпізнати: з'єднання як до 11.12 (e167d0f,
//   'legacy'), у журналі end.noText, у лозі попередження.
// Фраза з'єднання — connect-phrase.mjs: дія з'єднання від першої особи («з'єдную», «з'єднаю», «перемикаю», «переводжу
// вас», «очікуйте з'єднання») чи «залишайтеся … на лінії»; пропозиція, умова й питання («можу з'єднати», «скажіть, і я
// з'єднаю», «з'єдную … лише тоді, коли…», «З'єднати вас?») — ні. У тій самій відповіді, що й виклик, досить будь-якого
// речення з дією з'єднання чи «залишайтеся на лінії», без огляду на умову (сам виклик показує намір); «нещодавно» й
// перебивання — лише повна фраза (рівень 2). Повторний transfer_to_manager лише
// підтверджуємо. Клієнт перебив фразу з'єднання (чи мову моделі після виклику) — з'єднуємо одразу, фразу обриваємо
// (рішення власника 2026-12-11, bargeIn). Перебив фразу ще до виклику — ElevenLabs виклик скасовує, модель на слова
// клієнта знову каже фразу й викликає інструмент через 4,5–7 с (замір 11.12, 9 з 9); до виклику шлюз не з'єднує
// (рішення власника 2026-12-11 «оставить как есть»). Повтор фрази дограємо до кінця й з'єднуємо одразу після нього, як
// звичайну фразу. Якщо ж у першій відповіді моделі після перебивання фрази немає («Добре.», мовчання) і в ній прийшов
// виклик (не пізніше BARGED_PHRASE_MS) — з'єднуємо одразу, без очікування фрази й без нової мови моделі. Клієнт після
// перебивання заговорив удруге — це вже нова розмова, правило знято (незалежні перевірки 11.12). У журналі —
// end.bargedBefore {ms, count, how}: через скільки після першого перебивання почався набір і як — after_repeat (модель
// повторила фразу, набір після неї), at_call (по виклику одразу), barged_again (клієнт перебив і повтор після виклику).
// Сказане до інструмента без дії (перевірка заявки, запис питання) — про ту справу: фразою для виклику в тій самій
// відповіді не рахується (phraseCut).
const PHRASE_WAIT_MS = 3000
const PHRASE_RECENT_MS = 20000
// Звук однієї відповіді ElevenLabs шле порцією швидше за реальний час (шматки через 50–100 мс, між реченнями — до ~0,6 с);
// продовження після виклику — нова генерація, не раніше ніж за ~1,2 с (замір 11.12)
const BURST_GAP_MS = 900
// Чекаємо 'K' (рушій скинув чергу), перш ніж закрити сокет після перебивання; не прийшла — з'єднуємо однаково
const CLEAR_WAIT_MS = 200
const BARGED_PHRASE_MS = 15000
// Порівняння тексту репліки з текстом звуку: без голосових тегів ([neutral]), розділових знаків і пробілів
const squash = (s) => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/[^\p{L}\p{N}]+/gu, '')
const EARLY_AUDIO_MAX_MS = 30000 // звук моделі до під'єднання рушія (привітання) — тримаємо не більше
// Проста VAD на голосі співрозмовника (звук рушія): гучних кадрів (RMS вище порога) набралось у вікні стільки — він
// говорить, відлік тиші заново. Відлік перезапускаємо не частіше за VAD_THROTTLE_MS.
const VAD_RMS = 600
const VAD_WINDOW_MS = 1000
const VAD_MIN_MS = 200
const VAD_THROTTLE_MS = 250

function makeConverter(fromFmt, toFmt) {
  // fmt: {encoding: 'pcm16'|'ulaw'|'alaw', rate}
  const rs = new Resampler(fromFmt.rate, toFmt.rate)
  return (buf) => {
    let pcm = fromFmt.encoding === 'pcm16' ? buf : decodeG711(buf, fromFmt.encoding)
    pcm = rs.process(pcm)
    return toFmt.encoding === 'pcm16' ? pcm : encodeG711(pcm, toFmt.encoding)
  }
}

export function createAgent({ call, server, provider, connectOpts, onTool, onSpeaking = () => {}, onEnd = () => {}, clock, log = () => {}, limits = {} }) {
  const maxMs = (Number(limits.maxSec) || 300) * 1000
  const wrapMs = Math.max(0, maxMs - (Number(limits.wrapSec) || 30) * 1000)
  const idleMs = (Number(limits.idleSec) || 20) * 1000
  const phraseWaitMs = Number(limits.phraseWaitMs) > 0 ? Number(limits.phraseWaitMs) : PHRASE_WAIT_MS
  const t0 = clock.now()
  let state = 'new' // new → connecting → live → ended
  let conn = null
  let token = null
  let p = null // сеанс провайдера
  let providerReady = false
  let greeted = false
  let ended = false
  let endInfo = null
  let toIn = null // рушій → модель
  let toOut = null // модель → рушій
  let markSeq = 1
  // {action, markId, ready — мітку пора ставити, але рушій ще не під'єднався; для transfer ще gate ('open' | 'closed' |
  // 'legacy', TRANSFER_GATE), admitted — після виклику звук уже пропущено, droppedMs, muted, noText; barged — клієнт
  // перебив (з'єднуємо / завершуємо одразу), bargeAt — коли; before — фразу перебили ще до виклику (phraseBarge)}
  let pendingAction = null
  // Поточна відповідь моделі (від останньої репліки клієнта чи перебивання): чи звук уже грав, його текст, чи був звук
  // без тексту (alignment); фраза з'єднання в ній (connect-phrase.mjs): turnLevel — 0 / 1 / 2, turnLoose / turnLooseDone —
  // є речення з дією з'єднання (без огляду на умову) / його договорено; sentEndQ — коли черга дограє кожне речення;
  // connectPrev — connectAt до цієї відповіді
  let turnAudio = false
  let turnText = ''
  let turnNoText = false
  let turnLevel = 0
  let turnLoose = false // у відповіді є речення з дією з'єднання чи «залишайтеся на лінії» (connect-phrase.mjs, loose)
  let turnLooseDone = false
  let turnSentDone = 0 // скільки речень відповіді вже договорено
  const sentEndQ = []
  let connectPrev = null
  let lastAudioAt = -Infinity // коли прийшов останній шматок звуку моделі (зокрема не зіграний)
  let qEnd = 0 // коли черга рушія за оцінкою дограє (мс від початку): звук грає в реальному часі
  let connectAt = null // коли за оцінкою дограно останню фразу з'єднання (рівень 2)
  // Клієнт перебив фразу з'єднання, поки виклику ще не було: {firstAt, at — перше й останнє перебивання, count, userTurns —
  // скільки реплік клієнта після останнього перебивання}
  let phraseBarge = null
  let noTextLogged = false
  // Текст зіграного звуку для розшифровки: playedSq — літери й цифри (squash) по порядку, sqToRaw — де кожна в playedRaw,
  // turnSqFrom — звідки в ньому поточна відповідь. Репліки моделі «гасять» його по порядку (creditPos); поки чекає
  // з'єднання, репліки відкладаємо (heldTurns) і в кінці сесії пишемо лише почуте (settleHeld)
  let playedRaw = ''
  let playedSq = ''
  const sqToRaw = []
  let inTag = false
  let creditPos = 0
  let turnSqFrom = 0
  let textSeen = false // провайдер дає текст звуку (бодай один шматок з alignment)
  const heldTurns = []
  let responding = false
  let doneCount = 0 // скільки response_done прийшло (чи закінчилась відповідь, поки виконувався інструмент дії)
  let idleCount = 0
  let wrapped = false
  let spoke = false
  let early = [] // звук моделі, що прийшов до під'єднання рушія
  let earlyMs = 0
  const vad = [] // гучні кадри співрозмовника за останнє VAD_WINDOW_MS: {t, ms}
  let vadMs = 0
  let vadLast = -Infinity // коли VAD востаннє перезапустила відлік тиші
  const timers = {}
  const items = new Map() // itemId → {start — номер семпла в потоці до рушія, samples, t — мс від початку}
  let curItem = null
  // Перебиті відповіді, що чекають 'K' свого скидання, коли попереднє скидання ще без 'K': їхні start — у координатах до
  // вирівнювання, тож кожна 'K' попереднього скидання зсуває й їх (інакше обрізання другої відповіді — не на тому місці)
  const awaitingTrunc = new Set()
  const turns = [] // {speaker: 'client'|'ai', start, end, text}
  const toolCalls = [] // {name, at, ok, ms}
  const usage = { inputAudio: 0, outputAudio: 0, inputText: 0, outputText: 0, cachedInput: 0 }
  const errors = []

  const now = () => clock.now() - t0
  const later = (name, ms, fn) => {
    cancel(name)
    timers[name] = clock.setTimeout(() => { delete timers[name]; if (!ended) fn() }, ms)
  }
  const cancel = (name) => {
    if (timers[name] != null) clock.clearTimeout(timers[name])
    delete timers[name]
  }
  const err = (where, e) => { errors.push({ at: now(), where, msg: String(e?.message ?? e ?? '').slice(0, 200) }) }
  const safe = (where, fn) => {
    try {
      return fn()
    } catch (e) {
      err(where, e)
      return null
    }
  }

  function finish(info) {
    if (ended) return
    settleHeld(pendingAction)
    ended = true
    state = 'ended'
    endInfo = { ...info, at: now() }
    for (const k of Object.keys(timers)) cancel(k)
    safe('close', () => p?.close())
    if (conn) conn.close()
    if (token) server.cancel?.(token)
    onEnd(endInfo)
  }

  // Активність співрозмовника (говорить або щойно говорив) — відлік тиші заново. Звук моделі й інструменти — не
  // активність співрозмовника. До привітання відлік не починаємо (його запускає maybeGreet).
  function callerActive() {
    idleCount = 0
    if (state === 'live' && greeted) later('idle', idleMs, onIdle)
  }

  function onIdle() {
    if (state !== 'live') return
    // Фраза перед дією (з'єднати / завершити) ще грає — тишу не рахуємо: дію виконає мітка або ACTION_WAIT_MS
    if (pendingAction) return later('idle', idleMs, onIdle)
    idleCount++
    if (idleCount >= 2) {
      log('ИИ: клиент молчит — завершаю')
      return finish({ reason: 'idle' })
    }
    // ElevenLabs сам перепитує на тиші (turn timeout) — тоді лише рахуємо
    if (!provider.selfPrompt) safe('respond', () => p.respond({ instructions: "Співрозмовник мовчить. Коротко запитай українською, чи він на зв'язку." }))
    later('idle', idleMs, onIdle)
  }

  // ---------- звук ----------

  function onEngineAudio(pcm) {
    if (state !== 'live') return
    if (greeted) localVad(pcm)
    if (!providerReady) return
    safe('send_audio', () => p.sendAudio(toIn(pcm)))
  }

  // Голос співрозмовника за рівнем: гучного (RMS > VAD_RMS) у вікні VAD_WINDOW_MS набралось VAD_MIN_MS — активність.
  // Не залежить від провайдера: ElevenLabs про голос без репліки не повідомляє, а тиша рахується саме від клієнта.
  function localVad(pcm) {
    const t = now()
    while (vad.length && t - vad[0].t >= VAD_WINDOW_MS) vadMs -= vad.shift().ms
    if (rms(pcm) <= VAD_RMS) return
    const ms = pcmMs(pcm.length, conn?.rate || provider.engineRate)
    vad.push({ t, ms })
    vadMs += ms
    if (vadMs >= VAD_MIN_MS && t - vadLast >= VAD_THROTTLE_MS) {
      vadLast = t
      callerActive()
    }
  }

  function playModel(itemId, pcm, text = null) {
    let it = items.get(itemId)
    if (!it) {
      it = { start: conn.sentSamples, samples: 0, t: now() }
      items.set(itemId, it)
    }
    curItem = itemId
    it.samples += Math.floor(pcm.length / 2)
    conn.play(pcm)
    qEnd = Math.max(qEnd, now()) + pcmMs(pcm.length, conn.rate || provider.engineRate)
    turnAudio = true
    if (text == null) turnNoText = true
    else textSeen = true
    if (text) {
      turnText += text
      addPlayed(text)
      trackPhrase()
    }
    if (!spoke) {
      spoke = true
      onSpeaking()
    }
  }

  // Фраза з'єднання в поточній відповіді (за текстом звуку): рівень, чи договорено, і коли черга дограє її останнє повне
  // речення (connectAt) — від кінця самої фрази, а не всієї відповіді
  function trackPhrase() {
    const ph = connectPhrase(turnText)
    const n = ph.sentences.length
    for (let i = turnSentDone; i < n; i++) sentEndQ[i] = qEnd // ці речення доповнив щойно отриманий шматок
    turnSentDone = n && !ph.sentences[n - 1].done ? n - 1 : n
    turnLevel = ph.level
    turnLoose = ph.loose
    turnLooseDone = ph.looseDone
    connectAt = ph.strongIdx >= 0 ? sentEndQ[ph.strongIdx] : connectPrev
  }

  // Інструмент без дії (перевірка заявки, запис питання): сказане до нього — про цю справу, а не фраза з'єднання для
  // виклику transfer_to_manager у тій самій відповіді («Не кладіть слухавку.» → get_request_status → «Заявки немає» →
  // виклик раніше фрази). Повна фраза (рівень 2) лишається в connectAt (третя незалежна перевірка 11.12)
  function phraseCut() {
    turnText = ''
    turnLevel = 0
    turnLoose = false
    turnLooseDone = false
    turnSentDone = 0
    sentEndQ.length = 0
    connectPrev = connectAt
  }

  // Нова відповідь моделі (репліка клієнта чи перебивання): стан відповіді з початку
  function startTurn() {
    turnAudio = false
    turnText = ''
    turnNoText = false
    turnLevel = 0
    turnLoose = false
    turnLooseDone = false
    turnSentDone = 0
    sentEndQ.length = 0
    connectPrev = connectAt
    turnSqFrom = playedSq.length
  }

  function addPlayed(text) {
    for (const ch of text) {
      const at = playedRaw.length
      playedRaw += ch
      if (ch === '[') inTag = true
      else if (inTag) { if (ch === ']') inTag = false }
      else if (/[\p{L}\p{N}]/u.test(ch)) {
        playedSq += ch.toLowerCase()
        sqToRaw.push(at)
      }
    }
  }

  function noTextWarn(pa) {
    if (pa) pa.noText = true
    if (noTextLogged) return
    noTextLogged = true
    log('ИИ: у звука модели нет текста (alignment) — фразу соединения не распознать, перевод без защиты от повтора')
  }

  function onModelAudio({ data, itemId, text = null }) {
    if (ended) return
    if (pendingAction?.barged) return // прощання перебили — дзвінок завершується, нову відповідь моделі не граємо
    const pcm = toOut(data)
    if (!pcm.length) return
    const gap = now() - lastAudioAt
    lastAudioAt = now()
    const xfer = pendingAction?.action === 'transfer' ? pendingAction : null
    // 'open': пропущену порцію з фразою скінчено (речення фрази договорено; без тексту — за самою паузою) — після паузи
    // вже нова відповідь моделі (повтор, «триває з'єднання»): мітка, звук не граємо. Пауза посеред недоговореної фрази —
    // ще та сама фраза (незалежна перевірка 11.12)
    if (xfer?.gate === 'open' && xfer.admitted && gap >= BURST_GAP_MS && (turnLooseDone || !turnText)) placeActionMark()
    if (xfer?.gate === 'closed') {
      // з'єднання прийнято, фразу з'єднання зіграно: повтор, «триває з'єднання» тощо клієнт не чує (TRANSFER_GATE)
      xfer.droppedMs += pcmMs(pcm.length, provider.engineRate)
      return
    }
    if (xfer?.gate === 'open') {
      xfer.admitted = true
      if (text == null) noTextWarn(xfer)
    }
    if (!conn || conn.closed) {
      // рушій ще не під'єднався (привітання прийшло раніше) — тримаємо, але не безмежно
      if (state === 'connecting' && earlyMs < EARLY_AUDIO_MAX_MS) {
        early.push({ itemId, pcm, text })
        earlyMs += pcmMs(pcm.length, provider.engineRate)
      }
      if (pendingAction && pendingAction.markId == null) later('settle', ACTION_SETTLE_MS, onSettle)
      return
    }
    playModel(itemId, pcm, text)
    // Чекаємо, поки фраза перед дією прийде вся: кожен шматок звуку моделі — вікно ACTION_SETTLE_MS заново (з'єднання,
    // фразу вже договорено, — BURST_GAP_MS: далі хіба кінець порції)
    if (pendingAction && pendingAction.markId == null) later('settle', xfer?.gate === 'open' && turnLooseDone ? BURST_GAP_MS : ACTION_SETTLE_MS, onSettle)
    // Мітку вже поставлено, а звук фрази ще йде (друге речення після response_done) — мітку переносимо в новий кінець
    // черги: стара повернеться з іншим id і буде пропущена
    else if (pendingAction && pendingAction.markId != null) {
      pendingAction.markId = null
      placeActionMark()
    }
  }

  // Співрозмовник заговорив: скинути чергу рушія; коли рушій скаже, скільки прозвучало, обрізати відповідь моделі на
  // цьому місці (модель «знатиме», чого клієнт не почув). Нічого не грало — рушій скине 0, обрізати нічого.
  // truncate=false — перебивання помітив сам провайдер і обрізає сам (ElevenLabs, Gemini): лише скидаємо чергу.
  function bargeIn({ truncate = true } = {}) {
    callerActive()
    // Адаптер на перебивання response_done не шле: перебита відповідь уже не триває (інакше наступна дія чекала б
    // response_done, якого не буде, аж до ACTION_WAIT_MS)
    responding = false
    // далі — нова відповідь моделі (TRANSFER_GATE): фраза з'єднання, перебита клієнтом, не вважається зіграною; виклику
    // ще не було — запам'ятовуємо перебивання (phraseBarge, див. onToolCall)
    if (turnLevel === 2) {
      connectAt = null
      if (!pendingAction) {
        const t = now()
        if (phraseBarge) Object.assign(phraseBarge, { at: t, count: phraseBarge.count + 1, userTurns: 0 })
        else phraseBarge = { firstAt: t, at: t, count: 1, userTurns: 0 }
      }
    }
    startTurn()
    qEnd = now()
    if (truncate) turns.push({ speaker: 'client', start: now(), end: null, text: '', pending: true })
    if (!conn || conn.closed) return
    // З'єднання прийнято, а клієнт заговорив, поки грає фраза з'єднання (чи модель після виклику): з'єднуємо одразу —
    // фразу обриває скидання черги нижче, нової мови моделі клієнт не чує (рішення власника 2026-12-11, як прощання
    // 02.12; удень і вночі, зокрема черговий). Раніше перебивання скасовувало з'єднання, а модель про це не знала:
    // дзвінок 7048941395 — 85 с «з'єдную з оператором» / «Ви ще на лінії?» без з'єднання
    const xferBarged = pendingAction?.action === 'transfer'
    if (pendingAction?.action === 'end') {
      if (!pendingAction.barged) {
        log('ИИ: клиент перебил прощание — разговор всё равно завершаю через 2 с')
        Object.assign(pendingAction, { barged: true, bargeAt: now(), markId: null })
        cancel('settle')
        later('action', END_BARGE_MS, () => fireAction('barged'))
      }
    } else if (xferBarged && !pendingAction.barged) {
      log('ИИ: клиент перебил фразу соединения — соединяю сразу, новую речь модели не играю')
      Object.assign(pendingAction, { barged: true, bargeAt: now(), gate: 'closed', markId: null })
      cancel('settle')
    }
    const itemId = curItem
    const it = itemId ? items.get(itemId) : null
    if (it) awaitingTrunc.add(it)
    items.clear()
    curItem = null
    conn.clear((played, dropped, delta) => {
      if (it) awaitingTrunc.delete(it)
      // відповіді, що почались уже після скидання (і перебиті до цієї 'K'), — у координатах до вирівнювання
      for (const x of items.values()) x.start += delta
      for (const x of awaitingTrunc) x.start += delta
      if (xferBarged) return fireAction('barged') // рушій скинув чергу — з'єднуємо, не чекаючи кінця фрази
      if (!truncate || !it || !dropped) return
      let rel = (played - it.start) >>> 0
      if (rel > 0x7fffffff) rel = 0 // відповідь ще й не почала звучати
      if (rel >= it.samples) return // дограно повністю
      safe('truncate', () => p.truncate({ itemId, audioEndMs: Math.round(pcmMs(rel * 2, conn.rate)) }))
    })
    // 'K' не прийшла (рушій зайнятий) — з'єднуємо однаково; рушій і сам скидає чергу, коли сокет закрито
    if (xferBarged) later('action', CLEAR_WAIT_MS, () => fireAction('barged'))
  }

  // ---------- інструменти ----------

  async function onToolCall({ callId, name, args }) {
    if (!AFTER_SPEECH[name]) phraseCut()
    const started = now()
    const doneAtCall = doneCount
    let output
    let ok = true
    try {
      output = await onTool(name, args || {})
    } catch (e) {
      ok = false
      err(`tool:${name}`, e)
      output = { ok: false, error: 'internal_error', say: 'Сталася технічна помилка. Запропонуй записати питання для менеджера.' }
    }
    const accepted = ok && output?.ok !== false
    toolCalls.push({ name, at: started, ok: accepted, ms: now() - started })
    if (ended) return
    const action = AFTER_SPEECH[name]
    if (action === 'end' && accepted && pendingAction?.barged) {
      // Прощання вже перебили й дзвінок завершується (END_BARGE_MS): повторний end_call лише підтверджуємо
      toolCalls[toolCalls.length - 1].ignored = 'end_pending'
      safe('tool_result', () => p.toolResult({ callId, name, output, continue: false }))
      return
    }
    if (action && accepted && pendingAction?.action === 'transfer') {
      // З'єднання важливіше за відбій: модель буває, що одразу після transfer_to_manager викликає ще й end_call (жива
      // проба 17.10 — клієнт попросив менеджера, а дзвінок поклали). end_call лише підтверджуємо, з'єднання лишається.
      // Повторний transfer_to_manager (модель знову «з'єдную») — так само лише підтверджуємо: з'єднання вже чекає кінця
      // фрази, мітку й TRANSFER_GATE не чіпаємо
      toolCalls[toolCalls.length - 1].ignored = 'transfer_pending'
      safe('tool_result', () => p.toolResult({ callId, name, output, continue: false }))
      return
    }
    if (action && accepted) {
      // Модель уже сказала фразу перед дією або скаже в цій самій відповіді (звук буває й після виклику): діємо, коли
      // дограно, нової відповіді не просимо. Мітку ставимо, коли відповідь закінчилась: response_done після виклику
      // (зокрема поки виконувався інструмент) або ACTION_SETTLE_MS без нового звуку й без відповіді, що триває.
      pendingAction = { action, markId: null, ready: false }
      safe('tool_result', () => p.toolResult({ callId, name, output, continue: false }))
      later('action', ACTION_WAIT_MS, () => fireAction('timeout'))
      if (action === 'transfer') {
        // TRANSFER_GATE: фраза з'єднання в цій відповіді (за текстом звуку) чи дограна щойно перед нею (PHRASE_RECENT_MS)
        // у тій самій відповіді досить будь-якого речення з дією з'єднання чи «залишайтеся на лінії» (loose): виклик сам
        // показує намір; сказане до інструмента без дії сюди не входить (phraseCut)
        const saidNow = turnLoose
        // Клієнт перебив фразу з'єднання ще до виклику, і це виклик із першої відповіді моделі після того
        const pb = phraseBarge && now() - phraseBarge.at < BARGED_PHRASE_MS ? phraseBarge : null
        phraseBarge = null
        if (pb && !saidNow) {
          // фрази в цій відповіді немає («Добре.», мовчання) — з'єднуємо одразу: чергу скинуто, нової мови моделі не граємо
          Object.assign(pendingAction, { gate: 'closed', admitted: false, droppedMs: 0, muted: 0, sqFrom: turnSqFrom, barged: true, before: pb, atCall: true })
          log('ИИ: клиент перебил фразу соединения до вызова, модель фразу не повторила — по вызову соединяю сразу, новую речь модели не играю')
          if (!conn || conn.closed) return fireAction('barged')
          items.clear()
          curItem = null
          conn.clear(() => fireAction('barged'))
          later('action', CLEAR_WAIT_MS, () => fireAction('barged'))
          return
        }
        if (pb) {
          // модель на слова клієнта знову сказала фразу (замір 11.12, 9 з 9) — дограємо її й з'єднуємо, як звичайно
          log('ИИ: клиент перебил фразу соединения до вызова, модель повторила фразу — соединяю, как только она доиграна')
        }
        const saidRecently = connectAt != null && now() - connectAt < PHRASE_RECENT_MS
        const burst = now() - lastAudioAt < BURST_GAP_MS // звук цієї відповіді ще йде
        // без тексту звуку — у цій відповіді чи взагалі в розмові (звук був, тексту ні разу) — 'legacy'
        const noText = turnNoText || (spoke && !textSeen)
        const gate = saidNow ? (burst ? 'open' : 'closed') : saidRecently ? 'closed' : noText ? 'legacy' : 'open'
        Object.assign(pendingAction, { gate, admitted: saidNow && burst, droppedMs: 0, muted: 0, sqFrom: turnSqFrom, ...(pb ? { before: pb } : {}) })
        if (gate === 'closed') placeActionMark()
        else if (gate === 'open') later('settle', !pendingAction.admitted ? phraseWaitMs : turnLooseDone ? BURST_GAP_MS : ACTION_SETTLE_MS, onSettle)
        else {
          // без тексту звуку фразу не розпізнати — як до 11.12 (e167d0f), з попередженням
          noTextWarn(pendingAction)
          if (doneCount > doneAtCall && !responding) placeActionMark()
          else later('settle', ACTION_SETTLE_MS, onSettle)
        }
        return
      }
      if (doneCount > doneAtCall && !responding) placeActionMark()
      else later('settle', ACTION_SETTLE_MS, onSettle)
      return
    }
    safe('tool_result', () => p.toolResult({ callId, name, output, continue: true }))
  }

  // Вікно ACTION_SETTLE_MS минуло без нового звуку моделі. Відповідь ще триває — мітку поставить її response_done
  // (не прийде — спрацює ACTION_WAIT_MS). З'єднання, після виклику якого фраза так і не прийшла за PHRASE_WAIT_MS, —
  // з'єднуємо без неї.
  function onSettle() {
    if (!pendingAction || pendingAction.markId != null) return
    // З'єднання ('open'): ACTION_SETTLE_MS без нового звуку після пропущеної порції — порцію скінчено, відповідь, що
    // «триває» за провайдером, не чекаємо; фраза так і не прийшла за PHRASE_WAIT_MS — з'єднуємо без неї
    const gateOpen = pendingAction.action === 'transfer' && pendingAction.gate === 'open'
    if (responding && !gateOpen) return
    placeActionMark()
  }

  // Мітка в кінці черги рушія: коли рушій її поверне, фразу дограно. Ставиться один раз на дію. З'єднання: далі звук
  // моделі не граємо (TRANSFER_GATE 'closed').
  function placeActionMark() {
    if (!pendingAction || pendingAction.markId != null) return
    if (pendingAction.action === 'transfer' && pendingAction.gate !== 'legacy') pendingAction.gate = 'closed'
    cancel('settle')
    if (state === 'connecting') {
      pendingAction.ready = true // рушій ще не під'єднався: мітку поставимо після раннього звуку
      return
    }
    if (!conn || conn.closed) return fireAction('no_audio')
    pendingAction.markId = markSeq++
    conn.mark(pendingAction.markId)
  }

  // Відкладені репліки моделі (поки чекало з'єднання): у розшифровку — лише те, що прозвучало в цій відповіді, по порядку;
  // прозвучав лише початок — пишемо почуте; не прозвучало нічого — лічильник muted (клієнт цього не чув)
  function settleHeld(pa) {
    for (const turn of heldTurns.splice(0)) {
      if (!textSeen) { // тексту звуку немає — звірити нема з чим: як раніше
        turns.push(turn)
        continue
      }
      const from = Math.max(creditPos, pa?.sqFrom ?? 0)
      const q = squash(turn.text)
      const idx = q ? playedSq.indexOf(q, from) : -1
      if (idx >= 0) {
        creditPos = idx + q.length
        turns.push(turn)
        continue
      }
      const rest = playedSq.slice(from)
      if (q && rest && q.startsWith(rest)) {
        turns.push({ ...turn, text: playedRaw.slice(sqToRaw[from]).trim() })
        creditPos = playedSq.length
        continue
      }
      // виправлення провайдера (перебили) — це він уже звірив із почутим
      if (turn.corrected) {
        turns.push(turn)
        continue
      }
      if (pa) pa.muted = (pa.muted || 0) + 1
    }
  }

  function fireAction(why) {
    if (!pendingAction || ended) return
    settleHeld(pendingAction)
    const { action, droppedMs = 0, muted = 0, noText = false, before = null, bargeAt = null, atCall = false } = pendingAction
    pendingAction = null
    log(`ИИ: ${action === 'transfer' ? 'клиент просит менеджера' : 'завершаю разговор'} (${why})${droppedMs ? `; речь модели после фразы соединения не проиграна: ${(droppedMs / 1000).toFixed(1)} с` : ''}`)
    // Для журналу: droppedMs / muted — скільки мови моделі після фрази з'єднання клієнт не почув (TRANSFER_GATE); barged —
    // клієнт перебив фразу прийнятого з'єднання чи прощання, дію виконано за bargeMs після перебивання; bargedBefore —
    // перебив фразу ще до виклику: набір через ms після першого перебивання, count — скільки разів, how — як пішов набір
    // (after_repeat — після дограного повтору фрази, at_call — по виклику одразу, barged_again — перебили й повтор)
    const extra = {}
    if (bargeAt != null) Object.assign(extra, { barged: true, bargeMs: Math.round(now() - bargeAt) })
    if (before) extra.bargedBefore = { ms: Math.round(now() - before.firstAt), count: before.count, how: atCall ? 'at_call' : bargeAt != null ? 'barged_again' : 'after_repeat' }
    finish({ reason: 'tool', action, ...extra, ...(droppedMs ? { droppedMs: Math.round(droppedMs) } : {}), ...(muted ? { muted } : {}), ...(noText ? { noText: true } : {}) })
  }

  // ---------- провайдер ----------

  function wireProvider() {
    p.on('ready', () => {
      providerReady = true
      maybeGreet()
    })
    p.on('audio', onModelAudio)
    p.on('speech_started', () => bargeIn())
    p.on('interrupted', () => bargeIn({ truncate: false }))
    p.on('user_activity', () => callerActive())
    p.on('response_started', () => { responding = true })
    p.on('response_done', () => {
      responding = false
      doneCount++
      // З'єднання, фразу якого після виклику ще чекаємо ('open', звуку ще не було): це кінець попередньої відповіді
      if (pendingAction?.action === 'transfer' && pendingAction.gate === 'open' && !pendingAction.admitted) return
      if (pendingAction) placeActionMark()
    })
    p.on('tool_call', (tc) => { onToolCall(tc) })
    p.on('transcript', ({ role, text, itemId, correction = false }) => {
      const t = String(text || '').trim()
      if (!t) return
      if (role === 'user') {
        callerActive()
        // Друга репліка клієнта після перебивання фрази з'єднання — нова розмова: виклик, що прийде далі, — уже не
        // продовження перебитого з'єднання (незалежні перевірки 11.12; перша репліка — сама репліка-перебивання, її текст
        // буває, що приходить і після звуку відповіді)
        if (phraseBarge && ++phraseBarge.userTurns >= 2) phraseBarge = null
        // репліка клієнта — далі нова відповідь моделі (TRANSFER_GATE)
        startTurn()
        const open = turns.find((x) => x.speaker === 'client' && x.pending)
        if (open) {
          open.text = t
          open.end = now()
          delete open.pending
        } else turns.push({ speaker: 'client', start: now(), end: now(), text: t })
      } else if (correction) {
        // перебили: провайдер повідомив, що з відповіді справді прозвучало. Поки чекає з'єднання, ця репліка ще серед
        // відкладених — виправляємо її, а не попередню (інакше на місці питання про тему опинявся обрізок фрази)
        const same = (x) => x.speaker === 'ai' && (!itemId || !x.itemId || x.itemId === itemId)
        const last = [...heldTurns].reverse().find(same) || [...turns].reverse().find(same)
        if (last) Object.assign(last, { text: t, corrected: true })
      } else {
        const it = itemId ? items.get(itemId) : null
        const turn = { speaker: 'ai', start: it?.t ?? now(), end: now(), text: t, itemId }
        // Поки чекає з'єднання (TRANSFER_GATE), чи клієнт репліку чув, вирішуємо в кінці сесії: її звук може прийти й після
        // тексту, а може й не грати зовсім (settleHeld)
        if (pendingAction?.action === 'transfer' && pendingAction.gate !== 'legacy') {
          heldTurns.push(turn)
          return
        }
        const q = squash(t)
        const idx = q ? playedSq.indexOf(q, creditPos) : -1
        if (idx >= 0) creditPos = idx + q.length
        turns.push(turn)
      }
    })
    p.on('usage', (u) => { for (const k of Object.keys(usage)) usage[k] += Number(u?.[k]) || 0 })
    p.on('error', (e) => {
      err('provider', e)
      log(`ИИ: ошибка провайдера: ${e?.message || e}`)
      if (e?.fatal) aiGone()
    })
    p.on('close', (info) => {
      if (ended) return
      err('provider', `closed ${info?.code ?? ''} ${info?.reason ?? ''}`.trim())
      aiGone()
    })
  }

  // Провайдер закрився (чи фатальна помилка). Клієнт перебив фразу прийнятого з'єднання, і шлюз лише чекає 'K' рушія
  // (до CLEAR_WAIT_MS) — з'єднуємо однаково: рішення вже прийнято (незалежна перевірка 11.12)
  function aiGone() {
    if (pendingAction?.action === 'transfer' && pendingAction.barged) return fireAction('barged')
    finish({ reason: 'ai_error' })
  }

  function wireConn(c) {
    conn = c
    c.on('audio', onEngineAudio)
    c.on('mark', ({ id }) => { if (pendingAction && pendingAction.markId === id) fireAction('played') })
    c.on('close', () => {
      if (conn !== c) return
      conn = null
      if (state === 'live') finish({ reason: 'engine_closed' })
    })
  }

  function maybeGreet() {
    if (greeted || !providerReady || state !== 'live') return
    greeted = true
    idleCount = 0
    later('idle', idleMs, onIdle)
    later('max', maxMs, onMax)
    if (wrapMs > 0) {
      later('wrap', wrapMs, () => {
        wrapped = true
        safe('respond', () => p.respond({ instructions: 'Час розмови спливає. Коротко підсумуй, за потреби запиши питання для менеджера, попрощайся і заверши дзвінок.' }))
      })
    }
    safe('greet', () => p.greet())
  }

  // Межа часу. Модель уже попросила з'єднати / попрощалась і фраза ще грає — виконуємо дію одразу: перевід на менеджера
  // важливіший за недограну фразу, а не max_duration (тоді сценарій не з'єднав би)
  function onMax() {
    if (pendingAction) return fireAction('max')
    finish({ reason: 'max_duration' })
  }

  function audioCmd() {
    token = server.token()
    server.expect(token).then((c) => {
      if (ended) return c.close()
      token = null
      wireConn(c)
      state = 'live'
      for (const e of early) playModel(e.itemId, e.pcm, e.text)
      early = []
      earlyMs = 0
      maybeGreet()
      if (pendingAction?.ready) placeActionMark()
    }, (e) => {
      if (ended) return
      err('audio', e)
      finish({ reason: 'engine_closed' })
    })
    return { cmd: 'audio_start', call, sock: server.path, token, rate: provider.engineRate }
  }

  // ---------- для сценарію ----------

  function start() {
    if (state !== 'new') return null
    state = 'connecting'
    toIn = makeConverter({ encoding: 'pcm16', rate: provider.engineRate }, provider.inputFormat)
    toOut = makeConverter(provider.outputFormat, { encoding: 'pcm16', rate: provider.engineRate })
    try {
      p = provider.connect(connectOpts)
    } catch (e) {
      err('connect', e)
      clock.setTimeout(() => finish({ reason: 'ai_error' }), 0)
      return null
    }
    wireProvider()
    return audioCmd()
  }

  function stop(reason) {
    finish({ reason })
  }

  function result() {
    const durationMs = ended ? endInfo.at : now() // після кінця — застиглі тривалість і вартість
    const ordered = turns.filter((t) => t.text).sort((a, b) => a.start - b.start)
    return cleanAiTranscript({
      provider: provider.name,
      model: provider.model,
      startedAt: new Date(t0).toISOString(),
      durationMs,
      end: endInfo,
      turns: ordered.map(({ speaker, start, end, text }) => ({ speaker, start: start / 1000, end: (end ?? start) / 1000, text })),
      toolCalls,
      usage,
      costUsd: provider.cost ? provider.cost(usage, durationMs) : null,
      conversationId: p?.conversationId ?? null,
      wrapped,
      errors,
    })
  }

  return {
    start,
    stop,
    result,
    get state() { return state },
    get ended() { return ended },
  }
}

export default createAgent
