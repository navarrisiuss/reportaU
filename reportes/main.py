"""Módulo B: Servicio de Reportes (Python + FastAPI + PostgreSQL)."""

import os
import socket
import uuid
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, EmailStr, Field, model_validator
from sqlalchemy import Boolean, DateTime, String, Text, create_engine, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.dialects.postgresql import UUID, insert as pg_insert
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

NODO = os.getenv("NODO_NOMBRE", socket.gethostname())
DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://reportau_user:reportau_pass@haproxy-pg:5000/reportau_db")
READ_DATABASE_URL = os.getenv("READ_DATABASE_URL", DATABASE_URL)

# pool_pre_ping descarta las conexiones rotas tras un failover (haproxy-pg las corta al
# marcar caído al primario) y abre nuevas hacia el primario actual. El pool se limita para
# que la reconexión simultánea de las 3 réplicas no sature max_connections.
_opciones = dict(pool_pre_ping=True, pool_size=5, max_overflow=5, connect_args={"connect_timeout": 3})
engine = create_engine(DATABASE_URL, **_opciones)          # escrituras -> primario
read_engine = create_engine(READ_DATABASE_URL, **_opciones)  # lecturas  -> réplicas


class Base(DeclarativeBase):
    pass


class Reporte(Base):
    __tablename__ = "reportes"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    # La tabla está particionada por LIST(categoria): PK compuesta (id, categoria).
    categoria: Mapped[str] = mapped_column(String(20), primary_key=True)
    titulo: Mapped[str] = mapped_column(String(120))
    descripcion: Mapped[str] = mapped_column(Text)
    ubicacion: Mapped[Optional[str]] = mapped_column(String(120), nullable=True)
    anonimo: Mapped[bool] = mapped_column(Boolean, default=True)
    autor_correo: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    estado: Mapped[str] = mapped_column(String(20), default="RECIBIDO")
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))


Categoria = Literal["INFRAESTRUCTURA", "DOCENTE", "ADMINISTRATIVO", "SERVICIOS", "OTRO"]
Estado = Literal["RECIBIDO", "EN_REVISION", "RESUELTO", "RECHAZADO"]

# Transiciones de estado válidas (RECIBIDO -> EN_REVISION -> RESUELTO/RECHAZADO)
TRANSICIONES: dict[str, list[str]] = {
    "RECIBIDO":    ["EN_REVISION", "RECHAZADO"],
    "EN_REVISION": ["RESUELTO", "RECHAZADO"],
    "RESUELTO":    [],
    "RECHAZADO":   [],
}


class NuevoReporte(BaseModel):
    # Lo asigna el gateway antes del primer intento para que los reintentos sean idempotentes.
    id: Optional[uuid.UUID] = None
    categoria: Categoria
    titulo: str = Field(min_length=5, max_length=120)
    descripcion: str = Field(min_length=10, max_length=2000)
    ubicacion: Optional[str] = Field(default=None, max_length=120)
    anonimo: bool
    autor_correo: Optional[EmailStr] = None

    @model_validator(mode="after")
    def correo_si_no_es_anonimo(self):
        if not self.anonimo and not self.autor_correo:
            raise ValueError("autor_correo es obligatorio cuando anonimo es false")
        return self


class CambioEstado(BaseModel):
    estado: Estado


class ReporteCreado(BaseModel):
    id: uuid.UUID
    estado: str
    creado_en: datetime


class ReporteDetalle(ReporteCreado):
    categoria: str
    titulo: str
    descripcion: str
    ubicacion: Optional[str]
    anonimo: bool


class ReporteConCambio(ReporteDetalle):
    estado_anterior: str


app = FastAPI(title="ReportaU - Servicio de Reportes")


@app.exception_handler(OperationalError)
async def bd_no_disponible(_request: Request, exc: OperationalError):
    # Error de conexión con la BD (p. ej. durante un failover): 503 para que el
    # gateway reintente. Las escrituras son idempotentes, así que es seguro.
    return JSONResponse(status_code=503, content={"error": "BD_NO_DISPONIBLE", "detalles": str(exc.orig)})


@app.middleware("http")
async def identificar_nodo(request: Request, call_next):
    # Cada réplica se identifica para que el gateway y el frontend sepan quién atendió.
    respuesta = await call_next(request)
    respuesta.headers["X-Nodo"] = NODO
    return respuesta


@app.get("/health")
def health():
    # Se revisa el camino de lectura (haproxy-pg:5001): sigue disponible durante un
    # failover del primario, así lb-interno no saca a todas las réplicas a la vez.
    # Una réplica aislada de data_net sí falla este check y sale del pool.
    try:
        with read_engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"PostgreSQL no disponible: {exc}")
    return {"status": "ok", "servicio": "reportes", "bd": "postgresql", "nodo": NODO}


@app.post("/reportes", status_code=201, response_model=ReporteCreado)
def crear_reporte(datos: NuevoReporte):
    rid = datos.id or uuid.uuid4()
    # ON CONFLICT DO NOTHING: si un reintento llega después de una escritura exitosa,
    # no se duplica el reporte; se devuelve el que ya existe.
    stmt = pg_insert(Reporte).values(
        id=rid,
        categoria=datos.categoria,
        titulo=datos.titulo,
        descripcion=datos.descripcion,
        ubicacion=datos.ubicacion,
        anonimo=datos.anonimo,
        autor_correo=None if datos.anonimo else datos.autor_correo,
        estado="RECIBIDO",
        creado_en=datetime.now(timezone.utc),
    ).on_conflict_do_nothing()
    with Session(engine) as session:
        session.execute(stmt)
        session.commit()
        reporte = session.scalars(select(Reporte).where(Reporte.id == rid)).one()
        return ReporteCreado(id=reporte.id, estado=reporte.estado, creado_en=reporte.creado_en)


@app.get("/reportes", response_model=list[ReporteDetalle])
def listar_reportes(
    limite: int = 50,
    categoria: Optional[str] = None,
    estado: Optional[str] = None,
):
    with Session(read_engine) as session:
        stmt = select(Reporte).order_by(Reporte.creado_en.desc()).limit(limite)
        if categoria:
            stmt = stmt.where(Reporte.categoria == categoria.upper())
        if estado:
            stmt = stmt.where(Reporte.estado == estado.upper())
        filas = session.scalars(stmt).all()
        return [
            ReporteDetalle(
                id=r.id,
                estado=r.estado,
                creado_en=r.creado_en,
                categoria=r.categoria,
                titulo=r.titulo,
                descripcion=r.descripcion,
                ubicacion=r.ubicacion,
                anonimo=r.anonimo,
            )
            for r in filas
        ]


@app.get("/reportes/{reporte_id}", response_model=ReporteDetalle)
def obtener_reporte(reporte_id: str):
    try:
        rid = uuid.UUID(reporte_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="ID de reporte inválido")
    with Session(read_engine) as session:
        r = session.scalars(select(Reporte).where(Reporte.id == rid)).first()
        if not r:
            raise HTTPException(status_code=404, detail="Reporte no encontrado")
        return ReporteDetalle(
            id=r.id,
            estado=r.estado,
            creado_en=r.creado_en,
            categoria=r.categoria,
            titulo=r.titulo,
            descripcion=r.descripcion,
            ubicacion=r.ubicacion,
            anonimo=r.anonimo,
        )


@app.patch("/reportes/{reporte_id}/estado", response_model=ReporteConCambio)
def cambiar_estado(reporte_id: str, datos: CambioEstado):
    try:
        rid = uuid.UUID(reporte_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="ID de reporte inválido")

    with Session(engine) as session:
        reporte = session.scalars(select(Reporte).where(Reporte.id == rid).with_for_update()).first()
        if not reporte:
            raise HTTPException(status_code=404, detail="Reporte no encontrado")

        permitidos = TRANSICIONES.get(reporte.estado, [])
        if datos.estado not in permitidos:
            raise HTTPException(
                status_code=422,
                detail=f"Transición inválida: {reporte.estado} -> {datos.estado}. Permitidos: {permitidos}",
            )

        estado_anterior = reporte.estado
        reporte.estado = datos.estado
        session.commit()
        session.refresh(reporte)
        return ReporteConCambio(
            id=reporte.id,
            estado=reporte.estado,
            estado_anterior=estado_anterior,
            creado_en=reporte.creado_en,
            categoria=reporte.categoria,
            titulo=reporte.titulo,
            descripcion=reporte.descripcion,
            ubicacion=reporte.ubicacion,
            anonimo=reporte.anonimo,
        )
