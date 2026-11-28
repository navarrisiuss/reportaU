"""docker-monitor: audita el ciclo de vida de los contenedores de ReportaU.

- Escucha el flujo de eventos del motor Docker (socket montado en solo lectura) y reenvía
  los eventos críticos (die, kill, oom, stop, start, restart, unhealthy/healthy) al
  Módulo C como operación EVENTO_CONTENEDOR.
- Sondea Patroni y los replica sets de MongoDB y registra un evento "failover" cada vez
  que cambia el primario.
- Si auditoría no responde, los eventos quedan en cola y se reintentan con backoff,
  para no perder la evidencia de una caída justo cuando más importa.
- Expone GET /estado (:8003) con la foto actual del sistema para el monitor de salud:
  contenedores, pools de los balanceadores, miembros de Patroni y de cada replica set.
- Expone GET /metrics para Prometheus con CPU y RAM por contenedor, con los mismos
  nombres que cAdvisor (cAdvisor no reconoce contenedores con el containerd
  snapshotter de Docker Desktop reciente).
"""

import json
import os
import queue
import socket
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import docker
from pymongo import MongoClient

AUDITORIA_URL = os.getenv("AUDITORIA_URL", "http://lb-interno:8002")
PROYECTO = os.getenv("COMPOSE_PROJECT", "reportau")
PATRONI = os.getenv("PATRONI_NODOS", "pg-1:8008,pg-2:8008").split(",")
MONGO_RS = {
    "cfgrs": "cfg-1:27017,cfg-2:27017,cfg-3:27017",
    "shard1": "s1-1:27017,s1-2:27017,s1-3:27017",
    "shard2": "s2-1:27017,s2-2:27017,s2-3:27017",
}
INTERVALO_S = 2
BALANCEADORES = ["lb-edge", "lb-interno", "haproxy-pg"]

ACCIONES = {"die", "kill", "oom", "stop", "start", "restart", "health_status: unhealthy", "health_status: healthy"}

pendientes: "queue.Queue[dict]" = queue.Queue()
IP_PROPIA = socket.gethostbyname(socket.gethostname())


def ahora() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def encolar(payload: dict) -> None:
    print(f"[monitor] {payload['contenedor']}: {payload['evento']} - {payload['detalle']}", flush=True)
    pendientes.put({
        "reporte_id": None,
        "operacion": "EVENTO_CONTENEDOR",
        "payload": payload,
        "ip_origen": IP_PROPIA,
        "nodo_origen": "docker-monitor",
        "recibido_en": ahora(),
    })


def enviar() -> None:
    """Consume la cola y envía a auditoría; reintenta con backoff hasta lograrlo."""
    while True:
        evento = pendientes.get()
        espera = 0.5
        while True:
            try:
                req = urllib.request.Request(
                    f"{AUDITORIA_URL}/eventos",
                    data=json.dumps(evento).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                urllib.request.urlopen(req, timeout=5).read()
                break
            except Exception as exc:
                print(f"[monitor] auditoría no disponible ({exc}); reintento en {espera:.1f} s", flush=True)
                time.sleep(espera)
                espera = min(espera * 2, 10)


def redes(cliente: docker.DockerClient, cid: str) -> str:
    try:
        nombres = cliente.containers.get(cid).attrs["NetworkSettings"]["Networks"].keys()
        return ",".join(n.removeprefix(f"{PROYECTO}_") for n in nombres)
    except Exception:
        return ""


def detalle(accion: str, attrs: dict) -> str:
    if accion == "die":
        codigo = attrs.get("exitCode", "?")
        return f"exit_code {codigo}" + (" · SIGKILL" if codigo == "137" else "")
    if accion == "kill":
        return f"señal {attrs.get('signal', '?')}"
    if accion == "oom":
        return "sin memoria (OOM killer)"
    if accion.startswith("health_status"):
        return accion
    return f"contenedor {accion}"


def escuchar_docker() -> None:
    cliente = docker.from_env()
    filtros = {"type": "container", "label": f"com.docker.compose.project={PROYECTO}"}
    while True:
        try:
            for ev in cliente.events(decode=True, filters=filtros):
                accion = ev.get("Action", "")
                if accion not in ACCIONES:
                    continue
                attrs = ev.get("Actor", {}).get("Attributes", {})
                payload = {
                    "contenedor": attrs.get("name", "?"),
                    "servicio": attrs.get("com.docker.compose.service", "?"),
                    "red": redes(cliente, ev["Actor"]["ID"]),
                    "evento": accion.removeprefix("health_status: "),
                    "detalle": detalle(accion, attrs),
                }
                if accion == "die":
                    payload["exit_code"] = int(attrs.get("exitCode", -1))
                encolar(payload)
        except Exception as exc:
            print(f"[monitor] flujo de eventos interrumpido ({exc}); reconectando", flush=True)
            time.sleep(2)


def lider_patroni() -> str | None:
    for nodo in PATRONI:
        try:
            with urllib.request.urlopen(f"http://{nodo}/cluster", timeout=2) as r:
                miembros = json.load(r)["members"]
            return next((m["name"] for m in miembros if m["role"] == "leader"), None)
        except Exception:
            continue
    return None


# Un cliente por replica set: el driver monitorea a cada miembro (heartbeat de 1 s).
clientes_rs = {
    rs: MongoClient(f"mongodb://{hosts}/?replicaSet={rs}", serverSelectionTimeoutMS=2000, heartbeatFrequencyMS=1000)
    for rs, hosts in MONGO_RS.items()
}
cliente_mongos = MongoClient("mongodb://mongos-1:27017,mongos-2:27017/", serverSelectionTimeoutMS=2000)


def vigilar_primarios() -> None:
    """Registra un evento 'failover' cuando cambia el primario de un clúster."""
    clientes = clientes_rs
    anteriores: dict[str, str | None] = {}
    while True:
        actuales = {"postgres": lider_patroni()}
        for rs, cli in clientes.items():
            primario = cli.primary  # (host, puerto) o None, según el monitoreo del driver
            actuales[rs] = primario[0] if primario else None
        for cluster, primario in actuales.items():
            previo = anteriores.get(cluster)
            if primario and previo and primario != previo:
                encolar({
                    "contenedor": primario,
                    "servicio": cluster,
                    "red": "data_net",
                    "evento": "failover",
                    "detalle": f"{primario} promovido a primario (antes {previo})",
                })
            if primario:
                anteriores[cluster] = primario
        time.sleep(INTERVALO_S)


# ─── Estado para el monitor de salud ──────────────────────────────────────────

def stats_balanceador(nombre: str) -> list[dict]:
    with urllib.request.urlopen(f"http://{nombre}:8404/stats;csv", timeout=2) as r:
        lineas = r.read().decode().splitlines()
    cabecera = lineas[0].lstrip("# ").split(",")
    filas = [dict(zip(cabecera, linea.split(","))) for linea in lineas[1:] if linea]
    return [
        {
            "backend": f["pxname"],
            "servidor": f["svname"],
            "estado": f["status"],  # UP, DOWN, "UP 1/3" (bajando), "MAINT (resolution)"...
            "peticiones": int(f["stot"] or 0),
            "activas": int(f["scur"] or 0),
        }
        for f in filas
        if f["svname"] not in ("FRONTEND", "BACKEND")
    ]


def miembros_patroni() -> list[dict]:
    for nodo in PATRONI:
        try:
            with urllib.request.urlopen(f"http://{nodo}/cluster", timeout=2) as r:
                return [
                    {"nodo": m["name"], "rol": m["role"], "estado": m["state"], "lag": m.get("lag")}
                    for m in json.load(r)["members"]
                ]
        except Exception:
            continue
    return []


def miembros_rs(rs: str) -> list[dict]:
    tipos = {"RSPrimary": "PRIMARIO", "RSSecondary": "SECUNDARIO"}
    servidores = {
        f"{host}:{puerto}": sd.server_type_name
        for (host, puerto), sd in clientes_rs[rs].topology_description.server_descriptions().items()
    }
    return [{"nodo": h.split(":")[0], "rol": tipos.get(servidores.get(h, ""), "CAÍDO")} for h in MONGO_RS[rs].split(",")]


def distribucion_shards() -> dict[str, int]:
    try:
        docs = cliente_mongos.reportau_audit.eventos_auditoria.aggregate([{"$collStats": {"count": {}}}])
        return {d["shard"]: d["count"] for d in docs}
    except Exception:
        return {}


def estado() -> dict:
    cliente = docker.from_env()
    contenedores = []
    for c in cliente.containers.list(all=True, filters={"label": f"com.docker.compose.project={PROYECTO}"}):
        salud = c.attrs["State"].get("Health", {}).get("Status")
        contenedores.append({
            "nombre": c.name,
            "servicio": c.labels.get("com.docker.compose.service"),
            "estado": c.status,
            "salud": salud,
        })
    balanceadores = {}
    for lb in BALANCEADORES:
        try:
            balanceadores[lb] = stats_balanceador(lb)
        except Exception:
            balanceadores[lb] = None  # el propio balanceador está caído
    return {
        "generado_en": ahora(),
        "contenedores": sorted(contenedores, key=lambda c: c["nombre"]),
        "balanceadores": balanceadores,
        "postgres": miembros_patroni(),
        "mongo": {rs: miembros_rs(rs) for rs in MONGO_RS},
        "shards": distribucion_shards(),
    }


_pool_stats = ThreadPoolExecutor(max_workers=16)


def metricas() -> str:
    """CPU (contador acumulado, Prometheus calcula rate) y RAM por contenedor."""
    cliente = docker.from_env()
    contenedores = cliente.containers.list(filters={"label": f"com.docker.compose.project={PROYECTO}"})

    def una(c):
        try:
            return c.name, c.stats(stream=False, one_shot=True)  # sin esperar una segunda muestra
        except Exception:
            return c.name, None

    lineas = [
        "# TYPE container_cpu_usage_seconds_total counter",
        "# TYPE container_memory_working_set_bytes gauge",
    ]
    for nombre, st in _pool_stats.map(una, contenedores):
        if not st:
            continue
        cpu = st["cpu_stats"]["cpu_usage"]["total_usage"] / 1e9
        mem = st["memory_stats"]
        ram = mem.get("usage", 0) - mem.get("stats", {}).get("inactive_file", 0)
        lineas.append(f'container_cpu_usage_seconds_total{{name="{nombre}"}} {cpu}')
        lineas.append(f'container_memory_working_set_bytes{{name="{nombre}"}} {ram}')
    return "\n".join(lineas) + "\n"


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/metrics":
            cuerpo, tipo = metricas().encode(), "text/plain; version=0.0.4"
        elif self.path in ("/estado", "/health"):
            cuerpo, tipo = json.dumps(estado() if self.path == "/estado" else {"status": "ok"}).encode(), "application/json"
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", tipo)
        self.end_headers()
        self.wfile.write(cuerpo)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    threading.Thread(target=ThreadingHTTPServer(("0.0.0.0", 8003), Handler).serve_forever, daemon=True).start()
    print(f"[monitor] auditando contenedores del proyecto '{PROYECTO}' -> {AUDITORIA_URL}", flush=True)
    threading.Thread(target=enviar, daemon=True).start()
    threading.Thread(target=vigilar_primarios, daemon=True).start()
    escuchar_docker()
