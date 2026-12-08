#!/usr/bin/env bash
# E1 · Caída abrupta de contenedores con carga activa.
#
#   pruebas/caos/e1-caida.sh <contenedor>
#   ej.: gateway-1 | reportes-2 | auditoria-3 | pg-1 | s1-1 | cfg-1 | mongos-1 | lb-edge
#
# 1) espera a que todo esté sano y registra los conteos iniciales
# 2) lanza k6 (20 VUs, 3 lecturas por escritura) y deja ANTES s de línea base
# 3) docker kill <contenedor> y mide la detección / conmutación (RTO)
# 4) tras CAIDO s hace docker start y mide la reincorporación
# 5) al terminar k6 compara los reportes confirmados con PostgreSQL (RPO, duplicados)
source "$(dirname "$0")/comun.sh"

obj=${1:?uso: e1-caida.sh <contenedor>}
ANTES=${ANTES:-90}   # rampa de 30 s + 60 s de línea base
CAIDO=${CAIDO:-60}
DESPUES=${DESPUES:-60}

case "$obj" in
  pg-*)  lider=$(lider_pg); [ "$lider" != "$obj" ] && log "ADVERTENCIA: $obj no es el primario (es $lider); para probar el failover usa: $0 $lider" ;;
  s1-*|s2-*|cfg-*) p=$(primario_rs "$obj"); [ "$p" != "$obj" ] && log "ADVERTENCIA: $obj no es el primario de su replica set (es $p); para probar la elección usa: $0 $p" ;;
esac

esperar_sanos
read -r pg0 _ mg0 <<< "$(conteos)"
log "conteos iniciales: reportes=$pg0 eventos=$mg0"
iniciar_k6 base.js "e1-$obj" "$(( ANTES - 30 + CAIDO + DESPUES ))s"
sleep "$ANTES"

# ─── Falla ───────────────────────────────────────────────────────────────────
t0=$(ms)
docker kill "$obj" > /dev/null
anotar "docker kill $obj"
log "docker kill $obj"

fuera_del_pool() { [[ "$(estado_lb "$(lb_de "$obj")" "$obj")" =~ ^(DOWN|MAINT) ]]; }
nuevo_lider()    { l=$(lider_pg); [ -n "$l" ] && [ "$l" != "$obj" ]; }
nuevo_primario() { p=$(primario_rs "$obj"); [ -n "$p" ] && [ "$p" != "$obj" ]; }

case "$obj" in
  gateway-*|reportes-*|auditoria-*) que="retirado del pool de $(lb_de "$obj")"; det=$(esperar_hasta "$t0" 60 fuera_del_pool) ;;
  pg-*)            que="nuevo primario PostgreSQL"; det=$(esperar_hasta "$t0" 90 nuevo_lider) ;;
  s1-*|s2-*|cfg-*) que="nuevo primario del replica set"; det=$(esperar_hasta "$t0" 60 nuevo_primario) ;;
  *)               que="sin conmutación automática (se mide el impacto en k6)"; det="n/a" ;;
esac
log "detección / conmutación ($que): $det s"
case "$obj" in pg-*) log "nuevo líder: $(lider_pg)" ;; s1-*|s2-*|cfg-*) log "nuevo primario: $(primario_rs "$obj")" ;; esac

sleep $(( CAIDO - ( $(ms) - t0 ) / 1000 > 0 ? CAIDO - ( $(ms) - t0 ) / 1000 : 0 ))

# ─── Recuperación ────────────────────────────────────────────────────────────
t1=$(ms)
docker start "$obj" > /dev/null
anotar "docker start $obj"
log "docker start $obj"

en_pool()     { [ "$(estado_lb "$(lb_de "$obj")" "$obj")" = "UP" ]; }
replica_pg()  { [[ "$(rol_pg "$obj")" =~ ^Replica/(streaming|running)$ ]]; }
secundario()  { [ "$(estado_rs "$obj")" = "SECONDARY" ]; }
sano()        { [[ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$obj")" =~ ^(healthy|running)$ ]]; }

case "$obj" in
  gateway-*|reportes-*|auditoria-*) rec=$(esperar_hasta "$t1" 90 en_pool) ;;
  pg-*)            rec=$(esperar_hasta "$t1" 120 replica_pg) ;;
  s1-*|s2-*|cfg-*) rec=$(esperar_hasta "$t1" 90 secundario) ;;
  *)               rec=$(esperar_hasta "$t1" 90 sano) ;;
esac
log "reincorporado en: $rec s"

esperar_k6
echo
echo "════════ E1 · docker kill $obj ════════"
echo "  Detección / conmutación:     $det s ($que)"
echo "  Reincorporación:             $rec s"
sed -n '/TPS promedio/,/Tasa de error/p' "$K6_LOG"
informe_integridad "$pg0" "$mg0" "$(k6_dato 'Reportes confirmados')"
