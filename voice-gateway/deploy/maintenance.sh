#!/usr/bin/env bash
# Автообновления VPS и голосовой шлюз (от root; повторный запуск безопасен; вызывают install.sh и update.sh):
#   - needrestart не перезапускает шлюз после обновления пакетов: это обрывает разговор
#     (needrestart-runferry-voice-gateway.conf);
#   - runferry-voice-gateway-libs.timer в 03:30 по Киеву перезапускает шлюз, если тот держит обновлённые библиотеки, —
#     только без звонков и без незапущенных изменений на диске (restart-if-stale.sh);
#   - unattended-upgrades — ночью, 02:30–03:00 по Киеву, вместо 08:00–09:00 (apt-daily-upgrade-night.conf).
# Отдельно: bash /opt/runferry-voice-gateway/app/voice-gateway/deploy/maintenance.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "нужен root" >&2; exit 1; }
DIR=$(cd "$(dirname "$0")" && pwd)
changed=0
put() { # put <права> <файл в deploy/> <куда>
  if ! cmp -s "$DIR/$2" "$3"; then
    install -D -m "$1" "$DIR/$2" "$3"
    echo "обновлён $3"
    changed=1
  fi
}
put 0644 needrestart-runferry-voice-gateway.conf /etc/needrestart/conf.d/runferry-voice-gateway.conf
put 0755 restart-if-stale.sh /usr/local/sbin/runferry-voice-gateway-restart-if-stale
put 0644 runferry-voice-gateway-libs.service /etc/systemd/system/runferry-voice-gateway-libs.service
put 0644 runferry-voice-gateway-libs.timer /etc/systemd/system/runferry-voice-gateway-libs.timer
put 0644 apt-daily-upgrade-night.conf /etc/systemd/system/apt-daily-upgrade.timer.d/runferry-night.conf
if [ "$changed" = 1 ]; then
  systemctl daemon-reload
  systemctl restart apt-daily-upgrade.timer
fi
systemctl enable --now runferry-voice-gateway-libs.timer >/dev/null 2>&1
# Настройки needrestart — код на Perl: ошибка в них ломает needrestart после каждого обновления
if command -v needrestart >/dev/null && ! needrestart -b -r l >/dev/null 2>&1; then
  echo "needrestart не читает настройки — проверьте /etc/needrestart/conf.d/runferry-voice-gateway.conf" >&2
  exit 1
fi
next() { systemctl show -p NextElapseUSecRealtime --value "$1"; }
echo "обновления пакетов: $(next apt-daily-upgrade.timer); перезапуск шлюза без звонков: $(next runferry-voice-gateway-libs.timer)"
