#!/usr/bin/env bash
# Наскрізна локальна перевірка голосового шлюзу: справжній sip-engine + мозок (gateway.mjs --local) + три pjsua.
# Без Binotel, ElevenLabs і Firestore: усе лише на 127.0.0.1 (шлюз :5092, клієнт :5091, менеджер :5093,
# запасна лінія :5094). Консолі pjsua керуються файлами: tail -n0 -F <name>.ctl | pjsua …  (команди дописуємо в .ctl).
#
# Менеджер — pjsua з числовою ідентичністю sip:0500000002@127.0.0.1:5093 (його дзвінок на шлюз — передзвін; це
# «зовнішній» номер, тож передзвін із нього — лише з VG_MANAGERS_EXTERNAL=1 і PIN 2468, який pjsua набирає «#»), клієнт —
# sip:0500000001@127.0.0.1:5091. Фрази підтвердження, передзвону і PIN — тони різної частоти ($WORK/prompts, VG_*_WAV).
# У трасі мозку номер у URI набору — лише 4 цифри, цифр DTMF немає; у рядках [engine] лога рушія номера клієнта немає.
# Сценарії:
#   s1  з'єднання: відповідь → привітання → утримання → набір менеджера → картка → питання «1 / 2» → менеджер-pjsua
#       тисне «1» (RFC 2833, консоль «#») → REFER/Replaces → connected; клієнт — «останній клієнт» менеджера
#   s2  VG_NO_ANSWER_MODE=fallback: менеджер не бере → тайм-аут → набір запасної → вона відповідає → картка →
#       питання → «1» → REFER/Replaces → connected_fallback (сліпого REFER немає)
#   s3  номер не з білого списку → 486, outcome rejected (типовий список не послаблено)
#   s4  fallback: менеджер і запасна відповідають 503 → повтори в межах вікна → голосова пошта: фраза, сигнал, запис
#       голосу клієнта (pjsua грає WAV) до VG_VOICEMAIL_MAX_SEC → outcome voicemail, у файлі > 1 с звуку
#   s5  fallback: менеджер і запасна не беруть (тайм-аути) → голосова пошта, клієнт кладе трубку під час запису →
#       запис зупинено й збережено, outcome voicemail
#   s6  fallback: менеджер і запасна зайняті (486) за ~1 с → привітання догрує (не обриваємо) → фраза, сигнал, запис →
#       клієнт кладе трубку одразу → outcome voicemail_empty, порожній WAV видалено
#   s7  типовий режим: менеджер бере, але цифри не тисне → питання двічі → клієнту «лінія зайнята», відбій
#       (busy_callback), передзвін у callbacks.json; менеджер-pjsua дзвонить на шлюз → фраза PIN → набирає 2468 →
#       шлюз одразу набирає клієнта (автовідповідь) → привітання → REFER на ногу менеджера з Replaces ноги клієнта →
#       менеджер і клієнт говорять напряму (connected_callback), передзвін прибрано
#   s8  менеджер дзвонить на шлюз (PIN), а передзвонювати нікому → «немає клієнтів» і відбій (callback_none)
#   s9  зовнішній номер менеджера без VG_MANAGERS_EXTERNAL → 486 (rejected, manager_external): не передзвін і не клієнт,
#       нікому не дзвонить, хоч передзвін і чекає
#   s10 VG_CALLBACK_REFER_ON=client: відкладений передзвін уже в callbacks.json → менеджер дзвонить (PIN) → набір
#       клієнта → REFER на нозі КЛІЄНТА з Replaces ноги менеджера (у Refer-To — менеджер, не номер клієнта) →
#       connected_callback
#   s11 VG_NO_ANSWER_MODE=ai: менеджер не бере → ШІ (підроблений ElevenLabs на 127.0.0.1:5097, fake-ai-server.mjs): перша
#       фраза, стан заявки, питання в передзвін, прощання → шлюз кладе трубку, коли прощання дограно (ai_noted); голос
#       клієнта доходить до «моделі», тон «моделі» — до клієнта; розшифровка у data/ai/, питання — у callbacks.json
#   s12 ШІ в неробочий час: менеджеру не дзвонимо, ШІ одразу; клієнт перебиває довгу фразу → interruption → черга
#       рушія скинута (клієнт чує менше) → прощання → відбій (ai_answered)
#   s13 ШІ передає менеджеру: менеджер узяв, але «1» не натиснув → ШІ → transfer_to_manager → сесію ШІ закрито → набір
#       менеджера → картка → «1» → REFER/Replaces → connected (ai.transfers 1)
#   s14 ШІ недоступний: підроблений ElevenLabs рве з'єднання → клієнту «лінія зайнята», передзвін один (busy_callback, ai_error)
#   s15 VG_ANSWER_MODE=ai: ШІ одразу — вступ 80 (тон), перша фраза без «Вітаю!», без музики перед ШІ → transfer_to_manager →
#       гудки 425 Гц (VG_HOLD_TONE=ringback) → менеджер → картка → «1» → REFER/Replaces → connected; перезвону не ставили
#   s16 ШІ одразу, підроблений ElevenLabs рве з'єднання → фраза 82 → звичайний набір менеджера → «1» → connected; «лінія
#       зайнята» не звучить
#   s17 talked (VG_DS_TEST): 80 → 13 одночасно з набором ведучого → картка → «1» під час 13 → REFER лише після 13
#   s18 ведучий не бере → 16 → AI-DS-FAILED; один пропуск і передзвін ведучому
#   s19 приєднання (VG_JOIN_ON_CALLBACK=1): клієнт говорить із ШІ, питання записане → менеджер-pjsua дзвонить на шлюз
#       (зовнішній номер, VG_MANAGERS_EXTERNAL=nopin) → ШІ стоп, клієнту 81, менеджеру MGR-JOIN → міст: звук в
#       обидва боки (тони 300 / 1200 Гц) → bridged_join у клієнта, callback_joined у менеджера, перезвін знято
#   s20 приєднання, поки шлюз дзвонить тому самому менеджеру (на прохання ШІ): набір скасовано (CANCEL), міст
#   s21 VG_JOIN_MODE=refer, обидві ноги вхідні: REFER на нозі клієнта з Replaces ноги менеджера → клієнт-pjsua сам
#       з'єднується з менеджером (менеджер на :5060, як у s10) → connected_join
#   s22 дві невдалі спроби до ведучого → пауза по співробітнику → третій дзвінок одразу AI-DS-UNAVAILABLE без набору
#   s23 pending: 80 → AI-DS-UNAVAILABLE, ведучому не дзвонимо і пропуск не рахуємо
#   s24 нічне меню (VG_AFTER_HOURS_MENU=1, VG_GREETING=brand, черговий цілодобово за VG_DUTY): 79 → 84а → меню 84 →
#       клієнт «1» (RFC 2833) → 18а → 18б → «1» (SIP INFO) → 85 → сигнал → запис слів клієнта й одночасно набір
#       чергового → картка → «1» → REFER/Replaces → connected; перезвін знято, duty-limits.json і запис у data/duty-rec/
#   s25 нічне меню, клієнт нічого не натиснув → ШІ після меню з нічною першою фразою; перезвін записано одразу
#   s26 нічне меню, черговий не бере → 86 + 86б → ШІ «…я все докладно запишу»; перезвін невідкладний
#   s27 нічне меню без ШІ (агента немає): меню грає; без натискання → 83 «Вам обов’язково передзвонять» і відбій
#   s28 уночі менеджер передзвонює через 901 (PIN): набирає лише невідкладного (не «останнього клієнта» і не звичайного)
#       і вітає його записом 89 → REFER → connected_callback; звичайний передзвін лишається
#
# Запуск: voice-gateway/e2e-local.sh        Журнали — voice-gateway/.e2e/<сценарій>/ (у git не потрапляють).
# Лише деякі сценарії: ONLY="s11 s12" voice-gateway/e2e-local.sh
# Рушій — VG_ENGINE_PATH (або ENGINE), типово engine/sip-engine. Поки шлюз працює зі старим sip-engine:
#   VG_ENGINE_PATH="$PWD/voice-gateway/engine/sip-engine-next" voice-gateway/e2e-local.sh
# Код виходу: 0 — усі перевірки пройшли; 1 — є помилки; 2 — не вдалося запустити (порти, pjsua, движок).
# Повторний запуск безпечний: на початку прибирає залишки попереднього прогону, при виході — свої процеси.
set -o pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="${WORK:-$HERE/.e2e}"
PJSUA="${PJSUA:-/opt/homebrew/bin/pjsua}"
NODE="${NODE:-node}"
ENGINE="${VG_ENGINE_PATH:-${ENGINE:-$HERE/engine/sip-engine}}" # до unset VG_* нижче
PROMPTS=${PROMPTS:-/Users/yevhenyushchenko/Documents/GitHub/runferry-briefs/telephony/voice-prompts/wav-8k/mila}
CARD_SRC="${CARD:-$PROMPTS/05-hold-short.wav}"
VM_PROMPT="$PROMPTS/07-voicemail-no-answer-short.wav"
CLIENT_VOICE="$PROMPTS/04-greeting-unknown.wav" # «голос» клієнта для голосової пошти (pjsua грає по колу)

GW_PORT=5092
CLIENT_PORT=5091
MGR_PORT=5093
FB_PORT=5094
GW_URI="sip:gw@127.0.0.1:$GW_PORT"
MANAGER_NUM=0500000002
MANAGER_URI="sip:$MANAGER_NUM@127.0.0.1:$MGR_PORT"
MANAGER_E164=+380500000002
FALLBACK_URI="sip:op@127.0.0.1:$FB_PORT"
CLIENT_URI_TPL="sip:{national}@127.0.0.1:$CLIENT_PORT" # як шлюз набирає клієнта на передзвоні
MANAGER_PIN=2468 # PIN менеджера для передзвону з «зовнішнього» номера (тестовий)
AI_PORT=5097 # підроблений ElevenLabs Agents (TCP, WebSocket)
AI_URL="ws://127.0.0.1:$AI_PORT/v1/convai/conversation?agent_id=test"
PROMPT_DIR="$WORK/prompts"
# Тестовий номер клієнта: його немає в типовому allowedCallers — пропускаємо лише прапорцем --allow цього прогону
ALLOWED_NUM=0500000001
ALLOWED_E164=+380500000001
DENIED_NUM=0500000009

# Видалення й сигнали стосуються лише .e2e цієї робочої копії; чужий живий шлюз не шукаємо й не чіпаємо.
WORK="$("$NODE" -e 'process.stdout.write(require("node:path").resolve(process.argv[1]))' "$WORK")" || exit 2
ENGINE="$("$NODE" -e 'process.stdout.write(require("node:path").resolve(process.argv[1]))' "$ENGINE")" || exit 2
case "$WORK" in "$HERE"/.e2e|"$HERE"/.e2e/*) ;; *) printf '%s\n' 'WORK должен находиться в voice-gateway/.e2e этой рабочей копии'; exit 2;; esac
case "$ENGINE" in "$HERE"/*) ;; *) printf '%s\n' 'ENGINE должен находиться в voice-gateway этой рабочей копии'; exit 2;; esac
PROMPT_DIR="$WORK/prompts"

# Налаштування шлюзу — лише ті, що задає цей скрипт (VG_* з оточення не підхоплюємо)
for v in $(env | sed -n 's/^\(VG_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
unset BINOTEL_LINE_SECRET

TOTAL_PASS=0
TOTAL_FAIL=0
PEERS=""      # «name:pid» через пробіл — pjsua поточного сценарію
GW_PID=""
ENGINE_PID=""
AI_PID=""

say() { printf '%s\n' "$*"; }

# ---------- прибирання ----------

kill_wait() { # pid [сек] — TERM, чекаємо, потім KILL
  local pid="$1" t="${2:-5}" i=0
  [ -n "$pid" ] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  kill -TERM "$pid" 2>/dev/null
  while kill -0 "$pid" 2>/dev/null && [ $i -lt $((t * 10)) ]; do sleep 0.1; i=$((i + 1)); done
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
  return 0
}

# Процеси прогону: pjsua (--log-file=$WORK/…), tail -F $WORK/…, шлюз (--card $WORK/card.wav)
kill_leftovers() {
  pkill -f -- "--log-file=$WORK/" 2>/dev/null
  pkill -f -- "--card $WORK/card.wav" 2>/dev/null
  pkill -f -- "tail -n0 -F $WORK/" 2>/dev/null
  pkill -f -- "--record $WORK/" 2>/dev/null
  return 0
}

cleanup() {
  local p
  for p in $PEERS; do kill_wait "${p#*:}" 2; done
  PEERS=""
  if [ -n "$GW_PID" ]; then kill_wait "$GW_PID" 10; GW_PID=""; fi
  if [ -n "$ENGINE_PID" ]; then kill_wait "$ENGINE_PID" 3; ENGINE_PID=""; fi
  if [ -n "$AI_PID" ]; then kill_wait "$AI_PID" 3; AI_PID=""; fi
  kill_leftovers
}
trap 'cleanup' EXIT
trap 'say ""; say "прервано"; exit 130' INT TERM

# ---------- очікування ----------

wait_until() { # сек команда… — опитуємо кожні 0,1 с
  local t="$1" i=0
  shift
  while [ $i -lt $((t * 10)) ]; do
    "$@" && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}
udp_bound() { lsof -nP -a -iUDP@127.0.0.1:"$1" >/dev/null 2>&1; }
trace_has() { grep -Eq -- "$1" "$SDIR"/data/logs/brain-*.log 2>/dev/null; }
pending_has() { grep -q '"clientNumber"' "$SDIR/data/callbacks.json" 2>/dev/null; } # ШІ записав питання — перезвін є
journal_lines() { cat "$SDIR"/data/calls-*.jsonl 2>/dev/null | grep -c . ; }
journal_ge() { [ "$(journal_lines)" -ge "$1" ]; }
confirm_plays() { grep -h ' >> ' "$SDIR"/data/logs/brain-*.log 2>/dev/null | grep -c '"tag":"confirm"'; }
confirm_ge() { [ "$(confirm_plays)" -ge "$1" ]; }
tcp_listen() { lsof -nP -a -iTCP@127.0.0.1:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

# ---------- учасники ----------

start_gateway() { # [VAR=значення …] — додаткові налаштування шлюзу для сценарію
  # VG_TRACE=1 — траса команд/подій (типово вимкнена), за нею й перевіряємо; рівень 4 — тексти SIP у лозі рушія
  # фрази підтвердження й передзвону — свої WAV (синтез вимкнено): тони, щоб їх було чути в записах pjsua
  env VG_DATA_DIR="$SDIR/data" VG_CACHE_DIR="$SDIR/cache" VG_MANAGER_TIMEOUT_SEC=4 VG_FALLBACK_TIMEOUT_SEC=4 \
    VG_AI_SAVE=local VG_AI_COST_FETCH=0 VG_DS_EVENTS_URL= VG_AI_RESEND_URL= \
    VG_VOICEMAIL_WAV="$VM_PROMPT" VG_VOICEMAIL_MAX_SEC=4 VG_TRACE=1 SIP_ENGINE_LOG_LEVEL=4 \
    VG_INTRO_WAV="$PROMPT_DIR/intro.wav" VG_INTRO_SHORT_WAV="$PROMPT_DIR/intro.wav" \
    VG_CONFIRM_WAV="$PROMPT_DIR/confirm.wav" VG_BUSY_WAV="$PROMPT_DIR/busy.wav" VG_CB_CONNECTING_WAV="$PROMPT_DIR/cb-connecting.wav" \
    VG_CB_NONE_WAV="$PROMPT_DIR/cb-none.wav" VG_CB_GREETING_WAV="$PROMPT_DIR/cb-greeting.wav" VG_CB_NO_ANSWER_WAV="$PROMPT_DIR/cb-no-answer.wav" \
    VG_PIN_WAV="$PROMPT_DIR/pin.wav" VG_MANAGERS_EXTERNAL=1 VG_MANAGER_PIN="$MANAGER_PIN" \
    VG_CONFIRM_TIMEOUT_SEC=3 "$@" \
    "$NODE" "$HERE/brain/gateway.mjs" --local --bind 127.0.0.1 --port "$GW_PORT" --user gw --engine "$ENGINE" \
      --manager "$MANAGER_URI" --fallback "$FALLBACK_URI" --no-tts --no-lookup --client-uri "$CLIENT_URI_TPL" \
      --card "$WORK/card.wav" --allow "$ALLOWED_E164" > "$SDIR/gateway.out" 2>&1 &
  GW_PID=$!
  if ! wait_until 10 trace_has '"ev":"reg"'; then
    say "  шлюз не поднялся за 10 с:"; sed 's/^/    | /' "$SDIR/gateway.out"
    return 1
  fi
  ENGINE_PID="$(pgrep -P "$GW_PID" | head -1)"
  return 0
}

stop_gateway() {
  [ -n "$GW_PID" ] || return 0
  kill -TERM "$GW_PID" 2>/dev/null # як Ctrl+C: quit рушію, вихід 0
  local i=0
  while kill -0 "$GW_PID" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  if kill -0 "$GW_PID" 2>/dev/null; then kill -KILL "$GW_PID" 2>/dev/null; echo "killed" > "$SDIR/gateway.exit"
  else wait "$GW_PID" 2>/dev/null; echo "$?" > "$SDIR/gateway.exit"; fi
  GW_PID=""
  if [ -n "$ENGINE_PID" ]; then kill_wait "$ENGINE_PID" 3; ENGINE_PID=""; fi
}

start_peer() { # name port rtp id [auto-answer] [wav — грати в дзвінок по колу]
  local name="$1" port="$2" rtp="$3" id="$4" aa="$5" play="$6"
  local ctl="$SDIR/$name.ctl"
  : > "$ctl"
  local args=(--null-audio --no-tcp --ip-addr=127.0.0.1 --bound-addr=127.0.0.1 --local-port="$port" --rtp-port="$rtp"
    --no-vad --max-calls=4 --id="$id" --rec-file="$SDIR/$name-rec.wav" --auto-rec
    --log-file="$SDIR/$name.log" --log-level=5 --app-log-level=3)
  [ -n "$aa" ] && args+=(--auto-answer="$aa")
  [ -n "$play" ] && args+=(--play-file="$play" --auto-play)
  tail -n0 -F "$ctl" 2>/dev/null | "$PJSUA" "${args[@]}" > "$SDIR/$name.out" 2>&1 &
  PEERS="$PEERS $name:$!"
  if ! wait_until 5 udp_bound "$port"; then say "  pjsua $name не занял 127.0.0.1:$port"; return 1; fi
  sleep 0.3 # консоль pjsua готова читати stdin
  return 0
}

# Підроблений ElevenLabs Agents: сценарій $SDIR/ai-script.json, усе, що прийшло, — у $SDIR/ai-rec.json
start_fake_ai() {
  "$NODE" "$HERE/brain/fake-ai-server.mjs" --port "$AI_PORT" --script "$SDIR/ai-script.json" --record "$SDIR/ai-rec.json" > "$SDIR/ai.out" 2>&1 &
  AI_PID=$!
  if ! wait_until 5 tcp_listen "$AI_PORT"; then say "  поддельный ElevenLabs не поднялся"; sed 's/^/    | /' "$SDIR/ai.out"; return 1; fi
  return 0
}
stop_fake_ai() { if [ -n "$AI_PID" ]; then kill_wait "$AI_PID" 3; AI_PID=""; fi; }

peer_pid() { local p; for p in $PEERS; do [ "${p%%:*}" = "$1" ] && { echo "${p#*:}"; return; }; done; }
peer_cmd() { # name рядок… — кожен аргумент окремим рядком у консоль pjsua
  local name="$1"
  shift
  printf '%s\n' "$@" >> "$SDIR/$name.ctl"
}
stop_peers() { # покласти всі дзвінки, вийти (pjsua дописує журнал лише при виході)
  local p name pid i
  for p in $PEERS; do peer_cmd "${p%%:*}" ha; done
  sleep 0.5
  for p in $PEERS; do peer_cmd "${p%%:*}" q; done
  for p in $PEERS; do
    pid="${p#*:}"
    i=0
    while kill -0 "$pid" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
  done
  PEERS=""
  pkill -f -- "tail -n0 -F $SDIR/" 2>/dev/null
  return 0
}

# ---------- перевірки (журнал шлюзу, траса команд/подій, SIP-журнали рушія та pjsua, записи WAV) ----------

read -r -d '' CHECK_JS <<'JS'
import fs from 'node:fs'
import path from 'node:path'
const [scn, dir, MGR_URI, FB_URI, ALLOWED, DENIED, GW, CL, MG, FB, MGR_E164] = process.argv.slice(1)
// URI так, як його пише траса мозку: user-частина з 5+ цифр — лише останні 4 цифри (номер клієнта / менеджера)
const mU = (u) => String(u).replace(/^((?:sips?|tel):)([^@;>]*)/i, (m, sc, user) => ((user.match(/\d/g) || []).length >= 5 ? `${sc}…${user.replace(/\D/g, '').slice(-4)}` : m))
const GWA = `127.0.0.1:${GW}`, CLA = `127.0.0.1:${CL}`, MGA = `127.0.0.1:${MG}`, FBA = `127.0.0.1:${FB}`
let pass = 0, fail = 0
const ok = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`  ОК      ${desc}`) } else { fail++; console.log(`  ОШИБКА  ${desc}${detail ? ` — ${detail}` : ''}`) }
  return !!cond
}
const read = (f) => { try { return f ? fs.readFileSync(f, 'utf8') : '' } catch { return '' } }
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
const CB_FILE = path.join(dir, 'data', 'callbacks.json')
const LAST_FILE = path.join(dir, 'data', 'last-clients.json')
const noPending = () => { const j = readJson(CB_FILE); return !fs.existsSync(CB_FILE) || (j && Array.isArray(j.pending) && j.pending.length === 0) }
const find = (d, re) => { try { const n = fs.readdirSync(d).filter((x) => re.test(x)).sort()[0]; return n ? path.join(d, n) : null } catch { return null } }
const logs = path.join(dir, 'data', 'logs')
const journal = read(find(path.join(dir, 'data'), /^calls-.*\.jsonl$/)).split('\n').filter(Boolean).map((l) => JSON.parse(l))
const trace = read(find(logs, /^brain-.*\.log$/)).split('\n').map((l) => {
  const m = l.match(/^\S+ (>>|<<) (\{.*\})$/)
  if (!m) return null
  try { return { d: m[1], o: JSON.parse(m[2]) } } catch { return null }
}).filter(Boolean)
const cmds = trace.filter((x) => x.d === '>>').map((x) => x.o)
const evs = trace.filter((x) => x.d === '<<').map((x) => x.o)
const gwOut = read(path.join(dir, 'gateway.out'))
const gwExit = read(path.join(dir, 'gateway.exit')).trim()

// SIP-повідомлення з журналу pjsip: «TX|RX N bytes Request|Response msg X (…) to|from UDP host:port:» … «--end msg--»
function sip(file) {
  const out = []
  let cur = null
  for (const line of read(file).split('\n')) {
    const m = line.match(/\b(TX|RX) \d+ bytes (Request|Response) msg (\S+) \(\S+\) (?:to|from) \S+ (\S+?):$/)
    if (m) {
      const parts = m[3].split('/')
      cur = { dir: m[1], req: m[2] === 'Request', method: m[2] === 'Request' ? parts[0] : parts[1], code: m[2] === 'Request' ? null : Number(parts[0]), peer: m[4], lines: [] }
      out.push(cur)
      continue
    }
    if (!cur) continue
    if (line.startsWith('--end msg--')) { cur = null; continue }
    cur.lines.push(line)
  }
  for (const b of out) { b.text = b.lines.join('\n'); b.first = b.lines[0] || '' }
  return out
}
const hdr = (b, name) => { const m = b?.text.match(new RegExp(`^${name}:\\s*(.*)$`, 'im')); return m ? m[1].trim() : null }
const callId = (b) => hdr(b, 'Call-ID') || hdr(b, 'i')
const sdpPort = (b) => { const m = b?.text.match(/^m=audio (\d+)/m); return m ? Number(m[1]) : null }
const eng = sip(find(logs, /^engine-.*\.log$/))
const cl = sip(path.join(dir, 'client.log'))
const mg = sip(path.join(dir, 'mgr.log'))
const fb = sip(path.join(dir, 'fb.log'))
const tx = (list, method, peer) => list.filter((b) => b.dir === 'TX' && b.req && b.method === method && (!peer || b.peer === peer))
const rx = (list, method, peer) => list.filter((b) => b.dir === 'RX' && b.req && b.method === method && (!peer || b.peer === peer))
const resp = (list, d, code, method, cid) => list.find((b) => b.dir === d && !b.req && b.code === code && b.method === method && (!cid || callId(b) === cid))

// Формат WAV: {format, channels, rate, bits, dataLen}
function wavHeader(file) {
  let b
  try { b = fs.readFileSync(file) } catch { return {} }
  const h = {}
  let off = 12
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), len = b.readUInt32LE(off + 4)
    if (id === 'fmt ') Object.assign(h, { format: b.readUInt16LE(off + 8), channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) })
    if (id === 'data') { h.dataLen = len; break }
    off += 8 + len + (len & 1)
  }
  return h
}
const mode = (f) => { try { return fs.statSync(f).mode & 0o777 } catch { return null } }

// Частка «гучних» 20-мс кадрів у записі pjsua (WAV PCM16) → секунди звуку
function activeSec(file) {
  let b
  try { b = fs.readFileSync(file) } catch { return 0 }
  let off = 12, rate = 8000, dataOff = -1, dataLen = 0
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), len = b.readUInt32LE(off + 4)
    if (id === 'fmt ') rate = b.readUInt32LE(off + 12)
    if (id === 'data') { dataOff = off + 8; dataLen = len && off + 8 + len <= b.length ? len : b.length - off - 8; break }
    off += 8 + len + (len & 1)
  }
  if (dataOff < 0) return 0
  const n = Math.floor(dataLen / 2), frame = Math.round(rate * 0.02)
  let active = 0
  for (let i = 0; i + frame <= n; i += frame) {
    let sum = 0
    for (let k = 0; k < frame; k++) { const v = b.readInt16LE(dataOff + 2 * (i + k)); sum += v * v }
    if (Math.sqrt(sum / frame) > 300) active++
  }
  return active * 0.02
}

// Послідовність команд мозку → рушію
function order(desc, steps) {
  let i = -1
  for (const [name, pred] of steps) {
    let j = -1
    for (let k = i + 1; k < cmds.length; k++) if (pred(cmds[k])) { j = k; break }
    if (j < 0) return ok(false, desc, `нет шага «${name}» после #${i}`)
    i = j
  }
  return ok(true, `${desc}: ${steps.map((s) => s[0]).join(' → ')}`)
}

const e = journal[0] || {}
const t = e.t || {}
const s = (k) => (t[k] == null ? '—' : (t[k] / 1000).toFixed(2))
const A = evs.find((x) => x.ev === 'incoming')?.call ?? null
const Bs = evs.filter((x) => x.ev === 'dialing').map((x) => x.call)
const B = Bs[0] ?? null
const down = (c) => evs.some((x) => x.ev === 'state' && x.call === c && x.state === 'DISCONNECTED')
const mgrDials = (e.dials || []).filter((d) => d.to === 'manager')
const fbDials = (e.dials || []).filter((d) => d.to === 'fallback')
const dialB = (uri) => evs.filter((x) => x.ev === 'dialing' && cmds.some((c) => c.cmd === 'dial' && c.ref === x.ref && c.uri === mU(uri))).map((x) => x.call)
const engLines = read(find(logs, /^engine-.*\.log$/)).split('\n').filter((l) => l.includes('[engine]'))
const traceText = read(find(logs, /^brain-.*\.log$/))
const nat = `0${ALLOWED.slice(4)}`
const DENIED_E164 = `+380${String(DENIED).replace(/^0/, '')}`
// Повтори набору: усі спроби з кодом code, між ними ~interval, остання почалась у межах вікна від першої
function retriesOk(desc, list, code, intervalMs, windowMs) {
  const gaps = list.slice(1).map((d, i) => d.at - list[i].at)
  ok(list.length >= 2 && list.every((d) => d.code === code), `${desc}: ${list.length} наборов, все ${code}`, JSON.stringify(list))
  ok(gaps.every((g) => g >= intervalMs - 50 && g <= intervalMs + 900), `${desc}: повторы через ~${intervalMs} мс (${gaps.join(', ')} мс)`)
  ok(list.length && list.at(-1).at - list[0].at <= windowMs + 100, `${desc}: последний набор начат в окне ${windowMs} мс от первого (${list.length ? list.at(-1).at - list[0].at : '—'} мс)`)
}
// Голосове повідомлення: файл у data/voicemail/<дата>/, права, формат, звук
function voicemailOk(minSec, maxSec, stop) {
  const v = e.voicemail || {}
  const f = v.file || ''
  ok(f.startsWith(path.join(dir, 'data', 'voicemail') + path.sep) && /\/\d{4}-\d{2}-\d{2}\/\d{6}-0001\.wav$/.test(f), `файл сообщения data/voicemail/<дата>/<время>-<4 цифры>.wav`, f)
  ok(v.stop === stop, `запись остановлена: ${stop}`, String(v.stop))
  ok(v.sec >= minSec && v.sec <= maxSec, `длина записи ${v.sec} с (ожидалось ${minSec}–${maxSec})`)
  ok(mode(f) === 0o600 && mode(path.dirname(f)) === 0o700 && mode(path.join(dir, 'data', 'voicemail')) === 0o700, `права: файл ${mode(f)?.toString(8)}, теки ${mode(path.dirname(f))?.toString(8)}/${mode(path.join(dir, 'data', 'voicemail'))?.toString(8)}`)
  const h = wavHeader(f)
  ok(h.format === 1 && h.channels === 1 && h.rate === 8000 && h.bits === 16 && Math.abs(h.dataLen / 16000 - v.sec) < 0.05, `WAV PCM 16 бит моно 8 кГц, длина в заголовке ${(h.dataLen / 16000).toFixed(2)} с`, JSON.stringify(h))
  const a = activeSec(f)
  ok(a > 1, `в записи голос клиента: ${a.toFixed(1)} с звука`)
  const rd = evs.find((x) => x.ev === 'record_done' && x.call === A)
  ok(rd && rd.file === f && rd.final === true, 'событие record_done: файл закрыт движком (заголовок с длиной)', JSON.stringify(rd))
  return rd
}

// Секунди тону hz у записі pjsua: 20-мс кадри з рівнем і часткою потужності на hz (Гьорцель) — «голос» ШІ (700 Гц)
function toneSec(file, hz) {
  let b
  try { b = fs.readFileSync(file) } catch { return 0 }
  let off = 12, rate = 8000, dataOff = -1, dataLen = 0
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), len = b.readUInt32LE(off + 4)
    if (id === 'fmt ') rate = b.readUInt32LE(off + 12)
    if (id === 'data') { dataOff = off + 8; dataLen = len && off + 8 + len <= b.length ? len : b.length - off - 8; break }
    off += 8 + len + (len & 1)
  }
  if (dataOff < 0) return 0
  const n = Math.floor(dataLen / 2), N = Math.round(rate * 0.02), k = 2 * Math.cos((2 * Math.PI * hz) / rate)
  let hits = 0
  for (let i = 0; i + N <= n; i += N) {
    let s1 = 0, s2 = 0, en = 0
    for (let j = 0; j < N; j++) { const x = b.readInt16LE(dataOff + 2 * (i + j)); en += x * x; const s0 = x + k * s1 - s2; s2 = s1; s1 = s0 }
    if (en / N < 300 * 300) continue
    if ((s1 * s1 + s2 * s2 - k * s1 * s2) / (N * N / 2) / (en / N) > 0.6) hits++
  }
  return hits * 0.02
}
const aiRec = readJson(path.join(dir, 'ai-rec.json'))
const aiSess = e.ai?.sessions || []
const aiTools = aiSess.flatMap((x) => (x.toolCalls || []).map((tc) => ({ ...tc, abs: x.at + tc.at })))

const lines = scn === 's22' ? 3 : ['s7', 's19', 's20', 's21'].includes(scn) ? 2 : 1 // s7: звонок клиента и перезвон менеджера; s19–s21: клиент и присоединившийся менеджер
// Номер клиента и PIN — не в трассе мозга (URI набора маской, цифр DTMF нет) и не в строках [engine] лога движка
ok(!traceText.includes(nat.slice(1)) && !engLines.some((l) => l.includes(nat.slice(1))), 'полного номера клиента нет ни в трассе мозга, ни в строках [engine] лога движка')
ok(!evs.some((x) => x.ev === 'dtmf' && x.digit !== '<…>') && !traceText.includes('2468'), 'в трассе нет цифр DTMF (и PIN)')
ok(journal.length === lines, `в журнале шлюза строк: ${lines}`, `строк ${journal.length}`)
for (const j of journal) {
  console.log(`  журнал: kind=${j.kind} outcome=${j.outcome} reason=${j.reason} number=${j.number} xferCode=${j.xferCode} cardSource=${j.cardSource} confirm=${JSON.stringify(j.confirm)} callback=${JSON.stringify(j.callback)} dials=${JSON.stringify(j.dials)} retries=${j.retries} errors=${JSON.stringify(j.errors)}`)
  console.log(`  шаги, с от входящего: ${Object.entries(j.t || {}).map(([k, v]) => `${k} ${(v / 1000).toFixed(2)}`).join(', ')}`)
}

switch (scn) {
  case 's1': {
    ok(e.outcome === 'connected' && e.reason == null && e.kind === 'client', 'исход connected', `${e.outcome}/${e.reason}`)
    ok(e.number === ALLOWED, `номер клиента ${ALLOWED} (пропущен флагом --allow)`, e.number)
    ok(e.confirm?.manager?.digit === '1' && e.confirm.manager.plays === 1, 'менеджер ответил «1» на вопрос с первого раза', JSON.stringify(e.confirm))
    ok(evs.some((x) => x.ev === 'dtmf' && x.call === B && x.method === 'rfc2833'), 'движок сообщил DTMF (RFC 2833) с ноги менеджера; цифра — в журнале, в трассе скрыта')
    ok(t.cardDone < t.confirm && t.confirm < t.digit && t.digit <= t.xfer, 'карточка → вопрос «1 / 2» → «1» → REFER', `${s('cardDone')} ${s('confirm')} ${s('digit')} ${s('xfer')}`)
    const last = readJson(LAST_FILE)
    ok(last?.managers?.[MGR_E164]?.number === ALLOWED && mode(LAST_FILE) === 0o600 && e.lastClientFor === MGR_E164, `last-clients.json: менеджер ${MGR_E164} → этот клиент, права 0600`, JSON.stringify(last))
    ok(noPending(), 'ожидающих перезвона нет (менеджер ответил)')
    ok(e.xferCode === 200, 'финальный NOTIFY перевода — 200', String(e.xferCode))
    ok(e.dials?.length === 1 && e.dials[0].code === 200 && e.retries === 0, 'менеджер ответил с первого набора', JSON.stringify(e.dials))
    ok(e.cardSource === 'generic', 'карточка — файл --card (синтез выключен)', e.cardSource)
    ok(t.answer < t.greeting && t.greeting < t.greetingDone && t.greetingDone <= t.hold, 'клиенту: ответ → приветствие до конца → ожидание', `${s('answer')} ${s('greeting')} ${s('greetingDone')} ${s('hold')}`)
    ok(t.dial < t.managerAnswered && t.managerAnswered <= t.card && t.card < t.cardDone && t.cardDone < t.xfer && t.xfer < t.xferFinal, 'менеджеру: набор → ответ → карточка до конца → REFER → NOTIFY 200', `${s('dial')} ${s('managerAnswered')} ${s('card')} ${s('cardDone')} ${s('xfer')} ${s('xferFinal')}`)
    order('команды движку', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A && c.code === 200],
      ['play greeting', (c) => c.cmd === 'play' && c.call === A && c.tag === 'greeting' && !c.loop],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['play card менеджеру', (c) => c.cmd === 'play' && c.call === B && c.tag === 'card'],
      ['play confirm менеджеру', (c) => c.cmd === 'play' && c.call === B && c.tag === 'confirm'],
      ['xfer_replaces', (c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === B],
    ])
    const iHold = cmds.findIndex((c) => c.cmd === 'play' && c.call === A && c.tag === 'hold' && c.loop === true)
    ok(iHold >= 0 && iHold < cmds.findIndex((c) => c.cmd === 'xfer_replaces'), 'после приветствия клиенту — ожидание по кругу (play hold loop) до перевода')
    ok(evs.some((x) => x.ev === 'play_done' && x.call === A && x.tag === 'greeting') && evs.some((x) => x.ev === 'play_done' && x.call === B && x.tag === 'card'), 'play_done: приветствие у клиента и карточка у менеджера доиграли')
    ok(evs.some((x) => x.ev === 'xfer' && x.call === A && x.final && x.code === 200), 'событие xfer final 200 на ноге клиента')
    ok(A != null && B != null && down(A) && down(B), `обе ноги шлюза закрыты (клиент #${A}, менеджер #${B})`)
    const refer = tx(eng, 'REFER', CLA)[0]
    const rt = hdr(refer, 'Refer-To') || ''
    ok(refer && rt.includes(`${MGR_URI.slice(4)}`) && /\?Replaces=/.test(rt) && !/Require=replaces/i.test(rt), 'шлюз → клиенту REFER, Refer-To на менеджера с ?Replaces= (без Require=replaces, как консоль pjsua с Binotel)', rt.slice(0, 120))
    ok(rx(cl, 'REFER', GWA).length >= 1, 'клиент получил REFER от шлюза')
    const inv = tx(cl, 'INVITE', MGA).find((b) => b.first.startsWith(`INVITE ${MGR_URI.split('@')[0]}@`) && hdr(b, 'Replaces'))
    const repl = hdr(inv, 'Replaces') || ''
    ok(!!inv, 'клиент → менеджеру INVITE с заголовком Replaces', repl.slice(0, 80))
    const cid = callId(inv)
    const ok200 = resp(cl, 'RX', 200, 'INVITE', cid)
    ok(!!ok200, 'менеджер ответил 200 на INVITE с Replaces')
    ok(sdpPort(inv) >= 4100 && sdpPort(inv) < 4200 && sdpPort(ok200) >= 4200 && sdpPort(ok200) < 4300, `голос напрямую клиент↔менеджер (RTP ${sdpPort(inv)} ↔ ${sdpPort(ok200)}, не через порт шлюза)`)
    const mInv = rx(mg, 'INVITE', CLA).find((b) => hdr(b, 'Replaces'))
    const replacedCid = repl.split(';')[0]
    const mBye = tx(mg, 'BYE', GWA).find((b) => callId(b) === replacedCid)
    ok(!!mInv && !!mBye, 'у менеджера старый звонок от шлюза заменён: BYE шлюзу по Call-ID из Replaces', replacedCid)
    ok(tx(cl, 'BYE', MGA).some((b) => callId(b) === cid), 'прямой разговор клиент–менеджер жил до конца теста (BYE клиент → менеджер)')
    const ca = activeSec(path.join(dir, 'client-rec.wav')), ma = activeSec(path.join(dir, 'mgr-rec.wav'))
    ok(ca >= 3, `клиент слышал приветствие и ожидание (${ca.toFixed(1)} с звука)`)
    ok(ma >= 2, `менеджер слышал карточку (${ma.toFixed(1)} с звука)`)
    break
  }
  case 's2': {
    const FB_B = dialB(FB_URI)[0] ?? null
    ok(e.outcome === 'connected_fallback' && e.reason === 'manager_timeout' && e.answeredBy === 'fallback', 'исход connected_fallback (manager_timeout), ответила запасная', `${e.outcome}/${e.reason}/${e.answeredBy}`)
    ok(e.xferCode === 200, 'финальный NOTIFY перевода — 200', String(e.xferCode))
    ok(t.managerAnswered == null && t.card == null && mgrDials.length === 1, 'менеджер не ответил, карточки ему не было')
    const wait = t.fallback - t.dial
    ok(wait >= 3500 && wait <= 5500, `набор запасной через ${(wait / 1000).toFixed(1)} с после набора менеджера (VG_MANAGER_TIMEOUT_SEC=4)`)
    ok(fbDials.length === 1 && fbDials[0].code === 200 && e.fbCardSource === 'generic', 'запасная ответила с первого набора, ей сыграна карточка (--card)', JSON.stringify(fbDials))
    ok(e.noAnswerMode === 'fallback' && e.confirm?.fallback?.digit === '1' && !e.confirm?.manager, 'режим fallback; запасная ответила «1» на вопрос', JSON.stringify(e.confirm))
    ok(evs.some((x) => x.ev === 'dtmf' && x.call === FB_B), 'движок сообщил DTMF с ноги запасной')
    ok(noPending(), 'в режиме fallback перезвон не откладывается')
    ok(t.fbDial < t.fbAnswered && t.fbAnswered <= t.fbCard && t.fbCard < t.fbCardDone && t.fbCardDone < t.fbXfer && t.fbXfer < t.fbXferFinal, 'запасной: набор → ответ → карточка до конца → REFER → NOTIFY 200', `${s('fbDial')} ${s('fbAnswered')} ${s('fbCard')} ${s('fbCardDone')} ${s('fbXfer')} ${s('fbXferFinal')}`)
    order('команды движку', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['hangup менеджера (CANCEL)', (c) => c.cmd === 'hangup' && c.call === B],
      ['dial запасной', (c) => c.cmd === 'dial' && c.uri === mU(FB_URI)],
      ['play card запасной', (c) => c.cmd === 'play' && c.call === FB_B && c.tag === 'card'],
      ['play confirm запасной', (c) => c.cmd === 'play' && c.call === FB_B && c.tag === 'confirm'],
      ['xfer_replaces', (c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === FB_B],
    ])
    ok(!cmds.some((c) => c.cmd === 'xfer'), 'слепого перевода (xfer без Replaces) не было')
    ok(!cmds.some((c) => c.cmd === 'stop' && c.call === A), 'клиент до перевода слушал ожидание (stop не было)')
    ok(evs.some((x) => x.ev === 'xfer' && x.call === A && x.final && x.code === 200), 'событие xfer final 200 на ноге клиента')
    ok(down(A) && down(B) && FB_B != null && down(FB_B), 'все три ноги шлюза закрыты')
    ok(tx(eng, 'CANCEL', MGA).length >= 1 && rx(mg, 'CANCEL', GWA).length >= 1, 'шлюз отменил звонок менеджеру (CANCEL)')
    const refer = tx(eng, 'REFER', CLA)[0]
    const rt = hdr(refer, 'Refer-To') || ''
    ok(refer && rt.includes(`op@${FBA}`) && /\?Replaces=/.test(rt), 'шлюз → клиенту REFER на запасную с ?Replaces=', rt.slice(0, 120))
    const inv = tx(cl, 'INVITE', FBA).find((b) => b.first.startsWith('INVITE sip:op@') && hdr(b, 'Replaces'))
    ok(!!inv, 'клиент → запасной INVITE с Replaces')
    const cid = callId(inv)
    ok(!!resp(cl, 'RX', 200, 'INVITE', cid) && !!resp(fb, 'TX', 200, 'INVITE', cid), 'запасная ответила 200, клиент соединён с ней напрямую')
    const replacedCid = (hdr(inv, 'Replaces') || '').split(';')[0]
    ok(tx(fb, 'BYE', GWA).some((b) => callId(b) === replacedCid), 'у запасной старый звонок от шлюза заменён: BYE шлюзу по Call-ID из Replaces', replacedCid)
    ok(tx(cl, 'BYE', FBA).some((b) => callId(b) === cid), 'разговор с запасной жил до конца теста (BYE клиент → запасная)')
    const fa = activeSec(path.join(dir, 'fb-rec.wav'))
    ok(fa >= 2, `запасная слышала карточку (${fa.toFixed(1)} с звука)`)
    break
  }
  case 's3': {
    ok(e.outcome === 'rejected' && e.reason === 'not_allowed', 'исход rejected (not_allowed)', `${e.outcome}/${e.reason}`)
    ok(e.number === `…${DENIED.slice(-4)}`, `номер ${DENIED} — не из списка, в журнале только последние 4 цифры`, e.number)
    ok(!read(find(path.join(dir, 'data'), /^calls-.*\.jsonl$/)).includes(DENIED.slice(1)) && !gwOut.includes(DENIED.slice(1)), 'полного чужого номера нет ни в журнале, ни в статусе')
    const inc = evs.find((x) => x.ev === 'incoming') || {}
    ok(inc.number === `…${DENIED.slice(-4)}` && !('name' in inc) && !('from' in inc), 'в трассе входящий без имени и URI, номер маской', JSON.stringify(inc))
    ok(cmds.some((c) => c.cmd === 'hangup' && c.call === A && c.code === 486) && !cmds.some((c) => c.cmd === 'answer' || c.cmd === 'dial'), 'шлюз не отвечал и не звонил менеджеру: только hangup 486')
    ok(!!resp(cl, 'RX', 486, 'INVITE'), 'клиент получил 486 Busy Here')
    ok(/разрешены: \+380500000001 \+ внутренние/.test(gwOut), 'по умолчанию разрешённых нет, тестовый номер только добавлен флагом')
    break
  }
  case 's4': {
    ok(e.outcome === 'voicemail' && e.reason === 'manager_503' && e.fallbackReason === 'fallback_503', 'исход voicemail (manager_503, fallback_503)', `${e.outcome}/${e.reason}/${e.fallbackReason}`)
    retriesOk('менеджер', mgrDials, 503, 1000, 3000)
    retriesOk('запасная', fbDials, 503, 1000, 3000)
    ok(e.retries === mgrDials.length - 1 && e.fallbackRetries === fbDials.length - 1, `повторов: менеджеру ${e.retries}, запасной ${e.fallbackRetries}`)
    const refs = cmds.filter((c) => c.cmd === 'dial').map((c) => c.ref)
    ok(new Set(refs).size === refs.length && Bs.length === refs.length, `все наборы с разными ref: ${refs.join(', ')}`)
    ok(new Set(mg.filter((b) => b.dir === 'TX' && !b.req && b.code === 503 && b.method === 'INVITE' && b.peer === GWA).map(callId)).size === mgrDials.length &&
      new Set(fb.filter((b) => b.dir === 'TX' && !b.req && b.code === 503 && b.method === 'INVITE' && b.peer === GWA).map(callId)).size === fbDials.length, 'менеджер и запасная отвечали шлюзу 503 на каждый набор')
    order('команды движку', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['dial запасной', (c) => c.cmd === 'dial' && c.uri === mU(FB_URI)],
      ['stop ожидания', (c) => c.cmd === 'stop' && c.call === A],
      ['play voicemail', (c) => c.cmd === 'play' && c.call === A && c.tag === 'voicemail' && !c.loop],
      ['play beep', (c) => c.cmd === 'play' && c.call === A && c.tag === 'beep' && !c.loop],
      ['record', (c) => c.cmd === 'record' && c.call === A],
      ['record_stop', (c) => c.cmd === 'record_stop' && c.call === A],
      ['hangup клиента', (c) => c.cmd === 'hangup' && c.call === A],
    ])
    ok(!cmds.some((c) => c.cmd === 'xfer' || c.cmd === 'xfer_replaces'), 'переводов не было')
    ok(evs.some((x) => x.ev === 'play_done' && x.call === A && x.tag === 'voicemail') && evs.some((x) => x.ev === 'play_done' && x.call === A && x.tag === 'beep'), 'фраза голосовой почты и сигнал доиграли')
    const rd = voicemailOk(3.5, 5, 'max')
    ok(rd?.reason === 'stop', 'запись остановлена командой record_stop через VG_VOICEMAIL_MAX_SEC=4', JSON.stringify(rd))
    ok(rx(cl, 'BYE', GWA).length >= 1 && down(A), 'после записи шлюз положил трубку клиента')
    ok(activeSec(path.join(dir, 'client-rec.wav')) >= 5, 'клиент слышал приветствие, ожидание, фразу почты и сигнал')
    break
  }
  case 's5': {
    ok(e.outcome === 'voicemail' && e.reason === 'manager_timeout' && e.fallbackReason === 'fallback_timeout', 'исход voicemail (manager_timeout, fallback_timeout)', `${e.outcome}/${e.reason}/${e.fallbackReason}`)
    ok(mgrDials.length === 1 && fbDials.length === 1, 'по одному набору менеджеру и запасной', JSON.stringify(e.dials))
    ok(t.fallback - t.dial >= 3500 && t.fallback - t.dial <= 5500 && t.voicemail - t.fbDial >= 2500 && t.voicemail - t.fbDial <= 4500,
      `тайм-ауты: менеджер ${((t.fallback - t.dial) / 1000).toFixed(1)} с (4), запасная ${((t.voicemail - t.fbDial) / 1000).toFixed(1)} с (VG_FALLBACK_TIMEOUT_SEC=3)`)
    ok(tx(eng, 'CANCEL', MGA).length >= 1 && rx(mg, 'CANCEL', GWA).length >= 1 && tx(eng, 'CANCEL', FBA).length >= 1 && rx(fb, 'CANCEL', GWA).length >= 1, 'шлюз отменил оба набора (CANCEL менеджеру и запасной)')
    ok(e.managerCode === 487 && e.fallbackCode === 487 && mgrDials[0]?.code === 487 && fbDials[0]?.code === 487, 'коды отменённых наборов в журнале — 487', JSON.stringify(e.dials))
    const rd = voicemailOk(1.5, 4, 'client_hangup')
    ok(rd?.reason === 'hangup', 'запись закрыл движок по отбою клиента', JSON.stringify(rd))
    ok(!cmds.some((c) => c.cmd === 'record_stop') && !cmds.some((c) => c.cmd === 'hangup' && c.call === A), 'record_stop и hangup клиента не понадобились: он положил трубку сам')
    ok(tx(cl, 'BYE', GWA).length >= 1, 'клиент положил трубку (BYE шлюзу)')
    break
  }
  case 's6': {
    const v = e.voicemail || {}
    ok(e.outcome === 'voicemail_empty' && e.reason === 'manager_486' && e.fallbackReason === 'fallback_486', 'исход voicemail_empty (manager_486, fallback_486)', `${e.outcome}/${e.reason}/${e.fallbackReason}`)
    ok(v.empty === true && v.removed === true && v.file === null && v.stop === 'client_hangup' && v.sec >= 0 && v.sec < 1, 'в журнале: сообщения нет, запись < 1 с, пустой файл удалён', JSON.stringify(v))
    const rd = evs.find((x) => x.ev === 'record_done' && x.call === A)
    ok(rd && rd.reason === 'hangup' && rd.sec < 1, 'record_done от движка: отбой во время записи, < 1 с', JSON.stringify(rd))
    ok(rd?.file && !fs.existsSync(rd.file), 'файла пустого сообщения на диске нет', rd?.file)
    const vdir = path.join(dir, 'data', 'voicemail')
    const left = fs.existsSync(vdir) ? fs.readdirSync(vdir).flatMap((d) => fs.readdirSync(path.join(vdir, d))) : []
    ok(left.length === 0, 'в data/voicemail/ ничего не осталось', left.join(', '))
    // привітання не обірвали: play_done привітання прийшов раніше за stop і фразу пошти
    const iGreetDone = trace.findIndex((x) => x.d === '<<' && x.o.ev === 'play_done' && x.o.call === A && x.o.tag === 'greeting')
    const iStop = trace.findIndex((x) => x.d === '>>' && x.o.cmd === 'stop' && x.o.call === A)
    const iPrompt = trace.findIndex((x) => x.d === '>>' && x.o.cmd === 'play' && x.o.call === A && x.o.tag === 'voicemail')
    ok(iGreetDone >= 0 && iStop > iGreetDone && iPrompt > iStop, 'приветствие доиграло до конца, потом stop и фраза почты', `play_done ${iGreetDone}, stop ${iStop}, play voicemail ${iPrompt}`)
    ok(t.fallback - t.dial < 1500 && t.voicemail < t.greetingDone && t.greetingDone <= t.vmPrompt, `оба отказали за ${((t.voicemail - t.dial) / 1000).toFixed(1)} с, почта ждала приветствие (${s('voicemail')} → ${s('greetingDone')} → ${s('vmPrompt')})`)
    ok(!cmds.some((c) => c.cmd === 'play' && c.call === A && c.tag === 'hold'), 'ожидание после отказов не включалось')
    ok(cmds.some((c) => c.cmd === 'record' && c.call === A) && !cmds.some((c) => c.cmd === 'record_stop'), 'запись начата, остановил её отбой клиента')
    break
  }
  case 's7': {
    const e0 = journal[0] || {}
    const e1 = journal[1] || {}
    const t0 = e0.t || {}
    const t1 = e1.t || {}
    const incs = evs.filter((x) => x.ev === 'incoming').map((x) => x.call)
    const [A1, M] = incs
    const [B1, C] = Bs
    // 1) клієнт, менеджер мовчить
    ok(e0.kind === 'client' && e0.outcome === 'busy_callback' && e0.reason === 'manager_no_confirm', 'звонок клиента: busy_callback (manager_no_confirm)', `${e0.kind}/${e0.outcome}/${e0.reason}`)
    ok(e0.confirm?.manager?.plays === 2 && e0.confirm.manager.digit === null, 'вопрос «1 / 2» прозвучал дважды, цифры не было', JSON.stringify(e0.confirm))
    ok(t0.confirmRepeat - t0.confirm >= 2900 && t0.notice - t0.confirmRepeat >= 2900, `повтор вопроса и отказ — после паузы VG_CONFIRM_TIMEOUT_SEC=2 (${((t0.confirmRepeat - t0.confirm) / 1000).toFixed(1)} с, ${((t0.notice - t0.confirmRepeat) / 1000).toFixed(1)} с)`)
    ok(e0.callback?.stored === true && e0.callback.managerKey === MGR_E164, 'перезвон сохранён под ключом менеджера', JSON.stringify(e0.callback))
    order('команды первого звонка', [
      ['answer клиенту', (c) => c.cmd === 'answer' && c.call === A1],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['play card', (c) => c.cmd === 'play' && c.call === B1 && c.tag === 'card'],
      ['play confirm', (c) => c.cmd === 'play' && c.call === B1 && c.tag === 'confirm'],
      ['play confirm ещё раз', (c) => c.cmd === 'play' && c.call === B1 && c.tag === 'confirm'],
      ['hangup менеджера', (c) => c.cmd === 'hangup' && c.call === B1],
      ['stop ожидания', (c) => c.cmd === 'stop' && c.call === A1],
      ['play busy клиенту', (c) => c.cmd === 'play' && c.call === A1 && c.tag === 'busy'],
      ['hangup клиента', (c) => c.cmd === 'hangup' && c.call === A1],
    ])
    ok(evs.some((x) => x.ev === 'play_done' && x.call === A1 && x.tag === 'busy') && rx(cl, 'BYE', GWA).length >= 1, 'клиент дослушал «линия занята», шлюз положил трубку (BYE клиенту)')
    const before = readJson(path.join(dir, 'callbacks-before.json'))
    const p = before?.pending?.[0] || {}
    ok(before?.v === 1 && before.pending.length === 1 && p.managerKey === MGR_E164 && p.clientNumber === ALLOWED && p.id && Number.isFinite(p.ts), 'callbacks.json до перезвона: клиент и менеджер', JSON.stringify(before))
    ok(p.card === 'Дзвонить клієнт.' && !/\d{4}/.test(p.card), 'в передзвоне карточка без номера телефона', p.card)
    ok(readJson(LAST_FILE)?.managers?.[MGR_E164]?.number === ALLOWED, 'last-clients.json: менеджеру предлагали этого клиента')
    // 2) менеджер передзвонює
    ok(e1.kind === 'callback' && e1.outcome === 'connected_callback' && e1.number === MGR_E164 && e1.answeredBy === 'client', 'перезвон: connected_callback, звонил менеджер', `${e1.kind}/${e1.outcome}/${e1.number}`)
    ok(e1.pin === 'ok' && t1.pinPrompt != null && t1.pinOk != null && t1.pinOk <= t1.cbDial, 'внешний номер менеджера: фраза PIN, PIN верный, потом набор клиента', `${e1.pin} ${JSON.stringify(t1)}`)
    ok(e1.callback?.source === 'pending' && e1.callback.removed === true && e1.callback.client === ALLOWED && e1.callback.pendingId === p.id, 'перезвон взял ожидающего клиента и снял ожидание', JSON.stringify(e1.callback))
    order('команды перезвона', [
      ['answer менеджеру', (c) => c.cmd === 'answer' && c.call === M],
      ['play pin менеджеру', (c) => c.cmd === 'play' && c.call === M && c.tag === 'pin'],
      ['dial клиента', (c) => c.cmd === 'dial' && c.uri === mU(`sip:${nat}@${CLA}`)],
      ['play cbConnecting менеджеру', (c) => c.cmd === 'play' && c.call === M && c.tag === 'cbConnecting'],
      ['play cbGreeting клиенту', (c) => c.cmd === 'play' && c.call === C && c.tag === 'cbGreeting'],
      ['xfer_replaces (нога менеджера, Replaces ноги клиента)', (c) => c.cmd === 'xfer_replaces' && c.call === M && c.dest === C],
    ])
    const iM = cmds.findIndex((c) => c.cmd === 'answer' && c.call === M)
    ok(iM > 0 && !cmds.slice(iM).some((c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)), 'на перезвоне шлюз не звонил менеджеру (петли нет)')
    ok(!cmds.slice(iM).some((c) => c.tag === 'confirm'), 'на перезвоне вопроса «1 / 2» нет')
    const dM = cmds.findIndex((c) => c.cmd === 'dial' && c.uri === mU(`sip:${nat}@${CLA}`))
    const pM = cmds.findIndex((c) => c.cmd === 'play' && c.call === M && c.tag === 'pin')
    ok(dM > pM && pM > iM && cmds.slice(pM + 1, dM).every((c) => c.cmd === 'stop' && c.call === M) && t1.cbDial - t1.pinOk < 200, 'клиента набрали сразу после верного PIN')
    ok(cmds.some((c) => c.cmd === 'play' && c.call === M && c.tag === 'hold' && c.loop), 'менеджер ждал на удержании')
    const refer = tx(eng, 'REFER', MGA)[0]
    const rt = hdr(refer, 'Refer-To') || ''
    ok(refer && rt.includes(`${nat}@${CLA}`) && /\?Replaces=/.test(rt), 'шлюз → менеджеру REFER: Refer-To на клиента с ?Replaces=', rt.slice(0, 120))
    const inv = tx(mg, 'INVITE', CLA).find((b) => hdr(b, 'Replaces'))
    ok(!!inv, 'менеджер → клиенту INVITE с Replaces')
    const cid = callId(inv)
    const ok200 = resp(mg, 'RX', 200, 'INVITE', cid)
    ok(!!ok200, 'клиент ответил менеджеру 200')
    ok(sdpPort(inv) >= 4200 && sdpPort(inv) < 4300 && sdpPort(ok200) >= 4100 && sdpPort(ok200) < 4200, `голос напрямую менеджер↔клиент (RTP ${sdpPort(inv)} ↔ ${sdpPort(ok200)})`)
    const replacedCid = (hdr(inv, 'Replaces') || '').split(';')[0]
    ok(tx(cl, 'BYE', GWA).some((b) => callId(b) === replacedCid), 'у клиента звонок от шлюза заменён: BYE шлюзу по Call-ID из Replaces', replacedCid)
    ok(tx(cl, 'BYE', MGA).some((b) => callId(b) === cid), 'прямой разговор клиент–менеджер жил до конца теста (BYE клиент → менеджер)')
    ok(noPending() && mode(CB_FILE) === 0o600, 'после перезвона ожидающих нет; callbacks.json — 0600')
    ok([A1, B1, M, C].every((c) => c != null && down(c)), 'все ноги шлюза закрыты')
    ok(activeSec(path.join(dir, 'mgr-rec.wav')) >= 4, 'менеджер слышал карточку, вопрос, «соединяем» и ожидание')
    ok(activeSec(path.join(dir, 'client-rec.wav')) >= 4, 'клиент слышал приветствие, ожидание, «линия занята» и приветствие перезвона')
    break
  }
  case 's8': {
    ok(e.kind === 'callback' && e.outcome === 'callback_none' && e.reason === 'no_target' && e.number === MGR_E164 && e.pin === 'ok', 'исход callback_none (no_target), звонил менеджер, PIN верный', `${e.kind}/${e.outcome}/${e.reason}/${e.number}/${e.pin}`)
    ok(!cmds.some((c) => c.cmd === 'dial'), 'шлюз никому не звонил (ни клиенту, ни менеджеру — петли нет)')
    order('команды', [
      ['answer менеджеру', (c) => c.cmd === 'answer' && c.call === A],
      ['play pin', (c) => c.cmd === 'play' && c.call === A && c.tag === 'pin'],
      ['play cbNone', (c) => c.cmd === 'play' && c.call === A && c.tag === 'cbNone'],
      ['hangup', (c) => c.cmd === 'hangup' && c.call === A],
    ])
    ok(!cmds.some((c) => c.cmd === 'play' && (c.tag === 'cbConnecting' || c.tag === 'hold')), 'без «соединяем» и удержания')
    ok(evs.some((x) => x.ev === 'play_done' && x.call === A && x.tag === 'cbNone') && rx(mg, 'BYE', GWA).length >= 1, 'фраза доиграла, менеджер получил BYE от шлюза')
    ok(activeSec(path.join(dir, 'mgr-rec.wav')) >= 0.8, 'менеджер слышал фразу «нет клиентов»')
    ok(noPending(), 'ожидающих перезвона нет')
    break
  }
  case 's9': {
    ok(e.kind === 'callback' && e.outcome === 'rejected' && e.reason === 'manager_external' && e.number === `…${MGR_E164.slice(-4)}`, 'исход rejected (manager_external), номер менеджера маской', `${e.kind}/${e.outcome}/${e.reason}/${e.number}`)
    ok(cmds.some((c) => c.cmd === 'hangup' && c.call === A && c.code === 486) && !cmds.some((c) => c.cmd === 'answer' || c.cmd === 'dial'), 'шлюз не отвечал и никому не звонил (ни клиенту, ни менеджеру): только hangup 486')
    ok(!!resp(mg, 'RX', 486, 'INVITE'), 'менеджер получил 486 Busy Here')
    const j = readJson(CB_FILE)
    ok(j?.pending?.length === 1 && j.pending[0].clientNumber === ALLOWED, 'ожидающий перезвона клиент на месте')
    ok(/внешних номеров менеджеров \(\+380500000002\) получат «занято» \(486\)/.test(gwOut) && /отклоняю \(486\): перезвон с внешних номеров выключен/.test(gwOut), 'шлюз предупредил при старте и на входящем')
    break
  }
  case 's10': {
    const M = A
    const C = B
    ok(e.kind === 'callback' && e.outcome === 'connected_callback' && e.pin === 'ok' && e.callback?.referOn === 'client' && e.callback.source === 'pending' && e.callback.removed === true, 'перезвон connected_callback, REFER на ноге клиента, ожидание снято', `${e.outcome}/${JSON.stringify(e.callback)}`)
    order('команды', [
      ['answer менеджеру', (c) => c.cmd === 'answer' && c.call === M],
      ['play pin', (c) => c.cmd === 'play' && c.call === M && c.tag === 'pin'],
      ['dial клиента', (c) => c.cmd === 'dial' && c.uri === mU(`sip:${nat}@${CLA}`)],
      ['play cbGreeting клиенту', (c) => c.cmd === 'play' && c.call === C && c.tag === 'cbGreeting'],
      ['xfer_replaces (нога клиента, Replaces ноги менеджера)', (c) => c.cmd === 'xfer_replaces' && c.call === C && c.dest === M],
    ])
    const refer = tx(eng, 'REFER', CLA)[0]
    const rt = hdr(refer, 'Refer-To') || ''
    // Refer-To — URI менеджера з From його INVITE (pjsip у From/To порт не пише — тому менеджер у s10 на :5060)
    ok(refer && rt.includes(`sip:${MGR_URI.slice(4).split(':')[0]}`) && /\?Replaces=/.test(rt) && !rt.includes(nat), 'шлюз → клиенту REFER: Refer-To на менеджера с ?Replaces=, номера клиента в нём нет', rt.slice(0, 120))
    ok(tx(eng, 'REFER', MGA).length === 0, 'менеджеру шлюз REFER не слал')
    const inv = tx(cl, 'INVITE', MGA).find((b) => hdr(b, 'Replaces'))
    ok(!!inv, 'клиент → менеджеру INVITE с Replaces')
    const cid = callId(inv)
    ok(!!resp(cl, 'RX', 200, 'INVITE', cid), 'менеджер ответил клиенту 200')
    const replacedCid = (hdr(inv, 'Replaces') || '').split(';')[0]
    ok(tx(mg, 'BYE', GWA).some((b) => callId(b) === replacedCid), 'у менеджера звонок от шлюза заменён: BYE шлюзу по Call-ID из Replaces', replacedCid)
    ok(tx(cl, 'BYE', MGA).some((b) => callId(b) === cid), 'прямой разговор клиент–менеджер жил до конца теста (BYE клиент → менеджер)')
    ok(noPending(), 'ожидающих перезвона нет')
    ok([M, C].every((c) => c != null && down(c)), 'обе ноги шлюза закрыты')
    break
  }
  case 's11': {
    ok(e.outcome === 'ai_noted' && e.reason === 'manager_timeout' && e.noAnswerMode === 'ai', 'исход ai_noted (менеджер не взял, ответил ИИ)', `${e.outcome}/${e.reason}/${e.noAnswerMode}`)
    ok(e.ai?.kind === 'busy' && aiSess.length === 1 && aiSess[0].provider === 'elevenlabs', 'одна сессия ИИ (elevenlabs) вместо «линия занята»', JSON.stringify(e.ai?.kind))
    ok(JSON.stringify(aiTools.map((x) => [x.name, x.ok])) === JSON.stringify([['get_request_status', true], ['save_question_for_manager', true], ['end_call', true]]), 'инструменты: стан заявки → вопрос → завершить', JSON.stringify(aiTools))
    order('команды', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['hangup менеджера (тайм-аут)', (c) => c.cmd === 'hangup' && c.call === B],
      ['audio_start ноги клиента', (c) => c.cmd === 'audio_start' && c.call === A && c.rate === 8000],
      ['stop удержания (ИИ заговорил)', (c) => c.cmd === 'stop' && c.call === A],
      ['hangup клиента', (c) => c.cmd === 'hangup' && c.call === A],
    ])
    ok(!cmds.some((c) => c.cmd === 'play' && c.tag === 'busy'), '«линия занята» не звучала')
    ok(evs.some((x) => x.ev === 'audio' && x.call === A && x.state === 'started') && evs.some((x) => x.ev === 'audio' && x.call === A && x.state === 'closed'), 'движок открыл и закрыл поток звука к мозгу')
    const init = aiRec?.inits?.[0]?.conversation_config_override || {}
    ok(/штучний інтелект/.test(init.agent?.first_message || '') && /записуємо розмову, щоб/.test(init.agent?.first_message || '') && init.agent?.language === 'uk', 'первая фраза: «штучний інтелект», объявление о записи с целью, язык uk', init.agent?.first_message)
    ok(/завжди відповідай українською/.test(init.agent?.prompt?.prompt || ''), 'инструкции модели — на украинском, отвечать по-украински')
    ok(!JSON.stringify(aiRec?.inits || []).includes(nat.slice(1)), 'номера клиента в данных для ИИ нет')
    ok(aiRec?.toolResults?.length === 2 && aiRec.toolResults[1].result?.saved === true, 'результаты инструментов дошли до «модели» (вопрос сохранён)', JSON.stringify(aiRec?.toolResults))
    ok((aiRec?.loudChunks || 0) >= 50, `голос клиента дошёл до «модели»: ${aiRec?.loudChunks} громких кадров по 20 мс`)
    ok(aiRec?.closes?.some((c) => c.by === 'client' && c.code === 1000), 'шлюз закрыл сессию ИИ (1000)')
    const j = readJson(CB_FILE)
    ok(j?.pending?.length === 1 && j.pending[0].clientNumber === ALLOWED && j.pending[0].note?.question === 'Коли буде готовий ремонт?' && j.pending[0].note.topic === 'repair', 'перезвон с вопросом клиента в callbacks.json', JSON.stringify(j?.pending?.[0]?.note))
    const tf = e.ai?.transcriptFile || ''
    const tr = readJson(tf)
    ok(tf.startsWith(path.join(dir, 'data', 'ai') + path.sep) && mode(tf) === 0o600 && tr?.turns?.filter((x) => x.speaker === 'ai').length === 4, 'расшифровка — data/ai/<дата>/*.json (0600), 4 реплики ИИ', `${tf} ${mode(tf)?.toString(8)} ${tr?.turns?.length}`)
    ok(!JSON.stringify(e).includes('Коли буде'), 'в журнале нет текста вопроса')
    const endCall = aiTools.find((x) => x.name === 'end_call')
    ok(endCall && t.end - endCall.abs >= 1000, `отбой после того, как прощание (1,2 с) доиграно: через ${endCall ? t.end - endCall.abs : '—'} мс после end_call`)
    const heard = toneSec(path.join(dir, 'client-rec.wav'), 700)
    ok(heard >= 3.5, `клиент слышал «голос» ИИ: ${heard.toFixed(1)} с тона 700 Гц (ожидалось ~4,7)`)
    break
  }
  case 's12': {
    ok(e.outcome === 'ai_answered' && e.reason === 'after_hours' && e.ai?.kind === 'after_hours', 'исход ai_answered, нерабочее время', `${e.outcome}/${e.reason}/${e.ai?.kind}`)
    ok(!cmds.some((c) => c.cmd === 'dial') && !cmds.some((c) => c.cmd === 'play' && c.tag === 'greeting'), 'менеджеру не звонили, тестового приветствия нет (здоровается ИИ)')
    ok(cmds.some((c) => c.cmd === 'play' && c.call === A && c.tag === 'hold') && cmds.some((c) => c.cmd === 'audio_start' && c.call === A), 'удержание, пока ИИ подключается; поток звука открыт')
    ok(/неробочий час/.test(aiRec?.inits?.[0]?.conversation_config_override?.agent?.first_message || ''), 'первая фраза — про нерабочее время')
    ok(aiRec?.interruptions === 1 && aiRec?.userTurns >= 1, `«модель» услышала, что клиент перебил: interruptions ${aiRec?.interruptions}, реплик ${aiRec?.userTurns}`)
    const heard = toneSec(path.join(dir, 'client-rec.wav'), 700)
    ok(heard >= 1.5 && heard <= 3.4, `очередь движка сброшена на перебивании: клиент слышал ${heard.toFixed(1)} с тона из 4 + 0,6 с`)
    ok(aiTools.some((x) => x.name === 'end_call'), 'ИИ попрощался и завершил звонок')
    break
  }
  case 's13': {
    ok(e.outcome === 'connected' && e.ai?.transfers === 1 && e.ai?.endReason === 'transfer', 'исход connected через ИИ (transfers 1)', `${e.outcome}/${e.ai?.transfers}/${e.ai?.endReason}`)
    ok(e.ai?.why === 'manager_no_confirm', 'ИИ ответил, потому что менеджер не нажал «1»', e.ai?.why)
    ok(mgrDials.length === 2 && !mgrDials[0].ai && mgrDials[1].ai === 1, 'два набора менеджера, второй — по просьбе ИИ', JSON.stringify(mgrDials))
    ok(aiRec?.toolCalls?.length === 1 && aiRec.toolCalls[0].name === 'transfer_to_manager' && aiRec.closes?.some((c) => c.by === 'client'), '«модель» попросила соединить, шлюз закрыл сессию ИИ на время набора')
    ok(e.confirm?.manager?.digit === '1' && e.ai?.firstConfirm?.digit == null, 'в первый раз «1» нет, во второй — менеджер нажал «1»', JSON.stringify([e.ai?.firstConfirm, e.confirm]))
    const B2 = Bs[1]
    ok(cmds.some((c) => c.cmd === 'play' && c.call === B2 && c.tag === 'card') && cmds.some((c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === B2), 'второму звонку менеджера — карточка, затем REFER/Replaces')
    const refer = tx(eng, 'REFER', CLA)[0]
    ok(refer && /\?Replaces=/.test(hdr(refer, 'Refer-To') || ''), 'шлюз → клиенту REFER с Replaces')
    ok(noPending(), 'клиента соединили — ожидающих перезвона нет')
    break
  }
  case 's14': {
    ok(e.outcome === 'busy_callback' && e.ai?.error === 'ai_error', 'ИИ недоступен → «линия занята» (busy_callback, ai_error)', `${e.outcome}/${e.ai?.error}`)
    ok(cmds.some((c) => c.cmd === 'play' && c.call === A && c.tag === 'busy'), 'клиенту сыграли «линия занята»')
    ok(aiRec?.closes?.some((c) => c.by === 'server'), '«модель» разорвала соединение')
    const j = readJson(CB_FILE)
    ok(j?.pending?.length === 1 && j.pending[0].clientNumber === ALLOWED, 'перезвон сохранён один раз')
    break
  }
  case 's15': {
    const init = aiRec?.inits?.[0]?.conversation_config_override?.agent || {}
    const fm = init.first_message || ''
    ok(e.outcome === 'connected' && e.ai?.kind === 'first' && e.ai?.transfers === 1 && e.ai?.endReason === 'transfer', 'исход connected через «ИИ сразу» (kind first, transfers 1)', `${e.outcome}/${e.ai?.kind}/${e.ai?.transfers}/${e.ai?.endReason}`)
    ok(e.route?.branch === 'ai_first' && e.route?.variant === 'nodata' && e.route?.why === 'no_data', 'route: ai_first; поиск выключен — первая фраза «данных нет»', JSON.stringify(e.route))
    ok(e.callback === null && noPending(), 'перезвон не ставился (на старте ИИ — нет, менеджер соединён)', JSON.stringify(e.callback))
    ok(mgrDials.length === 1 && mgrDials[0].ai === 1 && mgrDials[0].code === 200, 'один набор менеджера — по просьбе ИИ', JSON.stringify(e.dials))
    ok(fm === 'Вам відповідає віртуальний помічник — штучний інтелект. Чим можу допомогти?', 'первая фраза ИИ после 80 — AI-FIRST-NODATA, без повторного объявления о записи', fm)
    ok(/Ти першим відповідаєш/.test(init.prompt?.prompt || '') && /сторінці заявки/.test(init.prompt?.prompt || '') && !/кабінет/.test(init.prompt?.prompt || ''), 'инструкции модели — режим «ИИ сразу», «сторінка заявки» вместо «кабінет»')
    order('команды', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A && c.code === 200],
      ['play intro (80)', (c) => c.cmd === 'play' && c.call === A && c.tag === 'intro' && !c.loop],
      ['audio_start', (c) => c.cmd === 'audio_start' && c.call === A],
      ['гудки клиенту (425 Гц по кругу)', (c) => c.cmd === 'play' && c.call === A && c.tag === 'hold' && c.loop === true && /ringback-425hz\.wav$/.test(c.file)],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['play card менеджеру', (c) => c.cmd === 'play' && c.call === B && c.tag === 'card'],
      ['play confirm менеджеру', (c) => c.cmd === 'play' && c.call === B && c.tag === 'confirm'],
      ['xfer_replaces', (c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === B],
    ])
    const iAs = cmds.findIndex((c) => c.cmd === 'audio_start')
    ok(!cmds.some((c) => c.tag === 'greeting') && !cmds.slice(0, iAs).some((c) => c.tag === 'hold'), 'ни старого приветствия, ни музыки ожидания перед ИИ')
    ok(evs.some((x) => x.ev === 'play_done' && x.call === A && x.tag === 'intro'), 'вступление доиграло до первой фразы ИИ')
    ok(fs.existsSync(path.join(dir, 'cache', 'ringback-425hz.wav')), 'гудки сгенерированы: cache/ringback-425hz.wav')
    const it = toneSec(path.join(dir, 'client-rec.wav'), 1500), rb = toneSec(path.join(dir, 'client-rec.wav'), 425)
    ok(it >= 0.5 && rb >= 0.6, `клиент слышал вступление (${it.toFixed(1)} с 1500 Гц) и гудки (${rb.toFixed(1)} с 425 Гц)`)
    const refer = tx(eng, 'REFER', CLA)[0]
    ok(refer && /\?Replaces=/.test(hdr(refer, 'Refer-To') || ''), 'шлюз → клиенту REFER с Replaces')
    break
  }
  case 's16': {
    const fm = aiRec?.inits?.[0]?.conversation_config_override?.agent?.first_message || ''
    ok(e.outcome === 'connected' && e.ai?.kind === 'first' && e.ai?.error === 'ai_error' && e.ai?.transfers === 0, 'ИИ сразу упал → 82 → менеджер → connected (ai.error ai_error)', `${e.outcome}/${e.ai?.kind}/${e.ai?.error}`)
    ok(mgrDials.length === 1 && !mgrDials[0].ai && mgrDials[0].code === 200, 'один обычный набор менеджера (не по просьбе ИИ)', JSON.stringify(e.dials))
    ok(aiRec?.closes?.some((c) => c.by === 'server'), '«модель» разорвала соединение')
    ok(/штучний інтелект/.test(fm) && !/записуємо|записується/.test(fm), 'после 80 ИИ представляется, объявление о записи не повторяется', fm)
    order('команды', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A],
      ['audio_start', (c) => c.cmd === 'audio_start' && c.call === A],
      ['play aiDown (82)', (c) => c.cmd === 'play' && c.call === A && c.tag === 'aiDown' && !c.loop],
      ['dial менеджера', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['play card менеджеру', (c) => c.cmd === 'play' && c.call === B && c.tag === 'card'],
      ['play confirm менеджеру', (c) => c.cmd === 'play' && c.call === B && c.tag === 'confirm'],
      ['xfer_replaces', (c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === B],
    ])
    ok(!cmds.some((c) => c.cmd === 'play' && c.tag === 'busy'), '«линия занята» не звучала (менеджеру ещё не звонили)')
    ok(!cmds.some((c) => c.tag === 'greeting') && cmds.find((c) => c.cmd === 'play' && c.call === A)?.tag === 'intro', '80 — первая фраза, старого приветствия нет')
    ok(e.callback === null && noPending(), 'перезвона нет — менеджер соединён')
    const heard = toneSec(path.join(dir, 'client-rec.wav'), 1900)
    ok(heard >= 0.5, `клиент слышал фразу 82: ${heard.toFixed(1)} с тона 1900 Гц`)
    break
  }
  case 's17': {
    ok(e.outcome === 'connected' && e.route?.branch === 'discussion' && e.ds?.kind === 'talked', 'talked → обсуждение → connected', JSON.stringify([e.outcome, e.route, e.ds]))
    ok(e.ds?.phrase === 'dsTalked' && e.ds?.served === true, 'фраза 13, ведущий принял клиента', JSON.stringify(e.ds))
    ok(e.confirm?.manager?.digit === '1' && t.digit < t.dsPhraseDone && t.dsPhraseDone <= t.xfer, '«1» во время 13; REFER только после конца фразы', JSON.stringify(t))
    ok(t.xfer - t.digit <= 6100, 'ожидание REFER после «1» не больше 6 с', String(t.xfer - t.digit))
    const introDone = trace.findIndex((x) => x.d === '<<' && x.o.ev === 'play_done' && x.o.call === A && x.o.tag === 'intro')
    const leadDial = trace.findIndex((x) => x.d === '>>' && x.o.cmd === 'dial')
    const phraseDone = trace.findIndex((x) => x.d === '<<' && x.o.ev === 'play_done' && x.o.call === A && x.o.tag === 'ds')
    const referAt = trace.findIndex((x) => x.d === '>>' && x.o.cmd === 'xfer_replaces')
    ok(introDone >= 0 && leadDial > introDone && phraseDone > leadDial && referAt > phraseDone, '80 доиграл → шлюз набрал ведущего во время 13 → 13 доиграла → REFER')
    order('команды', [
      ['80', (c) => c.cmd === 'play' && c.call === A && c.tag === 'intro'],
      ['13', (c) => c.cmd === 'play' && c.call === A && c.tag === 'ds'],
      ['набрать ведущего', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['карточка', (c) => c.cmd === 'play' && c.call === B && c.tag === 'card'],
      ['«1 / 2»', (c) => c.cmd === 'play' && c.call === B && c.tag === 'confirm'],
      ['REFER', (c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === B],
    ])
    ok(!cmds.some((c) => c.cmd === 'audio_start' || c.tag === 'greeting') && noPending(), 'ИИ и старое приветствие не включались, перезвона нет')
    ok(toneSec(path.join(dir, 'client-rec.wav'), 1600) >= 7.5, 'клиент услышал фразу 13 целиком (8 с тона)')
    ok(tx(eng, 'INVITE', MGA).length >= 1 && tx(mg, 'INVITE', GWA).length === 0, 'ведущему звонит шлюз; ведущий не звонит на 901')
    const staff = Object.values(readJson(path.join(dir, 'data', 'staff-state.json'))?.staff || {})
    ok(staff.length === 1 && staff[0].misses === 0 && staff[0].lastAnswerAt > 0, 'счётчик ведущего сброшен после соединения', JSON.stringify(staff))
    break
  }
  case 's18': {
    const fm = aiRec?.inits?.[0]?.conversation_config_override?.agent?.first_message || ''
    ok(e.outcome === 'ai_answered' && e.ai?.kind === 'discussion_failed' && e.reason === 'manager_timeout', 'ведущий не взял → AI-DS-FAILED → ai_answered', `${e.outcome}/${e.ai?.kind}/${e.reason}`)
    ok(e.ds?.result?.miss === true && mgrDials.length === 1, 'одна попытка и один пропуск; повторного набора из ИИ нет', JSON.stringify(e.ds))
    ok(/^Тепер із вами говорить/.test(fm) && /штучний інтелект/.test(fm) && /передзвонять/.test(fm), 'первая фраза — AI-DS-FAILED', fm)
    order('команды', [
      ['80', (c) => c.cmd === 'play' && c.call === A && c.tag === 'intro'],
      ['13', (c) => c.cmd === 'play' && c.call === A && c.tag === 'ds'],
      ['набрать ведущего', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['гудки после фразы', (c) => c.cmd === 'play' && c.call === A && c.tag === 'hold' && /ringback-425hz\.wav$/.test(c.file)],
      ['16', (c) => c.cmd === 'play' && c.call === A && c.tag === 'dsFailed'],
      ['ИИ', (c) => c.cmd === 'audio_start' && c.call === A],
    ])
    const cb = readJson(CB_FILE)?.pending || []
    ok(cb.length === 1 && cb[0].managerKey === MGR_E164 && cb[0].clientNumber === ALLOWED, 'перезвон в группе ведущего сохранён', JSON.stringify(cb))
    const st = Object.values(readJson(path.join(dir, 'data', 'staff-state.json'))?.staff || {})[0]
    ok(st?.misses === 1 && !st?.pausedUntil && mode(path.join(dir, 'data', 'staff-state.json')) === 0o600, 'staff-state.json: один пропуск, без паузы, права 0600', JSON.stringify(st))
    ok(!cmds.some((c) => ['busy', 'greeting', 'aiDown'].includes(c.tag)), 'без «линия занята», старого приветствия и 82')
    break
  }
  case 's22': {
    const [first, second, third] = journal
    ok([first, second].every((j) => j?.ai?.kind === 'discussion_failed' && j?.ds?.result?.miss && j?.dials?.length === 1), 'первые два звонка: ведущий не взял, два пропуска и AI-DS-FAILED')
    ok(second?.ds?.result?.paused === true && third?.route?.branch === 'discussion_unavailable' && third.route.why === 'paused', 'второй пропуск включил паузу; третий звонок сразу в AI-DS-UNAVAILABLE', JSON.stringify([second?.ds, third?.route]))
    ok(third?.ai?.kind === 'discussion_unavailable' && third.dials?.length === 0 && !third.ds?.result?.miss, 'на третьем звонке набора и нового пропуска нет', JSON.stringify(third?.ds))
    ok(cmds.filter((c) => c.cmd === 'dial').length === 2 && cmds.filter((c) => c.tag === 'ds').length === 2 && cmds.filter((c) => c.tag === 'intro').length === 3, '80 прозвучала трижды, фраза обсуждения и набор — только дважды')
    const st = Object.values(readJson(path.join(dir, 'data', 'staff-state.json'))?.staff || {})[0]
    ok(st?.pausedUntil > Date.now() && st.pausedUntil - st.lastMissAt === 120 * 60000, 'пауза сотрудника на 120 минут сохранена на диск', JSON.stringify(st))
    const fm = aiRec?.inits?.[2]?.conversation_config_override?.agent?.first_message || ''
    ok(/З’єднати з менеджером зараз не вийде/.test(fm) && /штучний інтелект/.test(fm), 'третий клиент услышал AI-DS-UNAVAILABLE', fm)
    ok(aiRec?.connections === 3 && readJson(CB_FILE)?.pending?.length === 1, 'три сессии ИИ, один перезвон без дубликатов')
    break
  }
  case 's23': {
    const fm = aiRec?.inits?.[0]?.conversation_config_override?.agent?.first_message || ''
    ok(e.outcome === 'ai_answered' && e.route?.branch === 'discussion_unavailable' && e.route?.why === 'pending_call' && e.ai?.kind === 'discussion_unavailable', 'pending → AI-DS-UNAVAILABLE', JSON.stringify([e.outcome, e.route, e.ai?.kind]))
    ok(!cmds.some((c) => c.cmd === 'dial' || ['ds', 'dsFailed', 'greeting'].includes(c.tag)), 'ведущему не звонили, фраз 13–16 нет')
    ok(!e.ds?.result?.miss && Object.values(readJson(path.join(dir, 'data', 'staff-state.json'))?.staff || {}).length === 0, 'pending не засчитан как пропуск')
    order('команды', [
      ['80', (c) => c.cmd === 'play' && c.call === A && c.tag === 'intro'],
      ['ИИ', (c) => c.cmd === 'audio_start' && c.call === A],
    ])
    ok(/З’єднати з менеджером зараз не вийде/.test(fm) && /штучний інтелект/.test(fm), 'первая фраза — AI-DS-UNAVAILABLE', fm)
    ok(readJson(CB_FILE)?.pending?.length === 1, 'перезвон ведущему сохранён')
    break
  }
  case 's24': {
    ok(e.outcome === 'connected' && e.route?.branch === 'after_hours' && e.route?.why === 'menu', 'ночь, своё меню → дежурный → connected', JSON.stringify([e.outcome, e.reason, e.route]))
    ok(e.night?.menu?.ok === true && e.night.warnPlayed === true && e.night.agreed === 'dtmf' && e.night.duty?.length === 1 && !JSON.stringify(e.night).includes(MGR_E164.slice(4)), 'меню разрешено, предупреждение прозвучало, согласие кнопкой, дежурный в журнале — маской', JSON.stringify(e.night))
    ok(e.afterHoursUrgent === true && e.confirm?.manager?.digit === '1' && e.confirm.manager.plays === 1, 'обращение невідкладне; дежурный нажал «1» с первого раза', JSON.stringify(e.confirm))
    order('команды', [
      ['answer', (c) => c.cmd === 'answer' && c.call === A],
      ['79', (c) => c.cmd === 'play' && c.call === A && c.tag === 'night' && /79-brand-greeting\.wav$/.test(c.file)],
      ['84а', (c) => c.cmd === 'play' && c.call === A && c.tag === 'night' && /84a-after-hours\.wav$/.test(c.file)],
      ['меню 84', (c) => c.cmd === 'play' && c.call === A && c.tag === 'night' && /84-duty-menu\.wav$/.test(c.file)],
      ['18а', (c) => c.cmd === 'play' && c.call === A && c.tag === 'dutyWarn'],
      ['18б', (c) => c.cmd === 'play' && c.call === A && c.tag === 'dutyConfirm'],
      ['85', (c) => c.cmd === 'play' && c.call === A && c.tag === 'dutyConn'],
      ['сигнал', (c) => c.cmd === 'play' && c.call === A && c.tag === 'dutyBeep'],
      ['набор дежурного', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['запись слов клиента', (c) => c.cmd === 'record' && c.call === A && c.file.includes(`${path.sep}duty-rec${path.sep}`)],
      ['карточка дежурному', (c) => c.cmd === 'play' && c.call === B && c.tag === 'card'],
      ['«1 / 2» дежурному', (c) => c.cmd === 'play' && c.call === B && c.tag === 'confirm'],
      ['REFER', (c) => c.cmd === 'xfer_replaces' && c.call === A && c.dest === B],
    ])
    const digitsA = evs.filter((x) => x.ev === 'dtmf' && x.call === A)
    ok(digitsA.some((x) => x.method === 'rfc2833') && digitsA.some((x) => x.method === 'info'), 'цифры клиента дошли обоими способами: RFC 2833 и SIP INFO', JSON.stringify(digitsA.map((x) => x.method)))
    ok(!cmds.some((c) => c.cmd === 'audio_start'), 'ИИ не подключался')
    const recFile = cmds.find((c) => c.cmd === 'record')?.file
    ok(!!recFile && mode(recFile) === 0o600 && activeSec(recFile) >= 1, `запись слов клиента сохранена (0600, ${activeSec(recFile).toFixed(1)} с звука)`, recFile)
    const lim = readJson(path.join(dir, 'data', 'duty-limits.json'))
    ok(mode(path.join(dir, 'data', 'duty-limits.json')) === 0o600 && lim?.numbers?.[ALLOWED]?.attempts?.length === 1 && lim.numbers[ALLOWED].connections?.length === 1 && lim?.duty?.[MGR_E164]?.busyUntil > Date.now(), 'duty-limits.json (0600): попытка и соединение номера, дежурный «занят»', JSON.stringify(lim))
    ok(noPending(), 'клиента соединили — перезвон снят')
    break
  }
  case 's25': {
    const fm = aiRec?.inits?.[0]?.conversation_config_override?.agent?.first_message || ''
    ok(e.outcome === 'ai_answered' && e.ai?.kind === 'after_hours' && e.night?.menu?.played === true && e.night.agreed == null, 'меню доиграло, никто не нажал → ИИ', JSON.stringify([e.outcome, e.ai?.kind, e.night]))
    ok(fm === 'Розкажіть, будь ласка, з яким питанням ви телефонуєте.', 'первая фраза ИИ — ночная (AI-NIGHT-FIRST), без приветствия', fm)
    const nightDone = trace.map((x, i) => (x.d === '<<' && x.o.ev === 'play_done' && x.o.call === A && x.o.tag === 'night' ? i : -1)).filter((i) => i >= 0)
    const aiAt = trace.findIndex((x) => x.d === '>>' && x.o.cmd === 'audio_start')
    ok(nightDone.length === 3 && aiAt > nightDone[2], 'ИИ подключился только после конца меню (79, 84а, 84 доиграли)', `${nightDone} / ${aiAt}`)
    const cb = readJson(CB_FILE)?.pending || []
    ok(cb.length === 1 && cb[0].clientNumber === ALLOWED && cb[0].promisedBy > Date.now() && !cb[0].afterHoursUrgent, 'перезвон записан сразу, с обещанным сроком, не невідкладний', JSON.stringify(cb))
    ok(!cmds.some((c) => c.cmd === 'dial'), 'дежурному не звонили')
    break
  }
  case 's26': {
    const fm = aiRec?.inits?.[0]?.conversation_config_override?.agent?.first_message || ''
    ok(e.night?.agreed === 'dtmf' && /^manager_(timeout|duty_cap)/.test(String(e.night?.failed)) && e.ai?.kind === 'after_hours', 'дежурный не ответил → ИИ', JSON.stringify([e.night, e.ai?.kind]))
    order('команды', [
      ['набор дежурного', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)],
      ['86', (c) => c.cmd === 'play' && c.call === A && c.tag === 'nightNote' && /86-duty-failed\.wav$/.test(c.file)],
      ['86б', (c) => c.cmd === 'play' && c.call === A && c.tag === 'nightNote' && /86b-marked-urgent\.wav$/.test(c.file)],
      ['ИИ', (c) => c.cmd === 'audio_start' && c.call === A],
    ])
    ok(fm === 'Розкажіть, будь ласка, у чому ваше питання, — я все докладно запишу.', 'первая фраза ИИ — AI-AFTER-DUTY', fm)
    const cb = readJson(CB_FILE)?.pending || []
    ok(cb.length === 1 && cb[0].afterHoursUrgent === true, 'перезвон отмечен невідкладним', JSON.stringify(cb))
    break
  }
  case 's27': {
    ok(e.outcome === 'ai_failed_callback' && e.night?.aiDown === 'no_ai' && e.night?.menu?.played === true, 'ИИ нет: меню доиграло → 83 → отбой', JSON.stringify([e.outcome, e.night]))
    order('команды', [
      ['меню 84', (c) => c.cmd === 'play' && c.call === A && c.tag === 'night' && /84-duty-menu\.wav$/.test(c.file)],
      ['83', (c) => c.cmd === 'play' && c.call === A && c.tag === 'nightCallback' && /83-ai-down\.wav$/.test(c.file)],
      ['hangup', (c) => c.cmd === 'hangup' && c.call === A],
    ])
    ok(toneSec(path.join(dir, 'client-rec.wav'), 1850) >= 0.6, 'клиент услышал 83 целиком')
    ok(readJson(CB_FILE)?.pending?.length === 1, 'перезвон сохранён')
    break
  }
  case 's28': {
    ok(e.kind === 'callback' && e.outcome === 'connected_callback' && e.nightCallback === true && e.callback?.source === 'pending' && e.callback.removed === true, 'ночью менеджер перезвонил невідкладному клиенту: connected_callback', JSON.stringify([e.outcome, e.callback]))
    ok(cmds.filter((c) => c.cmd === 'dial').length === 1 && cmds.find((c) => c.cmd === 'dial')?.uri === mU(`sip:${nat}@127.0.0.1:${CL}`), 'набран только невідкладний клиент (не «последний» и не обычный)', JSON.stringify(cmds.filter((c) => c.cmd === 'dial')))
    ok(cmds.some((c) => c.cmd === 'play' && c.call === B && /89-callback-greeting\.wav$/.test(c.file)), 'клиент услышал 89 «Вам передзвонює компанія Runferry»')
    const cb = readJson(CB_FILE)?.pending || []
    ok(cb.length === 1 && cb[0].clientNumber === DENIED_E164 && !cb[0].afterHoursUrgent, 'обычный перезвон остался в очереди до утра', JSON.stringify(cb))
    break
  }
  case 's19':
  case 's20':
  case 's21': {
    const ec = journal.find((j) => j.kind === 'client') || {}
    const em = journal.find((j) => j.kind === 'callback') || {}
    const [Ac, M] = evs.filter((x) => x.ev === 'incoming').map((x) => x.call)
    const want = { s19: ['bridged_join', 'ai', 'bridge', 'bridged'], s20: ['bridged_join', 'dialing', 'bridge', 'bridged'], s21: ['connected_join', 'ai', 'refer', 'connected'] }[scn]
    ok(ec.outcome === want[0] && ec.join?.fromPhase === want[1] && ec.join?.mode === want[2] && ec.join?.result === want[3], `клиент: ${want[0]} (присоединение из фазы ${want[1]}, ${want[2]})`, `${ec.outcome} ${JSON.stringify(ec.join)}`)
    ok(em.outcome === 'callback_joined' && em.number === MGR_E164 && em.callback?.source === 'join' && em.join?.result === want[3], 'менеджер: отдельная строка журнала callback_joined', `${em.outcome}/${em.number}/${JSON.stringify(em.callback)}`)
    ok(ec.ai?.kind === 'first' && ec.ai?.joins === 1, 'до присоединения клиент говорил с ИИ (сразу)', JSON.stringify(ec.ai?.kind))
    ok(noPending(), 'перезвон клиента у менеджера снят после соединения')
    ok(!JSON.stringify(ec.join || {}).match(/\d{5}/) && !JSON.stringify(em.join || {}).match(/\d{5}/), 'в поле join нет номеров')
    ok(aiRec?.closes?.some((c) => c.by === 'client'), 'шлюз закрыл сессию ИИ при присоединении')
    ok(cmds.some((c) => c.cmd === 'play' && c.call === M && c.tag === 'mgrJoin') && !cmds.some((c) => c.call === M && ['confirm', 'cbConnecting', 'cbClientBusy', 'pin'].includes(c.tag)),
      'менеджеру MGR-JOIN; без «1», PIN и «передзвоніть за хвилину»')
    const j81 = toneSec(path.join(dir, 'client-rec.wav'), 1700), mj = toneSec(path.join(dir, 'mgr-rec.wav'), 2100)
    ok(j81 >= 0.5 && mj >= 0.5, `фразы присоединения услышаны: клиент 81 (${j81.toFixed(1)} с), менеджер (${mj.toFixed(1)} с)`)
    const cm = toneSec(path.join(dir, 'client-rec.wav'), 1200), mc = toneSec(path.join(dir, 'mgr-rec.wav'), 300)
    ok(cm >= 1.0, `клиент слышит менеджера: ${cm.toFixed(1)} с тона 1200 Гц`)
    ok(mc >= 0.8, `менеджер слышит клиента: ${mc.toFixed(1)} с тона 300 Гц`)
    if (scn === 's19' || scn === 's20') {
      order('команды', [
        ['answer клиенту', (c) => c.cmd === 'answer' && c.call === Ac],
        ['audio_start', (c) => c.cmd === 'audio_start' && c.call === Ac],
        ...(scn === 's20' ? [['dial менеджера (по просьбе ИИ)', (c) => c.cmd === 'dial' && c.uri === mU(MGR_URI)], ['hangup своего набора', (c) => c.cmd === 'hangup' && c.call === B]] : []),
        ['answer менеджеру', (c) => c.cmd === 'answer' && c.call === M],
        ['play 81 клиенту', (c) => c.cmd === 'play' && c.call === Ac && c.tag === 'join'],
        ['bridge клиент ↔ менеджер', (c) => c.cmd === 'bridge' && c.a === Ac && c.b === M],
      ])
      ok(down(Ac) && down(M), 'обе ноги шлюза закрыты')
    }
    if (scn === 's19') ok((ec.dials || []).length === 0 && aiTools.some((x) => x.name === 'save_question_for_manager' && x.ok), 'шлюз менеджеру не звонил; ИИ записал вопрос (перезвон в группе менеджера)', JSON.stringify(ec.dials))
    if (scn === 's20') {
      const d = ec.dials || []
      ok(d.length === 1 && d[0].ai === 1 && d[0].code === 487, 'набор менеджера по просьбе ИИ отменён (487)', JSON.stringify(d))
      ok(tx(eng, 'CANCEL', MGA).length >= 1 && rx(mg, 'CANCEL', GWA).length >= 1, 'шлюз отменил свой звонок менеджеру (CANCEL) — у менеджера не два звонка от шлюза')
    }
    if (scn === 's21') {
      const refer = tx(eng, 'REFER', CLA)[0]
      const rt = hdr(refer, 'Refer-To') || ''
      ok(refer && rt.includes(`sip:${MGR_URI.slice(4).split(':')[0]}`) && /\?Replaces=/.test(rt) && !rt.includes(nat), 'шлюз → клиенту REFER: Refer-To на менеджера с ?Replaces= (номера клиента нет)', rt.slice(0, 120))
      ok(evs.some((x) => x.ev === 'xfer' && x.call === Ac && x.final && x.code === 200), 'итоговый NOTIFY 200 на ноге клиента')
      const inv = tx(cl, 'INVITE').find((b) => hdr(b, 'Replaces') && b.peer.endsWith(':5060'))
      ok(!!inv, 'клиент → менеджеру INVITE с Replaces')
      const cid = callId(inv)
      ok(!!resp(cl, 'RX', 200, 'INVITE', cid), 'менеджер ответил клиенту 200 — говорят напрямую')
      const replacedCid = (hdr(inv, 'Replaces') || '').split(';')[0]
      ok(tx(mg, 'BYE', GWA).some((b) => callId(b) === replacedCid), 'у менеджера звонок на шлюз заменён: BYE шлюзу по Call-ID из Replaces', replacedCid)
      ok(!cmds.some((c) => c.cmd === 'bridge'), 'мост не понадобился')
      ok(em.callback?.referOn === 'client', 'в строке менеджера: REFER на ноге клиента')
    }
    break
  }
  default:
    ok(false, `неизвестный сценарий ${scn}`)
}
ok(gwExit === '0' && /шлюз остановлен/.test(gwOut), 'шлюз остановился по SIGTERM с кодом 0', `exit=${gwExit}`)
ok(!/не-JSON/.test(gwOut), 'движок не писал в stdout ничего, кроме JSON')
fs.writeFileSync(path.join(dir, 'result'), `${pass} ${fail}\n`)
JS

check() {
  "$NODE" --input-type=module -e "$CHECK_JS" "$SCN" "$SDIR" "$MANAGER_URI" "$FALLBACK_URI" "$ALLOWED_E164" "$DENIED_NUM" \
    "$GW_PORT" "$CLIENT_PORT" "$MGR_PORT" "$FB_PORT" "$MANAGER_E164"
  local r p f
  r="$(cat "$SDIR/result" 2>/dev/null)"
  p="${r% *}"; f="${r#* }"
  [ -n "$r" ] || { p=0; f=1; say "  ОШИБКА  проверка не выполнилась"; }
  TOTAL_PASS=$((TOTAL_PASS + p))
  TOTAL_FAIL=$((TOTAL_FAIL + f))
  say "  статус шлюза:"
  sed 's/^/    | /' "$SDIR/gateway.out"
}

scenario() { # id «назва»
  SCN="$1"
  SDIR="$WORK/$1"
  mkdir -p "$SDIR"
  say ""
  say "=== $1: $2 ==="
}

# ONLY="s11 s12" — прогнати лише ці сценарії (типово всі)
want() { [ -z "$ONLY" ] || [[ " $ONLY " == *" $SCN "* ]]; }

abort_scenario() {
  say "  ОШИБКА  $1"
  TOTAL_FAIL=$((TOTAL_FAIL + 1))
  stop_peers
  stop_gateway
}

# ---------- підготовка ----------

T0=$(date +%s)
# Рушій у теці engine збираємо його власною ціллю make (sip-engine-next не чіпає sip-engine живого шлюзу)
case "$ENGINE" in
  "$HERE"/engine/sip-engine | "$HERE"/engine/sip-engine-next | "$HERE"/engine/sip-engine-ai)
    make -C "$HERE/engine" --no-print-directory "$(basename "$ENGINE")" >/dev/null || { say "движок не собрался: make -C voice-gateway/engine $(basename "$ENGINE")"; exit 2; } ;;
  *) [ -x "$ENGINE" ] || { say "нет движка: $ENGINE"; exit 2; } ;;
esac
[ -x "$PJSUA" ] || { say "нет pjsua: $PJSUA"; exit 2; }
for f in "$PROMPTS/04-greeting-unknown-short.wav" "$PROMPTS/05-hold-short.wav" "$CARD_SRC" "$VM_PROMPT" "$CLIENT_VOICE"; do
  [ -r "$f" ] || { say "нет записи: $f"; exit 2; }
done
kill_leftovers
sleep 0.3
for port in $CLIENT_PORT $GW_PORT $MGR_PORT $FB_PORT 5060; do # 5060 — менеджер у s10
  if udp_bound "$port"; then say "UDP-порт 127.0.0.1:$port занят:"; lsof -nP -a -iUDP@127.0.0.1:$port; exit 2; fi
done
if tcp_listen "$AI_PORT"; then say "TCP-порт 127.0.0.1:$AI_PORT занят (поддельный ElevenLabs)"; exit 2; fi
rm -rf "$WORK"
mkdir -p "$WORK" "$PROMPT_DIR"
cp "$CARD_SRC" "$WORK/card.wav"
# Фрази підтвердження й передзвону — тони різної частоти (синтезу в перевірці немає)
"$NODE" --input-type=module -e '
const [mod, dir] = process.argv.slice(1)
const { toneWav } = await import("file://" + mod)
const fs = await import("node:fs")
for (const [n, freq, ms] of [["confirm", 600, 1200], ["busy", 700, 1500], ["cb-connecting", 800, 1000], ["cb-none", 900, 1200], ["cb-greeting", 1100, 1000], ["cb-no-answer", 1300, 1000], ["pin", 500, 800],
  ["intro", 1500, 900], ["ds-talked", 1600, 8000], ["ds-short", 1600, 900], ["ds-failed", 1800, 900], ["ds-no-ai", 2000, 900], ["join-client", 1700, 900], ["ai-down", 1900, 900], ["mgr-join", 2100, 900], ["mgr-join-busy", 2300, 900], ["mgr-join-gone", 2500, 900]]) fs.writeFileSync(`${dir}/${n}.wav`, toneWav({ freq, ms }))
' "$HERE/brain/tts.mjs" "$PROMPT_DIR" || { say "не удалось создать фразы в $PROMPT_DIR"; exit 2; }
# Нічне меню (s24–s28): записані фрази 79–89 — тони у теці з тими самими іменами файлів, що в runferry-briefs (VG_PROMPTS_DIR)
NIGHT_DIR="$WORK/night-prompts"
mkdir -p "$NIGHT_DIR"
"$NODE" --input-type=module -e '
const [mod, dir] = process.argv.slice(1)
const { toneWav } = await import("file://" + mod)
const fs = await import("node:fs")
for (const [n, freq, ms] of [["79-brand-greeting", 1000, 700], ["84a-after-hours", 1050, 900], ["84-duty-menu", 1150, 3000], ["84-duty-menu-short", 1150, 1500],
  ["18a-duty-warn", 1250, 1200], ["18b-duty-confirm", 1350, 600], ["85-duty-connecting", 1450, 900], ["86-duty-failed", 1550, 700], ["86b-marked-urgent", 1650, 700],
  ["87-duty-unavailable", 1750, 700], ["83-ai-down", 1850, 900], ["83b-ai-down-nocb", 1950, 700], ["89-callback-greeting", 2050, 1000], ["cb-none-night", 2150, 900]]) fs.writeFileSync(`${dir}/${n}.wav`, toneWav({ freq, ms }))
' "$HERE/brain/tts.mjs" "$NIGHT_DIR" || { say "не удалось создать ночные фразы в $NIGHT_DIR"; exit 2; }
# «Голос» клієнта для ШІ (300 Гц): speech — увесь час уривками по 0,5 с; barge — 2 с тиші, 1,2 с голосу, тиша
"$NODE" --input-type=module -e '
const [mod, dir] = process.argv.slice(1)
const { wavFromPcm16 } = await import("file://" + mod)
const fs = await import("node:fs")
const R = 8000
const seg = (sec, on) => { const n = Math.round(R * sec), b = Buffer.alloc(n * 2); if (on) for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * 300 * i) / R)), i * 2); return b }
const speech = []; for (let i = 0; i < 60; i++) speech.push(seg(0.5, true), seg(0.5, false))
fs.writeFileSync(`${dir}/client-speech.wav`, wavFromPcm16(Buffer.concat(speech)))
fs.writeFileSync(`${dir}/client-barge.wav`, wavFromPcm16(Buffer.concat([seg(2.0, false), seg(1.2, true), seg(40, false)])))
// «голос» менеджера для s19–s21 (1200 Гц уривками по 0,5 с) — щоб перевірити звук через міст в обидва боки
const tone = (hz, sec) => { const n = Math.round(R * sec), b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * hz * i) / R)), i * 2); return b }
const mgr = []; for (let i = 0; i < 60; i++) mgr.push(tone(1200, 0.5), seg(0.5, false))
fs.writeFileSync(`${dir}/mgr-voice.wav`, wavFromPcm16(Buffer.concat(mgr)))
' "$HERE/brain/tts.mjs" "$WORK" || { say "не удалось создать «голос» клиента в $WORK"; exit 2; }
say "Локальная проверка шлюза: движок $ENGINE, pjsua $PJSUA, журналы $WORK"
say "шлюз $GW_URI, менеджер $MANAGER_URI, запасная $FALLBACK_URI, клиент sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"

# ---------- s1: з'єднання ----------

scenario s1 "клиент → шлюз → менеджер, вопрос «1 / 2», менеджер нажимает 1 → перевод REFER/Replaces"
if want && start_gateway && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 30 trace_has '"tag":"confirm"'; then
    sleep 0.3
    peer_cmd mgr '#' 1 # консоль pjsua: «#» — DTMF RFC 2833, потім цифри
    if wait_until 20 journal_ge 1; then
      sleep 2 # клієнт і менеджер говорять напряму, шлюзу в розмові вже немає
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      check
    else abort_scenario "за 20 с после «1» в журнале шлюза нет строки"; fi
  else abort_scenario "за 30 с шлюз не задал менеджеру вопрос «1 / 2»"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s2: менеджер не бере → запасна відповідає → картка → REFER/Replaces ----------

scenario s2 "VG_NO_ANSWER_MODE=fallback: менеджер не отвечает → набор запасной → карточка → «1» → REFER/Replaces"
if want && start_gateway VG_NO_ANSWER_MODE=fallback && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" && start_peer fb "$FB_PORT" 4300 "$FALLBACK_URI" 200 \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 trace_has '"tag":"confirm"'; then
    sleep 0.3
    peer_cmd fb '#' 1
    if wait_until 20 journal_ge 1; then
      sleep 2 # клієнт і запасна говорять напряму
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      check
    else abort_scenario "за 20 с после «1» в журнале шлюза нет строки"; fi
  else abort_scenario "за 40 с шлюз не задал запасной вопрос «1 / 2»"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s3: номер не з білого списку ----------

scenario s3 "номер не из списка разрешённых → 486"
if want && start_gateway && start_peer client "$CLIENT_PORT" 4100 "sip:$DENIED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 10 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 10 с в журнале шлюза нет строки"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s4: 503 і повтори набору → голосова пошта ----------

scenario s4 "fallback: менеджер и запасная отвечают 503 → повторы в окне → голосовая почта до 4 с"
if want && start_gateway VG_NO_ANSWER_MODE=fallback VG_DIAL_RETRY_INTERVAL_MS=1000 VG_DIAL_RETRY_WINDOW_SEC=3 && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 503 \
  && start_peer fb "$FB_PORT" 4300 "$FALLBACK_URI" 503 && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$CLIENT_VOICE"; then
  peer_cmd client m "$GW_URI"
  if wait_until 45 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 45 с в журнале шлюза нет строки"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s5: ніхто не бере → голосова пошта, клієнт кладе трубку під час запису ----------

scenario s5 "fallback: менеджер и запасная не берут → голосовая почта, клиент кладёт трубку во время записи"
if want && start_gateway VG_NO_ANSWER_MODE=fallback VG_FALLBACK_TIMEOUT_SEC=3 VG_VOICEMAIL_MAX_SEC=30 && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" \
  && start_peer fb "$FB_PORT" 4300 "$FALLBACK_URI" "" && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$CLIENT_VOICE"; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 trace_has '"cmd":"record","call"'; then
    sleep 2.5 # клієнт «говорить» у запис
    peer_cmd client ha
    if wait_until 10 journal_ge 1; then
      sleep 0.5
      stop_peers
      stop_gateway
      check
    else abort_scenario "за 10 с после отбоя в журнале шлюза нет строки"; fi
  else abort_scenario "за 40 с шлюз не начал запись голосовой почты"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s6: обоє зайняті → пошта після привітання, клієнт кладе одразу після сигналу ----------

scenario s6 "fallback: менеджер и запасная заняты (486) → приветствие до конца → почта, клиент кладёт трубку сразу после сигнала"
if want && start_gateway VG_NO_ANSWER_MODE=fallback && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 486 && start_peer fb "$FB_PORT" 4300 "$FALLBACK_URI" 486 \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$CLIENT_VOICE"; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 trace_has '"cmd":"record","call"'; then
    peer_cmd client ha # одразу: так часто роблять, почувши «залиште повідомлення»
    if wait_until 10 journal_ge 1; then
      sleep 0.5
      stop_peers
      stop_gateway
      check
    else abort_scenario "за 10 с после отбоя в журнале шлюза нет строки"; fi
  else abort_scenario "за 40 с шлюз не начал запись голосовой почты"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s7: менеджер мовчить → «лінія зайнята», передзвін → менеджер передзвонює → з'єднано ----------

scenario s7 "менеджер не нажал «1» → «линия занята», перезвон сохранён → менеджер перезванивает → клиент и менеджер соединены"
if want && start_gateway VG_CONFIRM_TIMEOUT_SEC=2 && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" 200; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 journal_ge 1; then
    cp "$SDIR/data/callbacks.json" "$SDIR/callbacks-before.json" 2>/dev/null
    sleep 1
    peer_cmd mgr m "$GW_URI" # менеджер передзвонює на лінію шлюзу
    wait_until 10 trace_has '"tag":"pin"' && sleep 0.3
    peer_cmd mgr '#' "$MANAGER_PIN" # PIN (RFC 2833)
    if wait_until 20 journal_ge 2; then
      sleep 2 # менеджер і клієнт говорять напряму
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      check
    else abort_scenario "за 20 с после звонка менеджера в журнале шлюза нет второй строки"; fi
  else abort_scenario "за 40 с в журнале шлюза нет строки первого звонка"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s8: менеджер дзвонить, а передзвонювати нікому ----------

scenario s8 "менеджер звонит, а перезванивать некому → «нет клиентов» и отбой"
if want && start_gateway && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" ""; then
  peer_cmd mgr m "$GW_URI"
  wait_until 10 trace_has '"tag":"pin"' && sleep 0.3
  peer_cmd mgr '#' "$MANAGER_PIN"
  if wait_until 15 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 15 с в журнале шлюза нет строки"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s9: зовнішній номер менеджера без VG_MANAGERS_EXTERNAL → 486 ----------

# Відкладений передзвін заздалегідь у callbacks.json (0600, тека 0700) — як після звонка клієнта, що не дочекався
seed_pending() {
  mkdir -p "$SDIR/data" && chmod 700 "$SDIR/data"
  "$NODE" -e 'const fs=require("fs");const [f,mgr,cl]=process.argv.slice(1);fs.writeFileSync(f,JSON.stringify({v:1,pending:[{id:"seed-1",managerKey:mgr,clientNumber:cl,gcid:null,serviceRequestId:null,card:"Дзвонить клієнт.",ts:Date.now()}]}),{mode:0o600})' \
    "$SDIR/data/callbacks.json" "$MANAGER_E164" "$ALLOWED_E164"
}

scenario s9 "внешний номер менеджера без VG_MANAGERS_EXTERNAL → 486: не перезвон и не клиент"
seed_pending
if want && start_gateway VG_MANAGERS_EXTERNAL=0 && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" ""; then
  peer_cmd mgr m "$GW_URI"
  if wait_until 10 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 10 с в журнале шлюза нет строки"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- s10: передзвін з REFER на нозі клієнта ----------

scenario s10 "VG_CALLBACK_REFER_ON=client: менеджер перезванивает (PIN) → клиент → REFER на ноге клиента с Replaces ноги менеджера"
seed_pending
# Refer-To збирається з From вхідного INVITE менеджера, а pjsip у From/To порт не пише (RFC 3261, табл. 1) — тож
# клієнт-pjsua набере менеджера на типовий 5060: на цей сценарій менеджер-pjsua слухає саме його. У Binotel From —
# sip:907@sip14.binotel.com, порт не потрібен.
MGR_PORT_MAIN=$MGR_PORT
MGR_PORT=5060
if want && start_gateway VG_CALLBACK_REFER_ON=client && start_peer mgr "$MGR_PORT" 4200 "sip:$MANAGER_NUM@127.0.0.1:$MGR_PORT" "" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" 200; then
  peer_cmd mgr m "$GW_URI"
  wait_until 10 trace_has '"tag":"pin"' && sleep 0.3
  peer_cmd mgr '#' "$MANAGER_PIN"
  if wait_until 20 journal_ge 1; then
    sleep 2 # менеджер і клієнт говорять напряму
    peer_cmd client ha
    sleep 0.7
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 20 с после звонка менеджера в журнале шлюза нет строки"; fi
elif want; then abort_scenario "участники не запустились"; fi
MGR_PORT=$MGR_PORT_MAIN

# ---------- s11: менеджер не бере → ШІ: стан заявки, питання, прощання ----------

scenario s11 "VG_NO_ANSWER_MODE=ai: менеджер не берёт → ИИ (поддельный ElevenLabs): стан заявки, вопрос в перезвон, прощание → отбой после фразы"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.5, "auto": true, "vad": false, "steps": [
  {"afterMs": 800, "tool": {"name": "get_request_status", "expect": true}, "then": {"say": 1.0, "text": "Перевірити заявку зараз не вийшло."}},
  {"afterMs": 600, "tool": {"name": "save_question_for_manager", "expect": true, "params": {"question": "Коли буде готовий ремонт?", "topic": "repair", "urgent": false, "callback": true}}, "then": {"say": 1.0, "text": "Вам передзвонять протягом восьми робочих годин."}},
  {"afterMs": 600, "say": 1.2, "text": "До побачення!", "tool": {"name": "end_call"}}
]}
JSON
if want && start_fake_ai && start_gateway VG_NO_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$WORK/client-speech.wav"; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 40 с разговор с ИИ не закончился"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s12: неробочий час, клієнт перебиває ----------

scenario s12 "ИИ в нерабочее время: менеджеру не звоним, ИИ сразу; клиент перебивает → очередь сброшена → прощание → отбой"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 4, "steps": [{"say": 0.6, "text": "До побачення!", "tool": {"name": "end_call"}}]}
JSON
if want && start_fake_ai && start_gateway VG_NO_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS='sun 00:00-00:01' \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$WORK/client-barge.wav"; then
  peer_cmd client m "$GW_URI"
  if wait_until 20 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 20 с разговор с ИИ не закончился"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s13: ШІ передає менеджеру ----------

scenario s13 "ИИ передаёт клиента менеджеру: менеджер не нажал «1» → ИИ → transfer_to_manager → набор менеджера → карточка → «1» → REFER/Replaces → connected"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.0, "auto": true, "vad": false, "steps": [
  {"afterMs": 500, "say": 1.0, "text": "Залишайтеся на лінії — з’єдную з оператором.", "tool": {"name": "transfer_to_manager", "params": {"reason": "хоче людину"}}}
]}
JSON
if want && start_fake_ai && start_gateway VG_NO_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 50 confirm_ge 3; then # двічі питання без відповіді, третє — уже на запит ШІ
    sleep 0.3
    peer_cmd mgr '#' 1
    if wait_until 20 journal_ge 1; then
      sleep 2
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      stop_fake_ai
      check
    else abort_scenario "за 20 с после «1» в журнале нет строки"; fi
  else abort_scenario "за 50 с не дошло до вопроса «1 / 2» на втором наборе менеджера"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s14: ШІ недоступний ----------

scenario s14 "ИИ недоступен: поддельный ElevenLabs рвёт соединение → клиенту «линия занята», перезвон сохранён (busy_callback, ai_error)"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 0.8, "closeAfterMs": 1500}
JSON
if want && start_fake_ai && start_gateway VG_NO_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 30 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 30 с нет строки в журнале"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s15: ШІ одразу → перевід на прохання → «1» → connected ----------

scenario s15 "VG_ANSWER_MODE=ai: ИИ сразу (вступление 80) → «з'єднайте» → гудки → менеджер → «1» → REFER/Replaces → connected"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.2, "auto": true, "vad": false, "steps": [
  {"afterMs": 600, "say": 1.0, "text": "Залишайтеся на лінії — з’єдную з оператором.", "tool": {"name": "transfer_to_manager", "params": {"reason": "хоче людину"}}}
]}
JSON
if want && start_fake_ai && start_gateway VG_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= VG_INTRO_WAV="$PROMPT_DIR/intro.wav" VG_HOLD_TONE=ringback \
  && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 trace_has '"tag":"confirm"'; then
    sleep 0.3
    peer_cmd mgr '#' 1
    if wait_until 20 journal_ge 1; then
      sleep 2
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      stop_fake_ai
      check
    else abort_scenario "за 20 с после «1» в журнале нет строки"; fi
  else abort_scenario "за 40 с не дошло до вопроса «1 / 2» менеджеру"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s16: ШІ одразу не піднявся → 82 → набір менеджера → connected ----------

scenario s16 "ИИ сразу, поддельный ElevenLabs рвёт соединение → фраза 82 → набор менеджера → «1» → connected (без «линия занята»)"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 0.8, "closeAfterMs": 1500}
JSON
if want && start_fake_ai && start_gateway VG_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= VG_AI_DOWN_WAV="$PROMPT_DIR/ai-down.wav" \
  && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 40 trace_has '"tag":"confirm"'; then
    sleep 0.3
    peer_cmd mgr '#' 1
    if wait_until 20 journal_ge 1; then
      sleep 2
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      stop_fake_ai
      check
    else abort_scenario "за 20 с после «1» в журнале нет строки"; fi
  else abort_scenario "за 40 с не дошло до вопроса «1 / 2» менеджеру"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s17/s18: обговорення (підміна test, жодного читання Firestore) ----------

DS_ENV=(VG_ANSWER_MODE=ai VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= VG_DS_SOURCE=test VG_DS_TEST="$ALLOWED_E164=talked"
  VG_DS_STAFF="test=$MANAGER_E164" VG_DS_RING_SEC=4 VG_DS_MAX_WAIT_SEC=10 VG_HOLD_TONE=ringback
  VG_DS_TALKED_WAV="$PROMPT_DIR/ds-short.wav" VG_DS_FAILED_WAV="$PROMPT_DIR/ds-failed.wav" VG_DS_NO_AI_WAV="$PROMPT_DIR/ds-no-ai.wav")
write_ds_script() {
  cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.0, "auto": true, "vad": false, "steps": [
  {"afterMs": 400, "say": 0.6, "text": "До побачення!", "tool": {"name": "end_call", "params": {"reason": "done"}}}
]}
JSON
}

scenario s17 "talked: 80 → 13 и звонок ведущему → карточка → ведущий нажимает «1» во время фразы → REFER после её конца"
write_ds_script
if want && start_fake_ai && start_gateway "${DS_ENV[@]}" VG_DS_RING_SEC=12 VG_DS_TALKED_WAV="$PROMPT_DIR/ds-talked.wav" \
  && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 25 trace_has '"tag":"confirm"'; then
    sleep 0.3
    peer_cmd mgr '#' 1
    if wait_until 20 journal_ge 1; then
      sleep 2
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      stop_fake_ai
      check
    else abort_scenario "за 20 с после «1» нет соединения с ведущим"; fi
  else abort_scenario "за 25 с ведущий не услышал вопрос «1 / 2»"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s18 "talked: ведущий не берёт → гудки → 16 → AI-DS-FAILED, один пропуск и перезвон ведущему"
write_ds_script
if want && start_fake_ai && start_gateway "${DS_ENV[@]}" && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 25 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 25 с обсуждение не перешло к ИИ и не закончилось"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s19–s21: приєднання менеджера, що передзвонив ----------

# Менеджер-pjsua дзвонить зі «зовнішнього» номера: приєднання — лише без PIN (VG_MANAGERS_EXTERNAL=nopin, PIN порожній)
JOIN_ENV=(VG_ANSWER_MODE=ai VG_JOIN_ON_CALLBACK=1 VG_AI_EL_URL="$AI_URL" VG_WORK_HOURS= VG_MANAGERS_EXTERNAL=nopin VG_MANAGER_PIN=
  VG_JOIN_CLIENT_WAV="$PROMPT_DIR/join-client.wav" VG_MGR_JOIN_WAV="$PROMPT_DIR/mgr-join.wav" VG_MGR_JOIN_BUSY_WAV="$PROMPT_DIR/mgr-join-busy.wav"
  VG_MGR_JOIN_GONE_WAV="$PROMPT_DIR/mgr-join-gone.wav")
# ШІ записує питання (перезвін у групі менеджера) і далі «говорить» довгу фразу — приєднання її обриває
write_join_script() {
  cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.0, "auto": true, "vad": false, "steps": [
  {"afterMs": 400, "tool": {"name": "save_question_for_manager", "expect": true, "params": {"question": "Коли буде готовий ремонт?", "topic": "repair", "urgent": false, "callback": true}}, "then": {"say": 1.0, "text": "Вам передзвонять протягом восьми робочих годин."}},
  {"afterMs": 400, "say": 20, "text": "Довга відповідь."}
]}
JSON
}

scenario s19 "VG_JOIN_ON_CALLBACK=1: клиент с ИИ (вопрос записан) → менеджер-pjsua звонит на шлюз → ИИ стоп, 81 / MGR-JOIN → мост, звук в обе стороны"
write_join_script
if want && start_fake_ai && start_gateway "${JOIN_ENV[@]}" && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" "$WORK/mgr-voice.wav" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$WORK/client-speech.wav"; then
  peer_cmd client m "$GW_URI"
  if wait_until 30 pending_has; then
    sleep 0.5
    peer_cmd mgr m "$GW_URI" # менеджер передзвонює на лінію шлюзу, поки клієнт говорить із ШІ
    if wait_until 20 trace_has '"cmd":"bridge"'; then
      sleep 4 # клієнт і менеджер говорять через міст шлюзу
      peer_cmd client ha
      if wait_until 10 journal_ge 2; then
        sleep 0.5
        stop_peers
        stop_gateway
        stop_fake_ai
        check
      else abort_scenario "за 10 с после отбоя в журнале нет двух строк"; fi
    else abort_scenario "за 20 с после звонка менеджера моста нет"; fi
  else abort_scenario "за 30 с ИИ не записал вопрос (нет перезвона)"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s20 "присоединение, пока шлюз звонит тому же менеджеру по просьбе ИИ: менеджер звонит на шлюз → набор отменён (CANCEL) → мост"
cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.0, "auto": true, "vad": false, "steps": [
  {"afterMs": 400, "say": 1.0, "text": "Залишайтеся на лінії — з’єдную з оператором.", "tool": {"name": "transfer_to_manager", "params": {"reason": "хоче людину"}}}
]}
JSON
if want && start_fake_ai && start_gateway "${JOIN_ENV[@]}" VG_MANAGER_TIMEOUT_SEC=20 && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" "$WORK/mgr-voice.wav" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$WORK/client-speech.wav"; then
  peer_cmd client m "$GW_URI"
  if wait_until 30 trace_has '"cmd":"dial"'; then
    sleep 1.5 # телефон менеджера дзвонить (автовідповіді немає)
    peer_cmd mgr m "$GW_URI" # а менеджер сам дзвонить на лінію шлюзу
    if wait_until 20 trace_has '"cmd":"bridge"'; then
      sleep 4
      peer_cmd client ha
      if wait_until 10 journal_ge 2; then
        sleep 0.5
        stop_peers
        stop_gateway
        stop_fake_ai
        check
      else abort_scenario "за 10 с после отбоя в журнале нет двух строк"; fi
    else abort_scenario "за 20 с после звонка менеджера моста нет"; fi
  else abort_scenario "за 30 с шлюз не начал звонить менеджеру по просьбе ИИ"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s21 "VG_JOIN_MODE=refer, обе ноги входящие: REFER на ноге клиента с Replaces ноги менеджера → клиент и менеджер напрямую (connected_join)"
write_join_script
# Refer-To збирається з From вхідного INVITE менеджера, а pjsip у From порт не пише — менеджер-pjsua слухає :5060 (як у s10)
MGR_PORT_MAIN=$MGR_PORT
MGR_PORT=5060
if want && start_fake_ai && start_gateway "${JOIN_ENV[@]}" VG_JOIN_MODE=refer && start_peer mgr "$MGR_PORT" 4200 "sip:$MANAGER_NUM@127.0.0.1:$MGR_PORT" "" "$WORK/mgr-voice.wav" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$WORK/client-speech.wav"; then
  peer_cmd client m "$GW_URI"
  if wait_until 30 pending_has; then
    sleep 0.5
    peer_cmd mgr m "$GW_URI"
    if wait_until 25 journal_ge 2; then
      sleep 3 # клієнт і менеджер говорять напряму, шлюзу в розмові вже немає
      peer_cmd client ha
      sleep 0.7
      stop_peers
      stop_gateway
      stop_fake_ai
      check
    else abort_scenario "за 25 с после звонка менеджера в журнале нет двух строк"; fi
  else abort_scenario "за 30 с ИИ не записал вопрос (нет перезвона)"; fi
elif want; then abort_scenario "участники не запустились"; fi
MGR_PORT=$MGR_PORT_MAIN
stop_fake_ai

# ---------- s22/s23: пауза ведучого і дзвінок із застосунку, що ще триває ----------

scenario s22 "два недозвона ведущему → пауза на 120 минут → третий звонок сразу AI-DS-UNAVAILABLE без набора"
write_ds_script
if want && start_fake_ai && start_gateway "${DS_ENV[@]}" VG_DS_MISS_MAX=2 VG_DS_PAUSE_MIN=120 \
  && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  completed=1
  for n in 1 2 3; do
    peer_cmd client m "$GW_URI"
    if ! wait_until 25 journal_ge "$n"; then completed=0; break; fi
    sleep 0.7
  done
  if [ "$completed" = 1 ]; then
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 25 с не завершился звонок $n проверки паузы"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s23 "pending_call: 80 → AI-DS-UNAVAILABLE, ведущему не звоним и пропуск не считаем"
write_ds_script
if want && start_fake_ai && start_gateway "${DS_ENV[@]}" VG_DS_TEST="$ALLOWED_E164=pending" \
  && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 20 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 20 с pending_call не завершился через ИИ"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

# ---------- s24–s28: нічне меню «натисніть один» (записка runferry-briefs/telephony/after-hours-menu-2026-12-02.md) ----------

# Неробочий час завжди (робочий графік — 1 хв у неділю), черговий цілодобово — менеджер-pjsua (його номер у групі менеджерів)
NIGHT_ENV=(VG_ANSWER_MODE=ai VG_GREETING=brand VG_AFTER_HOURS_MENU=1 VG_PROMPTS_DIR="$NIGHT_DIR" VG_WORK_HOURS='sun 00:00-00:01'
  VG_DUTY="mon-sun 00:00-24:00=$MANAGER_NUM" VG_DUTY_RING_SEC=5 VG_DUTY_MAX_WAIT_SEC=12 VG_DUTY_RECORD_SEC=3 VG_DUTY_PRESS_SEC=5
  VG_DUTY_CONFIRM_SEC=4 VG_HOLD_TONE=ringback VG_MGR_JOIN_GONE_WAV="$PROMPT_DIR/mgr-join-gone.wav" VG_CB_NONE_NIGHT_WAV="$NIGHT_DIR/cb-none-night.wav")
write_night_ai() {
  cat > "$SDIR/ai-script.json" <<'JSON'
{"firstSec": 1.0, "auto": true, "vad": false, "steps": [
  {"afterMs": 400, "say": 0.6, "text": "До побачення!", "tool": {"name": "end_call", "params": {"reason": "done"}}}
]}
JSON
}

scenario s24 "ночь: 79 → 84а → меню → «1» (RFC 2833) → 18а → 18б → «1» (SIP INFO) → 85 → сигнал → запись и звонок дежурному → карточка → «1» → REFER"
write_night_ai
if want && start_fake_ai && start_gateway "${NIGHT_ENV[@]}" VG_AI_EL_URL="$AI_URL" && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" 200 \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" "" "$WORK/client-speech.wav"; then
  peer_cmd client m "$GW_URI"
  if wait_until 15 trace_has '84-duty-menu\.wav'; then
    sleep 0.8
    peer_cmd client '#' 1
    if wait_until 10 trace_has '"tag":"dutyConfirm"'; then
      sleep 0.3
      peer_cmd client '*' 1 # SIP INFO
      if wait_until 25 trace_has '"tag":"confirm"'; then
        sleep 0.3
        peer_cmd mgr '#' 1
        if wait_until 20 journal_ge 1; then
          sleep 2
          peer_cmd client ha
          sleep 0.7
          stop_peers
          stop_gateway
          stop_fake_ai
          check
        else abort_scenario "за 20 с после «1» дежурного нет строки журнала"; fi
      else abort_scenario "за 25 с дежурный не услышал вопрос «1 / 2»"; fi
    else abort_scenario "за 10 с после первой «1» нет 18б"; fi
  else abort_scenario "за 15 с не заиграло меню 84"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s25 "ночь: меню, никто не нажал → ИИ с ночной первой фразой; перезвон записан сразу"
write_night_ai
if want && start_fake_ai && start_gateway "${NIGHT_ENV[@]}" VG_AI_EL_URL="$AI_URL" && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 25 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    stop_fake_ai
    check
  else abort_scenario "за 25 с звонок не закончился через ИИ"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s26 "ночь: «1», «1» → дежурный не берёт → 86 + 86б → ИИ «…я все докладно запишу», перезвон невідкладний"
write_night_ai
if want && start_fake_ai && start_gateway "${NIGHT_ENV[@]}" VG_AI_EL_URL="$AI_URL" && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 15 trace_has '84-duty-menu\.wav'; then
    sleep 0.8
    peer_cmd client '#' 1
    if wait_until 10 trace_has '"tag":"dutyConfirm"'; then
      sleep 0.3
      peer_cmd client '#' 1
      if wait_until 40 journal_ge 1; then
        sleep 0.5
        stop_peers
        stop_gateway
        stop_fake_ai
        check
      else abort_scenario "за 40 с после второй «1» звонок не закончился"; fi
    else abort_scenario "за 10 с после первой «1» нет 18б"; fi
  else abort_scenario "за 15 с не заиграло меню 84"; fi
elif want; then abort_scenario "участники не запустились"; fi
stop_fake_ai

scenario s27 "ночь без ИИ (агента нет): меню играет; без нажатия → 83 «Вам обов’язково передзвонять» и отбой"
if want && start_gateway "${NIGHT_ENV[@]}" && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT"; then
  peer_cmd client m "$GW_URI"
  if wait_until 20 journal_ge 1; then
    sleep 0.5
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 20 с звонок не закончился"; fi
elif want; then abort_scenario "участники не запустились"; fi

# Ночью в очереди: невідкладний клиент (allowed), обычный (denied) и «последний клиент» менеджера — набирать только первого
seed_night_pending() {
  mkdir -p "$SDIR/data" && chmod 700 "$SDIR/data"
  "$NODE" -e 'const fs=require("fs");const [f,l,mgr,urgent,plain]=process.argv.slice(1);const now=Date.now()
fs.writeFileSync(f,JSON.stringify({v:1,pending:[{id:"seed-u",managerKey:mgr,clientNumber:urgent,gcid:null,serviceRequestId:null,card:"Дзвонить клієнт.",ts:now-3600000,afterHoursUrgent:true},{id:"seed-p",managerKey:mgr,clientNumber:plain,gcid:null,serviceRequestId:null,card:"Дзвонить клієнт.",ts:now-60000}]}),{mode:0o600})
fs.writeFileSync(l,JSON.stringify({v:1,managers:{[mgr]:{number:plain,ts:now}}}),{mode:0o600})' \
    "$SDIR/data/callbacks.json" "$SDIR/data/last-clients.json" "$MANAGER_E164" "$ALLOWED_E164" "+380${DENIED_NUM#0}"
}

scenario s28 "ночью менеджер перезванивает через 901: только невідкладний клиент, приветствие 89 → REFER → connected_callback"
seed_night_pending
if want && start_gateway "${NIGHT_ENV[@]}" VG_CB_GREETING_WAV= && start_peer mgr "$MGR_PORT" 4200 "$MANAGER_URI" "" \
  && start_peer client "$CLIENT_PORT" 4100 "sip:$ALLOWED_NUM@127.0.0.1:$CLIENT_PORT" 200; then
  peer_cmd mgr m "$GW_URI"
  wait_until 10 trace_has '"tag":"pin"' && sleep 0.3
  peer_cmd mgr '#' "$MANAGER_PIN"
  if wait_until 25 journal_ge 1; then
    sleep 2
    peer_cmd mgr ha
    sleep 0.7
    stop_peers
    stop_gateway
    check
  else abort_scenario "за 25 с перезвон не состоялся"; fi
elif want; then abort_scenario "участники не запустились"; fi

# ---------- підсумок ----------

cleanup
LEFT="$(pgrep -fl -- "$WORK/" 2>/dev/null)"
say ""
if [ -n "$LEFT" ]; then
  say "ОШИБКА  после теста остались процессы:"; say "$LEFT"
  TOTAL_FAIL=$((TOTAL_FAIL + 1))
else
  say "процессов теста не осталось (pjsua, tail, шлюз, движок)"
fi
say "ИТОГ: проверок $((TOTAL_PASS + TOTAL_FAIL)), прошло $TOTAL_PASS, ошибок $TOTAL_FAIL; $(( $(date +%s) - T0 )) с; журналы: $WORK"
[ "$TOTAL_FAIL" -eq 0 ]
