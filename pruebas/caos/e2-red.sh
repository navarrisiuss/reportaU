#!/usr/bin/env bash
# E2 · Fallos y degradación de red con carga activa.
#
#   pruebas/caos/e2-red.sh latencia            [contenedor=gateway-1] [valor=300ms]
#   pruebas/caos/e2-red.sh perdida             [contenedor=reportes-1] [valor=10%]
#   pruebas/caos/e2-red.sh particion-reportes  [contenedor=reportes-2]
#   pruebas/caos/e2-red.sh particion-pg        (aísla al primario actual de data_net)
#
# latencia/pérdida: tc netem desde un contenedor auxiliar (nicolaka/netshoot) que comparte
# la red del objetivo, sobre su interfaz de services_net; no modifica las imágenes.
source "$(dirname "$0")/comun.sh"

tipo=${1:?uso: e2-red.sh latencia|perdida|particion-reportes|particion-pg [contenedor] [valor]}
ANTES=${ANTES:-90}
FALLA=${FALLA:-60}
DESPUES=${DESPUES:-60}

netem() {  # contenedor add|del "regla"
  docker run --rm --network "container:$1" --cap-add NET_ADMIN nicolaka/netshoot sh -c \
    "dev=\$(ip -o -4 addr | awk '/ 172\\.21\\./ {print \$2}'); tc qdisc $2 dev \$dev root $3" > /dev/null
}
circuitos() {
  for g in gateway-1 gateway-2; do
    echo -n "$g: $(docker exec "$g" wget -qO- localhost:3000/health 2>/dev/null | grep -o '"circuitos":{[^}]*}' | sed 's/"circuitos"://')  "
  done
}

case "$tipo" in
  latencia)           obj=${2:-gateway-1};  val=${3:-300ms}; desc="netem delay $val en $obj (services_net)" ;;
  perdida)            obj=${2:-reportes-1}; val=${3:-10%};   desc="netem loss $val en $obj (services_net)" ;;
  particion-reportes) obj=${2:-reportes-2}; desc="docker network disconnect data_net $obj" ;;
  particion-pg)       obj=$(lider_pg);      desc="docker network disconnect data_net $obj (primario)" ;;
  *) echo "tipo desconocido: $tipo"; exit 1 ;;
esac

docker pull -q nicolaka/netshoot > /dev/null
esperar_sanos
read -r pg0 _ mg0 <<< "$(conteos)"
iniciar_k6 base.js "e2-$tipo" "$(( ANTES - 30 + FALLA + DESPUES ))s"
sleep "$ANTES"

# ─── Falla ───────────────────────────────────────────────────────────────────
t0=$(ms)
case "$tipo" in
  latencia) netem "$obj" add "netem delay $val" ;;
  perdida)  netem "$obj" add "netem loss $val" ;;
  particion-*) docker network disconnect reportau_data_net "$obj" ;;
esac
anotar "$desc"
log "FALLA: $desc"

max_primarios=0
while [ $(( $(ms) - t0 )) -lt $(( FALLA * 1000 )) ]; do
  case "$tipo" in
    latencia|perdida) log "circuitos -> $(circuitos)" ;;
    particion-reportes) log "$obj en lb-interno: $(estado_lb lb-interno "$obj")" ;;
    particion-pg)
      # Split-brain: ¿cuántos nodos aceptan escrituras (no están en recuperación) a la vez?
      n=0; for p in pg-1 pg-2; do
        [ "$(docker exec "$p" psql -h /var/run/postgresql -U postgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = "f" ] && n=$((n+1))
      done
      [ "$n" -gt "$max_primarios" ] && max_primarios=$n
      log "nodos aceptando escrituras: $n · líder Patroni: $(lider_pg)" ;;
  esac
  sleep 2
done

# ─── Recuperación ────────────────────────────────────────────────────────────
t1=$(ms)
case "$tipo" in
  latencia|perdida) netem "$obj" del "" ;;
  particion-*) docker network connect reportau_data_net "$obj" ;;
esac
anotar "fin: $desc"
log "falla retirada"

cerrados()  { ! circuitos | grep -qE 'ABIERTO'; }
en_pool()   { [ "$(estado_lb lb-interno "$obj")" = "UP" ]; }
replica_pg(){ [[ "$(rol_pg "$obj")" =~ ^Replica/(streaming|running)$ ]]; }
case "$tipo" in
  latencia|perdida)   rec=$(esperar_hasta "$t1" 60 cerrados);  que="circuit breakers cerrados" ;;
  particion-reportes) rec=$(esperar_hasta "$t1" 60 en_pool);   que="$obj de vuelta en el pool" ;;
  particion-pg)       rec=$(esperar_hasta "$t1" 120 replica_pg); que="$obj reincorporado como réplica" ;;
esac
log "recuperación ($que): $rec s"

esperar_k6
echo
echo "════════ E2 · $desc ════════"
echo "  Recuperación tras retirar la falla: $rec s ($que)"
[ "$tipo" = particion-pg ] && echo "  Máximo de primarios simultáneos:    $max_primarios (1 = sin split-brain) · nuevo líder: $(lider_pg)"
sed -n '/TPS promedio/,/Tasa de error/p' "$K6_LOG"
informe_integridad "$pg0" "$mg0" "$(k6_dato 'Reportes confirmados')"
