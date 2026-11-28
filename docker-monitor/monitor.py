"""docker-monitor: audita el ciclo de vida de los contenedores de ReportaU.

- Escucha el flujo de eventos del motor Docker (socket montado en solo lectura) y reenvía
  los eventos críticos (die, kill, oom, stop, start, restart, unhealthy/healthy) al
  Módulo C como operación EVENTO_CONTENEDOR.
- Sondea Patroni y los replica sets de MongoDB y registra un evento "failover" cada vez
  que cambia el primario.
- Si auditoría no responde, los eventos quedan en cola y se reintentan con backoff,
  para no perder la evidencia de una caída justo cuando más importa.
"""

import json
import os
import queue
import socket
import threading
import time
import urllib.request
from datetime import datetime, timezone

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


def vigilar_primarios() -> None:
    """Registra un evento 'failover' cuando cambia el primario de un clúster."""
    clientes = {
        rs: MongoClient(f"mongodb://{hosts}/?replicaSet={rs}", serverSelectionTimeoutMS=2000, heartbeatFrequencyMS=1000)
        for rs, hosts in MONGO_RS.items()
    }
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


if __name__ == "__main__":
    print(f"[monitor] auditando contenedores del proyecto '{PROYECTO}' -> {AUDITORIA_URL}", flush=True)
    threading.Thread(target=enviar, daemon=True).start()
    threading.Thread(target=vigilar_primarios, daemon=True).start()
    escuchar_docker()
