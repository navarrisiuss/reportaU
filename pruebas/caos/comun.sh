#!/usr/bin/env bash
# Funciones compartidas por los scripts de caos. Se usan con: source comun.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash en Windows: no reescribir rutas como /scripts
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

PG_URL="postgresql://reportau_user:reportau_pass@haproxy-pg:5000/reportau_db"
K6_LOG=""
K6_PID=""

ms()  { date +%s%3N; }
seg() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", (b - a) / 1000 }'; }
log() { echo "[$(date +%T)] $*"; }

# Marca la falla en los paneles de Grafana (tag "caos").
anotar() {
  curl -s -o /dev/null -X POST localhost:3000/api/annotations -H 'Content-Type: application/json' \
    -d "{\"text\":\"$1\",\"tags\":[\"caos\"]}" || true
}

esperar_sanos() {
  log "esperando a que todos los contenedores estén sanos..."
  for _ in $(seq 1 120); do
    if ! docker compose ps --format '{{.Name}} {{.Health}}' | grep -qE ' (starting|unhealthy)$'; then
      return 0
    fi
    sleep 2
  done
  log "ADVERTENCIA: hay contenedores que no quedaron sanos"; docker compose ps --format '{{.Name}} {{.Health}}' | grep -E 'starting|unhealthy'
}

nodo_vivo() { for n in "$@"; do docker exec "$n" true 2>/dev/null && { echo "$n"; return; }; done; }

# "reportes filas_distintas eventos" (eventos de negocio, sin EVENTO_CONTENEDOR)
conteos() {
  local pg mongo
  pg=$(docker exec "$(nodo_vivo pg-1 pg-2)" psql "$PG_URL" -tAc "SELECT count(*) || ' ' || count(DISTINCT id) FROM reportes")
  mongo=$(docker exec "$(nodo_vivo mongos-1 mongos-2)" mongosh --quiet reportau_audit \
    --eval 'db.eventos_auditoria.countDocuments({operacion: {$ne: "EVENTO_CONTENEDOR"}})')
  echo "$pg $mongo"
}

# Carga de fondo con k6 (resultados a Prometheus por remote write).
iniciar_k6() {  # script nombre duracion
  K6_LOG="pruebas/resultados/$2-$(date +%Y%m%d-%H%M%S).log"
  log "k6: $1 ($2) -> $K6_LOG"
  docker compose --profile pruebas run --rm -e NOMBRE="$2" -e DURACION="$3" k6 \
    run -o experimental-prometheus-rw "/scripts/$1" > "$K6_LOG" 2>&1 &
  K6_PID=$!
}
esperar_k6() { log "esperando a que termine k6..."; wait "$K6_PID"; }
k6_dato() { grep -m1 "$1" "$K6_LOG" | sed 's/.*: *//'; }

# Estado de un servidor en el pool de un balanceador (UP, DOWN, "UP 1/3", MAINT...).
estado_lb() {  # lb servidor
  docker exec "$1" wget -qO- 'http://127.0.0.1:8404/stats;csv' 2>/dev/null | awk -F, -v s="$2" '$2 == s { print $18; exit }'
}
lb_de() { case "$1" in gateway-*) echo lb-edge ;; reportes-*|auditoria-*) echo lb-interno ;; esac; }

lider_pg() {
  local n; n=$(nodo_vivo pg-1 pg-2) || return
  docker exec "$n" /opt/patroni/bin/patronictl -c /etc/patroni.yml list -f tsv 2>/dev/null | awk -F'\t' '$4 == "Leader" { print $2 }'
}
rol_pg() {  # nodo -> Leader / Replica / (vacío si no está en el clúster)
  local n; n=$(nodo_vivo pg-1 pg-2) || return
  docker exec "$n" /opt/patroni/bin/patronictl -c /etc/patroni.yml list -f tsv 2>/dev/null | awk -F'\t' -v m="$1" '$2 == m { print $4 "/" $5 }'
}

hermanos_rs() { case "$1" in s1-*) echo s1-1 s1-2 s1-3 ;; s2-*) echo s2-1 s2-2 s2-3 ;; cfg-*) echo cfg-1 cfg-2 cfg-3 ;; esac; }
primario_rs() {  # cualquier miembro del replica set -> nombre del primario actual
  local n
  for n in $(hermanos_rs "$1"); do
    r=$(docker exec "$n" mongosh --quiet --eval 'const p = rs.status().members.find(m => m.stateStr === "PRIMARY"); print(p ? p.name.split(":")[0] : "")' 2>/dev/null) && [ -n "$r" ] && { echo "$r"; return; }
  done
}
estado_rs() {  # nodo -> PRIMARY / SECONDARY / ...
  local n
  for n in $(hermanos_rs "$1"); do
    [ "$n" = "$1" ] && continue
    docker exec "$n" mongosh --quiet --eval "print(rs.status().members.find(m => m.name.startsWith('$1:')).stateStr)" 2>/dev/null && return
  done
}

# Espera hasta que la condición (función que imprime algo) devuelva el valor esperado.
# Imprime los segundos transcurridos desde t0, o "timeout".
esperar_hasta() {  # t0 timeout_s comando...
  local t0=$1 lim=$2; shift 2
  while [ $(( $(ms) - t0 )) -lt $(( lim * 1000 )) ]; do
    if "$@"; then seg "$t0" "$(ms)"; return; fi
    sleep 0.5
  done
  echo "timeout"
}

informe_integridad() {  # pg0 mg0 confirmados
  local pg1 dist mg1 dpg dmg perdidos
  read -r pg1 dist mg1 <<< "$(conteos)"
  dpg=$(( pg1 - $1 )); dmg=$(( mg1 - $2 ))
  perdidos=$(( $3 - dpg )); [ "$perdidos" -lt 0 ] && perdidos=0
  echo "  Reportes confirmados (201):  $3"
  echo "  Nuevos en PostgreSQL:        $dpg   -> perdidos: $perdidos (RPO)"
  echo "  Duplicados (id repetido):    $(( pg1 - dist ))"
  echo "  Nuevos eventos de auditoría: $dmg   -> auditorías pendientes: $(( dpg - dmg ))"
  echo "  Registros alterados:         $(curl -s localhost:8080/api/integridad | grep -o '"reporte_id"' | wc -l)   (detalle: GET /api/integridad)"
}
