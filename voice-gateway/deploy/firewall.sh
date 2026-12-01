#!/usr/bin/env bash
# Правила ufw голосового шлюза: SIP и RTP по UDP — только из сетей Binotel; порты — из файла окружения службы.
# Запуск от root; повторный запуск снимает прежние правила шлюза (комментарий «runferry: voice gateway») и ставит заново.
# Другие правила (SSH, WireGuard, прокси браузера) не трогает.
set -euo pipefail

ENV_FILE=${ENV_FILE:-/etc/runferry-voice-gateway/voice-gateway.env}
COMMENT='runferry: voice gateway'
# Сети Binotel: хосты sip1…sip22 и sip50…sip52.binotel.com (runferry-briefs onec/config-analysis-2026-10-13/
# 93-binotel-protocol.md; те же сети — в пересылке WireGuard /etc/wireguard/wg0.conf). Меняются — сверить с поддержкой.
BINOTEL_NETS=${BINOTEL_NETS:-"45.91.130.0/24 194.88.218.0/24 194.88.219.0/24 185.100.66.0/24"}

[ "$(id -u)" = 0 ] || { echo "нужен root" >&2; exit 1; }
# файла окружения ещё нет (первая установка) — порты из шаблона рядом
[ -f "$ENV_FILE" ] || ENV_FILE="$(dirname "$0")/voice-gateway.env.example"
get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }
sip=$(get VG_SIP_PORT)
rtp=$(get VG_RTP_PORT)
range=$(get VG_RTP_PORT_RANGE)
for v in "$sip" "$rtp" "$range"; do
  [[ "$v" =~ ^[0-9]+$ ]] || { echo "в $ENV_FILE нужны числа VG_SIP_PORT, VG_RTP_PORT, VG_RTP_PORT_RANGE" >&2; exit 1; }
done
rtp_last=$((rtp + range + 1)) # RTCP последней пары

# прежние правила шлюза — по одному (номера сдвигаются после каждого удаления)
while n=$(ufw status numbered | grep -F "# $COMMENT" | head -n1 | sed -E 's/^\[ *([0-9]+)\].*/\1/'); [ -n "$n" ]; do
  ufw --force delete "$n" >/dev/null
done
for net in $BINOTEL_NETS; do
  ufw allow proto udp from "$net" to any port "$sip" comment "$COMMENT" >/dev/null
  ufw allow proto udp from "$net" to any port "$rtp:$rtp_last" comment "$COMMENT" >/dev/null
done
echo "ufw: SIP udp/$sip и RTP udp/$rtp:$rtp_last открыты только для $BINOTEL_NETS"
ufw status | grep -F "$COMMENT"
