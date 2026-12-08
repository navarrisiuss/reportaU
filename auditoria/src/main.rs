//! Módulo C: Servicio de Auditoría (Rust + Axum + MongoDB).
//! Registra trazas de auditoría inmutables con hash SHA-256 en MongoDB.

use std::env;
use std::sync::Arc;
use std::time::Instant;

use axum::{
    extract::{Query, State},
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use futures_util::TryStreamExt;
use mongodb::{
    bson::{doc, oid::ObjectId, Document},
    error::{ErrorKind, WriteFailure},
    options::{ClientOptions, FindOptions},
    Client, Database,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};


#[derive(Clone)]
struct AppState {
    db: Database,
    nodo: String,
}

#[derive(Debug, Deserialize)]
struct NuevoEventoReq {
    // Lo asigna el gateway antes del primer intento: se guarda como _id, así un
    // reintento duplicado choca con la unicidad de _id y no crea un segundo evento.
    evento_id: Option<String>,
    // Opcional: es null en los eventos de infraestructura (EVENTO_CONTENEDOR).
    #[serde(default)]
    reporte_id: Option<String>,
    #[serde(default = "default_operacion")]
    operacion: String,
    payload: serde_json::Value,
    #[serde(default)]
    ip_origen: String,
    #[serde(default = "default_nodo_origen")]
    nodo_origen: String,
    #[serde(default)]
    nodo_reportes: Option<String>,
    recibido_en: Option<String>,
}

fn default_operacion() -> String {
    "CREAR_REPORTE".to_string()
}

fn default_nodo_origen() -> String {
    "gateway".to_string()
}

#[derive(Debug, Serialize)]
struct EventoCreadoResp {
    evento_id: String,
    hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EventoAuditoria {
    evento_id: String,
    reporte_id: Option<String>,
    operacion: String,
    payload: serde_json::Value,
    hash: String,
    ip_origen: String,
    nodo_origen: String,
    #[serde(default)]
    nodo_reportes: Option<String>,
    nodo_auditor: String,
    recibido_en: Option<String>,
    registrado_en: String,
    duracion_ms: i64,
}

#[derive(Debug, Deserialize)]
struct EventosQuery {
    reporte_id: Option<String>,
    operacion: Option<String>,
    limite: Option<i64>,
}

/// Búsqueda usada por la verificación de integridad: los eventos de negocio de una lista
/// concreta de reportes (o los registrados desde una fecha), en vez de "los últimos N".
#[derive(Debug, Deserialize)]
struct BusquedaReq {
    #[serde(default)]
    reporte_ids: Vec<String>,
    operacion: Option<String>,
    /// Solo eventos con registrado_en >= desde (RFC 3339).
    desde: Option<String>,
    limite: Option<i64>,
}

const MAX_BUSQUEDA: i64 = 20_000;

/// JSON canónico: claves ordenadas en todos los niveles, para que el mismo evento
/// produzca siempre los mismos bytes (y el mismo hash) sin importar el orden de origen.
fn canonico(v: &serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::Object(m) => {
            let mut claves: Vec<&String> = m.keys().collect();
            claves.sort();
            let mut out = serde_json::Map::new();
            for k in claves {
                out.insert(k.clone(), canonico(&m[k]));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(a) => serde_json::Value::Array(a.iter().map(canonico).collect()),
        _ => v.clone(),
    }
}

/// Hash de todos los campos del evento salvo el propio hash.
fn calcular_hash(evento: &EventoAuditoria) -> String {
    let mut valor = serde_json::to_value(evento).unwrap_or_default();
    if let Some(m) = valor.as_object_mut() {
        m.remove("hash");
    }
    let bytes = serde_json::to_vec(&canonico(&valor)).unwrap_or_default();
    format!("sha256:{}", hex::encode(Sha256::digest(&bytes)))
}

/// Evento tal como se lee de MongoDB, con el resultado de recalcular su hash.
#[derive(Debug, Serialize)]
struct EventoVerificado {
    #[serde(flatten)]
    evento: EventoAuditoria,
    integro: bool,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port = env::var("PORT").unwrap_or_else(|_| "8002".to_string());
    let mongo_uri = env::var("MONGO_URI").unwrap_or_else(|_| "mongodb://mongo:27017".to_string());
    let mongo_db = env::var("MONGO_DB").unwrap_or_else(|_| "reportau_audit".to_string());
    let nodo = env::var("NODO_NOMBRE")
        .or_else(|_| env::var("HOSTNAME"))
        .unwrap_or_else(|_| "auditoria".to_string());

    println!("[auditoria] conectando a MongoDB en {} (bd: {})...", mongo_uri, mongo_db);
    let client_options = ClientOptions::parse(&mongo_uri).await?;
    let client = Client::with_options(client_options)?;
    let db = client.database(&mongo_db);

    let state = Arc::new(AppState {
        db,
        nodo: nodo.clone(),
    });

    // Cada réplica se identifica en la cabecera X-Nodo.
    let nodo_header = HeaderValue::from_str(&nodo).unwrap_or(HeaderValue::from_static("auditoria"));
    let app = Router::new()
        .route("/health", get(health))
        .route("/eventos", post(crear_evento).get(listar_eventos))
        .route("/eventos/buscar", post(buscar_eventos))
        .layer(axum::middleware::map_response(
            move |mut res: Response| {
                let nodo = nodo_header.clone();
                async move {
                    res.headers_mut().insert("x-nodo", nodo);
                    res
                }
            },
        ))
        .with_state(state);

    let addr = format!("0.0.0.0:{}", port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    println!("[auditoria] escuchando en {} (nodo: {})", addr, nodo);

    axum::serve(listener, app).await?;

    Ok(())
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.db.run_command(doc! { "ping": 1 }, None).await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({
                "status": "ok",
                "servicio": "auditoria",
                "bd": "mongodb",
                "nodo": state.nodo,
            })),
        ),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "status": "error",
                "servicio": "auditoria",
                "error": format!("MongoDB no disponible: {}", err),
            })),
        ),
    }
}

async fn crear_evento(
    State(state): State<Arc<AppState>>,
    Json(input): Json<NuevoEventoReq>,
) -> Result<(StatusCode, Json<EventoCreadoResp>), (StatusCode, Json<serde_json::Value>)> {
    if input.reporte_id.is_none() && input.operacion != "EVENTO_CONTENEDOR" {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "VALIDACION", "detalles": "reporte_id es obligatorio salvo en EVENTO_CONTENEDOR" })),
        ));
    }
    let start_instant = Instant::now();
    let registrado_dt = Utc::now();

    let evento_id = input.evento_id.clone().unwrap_or_else(|| ObjectId::new().to_hex());

    // 2) Calcular duración estimada de procesamiento o latencia recibida
    let duracion_ms = if let Some(ref recibido_str) = input.recibido_en {
        if let Ok(recibido_dt) = chrono::DateTime::parse_from_rfc3339(recibido_str) {
            let diff = (registrado_dt - recibido_dt.with_timezone(&Utc)).num_milliseconds();
            if diff >= 0 {
                diff
            } else {
                start_instant.elapsed().as_millis() as i64
            }
        } else {
            start_instant.elapsed().as_millis() as i64
        }
    } else {
        start_instant.elapsed().as_millis() as i64
    };

    let mut evento = EventoAuditoria {
        evento_id: evento_id.clone(),
        reporte_id: input.reporte_id,
        operacion: input.operacion,
        payload: input.payload,
        hash: String::new(),
        ip_origen: input.ip_origen,
        nodo_origen: input.nodo_origen,
        nodo_reportes: input.nodo_reportes,
        nodo_auditor: state.nodo.clone(),
        recibido_en: input.recibido_en,
        registrado_en: registrado_dt.to_rfc3339(),
        duracion_ms,
    };
    // SHA-256 sobre el evento completo (no solo el payload): cualquier cambio posterior
    // en MongoDB, incluso del reporte_id, deja de coincidir con el hash guardado.
    let hash = calcular_hash(&evento);
    evento.hash = hash.clone();

    // 3) Guardar en colección eventos_auditoria de MongoDB, con _id = evento_id.
    let bd_error = |err: mongodb::error::Error| {
        eprintln!("[auditoria] error en MongoDB: {}", err);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "BD_ERROR", "detalles": err.to_string() })),
        )
    };
    let mut documento = mongodb::bson::to_document(&evento).map_err(|err| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "SERIALIZACION", "detalles": err.to_string() })),
        )
    })?;
    documento.insert("_id", evento_id.clone());

    let collection = state.db.collection::<Document>("eventos_auditoria");
    if let Err(err) = collection.insert_one(documento, None).await {
        let duplicado = matches!(
            err.kind.as_ref(),
            ErrorKind::Write(WriteFailure::WriteError(we)) if we.code == 11000
        );
        if !duplicado {
            return Err(bd_error(err));
        }
        // Reintento de un evento ya registrado: se devuelve el original.
        let existente = state
            .db
            .collection::<EventoAuditoria>("eventos_auditoria")
            .find_one(doc! { "_id": &evento_id }, None)
            .await
            .map_err(bd_error)?;
        if let Some(ev) = existente {
            return Ok((StatusCode::OK, Json(EventoCreadoResp { evento_id, hash: ev.hash })));
        }
    }

    Ok((
        StatusCode::CREATED,
        Json(EventoCreadoResp { evento_id, hash }),
    ))
}

async fn listar_eventos(
    State(state): State<Arc<AppState>>,
    Query(query): Query<EventosQuery>,
) -> Result<Json<Vec<EventoVerificado>>, (StatusCode, Json<serde_json::Value>)> {
    let mut filter = doc! {};
    if let Some(rid) = query.reporte_id.filter(|v| !v.trim().is_empty()) {
        filter.insert("reporte_id", rid);
    }
    if let Some(op) = query.operacion.filter(|v| !v.trim().is_empty()) {
        filter.insert("operacion", op);
    }
    consultar(&state, filter, query.limite.unwrap_or(100).clamp(1, 1000)).await
}

async fn buscar_eventos(
    State(state): State<Arc<AppState>>,
    Json(busqueda): Json<BusquedaReq>,
) -> Result<Json<Vec<EventoVerificado>>, (StatusCode, Json<serde_json::Value>)> {
    // Solo eventos de negocio: los EVENTO_CONTENEDOR no pertenecen a ningún reporte.
    let mut filter = doc! { "operacion": { "$ne": "EVENTO_CONTENEDOR" } };
    if !busqueda.reporte_ids.is_empty() {
        filter.insert("reporte_id", doc! { "$in": busqueda.reporte_ids });
    }
    if let Some(op) = busqueda.operacion.filter(|v| !v.trim().is_empty()) {
        filter.insert("operacion", op);
    }
    if let Some(desde) = busqueda.desde.filter(|v| !v.trim().is_empty()) {
        filter.insert("registrado_en", doc! { "$gte": desde });
    }
    consultar(&state, filter, busqueda.limite.unwrap_or(MAX_BUSQUEDA).clamp(1, MAX_BUSQUEDA)).await
}

async fn consultar(
    state: &AppState,
    filter: Document,
    limite: i64,
) -> Result<Json<Vec<EventoVerificado>>, (StatusCode, Json<serde_json::Value>)> {
    let collection = state.db.collection::<EventoAuditoria>("eventos_auditoria");
    let find_options = FindOptions::builder()
        .sort(doc! { "registrado_en": -1 })
        .limit(limite)
        .build();

    let mut cursor = collection.find(filter, find_options).await.map_err(|err| {
        eprintln!("[auditoria] error al consultar MongoDB: {}", err);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "BD_ERROR", "detalles": err.to_string() })),
        )
    })?;

    let mut eventos = Vec::new();
    while let Some(ev) = cursor.try_next().await.map_err(|err| {
        eprintln!("[auditoria] error al leer cursor de MongoDB: {}", err);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "CURSOR_ERROR", "detalles": err.to_string() })),
        )
    })? {
        let integro = calcular_hash(&ev) == ev.hash;
        eventos.push(EventoVerificado { evento: ev, integro });
    }

    Ok(Json(eventos))
}
