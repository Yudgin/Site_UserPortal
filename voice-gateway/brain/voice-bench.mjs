#!/usr/bin/env node
// Голосовий замір ШІ-агента ElevenLabs на озвучених питаннях — так, як дзвінок іде через шлюз: та сама підказка на дзвінок,
// перша фраза й набір інструментів (aiprompt.mjs), звук pcm_8000 у реальному часі (клієнт «слухає» привітання до кінця,
// потім говорить). Після розмови — знайдені уривки бази знань, затримка й ціна з GET /v1/convai/conversations/{id}.
// Ключ — Secret Manager (як у ai-setup-elevenlabs.mjs), не друкується. Розмови витрачають хвилини тарифу ElevenLabs.
//   node voice-gateway/brain/voice-bench.mjs --questions q.json --out results.json [--agent-file <ai-elevenlabs.json>]
//        [--audio-dir <кеш звуку питань>] [--kb charging] [--label before] [--only C1,C2] [--repeat 3]
// q.json: [{ "id": "C1", "text": "…", "expect": "що має зробити бот", "category": "openRequest" }] — category (типово unknown):
// openRequest — за номером відкрита заявка (підказка гілки й відповідь get_request_status «є відкрита заявка»); або { "turns": ["…", { "text": "…", "bargeInMs": 1200 }] } — кілька
// реплік; bargeInMs — клієнт перебиває: говорить через стільки мс після першого звуку відповіді, не чекаючи її кінця;
// waitMs — клієнт мовчить стільки мс після кінця відповіді (шукає напис), потім говорить. { "silentMs": 16000 } замість
// turns — клієнт мовчить усю розмову (коли й що ШІ перепитує — у розшифровці, time_in_call_secs). atMs — клієнт говорить у цю
// мить від першого звуку привітання, поверх нього; kind 'after_hours' — підказка й перша фраза як уночі. Тестового агента — окремим VG_DATA_DIR і
// VG_AI_EL_NAME через ai-setup-elevenlabs.mjs, щоб не займати місця робочого агента (у нього межа одночасних розмов).
// Параметри інструментів (reason / topic у transfer_to_manager) — у toolArgs і details.toolParams. Як у шлюзі, після
// transfer_to_manager чи end_call розмова скінчена: решту реплік клієнта не кажемо (res.closedBy).
// --trace — події ElevenLabs по часу в res.trace (звук — розмір, event_id і вирівнювання за символами, якщо сервер його шле;
// репліки, інструменти, перебивання, мовлення клієнта); --tail-ms N — після transfer_to_manager / end_call ще N мс тиші
// клієнта (що модель скаже після виклику, поки шлюз догравав би фразу), а без них — N мс після відповіді на останню
// репліку (чи прийде запізнілий виклик, чи модель піде по колу). Трасу програє через agent.mjs bench-replay.mjs.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { loadConfig } from './config.mjs'
import { makeTokenSource, accessSecret } from './gcp.mjs'
import { hoursText } from './hours.mjs'
import { buildInstructions, firstMessageFor, toolsFor, requestStatusFor } from './aiprompt.mjs'

const arg = (name, def = null) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : def
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CHUNK = 1600 // 100 мс PCM16 8 кГц
const BYTES_PER_MS = 16

async function main() {
  const config = loadConfig()
  const agentFile = arg('--agent-file', path.join(config.dataDir, 'ai-elevenlabs.json'))
  const saved = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  const questions = JSON.parse(fs.readFileSync(arg('--questions'), 'utf8'))
  const only = arg('--only') ? new Set(arg('--only').split(',')) : null
  const outFile = arg('--out')
  const audioDir = arg('--audio-dir', path.join(path.dirname(outFile), 'audio'))
  fs.mkdirSync(audioDir, { recursive: true })
  const kb = (arg('--kb', '') || '').split(',').map((x) => x.trim()).filter(Boolean)
  const label = arg('--label', 'run')
  const traceOn = process.argv.includes('--trace')
  const tailMs = Math.max(0, Number(arg('--tail-ms', '0')) || 0)
  const key = (await accessSecret({ project: config.gcpProject, name: config.ttsSecret, getAccessToken: makeTokenSource() })).trim()
  const H = { 'xi-api-key': key }
  const api = config.aiElApi

  // Підказка й перша фраза — як у шлюзі вдень: «ШІ одразу», привітання компанії, оператор дозволений; номер не в базі або
  // (category openRequest) з відкритою заявкою — тоді й get_request_status відповідає «є відкрита заявка»
  const OPEN_SR = { id: 'bench', status: 'diagnostics', stage: 'diagnosed', onec: { number: '000123' }, createdAt: new Date(Date.now() - 5 * 86400000).toISOString() }
  // kind 'after_hours' — як уночі (дзвінок 7055551370): неробочий час, з'єднати не можна, передзвін уже поставлено
  const sessionFor = (category = 'unknown', kind = 'first') => {
    const open = category === 'openRequest'
    const session = kind === 'after_hours'
      ? { kind: 'after_hours', v2: true, variant: open ? 'request' : 'general', category, transferAllowed: false, greeting: 'brand', callbackTo: 'group', afterHours: true, callbackStored: true }
      : { kind: 'first', v2: true, variant: open ? 'request' : 'nodata', category, transferAllowed: true, greeting: 'brand', callbackTo: 'group', afterHours: false }
    return {
      instructions: buildInstructions({ kb, ...session, hoursText: hoursText(config.workHours), statusDetail: config.aiStatusDetail, transferMode: config.aiFirstTransfer }),
      firstMessage: firstMessageFor({ ...session, intro: false }),
      status: open ? requestStatusFor({ requests: [OPEN_SR], profile: null, orders: [] }, { nowMs: Date.now(), v2: true }) : requestStatusFor(null, { lookupState: 'none', v2: true }),
    }
  }
  const toolNames = toolsFor({ transfer: true, resend: false }).map((t) => t.name)
  const toolIds = saved.toolIdsOverride ? toolNames.map((n) => saved.toolIds?.[n]).filter(Boolean) : null

  async function utteranceAudio(text) {
    const f = path.join(audioDir, `${crypto.createHash('sha1').update(text).digest('hex').slice(0, 12)}.pcm`)
    if (fs.existsSync(f)) return fs.readFileSync(f)
    const r = await fetch(`${api}/v1/text-to-speech/${saved.voiceId}?output_format=pcm_8000`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ text, model_id: 'eleven_v4_turbo' }) })
    if (!r.ok) throw new Error(`TTS ${r.status}`)
    const buf = Buffer.from(await r.arrayBuffer())
    fs.writeFileSync(f, buf)
    return buf
  }

  // Розмова з кількох реплик клієнта: наступну кажемо, коли відповідь ШІ «догра» в реальному часі (байти / 16 на мс),
  // або раніше — через bargeInMs після першого звуку відповіді (клієнт перебиває)
  function converse(items, silentMs = 0, sess = sessionFor()) {
    return new Promise(async (resolve) => {
      const res = { heard: [], agent: [], tools: [], toolArgs: [], turns: [], conv: null, ttfa: null, err: null }
      const t0 = Date.now()
      if (traceOn) res.trace = []
      const tr = (o) => { if (res.trace) res.trace.push({ t: Date.now() - t0, ...o }) }
      let audioKeys = false
      let ws
      try {
        const su = await (await fetch(`${api}/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(saved.agentId)}`, { headers: H })).json()
        ws = new WebSocket(su.signed_url)
      } catch (e) {
        res.err = `connect: ${e.message}`
        return resolve(res)
      }
      const silence = Buffer.alloc(CHUNK)
      let phase = 'greeting'; let lastAudio = 0; let speakEnd = 0; let spanFirst = 0; let spanBytes = 0; let greetStart = 0
      let turn = -1; let answered = false; let toolWait = 0; let waitFrom = 0; let finalTool = null; let finalAt = 0; let lastTailFrom = 0
      const cur = () => res.turns[turn]
      const send = (b) => ws.readyState === 1 && ws.send(JSON.stringify({ user_audio_chunk: b.toString('base64') }))
      const bg = setInterval(() => { if (phase !== 'speaking') send(silence) }, 100)
      let watch = null
      const done = () => { clearInterval(bg); clearInterval(watch); try { ws.close() } catch { /* уже */ } resolve(res) }
      ws.onopen = () => {
        const prompt = { prompt: sess.instructions, ...(toolIds ? { tool_ids: toolIds } : {}) }
        ws.send(JSON.stringify({ type: 'conversation_initiation_client_data', conversation_config_override: { agent: { first_message: sess.firstMessage, language: 'uk', prompt } } }))
      }
      ws.onmessage = (ev) => {
        let m
        try { m = JSON.parse(ev.data) } catch { return }
        if (res.trace) {
          const ty = m.type
          if (ty === 'audio') {
            const e = m.audio_event || {}
            tr({ ev: 'audio', id: e.event_id, bytes: Math.floor((e.audio_base_64 || '').length * 3 / 4), ...(e.alignment?.chars ? { chars: e.alignment.chars.join('') } : {}), ...(e.is_final != null ? { final: e.is_final } : {}), ...(!audioKeys ? { keys: Object.keys(e).join(',') } : {}) })
            audioKeys = true
          } else if (ty === 'agent_response') tr({ ev: ty, id: m.agent_response_event?.event_id, text: m.agent_response_event?.agent_response })
          else if (ty === 'agent_response_correction') tr({ ev: ty, id: m.agent_response_correction_event?.event_id, text: m.agent_response_correction_event?.corrected_agent_response })
          else if (ty === 'interruption') tr({ ev: ty, id: m.interruption_event?.event_id })
          else if (ty === 'user_transcript') tr({ ev: ty, text: m.user_transcription_event?.user_transcript })
          else if (ty === 'client_tool_call') tr({ ev: ty, name: m.client_tool_call?.tool_name, expects: m.client_tool_call?.expects_response, params: m.client_tool_call?.parameters || {} })
          else if (ty !== 'ping' && ty !== 'vad_score') tr({ ev: ty, raw: JSON.stringify(m).slice(0, 400) })
        }
        if (m.type === 'conversation_initiation_metadata') res.conv = m.conversation_initiation_metadata_event?.conversation_id
        else if (m.type === 'audio') {
          lastAudio = Date.now(); toolWait = 0
          if (!spanFirst) spanFirst = Date.now()
          if (!greetStart) greetStart = Date.now()
          spanBytes += Math.floor((m.audio_event?.audio_base_64 || '').length * 3 / 4)
          if (phase === 'waiting') { cur().ttfa = +((Date.now() - speakEnd) / 1000).toFixed(2); if (res.ttfa == null) res.ttfa = cur().ttfa; phase = 'reply' }
        } else if (m.type === 'agent_response' && turn >= 0) { const t = m.agent_response_event?.agent_response; res.agent.push(t); cur().agent.push(t); answered = true }
        else if (m.type === 'agent_response_correction' && turn >= 0) { const t = `[перебито: ${m.agent_response_correction_event?.corrected_agent_response}]`; res.agent.push(t); cur().agent.push(t) }
        else if (m.type === 'user_transcript') { const t = m.user_transcription_event?.user_transcript; res.heard.push(t); if (cur()) cur().heard.push(t) }
        else if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', event_id: m.ping_event?.event_id }))
        else if (m.type === 'client_tool_call') {
          const c = m.client_tool_call || {}
          res.tools.push(c.tool_name)
          res.toolArgs.push({ name: c.tool_name, params: c.parameters || {} })
          if ((c.tool_name === 'transfer_to_manager' || c.tool_name === 'end_call') && !finalTool) { finalTool = res.closedBy = c.tool_name; finalAt = Date.now() }
          if (cur()) cur().tools.push(c.tool_name)
          if (c.expects_response === false) return
          toolWait = Date.now() // після результату інструмента модель ще говоритиме — не закривати розмову раніше
          const out = c.tool_name === 'get_request_status' ? sess.status
            : c.tool_name === 'save_question_for_manager' ? { ok: true, callback: true, note: 'Питання записано, передзвін поставлено.' }
              : { ok: true }
          ws.send(JSON.stringify({ type: 'client_tool_result', tool_call_id: c.tool_call_id, result: JSON.stringify(out), is_error: false }))
        } else if (m.type === 'client_error' || m.type === 'error') res.err = JSON.stringify(m).slice(0, 200)
      }
      ws.onerror = () => { res.err = res.err || 'ws error'; done() }
      const playEnd = () => spanFirst + spanBytes / BYTES_PER_MS
      const played = (now) => lastAudio && now - lastAudio > 500 && now > playEnd() + 700
      watch = setInterval(async () => {
        const now = Date.now()
        // Відповідь скінчилась: звук дограно в реальному часі й далі тиша — 2,5 с після agent_response, без нього 5 с
        // (друга частина відповіді після інструмента, виклик «після фрази»), після інформаційного інструмента без нового
        // звуку — 12 с; 30 с без звуку — кінець у будь-якому разі
        const replyOver = phase === 'reply' && ((played(now) && now - Math.max(lastAudio, playEnd()) > (answered ? 2500 : 5000) && (!toolWait || now - toolWait > 12000)) || now - lastAudio > 30000)
        const next = items[turn + 1]
        const bargeIn = phase === 'reply' && next?.bargeInMs != null && spanFirst && now - spanFirst >= next.bargeInMs
        // atMs: клієнт говорить у цю мить від першого звуку привітання — поверх нього (дзвінок 7055551370), не чекаючи кінця
        const atDue = next?.atMs != null && greetStart && now - greetStart >= next.atMs && phase !== 'speaking'
        // waitMs: пауза клієнта рахується від першого кінця відповіді й не скидається, якщо ШІ тим часом заговорить
        if (next?.waitMs && (replyOver || (phase === 'greeting' && played(now))) && !waitFrom) waitFrom = now
        const waited = !next?.waitMs || (waitFrom && now - waitFrom >= next.waitMs)
        if (silentMs) { if (now - t0 > silentMs) done() }
        else if (finalTool && (tailMs ? now - finalAt >= tailMs : replyOver)) done() // шлюз закрив би сесію: з'єднує або кладе трубку
        else if (!finalTool && (atDue || (next?.atMs == null && ((phase === 'greeting' && played(now)) || ((replyOver || bargeIn) && turn + 1 < items.length)) && (waited || bargeIn)))) {
          waitFrom = 0
          turn += 1; answered = false
          res.turns.push({ heard: [], agent: [], tools: [], ttfa: null })
          phase = 'speaking'
          tr({ ev: 'client_say', turn, text: items[turn].text })
          for (let i = 0; i < items[turn].pcm.length; i += CHUNK) { send(items[turn].pcm.subarray(i, i + CHUNK)); await sleep(100) }
          speakEnd = Date.now(); spanFirst = 0; spanBytes = 0; phase = 'waiting'
          tr({ ev: 'client_said', turn })
        } else if (replyOver && turn + 1 >= items.length) {
          // --tail-ms: і без виклику ще стільки слухаємо (запізнілий виклик, коло «з'єдную» / «Ви ще на лінії?»)
          if (!tailMs) done()
          else if (!lastTailFrom) lastTailFrom = now
          else if (now - lastTailFrom >= tailMs) done()
        }
        else if (now - t0 > 30000 + 30000 * items.length) { res.err = res.err || 'timeout'; done() }
      }, 100)
    })
  }

  async function details(conv) {
    for (let i = 0; i < 8; i++) {
      const d = await (await fetch(`${api}/v1/convai/conversations/${conv}`, { headers: H })).json()
      if (d.status === 'done' || d.status === 'failed') {
        const ttf = []; const rag = []
        for (const t of d.transcript || []) {
          const mm = t.conversation_turn_metrics?.metrics || {}
          for (const [k, v] of Object.entries(mm)) if (/ttf/i.test(k) && /silence/i.test(k)) ttf.push(+Number(v?.elapsed_time ?? v).toFixed(2))
          if (t.rag_retrieval_info) rag.push({ chunks: (t.rag_retrieval_info.chunks || []).length, used: (t.rag_retrieval_info.used_chunk_ids || []).length, query: String(t.rag_retrieval_info.retrieval_query || '').slice(0, 120), latency: t.rag_retrieval_info.rag_latency_secs })
        }
        const said = (d.transcript || []).filter((t) => t.role === 'agent').slice(1).map((t) => `${t.message || ''}${t.interrupted ? ' [перебито]' : ''}`.trim()).filter(Boolean)
        // інструменти «після фрази» (transfer, end_call) ElevenLabs викликає, коли фразу дограно, — інколи вже після нашого
        // закриття; у розшифровці вони є завжди
        const toolCalls = (d.transcript || []).flatMap((t) => (t.tool_calls || []).map((c) => c.tool_name))
        const params = (j) => { try { return JSON.parse(j) } catch { return j ?? null } }
        const toolParams = (d.transcript || []).flatMap((t) => (t.tool_calls || []).map((c) => ({ name: c.tool_name, params: params(c.params_as_json) })))
        return { said, toolCalls, toolParams, status: d.status, cost: d.metadata?.cost ?? null, charging: d.metadata?.charging ? { call: d.metadata.charging.call_charge, llm: d.metadata.charging.llm_charge } : null, ttfSilence: ttf, rag }
      }
      await sleep(5000)
    }
    return { status: 'pending' }
  }

  // --repeat N: кожне питання N разів (розкид відповідей моделі), id з суфіксом #1…#N
  const repeat = Math.max(1, Number(arg('--repeat', '1')) || 1)
  const results = []
  for (const q of questions) {
    if (only && !only.has(q.id)) continue
    const specs = q.silentMs ? [] : (Array.isArray(q.turns) ? q.turns : [q.text]).map((t) => (typeof t === 'string' ? { text: t } : t))
    const texts = q.silentMs ? [`[мовчить ${q.silentMs} мс]`] : specs.map((t) => `${t.atMs != null ? `[поверх привітання, ${t.atMs} мс] ` : ''}${t.waitMs ? `[мовчить ${t.waitMs} мс] ` : ''}${t.text}${t.bargeInMs != null ? ` [перебиває через ${t.bargeInMs} мс]` : ''}`)
    const items = []
    for (const t of specs) items.push({ text: t.text, pcm: await utteranceAudio(t.text), bargeInMs: t.bargeInMs ?? null, waitMs: t.waitMs ?? 0, atMs: t.atMs ?? null })
    for (let k = 0; k < repeat; k++) {
      const id = repeat > 1 ? `${q.id}#${k + 1}` : q.id
      const r = await converse(items, q.silentMs || 0, sessionFor(q.category, q.kind))
      results.push({ label, id, category: q.category || 'unknown', question: texts.join(' → '), expect: q.expect || null, ...r })
      process.stdout.write(`${JSON.stringify({ label, id, ttfa: r.ttfa, heard: r.heard.join(' | '), tools: r.tools, toolArgs: r.toolArgs.filter((x) => x.name === 'transfer_to_manager'), closedBy: r.closedBy || null, agent: r.agent.join(' ').slice(0, 300), err: r.err })}\n`)
      await sleep(2000)
    }
  }
  await sleep(15000)
  for (const r of results) if (r.conv) r.details = await details(r.conv)
  fs.writeFileSync(outFile, `${JSON.stringify({ label, agentId: saved.agentId, kb, at: new Date().toISOString(), results }, null, 1)}\n`)
  process.stdout.write(`записано ${outFile}\n`)
}

if (process.argv[1]?.endsWith('voice-bench.mjs')) {
  main().catch((e) => {
    process.stdout.write(`ошибка: ${e.message}\n`)
    process.exit(1)
  })
}
