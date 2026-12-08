# ReportaU

Sistema distribuido de reportes y quejas universitarias, con traza de auditoría inmutable (SHA-256).
Proyecto Unidad 3 — Sistemas Operativos y Distribuidos: **alta disponibilidad, tolerancia a fallos y escalabilidad**.

Un reporte entra por el **gateway** (TypeScript), se guarda en un clúster **PostgreSQL** (Patroni) a través del servicio de **reportes** (Python) y deja una traza con hash en un clúster **MongoDB** sharded a través del servicio de **auditoría** (Rust). Ningún componente del camino crítico corre como instancia única.

## Arquitectura

| Capa | Contenedores | Tecnología | Rol |
|---|---|---|---|
| Entrada | `frontend` | React + Vite, nginx (host **:8090**) | SPA de operación y monitoreo; reenvía `/api` a lb-edge |
| | `lb-edge` | HAProxy (host **:8080**) | Round Robin entre los gateways |
| Aplicación | `gateway-1..2` | Node 20 + Express | Valida y orquesta; reintentos con backoff y circuit breaker |
| | `lb-interno` | HAProxy | `:8001` reportes (Least Connections) · `:8002` auditoría (Round Robin) |
| | `reportes-1..3` | Python + FastAPI | Escribe por haproxy-pg `:5000` y lee por `:5001` |
| | `auditoria-1..3` | Rust + Axum | SHA-256 del evento completo; escribe vía mongos |
| | `docker-monitor` | Python + SDK de Docker | Audita caídas/reinicios/failovers; estado y métricas para el monitor |
| BD 1 | `pg-1`, `pg-2`, `etcd-1..3`, `haproxy-pg` | PostgreSQL 16 + Patroni | Primario-réplica (streaming asíncrono), failover automático, tabla particionada `LIST(categoria)` |
| BD 2 | `cfg-1..3`, `s1-1..3`, `s2-1..3`, `mongos-1..2` | MongoDB 7 | Config RS + 2 shards (RS de 3 nodos), shard key `{ _id: "hashed" }` |
| Observabilidad | `prometheus`, `grafana` (host **:3000**) | | Métricas de HAProxy, CPU/RAM por contenedor y resultados de k6 |

Redes: `frontend_net` (entrada), `services_net` y `data_net` (`internal: true`, sin salida a internet) y `monitoring_net`. Sin IPs fijas: todo se resuelve por nombre con el DNS de Docker. Cada nodo de base de datos tiene su propio volumen.

## Cómo levantarlo

Requisitos: Docker Desktop con Compose v2, ~6 GB de RAM para Docker y los puertos 8080, 8090 y 3000 libres.

```bash
docker compose up -d --build      # la primera vez tarda (compilación de Rust y clúster de Mongo)
docker compose ps                 # todos "healthy"; mongo-init queda "Exited (0)" (tarea única)
```

- **http://localhost:8090** — interfaz: *Operación* (formulario y ráfagas), *Historial y trazabilidad* (nodos que atendieron cada transacción, verificación de integridad) y *Monitor de salud* (`/#monitor`).
- **http://localhost:3000** — Grafana con el dashboard *ReportaU · Pruebas de estrés y caos*.

```bash
docker compose down        # detiene y conserva los datos
docker compose down -v     # borra también los volúmenes (empezar de cero)
```

## API (vía lb-edge, http://localhost:8080)

| Método y ruta | Descripción |
|---|---|
| `POST /api/reportes` | Crea un reporte. Responde `nodos: {gateway, reportes, auditoria}` |
| `GET /api/reportes?categoria=&estado=` | Lista reportes (lectura desde la réplica) |
| `PATCH /api/reportes/:id/estado` | Cambia el estado (RECIBIDO → EN_REVISION → RESUELTO/RECHAZADO) |
| `GET /api/reportes/:id/auditoria` | Traza del reporte; cada evento trae `integro: true/false` |
| `GET /api/reportes/:id/integridad` · `GET /api/integridad` | Cruza PostgreSQL con la auditoría (ver abajo) |
| `GET /api/auditoria/contenedores` | Caídas, reinicios y failovers registrados (`EVENTO_CONTENEDOR`) |
| `GET /api/estado` | Estado del sistema para el monitor de salud |
| `GET /health` | Liveness del gateway y estado de sus circuit breakers |

## Integridad: alterar datos directamente en las bases

La auditoría calcula el SHA-256 sobre el evento completo (JSON canónico) y lo recalcula al leerlo. La verificación además compara cada reporte de PostgreSQL con su traza: campos contra `CREAR_REPORTE`, estado contra el último `CAMBIAR_ESTADO`, reportes sin traza y eventos huérfanos.

```bash
scripts/manipular.sh pg-id        <id>             # cambia el id en PostgreSQL
scripts/manipular.sh pg-titulo    <id> "Otro"      # cambia un campo en PostgreSQL
scripts/manipular.sh pg-estado    <id> RESUELTO    # cambia el estado sin pasar por la API
scripts/manipular.sh mongo-id     <id>             # cambia el reporte_id de sus eventos en MongoDB
scripts/manipular.sh mongo-titulo <id> "Otro"      # altera el payload auditado
scripts/manipular.sh mongo-borrar <id>             # borra sus eventos CAMBIAR_ESTADO
scripts/manipular.sh ver          <id>
```

Luego, **Verificar integridad** en *Historial y trazabilidad* (o `curl localhost:8080/api/integridad`) muestra cada registro alterado y el motivo.

## Pruebas de carga y caos

Los scripts se ejecutan desde Git Bash (Windows) o una terminal Linux/macOS, con el sistema levantado. Los resultados quedan en consola, en `pruebas/resultados/` y en Grafana (con una anotación en el instante de cada falla).

```bash
pruebas/carga.sh base                        # E0: línea base, 20 VUs, 3 lecturas por escritura
pruebas/carga.sh e3                          # E3: sobrecarga de escrituras (50 → 100 → 150 VUs)
pruebas/carga.sh e4                          # E4: escalones de 10 a 200 usuarios

pruebas/caos/e1-caida.sh reportes-2          # E1: docker kill con carga activa
pruebas/caos/e1-caida.sh pg-1                # (avisa si el nodo no es el primario actual)
pruebas/caos/e1-caida.sh s1-1 | cfg-1 | mongos-1 | gateway-1 | auditoria-3 | lb-edge

pruebas/caos/e2-red.sh latencia gateway-1 300ms     # tc netem (usar > 3000ms para abrir el circuit breaker)
pruebas/caos/e2-red.sh perdida reportes-1 10%
pruebas/caos/e2-red.sh particion-reportes reportes-2
pruebas/caos/e2-red.sh particion-pg                 # aísla al primario: verifica que no haya split-brain
```

Cada corrida informa la detección/conmutación (RTO), la reincorporación, TPS, latencia p95/p99, tasa de error y la integridad: reportes confirmados con 201 frente a filas nuevas en PostgreSQL (RPO), duplicados y auditorías pendientes. Los tiempos se ajustan con `ANTES`, `CAIDO`/`FALLA` y `DESPUES` (segundos).

k6 también se puede usar directo: `docker compose run --rm k6 run -o experimental-prometheus-rw /scripts/e3-sobrecarga.js`.

## Limitaciones conocidas

- Un solo host: no tolera la caída de la máquina completa, y ~32 contenedores compiten por la misma CPU, así que los resultados son comparativos, no absolutos.
- `lb-edge` es instancia única (se mide su impacto en E1).
- La replicación de PostgreSQL es asíncrona: el RPO se mide en cada failover.
- Si auditoría no responde, el reporte se guarda igual y queda con auditoría `PENDIENTE` (la verificación de integridad lo marca como "sin traza").
- cAdvisor no reconoce los contenedores cuando Docker Desktop usa el *containerd snapshotter*; por eso CPU/RAM por contenedor los expone `docker-monitor` con los mismos nombres de métricas.
