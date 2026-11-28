#!/usr/bin/env bash
# Altera datos directamente en PostgreSQL o MongoDB, saltándose la API, para demostrar
# que la verificación de integridad lo detecta (GET /api/integridad o el botón del frontend).
#
# Uso:  scripts/manipular.sh <accion> <reporte_id> [valor]
#
#   pg-id        <id>            cambia el id del reporte en PostgreSQL
#   pg-titulo    <id> <texto>    cambia el título en PostgreSQL
#   pg-estado    <id> <estado>   cambia el estado en PostgreSQL sin pasar por la API
#   pg-categoria <id> <cat>      cambia la categoría (la fila se mueve de partición)
#   mongo-id     <id>            cambia el reporte_id de sus eventos en MongoDB
#   mongo-titulo <id> <texto>    cambia el título dentro del payload auditado
#   mongo-borrar <id>            borra sus eventos CAMBIAR_ESTADO
#   ver          <id>            muestra la fila en PostgreSQL y sus eventos en MongoDB
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash en Windows: no convertir rutas

accion=${1:-}; id=${2:-}; valor=${3:-}
[ -z "$accion" ] || [ -z "$id" ] && { sed -n '2,16p' "$0"; exit 1; }

PG_URL="postgresql://reportau_user:reportau_pass@haproxy-pg:5000/reportau_db"

# psql desde cualquier nodo vivo, siempre contra el primario actual (haproxy-pg:5000).
psql_() {
  for n in pg-1 pg-2; do
    if docker exec "$n" true 2>/dev/null; then
      docker exec "$n" psql "$PG_URL" -v ON_ERROR_STOP=1 -c "$1"
      return
    fi
  done
  echo "no hay nodos PostgreSQL disponibles" >&2; exit 1
}

mongo_() {
  for n in mongos-1 mongos-2; do
    if docker exec "$n" true 2>/dev/null; then
      docker exec "$n" mongosh --quiet reportau_audit --eval "$1"
      return
    fi
  done
  echo "no hay routers mongos disponibles" >&2; exit 1
}

case "$accion" in
  pg-id)        psql_ "UPDATE reportes SET id = gen_random_uuid() WHERE id = '$id' RETURNING id AS nuevo_id" ;;
  pg-titulo)    psql_ "UPDATE reportes SET titulo = '${valor:-Título alterado}' WHERE id = '$id'" ;;
  pg-estado)    psql_ "UPDATE reportes SET estado = '${valor:-RESUELTO}' WHERE id = '$id'" ;;
  pg-categoria) psql_ "UPDATE reportes SET categoria = '${valor:-OTRO}' WHERE id = '$id' RETURNING tableoid::regclass AS particion" ;;
  mongo-id)     mongo_ "printjson(db.eventos_auditoria.updateMany({reporte_id: '$id'}, {\$set: {reporte_id: UUID().toString().slice(6, 42)}}))" ;;
  mongo-titulo) mongo_ "printjson(db.eventos_auditoria.updateMany({reporte_id: '$id', operacion: 'CREAR_REPORTE'}, {\$set: {'payload.titulo': '${valor:-Título alterado}'}}))" ;;
  mongo-borrar) mongo_ "printjson(db.eventos_auditoria.deleteMany({reporte_id: '$id', operacion: 'CAMBIAR_ESTADO'}))" ;;
  ver)
    psql_ "SELECT tableoid::regclass AS particion, id, categoria, titulo, estado FROM reportes WHERE id = '$id'"
    mongo_ "db.eventos_auditoria.find({reporte_id: '$id'}, {operacion: 1, 'payload.titulo': 1, hash: 1}).toArray()" ;;
  *) sed -n '2,16p' "$0"; exit 1 ;;
esac
echo "Listo. Verificar con: curl -s localhost:8080/api/reportes/$id/integridad  (o curl -s localhost:8080/api/integridad)"
