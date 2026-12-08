#!/usr/bin/env bash
# Escenarios de carga (sin inyección de fallas) con verificación de integridad al final.
#
#   pruebas/carga.sh base    # E0: línea base, 20 VUs, 5 min
#   pruebas/carga.sh e3      # E3: sobrecarga de escrituras (50 -> 100 -> 150 VUs)
#   pruebas/carga.sh e4      # E4: escalones de usuarios (10 -> 200 VUs)
#
# Resultados: consola, pruebas/resultados/*.json y Grafana (http://localhost:3000).
source "$(dirname "$0")/caos/comun.sh"

case "${1:?uso: carga.sh base|e3|e4}" in
  base) script=base.js;         nombre=e0-base ;;
  e3)   script=e3-sobrecarga.js; nombre=e3-sobrecarga ;;
  e4)   script=e4-usuarios.js;   nombre=e4-usuarios ;;
  *) echo "escenario desconocido: $1"; exit 1 ;;
esac

esperar_sanos
read -r pg0 _ mg0 <<< "$(conteos)"
anotar "inicio $nombre"
iniciar_k6 "$script" "$nombre" "${DURACION:-4m30s}"
esperar_k6
anotar "fin $nombre"
echo
echo "════════ $nombre ════════"
sed -n '/TPS promedio/,/Tasa de error/p' "$K6_LOG"
informe_integridad "$pg0" "$mg0" "$(k6_dato 'Reportes confirmados')"
