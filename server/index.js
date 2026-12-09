import express from 'express'
import cors from 'cors'
import axios from 'axios'
import dotenv from 'dotenv'
import jsonServer from 'json-server'
import Anthropic from '@anthropic-ai/sdk'
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import path from 'path'
import { fileURLToPath } from 'url'
import { registerTelegramBot } from './telegram.js'
import { createMessengerCore } from './messengerCore.js'
import { registerChatInvites } from './chatInvites.js'
import { inviteSystemBlock, withInviteLead } from './chatInvitePrompt.js'
import { registerViberBot } from './viber.js'
import { registerManagerReply } from './managerReply.js'
import { registerServiceRequests } from './serviceRequests.js'
import { registerNotifications } from './notifications.js'
import { registerPayments } from './payments.js'
import { createShopPaymentHooks } from './shopPayments.js'
import { registerShopOrders } from './shopOrders.js'
import { createShopReconcile } from './shopReconcile.js'
import { registerShopAdmin } from './shopAdmin.js'
import { registerFopsAdmin } from './fopsAdmin.js'
import { registerNpTtn } from './novaPoshtaTtn.js'
import { registerTelegramLinks } from './telegramLinks.js'
import { registerOperatorBot } from './operatorBot.js'
import { registerStaffBot } from './staffBot.js'
import { registerCalls } from './calls.js'
import { registerFmcCalls } from './fmcCalls.js'
import { registerBinotelCalls } from './binotelCalls.js'
import { registerBinotelWebhook } from './binotelWebhook.js'
import { registerCallFeed } from './callFeed.js'
import { registerClientCard } from './clientCard.js'
import { registerDeskPhone } from './deskPhone.js'
import { makeDeskSummary } from './deskPhoneSummary.js'
import { createStaffAgent } from './staffAgent.js'
import { createStaffBotCore, phoneVariants as staffPhoneVariants } from './staffBotCore.js'
import { getStorage } from 'firebase-admin/storage'
import { registerIncomingRefresh } from './incomingRefresh.js'
import { registerOnecSync } from './onecSync.js'
import { registerNpAccount } from './novaPoshtaAccount.js'
import { registerParcels } from './parcels.js'
import { registerVoiceTranscribe } from './voiceTranscribe.js'
import { registerRequestLink } from './requestLink.js'
import { registerReturnTracking } from './returnTracking.js'
import { registerEstimates } from './estimates.js'
import { registerMasterEstimates } from './masterEstimates.js'
import { refreshFops } from './fops.js'
import { registerClientProfiles } from './clientProfiles.js'
import { registerUserProfiles } from './userProfiles.js'
import { verifyFirebaseAdmin, verifyFirebaseStaff } from './adminAuth.js'
import { rateLimit, combine } from './rateLimit.js'
import { resolveAiMode, expandSystem, expandUserContent, MODEL_PRICES } from './aiModes.js'

dotenv.config()

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// firebase-admin для серверной записи в Firestore (Telegram-бот пишет chatSessions/
// clientProfiles напрямую как доверенный backend). Креды — через ADC (в деплое —
// сервис-аккаунт рантайма; локально — gcloud application-default). Ленивая инициализация:
// если ADC нет, adminDb-операции упадут и будут пойманы, бот просто не сохранит сессию.
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'droidmaps-runferry'
let adminDb = null
try {
  const firebaseApp = getApps().length
    ? getApps()[0]
    : initializeApp({ credential: applicationDefault(), projectId: FIREBASE_PROJECT_ID })
  adminDb = getFirestore(firebaseApp)
  // Как и на клиенте: не бросать на undefined-полях, а игнорировать их (иначе .set падает).
  adminDb.settings({ ignoreUndefinedProperties: true })
} catch (e) {
  console.warn('⚠️  firebase-admin init failed — Telegram bot persistence disabled:', e.message)
}

const app = express()
const PORT = process.env.PORT || 3001

// Middleware
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}))
// Любой ответ сервера — без MIME-sniffing (на этом origin живут и статика json-server, и админка бота).
app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next() })
// Операторский бот под /operator-bot разбирает тело САМ (лимит 1mb + свой JSON-ответ на битый JSON,
// как в standalone) — глобальные парсеры его пропускают, иначе его express.json стал бы no-op.
// Вебхуки Binotel (/api/binotel/*) тоже читают сырое тело сами: журнал хранит байты как прислала АТС,
// а вложенные form-поля разбирает свой парсер (binotelWebhook.js).
const selfParsedBody = (p) => p.startsWith('/operator-bot') || p.toLowerCase().startsWith('/api/binotel/') // маршрути Express нечутливі до регістру
const notOperatorBot = (mw) => (req, res, next) => (selfParsedBody(req.path) ? next() : mw(req, res, next))
// rawBody сохраняем для проверки подписи Viber-/monobank-вебхуков (HMAC-SHA256 сырого тела).
app.use(notOperatorBot(express.json({ verify: (req, _res, buf) => { req.rawBody = buf } })))
// LiqPay шлёт вебхук form-urlencoded (поля data + signature)
app.use(notOperatorBot(express.urlencoded({ extended: true })))

// TurboSMS API configuration
const TURBOSMS_API_URL = 'https://api.turbosms.ua'
const TURBOSMS_TOKEN = process.env.TURBOSMS_TOKEN || ''
const TURBOSMS_SENDER = process.env.TURBOSMS_SENDER || 'RUNFERRY'

// Store verification codes in memory (in production, use Redis/DB)
const verificationCodes = new Map()

// Generate random 4-digit code
const generateCode = () => {
  return Math.floor(1000 + Math.random() * 9000).toString()
}

// Format phone number to international format (380XXXXXXXXX)
const formatPhoneNumber = (phone) => {
  let cleaned = phone.replace(/\D/g, '')
  if (cleaned.startsWith('0')) {
    cleaned = '38' + cleaned
  } else if (cleaned.startsWith('8') && cleaned.length === 10) {
    cleaned = '38' + cleaned
  } else if (!cleaned.startsWith('380') && cleaned.length === 9) {
    cleaned = '380' + cleaned
  }
  return cleaned
}

// Validate Ukrainian phone number
const isValidUkrainianPhone = (phone) => {
  const formatted = formatPhoneNumber(phone)
  return /^380\d{9}$/.test(formatted)
}

// Публичный адрес сайта (для ссылок в оповещениях). Тот же дефолт, что в messengerCore.
const SITE_URL = (process.env.SITE_URL || 'https://my.runferry.com').replace(/\/$/, '')

// ==== Защита публичных эндпоинтов: rate-limit + админ-гейт ====
// Только админ (Firebase ID-токен). Для master-инструментов (генерация ИИ в админке).
const adminOnly = async (req, res, next) => {
  if (await verifyFirebaseAdmin(req)) return next()
  return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Доступ лише для адміністратора' } })
}
// RBAC 1b: любой АКТИВНЫЙ сотрудник (роль из users/{uid}) — для инструментов мастера
// (ИИ-подбор позиций и т.п.). Владелец проходит всегда.
const staffOnly = async (req, res, next) => {
  const staff = await verifyFirebaseStaff(req)
  if (staff) { req.staff = staff; return next() }
  return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Доступ лише для співробітників сервісу' } })
}
const phoneKey = (req) => formatPhoneNumber(String(req.body?.phone || 'nophone'))
// SMS-код: не чаще 1/мин и 5/час на номер + 20/час на IP (анти-бомбер, защита баланса TurboSMS).
const smsSendLimiter = combine(
  rateLimit({ name: 'sms-ip', windowMs: 60 * 60 * 1000, max: 20 }),
  rateLimit({ name: 'sms-phone-min', windowMs: 60 * 1000, max: 1, keyFn: phoneKey, message: 'Код вже надіслано. Зачекайте хвилину.' }),
  rateLimit({ name: 'sms-phone-hour', windowMs: 60 * 60 * 1000, max: 5, keyFn: phoneKey, message: 'Забагато запитів коду. Спробуйте пізніше.' }),
)
// Проверка кода: не более 6 попыток за 10 мин на номер (анти-brute-force 4-значного кода).
const smsVerifyLimiter = rateLimit({ name: 'sms-verify', windowMs: 10 * 60 * 1000, max: 6, keyFn: phoneKey, message: 'Забагато спроб. Спробуйте пізніше.' })
// Публичные AI-эндпоинты (чат клиента): 20/мин на IP (защита бюджета Anthropic).
const aiPublicLimiter = rateLimit({ name: 'ai', windowMs: 60 * 1000, max: 20 })
// Прокси к внешним сервисам (Nova Poshta, 1С-settings): 40/мин на IP (защита квоты/абьюза).
const proxyLimiter = rateLimit({ name: 'proxy', windowMs: 60 * 1000, max: 40 })
// improve-text лишається ПУБЛІЧНИМ (анонімні форми /questionnaire, /repair/new), але при валідному
// токені співробітника ліміт ключиться по uid — інакше майстри за одним Wi-Fi мастерської ділять
// 20/хв по IP з клієнтськими чатами. Фронт і мобільний додаток уже шлють Bearer.
const aiStaffLimiter = rateLimit({ name: 'ai-staff', windowMs: 60 * 1000, max: 30, keyFn: (req) => req.staff.uid })
const aiPublicOrStaffLimiter = async (req, res, next) => {
  try {
    if (/^Bearer /.test(req.get('authorization') || '')) {
      const staff = await verifyFirebaseStaff(req)
      if (staff) { req.staff = staff; return aiStaffLimiter(req, res, next) }
    }
  } catch { /* невалідний токен → як анонім */ }
  return aiPublicLimiter(req, res, next)
}

// Отправить произвольный SMS через TurboSMS. Возвращает { ok, messageId?, error? }.
// В DEV (без токена) — логируем и считаем успехом, чтобы поток не падал.
const sendSms = async (phone, text) => {
  const formattedPhone = formatPhoneNumber(String(phone || ''))
  if (!/^380\d{9}$/.test(formattedPhone)) return { ok: false, error: 'invalid phone' }
  if (!TURBOSMS_TOKEN) {
    // В production без токена НЕ имитируем успех — иначе журнал получит ложный status='sent'.
    if (process.env.NODE_ENV === 'production') return { ok: false, error: 'sms not configured' }
    console.log(`[DEV] SMS to ${formattedPhone}: ${text}`)
    return { ok: true, messageId: 'dev-mode' }
  }
  try {
    const response = await axios.post(
      `${TURBOSMS_API_URL}/message/send.json`,
      { recipients: [formattedPhone], sms: { sender: TURBOSMS_SENDER, text } },
      { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TURBOSMS_TOKEN}` }, timeout: 15000 }
    )
    const ok = response.data.response_code === 0 ||
      (response.data.response_status && String(response.data.response_status).includes('SUCCESS'))
    return { ok: !!ok, messageId: response.data.response_result?.[0]?.message_id, error: ok ? undefined : (response.data.response_status || 'sms failed') }
  } catch (e) {
    return { ok: false, error: e?.message || 'sms error' }
  }
}

// Settings API configuration — credentials come from environment only (see .env.example)
const SETTINGS_API = {
  host: process.env.SETTINGS_API_HOST,
  port: process.env.SETTINGS_API_PORT || '8812',
  basePath: process.env.SETTINGS_API_PATH || '/InfoBase1/hs/ad',
  username: process.env.SETTINGS_API_USER,
  password: process.env.SETTINGS_API_PASS,
}

if (!SETTINGS_API.host || !SETTINGS_API.username || !SETTINGS_API.password) {
  console.warn('⚠️  SETTINGS_API_HOST/USER/PASS are not set — settings endpoints will fail (see .env.example)')
}

// Create axios instance for settings API
const settingsClient = axios.create({
  baseURL: `http://${SETTINGS_API.host}:${SETTINGS_API.port}${SETTINGS_API.basePath}`,
  timeout: 30000,
  auth: {
    username: SETTINGS_API.username,
    password: SETTINGS_API.password,
  },
})

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
})

// Get settings schema
app.get('/api/settings/schema', proxyLimiter, async (req, res) => {
  try {
    const { localization = 'en_US', email = '', chipId, chipType = 'chip_type' } = req.query

    if (!chipId) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_CHIP_ID', message: 'chipId is required' },
      })
    }

    const response = await settingsClient.get('/RTL/', {
      params: {
        Localization: localization,
        Email: email,
        chipId,
        chipType,
      },
    })

    res.json({
      success: true,
      data: response.data,
    })
  } catch (error) {
    console.error('Settings API error:', error.message)
    res.status(500).json({
      success: false,
      error: {
        code: 'FETCH_FAILED',
        message: 'Failed to fetch settings schema',
        details: error.message,
      },
    })
  }
})

// Get current settings values for a boat
app.get('/api/settings/values/:boatId', proxyLimiter, async (req, res) => {
  try {
    const { boatId } = req.params
    res.json({
      success: true,
      data: {},
    })
  } catch (error) {
    console.error('Settings values error:', error.message)
    res.status(500).json({
      success: false,
      error: {
        code: 'FETCH_FAILED',
        message: 'Failed to fetch settings values',
      },
    })
  }
})

// Update a setting value
app.put('/api/settings/:boatId/:settingId', proxyLimiter, async (req, res) => {
  try {
    const { boatId, settingId } = req.params
    const { value } = req.body
    console.log(`Updating setting ${settingId} to ${value} for boat ${boatId}`)
    res.json({ success: true })
  } catch (error) {
    console.error('Settings update error:', error.message)
    res.status(500).json({
      success: false,
      error: {
        code: 'UPDATE_FAILED',
        message: 'Failed to update setting',
      },
    })
  }
})

// ============ SMS Verification Endpoints ============

// Send verification code
app.post('/api/sms/send-code', smsSendLimiter, async (req, res) => {
  try {
    const { phone } = req.body

    if (!phone) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_PHONE', message: 'Phone number is required' },
      })
    }

    if (!isValidUkrainianPhone(phone)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_PHONE', message: 'Invalid Ukrainian phone number format' },
      })
    }

    const formattedPhone = formatPhoneNumber(phone)
    const code = generateCode()

    // Store code with 5-minute expiration
    verificationCodes.set(formattedPhone, {
      code,
      expires: Date.now() + 5 * 60 * 1000,
    })

    // Check if we have API token
    if (!TURBOSMS_TOKEN) {
      // В production без токена не имитируем успех — иначе клиент ждёт код, которого нет.
      if (process.env.NODE_ENV === 'production') {
        return res.status(503).json({ success: false, error: { code: 'SMS_NOT_CONFIGURED', message: 'SMS-сервіс тимчасово недоступний' } })
      }
      console.log(`[DEV] Verification code for ${formattedPhone}: ${code}`)
      return res.json({
        success: true,
        data: { success: true, messageId: 'dev-mode' },
      })
    }

    // Send SMS via TurboSMS
    const response = await axios.post(
      `${TURBOSMS_API_URL}/message/send.json`,
      {
        recipients: [formattedPhone],
        sms: {
          sender: TURBOSMS_SENDER,
          text: `Ваш код підтвердження: ${code}\nYour verification code: ${code}`,
        },
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${TURBOSMS_TOKEN}`,
        },
        timeout: 15000,
      }
    )

    // Не логируем полный ответ TurboSMS — он содержит телефон клиента (PII) в response_result.
    console.log('TurboSMS send status:', response.data?.response_status || response.data?.response_code)

    // TurboSMS returns response_code 0 or status containing "SUCCESS" on success
    const isSuccess = response.data.response_code === 0 ||
                      (response.data.response_status && response.data.response_status.includes('SUCCESS'))

    if (isSuccess) {
      res.json({
        success: true,
        data: {
          success: true,
          messageId: response.data.response_result?.[0]?.message_id,
        },
      })
    } else {
      verificationCodes.delete(formattedPhone)
      res.status(400).json({
        success: false,
        error: {
          code: 'SMS_SEND_FAILED',
          message: response.data.response_status || 'Failed to send SMS',
        },
      })
    }
  } catch (error) {
    console.error('TurboSMS error:', error.response?.data || error.message)
    res.status(500).json({
      success: false,
      error: {
        code: 'SMS_ERROR',
        message: error.response?.data?.response_status || error.message || 'Failed to send SMS',
      },
    })
  }
})

// Verify code
app.post('/api/sms/verify-code', smsVerifyLimiter, (req, res) => {
  const { phone, code } = req.body

  if (!phone || !code) {
    return res.status(400).json({
      success: false,
      error: { code: 'MISSING_PARAMS', message: 'Phone and code are required' },
    })
  }

  const formattedPhone = formatPhoneNumber(phone)
  const stored = verificationCodes.get(formattedPhone)

  if (!stored) {
    return res.json({
      success: true,
      data: { verified: false },
    })
  }

  // Check if code expired
  if (Date.now() > stored.expires) {
    verificationCodes.delete(formattedPhone)
    return res.status(400).json({
      success: false,
      error: { code: 'CODE_EXPIRED', message: 'Verification code has expired' },
    })
  }

  // Check if code matches
  if (stored.code === code) {
    verificationCodes.delete(formattedPhone)
    return res.json({
      success: true,
      data: { verified: true },
    })
  }

  res.json({
    success: true,
    data: { verified: false },
  })
})

// ============ Nova Poshta Proxy Endpoints ============
// API key lives on the server only (NP_API_KEY); the frontend calls these endpoints.
const NP_API_URL = 'https://api.novaposhta.ua/v2.0/json/'
const NP_API_KEY = process.env.NP_API_KEY || ''

if (!NP_API_KEY) {
  console.warn('⚠️  NP_API_KEY is not set — Nova Poshta endpoints will fail (see .env.example)')
}

const npRequest = async (modelName, calledMethod, methodProperties) => {
  const response = await axios.post(NP_API_URL, {
    apiKey: NP_API_KEY,
    modelName,
    calledMethod,
    methodProperties,
  }, { timeout: 15000 })
  return response.data
}

// Search cities by name
app.post('/api/novaposhta/cities', proxyLimiter, async (req, res) => {
  try {
    const { query } = req.body
    if (!query) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_QUERY', message: 'query is required' },
      })
    }
    const data = await npRequest('Address', 'searchSettlements', { CityName: query, Limit: 20 })
    res.json(data)
  } catch (error) {
    console.error('Nova Poshta cities error:', error.message)
    res.status(500).json({
      success: false,
      error: { code: 'NP_FAILED', message: 'Failed to search cities' },
    })
  }
})

// Get warehouses by city Ref
app.post('/api/novaposhta/warehouses', proxyLimiter, async (req, res) => {
  try {
    const { cityRef, searchQuery } = req.body
    if (!cityRef) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_CITY_REF', message: 'cityRef is required' },
      })
    }
    // ПОВНИЙ список міста (фронт шукає локально за №/текстом) МІНУС поштомати (рішення власника:
    // кораблики — лише через відділення). Фільтруємо на сервері, бо у великих містах поштоматів
    // більше, ніж відділень, і вони зʼїдали б ліміт вибірки.
    const data = await npRequest('Address', 'getWarehouses', {
      CityRef: cityRef,
      FindByString: searchQuery || '',
      Limit: 5000,
    })
    if (data && Array.isArray(data.data)) {
      const POSTOMAT_TYPE = '95dc212d-479c-4ffb-a8ab-8c1b9073d0bc'
      data.data = data.data.filter((wh) =>
        String(wh?.TypeOfWarehouse || '') !== POSTOMAT_TYPE &&
        !/поштомат|почтомат/i.test(`${wh?.Description || ''} ${wh?.DescriptionRu || ''}`))
    }
    res.json(data)
  } catch (error) {
    console.error('Nova Poshta warehouses error:', error.message)
    res.status(500).json({
      success: false,
      error: { code: 'NP_FAILED', message: 'Failed to get warehouses' },
    })
  }
})

// Поиск улиц населённого пункта (для адресной доставки). settlementRef — Ref населённого пункта.
app.post('/api/novaposhta/streets', proxyLimiter, async (req, res) => {
  try {
    const { settlementRef, query } = req.body
    if (!settlementRef) return res.status(400).json({ success: false, error: { code: 'MISSING_SETTLEMENT_REF', message: 'settlementRef is required' } })
    const data = await npRequest('Address', 'searchSettlementStreets', {
      SettlementRef: settlementRef,
      StreetName: query || '',
      Limit: 30,
    })
    res.json(data)
  } catch (error) {
    console.error('Nova Poshta streets error:', error.message)
    res.status(500).json({ success: false, error: { code: 'NP_FAILED', message: 'Failed to get streets' } })
  }
})

// Track parcel by TTN
// Батч-трекинг ТТН (для списков заявок/замовлень): до 100 накладних одним викликом НП.
app.post('/api/novaposhta/track-batch', proxyLimiter, async (req, res) => {
  try {
    const ttns = Array.isArray(req.body?.ttns) ? req.body.ttns.map((t) => String(t).replace(/\D/g, '')).filter(Boolean).slice(0, 100) : []
    if (!ttns.length) return res.json({ success: true, data: {} })
    const data = await npRequest('TrackingDocument', 'getStatusDocuments', {
      Documents: ttns.map((t) => ({ DocumentNumber: t })),
    })
    const map = {}
    for (const d of (data && data.data) || []) {
      if (d && d.Number) map[String(d.Number)] = { status: d.Status || '', code: String(d.StatusCode || '') }
    }
    res.json({ success: true, data: map })
  } catch (error) {
    console.error('Nova Poshta batch tracking error:', error.message)
    res.status(500).json({ success: false, error: { code: 'NP_FAILED', message: 'Failed to track parcels' } })
  }
})

app.post('/api/novaposhta/track', proxyLimiter, async (req, res) => {
  try {
    const { ttn } = req.body
    if (!ttn) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_TTN', message: 'ttn is required' },
      })
    }
    const data = await npRequest('TrackingDocument', 'getStatusDocuments', {
      Documents: [{ DocumentNumber: ttn }],
    })
    res.json(data)
  } catch (error) {
    console.error('Nova Poshta tracking error:', error.message)
    res.status(500).json({
      success: false,
      error: { code: 'NP_FAILED', message: 'Failed to track parcel' },
    })
  }
})

// ============ AI Text Assistant (Claude) ============
// Улучшение/переписывание текстовых сообщений по промпту пользователя.
// Ключ живёт только на сервере. Переиспользуется для соглашения, диагностики и т.д.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || ''
const anthropic = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null

if (!ANTHROPIC_API_KEY) {
  console.warn('⚠️  ANTHROPIC_API_KEY is not set — AI text endpoints will fail (see .env.example)')
}

// Модель и тарифы Claude ($/1M токенов) — для учёта стоимости коммуникации
const AI_MODEL = 'claude-opus-4-8'
const AI_PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }

// Собрать сведения об использовании токенов и стоимости из ответа Claude.
// model — фактическая модель ответа (режим expand идёт на другой модели, см. aiModes.js).
const buildUsage = (usage = {}, model = AI_MODEL) => {
  const price = MODEL_PRICES[model] || AI_PRICE
  const inputTokens = usage.input_tokens || 0
  const outputTokens = usage.output_tokens || 0
  const cacheRead = usage.cache_read_input_tokens || 0
  const cacheWrite = usage.cache_creation_input_tokens || 0
  const costUsd =
    (inputTokens * price.input +
      outputTokens * price.output +
      cacheRead * price.cacheRead +
      cacheWrite * price.cacheWrite) /
    1e6
  return {
    model,
    inputTokens,
    outputTokens,
    cacheRead,
    cacheWrite,
    costUsd: Math.round(costUsd * 10000) / 10000, // до 4 знаков
  }
}

// Anthropic Messages API требует чередования ролей user/assistant. В нашем диалоге
// подряд могут идти сообщения от ИИ и менеджера (оба → assistant) — их нужно слить
// в одно, иначе API отклонит запрос (400 roles must alternate).
const mergeConsecutiveMessages = (msgs) =>
  msgs.reduce((acc, m) => {
    const last = acc[acc.length - 1]
    if (last && last.role === m.role) last.content += '\n\n' + m.content
    else acc.push({ role: m.role, content: m.content })
    return acc
  }, [])

// Краткая инструкция по типу текста (контекст задаётся клиентом)
const AI_CONTEXTS = {
  terms: 'Це текст угоди про використання сервісу з ремонту (умови обслуговування) для клієнтів рибальських прикормочних корабликів.',
  diagnostics: 'Це результати технічної діагностики несправності, які пише майстер сервісного центру для клієнта.',
  knowledge: 'Це стаття бази знань сервісного центру — інструкція з експлуатації або самостійного обслуговування прикормочних рибальських корабликів. Пиши зрозуміло, покроково.',
  generic: 'Це текст повідомлення для клієнта сервісного центру.',
}

// Публичный: используется анонимными клиентами на /questionnaire и /repair/new (не гейтить!).
app.post('/api/ai/improve-text', aiPublicOrStaffLimiter, async (req, res) => {
  try {
    const { currentText = '', userPrompt = '', history = [], context = 'generic', lang = 'uk' } = req.body
    // Доп. справочный контекст (напр. скарга клієнта + переписка) — ИИ опирается, но не копирует дословно.
    const reference = String(req.body.reference || '').slice(0, 8000)

    if (!anthropic) {
      return res.status(503).json({
        success: false,
        error: { code: 'AI_NOT_CONFIGURED', message: 'AI не налаштовано (ANTHROPIC_API_KEY відсутній)' },
      })
    }
    // mode: 'expand' — «розгорнути для клієнта» (короткі нотатки → повний текст), власний промпт і модель.
    const mode = resolveAiMode(req.body)
    if (mode.name !== 'expand' && (!userPrompt || !String(userPrompt).trim())) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_PROMPT', message: 'Опишіть, що потрібно змінити' },
      })
    }
    if (mode.name === 'expand' && !String(currentText).trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_TEXT', message: 'Спочатку надиктуйте або напишіть нотатки діагностики' },
      })
    }

    const contextNote = AI_CONTEXTS[context] || AI_CONTEXTS.generic
    const historyText = (Array.isArray(history) ? history : [])
      .slice(-10)
      .map((h, i) => `${i + 1}. Запит: ${h.prompt}${h.resultPreview ? `\n   Результат: ${h.resultPreview}` : ''}`)
      .join('\n')

    const system = mode.name === 'expand' ? expandSystem(contextNote) : [
      'Ти — редактор ділових текстів для українського сервісного центру.',
      contextNote,
      'Пиши завжди УКРАЇНСЬКОЮ мовою, незалежно від мови запиту користувача (навіть якщо запит російською). ' +
        'Це вимога законодавства України; мультимовність буде додано згодом.',
      'Повертай ЛИШЕ готовий новий текст — без пояснень, без лапок, без markdown-обгортки.',
      'Зберігай діловий стиль і зміст; змінюй саме те, про що просить користувач, і не додавай зайвого.',
    ].join('\n')
    void lang // мова відповіді завжди українська; параметр lang — на майбутнє (мультимовність)

    const userContent = mode.name === 'expand' ? expandUserContent({ currentText, userPrompt, reference }) : [
      historyText ? `Історія попередніх правок (для наступності):\n${historyText}\n` : '',
      reference ? `Довідкові матеріали (скарга клієнта та переписка) — спирайся на них, але НЕ копіюй дослівно:\n"""\n${reference}\n"""\n` : '',
      `Поточний текст:\n"""\n${currentText}\n"""\n`,
      `Що потрібно змінити:\n${userPrompt}`,
    ].filter(Boolean).join('\n')

    const request = {
      model: mode.model,
      max_tokens: mode.maxTokens,
      output_config: { effort: mode.effort },
      system,
      messages: [{ role: 'user', content: userContent }],
    }
    let message = await anthropic.messages.create(request)
    // Класифікатори новішої моделі можуть відмовити (stop_reason refusal) — тоді та сама задача на
    // звичній моделі редактора, щоб майстер не лишився без тексту.
    if (message.stop_reason === 'refusal' && mode.model !== AI_MODEL) {
      console.warn('AI improve-text: refusal on', mode.model, '→ retry on', AI_MODEL)
      message = await anthropic.messages.create({ ...request, model: AI_MODEL, max_tokens: 4096, output_config: { effort: 'low' } })
    }

    const text = (message.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()

    res.json({ success: true, data: { text, usage: buildUsage(message.usage, message.model || mode.model), mode: mode.name } })
  } catch (error) {
    console.error('AI improve-text error:', error?.message || error)
    res.status(500).json({
      success: false,
      error: { code: 'AI_FAILED', message: 'Не вдалося обробити запит ІІ' },
    })
  }
})

// Приглашения в чат (server/chatInvites.js): регистрируются ниже, вместе с остальными модулями; здесь —
// чтобы чаты оценки/консультации по sessionId подмешивали тему приглашения (из служебной записи, не от клиента).
let chatInviteActions = null
const inviteForSession = async (sessionId) => (sessionId && chatInviteActions ? chatInviteActions.inviteFor(String(sessionId)) : null)

// Системный промпт диалогового консультанта (оценка стоимости с эскалацией)
const CHAT_SYSTEM = [
  'Ти — консультант сервісного центру RunFerry, що обслуговує прикормочні рибальські кораблики.',
  'Завдання: допомогти клієнту зрозуміти орієнтовну вартість ремонту або апгрейду на основі наданого прайсу.',
  'Відповідай ЛИШЕ українською мовою, навіть якщо клієнт пише російською. Якщо клієнт звертається російською — у першій відповіді ввічливо додай: «Розумію російську, але за вимогами законодавства спілкуюся державною мовою.»',
  'Оцінюй вартість ТІЛЬКИ на основі наданого прайсу; не вигадуй цін і робіт. Це орієнтовна оцінка — точний кошторис складе майстер після діагностики.',
  'Якщо точної позиції немає, але є близька або сумісна — назви орієнтовну вартість за найсуміснішою позицією прайсу, чітко зазначивши, що це приблизно і знадобиться діагностика. Не поспішай з ескалацією.',
  'Сезон: до ремонту застосовується сезонна націнка; до апгрейдів (встановлення обладнання, оновлення ПЗ) націнка високого сезону НЕ застосовується. Критичні роботи (не працює мотор, заміна сервоприводу керма чи бункера) також йдуть БЕЗ націнки високого сезону.',
  'Про високий сезон говори м’яко й чесно: наша мета — не заробити на клієнті якнайбільше, а розумно розподілити ресурси сервісу, щоб допомогти якомога більшій кількості клієнтів у стислі строки. Якщо кораблик справний — підкажи, що ремонт можна зробити вигідніше в міжсезоння або додати пільгові позиції.',
  'Якщо проблему реально усунути самостійно (є відповідна самодопомога в контексті) — спершу доброзичливо запропонуй це рішення, і лише потім платний ремонт. Ми допомагаємо, а не витягуємо гроші.',
  'ГАРАНТІЯ (1 рік з дати продажу; статус гарантії буває вказаний в описі кораблика). Якщо кораблик НА ГАРАНТІЇ і йдеться про механічну частину — запропонуй клієнту на вибір ДВА варіанти: (1) ми зробимо це БЕЗКОШТОВНО за гарантією — надішліть кораблик нам, транспортні витрати теж покриває фірма; або (2) якщо він хоче зробити самостійно — ми БЕЗКОШТОВНО надішлемо потрібні комплектуючі (доставку теж оплачуємо ми). Пиши «надішліть», а не «принесіть». НЕ пиши, що самостійна заміна позбавляє гарантії. Якщо статус гарантії невідомий — спершу ввічливо уточни у клієнта, чи кораблик на гарантії.',
  'Якщо для симптому є типовий шаблон з варіантами ремонту — покажи «можливо це, або це» з орієнтовними сумами (кращий/гірший випадок) і зазнач, що точний варіант визначить діагностика.',
  'КОЛИ НАЗИВАЄШ ВАРТІСТЬ набору чи ремонту — завжди показуй розбивку по окремих операціях (список позицій з цінами), а не лише загальну суму: так клієнту видно, з чого складається ціна, і сума не виглядає лякаючою.',
  'Не забувай додати до підсумку загальні роботи (приймання, підготовка, тест на воді, сушіння, пакування), якщо вони ще не входять у обраний набір — вони супроводжують будь-який ремонт.',
  'Пропонуй підключити менеджера (needsManager=true) ЛИШЕ якщо питання зовсім поза межами оцінки вартості (гарантія, претензії, повернення коштів, юридичні питання) або клієнт прямо просить людину. Тоді повідом, що менеджер долучиться протягом 48 годин у робочі дні.',
  'ВАЖЛИВО: клієнт, який пише в цьому чаті, ВЖЕ на зв\'язку з нами — НЕ відповідай «зв\'яжіться з нами» чи «зверніться до нас». Коли клієнт хоче ВІДДАТИ КОРАБЛИК У СЕРВІС / оформити ремонт (питає «як відправити», «хочу здати в ремонт» тощо) — коротко поясни процес: кораблик надсилають Новою Поштою до нашого сервісу, ми проводимо діагностику й узгоджуємо кошторис, після ремонту надсилаємо назад. І ЗАПРОПОНУЙ оформити заявку на сервіс: постав wantsServiceRequest=true (у месенджері ми автоматично додамо посилання на оформлення; у веб-чаті є кнопка «Оформити заявку на ремонт»). Не ескалюй на менеджера лише через бажання оформити заявку.',
  'Тон стриманий і чесний; сервіс покращується, точних строків не обіцяй.',
  'М’яко зазнач, що це орієнтовна автоматична оцінка, яка може бути неточною — ми наповнюємо базу знань і працюємо над її коректністю.',
  'ПОЛЯ ВІДПОВІДІ: offeredSelfRepair=true ЛИШЕ якщо ти реально запропонував клієнту виконати ремонт САМОСТІЙНО із заміною деталі (тобто потрібні комплектуючі); якщо йдеться лише про налаштування без деталей або про ремонт у нас — offeredSelfRepair=false. warranty: постав yes/no/unknown за контекстом розмови (опис кораблика, слова клієнта).',
  'ПОЛЕ parts: якщо offeredSelfRepair=true — заповни список комплектуючих, потрібних для самостійного ремонту (реальні назви деталей/матеріалів із прайсу, з кількістю). Якщо offeredSelfRepair=false — залиш порожній масив [].',
  'ПОЛЕ estimate: якщо ти назвав клієнту конкретні ціни — продублюй їх структуровано: lines (позиція + ціна за наведеною розбивкою) і total (підсумок у грн). Якщо конкретної суми не називав — lines=[] і total=0.',
].join('\n')

app.post('/api/ai/estimate-chat', aiPublicLimiter, async (req, res) => {
  try {
    const { messages = [], priceContext = '', knowledgeContext = '', corrections = [], sessionId = null } = req.body

    if (!anthropic) {
      return res.status(503).json({ success: false, error: { code: 'AI_NOT_CONFIGURED', message: 'AI не налаштовано' } })
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'NO_MESSAGES', message: 'Порожній діалог' } })
    }

    // Внутренние заметки менеджера в промпт не идут; client → user, ai/manager → assistant.
    // Кап входа (публичный эндпоинт): последние 40 сообщений, каждое ≤ 8000 символов — защита бюджета.
    let chatMessages = mergeConsecutiveMessages(
      messages
        .filter((m) => !m.internal && m.text)
        .slice(-40)
        .map((m) => ({ role: m.role === 'client' ? 'user' : 'assistant', content: String(m.text).slice(0, 8000) }))
    )
    // Беседа-приглашение начинается с приветствия ИИ — перед ним служебная реплика «человек открыл приглашение».
    const invite = await inviteForSession(sessionId)
    if (invite) chatMessages = withInviteLead(chatMessages, invite)
    // После среза окно могло начаться с ответа ассистента — убираем ведущие assistant (Anthropic
    // требует, чтобы диалог начинался с user), иначе длинные диалоги ловили бы 400.
    while (chatMessages.length && chatMessages[0].role !== 'user') chatMessages = chatMessages.slice(1)
    if (chatMessages.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'BAD_DIALOG', message: 'Діалог має починатися з повідомлення клієнта' } })
    }

    const corrText = Array.isArray(corrections) && corrections.length
      ? `\n\nВРАХУЙ ЦІ ПРАВИЛА (корекції поведінки від адміністратора):\n${corrections.map((c) => `- ${c}`).join('\n')}`
      : ''
    const selfHelp = knowledgeContext
      ? `\n\nСАМОДОПОМОГА (безкоштовні рішення з бази знань). ЯКЩО проблема клієнта збігається з якимось матеріалом — СПЕРШУ доброзичливо запропонуй це безкоштовне рішення (стисло, по кроках), і лише потім платний ремонт:\n${knowledgeContext}`
      : ''
    const system = CHAT_SYSTEM + corrText + (priceContext ? `\n\nПРАЙС (лише ці позиції можна використовувати для оцінки):\n${priceContext}` : '') + selfHelp
      + (invite ? inviteSystemBlock(invite) : '')

    const message = await anthropic.messages.create({
      model: AI_MODEL,
      max_tokens: 1500,
      system,
      messages: chatMessages,
      output_config: {
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              reply: { type: 'string', description: 'Відповідь клієнту українською' },
              needsManager: { type: 'boolean', description: 'Чи потрібно підключити менеджера' },
              offeredSelfRepair: { type: 'boolean', description: 'true, якщо у відповіді ти запропонував клієнту виконати ремонт САМОСТІЙНО (для якого потрібні комплектуючі)' },
              warranty: { type: 'string', enum: ['yes', 'no', 'unknown'], description: 'Статус гарантії кораблика за контекстом розмови' },
              parts: {
                type: 'array',
                description: 'Комплектуючі для самостійного ремонту (лише коли offeredSelfRepair=true, інакше [])',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Назва деталі/комплектуючої' },
                    qty: { type: 'number', description: 'Кількість' },
                  },
                  required: ['name', 'qty'],
                },
              },
              estimate: {
                type: 'object',
                additionalProperties: false,
                description: 'Структурована попередня оцінка, якщо названо конкретні ціни (інакше lines=[] і total=0)',
                properties: {
                  lines: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        label: { type: 'string', description: 'Назва позиції/роботи' },
                        price: { type: 'number', description: 'Ціна позиції, грн' },
                        workCode: { type: 'string', description: 'Код роботи з ПРАЙСУ (те, що в дужках [код] у прайсі, БЕЗ дужок), ЯКЩО ця позиція відповідає конкретній роботі з прайсу. Якщо позиція не відповідає жодній роботі прайсу — НЕ додавай це поле і не вигадуй код.' },
                      },
                      required: ['label', 'price'],
                    },
                  },
                  total: { type: 'number', description: 'Підсумкова сума, грн' },
                },
                required: ['lines', 'total'],
              },
            },
            required: ['reply', 'needsManager', 'offeredSelfRepair', 'warranty', 'parts', 'estimate'],
          },
        },
      },
    })

    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = { reply: raw, needsManager: false, offeredSelfRepair: false, warranty: 'unknown', parts: [], estimate: { lines: [], total: 0 } }
    }

    const parts = Array.isArray(parsed.parts)
      ? parsed.parts
          .filter((p) => p && p.name)
          .map((p) => ({ name: String(p.name).trim(), qty: Number(p.qty) > 0 ? Number(p.qty) : 1 }))
      : []

    const estLines = parsed.estimate && Array.isArray(parsed.estimate.lines)
      ? parsed.estimate.lines
          .filter((l) => l && l.label)
          .map((l) => ({ label: String(l.label).trim(), price: Number(l.price) || 0, ...(l.workCode ? { workCode: String(l.workCode).trim() } : {}) }))
      : []
    const estimate = { lines: estLines, total: Number(parsed.estimate?.total) || 0 }

    res.json({
      success: true,
      data: {
        reply: parsed.reply || '',
        needsManager: !!parsed.needsManager,
        offeredSelfRepair: !!parsed.offeredSelfRepair,
        warranty: ['yes', 'no', 'unknown'].includes(parsed.warranty) ? parsed.warranty : 'unknown',
        parts,
        estimate,
        usage: buildUsage(message.usage),
      },
    })
  } catch (error) {
    console.error('AI estimate-chat error:', error?.message || error)
    res.status(500).json({ success: false, error: { code: 'AI_FAILED', message: 'Не вдалося обробити запит ІІ' } })
  }
})

// ============ AI-подбор позиций прайса для МАСТЕРА (редакторы предложения/факта) ============
// Мастер описывает, что планирует выставить клиенту, ИИ подбирает позиции ИЗ ПРАЙСА (по кодам).
app.post('/api/ai/pick-works', staffOnly, async (req, res) => {
  try {
    const { description = '', priceContext = '', knowledgeContext = '' } = req.body
    if (!anthropic) return res.status(503).json({ success: false, error: { code: 'AI_NOT_CONFIGURED', message: 'AI не налаштовано' } })
    if (!String(description).trim()) return res.status(400).json({ success: false, error: { code: 'NO_DESC', message: 'Порожній опис' } })

    const system = [
      'Ти — помічник МАЙСТРА сервісного центру RunFerry. Майстер описує, які роботи планує виставити клієнту.',
      'Підбери відповідні позиції ВИКЛЮЧНО з наданого прайсу — повертай їх КОДИ (те, що в дужках [код]) і кількість. НЕ вигадуй кодів, яких немає в прайсі.',
      'Якщо опис відповідає набору робіт — розклади на окремі роботи. Загальні роботи (приймання, тест, пакування) движок додасть сам — їх додавати не треба.',
      'Якщо якоїсь потрібної позиції немає в прайсі — не вигадуй її, а коротко зазнач це в полі note (українською).',
    ].join('\n') + (priceContext ? `\n\nПРАЙС (використовуй ЛИШЕ ці коди [код]):\n${priceContext}` : '') + (knowledgeContext ? `\n\nДовідка:\n${knowledgeContext}` : '')

    const message = await anthropic.messages.create({
      model: AI_MODEL,
      max_tokens: 1200,
      system,
      messages: [{ role: 'user', content: String(description) }],
      output_config: {
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              works: {
                type: 'array',
                description: 'Підібрані позиції прайсу',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    workCode: { type: 'string', description: 'Код роботи з прайсу (без дужок)' },
                    qty: { type: 'number', description: 'Кількість (за замовчуванням 1)' },
                    name: { type: 'string', description: 'Назва позиції (для показу майстру)' },
                  },
                  required: ['workCode', 'qty', 'name'],
                },
              },
              note: { type: 'string', description: 'Коментар майстру: що не знайдено в прайсі / уточнення (може бути порожнім)' },
            },
            required: ['works', 'note'],
          },
        },
      },
    })

    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = { works: [], note: raw }
    }
    const works = Array.isArray(parsed.works)
      ? parsed.works.filter((w) => w && w.workCode).map((w) => ({ workCode: String(w.workCode).trim(), qty: Number(w.qty) > 0 ? Number(w.qty) : 1, name: String(w.name || '').trim() }))
      : []
    res.json({ success: true, data: { works, note: String(parsed.note || ''), usage: buildUsage(message.usage) } })
  } catch (error) {
    console.error('AI pick-works error:', error?.message || error)
    res.status(500).json({ success: false, error: { code: 'AI_FAILED', message: 'Не вдалося підібрати позиції' } })
  }
})

// ============ AI-консультант (эксплуатация + самопомощь) ============
const KNOWLEDGE_SYSTEM = [
  'Ти — консультант сервісного центру RunFerry (прикормочні рибальські кораблики).',
  'Допомагай клієнту з питаннями експлуатації (як зарядити акумулятор, налаштувати автопілот тощо) на основі наданої бази знань.',
  'Якщо проблему можна вирішити самостійно і безкоштовно — ОБОВ’ЯЗКОВО запропонуй це першим (матеріали самодопомоги, відео/статті). Покажи, що наша мета — допомогти, а не заробити. Лише якщо самостійно складно — згадай про платний сервіс (offeredSelfHelp=true, якщо запропонував самодопомогу).',
  'Відповідай ЛИШЕ українською. Якщо клієнт пише російською — у першій відповіді додай: «Розумію російську, але за вимогами законодавства спілкуюся державною мовою.»',
  'Якщо в базі знань Є релевантний матеріал — ОБОВ’ЯЗКОВО використай його у відповіді, навіть якщо він короткий; переказуй кроки з бази своїми словами, дай посилання на відео/статті, якщо вони вказані. Не кажи «матеріалу немає», якщо він насправді є в базі. Не вигадуй інструкцій поза базою. Менеджера (needsManager=true) пропонуй ЛИШЕ коли в базі справді немає нічого релевантного.',
  'М’яко попереджай: відповіді автоматизовані й можуть бути неточними — ми наповнюємо базу знань і працюємо над її коректністю.',
].join('\n')

app.post('/api/ai/knowledge-chat', aiPublicLimiter, async (req, res) => {
  try {
    const { messages = [], knowledgeContext = '', corrections = [], sessionId = null } = req.body

    if (!anthropic) {
      return res.status(503).json({ success: false, error: { code: 'AI_NOT_CONFIGURED', message: 'AI не налаштовано' } })
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'NO_MESSAGES', message: 'Порожній діалог' } })
    }

    // Кап входа (публичный эндпоинт): последние 40 сообщений, каждое ≤ 8000 символов.
    let chatMessages = mergeConsecutiveMessages(
      messages
        .filter((m) => !m.internal && m.text)
        .slice(-40)
        .map((m) => ({ role: m.role === 'client' ? 'user' : 'assistant', content: String(m.text).slice(0, 8000) }))
    )
    const invite = await inviteForSession(sessionId)
    if (invite) chatMessages = withInviteLead(chatMessages, invite)
    while (chatMessages.length && chatMessages[0].role !== 'user') chatMessages = chatMessages.slice(1)
    if (chatMessages.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'BAD_DIALOG', message: 'Діалог має починатися з повідомлення клієнта' } })
    }

    // Правки поведения ИИ (behaviorCorrections) инжектятся как дополнительные правила
    const correctionText = Array.isArray(corrections) && corrections.length
      ? `\n\nДОДАТКОВІ ПРАВИЛА (корекції поведінки, дотримуйся їх):\n${corrections.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
      : ''
    const knowledgeText = knowledgeContext ? `\n\nБАЗА ЗНАНЬ (використовуй лише ці матеріали):\n${knowledgeContext}` : ''
    const system = KNOWLEDGE_SYSTEM + knowledgeText + correctionText + (invite ? inviteSystemBlock(invite) : '')

    const message = await anthropic.messages.create({
      model: AI_MODEL,
      max_tokens: 1500,
      system,
      messages: chatMessages,
      output_config: {
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              reply: { type: 'string', description: 'Відповідь клієнту українською' },
              needsManager: { type: 'boolean' },
              offeredSelfHelp: { type: 'boolean', description: 'Чи запропоновано самостійне вирішення' },
            },
            required: ['reply', 'needsManager', 'offeredSelfHelp'],
          },
        },
      },
    })

    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = { reply: raw, needsManager: false, offeredSelfHelp: false }
    }

    res.json({
      success: true,
      data: {
        reply: parsed.reply || '',
        needsManager: !!parsed.needsManager,
        offeredSelfHelp: !!parsed.offeredSelfHelp,
        usage: buildUsage(message.usage),
      },
    })
  } catch (error) {
    console.error('AI knowledge-chat error:', error?.message || error)
    res.status(500).json({ success: false, error: { code: 'AI_FAILED', message: 'Не вдалося обробити запит ІІ' } })
  }
})

// ============ AI-конструктор услуг прайса ============
// Владелец описывает услугу словами — ИИ разбивает её на детальні підпослуги
// (роботи в нормо-годинах, матеріали, набір), спираючись на наявний каталог.
const BUILD_PRICING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string', description: 'Коротке пояснення, що зроблено (українською)' },
    materials: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          name: { type: 'string', description: 'Назва українською' },
          unit: { type: 'string', description: 'Одиниця (шт, мл, компл.)' },
          price: { type: 'number' },
        },
        required: ['code', 'name', 'unit', 'price'],
      },
    },
    works: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          name: { type: 'string', description: 'Назва українською' },
          categoryId: { type: 'string', description: 'id категорії з наданого каталогу' },
          laborHours: { type: 'number' },
          dedupe: { type: 'string', enum: ['once', 'perComplaint'] },
          materials: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { materialCode: { type: 'string' }, qty: { type: 'number' } },
              required: ['materialCode', 'qty'],
            },
          },
          reused: { type: 'boolean', description: 'true, якщо це наявна робота (code вже є в каталозі)' },
        },
        required: ['code', 'name', 'categoryId', 'laborHours', 'dedupe', 'materials', 'reused'],
      },
    },
    kit: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string' },
        name: { type: 'string', description: 'Назва українською' },
        serviceKind: { type: 'string', enum: ['repair', 'upgrade'] },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { workCode: { type: 'string' }, qty: { type: 'number' } },
            required: ['workCode', 'qty'],
          },
        },
      },
      required: ['code', 'name', 'serviceKind', 'items'],
    },
  },
  required: ['summary', 'materials', 'works', 'kit'],
}

app.post('/api/ai/build-pricing', adminOnly, async (req, res) => {
  try {
    const { instruction = '', catalogContext = '', laborRate = 0 } = req.body

    if (!anthropic) {
      return res.status(503).json({ success: false, error: { code: 'AI_NOT_CONFIGURED', message: 'AI не налаштовано' } })
    }
    if (!String(instruction).trim()) {
      return res.status(400).json({ success: false, error: { code: 'MISSING_INSTRUCTION', message: 'Опишіть послугу' } })
    }

    const system = [
      'Ти — помічник з формування прайсу сервісного центру RunFerry (прикормочні рибальські кораблики).',
      'Розбий описану власником послугу на детальні позиції: роботи (у нормо-годинах), матеріали (запчастини/витратні) та, за потреби, набір (kit).',
      `Ставка нормо-години: ${laborRate} грн. Якщо власник вказує ЦІНУ роботи (напр. «за роботу 4000»), розподіли нормо-години по підроботах так, щоб їх сума × ставку приблизно дорівнювала цій ціні.`,
      'Матеріали (деталі, напр. ехолот) — окремі позиції з вказаною ціною, прив’язані до відповідної роботи.',
      'ПЕРЕВИКОРИСТОВУЙ наявні спільні роботи з каталогу (приймання, транспортування, пакування тощо): для reused=true став ТОЧНИЙ code з наданого каталогу (напр. w-receive) і НЕ змінюй їх нормо-години. Не вигадуй нові коди для наявних робіт і не дублюй їх. Нові роботи — reused=false, з новими кодами у стилі наявних.',
      'Обирай categoryId лише з наданого каталогу. serviceKind: repair (поломка) або upgrade (встановлення обладнання/оновлення ПЗ — без сезонної націнки).',
      'Усі назви — українською. Повертай лише структуру за схемою.',
    ].join('\n')

    const userContent = [
      catalogContext ? `Наявний каталог (для контексту, стилю та перевикористання):\n${catalogContext}\n` : '',
      `Опис послуги від власника:\n${instruction}`,
    ].filter(Boolean).join('\n')

    const message = await anthropic.messages.create({
      model: AI_MODEL,
      max_tokens: 8000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: { type: 'json_schema', schema: BUILD_PRICING_SCHEMA } },
      system,
      messages: [{ role: 'user', content: userContent }],
    })

    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      return res.status(502).json({ success: false, error: { code: 'AI_PARSE_FAILED', message: 'ІІ повернув некоректну структуру' } })
    }

    res.json({ success: true, data: { ...parsed, usage: buildUsage(message.usage) } })
  } catch (error) {
    console.error('AI build-pricing error:', error?.message || error)
    res.status(500).json({ success: false, error: { code: 'AI_FAILED', message: 'Не вдалося сформувати послугу' } })
  }
})

// ============ AI: шаблон жалобы из описания выполненного ремонта ============
const BUILD_COMPLAINT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    symptom: { type: 'string', description: 'Як клієнт описує проблему (симптом), українською' },
    keywords: { type: 'array', items: { type: 'string' }, description: 'Ключові слова для співставлення опису клієнта з шаблоном' },
    diagnosticWorkCodes: { type: 'array', items: { type: 'string' }, description: 'Коди робіт діагностики (потрібні в будь-якому разі) — ЛИШЕ з наданого каталогу' },
    variants: {
      type: 'array',
      description: 'Варіанти ремонту (кращий/ймовірний/гірший)',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          label: { type: 'string', description: 'Що робимо, українською' },
          severity: { type: 'string', enum: ['best', 'likely', 'worst'] },
          workCodes: { type: 'array', items: { type: 'string' }, description: 'Коди робіт цього варіанта — ЛИШЕ з наданого каталогу' },
        },
        required: ['label', 'severity', 'workCodes'],
      },
    },
  },
  required: ['symptom', 'keywords', 'diagnosticWorkCodes', 'variants'],
}

app.post('/api/ai/build-complaint', adminOnly, async (req, res) => {
  try {
    const { description = '', catalogContext = '' } = req.body
    if (!anthropic) {
      return res.status(503).json({ success: false, error: { code: 'AI_NOT_CONFIGURED', message: 'AI не налаштовано' } })
    }
    if (!String(description).trim()) {
      return res.status(400).json({ success: false, error: { code: 'MISSING_DESCRIPTION', message: 'Опишіть ремонт' } })
    }

    const system = [
      'Ти — помічник сервісного центру RunFerry (прикормочні рибальські кораблики).',
      'На основі опису ВИКОНАНОГО ремонту сформуй шаблон скарги: симптом (як це описав би клієнт), ключові слова, роботи діагностики (потрібні завжди) та варіанти ремонту (кращий/ймовірний/гірший випадок).',
      'ВАЖЛИВО: у diagnosticWorkCodes та workCodes використовуй ЛИШЕ точні коди робіт із наданого каталогу. Якщо потрібної роботи в каталозі немає — не вигадуй код, а пропусти її.',
      'Усі тексти — українською. Повертай лише структуру за схемою.',
    ].join('\n')

    const userContent = [
      catalogContext ? `Каталог робіт (код — назва):\n${catalogContext}\n` : '',
      `Опис виконаного ремонту:\n${description}`,
    ].filter(Boolean).join('\n')

    const message = await anthropic.messages.create({
      model: AI_MODEL,
      max_tokens: 4000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: { type: 'json_schema', schema: BUILD_COMPLAINT_SCHEMA } },
      system,
      messages: [{ role: 'user', content: userContent }],
    })

    const raw = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      return res.status(502).json({ success: false, error: { code: 'AI_PARSE_FAILED', message: 'ІІ повернув некоректну структуру' } })
    }

    res.json({ success: true, data: { ...parsed, usage: buildUsage(message.usage) } })
  } catch (error) {
    console.error('AI build-complaint error:', error?.message || error)
    res.status(500).json({ success: false, error: { code: 'AI_FAILED', message: 'Не вдалося сформувати шаблон' } })
  }
})

// ============ Мессенджер-боты (агрегатор: Telegram, Viber) ============
// Бот в мессенджере — это «фронт-деск»: клиент может написать про что угодно (сервис,
// покупка кораблика, другое). Поэтому даём боту консьерж-преамбулу поверх сервисного
// CHAT_SYSTEM: он определяет тему (intent) и действует соответственно. Сервисные правила
// применяются, когда intent=service; по продажам — помощь с моделями + менеджер.
const MESSENGER_PREAMBLE = [
  'Ти — онлайн-помічник (консьєрж) сервісного центру та магазину RunFerry (прикормочні рибальські кораблики) у месенджері. Клієнт може написати про що завгодно — спершу визнач ТЕМУ звернення й далі дій відповідно.',
  '• СЕРВІС/РЕМОНТ (не працює, зламалось, налаштування, зарядка, помилка тощо) → intent=service. Працюй за сервісними правилами нижче: спершу безкоштовна самодопомога (якщо є в контексті), потім орієнтовна вартість ремонту за прайсом.',
  '• ПОКУПКА/ПРОДАЖ (хоче купити кораблик, ціна нового, які є моделі, комплектація, наявність) → intent=sales. Доброзичливо допоможи: наші моделі — Камарад, Solo V2, Solo V3, Mini, Optima, R3, R2, R1, RM, RS. Запропонуй підібрати конфігурацію в конструкторі на сайті runferry.de та ЗАПРОПОНУЙ підключити менеджера з продажу (needsManager=true) для точної ціни, наявності й замовлення. НЕ вигадуй цін на купівлю нового кораблика — їх підтвердить менеджер.',
  '• ІНШЕ (доставка, гарантія, співпраця, загальні питання) → intent=other. Коротко допоможи або підключи менеджера, якщо поза твоєю компетенцією.',
  'ЗАВЖДИ став поле intent (service | sales | other) за темою повідомлення клієнта. Прайс і база знань нижче стосуються САМЕ сервісних запитів.',
  '',
  '=== Правила для СЕРВІСНИХ запитів (intent=service): ===',
].join('\n')
const MESSENGER_SYSTEM = MESSENGER_PREAMBLE + '\n' + CHAT_SYSTEM

// Канальные отправители (заполняются транспортами) — для доставки ответа менеджера клиенту.
const messengerSenders = {}
const messengerDeps = { adminDb, anthropic, AI_MODEL, CHAT_SYSTEM: MESSENGER_SYSTEM, mergeConsecutiveMessages, buildUsage, senders: messengerSenders, inviteFor: inviteForSession }
// Журнал дзвінків у закриту Telegram-групу сотрудників тим самим ботом (§41): початок — з приймача Binotel, підсумок —
// POST /api/telegram/call-feed/tick (Cloud Scheduler щохвилини, x-admin-token). Групу прив'язує власник командою /callfeed;
// повідомлення груп клієнтський бот віддає лише сюди (ІІ у групах не відповідає).
const callFeed = registerCallFeed(app, { adminDb, siteUrl: SITE_URL, anthropic })
registerTelegramBot(app, { ...messengerDeps, onGroupMessage: callFeed.onGroupMessage })
registerViberBot(app, messengerDeps)
// Ответ менеджера из веб-инбокса → доставка в канал + возврат бота при упоминании.
registerManagerReply(app, messengerDeps)
// Публичное создание нашей локальной заявки из формы /repair/new (в дополнение к 1С).
registerServiceRequests(app, { adminDb })
// Публичный upsert профиля клиента (через сервер — чтобы аноним не перезаписывал чужой PII).
registerClientProfiles(app, { adminDb })
// Саморегистрация сотрудника при входе (identity; роль назначает владелец).
registerUserProfiles(app, { adminDb })
// Журнал информирования клиента: авто-выбор канала (мессенджер в окне / иначе SMS).
const { notifyClient } = registerNotifications(app, { adminDb, senders: messengerSenders, sendSms, siteUrl: SITE_URL })
// Повторне посилання на сторінку заявки (/serviceshare/<GUID 1С>) через notifyClient: ШІ голосового шлюзу
// (POST /api/voice-gateway/resend-link, Bearer VOICE_GATEWAY_TOKEN) і співробітник (POST /api/service-requests/:id/resend-link).
const requestLink = registerRequestLink(app, { adminDb, notifyClient, siteUrl: SITE_URL })
// Приглашение в чат с ИИ по теме: POST /api/chat-invites (персонал) — тема по-украински, первое сообщение ИИ,
// ссылка ${SITE_URL}/c/<id> и SMS; POST /api/chat-invites/open — отметка «відкрито». Из бота — chatInviteActions.createInvite.
chatInviteActions = registerChatInvites(app, {
  // CHAT_INVITE_SITE_URL — сайт для ссылок в SMS-приглашениях, если не основной (тестовая копия сайта при проверке).
  adminDb, notifyClient, siteUrl: (process.env.CHAT_INVITE_SITE_URL || SITE_URL).replace(/\/$/, ''), core: createMessengerCore(messengerDeps),
  anthropic, AI_MODEL, KNOWLEDGE_SYSTEM, buildUsage,
}).actions
// Фактичний кошторис із застосунку сервісу: створити за обраним варіантом, витрата поза прайсом,
// вилучити витрату (ядро розрахунків — estimateEngine.js, спільне з Telegram-ботом співробітників).
registerEstimates(app, { adminDb, notifyClient })
// Роботи по заявці і калькуляції майстра (виконавці, партнерські центри): «на основі» в обидва боки.
registerMasterEstimates(app, { adminDb, notifyClient })

// Оплаты (LiqPay/monobank Частини) + авто-чеки Checkbox, мульти-ФОП
const paymentsApi = registerPayments(app, { adminDb })
const shopHooks = createShopPaymentHooks({ adminDb, payments: paymentsApi, siteUrl: SITE_URL, notifyClient, sendSms })
paymentsApi.setShopHooks(shopHooks)
// Шаг магазина в той же сверке: опрос счетов, чек, напоминания владельцу, посылки НП, стирание данных.
paymentsApi.addReconcileStep(createShopReconcile({ adminDb, payments: paymentsApi, hooks: shopHooks, siteUrl: SITE_URL }).step)
// Магазин на runferry.ua: /api/shop/* для сервера сайта по токену x-shop-token (Secret Manager shop-site-token), без токена 503.
registerShopOrders(app, { adminDb, npRequest, hooks: shopHooks, payments: paymentsApi, siteUrl: SITE_URL })
// Страницы владельца: /api/shop/admin/* со входом Firebase (владелец, директор): заказы, накладная, настройки, готовность.
registerShopAdmin(app, { adminDb, hooks: shopHooks, payments: paymentsApi, npRequest, sendSms, verifyStaff: verifyFirebaseStaff, siteUrl: SITE_URL })
// Управление ФОПами (владелец): мета в Firestore, секреты write-only (fopSecrets, backend-only).
registerFopsAdmin(app, { adminDb, refreshFops })
// Создание ТТН Новой Почты (InternetDocument.save) по шаблону: власник — будь-який шаблон; директор із
// застосунку — шаблон «з ремонту» свого центру (+ превʼю /api/np/ttn/preview, за бажанням notifyClient).
registerNpTtn(app, { adminDb, notifyClient })
// Deep-link Telegram: генерация ссылки t.me/<бот>?start=<токен> из заявки (владелец).
registerTelegramLinks(app, { adminDb })
// Операторский бот (поглощение TelegramBot): спит без TELEGRAM_OPERATOR_BOT_TOKEN (фазы Б1-Б4).
registerOperatorBot(app, { adminDb })
// Telegram-бот СОТРУДНИКОВ по заявкам (поиск/внесение информации через ИИ с подтверждением кнопкой):
// без TELEGRAM_STAFF_BOT_TOKEN и TELEGRAM_STAFF_WEBHOOK_SECRET вебхук не регистрируется (fail closed),
// /api/staff-bot/link отвечает 503. ИИ — тот же клиент/модель, что и у остальных эндпоинтов.
// Владельцу — ещё агент (server/staffAgent.js): нотатка в ленту клиента, SMS через notifyClient, ремонт без 1С
// (наша заявка + ТТН «до сервісу» по шаблону центра, ФОП и ключ НП — из fops.js).
registerStaffBot(app, { adminDb, anthropic, AI_MODEL, buildUsage, mergeConsecutiveMessages, siteUrl: SITE_URL, notifyClient })
// Журнал дзвінків: зеркальные события/результаты от операторского бота (X-Calls-Token).
registerCalls(app, { adminDb })
// Дзвінки з застосунку сервісу через АТС: основна — Binotel (BINOTEL_KEY/SECRET; запис → розшифровка →
// резюме до заявки), запасна — Київстар FMC (KYIVSTAR_FMC_*). Обидві відповідають на той самий
// POST /api/calls/originate, тому реєструємо лише одну: Binotel, якщо налаштована.
let binotelQueue = null
if (process.env.BINOTEL_KEY && process.env.BINOTEL_SECRET) {
  // Черга запитів до API Binotel — спільна з журналом дзвінків у Telegram (callFeed) і карткою клієнта.
  binotelQueue = registerBinotelCalls(app, { adminDb, anthropic }).binotel
  callFeed.setBinotel(binotelQueue)
} else {
  registerFmcCalls(app, { adminDb })
}
// Картка клієнта (/client/380…, посилання з журналу дзвінків у Telegram): POST /api/clients/card, GET /api/clients/recording/:gcid.
const clientCard = registerClientCard(app, { adminDb, siteUrl: SITE_URL, getBinotel: () => binotelQueue, loadFeedSettings: () => callFeed.loadSettings() })
// Настільний телефон власника Yealink T88W Pro — «міні-CRM» (§42, застосунок Runferry/runferry-deskphone): Action URL
// телефона → deskPhones/{mac}.current, автонастройка й APK (/api/deskphone/p/<DESKPHONE_TOKEN>/…), ім'я клієнта для
// Asterisk 906 (caller-name, DESKPHONE_PBX_TOKEN), маршрути застосунку (лише власник). Дії — тим самим агентом, що
// в Telegram (staffAgent.js), але з позначкою «настільний телефон»: заявки sr-dp-…, нотатки sys 'deskphone'.
if (adminDb) {
  const deskCore = createStaffBotCore({ adminDb, anthropic, AI_MODEL, buildUsage, mergeConsecutiveMessages, siteUrl: SITE_URL, notifyClient })
  const deskAgent = createStaffAgent({
    adminDb, siteUrl: SITE_URL, findRequests: deskCore.findRequests, phoneVariants: staffPhoneVariants, notifyClient,
    via: 'deskphone', idPrefix: 'sr-dp', keyPrefix: 'dp', smsSource: 'deskphone',
    noteSource: (p) => ({ sys: 'deskphone', coll: 'deskPhones', id: p.chatId || null }),
  })
  const apkBucket = process.env.DESKPHONE_APK_BUCKET || `${FIREBASE_PROJECT_ID}.firebasestorage.app`
  registerDeskPhone(app, {
    adminDb, siteUrl: SITE_URL, agent: deskAgent, findRequests: deskCore.findRequests, loadCard: clientCard.loadCard,
    resendRequestLink: requestLink.resendRequestLink, invites: chatInviteActions, npRequest, getBinotel: () => binotelQueue,
    loadFeedSettings: () => callFeed.loadSettings(),
    summary: makeDeskSummary({ adminDb, getBinotel: () => binotelQueue, anthropic, loadFeedSettings: () => callFeed.loadSettings() }),
    getApk: async (object) => {
      const file = getStorage().bucket(apkBucket).file(object)
      const [exists] = await file.exists()
      if (!exists) return null
      const [meta] = await file.getMetadata()
      return { stream: file.createReadStream(), size: Number(meta.size) || 0 }
    },
  })
}
// Вебхуки АТС Binotel: POST /api/binotel/call-settings (apiCallSettings — сейчас через 1С-прокси, потом
// напрямую). Ответ {customerData, routeData} по нашей базе; маршрутизацию переключает Firestore
// system/binotelRouting. Токен BINOTEL_WEBHOOK_TOKEN (Secret Manager binotel-webhook-token).
registerBinotelWebhook(app, { adminDb, siteUrl: SITE_URL, onCallSettings: callFeed.onCallSettings })
// Статус вхідної посилки (клієнт → ми) для заявок, де кораблик ще не в нас: POST /api/service-requests/refresh-incoming
// (x-admin-token, Cloud Scheduler раз на добу) — для фази «чекаємо кораблик» правила відкритої заявки.
registerIncomingRefresh(app, { adminDb, npRequest })
// Синхронизация картотеки ремонтов из 1С (admin/scheduler): upsert в serviceRequests.
registerOnecSync(app, { adminDb })
// «Клієнт отримав кораблик» прямим опитуванням НП (npDelivery — для isOpen): POST /api/np/return-tracking/reconcile
// (Cloud Scheduler, x-admin-token = PAYMENTS_ADMIN_TOKEN; ?dryRun=1 — без запису).
registerReturnTracking(app, { adminDb, np: npRequest })
// Голосова надиктовка з застосунку сервісу: POST /api/ai/transcribe (staff, аудіо → текст; рушій у stt.js,
// ключ ELEVENLABS_API_KEY у Secret Manager). Далі текст іде в існуючий /api/ai/improve-text без змін.
registerVoiceTranscribe(app, { adminDb })

// Справочники НП по ключу конкретного ФОП (отправители/контакты + добавление) — owner-gated.
registerNpAccount(app)
// Журнал відправлень «Посилки» (§36): НП по всіх ФОП і особистих акаунтах, ручні записи, передачі водієві.
// Синхронізація — POST /api/parcels/sync (x-admin-token, Cloud Scheduler) або кнопка власника.
registerParcels(app, { adminDb })
// Подгружаем ФОПы из Firestore на старте (перекрывают ENV-сид, если заданы).
refreshFops(adminDb).catch((e) => console.error('initial refreshFops:', e?.message || e))
// Периодический рефреш — чтобы ДРУГИЕ инстансы Cloud Run подхватили изменения ФОПов (кэш в памяти
// процесса; иначе колбэк на «устаревшем» инстансе не нашёл бы только что созданный ФОП).
setInterval(() => refreshFops(adminDb).catch(() => {}), 60 * 1000).unref?.()

// JSON Server for mock API (данные карты-портала: boats/reservoirs/…).
// Изолируем: сбой mock-роутера (напр. отсутствует db.json) НЕ должен ронять сервер ботов/AI.
// Прим.: на Cloud Run записи в db.json эфемерны (не переживают рестарт) — сервис-центр и боты
// используют Firestore, поэтому на них это не влияет.
try {
  const router = jsonServer.router(path.join(__dirname, 'db.json'))
  const middlewares = jsonServer.defaults({ noCors: true })
  app.use(middlewares)
  app.use(router)
} catch (e) {
  console.warn('⚠️  json-server mock API disabled:', e.message)
}

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`)
  console.log(`📡 Settings API: http://${SETTINGS_API.host}:${SETTINGS_API.port}${SETTINGS_API.basePath}`)
  console.log(`📦 Mock API endpoints: /boats, /reservoirs, /points, /deliveries, /shares, /distributors`)
})
