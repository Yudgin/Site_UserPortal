#!/usr/bin/env node
// Записані фрази шлюза голосом ElevenLabs (Mila) — ЛИШЕ для текстів, які затвердив власник.
// Тексти — PROMPTS нижче: runferry-briefs/telephony/after-hours-menu-2026-12-02.md, розділ 10.1 (затверджено 2026-12-02).
// Те саме, що робила сесія «Голосові заглушки» 2026-10-16 (manifest.json поруч із записами): eleven_multilingual_v2,
// seed 761 → WAV PCM 16 біт, 8 кГц, моно, гучність −19 LUFS, пік ≤ −3 dBTP, смуга 200–3600 Гц, 250 мс тиші на початку і
// 400 мс у кінці; MP3 128 кбіт/с 44,1 кГц без обмеження смуги; перевірка розпізнаванням Scribe (WER).
//
//   node voice-gateway/tools/make-prompts.mjs --dir ~/Documents/GitHub/runferry-briefs/telephony/voice-prompts [--only 79,84a] [--force]
//
// Ключ ElevenLabs — із Secret Manager (elevenlabs-api-key, проект droidmaps-runferry), токен Google — як у шлюзі (gcp.mjs).
// Ключ, токен і тексти клієнтів у лог не пишемо (тут лише наші тексти).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeTokenSource, accessSecret } from '../brain/gcp.mjs'
import { VOICE_SETTINGS } from '../brain/tts.mjs'

const VOICE = { key: 'mila', id: 'zDLnIEu0UzYpFE8fq9aq', name: 'Mila G' }
const MODEL = 'eleven_multilingual_v2'
const SEED = 761
const STT_MODEL = 'scribe_v2'
const SRC = 'runferry-briefs telephony/after-hours-menu-2026-12-02.md, 10.1 (затверджено 2026-12-02)'

// id → {title, variant, text}. «‖» — пауза диктора: у синтез іде як межа речень (там уже є крапка).
export const PROMPTS = [
  { id: '79-brand-greeting', variant: 'full', title: 'Привітання компанії (режим brand), першим у неробочий час', text: 'Вас вітає компанія Runferry!' },
  { id: '84a-after-hours', variant: 'full', title: 'Неробочий час: раді дзвінку, фахівців немає на місці', text: 'Ми раді, що ви нам зателефонували, і дуже хотіли б вам допомогти. ‖ Але зараз неробочий час, і наших фахівців немає на місці.' },
  { id: '84-duty-menu', variant: 'full', title: 'Меню: «1» — з’єднати з оператором, якщо питання не може зачекати', text: 'Якщо питання не може зачекати до робочого часу — наприклад, вам потрібна порада під час риболовлі, — натисніть один: ми спробуємо з’єднати вас з оператором. ‖ Якщо питання може зачекати, залишайтеся на лінії.' },
  { id: '84-duty-menu-short', variant: 'short', title: 'Меню, короткий варіант (повторний дзвінок протягом 12 год)', text: 'Якщо питання не може зачекати до робочого часу, натисніть один. ‖ Якщо може зачекати, залишайтеся на лінії.' },
  { id: '18a-duty-warn', variant: 'full', title: 'Попередження після першої «1»', text: 'Зверніть увагу: з оператором ми з’єднуємо лише тоді, коли питання не може зачекати до робочого часу. ‖ Якщо питання може зачекати, нічого не натискайте й залишайтеся на лінії.' },
  { id: '18b-duty-confirm', variant: 'full', title: 'Підтвердження: друга «1»', text: 'Щоб з’єднатися, натисніть один.' },
  { id: '85-duty-connecting', variant: 'full', title: 'З’єднуємо з оператором, коротко опишіть питання після сигналу', text: 'З’єднуємо вас з оператором. ‖ Поки чекаєте, коротко опишіть після сигналу ваше питання — ми передамо його операторові.' },
  { id: '86-duty-failed', variant: 'full', title: 'Оператор не відповідає', text: 'На жаль, оператор зараз не відповідає.' },
  { id: '86b-marked-urgent', variant: 'full', title: 'Звернення позначено як невідкладне', text: 'Ми позначили ваше звернення як невідкладне.' },
  { id: '87-duty-unavailable', variant: 'full', title: 'З’єднати з оператором зараз не можемо', text: 'На жаль, зараз ми не можемо з’єднати вас з оператором.' },
  { id: '83-ai-down', variant: 'full', title: 'ШІ недоступний, передзвін збережено', text: 'Вам обов’язково передзвонять. ‖ Дякуємо, що зателефонували!' },
  { id: '83b-ai-down-nocb', variant: 'full', title: 'ШІ недоступний, передзвонити не можемо', text: 'Будь ласка, зателефонуйте пізніше. Дякуємо!' },
  { id: '89-callback-greeting', variant: 'full', title: 'Клієнту, коли ми передзвонюємо через 901', text: 'Вітаємо! Вам передзвонює компанія Runferry. ‖ З’єднуємо вас із менеджером.' },
]

const speakable = (s) => String(s).replace(/\s*‖\s*/g, ' ').replace(/\s+/g, ' ').trim()
const hashOf = (p) => createHash('sha1').update(`${VOICE.id}|${MODEL}|${SEED}|${speakable(p.text)}`).digest('hex').slice(0, 16)

// Слова для порівняння: нижній регістр, апострофи — один знак, без розділових знаків
// «Runferry» розпізнавання пише кирилицею («Ранфері») — це правильна вимова, а не помилка; «й/і» перед приголосним — норма
export const words = (s) => speakable(s).toLowerCase().replace(/[’ʼ`']/g, "'").replace(/ранфер[іи]|r[au]nfer+y/g, 'runferry').replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/).filter(Boolean).map((w) => (w === 'й' ? 'і' : w))
export function wer(ref, hyp) {
  const a = words(ref)
  const b = words(hyp)
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  }
  return a.length ? Math.round((d[a.length][b.length] / a.length) * 1000) / 1000 : 0
}

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => (e ? reject(new Error(`${cmd}: ${String(stderr).split('\n').slice(-3).join(' ')}`)) : resolve(stdout)))
})

async function tts(apiKey, text) {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE.id}?output_format=pcm_24000`
  const call = (withLang) => fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/pcm' },
    body: JSON.stringify({ text, model_id: MODEL, voice_settings: VOICE_SETTINGS, seed: SEED, ...(withLang ? { language_code: 'uk' } : {}) }),
    signal: AbortSignal.timeout(60000),
  })
  let r = await call(true)
  if (r.status === 400 || r.status === 422) r = await call(false) // модель без language_code
  if (!r.ok) throw new Error(`TTS HTTP ${r.status}`)
  return Buffer.from(await r.arrayBuffer())
}

async function stt(apiKey, file) {
  const form = new FormData()
  form.append('model_id', STT_MODEL)
  form.append('language_code', 'ukr')
  form.append('tag_audio_events', 'false')
  form.append('file', new Blob([await fs.readFile(file)], { type: 'audio/wav' }), path.basename(file))
  const r = await fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': apiKey }, body: form, signal: AbortSignal.timeout(60000) })
  if (!r.ok) throw new Error(`STT HTTP ${r.status}`)
  const j = await r.json()
  return String(j?.text || '').trim()
}

async function seconds(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file])
  return Math.round(Number(String(out).trim()) * 10) / 10
}

async function main() {
  const args = process.argv.slice(2)
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
  const dir = path.resolve(opt('--dir') || path.join(os.homedir(), 'Documents/GitHub/runferry-briefs/telephony/voice-prompts'))
  const only = (opt('--only') || '').split(',').map((s) => s.trim()).filter(Boolean)
  const force = args.includes('--force')
  const wavDir = path.join(dir, 'wav-8k', VOICE.key)
  const mp3Dir = path.join(dir, 'mp3', VOICE.key)
  const manifestFile = path.join(dir, 'manifest.json')
  await fs.mkdir(wavDir, { recursive: true })
  await fs.mkdir(mp3Dir, { recursive: true })
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'))
  const getAccessToken = makeTokenSource()
  const apiKey = (await accessSecret({ project: 'droidmaps-runferry', name: 'elevenlabs-api-key', getAccessToken })).trim()
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vg-prompts-'))
  let bad = 0
  try {
    for (const p of PROMPTS) {
      if (only.length && !only.includes(p.id)) continue
      const rel = `wav-8k/${VOICE.key}/${p.id}.wav`
      const hash = hashOf(p)
      if (!force && manifest.clips[rel]?.hash === hash) {
        console.log(`= ${p.id} (без изменений)`)
        continue
      }
      const pcm = await tts(apiKey, speakable(p.text))
      const raw = path.join(tmp, `${p.id}.pcm`)
      await fs.writeFile(raw, pcm)
      const wav = path.join(wavDir, `${p.id}.wav`)
      const mp3 = path.join(mp3Dir, `${p.id}.mp3`)
      const pad = 'adelay=250|250,apad=pad_dur=0.4'
      await run('ffmpeg', ['-y', '-v', 'error', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', raw,
        '-af', `${pad},highpass=f=200,lowpass=f=3600,loudnorm=I=-19:TP=-3:LRA=11`, '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', wav])
      await run('ffmpeg', ['-y', '-v', 'error', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', raw,
        '-af', `${pad},loudnorm=I=-19:TP=-3:LRA=11`, '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', mp3])
      const transcript = await stt(apiKey, wav)
      const w = wer(p.text, transcript)
      if (w > 0.1) bad++
      manifest.clips[rel] = {
        prompt: p.id.replace(/-short$/, ''), title: p.title, variant: p.variant, voice: VOICE.key, voiceName: VOICE.name, model: MODEL,
        text: p.text, hash, seed: SEED, wav: rel, mp3: `mp3/${VOICE.key}/${p.id}.mp3`, seconds: await seconds(wav),
        source: SRC, check: { sttModel: STT_MODEL, wer: w, transcript },
      }
      console.log(`${w > 0.1 ? '!' : '+'} ${p.id}: ${manifest.clips[rel].seconds} с, WER ${w}${w > 0 ? ` — «${transcript}»` : ''}`)
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
  manifest.generatedAt = new Date().toISOString()
  await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
  if (bad) {
    console.error(`внимание: ${bad} записей с WER > 0,1 — прослушать и при необходимости переозвучить (--only id --force)`)
    process.exitCode = 3
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch((e) => { console.error(`ошибка: ${e.message}`); process.exit(1) })
