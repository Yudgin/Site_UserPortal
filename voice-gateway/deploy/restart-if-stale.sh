#!/usr/bin/env bash
# Ночной перезапуск голосового шлюза после обновления системных библиотек (runferry-voice-gateway-libs.timer,
# 03:30 по Киеву; ставит voice-gateway/deploy/maintenance.sh как /usr/local/sbin/runferry-voice-gateway-restart-if-stale).
# needrestart шлюз не перезапускает (needrestart-runferry-voice-gateway.conf): днём это оборвало бы разговор.
# Перезапускает службу, только если выполнено всё сразу:
#   1) служба запущена — остановленную не запускает (на линии одна регистрация, её могли занять с Mac);
#   2) процессы службы держат удалённые файлы из /usr или /lib — библиотеки, обновлённые после запуска;
#   3) на диске нет незапущенного: код (git checkout), движок, файл окружения, ai-elevenlabs.json не новее запуска
#      службы. Иначе перезапуск включил бы изменения без человека — тогда только предупреждение и код 1;
#   4) звонка нет (RTP-сокеты шлюза свободны) — проверяет раз в минуту до WAIT_MIN минут (по умолчанию 120).
# Вручную: runferry-voice-gateway-restart-if-stale [--dry-run]   (--dry-run — всё проверить, но не перезапускать)
set -euo pipefail
UNIT=runferry-voice-gateway
BASE=/opt/runferry-voice-gateway
APP=$BASE/app
ENV_FILE=/etc/runferry-voice-gateway/voice-gateway.env
AI_FILE=/var/lib/runferry-voice-gateway/data/ai-elevenlabs.json
ENGINE=$APP/voice-gateway/engine/sip-engine-ai
WAIT_MIN=${WAIT_MIN:-120}
DRY=0
[ "${1:-}" = --dry-run ] && DRY=1

# Файлы из /usr и /lib, которые пакет заменил, а процессы службы ещё держат в памяти
stale_libs() {
  local cg pid
  cg=$(systemctl show -p ControlGroup --value "$UNIT")
  [ -n "$cg" ] && [ -r "/sys/fs/cgroup$cg/cgroup.procs" ] || return 0
  while read -r pid; do
    awk '$6 ~ /^\/(usr|lib)/ && $7 == "(deleted)" { print $6 }' "/proc/$pid/maps" 2>/dev/null || true
  done < "/sys/fs/cgroup$cg/cgroup.procs" | sort -u
}

# Что на диске новее запуска службы (включится только перезапуском)
not_started() {
  local start moved f
  start=$(date -d "$(systemctl show -p ActiveEnterTimestamp --value "$UNIT")" +%s)
  moved=$(git -C "$APP" log -g -1 --date=unix --format=%gd HEAD 2>/dev/null | sed -n 's/.*@{\([0-9]*\)}.*/\1/p')
  if [ -n "$moved" ] && [ "$moved" -gt "$start" ]; then echo "код (git checkout)"; fi
  for f in "$ENGINE" "$ENV_FILE" "$AI_FILE"; do
    if [ -e "$f" ] && [ "$(stat -c %Y "$f")" -gt "$start" ]; then echo "$f"; fi
  done
}

rtp=$(sed -n 's/^VG_RTP_PORT=//p' "$ENV_FILE" | tail -1)
range=$(sed -n 's/^VG_RTP_PORT_RANGE=//p' "$ENV_FILE" | tail -1)
[ -n "$rtp" ] || { echo "VG_RTP_PORT не задан в $ENV_FILE — не вижу звонков, не перезапускаю" >&2; exit 1; }
calls() { ss -Huan "( sport >= :$rtp and sport <= :$((rtp + ${range:-100} + 1)) )" | wc -l; }

deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
while :; do
  systemctl is-active --quiet "$UNIT" || { echo "служба не запущена — не трогаю"; exit 0; }
  libs=$(stale_libs)
  [ -n "$libs" ] || { echo "обновлённых библиотек в памяти шлюза нет — перезапуск не нужен"; exit 0; }
  pending=$(not_started)
  if [ -n "$pending" ]; then
    echo "шлюз держит обновлённые библиотеки, но на диске есть незапущенное: $(echo "$pending" | paste -sd, -)." >&2
    echo "Не перезапускаю: это включило бы изменения без человека. Перезапуск — update.sh <ref> между звонками." >&2
    exit 1
  fi
  [ "$(calls)" -eq 0 ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "звонки шли $WAIT_MIN мин подряд — не перезапускаю, попробую следующей ночью"
    exit 0
  fi
  sleep 60
done

echo "обновлённые библиотеки: $(echo "$libs" | xargs -n1 basename | paste -sd' ' -)"
if [ "$DRY" = 1 ]; then echo "dry-run: звонков нет, перезапустил бы сейчас"; exit 0; fi
since=$(date '+%Y-%m-%d %H:%M:%S')
systemctl try-restart "$UNIT"
for _ in $(seq 60); do
  if journalctl -u "$UNIT" --since "$since" -o cat --no-pager | grep -q 'линия зарегистрирована'; then
    printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$(git -C "$APP" rev-parse --short=12 HEAD)" "restart-if-stale (библиотеки)" >> "$BASE/DEPLOYS"
    echo "перезапущен, линия зарегистрирована"
    exit 0
  fi
  sleep 1
done
echo "регистрации нет за 60 с после перезапуска — смотрите journalctl -u $UNIT" >&2
exit 1
