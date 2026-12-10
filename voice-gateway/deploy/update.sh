#!/usr/bin/env bash
# Обновить голосовой шлюз на VPS до ветки / тега / коммита из GitHub (от root):
#   ssh root@<vps> /opt/runferry-voice-gateway/app/voice-gateway/deploy/update.sh origin/<ветка>
# Шаги: git fetch → checkout (detached) → npm ci в server/ (только если сменился package-lock.json) → сборка движка
# (make сам решает, менялся ли engine.cpp) → юнит systemd (если менялся) → автообновления (maintenance.sh) →
# перезапуск службы → ждём регистрацию линии.
# Перезапуск обрывает идущие разговоры: если сейчас идёт звонок (заняты RTP-порты шлюза), скрипт не перезапускает —
# повторить позже или с --force. Откат — тот же скрипт с прежним коммитом (его печатает строка «код: … → …»).
#   --no-restart  только подготовить код (перезапуск потом: systemctl restart runferry-voice-gateway)
#   --force       перезапустить, даже если идёт звонок
#   --tests       перед перезапуском прогнать тесты мозга (node --test, ~1–3 мин на 1 vCPU)
set -euo pipefail
# Всё тело — в функции main: bash читает её целиком до запуска, а git checkout ниже может переписать этот файл.
main() {
APP=/opt/runferry-voice-gateway/app
ENV_FILE=/etc/runferry-voice-gateway/voice-gateway.env
UNIT=runferry-voice-gateway
export PATH=/opt/node/bin:$PATH

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
REF='' NO_RESTART=0 FORCE=0 TESTS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --no-restart) NO_RESTART=1 ;;
    --force) FORCE=1 ;;
    --tests) TESTS=1 ;;
    -h|--help) usage ;;
    -*) echo "неизвестный ключ $1" >&2; usage ;;
    *) REF=$1 ;;
  esac
  shift
done
[ -n "$REF" ] || usage
[ "$(id -u)" = 0 ] || { echo "нужен root" >&2; exit 1; }
cd "$APP"

old=$(git rev-parse -q --verify HEAD || echo none)
git fetch --quiet --prune origin
new=$(git rev-parse --verify "$REF^{commit}")
git checkout --quiet --detach "$new"
echo "код: ${old:0:7} → ${new:0:7} ($REF): $(git log -1 --format='%s')"

# Зависимости мозга (firebase-admin, express) — из server/; без скриптов установки (нативных модулей там нет)
lock_sha=$(sha256sum server/package-lock.json | cut -d' ' -f1)
if [ "$(cat server/node_modules/.vg-lock-sha 2>/dev/null || true)" != "$lock_sha" ]; then
  echo "npm ci в server/ (сменился package-lock.json)"
  (cd server && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
  echo "$lock_sha" > server/node_modules/.vg-lock-sha
fi

# Движок: make пересобирает, только если engine.cpp / Makefile новее файла (git трогает лишь изменённые файлы).
# Компоновщик пишет новый файл, а не поверх старого — работающий движок это не задевает.
make -s -C voice-gateway/engine sip-engine-ai

# Юнит systemd — из репозитория (в ветке без voice-gateway/deploy/ остаётся установленный)
if [ -f "voice-gateway/deploy/$UNIT.service" ] && ! cmp -s "voice-gateway/deploy/$UNIT.service" "/etc/systemd/system/$UNIT.service"; then
  install -m 0644 "voice-gateway/deploy/$UNIT.service" "/etc/systemd/system/$UNIT.service"
  systemctl daemon-reload
  echo "юнит $UNIT обновлён"
fi

# Автообновления и ночной перезапуск без звонков (в ветке без maintenance.sh остаётся установленное); ошибка там
# выкладку не останавливает
if [ -f voice-gateway/deploy/maintenance.sh ]; then
  if ! out=$(bash voice-gateway/deploy/maintenance.sh 2>&1); then
    printf '%s\n' "$out" >&2
    echo "maintenance.sh завершился с ошибкой — выкладку продолжаю" >&2
  else
    printf '%s\n' "$out" | grep '^обновлён' || true
  fi
fi

if [ "$TESTS" = 1 ]; then
  echo "тесты мозга…"
  (cd voice-gateway/brain && node --test --test-reporter=dot)
fi

printf '%s %s %s\n' "$(date -u +%FT%TZ)" "${new:0:12}" "$REF" >> /opt/runferry-voice-gateway/DEPLOYS
if [ "$NO_RESTART" = 1 ]; then
  echo "готово без перезапуска (systemctl restart $UNIT — когда на линии тихо)"
  exit 0
fi

# Идёт звонок? Движок держит RTP-сокеты только на время звонков.
rtp=$(sed -n 's/^VG_RTP_PORT=//p' "$ENV_FILE" | tail -1)
range=$(sed -n 's/^VG_RTP_PORT_RANGE=//p' "$ENV_FILE" | tail -1)
if [ -n "$rtp" ] && [ "$FORCE" = 0 ] && systemctl is-active --quiet "$UNIT"; then
  busy=$(ss -Huan "( sport >= :$rtp and sport <= :$((rtp + ${range:-100} + 1)) )" | wc -l)
  if [ "$busy" -gt 0 ]; then
    echo "сейчас идёт звонок ($busy RTP-сокетов) — не перезапускаю. Повторите позже или с --force." >&2
    exit 3
  fi
fi

since=$(date '+%Y-%m-%d %H:%M:%S')
systemctl restart "$UNIT"
echo "служба перезапущена, жду регистрацию линии…"
for _ in $(seq 60); do
  if journalctl -u "$UNIT" --since "$since" -o cat --no-pager | grep -q 'линия зарегистрирована'; then
    journalctl -u "$UNIT" --since "$since" -o cat --no-pager | tail -n 25
    echo "OK: линия зарегистрирована"
    exit 0
  fi
  sleep 1
done
journalctl -u "$UNIT" --since "$since" -o cat --no-pager | tail -n 40
echo "регистрации нет за 60 с — смотрите journalctl -u $UNIT" >&2
exit 1
}
main "$@"
exit $?
