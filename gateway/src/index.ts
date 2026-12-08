// Módulo A: Gateway / Ingesta (TypeScript + Express).
// Único punto de entrada al sistema: valida y orquesta las llamadas a B (reportes) y C (auditoría).
import "dotenv/config";
import os from "node:os";
import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import cors from "cors";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import CircuitBreaker from "opossum";

const PORT = Number(process.env.PORT ?? 3000);
const REPORTES_URL = process.env.REPORTES_URL ?? "http://reportes:8001";
const AUDITORIA_URL = process.env.AUDITORIA_URL ?? "http://auditoria:8002";
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 3000);
const NODO = process.env.NODO_NOMBRE ?? os.hostname();
const MONITOR_URL = process.env.MONITOR_URL ?? "http://docker-monitor:8003";

const nuevoReporteSchema = {
  type: "object",
  required: ["categoria", "titulo", "descripcion", "anonimo"],
  properties: {
    categoria: { type: "string", enum: ["INFRAESTRUCTURA", "DOCENTE", "ADMINISTRATIVO", "SERVICIOS", "OTRO"] },
    titulo: { type: "string", minLength: 5, maxLength: 120 },
    descripcion: { type: "string", minLength: 10, maxLength: 2000 },
    ubicacion: { type: "string", maxLength: 120 },
    anonimo: { type: "boolean" },
    autor_correo: { type: "string", format: "email" },
  },
  if: { required: ["anonimo"], properties: { anonimo: { const: false } } },
  then: { required: ["autor_correo"] },
  additionalProperties: false,
};

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const validarReporte = ajv.compile(nuevoReporteSchema);

class ServicioError extends Error {
  constructor(
    public servicio: string,
    public status: number,
    public cuerpo: unknown,
    mensaje: string,
  ) {
    super(mensaje);
  }
}

type Respuesta = { cuerpo: any; nodo: string | null };

// Un intento: devuelve el cuerpo JSON y la réplica que respondió (cabecera X-Nodo).
async function llamarUnaVez(servicio: string, url: string, init?: RequestInit): Promise<Respuesta> {
  let res: globalThis.Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { "Content-Type": "application/json", ...init?.headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new ServicioError(servicio, 503, null, (err as Error).message);
  }
  const cuerpo = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ServicioError(servicio, res.status, cuerpo, JSON.stringify(cuerpo));
  }
  return { cuerpo, nodo: res.headers.get("x-nodo") };
}

// Circuit breaker por servicio y tipo de operación: si en la ventana de 10 s falla >= 50 %
// de al menos 10 llamadas, se abre y responde 503 de inmediato durante 10 s; luego deja
// pasar una de prueba. Los 4xx son errores de negocio, no cuentan como fallo.
// Lecturas y escrituras van separadas: durante un failover de PostgreSQL fallan solo las
// escrituras, y las lecturas (servidas por la réplica) no deben quedar bloqueadas.
const breakers: Record<string, CircuitBreaker<[string, string, RequestInit?], Respuesta>> = {};
const CIRCUITOS = ["reportes:lectura", "reportes:escritura", "auditoria:lectura", "auditoria:escritura"];
for (const circuito of CIRCUITOS) {
  const b = new CircuitBreaker(llamarUnaVez, {
    timeout: false, // el timeout ya lo aplica AbortSignal en cada intento
    errorThresholdPercentage: 50,
    volumeThreshold: 10,
    rollingCountTimeout: 10_000,
    resetTimeout: 10_000,
    errorFilter: (err: unknown) => err instanceof ServicioError && err.status < 500,
  });
  b.on("open", () => console.warn(`[gateway] circuit breaker de ${circuito} ABIERTO`));
  b.on("halfOpen", () => console.warn(`[gateway] circuit breaker de ${circuito} SEMIABIERTO`));
  b.on("close", () => console.warn(`[gateway] circuit breaker de ${circuito} CERRADO`));
  breakers[circuito] = b;
}

function estadoCircuitos() {
  return Object.fromEntries(
    CIRCUITOS.map((c) => [c, breakers[c].opened ? "ABIERTO" : breakers[c].halfOpen ? "SEMIABIERTO" : "CERRADO"]),
  );
}

const BACKOFF_MS = [100, 200, 400];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Solo se reintentan errores de red, timeouts y 502/503/504; nunca 4xx.
// Es seguro porque el gateway fija los ids antes del primer intento (escrituras idempotentes).
async function llamar(
  servicio: string,
  url: string,
  init?: RequestInit,
  tipo: "lectura" | "escritura" = (init?.method ?? "GET") === "GET" ? "lectura" : "escritura",
): Promise<Respuesta> {
  for (let intento = 0; ; intento++) {
    try {
      return await breakers[`${servicio}:${tipo}`].fire(servicio, url, init);
    } catch (err) {
      if ((err as { code?: string }).code === "EOPENBREAKER") {
        throw new ServicioError(servicio, 503, null, "circuit breaker abierto");
      }
      const reintentable = err instanceof ServicioError && [502, 503, 504].includes(err.status);
      if (!reintentable || intento >= BACKOFF_MS.length) throw err;
      console.warn(`[gateway] ${servicio} falló (${(err as Error).message}); reintento ${intento + 1} en ${BACKOFF_MS[intento]} ms`);
      await sleep(BACKOFF_MS[intento]);
    }
  }
}

function ipCliente(req: Request): string {
  const reenviada = req.headers["x-forwarded-for"];
  const ip = (Array.isArray(reenviada) ? reenviada[0] : reenviada?.split(",")[0]) ?? req.socket.remoteAddress ?? "";
  return ip.trim().replace(/^::ffff:/, "");
}

function responderError(res: Response, err: unknown) {
  if (err instanceof ServicioError) {
    // Los errores de negocio del servicio (4xx) se propagan tal cual:
    // una transición inválida (422) o un ID inexistente (404) no significan
    // que el servicio esté caído.
    if (err.status >= 400 && err.status < 500) {
      console.error(`[gateway] ${err.servicio} respondió ${err.status}: ${err.message}`);
      const cuerpo = err.cuerpo && typeof err.cuerpo === "object" ? err.cuerpo : {};
      res.status(err.status).json({ ...cuerpo, servicio: err.servicio });
      return;
    }
    // Fallo de conexión, timeout o 5xx del servicio: sí está no disponible.
    console.error(`[gateway] fallo en ${err.servicio}: ${err.message}`);
    res.status(503).json({ error: "SERVICIO_NO_DISPONIBLE", servicio: err.servicio });
    return;
  }
  console.error("[gateway] error inesperado", err);
  res.status(500).json({ error: "ERROR_INTERNO" });
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "100kb" }));
app.use((_req, res, next) => {
  res.setHeader("X-Nodo", NODO);
  next();
});

// Liveness: solo indica que este proceso responde. No depende de reportes/auditoría,
// así una caída aguas abajo no saca a todos los gateways del pool de lb-edge.
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    servicio: "gateway",
    nodo: NODO,
    circuitos: estadoCircuitos(),
  });
});

app.post("/api/reportes", async (req, res) => {
  const recibidoEn = new Date().toISOString();

  if (!validarReporte(req.body)) {
    res.status(400).json({
      error: "VALIDACION",
      detalles: (validarReporte.errors ?? []).map((e) => `${e.instancePath || "payload"} ${e.message}`),
    });
    return;
  }

  // Ids fijados antes del primer intento: un reintento que llega después de una escritura
  // exitosa no duplica nada (ON CONFLICT DO NOTHING en PostgreSQL, _id único en MongoDB).
  const reporteId = randomUUID();
  const eventoId = randomUUID();

  // 1) Módulo B: persistir el reporte en PostgreSQL (síncrono, obligatorio).
  let creado: { id: string; estado: string; creado_en: string };
  let nodoReportes: string | null;
  try {
    ({ cuerpo: creado, nodo: nodoReportes } = await llamar("reportes", `${REPORTES_URL}/reportes`, {
      method: "POST",
      body: JSON.stringify({ ...req.body, id: reporteId }),
    }));
  } catch (err) {
    responderError(res, err);
    return;
  }

  // 2) Módulo C: registrar la traza en MongoDB. Si falla, el reporte ya quedó guardado.
  let auditoria: "REGISTRADA" | "PENDIENTE" = "REGISTRADA";
  let hash: string | undefined;
  let nodoAuditoria: string | null = null;
  try {
    const { cuerpo: evento, nodo } = await llamar("auditoria", `${AUDITORIA_URL}/eventos`, {
      method: "POST",
      body: JSON.stringify({
        evento_id: eventoId,
        reporte_id: creado.id,
        operacion: "CREAR_REPORTE",
        payload: req.body,
        ip_origen: ipCliente(req),
        nodo_origen: NODO,
        nodo_reportes: nodoReportes,
        recibido_en: recibidoEn,
      }),
    });
    hash = evento.hash;
    nodoAuditoria = nodo;
  } catch (err) {
    auditoria = "PENDIENTE";
    console.error(`[gateway] auditoría pendiente para ${creado.id}: ${(err as Error).message}`);
  }

  res.status(201).json({
    ...creado,
    auditoria,
    hash,
    nodos: { gateway: NODO, reportes: nodoReportes, auditoria: nodoAuditoria },
  });
});

app.get("/api/reportes", async (req, res) => {
  try {
    const params = new URLSearchParams();
    if (typeof req.query.categoria === "string") params.set("categoria", req.query.categoria);
    if (typeof req.query.estado === "string") params.set("estado", req.query.estado);
    const qs = params.toString() ? `?${params}` : "";
    res.json((await llamar("reportes", `${REPORTES_URL}/reportes${qs}`)).cuerpo);
  } catch (err) {
    responderError(res, err);
  }
});

app.patch("/api/reportes/:id/estado", async (req, res) => {
  const id = encodeURIComponent(req.params.id);
  const recibidoEn = new Date().toISOString();
  if (!req.body?.estado || typeof req.body.estado !== "string") {
    res.status(400).json({ error: "VALIDACION", detalles: ["estado es requerido"] });
    return;
  }

  const eventoId = randomUUID();

  // 1) Módulo B: aplicar la transición de estado en PostgreSQL.
  let resultado: { id: string; estado: string; estado_anterior?: string };
  let nodoReportes: string | null;
  try {
    ({ cuerpo: resultado, nodo: nodoReportes } = await llamar("reportes", `${REPORTES_URL}/reportes/${id}/estado`, {
      method: "PATCH",
      body: JSON.stringify({ estado: req.body.estado }),
    }));
  } catch (err) {
    responderError(res, err);
    return;
  }

  // 2) Módulo C: registrar la traza del cambio. Si falla, el cambio ya quedó aplicado.
  let auditoria: "REGISTRADA" | "PENDIENTE" = "REGISTRADA";
  let hash: string | undefined;
  let nodoAuditoria: string | null = null;
  try {
    const { cuerpo: evento, nodo } = await llamar("auditoria", `${AUDITORIA_URL}/eventos`, {
      method: "POST",
      body: JSON.stringify({
        evento_id: eventoId,
        reporte_id: resultado.id,
        operacion: "CAMBIAR_ESTADO",
        payload: {
          reporte_id: resultado.id,
          estado_anterior: resultado.estado_anterior ?? null,
          estado_nuevo: resultado.estado,
        },
        ip_origen: ipCliente(req),
        nodo_origen: NODO,
        nodo_reportes: nodoReportes,
        recibido_en: recibidoEn,
      }),
    });
    hash = evento.hash;
    nodoAuditoria = nodo;
  } catch (err) {
    auditoria = "PENDIENTE";
    console.error(`[gateway] auditoría pendiente para ${resultado.id}: ${(err as Error).message}`);
  }

  res.json({
    ...resultado,
    auditoria,
    hash,
    nodos: { gateway: NODO, reportes: nodoReportes, auditoria: nodoAuditoria },
  });
});

app.get("/api/reportes/:id/auditoria", async (req, res) => {
  try {
    const id = encodeURIComponent(req.params.id);
    res.json((await llamar("auditoria", `${AUDITORIA_URL}/eventos?reporte_id=${id}`)).cuerpo);
  } catch (err) {
    responderError(res, err);
  }
});

// ─── Verificación de integridad ──────────────────────────────────────────────
// Cruza cada reporte de PostgreSQL con su traza en MongoDB:
//  1. auditoría recalcula el SHA-256 de cada evento (detecta cambios hechos en MongoDB);
//  2. los campos del reporte deben coincidir con el payload de su evento CREAR_REPORTE
//     (detecta cambios hechos en PostgreSQL);
//  3. el estado debe ser el del último CAMBIAR_ESTADO;
//  4. un reporte sin traza o un evento sin reporte indica un id cambiado o una fila borrada.
type Evento = {
  evento_id: string;
  reporte_id: string | null;
  operacion: string;
  payload: Record<string, unknown>;
  registrado_en: string;
  integro: boolean;
};
type Reporte = Record<string, unknown> & { id: string; estado: string };
type Verificacion = { reporte_id: string; integro: boolean; problemas: string[] };

const CAMPOS_REPORTE = ["categoria", "titulo", "descripcion", "ubicacion", "anonimo"];

function verificarReporte(reporte: Reporte | null, reporteId: string, eventos: Evento[]): Verificacion {
  const problemas: string[] = [];
  for (const ev of eventos) {
    if (!ev.integro) problemas.push(`evento ${ev.operacion} ${ev.evento_id.slice(0, 8)}: el hash no coincide (modificado en MongoDB)`);
  }
  if (!reporte) {
    if (eventos.length) problemas.push("hay trazas de auditoría pero el reporte no existe en PostgreSQL (id cambiado o fila borrada)");
    return { reporte_id: reporteId, integro: problemas.length === 0, problemas };
  }
  const crear = eventos.find((e) => e.operacion === "CREAR_REPORTE");
  if (!crear) {
    problemas.push("sin evento CREAR_REPORTE en auditoría (id cambiado en PostgreSQL, evento borrado o auditoría pendiente)");
  } else {
    for (const campo of CAMPOS_REPORTE) {
      const auditado = crear.payload[campo] ?? null;
      const actual = reporte[campo] ?? null;
      if (auditado !== actual) {
        problemas.push(`"${campo}" difiere: auditoría=${JSON.stringify(auditado)} · PostgreSQL=${JSON.stringify(actual)}`);
      }
    }
  }
  const cambios = eventos
    .filter((e) => e.operacion === "CAMBIAR_ESTADO")
    .sort((a, b) => a.registrado_en.localeCompare(b.registrado_en));
  const esperado = (cambios.at(-1)?.payload.estado_nuevo as string | undefined) ?? "RECIBIDO";
  if (reporte.estado !== esperado) {
    problemas.push(`"estado" difiere: auditoría=${esperado} · PostgreSQL=${reporte.estado}`);
  }
  return { reporte_id: reporteId, integro: problemas.length === 0, problemas };
}

app.get("/api/reportes/:id/integridad", async (req, res) => {
  const id = encodeURIComponent(req.params.id);
  try {
    const eventos: Evento[] = (await llamar("auditoria", `${AUDITORIA_URL}/eventos?reporte_id=${id}&limite=1000`)).cuerpo;
    let reporte: Reporte | null = null;
    try {
      reporte = (await llamar("reportes", `${REPORTES_URL}/reportes/${id}`)).cuerpo;
    } catch (err) {
      if (!(err instanceof ServicioError && err.status === 404)) throw err;
    }
    res.json(verificarReporte(reporte, req.params.id, eventos));
  } catch (err) {
    responderError(res, err);
  }
});

// Verifica los 1000 reportes más recientes. Los eventos se buscan por los ids de esos
// reportes (no "los últimos N eventos"): con ventanas independientes, en el borde quedaban
// reportes sin su evento y eventos sin su reporte, y se marcaban como alterados sin estarlo.
const MAX_HUERFANOS = 200;

app.get("/api/integridad", async (_req, res) => {
  try {
    const buscar = (filtro: object): Promise<Evento[]> =>
      llamar("auditoria", `${AUDITORIA_URL}/eventos/buscar`, { method: "POST", body: JSON.stringify(filtro) }, "lectura").then(
        (r) => r.cuerpo,
      );
    const reportes: Reporte[] = (await llamar("reportes", `${REPORTES_URL}/reportes?limite=1000`)).cuerpo;
    const ids = new Set(reportes.map((r) => r.id));
    const eventos = ids.size ? await buscar({ reporte_ids: [...ids] }) : [];

    const porReporte = new Map<string, Evento[]>();
    for (const ev of eventos) {
      const clave = ev.reporte_id ?? "";
      porReporte.set(clave, [...(porReporte.get(clave) ?? []), ev]);
    }
    const resultados = reportes.map((r) => verificarReporte(r, r.id, porReporte.get(r.id) ?? []));

    // Eventos huérfanos (reporte_id cambiado en MongoDB o fila borrada en PostgreSQL):
    // CREAR_REPORTE registrados desde el reporte más antiguo de la ventana cuyo reporte no
    // está en ella. Cada candidato se confirma contra PostgreSQL, porque en el borde puede
    // ser de un reporte apenas anterior a la ventana.
    const desde = reportes.map((r) => String(r.creado_en ?? "")).filter(Boolean).sort()[0];
    if (desde) {
      const candidatos = new Set(
        (await buscar({ operacion: "CREAR_REPORTE", desde }))
          .map((e) => e.reporte_id)
          .filter((rid): rid is string => !!rid && !ids.has(rid)),
      );
      for (const rid of [...candidatos].slice(0, MAX_HUERFANOS)) {
        try {
          await llamar("reportes", `${REPORTES_URL}/reportes/${encodeURIComponent(rid)}`);
        } catch (err) {
          // 404: el reporte no existe; 400: el id ni siquiera es un UUID válido.
          if (!(err instanceof ServicioError && [400, 404].includes(err.status))) throw err;
          resultados.push(verificarReporte(null, rid, await buscar({ reporte_ids: [rid] })));
        }
      }
    }
    const alterados = resultados.filter((r) => !r.integro);
    res.json({
      verificado_en: new Date().toISOString(),
      reportes: reportes.length,
      eventos: eventos.length,
      integros: resultados.length - alterados.length,
      alterados,
    });
  } catch (err) {
    responderError(res, err);
  }
});

// Estado del sistema para el monitor de salud (lo arma docker-monitor). No pasa por el
// circuit breaker: es observabilidad, no parte del camino crítico de las transacciones.
app.get("/api/estado", async (_req, res) => {
  try {
    const r = await fetch(`${MONITOR_URL}/estado`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const estado = await r.json();
    res.json({
      ...estado,
      gateway: { nodo: NODO, circuitos: estadoCircuitos() },
    });
  } catch (err) {
    res.status(503).json({ error: "MONITOR_NO_DISPONIBLE", detalles: (err as Error).message });
  }
});

// Eventos de infraestructura (caídas, reinicios, failovers) registrados por docker-monitor.
app.get("/api/auditoria/contenedores", async (req, res) => {
  try {
    const limite = Number(req.query.limite ?? 100) || 100;
    const url = `${AUDITORIA_URL}/eventos?operacion=EVENTO_CONTENEDOR&limite=${limite}`;
    res.json((await llamar("auditoria", url)).cuerpo);
  } catch (err) {
    responderError(res, err);
  }
});

app.listen(PORT, () => {
  console.log(`gateway escuchando en :${PORT} (reportes=${REPORTES_URL}, auditoria=${AUDITORIA_URL})`);
});
