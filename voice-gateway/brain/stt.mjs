// Розшифровка короткого запису клієнта (до 8 с після сигналу, нічне меню «натисніть один» — записка
// runferry-briefs/telephony/after-hours-menu-2026-12-02.md, розділ 5.3): ElevenLabs Scribe, українська. Текст іде лише в
// картку черговому (синтез) і в передзвін для ранкового зведення; у журнал — тільки «була розшифровка».
// Ключ — той самий elevenlabs-api-key із Secret Manager (getApiKey). Помилка чи тайм-аут — виняток (flow.mjs тоді показує
// черговому «клієнт натиснув один»).
import fs from 'node:fs/promises'
import path from 'node:path'

export const STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text'

export function makeStt({ getApiKey, model = 'scribe_v2', language = 'ukr', timeoutMs = 5000, fetchImpl = globalThis.fetch, url = STT_URL } = {}) {
  if (typeof getApiKey !== 'function') throw new Error('stt: need getApiKey')
  return async function stt(file) {
    const buf = await fs.readFile(file)
    if (buf.length <= 44) return '' // лише заголовок WAV — клієнт нічого не сказав
    const form = new FormData()
    form.append('model_id', model)
    form.append('language_code', language)
    form.append('tag_audio_events', 'false')
    form.append('file', new Blob([buf], { type: 'audio/wav' }), path.basename(file))
    const key = await getApiKey()
    const r = await fetchImpl(url, { method: 'POST', headers: { 'xi-api-key': key }, body: form, signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) throw new Error(`STT HTTP ${r.status}`)
    const j = await r.json()
    return String(j?.text ?? '').replace(/\s+/g, ' ').trim()
  }
}

export default makeStt
